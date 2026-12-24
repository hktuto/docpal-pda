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
  RESERVED_CHUNK_MODE_KEY,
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
/** In-box sort column for `chunkMode: "box"` (outer-box rules): 物品序列
 *  counts items per ORDER (owner revision 2026-12-23 — it does NOT reset
 *  per box), so it is used only to order rows inside a box after sorting by
 *  (單號 → 箱序號 → 物品序列); box boundaries come from the 箱序列 column.
 *  The admin parser canon-izes the English "Item Sequence" header to this
 *  name. */
export const CUSTOM_LABEL_ITEM_SEQ_COL = "物品序列";
/** Box-boundary column for `chunkMode: "box"` (outer-box rules), owner
 *  revision 2026-12-23: format "N of M" (e.g. "1 of 2" — case-insensitive
 *  `of`, a bare "N" also accepted); N = the box index within the order. A
 *  (單號, N) change after sorting opens a new box. The admin parser
 *  canon-izes the English "Box Sequence" header to this name. */
export const CUSTOM_LABEL_BOX_SEQ_COL = "箱序列";
/** Lot column for box grouping — the admin parser canon-izes LOTNO to this
 *  shared rule-expression name (owner 2026-12-23); a file without it groups
 *  every part under lot "". */
export const CUSTOM_LABEL_LOT_COL = "lot_code";

/** Row-context field name for the CSV 物料號 — same convention as the
 *  picking engine (wcl_item_no is the business key). */
const PART_KEY_FIELD = "wcl_item_no";

// ---------------------------------------------------------------------------
// Error shapes — 400 codes with a JSON detail after "code: " so the admin can
// show part + mpq + qty in the operator's language (i18n client-side).
// ---------------------------------------------------------------------------

export type CustomLabelErrorCode =
  | "mpq_missing"
  | "mpq_not_divisible"
  | "qty_invalid"
  | "item_sequence_missing"
  | "box_sequence_missing"
  | "box_sequence_invalid";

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

/** Row-chunking mode a rule declares via the reserved print_params key
 *  `chunkMode` (owner 2026-12-23): "mpq" = per-part MPQ chunking (inner-box
 *  default), "box" = box grouping over the 物品序列 column. Each side
 *  (內箱 / 外箱) chunks by its OWN rule's mode — no global option. */
export type CustomLabelChunkMode = "mpq" | "box";

