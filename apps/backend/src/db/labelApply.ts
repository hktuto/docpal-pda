// Label apply + verify (spec 2026-11-28-labeling-apply-verify-design.md):
// printed inner labels are applied onto the goods at the LABELING stage (貼標)
// with one-by-one pairing — scan the printed label QR (+ the product reel it
// goes onto); one scan = one label = one MOQ. A labeled order's packages must
// all be applied before pack accepts scans (pack gate, see pack.ts).

import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import type { DbOrTx } from "./query.js";
import { labelApplyRecords } from "./schema/index.js";
import { queryAll, queryGet, queryRun } from "./query.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { normalizePartNo } from "../decode/codecs.js";
import { buildProductReelIdentity, buildReelIdentity } from "./reelIdentity.js";
import { emitEvent } from "./events.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { resolveLabelPrintRulesForOrder, type LabelPrintRuleMatch } from "./labelPrint.js";
import { lookupCustItems, lookupWclItemByCusItem } from "./custItemLookup.js";
import { decodeScan } from "../decode/index.js";
import {
  dateCodeCompareKey,
  isDeriveVerifyConfig,
  isUsableVerifyConfig,
  looseEqual,
  parseLabelWithTemplate,
  roleOf,
  tokenizeVerifyTemplate,
  unshiftOffsetPatternValues,
  VERIFY_IDENTITY_ROLES,
  type TemplateLookupToken,
  type TemplateToken,
  type VerifyConfig,
  type VerifyRole,
} from "./labelVerify.js";
import { loadLabelMappingContents, type LoadedLabelMapping } from "./labelMapping.js";
import { effectiveDeriveConfig } from "./labelVerifyDerive.js";
import { isUsablePrintParams } from "./labelPrintMapping.js";
// Cyclic import (picking ⇄ labelApply) is safe: logTransition is a hoisted
// function declaration, used only at call time.
import { logTransition } from "./picking.js";

