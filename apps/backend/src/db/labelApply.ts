// Label apply + verify (spec 2026-11-28-labeling-apply-verify-design.md):
// printed inner labels are applied onto the goods at the LABELING stage (貼標)
// with one-by-one pairing — scan the printed label QR (+ the product reel it
// goes onto); one scan = one label = one MOQ. A labeled order's packages must
// all be applied before pack accepts scans (pack gate, see pack.ts).

import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { isStepEnabled } from "../config.js";
import { labelApplyRecords } from "./schema/index.js";
import { queryAll, queryGet, queryRun } from "./query.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { normalizePartNo } from "../decode/codecs.js";
import { emitEvent } from "./events.js";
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

/** Label raw for a payload row: known QR param keys first (qrcode1/qrcode2/
 *  barcodeValue), then the LONGEST string param — jsonb re-orders object keys
 *  by length, so positional order is meaningless (found 2026-11-28: the
 *  serial "S-1" beat "RAW-INNER-1"). */
function labelRawOf(el: PayloadRow): string {
  const params = el.params ?? {};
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
 *  pairing list and the pack detail's printedLabels rows. */
export async function listPrintedLabels(db: AppDb, orderId: string): Promise<LabelApplyEntry[]> {
  const prints = await queryAll<{ id: string; payload: PayloadRow[] }>(
    db,
    sql`SELECT id, payload FROM label_prints
        WHERE picking_order_id = ${orderId} AND label_type IN ('item', 'item_box')
        ORDER BY created_date, id`
  );
  if (prints.length === 0) return [];
  const arRows = await queryAll<{ labelPrintId: string; rowIndex: number }>(
    db,
    sql`SELECT label_print_id AS "labelPrintId", row_index AS "rowIndex" FROM label_apply_records
        WHERE label_print_id IN (SELECT id FROM label_prints WHERE picking_order_id = ${orderId})`
  );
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
  const applied = new Map<string, Set<number>>();
  for (const r of arRows) {
    if (!applied.has(r.labelPrintId)) applied.set(r.labelPrintId, new Set());
    applied.get(r.labelPrintId)!.add(r.rowIndex);
  }
  const out: LabelApplyEntry[] = [];
  for (const lp of prints) {
    lp.payload.forEach((el, rowIndex) => {
      if (!el?.packageId) return;
      out.push({
        labelPrintId: lp.id,
        rowIndex,
        packageId: el.packageId,
        raw: labelRawOf(el),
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
 *  labeling apply complete, pack may proceed). */
export async function unappliedLabelCount(db: AppDb, orderId: string): Promise<number> {
  const labels = await listPrintedLabels(db, orderId);
  return labels.filter((l) => !l.applied).length;
}

/** True when the order still matches an item-type internal label rule (the
 *  "requires printed inner labels" definition). */
export async function isLabelRequiredOrder(db: AppDb, orderId: string): Promise<boolean> {
  const { resolveLabelPrintRulesForOrder } = await import("./labelPrint.js");
  const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
  return matches.some((m) => m.labelType === "item" && m.labelSource === "internal");
}

export interface VerifyLabelApplyResult {
  applied: number;
  packageVerified: boolean;
  /** The paired reel's qty is not a MOQ multiple — data alert (display only). */
  moqWarning: boolean;
  moq: number;
  reelQty: number;
}

/** Apply ONE printed label (the labeling stage's pairing scan): the raw must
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
      // segments strip a leading brand like KOA+/MMC-).
      const segments = prod.split(/[:#|,/]+/).filter(Boolean); // NOT \s — part nos carry meaningful spaces
      const brandStripped = (v: string) => v.replace(/^[A-Za-z0-9]+[+/|-]/, "");
      const prodKeys = new Set<string>([prod, ...segments].flatMap((v) => [normalizePartNo(v), normalizePartNo(brandStripped(v))]));
      if (![...prodKeys].some((k) => keys.includes(k))) {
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
    // the LAST pairing of the order clears its check task — the order
    // surfaces in the pack queue. With the step off the pairing runs inside
    // 貼標 and label_check_pending stays false (nothing to clear).
    const orderLabels = labels.filter((l) => l.labelPrintId !== target.labelPrintId || l.rowIndex !== target.rowIndex);
    if (isStepEnabled("label-check") && !orderLabels.some((l) => !l.applied)) {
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
    }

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