function chunkModeOf(printParams: Record<string, string>): CustomLabelChunkMode {
  return printParams[RESERVED_CHUNK_MODE_KEY] === "box" ? "box" : "mpq";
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
  /** 內箱-side row contexts (the rule's chunked surface) — one per printed
   *  inner label, the cell-edit surface. CSV columns verbatim + the
   *  enriched engine fields. */
  rows: Record<string, string>[];
  /** The ORIGINAL uploaded rows (pre-chunking). A box-mode outer side
   *  re-derives its groupings from these at every re-render, so the
   *  cell-edit surface never redefines the physical boxes. Optional only
   *  for v2 payloads archived before per-side chunking (2026-12-23). */
  sourceRows?: Record<string, string>[];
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
  /** 外箱-side label count (0 without an outer rule) — shown beside
   *  labelCount in the generate response; the archived record keeps
   *  label_count = inner count (no migration). */
  outerLabelCount: number;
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

interface PartRow {
  id: string;
  wclItemNo: string;
  partNo: string | null;
  brand: string | null;
  moq: string | number | null;
  mpq: string | number | null;
  description: string | null;
}

const PART_ROW_COLUMNS = sql`id, wcl_item_no AS "wclItemNo", part_no AS "partNo", brand, moq, mpq, description`;

/** Normalized key mirror of the picking brand-subquery pattern
 *  (upper(replace(x, ' ', ''))): case + literal-space differences are
 *  tolerated on the FALLBACK tier only. */
function normPartKey(key: string): string {
  return key.toUpperCase().replace(/ /g, "");
}

/** One master row per CSV 物料號 (owner revision 2026-12-23): the key may be
 *  a wcl_item_no OR a part_no. Resolution tiers, strictest first:
 *  ① exact (trim) wcl_item_no match — today's behavior, unchanged;
 *  ② exact part_no match (the CSV 物料號 is sometimes the MPN);
 *  ③ ONLY on a full exact miss: normalized fallback (upper + space strip,
 *  the picking brand-subquery replace pattern) over both columns —
 *  exact hits are never re-decided by it. Inside every tier the wcl column
 *  wins over part_no (avoids ambiguity when the same key exists as both);
 *  duplicates of one column pick the lowest id (the partsMasterByWcl
 *  convention). */
async function resolvePartsByKeys(
  db: DbOrTx,
  keys: string[]
): Promise<Map<string, PartRow>> {
  const unique = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
  const out = new Map<string, PartRow>();
  if (unique.length === 0) return out;
  const keySet = new Set(unique);
  const keyList = sql.join(unique.map((k) => sql`${k}`), sql`, `);

  // Exact tier: one scan over both columns; classify each row by which
  // column actually carries a key (lowest id wins a duplicate column).
  const exactRows = await queryAll<PartRow>(
    db,
    sql`SELECT ${PART_ROW_COLUMNS}
        FROM parts
        WHERE wcl_item_no IN (${keyList}) OR part_no IN (${keyList})`
  );
  const exactWcl = new Map<string, PartRow>();
  const exactPartNo = new Map<string, PartRow>();
  for (const row of exactRows) {
    if (row.wclItemNo && keySet.has(row.wclItemNo)) {
      const prev = exactWcl.get(row.wclItemNo);
      if (!prev || row.id < prev.id) exactWcl.set(row.wclItemNo, row);
    }
    if (row.partNo && keySet.has(row.partNo)) {
      const prev = exactPartNo.get(row.partNo);
      if (!prev || row.id < prev.id) exactPartNo.set(row.partNo, row);
    }
  }

  // Normalized fallback tier — only the keys the exact tier missed.
  const missed = unique.filter((k) => !exactWcl.has(k) && !exactPartNo.has(k));
  let normWcl = new Map<string, PartRow>();
  let normPartNo = new Map<string, PartRow>();
  if (missed.length > 0) {
    const normList = sql.join([...new Set(missed.map(normPartKey))].map((k) => sql`${k}`), sql`, `);
    const normRows = await queryAll<PartRow>(
      db,
      sql`SELECT ${PART_ROW_COLUMNS}
          FROM parts
          WHERE upper(replace(wcl_item_no, ' ', '')) IN (${normList})
             OR upper(replace(part_no, ' ', '')) IN (${normList})`
    );
    const normSet = new Set(missed.map(normPartKey));
    for (const row of normRows) {
      const wclNorm = row.wclItemNo ? normPartKey(row.wclItemNo) : null;
      if (wclNorm && normSet.has(wclNorm)) {
        const prev = normWcl.get(wclNorm);
        if (!prev || row.id < prev.id) normWcl.set(wclNorm, row);
      }
      const pnNorm = row.partNo ? normPartKey(row.partNo) : null;
      if (pnNorm && normSet.has(pnNorm)) {
        const prev = normPartNo.get(pnNorm);
        if (!prev || row.id < prev.id) normPartNo.set(pnNorm, row);
      }
    }
  }

  for (const key of unique) {
    const row =
      exactWcl.get(key) ??
      exactPartNo.get(key) ??
      normWcl.get(normPartKey(key)) ??
      normPartNo.get(normPartKey(key));
    if (row) out.set(key, row);
  }
  return out;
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

  const partByPartKey = await resolvePartsByKeys(
    db,
    [...new Set([...pairs.values()].map((p) => p.partKey))]
  );

  const custResults = await lookupCustItems(
    db,
    [...pairs.values()].map((p) => ({ orderNo: p.orderNo, wclItemNo: p.partKey }))
  );
  const custByKey = new Map(custResults.map((r) => [`${r.orderNo}|${r.wclItemNo}`, r]));

  for (const [key, { orderNo, partKey }] of pairs) {
    const part = partByPartKey.get(partKey);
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

// Box grouping (chunkMode "box", owner revision 2026-12-23): box boundaries
// come from the **箱序列** column ("N of M", e.g. "1 of 2"), NOT from
// 物品序列 = 1 — 物品序列 counts items per ORDER, so an order spanning
// several boxes never resets to 1 and the old detection broke on it. Rows
// are SORTED first — (單號 → 箱序號 → 物品序列), 箱序號 and 物品序列
// numerically, stable ties keep upload order — then a new box opens
// whenever the (單號, 箱序號) pair changes. 物品序列's role is in-box
// ordering only. Grouping key = (單號 × 箱序號 × 物料號 × lot_code) — the
// same box index under a different order never merges. Within one box,
// every (物料號 × lot_code) combination = ONE outer label: [qty] = the
// group's quantity sum, every other field value = the group's FIRST row.
// Sorting makes same part+lot rows inside a box adjacent, so non-adjacent
// upload rows of one box still merge. No MPQ divisibility here — box labels
// carry the summed quantity, so overrides are irrelevant for box sides. A
// box-mode file without the 物品序列 column fails loudly
// (item_sequence_missing), without 箱序列 → box_sequence_missing; a
// 箱序列 value that parses as neither "N of M" nor a bare N →
// box_sequence_invalid.

/** "2 of 3" → { boxNo: 2, total: 3 }; a bare "2" → { boxNo: 2, total: null }.
 *  Case-insensitive `of`, whitespace tolerated; null when unparseable. */
function parseBoxSeq(raw: string): { boxNo: number; total: number | null } | null {
  const m = raw.trim().match(/^(\d+)\s*(?:of\s*(\d+))?$/i);
  if (!m) return null;
  return { boxNo: Number(m[1]), total: m[2] != null ? Number(m[2]) : null };
}

/** Numeric 物品序列 for sorting; unparseable values sort last (never a
 *  hard error — the column's only role is in-box ordering). */
function itemSeqOf(row: Record<string, string>): number {
  const n = Number(String(row[CUSTOM_LABEL_ITEM_SEQ_COL] ?? "").trim());
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

function boxGroupRows(
  input: { header: string[]; rows: Record<string, string>[] },
  enrichment: Map<string, Enrichment>
): { contexts: Record<string, string>[] } {
  if (!input.header.includes(CUSTOM_LABEL_ITEM_SEQ_COL)) {
    throw new CustomLabelRowError("item_sequence_missing", { part: "", row: 0, qty: 0 });
  }
  if (!input.header.includes(CUSTOM_LABEL_BOX_SEQ_COL)) {
    throw new CustomLabelRowError("box_sequence_missing", { part: "", row: 0, qty: 0 });
  }
  // Validate rows in UPLOAD order first — error rows report their original
  // 1-based index, not the post-sort position.
  for (const [i, row] of input.rows.entries()) {
    const rowNum = i + 1;
    const partKey = partKeyOfRow(row);
    const qty = Math.trunc(Number(row[CUSTOM_LABEL_QTY_COL] ?? "0"));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new CustomLabelRowError("qty_invalid", { part: partKey, qty: Number(row[CUSTOM_LABEL_QTY_COL] ?? 0) || 0, row: rowNum });
    }
    if (!parseBoxSeq(String(row[CUSTOM_LABEL_BOX_SEQ_COL] ?? ""))) {
      throw new CustomLabelRowError("box_sequence_invalid", { part: partKey, qty, row: rowNum });
    }
  }
  const sorted = input.rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const oa = orderNoOfRow(a.row);
      const ob = orderNoOfRow(b.row);
      if (oa !== ob) return oa < ob ? -1 : 1;
      const ba = parseBoxSeq(String(a.row[CUSTOM_LABEL_BOX_SEQ_COL] ?? ""))?.boxNo ?? Number.MAX_SAFE_INTEGER;
      const bb = parseBoxSeq(String(b.row[CUSTOM_LABEL_BOX_SEQ_COL] ?? ""))?.boxNo ?? Number.MAX_SAFE_INTEGER;
      if (ba !== bb) return ba - bb;
      const sa = itemSeqOf(a.row);
      const sb = itemSeqOf(b.row);
      if (sa !== sb) return sa - sb;
      return a.i - b.i;
    })
    .map((e) => e.row);

  const contexts: Record<string, string>[] = [];
  interface BoxGroup {
    first: Record<string, string>;
    partKey: string;
    lotCode: string;
    qty: number;
  }
  // Grouping key includes order + box, so a single accumulation map over the
  // sorted rows is enough — equal keys are adjacent after sorting, and
  // insertion order = box order.
  const groups = new Map<string, BoxGroup>();
  for (const row of sorted) {
    const orderNo = orderNoOfRow(row);
    const boxNo = parseBoxSeq(String(row[CUSTOM_LABEL_BOX_SEQ_COL] ?? ""))!.boxNo;
    const partKey = partKeyOfRow(row);
    const qty = Math.trunc(Number(row[CUSTOM_LABEL_QTY_COL] ?? "0"));
    const lotCode = (row[CUSTOM_LABEL_LOT_COL] ?? "").trim();
    const gkey = `${orderNo}|${boxNo}|${partKey}|${lotCode}`;
    const group = groups.get(gkey);
    if (group) {
      group.qty += qty;
    } else {
      groups.set(gkey, { first: row, partKey, lotCode, qty });
    }
  }
  for (const g of groups.values()) {
    const e = enrichment.get(`${orderNoOfRow(g.first)}|${g.partKey}`);
    contexts.push({
      ...g.first,
      qty: String(g.qty),
      [PART_KEY_FIELD]: g.partKey,
      order_no: orderNoOfRow(g.first),
      part_no: e?.partNo ?? "",
      brand: e?.brand ?? "",
      moq: e?.moq != null ? String(e.moq) : "",
      mpq: e?.mpq != null ? String(e.mpq) : "",
      cus_item_no: e?.cusItemNo ?? "",
      delivery_date: e?.deliveryDate ?? "",
      print_date: new Date().toISOString().slice(0, 10),
    });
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
  const mappingEntries = Object.entries(side.printParams).filter(
    ([param]) => param !== RESERVED_CHUNK_MODE_KEY
  );
  for (const [, expr] of mappingEntries) {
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
    for (const [param, expr] of mappingEntries) {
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
  // Per-side chunking (owner 2026-12-23): each side chunks by its OWN
  // rule's `chunkMode` — 內箱 default "mpq"; an 外箱 box rule ("box")
  // sorts (單號 → 箱序號 → 物品序列) and groups (單號 × 箱序號 ×
  // 物料號 × lot_code) combinations off the 箱序列 column.
  const innerMode = chunkModeOf(input.inner.printParams);
  const { contexts: innerContexts } =
    innerMode === "box" ? boxGroupRows(input, enrichment) : chunkRows(input, enrichment);
  let outerContexts: Record<string, string>[] = [];
  if (input.outer) {
    const outerMode = chunkModeOf(input.outer.printParams);
    outerContexts = outerMode === "box" ? boxGroupRows(input, enrichment).contexts : innerContexts;
  }

  const inner = await renderSide(db, input.inner, innerContexts);
  const outer = input.outer ? await renderSide(db, input.outer, outerContexts) : null;

  const orderNos = [...new Set(input.rows.map(orderNoOfRow).filter(Boolean))];
  const firstInnerSerial = inner.serials[0]?.blocks[0]?.start ?? 0;
  return {
    payload: {
      version: 2,
      header: input.header,
      rows: innerContexts,
      sourceRows: input.rows,
      overrides: input.overrides ?? [],
      inner,
      outer,
    },
    orderNos,
    labelCount: inner.rendered.length,
    outerLabelCount: outer?.rendered.length ?? 0,
    serialStart: firstInnerSerial,
  };
}

/** Edit path: re-render both sides. Same row count keeps every serial; a
 *  grown row count appends a fresh block per counter key (old serials stay
 *  live); a shrunk count just leaves tail serials unused — per SIDE:
 *  the edited rows are the 內箱 (mpq-mode) context surface; a box-mode
 *  外箱 re-derives its groups from payload.sourceRows instead (the cell
 *  edit surface never redefines the physical boxes — outer serials simply
 *  roll over unchanged). Pre-2026-12-23 v2 payloads without sourceRows
 *  keep the old shared-context behavior (outer renders from the edited
 *  rows). Also re-resolves MPQ overrides? No — chunking already happened;
 *  edits change cell values only (owner decision: MPQ is fixed at
 *  generate). */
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
  let outer: CustomLabelSide | null = null;
  if (payload.outer) {
    let outerContexts = rows;
    if (chunkModeOf(payload.outer.printParams) === "box" && payload.sourceRows) {
      const enrichment = await enrichRows(db, payload.sourceRows);
      outerContexts = boxGroupRows({ header: payload.header, rows: payload.sourceRows }, enrichment).contexts;
    }
    outer = await renderSide(db, payload.outer, outerContexts, payload.outer.serials);
  }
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

/** Confirm-dialog MPQ prefill (每款 part 揀 MPQ — parts master wins, the user
 *  edits before generate). Same key resolution as the engine enrichment:
 *  the CSV 物料號 may be a wcl_item_no OR a part_no (wcl priority on a
 *  double hit — resolvePartsByKeys). */
export async function lookupCustomLabelMpq(
  db: DbOrTx,
  partKeys: string[]
): Promise<CustomLabelMpqLookupRow[]> {
  const unique = [...new Set(partKeys.map((k) => k.trim()).filter(Boolean))];
  const byKey = await resolvePartsByKeys(db, unique);
  return unique.map((partKey) => {
    const row = byKey.get(partKey);
    return {
      partKey,
      mpq: row ? extractMpq(row.mpq) : null,
      moq: row ? extractMoq(row.moq) : null,
    };
  });
}
