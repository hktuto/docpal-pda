import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { outdatedScanWarnings } from "./schema/index.js";
import { emitEvent } from "./events.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { dateCodeRank, outdatedThresholdRankMonths } from "./dateCode.js";

// ---------------------------------------------------------------------------
// Outdated date-code scan warnings (spec
// docs/superpowers/specs/2026-10-07-supplier-outdated-datecode-warning-design.md).
// When a picking / put-away scan's label date code (canonicalized to YYWW)
// is older than the part brand's outdated_limit_months, the scan STILL
// succeeds and an outdated_scan_warnings row is recorded inside the same
// transaction; order completion is blocked until an admin resolves the whole
// order's warnings — the explicit picking finish 409s while unresolved
// (boxing itself never finishes an order since 2026-10-16) and the receiving
// order's auto-clear is held (the resolve-order route re-runs it). No part
// row / no brand_config row / NULL limit / unparseable date code = no check
// (silently pass).
//
// 2026-12-16 brand migration: the limit moved up from
// supplier_profiles.outdated_limit_months (per-supplier, retired — the column
// stays but nothing reads it) to brand_config.outdated_limit_months keyed by
// parts.brand (spec docs/superpowers/specs/2026-12-02-brand-config-qr-
// profiles-design.md). The warning row's supplier_code column now carries the
// BRAND key (semantic shift — the admin resolve page falls back to the raw
// code when no supplier name joins, so display is unchanged).
// ---------------------------------------------------------------------------

export type OutdatedOrderKind = "picking" | "putaway";

/** The order's SSE list topic (picking_orders / receiving_orders). */
function orderTopic(orderKind: OutdatedOrderKind): string {
  return orderKind === "picking" ? "/picking-orders" : "/receiving-orders";
}

/**
 * Is `dateCode` (canonical YYWW, post decode + canonicalize) older than the
 * brand's outdated limit? The limit key is the part's brand (parts.brand →
 * brand_config.outdated_limit_months, resolved from the item's wcl_item_no
 * with a part_no fallback through partsMasterByWcl). Returns { brand,
 * limitMonths } when outdated, null when the scan passes — no part row, no
 * brand_config row, NULL limit, or an unparseable/missing date code all pass
 * silently.
 */
export async function checkOutdatedDateCode(
  db: DbOrTx,
  input: { wclItemNo?: string | null; partNo?: string | null; dateCode: string | null | undefined; now?: Date }
): Promise<{ brand: string; limitMonths: number } | null> {
  if (!input.wclItemNo && !input.partNo) return null;
  const rank = dateCodeRank(input.dateCode, input.now);
  if (rank === null) return null;
  // The wcl_item_no match is authoritative (picking_items.part_no is a
  // wcl_item_no on HK rows and the MPN on VMI rows — the part_no fallback
  // keeps VMI scans checked); it is tried first when both are given.
  const keyCond = input.wclItemNo
    ? sql`(pm.wcl_item_no = ${input.wclItemNo}${input.partNo ? sql` OR pm.part_no = ${input.partNo}` : sql``})`
    : sql`pm.part_no = ${input.partNo}`;
  const keyOrder = input.wclItemNo
    ? sql`ORDER BY (pm.wcl_item_no = ${input.wclItemNo}) DESC, pm.wcl_item_no`
    : sql`ORDER BY pm.wcl_item_no`;
  const row = await queryGet<{ brand: string; limitMonths: number }>(
    db,
    sql`SELECT bc.brand, bc.outdated_limit_months AS "limitMonths"
        FROM ${partsMasterByWcl} pm
        JOIN brand_config bc ON bc.brand = pm.brand AND bc.outdated_limit_months IS NOT NULL
        WHERE ${keyCond}
        ${keyOrder}
        LIMIT 1`
  );
  if (!row) return null;
  return rank < outdatedThresholdRankMonths(row.limitMonths, input.now) ? { brand: row.brand, limitMonths: row.limitMonths } : null;
}

/**
 * Picking-scan variant: resolve the limit from the part's brand
 * (parts.wcl_item_no / part_no → parts.brand → brand_config, one master row
 * via partsMasterByWcl) and run the canonical YYWW age check. `partNo` is
 * the picking item's part key (HK rows carry wcl_item_no; VMI rows carry the
 * MPN — both are matched, the wcl match wins).
 * Returns the warning payload when outdated, null when the scan passes (no
 * part row, no brand_config row, NULL limit, or unparseable/missing date
 * code).
 */