interface PayloadRow {
  packageId?: string | null;
  params?: Record<string, unknown>;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

/** Label raw for a payload row: a designated qr param first (derive-mode
 *  rules, spec 2026-12-06 — the explicit「邊個 param 係 QR 值」setting), then
 *  the known QR param keys (qrcode1/qrcode2/barcodeValue/raw), then the
 *  LONGEST string param — jsonb re-orders object keys by length, so
 *  positional order is meaningless (found 2026-11-28: the serial "S-1" beat
 *  "RAW-INNER-1"). */
export function labelRawOf(el: PayloadRow, qrParam?: string | null): string {
  const params = el.params ?? {};
  if (qrParam) {
    const v = str(params[qrParam]);
    if (v !== "") return v;
  }
  for (const key of ["qrcode1", "qrcode2", "barcodeValue", "raw"]) {
    const v = str(params[key]);
    if (v !== "") return v;
  }
  const values = Object.values(params).map((v) => str(v)).filter((v) => v !== "");
  return values.sort((a, b) => b.length - a.length)[0] ?? "";
}

export interface LabelApplyEntry {
  labelPrintId: string;
  rowIndex: number;
  packageId: string;
  /** The QR content the operator scans (exact-match key). */
  raw: string;
  /** MOQ pcs per label. */
  qtyPerLabel: number;
  applied: boolean;
  /** Package part (scanned part when pick-time decode found one). */
  partNo: string;
  /** Package wcl item no (the operator-facing product code). */
  wclItemNo: string;
}

/** The order's printed inner labels with apply state — the labeling page's
 *  pairing list and the pack detail's printedLabels rows. `qrParam` (derive
 *  verify mode) reads the raw from the designated param; absent = the
 *  known-keys/longest heuristic (legacy + display-only callers). */
export async function listPrintedLabels(db: AppDb, orderId: string, qrParam?: string | null): Promise<LabelApplyEntry[]> {
  const prints = await queryAll<{ id: string; ruleId: string; printMode: string | null; expectedLabelCount: number; payload: PayloadRow[] }>(
    db,
    sql`SELECT id, rule_id AS "ruleId", print_mode AS "printMode",
               expected_label_count AS "expectedLabelCount", payload
        FROM label_prints
        WHERE picking_order_id = ${orderId} AND label_type IN ('item', 'item_box')
        ORDER BY created_date, id`
  );
  if (prints.length === 0) return [];
  const arRows = await queryAll<{ labelPrintId: string; rowIndex: number }>(
    db,
    sql`SELECT label_print_id AS "labelPrintId", row_index AS "rowIndex" FROM label_apply_records
        WHERE label_print_id IN (SELECT id FROM label_prints WHERE picking_order_id = ${orderId})`
  );
  // Supersede semantics (2026-12-08, SZ GZ2612-0165): a re-print REPLACES
  // the expected label set — only the LATEST batch/reprint run per rule
  // counts, or the apply list / gate / check progress double after a
  // reprint (2 runs × 40 labels showed as 80). Inline rows (print = apply
  // = verify, one label per row) always stand. Legacy NULL-mode rows count
  // as batch — no warehouse runs inline mode (flow config check
  // 2026-12-08), so no legacy inline rows exist; a single-label batch run
  // must NOT be mistaken for inline (it would resurrect superseded runs).
  const applied = new Map<string, Set<number>>();
  for (const r of arRows) {
    if (!applied.has(r.labelPrintId)) applied.set(r.labelPrintId, new Set());
    applied.get(r.labelPrintId)!.add(r.rowIndex);
  }
  const latestBatchByRule = new Map<string, string>(); // ruleId → print id
  for (const p of prints) {
    if (p.printMode !== "inline") latestBatchByRule.set(p.ruleId, p.id); // ordered asc → last wins
  }
  const visible = prints.filter((p) => p.printMode === "inline" || latestBatchByRule.get(p.ruleId) === p.id);
  const packageIds = [...new Set(prints.flatMap((lp) => lp.payload.map((el) => el?.packageId).filter(Boolean) as string[]))];
  const packageParts = new Map<string, string>();
  if (packageIds.length > 0) {
    const parts = await queryAll<{ id: string; partNo: string; wclItemNo: string }>(
      db,
      sql`SELECT pp.id,
                 COALESCE(NULLIF(pp.scanned_part_no, ''), pmi.part_no, pp.picking_part_no) AS "partNo",
                 COALESCE(NULLIF(pp.scanned_wcl_item_no, ''), pmi.wcl_item_no, pp.picking_part_no) AS "wclItemNo"
          FROM picking_packages pp
          LEFT JOIN parts pmi ON pmi.wcl_item_no = COALESCE(NULLIF(pp.scanned_wcl_item_no, ''), pp.picking_part_no)
          WHERE pp.id IN (${sql.join(packageIds.map((id) => sql`${id}`), sql`, `)})`
    );
    for (const r of parts) packageParts.set(r.id, `${r.partNo ?? ""}\u0000${r.wclItemNo ?? ""}`);
  }
  const out: LabelApplyEntry[] = [];
  for (const lp of visible) {
    lp.payload.forEach((el, rowIndex) => {
      if (!el?.packageId) return;
      out.push({
        labelPrintId: lp.id,
        rowIndex,
        packageId: el.packageId,
        raw: labelRawOf(el, qrParam),
        qtyPerLabel: Number(el.params?.qty) > 0 ? Number(el.params?.qty) : 1,
        applied: applied.get(lp.id)?.has(rowIndex) ?? false,
        partNo: packageParts.get(el.packageId)?.split("\u0000")[0] ?? "",
        wclItemNo: packageParts.get(el.packageId)?.split("\u0000")[1] ?? ""
      });
    });
  }
  return out;
}

/** Un-applied printed-label count for a labeled order — the pack gate (0 =
 *  labeling apply complete, pack may proceed). External verify targets (qty
 *  budget) count in too when the external rule carries the verify settings. */
export async function unappliedLabelCount(db: DbOrTx, orderId: string): Promise<number> {
  const labels = await listPrintedLabels(db, orderId);
  let count = labels.filter((l) => !l.applied).length;
  const external = await listExternalVerifyTargets(db, orderId);
  if (external) count += external.targets.reduce((sum, t) => sum + t.remaining, 0);
  return count;
}

/** True when the order still matches an item-type internal label rule (the
 *  "requires printed inner labels" definition), or an external rule carrying
 *  verify settings (customer labels verify too, spec 2026-12-04). */
export async function isLabelRequiredOrder(db: DbOrTx, orderId: string): Promise<boolean> {
  const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
  const internal = matches.some((m) => m.labelType === "item" && m.labelSource === "internal");
  if (internal) return true;
  return matches.some(
    (m) => (m.labelType === "item" || m.labelType === "item_box") && isUsableVerifyConfig(m.verifyConfig)
  );
}

/** True when the order has pairing work (printed inner labels OR external
 *  verify targets) — finishLabeling's check-queue condition. */
export async function hasPairingWork(db: DbOrTx, orderId: string): Promise<boolean> {
  if ((await listPrintedLabels(db, orderId)).length > 0) return true;
  return (await listExternalVerifyTargets(db, orderId)) !== null;
}

export interface VerifyLabelApplyResult {
  applied: number;
  packageVerified: boolean;
  /** The paired reel's qty is not a MOQ multiple — data alert (display only). */
  moqWarning: boolean;
  moq: number;
  reelQty: number;
  /** Template mode (spec 2026-12-04): the parsed label fields and the
   *  per-field compare report. Absent on the legacy raw-match branch. */
  parsed?: Record<string, string | null>;
  compared?: LabelFieldCompare[];
}

/** One field's label-vs-expected outcome for the PDA per-field diff. */
export interface LabelFieldCompare {
  field: string;
  labelValue: string | null;
  expected: string | null;
  status: "match" | "mismatch" | "skipped";
}

// ---------------------------------------------------------------------------
// Template verify engine (spec 2026-12-04-label-verify-template-decode):
// truth source = rule template parse + expected-value comparison, one engine
// for internal AND external labels. Rules without verify settings keep the
// legacy raw-exact-match branch below, untouched.
// ---------------------------------------------------------------------------

/** Structured 409 body (same shape as pack.ts label_item_mismatch) — the PDA
 *  renders the per-field diff from it. */
function verifyError(status: 409, body: Record<string, unknown>): HTTPException {
  return new HTTPException(status, {
    res: new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  });
}

export interface VerifyRuleSelection {
  match: LabelPrintRuleMatch;
  config: VerifyConfig;
  source: "internal" | "external";
  /** "manual" = stored template (2026-12-04); "derive" = runtime-derived
   *  from print_params[qrParam] (spec 2026-12-06). */
  mode: "manual" | "derive";
  /** The designated QR-value param (derive mode) — payload rows read their
   *  raw from it instead of the labelRawOf heuristic. */
  qrParam: string | null;
}

/** The order's verify rule, walked in match order (internal preferred over
 *  external, decision 2026-12-05):
 *
 *  1. a rule with a stored `verify_config.template` → manual template mode
 *     (2026-12-04 engine, byte-for-byte);
 *  2. a rule with the derive shape ({source:"derive", qrParam}) + usable
 *     print_params → derive mode: the template derives at RESOLVE TIME
 *     (never stored — spec 2026-12-06);
 *  3. else → the legacy raw-exact-match branch.
 *
 *  A derive rule whose derivation breaks (mapping edited to a non-derivable
 *  expression, param removed) degrades: the next matched rule is tried, then
 *  the legacy branch — degrade, not block (same pattern as the product-QR
 *  decode). */
export async function resolveVerifyRule(db: DbOrTx, orderId: string): Promise<VerifyRuleSelection | null> {
  const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
  const items = matches.filter((m) => m.labelType === "item" || m.labelType === "item_box");
  const ordered = [...items.filter((m) => m.labelSource !== "external"), ...items.filter((m) => m.labelSource === "external")];
  for (const m of ordered) {
    const raw = m.verifyConfig as VerifyConfig | null;
    if (!raw || typeof raw !== "object") continue;
    if (isUsableVerifyConfig(raw)) {
      return { match: m, config: raw, source: m.labelSource === "external" ? "external" : "internal", mode: "manual", qrParam: null };
    }
    if (isDeriveVerifyConfig(raw) && isUsablePrintParams(m.printParams)) {
      const effective = effectiveDeriveConfig(raw, m.printParams as Record<string, string>);
      if ("config" in effective) {
        return {
          match: m,
          config: effective.config,
          source: m.labelSource === "external" ? "external" : "internal",
          mode: "derive",
          qrParam: (raw as VerifyConfig).qrParam!.trim(),
        };
      }
      console.warn(`[labelVerify] derive rule ${m.ruleId} degraded: ${effective.error}`);
    }
  }
  return null;
}

interface VerifyCandidate {
  id: string;
  qty: number;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  moq: number | null;
}

/** The order's non-cancelled packages with identity + batch expected values
 *  (scanned values preferred — the same anchor source the pack re-scan
 *  compare uses) and the master MOQ. */
async function loadVerifyCandidates(tx: DbOrTx, orderId: string): Promise<VerifyCandidate[]> {
  return queryAll<VerifyCandidate>(
    tx,
    sql`
      SELECT pp.id, pp.qty,
             COALESCE(pp.scanned_part_no, pi.part_no, pp.picking_part_no) AS "partNo",
             COALESCE(pp.scanned_wcl_item_no, pm.wcl_item_no, pp.picking_part_no) AS "wclItemNo",
             COALESCE(NULLIF(pp.scanned_date_code, ''), pp.date_code) AS "dateCode",
             COALESCE(NULLIF(pp.scanned_lot_code, ''), pp.lot_code) AS "lotCode",
             COALESCE(NULLIF(pp.scanned_coo, ''), pp.coo) AS "coo",
             pmi.moq
      FROM picking_packages pp
      LEFT JOIN picking_items pi ON pi.id = pp.picking_item_id AND pi.status <> 'cancelled'
      LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = COALESCE(NULLIF(pp.scanned_wcl_item_no, ''), pi.part_no, pp.picking_part_no)
      LEFT JOIN parts pmi ON pmi.wcl_item_no = COALESCE(NULLIF(pp.scanned_wcl_item_no, ''), pi.part_no, pp.picking_part_no)
      WHERE pp.picking_order_id = ${orderId}
      ORDER BY pp.created_date, pp.id
    `
  );
}

export interface ExternalVerifyTarget {
  packageId: string;
  partNo: string;
  wclItemNo: string;
  /** Budget: the package qty (rule template carries a qty field) or 1. */
  qty: number;
  appliedQty: number;
  remaining: number;
}

/** Per-package external pairing targets (external verify rule only):
 *  applied = the sum of NULL-pair apply-record qtys for the package.
 *  Internal-rule orders return null (their pairing list is the payload
 *  rows). */
export async function listExternalVerifyTargets(
  db: DbOrTx,
  orderId: string
): Promise<{ source: "external"; targets: ExternalVerifyTarget[]; codeType: string | null } | null> {
  const rule = await resolveVerifyRule(db, orderId);
  if (!rule || rule.source !== "external") return null;
  const candidates = await loadVerifyCandidates(db, orderId);
  const hasQtyField = rule.config.fields.some((f) => roleOf(f) === "qty");
  const appliedRows = candidates.length
    ? await queryAll<{ packageId: string; appliedQty: number }>(
        db,
        sql`SELECT package_id AS "packageId", SUM(COALESCE(qty, 1))::int AS "appliedQty"
            FROM label_apply_records
            WHERE label_print_id IS NULL
              AND package_id IN (${sql.join(candidates.map((c) => sql`${c.id}`), sql`, `)})
            GROUP BY package_id`
      )
    : [];
  const appliedByPkg = new Map(appliedRows.map((r) => [r.packageId, r.appliedQty]));
  const targets = candidates.map((c) => {
    const budget = hasQtyField ? c.qty : 1;
    const appliedQty = Math.min(appliedByPkg.get(c.id) ?? 0, budget);
    return {
      packageId: c.id,
      partNo: c.partNo ?? "",
      wclItemNo: c.wclItemNo ?? "",
      qty: budget,
      appliedQty,
      remaining: Math.max(budget - appliedQty, 0),
    };
  });
  return { source: "external", targets, codeType: rule.config.codeType ?? null };
}

/** Which field keys the config maps to a builtin verify role. */
function fieldKeysByRole(config: VerifyConfig): Map<VerifyRole, string[]> {
  const map = new Map<VerifyRole, string[]>();
  for (const f of config.fields) {
    const role = roleOf(f);
    if ((VERIFY_IDENTITY_ROLES as readonly string[]).includes(role) || ["qty", "coo", "date_code", "lot_code"].includes(role)) {
      const list = map.get(role as VerifyRole) ?? [];
      list.push(f.key);
      map.set(role as VerifyRole, list);
    }
  }
  return map;
}

/** Compare the parsed label fields against the target package's expected
 *  values (spec Part 2): identity roles are hard gates; batch roles reject
 *  only when BOTH sides carry a value; custom fields are skipped. */
async function compareLabelFields(
  tx: DbOrTx,
  input: {
    config: VerifyConfig;
    /** The parsed template tokens (owner 2026-12-25): inline label_mapping
     *  lookup tokens live here, not in config.fields. */
    tokens: TemplateToken[];
    /** Preloaded label_mapping tables — verifyLabelApplyTemplate loads ONCE
     *  per run (the identity reverse-lookup shares the same map); absent =
     *  load here. */
    lookupTables?: Map<string, LoadedLabelMapping>;
    parsed: Record<string, string | null>;
    orderNo: string;
    target: VerifyCandidate;
    /** The qty unit this label is applied as (payload-row qty for internal
     *  applies, the package's remaining budget for external ones). */
    qtyExpected: number | null;
    /** "equal" = payload-row equality (internal); "budget" = each label ≤
     *  the remaining budget (external). */
    qtyMode: "equal" | "budget";
    /** Product-scan decoded values (best effort) — fill batch gaps only. */
    product?: { qty?: number | null; coo?: string | null; dateCode?: string | null; lotCode?: string | null } | null;
  }
): Promise<LabelFieldCompare[]> {
  const { config, parsed, target } = input;
  const keysByRole = fieldKeysByRole(config);
  const out: LabelFieldCompare[] = [];
  const push = (field: string, labelValue: string | null, expected: string | null, status: LabelFieldCompare["status"]) =>
    out.push({ field, labelValue, expected, status });

  // Identity roles: expected from the package identity (the candidate was
  // SELECTED by these, so they compare equal unless partially provided).
  const cusItemKey = keysByRole.get("cus_item_no")?.[0];
  const cusExpected = cusItemKey
    ? (await lookupCustItems(tx, [{ orderNo: input.orderNo, wclItemNo: target.wclItemNo ?? target.partNo }]))[0]
        ?.custItemNumber ?? null
    : null;
  for (const role of VERIFY_IDENTITY_ROLES) {
    const key = keysByRole.get(role)?.[0];
    if (!key) continue;
    const labelValue = parsed[key];
    if (labelValue == null) continue; // optional field absent
    let expected: string | null = null;
    let matched = false;
    if (role === "part_no") {
      expected = target.partNo;
      matched = normalizePartNo(labelValue) === normalizePartNo(expected ?? "");
    } else if (role === "wcl_item_no") {
      expected = target.wclItemNo;
      matched = expected != null && normalizePartNo(labelValue) === normalizePartNo(expected);
    } else {
      expected = cusExpected;
      matched = expected != null && looseEqual(labelValue, expected);
    }
    push(key, labelValue, expected, matched ? "match" : "mismatch");
  }

  // Batch roles: both-present soft compare.
  const batchExpected: Partial<Record<"coo" | "date_code" | "lot_code", string | null>> = {
    coo: target.coo ?? input.product?.coo ?? null,
    date_code: target.dateCode ?? input.product?.dateCode ?? null,
    lot_code: target.lotCode ?? input.product?.lotCode ?? null,
  };
  for (const role of ["coo", "date_code", "lot_code"] as const) {
    const key = keysByRole.get(role)?.[0];
    if (!key) continue;
    const labelValue = parsed[key];
    const expected = batchExpected[role] ?? null;
    if (labelValue == null || (expected ?? "") === "") {
      if (labelValue != null || expected) push(key, labelValue, expected, "skipped");
      continue;
    }
    const matched =
      role === "date_code"
        ? dateCodeCompareKey(labelValue) !== null &&
          dateCodeCompareKey(labelValue) === dateCodeCompareKey(expected)
        : looseEqual(labelValue, expected);
    push(key, labelValue, expected, matched ? "match" : "mismatch");
  }

  // qty: hard gate (decision 2026-12-05) against the qty unit. Internal =
  // the payload row's qty (equality — the row IS the label's qty);
  // external = the package's remaining budget (each label ≤ remaining, the
  // cumulative sum reaching the package qty completes it).
  const qtyKey = keysByRole.get("qty")?.[0];
  if (qtyKey) {
    const labelValue = parsed[qtyKey];
    const qty = Number(labelValue);
    if (labelValue == null || !Number.isFinite(qty) || qty <= 0) {
      push(qtyKey, labelValue, input.qtyExpected != null ? String(input.qtyExpected) : null, "mismatch");
    } else if (input.qtyExpected != null) {
      const matched = input.qtyMode === "budget" ? qty <= input.qtyExpected : qty === input.qtyExpected;
      push(qtyKey, labelValue, String(input.qtyExpected), matched ? "match" : "mismatch");
    }
    // No qty unit (defensive — callers always pass one in template mode).
  }

  // Custom/informational fields: parsed for the diff, never compared.
  for (const f of config.fields) {
    if (roleOf(f) !== "custom") continue;
    if (parsed[f.key] != null) push(f.key, parsed[f.key], null, "skipped");
  }

  // Inline label_mapping lookup tokens (owner 2026-12-25): the scanned
  // slot's value compares (looseEqual) against the label_mapping value for
  // the TARGET package — the table's key_fields join over the package's
  // identity/batch values (wcl_item_no is the common key). Resolution miss
  // (unknown table / key not found / .field on a scalar value) →
  // "skipped" — a mapping gap never blocks the scan (never-block
  // convention). A parsed-but-different value IS a mismatch (same as the
  // batch roles); an empty/absent parsed slot is skipped (nothing
  // asserted). Not an identity role — this runs after target selection
  // and cannot satisfy the template's identity requirement.
  const lookupTokens = input.tokens.filter(
    (t): t is TemplateLookupToken => typeof t !== "string" && t.kind === "lookup"
  );
  if (lookupTokens.length > 0) {
    const tables = input.lookupTables ?? (await loadLabelMappingContents(tx, lookupTokens.map((t) => t.table)));
    const targetValues: Record<string, string> = {
      wcl_item_no: target.wclItemNo ?? "",
      part_no: target.partNo ?? "",
      qty: String(target.qty),
      date_code: target.dateCode ?? "",
      lot_code: target.lotCode ?? "",
      coo: target.coo ?? "",
    };
    for (const t of lookupTokens) {
      const labelValue = parsed[t.key] ?? null;
      if (labelValue == null || labelValue === "") {
        push(t.key, labelValue, null, "skipped");
        continue;
      }
      const tbl = tables.get(t.table);
      const key = tbl?.keyFields?.length
        ? tbl.keyFields.map((f) => targetValues[f] ?? "").join("|")
        : "";
      const raw = tbl?.content?.[key];
      let expected: string | null = null;
      if (t.field !== null) {
        // "@table.field": only object-shaped values carry entries; a
        // scalar value — or a missing key / entry — is a resolution miss.
        if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
          const sub = (raw as Record<string, unknown>)[t.field];
          expected = sub === undefined || sub === null ? null : String(sub);
        }
      } else {
        // Bare "[@table]": scalar values only (an object value has no
        // single string shape).
        expected = raw === undefined || raw === null || typeof raw === "object" ? null : String(raw);
      }
      if (expected === null || expected === "") {
        push(t.key, labelValue, null, "skipped");
        continue;
      }
      push(t.key, labelValue, expected, looseEqual(labelValue, expected) ? "match" : "mismatch");
    }
  }
  return out;
}

