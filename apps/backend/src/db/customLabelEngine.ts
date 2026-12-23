// Custom Print Label engine adapter (owner 2026-12-23) — runs uploaded
// TXT/CSV rows through the label_print_rules engine instead of the retired
// hardcoded converters. One CSV row = one row context (chunked by the
// per-part MPQ the operator picked in the confirm dialog); print_params
// expressions reference the CSV column headers directly (e.g. [物料號],
// [LOTNO]) plus the catalog enriched fields, and serials come from the same
// [seq(counter:<key>,pad)] infra the picking rules use (seq_counters,
// weekly reset = the custom_label_weekly_serial semantics).
//
// MPQ chunking: a row with qty > MPQ expands into qty/MPQ chunk rows (each
// one label). qty NOT divisible by MPQ is a hard 400 listing part + mpq +
// qty — the user fixes the MPQ in the confirm dialog; no fractional tail
// label is ever produced.

import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import { queryAll, type DbOrTx } from "./query.js";
import {
  validatePrintParams,
  renderExpression,
  collectSeqCounterKeys,
  extractMpq,
  tokenizeExpression,
  type ExprToken,
} from "./labelPrintMapping.js";
import { extractMoq, lookupCustItems } from "./custItemLookup.js";
import { nextSeqValues } from "./sequences.js";
import type { AppDb } from "../db.js";

/** Canonical CSV columns the engine itself needs (the admin parser already
 *  normalizes English export headers to these names). Every other column is
 *  available to expressions under its own header name. */
export const CUSTOM_LABEL_ORDER_COL = "單號";
export const CUSTOM_LABEL_PART_COL = "物料號";
export const CUSTOM_LABEL_QTY_COL = "數量";

/** Row-context field name for the CSV 物料號 — same convention as the
 *  picking engine (wcl_item_no is the business key). */
const PART_KEY_FIELD = "wcl_item_no";

// ---------------------------------------------------------------------------
// Error shapes — 400 codes with a JSON detail after "code: " so the admin can
// show part + mpq + qty in the operator's language (i18n client-side).
// ---------------------------------------------------------------------------

export type CustomLabelErrorCode = "mpq_missing" | "mpq_not_divisible" | "qty_invalid";

export interface CustomLabelErrorDetail {
  /** 物料號 of the offending row. */
  part: string;
  /** Upload row index, 1-based (row 1 = first data row). */
  row: number;
  /** Original row 數量. */
  qty: number;
  /** Effective MPQ (missing for mpq_missing). */
  mpq?: number;
}

export class CustomLabelRowError extends HTTPException {
  readonly code: CustomLabelErrorCode;
  readonly detail: CustomLabelErrorDetail;
  constructor(code: CustomLabelErrorCode, detail: CustomLabelErrorDetail) {
    super(400, { message: `${code}: ${JSON.stringify(detail)}` });
    this.code = code;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

/** A rule picked in the confirm dialog (fetched + authorized by the route). */
export interface CustomLabelRuleRef {
  ruleId: string;
  templateId: string;
  printParams: Record<string, string>;
}

/** Per-part MPQ override picked in the confirm dialog (prefilled from the
 *  parts master; the user may edit before generating). */
export interface CustomLabelOverride {
  /** wcl_item_no (CSV 物料號). */
  partKey: string;
  mpq: number;
}

export interface CustomLabelGenerateInput {
  header: string[];
  rows: Record<string, string>[];
  /** 內箱 rule — always rendered. */
  inner: CustomLabelRuleRef;
  /** 外箱 rule — optional (a batch may print inner labels only). */
  outer: CustomLabelRuleRef | null;
  overrides?: CustomLabelOverride[];
}

/** One persisted seq_counters reservation: serial blocks concatenated in
 *  row order. Row i draws the i-th number across blocks (first block covers
 *  rows 0..count-1; edits that add rows append further blocks). */
export interface CustomLabelSerials {
  key: string;
  blocks: { start: number; count: number }[];
}

/** One rendered side (內箱 / 外箱): rule + template + the mapping used +
 *  serial reservations + the rendered printingParams rows. */
export interface CustomLabelSide {
  ruleId: string;
  templateId: string;
  printParams: Record<string, string>;
  serials: CustomLabelSerials[];
  rendered: Record<string, unknown>[];
}

/** Payload v2 — the archive record's payload for engine-built batches
 *  (legacy records keep {smalllabel, boxLabels} and reprint hardcoded). */
export interface CustomLabelPayloadV2 {
  version: 2;
  /** Upload header (canonical Chinese keys after parser normalization). */
  header: string[];
  /** Chunked row contexts — one per printed label, the cell-edit surface.
   *  CSV columns verbatim + the enriched engine fields. */
  rows: Record<string, string>[];
  /** MPQ overrides applied at generate time (re-render keeps them). */
  overrides: CustomLabelOverride[];
  inner: CustomLabelSide | null;
  outer: CustomLabelSide | null;
}

export function isCustomLabelPayloadV2(payload: unknown): payload is CustomLabelPayloadV2 {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as CustomLabelPayloadV2).version === 2 &&
    Array.isArray((payload as CustomLabelPayloadV2).rows)
  );
}