export async function checkPartScanOutdated(
  db: DbOrTx,
  input: { partNo: string; dateCode: string | null | undefined; now?: Date }
): Promise<(OutdatedWarningInfo & { partNo: string | null; wclItemNo: string | null }) | null> {
  const rank = dateCodeRank(input.dateCode, input.now);
  if (rank === null) return null;
  const row = await queryGet<{ brand: string; limitMonths: number; partNo: string; wclItemNo: string }>(
    db,
    sql`SELECT bc.brand, bc.outdated_limit_months AS "limitMonths",
               pm.part_no AS "partNo", pm.wcl_item_no AS "wclItemNo"
        FROM ${partsMasterByWcl} pm
        JOIN brand_config bc ON bc.brand = pm.brand AND bc.outdated_limit_months IS NOT NULL
        WHERE pm.wcl_item_no = ${input.partNo} OR pm.part_no = ${input.partNo}
        ORDER BY (pm.wcl_item_no = ${input.partNo}) DESC, pm.wcl_item_no
        LIMIT 1`
  );
  if (!row) return null;
  if (rank >= outdatedThresholdRankMonths(row.limitMonths, input.now)) return null;
  return {
    supplierCode: row.brand,
    dateCode: input.dateCode!,
    limitMonths: row.limitMonths,
    partNo: row.partNo,
    wclItemNo: row.wclItemNo,
  };
}

export interface OutdatedWarningInfo {
  /** The limit key — the part's BRAND since the 2026-12-16 brand_config
   *  migration (column name kept for the schema/PDA payload shape). */
  supplierCode: string;
  dateCode: string;
  limitMonths: number;
}

/** Insert the warning row + emit outdated.warning.created, inside the scan
 *  transaction (a rolled-back scan leaves no warning). */
export async function recordOutdatedWarning(
  tx: DbOrTx,
  input: {
    orderKind: OutdatedOrderKind;
    orderId: string;
    orderItemId?: string | null;
    packageId?: string | null;
    supplierCode: string;
    wclItemNo?: string | null;
    partNo?: string | null;
    dateCode: string;
    limitMonths: number;
    qty?: number | null;
    scannedBy: string;
  }
): Promise<OutdatedWarningInfo> {
  const at = now();
  const id = newId();
  await tx.insert(outdatedScanWarnings).values({
    id,
    orderKind: input.orderKind,
    orderId: input.orderId,
    orderItemId: input.orderItemId ?? null,
    packageId: input.packageId ?? null,
    supplierCode: input.supplierCode,
    wclItemNo: input.wclItemNo ?? null,
    partNo: input.partNo ?? null,
    dateCode: input.dateCode,
    limitMonths: input.limitMonths,
    qty: input.qty ?? null,
    scannedBy: input.scannedBy,
    scannedAt: at,
    createdDate: at,
    lastUpdateDate: at,
  });
  await emitEvent(tx, {
    type: "outdated.warning.created",
    topics: ["/admin/outdated-warnings", orderTopic(input.orderKind)],
    data: { id, orderKind: input.orderKind, orderId: input.orderId, supplierCode: input.supplierCode, dateCode: input.dateCode, limitMonths: input.limitMonths },
  });
  return { supplierCode: input.supplierCode, dateCode: input.dateCode, limitMonths: input.limitMonths };
}

/** Unresolved warning count for one order — the completion-block guard and
 *  the list/detail `outdatedWarningCount`. */
export async function unresolvedOutdatedWarningCount(db: DbOrTx, orderKind: OutdatedOrderKind, orderId: string): Promise<number> {
  const row = await queryGet<{ n: number }>(
    db,
    sql`SELECT COUNT(*)::int AS n FROM outdated_scan_warnings
        WHERE order_kind = ${orderKind} AND order_id = ${orderId} AND resolved_at IS NULL`
  );
  return row?.n ?? 0;
}

/** 409 for the explicit picking finish while the order has unresolved
 *  warnings; JSON body carries the count so the client can render it. */
export function unresolvedOutdatedWarningsError(count: number): HTTPException {
  return new HTTPException(409, {
    res: new Response(JSON.stringify({ error: "unresolved_outdated_warnings", count }), {
      status: 409,
      headers: { "content-type": "application/json" },
    }),
  });
}

/**
 * Whole-order admin resolution: stamp resolved_at/resolved_by/resolution_note
 * on every unresolved row of the order (one tx) and emit
 * outdated.warning.resolved. Idempotent — a re-resolve with nothing pending
 * stamps nothing, emits no event, and returns { resolved: 0 }.
 */