/** The template branch of verifyLabelApply. Any hard-gate mismatch → 409
 *  label_verify_mismatch with the per-field diff; parse failures → 409
 *  label_unparsable. */
async function verifyLabelApplyTemplate(
  tx: DbOrTx,
  db: AppDb,
  input: { orderId: string; raw: string; productRaw?: string | null; actorId: string },
  rule: VerifyRuleSelection
): Promise<VerifyLabelApplyResult> {
  const { config } = rule;
  let tokens: ReturnType<typeof tokenizeVerifyTemplate>;
  try {
    tokens = tokenizeVerifyTemplate(config.template);
  } catch (e) {
    throw verifyError(409, { error: "label_unparsable", message: (e as Error).message });
  }
  let parsedLabel: ReturnType<typeof parseLabelWithTemplate>;
  try {
    parsedLabel = parseLabelWithTemplate(tokens, input.raw);
  } catch (e) {
    throw verifyError(409, { error: "label_unparsable", message: (e as Error).message });
  }
  if (!parsedLabel.ok) {
    throw verifyError(409, { error: "label_unparsable", ...parsedLabel.error });
  }
  const parsed = parsedLabel.parsed.values;
  // Date patterns with an offset arg: the printed value was the underlying
  // date shifted by +N days — rewind to the underlying date before any
  // compare (mirror of the print render, 2026-12-21; non-date passthroughs
  // re-parse to null inside the helper and stay untouched).
  unshiftOffsetPatternValues(tokens, parsed);
  const keysByRole = fieldKeysByRole(config);

  // Identity: resolve cus_item_no → our wcl item no (reverse chain) so the
  // target selection can run on part keys alone.
  const cusRaw = parsed[keysByRole.get("cus_item_no")?.[0] ?? ""];
  let cusWcl: string | null = null;
  if (cusRaw) {
    const orderNoRow = await queryGet<{ orderNo: string }>(
      tx,
      sql`SELECT order_no AS "orderNo" FROM picking_orders WHERE id = ${input.orderId}`
    );
    const map = await lookupWclItemByCusItem(tx, orderNoRow?.orderNo ?? "", [cusRaw]);
    cusWcl = map.get(cusRaw.trim()) ?? null;
  }

  // Inline lookup tokens: ONE batched label_mapping load per run, shared by
  // the identity reverse-lookup here and compareLabelFields below (owner
  // 2026-12-25 lookup-as-identity).
  const lookupTokens = tokens.filter(
    (t): t is TemplateLookupToken => typeof t !== "string" && t.kind === "lookup"
  );
  const lookupTables = lookupTokens.length
    ? await loadLabelMappingContents(tx, lookupTokens.map((t) => t.table))
    : new Map<string, LoadedLabelMapping>();

  // Identity via lookup tokens: the scanned slot's value is reverse-mapped
  // through the table content (field value → the table's key_fields identity
  // component). Only identity-capable key_fields count (wcl_item_no
  // preferred, part_no fallback; composite keys use the identity component
  // position); a table without one contributes NO identity (forward compare
  // only — spec choice: no DB check at save time, the pure validator cannot
  // see key_fields). Reverse MISS with a parsed value = identity
  // unresolvable → hard label_verify_mismatch (expected null) — the mapping
  // is the identity source of truth here, this is NOT never-block. Multiple
  // entries mapping to the same scan value yield multiple wcl/part keys →
  // the existing multiple-candidate selection applies.
  const looseKey = (v: string): string => v.trim().toUpperCase();
  const lookupIdentities: {
    field: string;
    role: VerifyRole;
    scanValue: string;
    values: string[];
  }[] = [];
  for (const t of lookupTokens) {
    const scanValue = parsed[t.key];
    if (scanValue == null || scanValue === "") continue; // optional/absent slot — no identity claim
    const tbl = lookupTables.get(t.table);
    const keyFields = tbl?.keyFields ?? [];
    const wclIdx = keyFields.indexOf("wcl_item_no");
    const partIdx = keyFields.indexOf("part_no");
    const idIdx = wclIdx >= 0 ? wclIdx : partIdx;
    if (idIdx < 0) continue; // not identity-capable — forward compare only
    const role: VerifyRole = wclIdx >= 0 ? "wcl_item_no" : "part_no";
    const values = new Set<string>();
    for (const [key, value] of Object.entries(tbl?.content ?? {})) {
      const entry = t.field
        ? value !== null && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)[t.field]
          : undefined
        : value !== null && typeof value === "object"
          ? undefined
          : value;
      if (entry === undefined || entry === null) continue;
      if (looseKey(String(entry)) !== looseKey(scanValue)) continue;
      const comp = key.split("|")[idIdx] ?? "";
      if (comp !== "") values.add(comp);
    }
    lookupIdentities.push({ field: t.key, role, scanValue, values: [...values] });
  }

  const candidates = await loadVerifyCandidates(tx, input.orderId);
  const parsedKeys = [
    parsed[keysByRole.get("part_no")?.[0] ?? ""],
    parsed[keysByRole.get("wcl_item_no")?.[0] ?? ""],
    cusWcl,
    ...lookupIdentities.flatMap((l) => l.values),
  ]
    .filter((v): v is string => !!v)
    .map(normalizePartNo);
  // "No identity at all" = no builtin slot value AND no lookup slot claim
  // (a lookup reverse-miss still counts as a claim — it must surface as a
  // hard mismatch below, not as unparsable, owner 2026-12-25).
  if (parsedKeys.length === 0 && lookupIdentities.length === 0) {
    throw verifyError(409, { error: "label_unparsable", message: "no identity field parsed" });
  }
  // A candidate matches when every PROVIDED identity entry agrees with the
  // candidate's identity (part_no ↔ partNo, wcl/cus ↔ wclItemNo). Builtin
  // entries carry one value; a lookup entry carries EVERY wcl/part the scan
  // value reverse-maps to (OR within the entry — any of them selects the
  // candidate). A lookup reverse-miss keeps its entry with an EMPTY value
  // set → no candidate can match → hard mismatch below (owner semantics).
  const identityEntries: {
    role: VerifyRole;
    field: string;
    labelValue: string;
    values: string[];
  }[] = (
    [
      {
        role: "part_no",
        field: keysByRole.get("part_no")?.[0] ?? "part_no",
        labelValue: parsed[keysByRole.get("part_no")?.[0] ?? ""] ?? "",
      },
      {
        role: "wcl_item_no",
        field: keysByRole.get("wcl_item_no")?.[0] ?? "wcl_item_no",
        labelValue: parsed[keysByRole.get("wcl_item_no")?.[0] ?? ""] ?? "",
      },
      { role: "cus_item_no", field: keysByRole.get("cus_item_no")?.[0] ?? "cus_item_no", labelValue: cusWcl ?? "" },
    ] as { role: VerifyRole; field: string; labelValue: string }[]
  )
    .map((e) => ({ ...e, values: e.labelValue === "" ? [] : [e.labelValue] }))
    // Builtin slots that did not parse contribute NO identity (legacy
    // semantics); a lookup entry is kept EVEN with an empty value set —
    // that is the reverse-miss hard-fail marker.
    .filter((e) => e.values.length > 0 || e.field.startsWith("@"))
    .concat(
      lookupIdentities.map((l) => ({
        role: l.role,
        field: l.field,
        labelValue: l.scanValue,
        values: l.values,
      }))
    );
  // When a builtin slot supplied a working identity, lookup reverse-misses
  // do NOT hijack the selection — the builtin identities pick the target
  // and the forward compare reports the lookup mismatch with the expected
  // value filled. Only when the lookup is the ONLY identity source does a
  // reverse-miss stay as the hard-fail marker (empty values → no candidate
  // → mismatch, expected null).
  const hasBuiltinIdentity = identityEntries.some(
    (e) => !e.field.startsWith("@") && e.values.length > 0
  );
  const effectiveEntries = hasBuiltinIdentity
    ? identityEntries.filter((e) => e.values.length > 0)
    : identityEntries;
  const matchesCandidate = (c: VerifyCandidate): boolean => {
    for (const e of effectiveEntries) {
      const expected = e.role === "part_no" ? c.partNo : c.wclItemNo;
      if (!expected || !e.values.some((v) => normalizePartNo(expected) === normalizePartNo(v))) return false;
    }
    return true;
  };
  const matched = candidates.filter(matchesCandidate);
  if (matched.length === 0) {
    throw verifyError(409, {
      error: "label_verify_mismatch",
      fields: effectiveEntries.map((e) => ({
        field: e.field,
        labelValue: e.labelValue,
        expected: null,
      })),
    });
  }

  // Target selection: internal = first candidate with an un-applied payload
  // row (identical packages fall through one by one); external = first with
  // remaining qty budget.
  let target: VerifyCandidate | null = null;
  let qtyExpected: number | null = null;
  let targetRow: { labelPrintId: string; rowIndex: number; qtyPerLabel: number } | null = null;
  // Composite reel-label identity (buildReelIdentity, 2026-12 KOA fix) —
  // computed in the external branch only (internal applies already dedupe
  // through the payload-row linkage + label_already_applied).
  let labelIdentity: string | null = null;
  if (rule.source === "internal") {
    const labels = await listPrintedLabels(tx, input.orderId, rule.qrParam);
    for (const c of matched) {
      const row = labels.find((l) => l.packageId === c.id && !l.applied);
      if (row) {
        target = c;
        targetRow = { labelPrintId: row.labelPrintId, rowIndex: row.rowIndex, qtyPerLabel: row.qtyPerLabel };
        qtyExpected = row.qtyPerLabel;
        break;
      }
    }
    if (!target) throw new HTTPException(409, { message: "label_already_applied" });
  } else {
    // Reel-identity duplicate guard (2026-12 KOA fix): a full
    // part+lot+serial+qty identity blocks a RE-SCAN of the same physical
    // label before it can double-credit the qty budget (the budget branch
    // has no other dedup — two different raws of one label both credit).
    // The serial comes from a template field named after it; when the
    // template doesn't capture one, the brand QR decode fills it (and the
    // lot) best-effort. Without a full identity no dedup happens — legacy
    // budget behavior, so labels with identical raws across reels (no serial
    // anywhere) keep applying as before.
    const lotKey = keysByRole.get("lot_code")?.[0];
    const qtyKey = keysByRole.get("qty")?.[0];
    let identityLot: string | null = lotKey ? parsed[lotKey] : null;
    const qtyValue = qtyKey ? Number(parsed[qtyKey]) : NaN;
    const identityQty = qtyKey
      ? (Number.isFinite(qtyValue) && qtyValue > 0 ? qtyValue : null)
      : 1; // no qty field → the label credits exactly 1 (budget = 1)
    const serialField = config.fields.find((f) => /serial/i.test(f.key));
    let identitySerial: string | null = serialField ? (parsed[serialField.key] ?? null) : null;
    let identityDateCode: string | null = null;
    if ((!identitySerial || !identityLot) && input.raw) {
      try {
        const decoded = await decodeScan(db, { raw: input.raw });
        identitySerial ??= decoded.parsed.serialNo ?? null;
        identityLot ??= decoded.parsed.lotCode ?? null;
        // Lot fallback (2026-12): when the label decodes no lot code (KOA and
        // similar brands — its "lot" segment IS the date code), the builder
        // stands in the date code (apps/pda/utils/reelIdentity.ts mirrors it).
        identityDateCode = decoded.parsed.dateCode ?? null;
      } catch {
        // Best effort — an incomplete identity simply skips the guard.
      }
    }
    labelIdentity = buildReelIdentity({
      // The scan's own part identity — first non-empty builtin entry
      // (part_no / wcl / cus-resolved), else the first lookup identity's
      // scanned slot value.
      partNo: identityEntries.find((e) => e.labelValue !== "")?.labelValue ?? lookupIdentities[0]?.scanValue ?? null,
      lotCode: identityLot,
      dateCode: identityDateCode,
      serialNo: identitySerial,
      qty: identityQty,
    });
    if (labelIdentity) {
      const dupApply = await queryGet<{ id: string }>(
        tx,
        sql`SELECT lap.id FROM label_apply_records lap
            JOIN picking_packages pp ON pp.id = lap.package_id
            WHERE pp.picking_order_id = ${input.orderId} AND lap.label_identity = ${labelIdentity}
            LIMIT 1`
      );
      if (dupApply) {
        throw verifyError(409, { error: "duplicate_label_apply", message: "the same label was already applied" });
      }
    }
    const hasQtyField = keysByRole.has("qty");
    const appliedRows = await queryAll<{ packageId: string; appliedQty: number }>(
      tx,
      sql`SELECT package_id AS "packageId", SUM(COALESCE(qty, 1))::int AS "appliedQty"
          FROM label_apply_records
          WHERE label_print_id IS NULL
            AND package_id IN (${sql.join(matched.map((c) => sql`${c.id}`), sql`, `)})
          GROUP BY package_id`
    );
    const appliedByPkg = new Map(appliedRows.map((r) => [r.packageId, r.appliedQty]));
    for (const c of matched) {
      const budget = hasQtyField ? c.qty : 1;
      const remaining = budget - (appliedByPkg.get(c.id) ?? 0);
      if (remaining <= 0) continue;
      target = c;
      qtyExpected = remaining;
      break;
    }
    if (!target) throw new HTTPException(409, { message: "label_already_applied" });
  }

  // Product pairing: the product raw must decode to the package's part keys.
  // Fast path = the delimiter-segment heuristic (KOA colon raws); GS1 raws
  // (TE: elements concatenated WITHOUT delimiters, "…PN2232553-1RVB…") never
  // split into a bare part segment, so a heuristic miss falls through to the
  // REAL template decode before rejecting (2026-12-08 SZ GZ2612-0165 — every
  // TE product+label pairing 409'd product_mismatch). Best-effort brand
  // decode fills batch expected gaps.
  let productFields: { qty?: number | null; coo?: string | null; dateCode?: string | null; lotCode?: string | null } | null = null;
  /** The paired product reel's three-segment identity `part|LOT|SERIAL`
   *  (owner 2026-12-21, KOA 三段規矩) — set only when the product raw decodes
   *  to a full identity with a serial; without one no dedup (冇 serial 放
   *  行). External pairing only: internal applies may legitimately pair one
   *  reel against several printed labels of its package. */
  let productIdentity: string | null = null;
  if (input.productRaw?.trim()) {
    const prod = input.productRaw.trim();
    const keys = [target.wclItemNo, target.partNo].filter((v): v is string => !!v).map(normalizePartNo);
    const segments = prod.split(/[:#|,/]+/).filter(Boolean);
    const brandStripped = (v: string) => v.replace(/^[A-Za-z0-9]+[+/|-]/, "");
    const prodKeys = new Set<string>([prod, ...segments].flatMap((v) => [normalizePartNo(v), normalizePartNo(brandStripped(v))]));
    let heuristicHit = [...prodKeys].some((k) => keys.includes(k));
    try {
      const decoded = await decodeScan(db, { raw: prod, targets: keys });
      if (decoded.matched) {
        // The template decode is authoritative: its identity (resolver-
        // translated) vouches for the pairing even when the segment
        // heuristic missed (GS1 raws).
        const decodedKeys = [decoded.parsed.itemId, decoded.parsed.wclItemNo]
          .filter((v): v is string => !!v)
          .map(normalizePartNo);
        if (decodedKeys.some((k) => keys.includes(k))) heuristicHit = true;
        productFields = {
          qty: decoded.parsed.qty ?? null,
          coo: decoded.parsed.coo ?? null,
          dateCode: decoded.parsed.dateCode ?? null,
          lotCode: decoded.parsed.lotCode ?? null,
        };
        if (rule.source === "external") {
          // The part component must be the decoded key that actually matched
          // the target's part keys — brand templates decode a prefixed
          // wclItemNo (KOA: "KOA+PART") that must not enter the identity
          // verbatim, or two raws of one reel would disagree.
          const decodedPart = [decoded.parsed.itemId, decoded.parsed.wclItemNo]
            .find((v) => v && keys.includes(normalizePartNo(v))) ?? null;
          productIdentity = buildProductReelIdentity({
            partNo: decodedPart ?? target.partNo,
            lotCode: decoded.parsed.lotCode,
            serialNo: decoded.parsed.serialNo,
          });
        }
      }
    } catch {
      // Best effort — the heuristic verdict stands.
    }
    if (!heuristicHit) {
      throw new HTTPException(409, { message: "product_mismatch" });
    }
  }

  const compared = await compareLabelFields(tx, {
    config,
    tokens,
    lookupTables,
    parsed,
    orderNo: (await queryGet<{ orderNo: string }>(
      tx,
      sql`SELECT order_no AS "orderNo" FROM picking_orders WHERE id = ${input.orderId}`
    ))?.orderNo ?? "",
    target,
    qtyExpected,
    qtyMode: rule.source === "internal" ? "equal" : "budget",
    product: productFields,
  });
  const mismatches = compared.filter((f) => f.status === "mismatch");
  if (mismatches.length > 0) {
    throw verifyError(409, { error: "label_verify_mismatch", fields: mismatches });
  }

  // Duplicate product-reel guard (owner 2026-12-21): at a successful pairing
  // the reel's identity may appear on exactly ONE apply record of the order —
  // a re-held reel (重掃同一 reel 再配多一張) would otherwise credit another
  // package's budget with goods that physically sit elsewhere. Pairs whose
  // product raw decodes no serial (or no part) carry no identity and keep
  // the legacy behavior.
  if (productIdentity) {
    const dupProduct = await queryGet<{ id: string }>(
      tx,
      sql`SELECT lap.id FROM label_apply_records lap
          JOIN picking_packages pp ON pp.id = lap.package_id
          WHERE pp.picking_order_id = ${input.orderId} AND lap.product_identity = ${productIdentity}
          LIMIT 1`
    );
    if (dupProduct) {
      throw verifyError(409, { error: "product_already_paired", message: "the same product reel was already paired" });
    }
  }

  // Record the apply. Internal rows keep the payload linkage + row qty;
  // external rows are NULL-pair with the parsed qty (budget bookkeeping).
  const appliedQty = rule.source === "internal" ? targetRow!.qtyPerLabel : Number(parsed[keysByRole.get("qty")?.[0] ?? ""]) || 1;
  await tx.insert(labelApplyRecords).values({
    id: newId(),
    labelPrintId: targetRow?.labelPrintId ?? null,
    rowIndex: targetRow?.rowIndex ?? null,
    packageId: target.id,
    productRaw: input.productRaw?.trim() || null,
    labelIdentity,
    productIdentity,
    qty: appliedQty,
    appliedBy: input.actorId,
    appliedAt: now(),
    createdDate: now(),
    lastUpdateDate: now(),
  });

  // Package verified: internal = every payload row applied; external = the
  // cumulative applied qty reached the package qty (budget exhausted).
  const packageVerified = await isPackagePairingDone(tx, input.orderId, rule, target, config);
  if (packageVerified) {
    await tx.execute(
      sql`UPDATE picking_packages SET label_verified = true, label_verified_at = now(), label_verified_by = ${input.actorId}, last_update_date = now()
          WHERE id = ${target.id} AND label_verified = false`
    );
  }

  await emitEvent(tx, {
    type: "labeling.applied",
    topics: ["/labeling-orders", "/pack-orders", "/picking-orders"],
    data: { orderId: input.orderId, packageId: target.id, packageVerified, actorId: input.actorId },
  });

  // Standalone label-check (owner 2026-12-21): pairing NO LONGER auto-clears
  // the check task — a fully-paired order stays in the label-check queue
  // (label_check_pending stays true) until an operator presses 完成檢查
  // (finishLabelCheck). The pack gate keeps hiding the order while pending.

  const moq = target.moq != null ? target.moq : 0;
  return {
    applied: 1,
    packageVerified,
    moqWarning: moq > 0 && target.qty % moq !== 0,
    moq,
    reelQty: target.qty,
    parsed,
    compared,
  };
}

/** Pairing-done check for ONE package under the template engine: internal =
 *  no un-applied payload row left; external = the applied qty reached the
 *  budget (no qty field → one apply per package). */
async function isPackagePairingDone(
  tx: DbOrTx,
  orderId: string,
  rule: VerifyRuleSelection,
  target: VerifyCandidate,
  config: VerifyConfig
): Promise<boolean> {
  if (rule.source === "internal") {
    const labels = await listPrintedLabels(tx, orderId, rule.qrParam);
    return labels.filter((l) => l.packageId === target.id).every((l) => l.applied);
  }
  const hasQtyField = config.fields.some((f) => roleOf(f) === "qty");
  const budget = hasQtyField ? target.qty : 1;
  const applied = await queryGet<{ appliedQty: number }>(
    tx,
    sql`SELECT SUM(COALESCE(qty, 1))::int AS "appliedQty" FROM label_apply_records
        WHERE label_print_id IS NULL AND package_id = ${target.id}`
  );
  return (applied?.appliedQty ?? 0) >= budget;
}

/** Apply ONE printed label (the labeling stage's pairing scan). Template mode
 *  (rule carries verify settings, spec 2026-12-04): the raw is parsed by the
 *  rule template and compared against the package's expected values — one
 *  engine for internal AND external labels. Legacy mode: the raw must
 *  exact-match an un-applied payload row; the optional product raw pairs the
 *  reel (normalized part keys must equal the package's). Sets the package's
 *  `label_verified` when all its labels are applied. */
export async function verifyLabelApply(
  db: AppDb,
  input: { orderId: string; raw: string; productRaw?: string | null; actorId: string }
): Promise<VerifyLabelApplyResult> {
  const raw = input.raw.trim();
  if (!raw) throw new HTTPException(400, { message: "raw_required" });
  return db.transaction(async (tx) => {
    const rule = await resolveVerifyRule(tx, input.orderId);
    if (rule) return verifyLabelApplyTemplate(tx, db, { ...input, raw }, rule);
    const labels = await listPrintedLabels(tx, input.orderId);
    // Duplicate printed raws (same part/lot/qty across labels — found SZ
    // test-0012 2026-12-19) must not shadow the un-applied twins behind the
    // first row: prefer the first un-applied row with the raw; only an
    // all-applied raw reports label_already_applied.
    const target = labels.find((l) => l.raw === raw && !l.applied)
      ?? labels.find((l) => l.raw === raw);
    if (!target) throw new HTTPException(409, { message: "label_not_printed" });
    if (target.applied) throw new HTTPException(409, { message: "label_already_applied" });

    // Product pairing: the scanned product raw must decode to the package's
    // part keys (normalized; brand prefix tolerated via part-key fallback).
    // Empty productRaw = pairing via the label only (tests / unscannable).
    const pkg = await queryGet<{ partNo: string; wclItemNo: string | null; moq: number | null; qty: number }>(
      tx,
      sql`SELECT COALESCE(NULLIF(pp.scanned_part_no, ''), pmi.part_no, pp.picking_part_no) AS "partNo",
                 COALESCE(NULLIF(pp.scanned_wcl_item_no, ''), pmi.wcl_item_no) AS "wclItemNo",
                 pmi.moq, pp.qty
          FROM picking_packages pp
          LEFT JOIN parts pmi ON pmi.wcl_item_no = COALESCE(NULLIF(pp.scanned_wcl_item_no, ''), pp.picking_part_no)
          WHERE pp.id = ${target.packageId}`
    );
    if (!pkg) throw new HTTPException(409, { message: "label_print_not_found" });
    if (input.productRaw?.trim()) {
      const prod = input.productRaw.trim();
      const keys = [pkg.wclItemNo, pkg.partNo].filter((v): v is string => !!v).map((k) => normalizePartNo(k));
      // The product raw may carry extra wording — try the full raw, the
      // brand-stripped raw, and every delimiter-separated segment (KOA raws
      // are colon-delimited: ":PART::53:X:9507:P0001:KOA+PART"; brand-prefixed
      // segments strip a leading brand like KOA+/MMC-). GS1 raws (TE —
      // elements concatenated without delimiters) never split into a bare
      // part segment: a heuristic miss falls through to the REAL template
      // decode before rejecting (2026-12-08, same fix as the template branch).
      const segments = prod.split(/[:#|,/]+/).filter(Boolean); // NOT \s — part nos carry meaningful spaces
      const brandStripped = (v: string) => v.replace(/^[A-Za-z0-9]+[+/|-]/, "");
      const prodKeys = new Set<string>([prod, ...segments].flatMap((v) => [normalizePartNo(v), normalizePartNo(brandStripped(v))]));
      let heuristicHit = [...prodKeys].some((k) => keys.includes(k));
      if (!heuristicHit) {
        try {
          const decoded = await decodeScan(db, { raw: prod, targets: keys });
          if (decoded.matched) {
            const decodedKeys = [decoded.parsed.itemId, decoded.parsed.wclItemNo]
              .filter((v): v is string => !!v)
              .map(normalizePartNo);
            if (decodedKeys.some((k) => keys.includes(k))) heuristicHit = true;
          }
        } catch {
          // Best effort — the heuristic verdict stands.
        }
      }
      if (!heuristicHit) {
        throw new HTTPException(409, { message: "product_mismatch" });
      }
    }

    await tx.insert(labelApplyRecords).values({
      id: newId(),
      labelPrintId: target.labelPrintId,
      rowIndex: target.rowIndex,
      packageId: target.packageId,
      productRaw: input.productRaw?.trim() || null,
      appliedBy: input.actorId,
      appliedAt: now(),
      createdDate: now(),
      lastUpdateDate: now(),
    });

    // Package verified when every printed label of the package is applied.
    const packageVerified = labels
      .filter((l) => l.packageId === target.packageId)
      .every((l) => l.applied || (l.labelPrintId === target.labelPrintId && l.rowIndex === target.rowIndex));
    if (packageVerified) {
      await tx.execute(
        sql`UPDATE picking_packages SET label_verified = true, label_verified_at = now(), label_verified_by = ${input.actorId}, last_update_date = now()
            WHERE id = ${target.packageId} AND label_verified = false`
      );
    }

    await emitEvent(tx, {
      type: "labeling.applied",
      topics: ["/labeling-orders", "/pack-orders", "/picking-orders"],
      data: { orderId: input.orderId, packageId: target.packageId, packageVerified, actorId: input.actorId },
    });

    // Standalone label-check (檢查, spec 2026-12-01-label-check-step-design.md):
    // pairing NO LONGER auto-clears the check task (owner 2026-12-21) — a
    // fully-paired order stays in the label-check queue until an operator
    // presses 完成檢查 (finishLabelCheck). With the step off the pairing runs
    // inside 貼標 and label_check_pending stays false (nothing to finish).

    const moq = pkg.moq != null ? pkg.moq : 0;
    return {
      applied: 1,
      packageVerified,
      moqWarning: moq > 0 && pkg.qty % moq !== 0,
      moq,
      reelQty: pkg.qty,
    };
  });
}

/** Pack gate: labeled order (item-type internal rule match) with un-applied
 *  printed labels → labeling apply must complete first (product decision
 *  2026-11-28: 未完成貼標就去唔到 pack). Returns the unapplied count (0 =
 *  pack may proceed; non-labeled orders always 0). */
export async function labelingApplyGate(db: AppDb, orderId: string): Promise<number> {
  if (!(await isLabelRequiredOrder(db, orderId))) return 0;
  return unappliedLabelCount(db, orderId);
}

/** Manual label-check finish (owner 2026-12-21): pairing no longer clears
 *  the check task automatically — the operator presses 完成檢查 on the
 *  label-check page when every pairing is done. Guard: orderUnapplied == 0
 *  (未配齊 → 409 with the remaining count). Success clears
 *  label_check_pending (the order leaves the check queue into pack) with the
 *  same transition/event the old auto-clear emitted. Already-finished (e.g.
 *  another operator pressed first) → 409 label_check_not_pending. */
export async function finishLabelCheck(
  db: AppDb,
  input: { orderId: string; actorId: string }
): Promise<{ id: string; labelCheckPending: false }> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ labelCheckPending: boolean }>(
      tx,
      sql`SELECT label_check_pending AS "labelCheckPending" FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "order_not_found" });
    if (!order.labelCheckPending) {
      throw verifyError(409, { error: "label_check_not_pending", message: "the label-check task is not pending" });
    }
    const remaining = await unappliedLabelCount(tx, input.orderId);
    if (remaining > 0) {
      throw verifyError(409, { error: "label_check_incomplete", message: "pairing is not complete", remaining });
    }
    await queryRun(
      tx,
      sql`UPDATE picking_orders SET label_check_pending = false, last_update_date = ${now()}
          WHERE id = ${input.orderId} AND label_check_pending = true`
    );
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: input.orderId,
      fromState: "label_check_pending",
      toState: "label_check_done",
      actorId: input.actorId,
    });
    await emitEvent(tx, {
      type: "picking.label_check_finished",
      topics: ["/picking-orders", "/label-check-orders", "/pack-orders"],
      data: { orderId: input.orderId, actorId: input.actorId },
    });
    return { id: input.orderId, labelCheckPending: false as const };
  });
}