export interface CustomLabelGenerateResult {
  payload: CustomLabelPayloadV2;
  orderNos: string[];
  /** Summary columns for custom_label_prints: inner-side label count and
   *  the first inner serial (0 when the inner rule reserves none). */
  labelCount: number;
  serialStart: number;
}

// ---------------------------------------------------------------------------
// Row contexts.
// ---------------------------------------------------------------------------

function partKeyOfRow(row: Record<string, string>): string {
  return (row[CUSTOM_LABEL_PART_COL] ?? "").trim();
}

function orderNoOfRow(row: Record<string, string>): string {
  return (row[CUSTOM_LABEL_ORDER_COL] ?? "").trim();
}

interface Enrichment {
  partNo: string;
  brand: string;
  moq: number | null;
  mpq: number | null;
  cusItemNo: string;
  deliveryDate: string;
}

/** Batched enrichment over the distinct (單號, 物料號) pairs — same chains
 *  as the picking engine: parts master for part_no/brand/MOQ/MPQ,
 *  lookupCustItems for cus_item_no + the order's delivery date. */
async function enrichRows(
  db: DbOrTx,
  rows: Record<string, string>[]
): Promise<Map<string, Enrichment>> {
  const pairs = new Map<string, { orderNo: string; partKey: string }>();
  for (const row of rows) {
    const partKey = partKeyOfRow(row);
    if (!partKey) continue;
    const key = `${orderNoOfRow(row)}|${partKey}`;
    if (!pairs.has(key)) pairs.set(key, { orderNo: orderNoOfRow(row), partKey });
  }
  const out = new Map<string, Enrichment>();
  if (pairs.size === 0) return out;

  const partKeys = [...new Set([...pairs.values()].map((p) => p.partKey))];
  const partRows = await queryAll<{
    wclItemNo: string;
    partNo: string | null;
    brand: string | null;
    moq: string | number | null;
    mpq: string | number | null;
    description: string | null;
  }>(
    db,
    sql`SELECT DISTINCT ON (wcl_item_no)
               wcl_item_no AS "wclItemNo", part_no AS "partNo", brand, moq, mpq, description
        FROM parts
        WHERE wcl_item_no IN (${sql.join(partKeys.map((k) => sql`${k}`), sql`, `)})
        ORDER BY wcl_item_no, id`
  );
  const partByWcl = new Map(partRows.map((r) => [r.wclItemNo, r]));

  const custResults = await lookupCustItems(
    db,
    [...pairs.values()].map((p) => ({ orderNo: p.orderNo, wclItemNo: p.partKey }))
  );
  const custByKey = new Map(custResults.map((r) => [`${r.orderNo}|${r.wclItemNo}`, r]));

  for (const [key, { orderNo, partKey }] of pairs) {
    const part = partByWcl.get(partKey);
    const cust = custByKey.get(key);
    out.set(key, {
      partNo: part?.partNo ?? cust?.partNo ?? "",
      brand: part?.brand ?? "",
      moq: extractMoq(part?.moq, part?.description),
      mpq: extractMpq(part?.mpq, part?.description),
      cusItemNo: cust?.custItemNumber ?? "",
      deliveryDate: cust?.deliveryDate ?? "",
    });
  }
  return out;
}

/** The row contexts for the whole batch: one per MPQ chunk. Also returns
 *  the effective per-part MPQ actually applied (for diagnostics). */
function chunkRows(
  input: { header: string[]; rows: Record<string, string>[]; overrides?: CustomLabelOverride[] },
  enrichment: Map<string, Enrichment>
): { contexts: Record<string, string>[] } {
  const overridesByKey = new Map(
    (input.overrides ?? []).filter((o) => o && o.partKey).map((o) => [o.partKey, o.mpq])
  );
  const contexts: Record<string, string>[] = [];
  for (const [i, row] of input.rows.entries()) {
    const rowNum = i + 1;
    const partKey = partKeyOfRow(row);
    const qty = Math.trunc(Number(row[CUSTOM_LABEL_QTY_COL] ?? "0"));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new CustomLabelRowError("qty_invalid", { part: partKey, qty: Number(row[CUSTOM_LABEL_QTY_COL] ?? 0) || 0, row: rowNum });
    }
    const mpq = overridesByKey.get(partKey) ?? enrichment.get(`${orderNoOfRow(row)}|${partKey}`)?.mpq ?? null;
    if (!mpq || mpq <= 0) {
      throw new CustomLabelRowError("mpq_missing", { part: partKey, qty, row: rowNum });
    }
    if (qty % mpq !== 0) {
      // Hard error — no fractional tail label (owner decision 2026-12-23).
      throw new CustomLabelRowError("mpq_not_divisible", { part: partKey, mpq, qty, row: rowNum });
    }
    const key = `${orderNoOfRow(row)}|${partKey}`;
    const e = enrichment.get(key);
    const base: Record<string, string> = {
      ...row,
      qty: String(mpq),
      [PART_KEY_FIELD]: partKey,
      order_no: orderNoOfRow(row),
      part_no: e?.partNo ?? "",
      brand: e?.brand ?? "",
      moq: e?.moq != null ? String(e.moq) : "",
      mpq: String(mpq),
      cus_item_no: e?.cusItemNo ?? "",
      delivery_date: e?.deliveryDate ?? "",
      print_date: new Date().toISOString().slice(0, 10),
    };
    for (let k = 0; k < qty / mpq; k++) contexts.push({ ...base });
  }
  return { contexts };
}