export async function resolveOrderOutdatedWarnings(
  db: AppDb,
  input: { orderKind: string; orderId: string; note?: string | null; actorId: string }
): Promise<{ resolved: number }> {
  if (input.orderKind !== "picking" && input.orderKind !== "putaway") {
    throw new HTTPException(400, { message: "invalid_order_kind" });
  }
  const orderKind = input.orderKind;
  return db.transaction(async (tx) => {
    const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${input.actorId}`);
    if (!actor) throw new HTTPException(400, { message: "actor_not_found" });
    const note = input.note?.trim() || null;
    const at = now();
    const stamped = await queryAll<{ id: string }>(
      tx,
      sql`UPDATE outdated_scan_warnings
          SET resolved_at = ${at}, resolved_by = ${input.actorId}, resolution_note = ${note}, last_update_date = ${at}
          WHERE order_kind = ${orderKind} AND order_id = ${input.orderId} AND resolved_at IS NULL
          RETURNING id`
    );
    if (stamped.length > 0) {
      await emitEvent(tx, {
        type: "outdated.warning.resolved",
        topics: ["/admin/outdated-warnings", orderTopic(orderKind)],
        data: { orderKind, orderId: input.orderId, resolved: stamped.length, actorId: input.actorId },
      });
    }
    return { resolved: stamped.length };
  });
}

// ---------------------------------------------------------------------------
// Admin reads
// ---------------------------------------------------------------------------

export interface OutdatedWarningRow {
  id: string;
  orderKind: OutdatedOrderKind;
  orderId: string;
  /** picking_orders.order_no / receiving_orders.batch_no (display). */
  orderNo: string | null;
  orderItemId: string | null;
  packageId: string | null;
  supplierCode: string;
  supplierName: string | null;
  wclItemNo: string | null;
  partNo: string | null;
  dateCode: string;
  limitMonths: number;
  qty: number | null;
  scannedBy: string;
  scannedByName: string | null;
  scannedAt: Date;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolutionNote: string | null;
}

/** Admin warnings list, newest first; filters: resolved ("true"/"false" —
 *  absent = all) and orderKind. Order no / part / supplier / actor names are
 *  joined for display. */
export async function listOutdatedWarnings(
  db: AppDb,
  filters: { resolved?: boolean; orderKind?: string } = {}
): Promise<OutdatedWarningRow[]> {
  return queryAll<OutdatedWarningRow>(
    db,
    sql`SELECT
          w.id, w.order_kind AS "orderKind", w.order_id AS "orderId",
          COALESCE(po.order_no, ro.batch_no) AS "orderNo",
          w.order_item_id AS "orderItemId", w.package_id AS "packageId",
          w.supplier_code AS "supplierCode",
          COALESCE(sp.name, s.name) AS "supplierName",
          w.wcl_item_no AS "wclItemNo", w.part_no AS "partNo",
          w.date_code AS "dateCode", w.limit_months AS "limitMonths", w.qty,
          w.scanned_by AS "scannedBy", su.display_name AS "scannedByName",
          w.scanned_at AS "scannedAt",
          w.resolved_at AS "resolvedAt", w.resolved_by AS "resolvedBy",
          ru.display_name AS "resolvedByName",
          w.resolution_note AS "resolutionNote"
        FROM outdated_scan_warnings w
        LEFT JOIN picking_orders po ON w.order_kind = 'picking' AND po.id = w.order_id
        LEFT JOIN receiving_orders ro ON w.order_kind = 'putaway' AND ro.id = w.order_id
        LEFT JOIN supplier_profiles sp ON sp.supplier_code = w.supplier_code
        LEFT JOIN suppliers s ON s.code = w.supplier_code
        LEFT JOIN users su ON su.id = w.scanned_by
        LEFT JOIN users ru ON ru.id = w.resolved_by
        WHERE TRUE
        ${filters.resolved === undefined ? sql`` : filters.resolved ? sql`AND w.resolved_at IS NOT NULL` : sql`AND w.resolved_at IS NULL`}
        ${filters.orderKind ? sql`AND w.order_kind = ${filters.orderKind}` : sql``}
        ORDER BY w.scanned_at DESC, w.id`
  );
}

/** Throw the 409 when the order still has unresolved outdated warnings
 *  (explicit picking finish guard). */
export async function assertNoUnresolvedOutdatedWarnings(tx: DbOrTx, orderKind: OutdatedOrderKind, orderId: string): Promise<void> {
  const count = await unresolvedOutdatedWarningCount(tx, orderKind, orderId);
  if (count > 0) throw unresolvedOutdatedWarningsError(count);
}