// ---------------------------------------------------------------------------
// Rendering (shared by generate + edit re-render).
// ---------------------------------------------------------------------------

/** Validate a side's mapping against the upload header — unknown fields must
 *  exist as CSV columns (or be catalog/enriched names), D7 for the CSV flow. */
export function validateCustomLabelPrintParams(
  printParams: unknown,
  header: string[]
): void {
  const validation = validatePrintParams(printParams, { customFields: header });
  if (!validation.ok) {
    throw new HTTPException(400, { message: `print_params_invalid: ${validation.errors.join("; ")}` });
  }
}

/** Serial number for row i across concatenated blocks (null = no counter). */
function serialNumberAt(serials: CustomLabelSerials[] | undefined, key: string, row: number): number | null {
  const entry = serials?.find((s) => s.key === key);
  if (!entry) return null;
  let offset = 0;
  for (const block of entry.blocks) {
    if (row < offset + block.count) return block.start + (row - offset);
    offset += block.count;
  }
  return null;
}

async function renderSide(
  db: AppDb,
  side: { ruleId: string; templateId: string; printParams: Record<string, string> },
  contexts: Record<string, string>[],
  existingSerials: CustomLabelSerials[] = []
): Promise<CustomLabelSide> {
  const counterKeys = [...collectSeqCounterKeys(side.printParams)];
  const serials: CustomLabelSerials[] = [];
  // Re-render (edit): rows 0..oldCount-1 keep the stored block's numbers;
  // rows beyond the stored coverage reserve a fresh appended block from the
  // same counter — old serials never get recycled or invalidated.
  for (const key of counterKeys) {
    const stored = existingSerials.find((s) => s.key === key);
    const storedCount = stored?.blocks.reduce((sum, b) => sum + b.count, 0) ?? 0;
    const blocks = stored ? stored.blocks.map((b) => ({ ...b })) : [];
    if (contexts.length > storedCount) {
      const extra = await nextSeqValues(db, key, contexts.length - storedCount);
      blocks.push({ start: extra.start, count: extra.count });
    }
    serials.push({ key, blocks });
  }
  const counterRowNumbers = new Map<string, number[]>();
  for (const s of serials) {
    counterRowNumbers.set(
      s.key,
      Array.from({ length: contexts.length }, (_, i) => serialNumberAt(serials, s.key, i) ?? 0)
    );
  }

  const engineCounterFields = new Set(["page", "total", "show_tail_box"]);
  const referenced = new Set<string>();
  for (const expr of Object.values(side.printParams)) {
    for (const token of collectTokens(expr)) {
      if (engineCounterFields.has(token)) referenced.add(token);
    }
  }

  const rendered: Record<string, unknown>[] = [];
  for (const [i, values] of contexts.entries()) {
    const runCounter = i + 1;
    const rowValues = { ...values };
    if (referenced.has("page") && !("page" in rowValues)) rowValues.page = String(runCounter);
    if (referenced.has("total") && !("total" in rowValues)) rowValues.total = String(contexts.length);
    if (referenced.has("show_tail_box") && !("show_tail_box" in rowValues)) rowValues.show_tail_box = "true";
    const seq = (scope: string, padArg?: string): string => {
      if (scope.startsWith("counter:")) {
        const key = scope.slice("counter:".length);
        const nums = counterRowNumbers.get(key);
        if (!nums) throw new HTTPException(400, { message: `print_params_unknown_seq_counter: ${key}` });
        const n = nums[runCounter - 1] ?? 0;
        return padArg ? String(n).padStart(Number(padArg), "0") : String(n);
      }
      // run / package_id / box_id: no packages here — the row counter.
      return String(runCounter);
    };
    const params: Record<string, unknown> = {};
    for (const [param, expr] of Object.entries(side.printParams)) {
      params[param] = renderExpression(expr, { values: rowValues, exactDate: null }, seq);
    }
    // Engine-appended page/total/show_tail_box when the mapping did NOT name
    // them (same finalizeRows semantics as the picking engine).
    params.page ??= String(runCounter);
    params.total ??= String(contexts.length);
    params.show_tail_box ??= true;
    rendered.push(params);
  }
  return { ...side, serials, rendered };
}

/** Field names referenced by one expression (tokenize may throw on syntax —
 *  the caller validated first). */
function collectTokens(expr: string): string[] {
  const out: string[] = [];
  for (const token of tokenizeSafe(expr)) {
    if (typeof token === "string") continue;
    out.push(token.field);
    for (const a of token.args) if (!a.literal) out.push(a.value);
  }
  return out;
}

function tokenizeSafe(expr: string): (ExprToken | string)[] {
  try {
    return tokenizeExpression(expr);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Generate + re-render entry points.
// ---------------------------------------------------------------------------

/** Build the archived payload for an uploaded batch (owner flow 2026-12-23):
 *  chunk rows by MPQ → render 內箱 + 外箱 rules → reserve serials per side.
 *  Requires a database-backed db handle (seq_counters transactions). */
export async function buildCustomLabelPayload(
  db: AppDb,
  input: CustomLabelGenerateInput
): Promise<CustomLabelGenerateResult> {
  if (!Array.isArray(input.header) || input.header.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: header required" });
  }
  if (!Array.isArray(input.rows) || input.rows.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: rows required" });
  }
  if (!input.inner || typeof input.inner.printParams !== "object" || input.inner.printParams === null) {
    throw new HTTPException(400, { message: "invalid_payload: inner rule with print_params required" });
  }
  validateCustomLabelPrintParams(input.inner.printParams, input.header);
  if (input.outer) validateCustomLabelPrintParams(input.outer.printParams, input.header);

  const enrichment = await enrichRows(db, input.rows);
  const { contexts } = chunkRows(input, enrichment);

  const inner = await renderSide(db, input.inner, contexts);
  const outer = input.outer ? await renderSide(db, input.outer, contexts) : null;

  const orderNos = [...new Set(input.rows.map(orderNoOfRow).filter(Boolean))];
  const firstInnerSerial = inner.serials[0]?.blocks[0]?.start ?? 0;
  return {
    payload: {
      version: 2,
      header: input.header,
      rows: contexts,
      overrides: input.overrides ?? [],
      inner,
      outer,
    },
    orderNos,
    labelCount: inner.rendered.length,
    serialStart: firstInnerSerial,
  };
}

/** Edit path: re-render both sides from edited row contexts. Same row count
 *  keeps every serial; a grown row count appends a fresh block per counter
 *  key (old serials stay live); a shrunk count just leaves tail serials
 *  unused. Also re-resolves MPQ overrides? No — chunking already happened;
 *  edits change cell values only (owner decision: MPQ is fixed at generate). */
export async function rerenderCustomLabelPayload(
  db: AppDb,
  payload: CustomLabelPayloadV2,
  rows: Record<string, string>[]
): Promise<CustomLabelPayloadV2> {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: rows required" });
  }
  const inner = payload.inner
    ? await renderSide(db, payload.inner, rows, payload.inner.serials)
    : null;
  const outer = payload.outer
    ? await renderSide(db, payload.outer, rows, payload.outer.serials)
    : null;
  return { ...payload, rows, inner, outer };
}

// ---------------------------------------------------------------------------
// MPQ prefill for the confirm dialog (每款 part 揀 MPQ — parts master wins,
// the user edits before generate).
// ---------------------------------------------------------------------------

export interface CustomLabelMpqLookupRow {
  partKey: string;
  mpq: number | null;
  moq: number | null;
}

export async function lookupCustomLabelMpq(
  db: DbOrTx,
  partKeys: string[]
): Promise<CustomLabelMpqLookupRow[]> {
  const unique = [...new Set(partKeys.map((k) => k.trim()).filter(Boolean))];
  if (unique.length === 0) return [];
  const rows = await queryAll<{ wclItemNo: string; mpq: string | number | null; moq: string | number | null }>(
    db,
    sql`SELECT DISTINCT ON (wcl_item_no)
               wcl_item_no AS "wclItemNo", mpq, moq
        FROM parts
        WHERE wcl_item_no IN (${sql.join(unique.map((k) => sql`${k}`), sql`, `)})
        ORDER BY wcl_item_no, id`
  );
  const byKey = new Map(rows.map((r) => [r.wclItemNo, r]));
  return unique.map((partKey) => {
    const row = byKey.get(partKey);
    return {
      partKey,
      mpq: row ? extractMpq(row.mpq) : null,
      moq: row ? extractMoq(row.moq) : null,
    };
  });
}
