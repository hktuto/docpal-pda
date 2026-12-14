import { sql, inArray } from "drizzle-orm";
import { lockInternalTransferOrderRow } from "./internalTransferAvailability.js";
import { HTTPException } from "hono/http-exception";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import { logTransition, recomputeLot, releaseAllocationsForItemsTx } from "./picking.js";
import { allocateForPickingOrder, refreshAllocationStatus } from "./allocate.js";
import { archiveAllocationDeletes } from "./allocationHistory.js";
import { inventoryTransactions } from "./schema/index.js";

// ---------------------------------------------------------------------------
// Cancel-invoice ingest (spec docs/superpowers/specs/2026-11-07-cancel-invoice-
// putback-design.md). The upstream writes the externally-managed
// public.cancel_invoice / public.cancel_invoice_tn tables (like
// wcl_part_drawno — no schema/migration, may be absent). Each row says an
// invoice or one TN line was cancelled upstream:
//   cancel_invoice   → pi_invoice_num   = picking_orders.order_no, whole order
//   cancel_invoice_tn→ tn_number + tn_line_id = order_no + picking_items.line_id
// We never read/write the upstream state/update_logs columns.
// cancel_records is our idempotent ingest log (dedupe on source + source_id,
// watermark = max(source_ts) over done records).
// ---------------------------------------------------------------------------

export type CancelSource = "cancel_invoice" | "cancel_invoice_tn";

export const CANCEL_SOURCES: readonly CancelSource[] = ["cancel_invoice", "cancel_invoice_tn"];

/** Outcome vocabulary stored in cancel_records.outcome. */
export const CANCEL_OUTCOMES = ["cancelled", "cancelled_with_putback", "ignored", "no_match", "error"] as const;

export interface CancelSourceRow {
  id: string;
  piInvoiceNum: string | null;
  tnNumber: string | null;
  tnLineId: number | null;
  orgId: number | null;
  sourceTs: Date;
}

/** Postgres GREATEST swallows NULLs — COALESCE the two nullable upstream stamps. */
const SOURCE_TS = sql`COALESCE(GREATEST(COALESCE(c.created_date, c.last_update_date), COALESCE(c.last_update_date, c.created_date)), 'epoch'::timestamp)`;

/**
 * New / re-updated / error-retry rows of one source, oldest first.
 * cancel_records IS the watermark (the user's "latest sync time" table, keyed
 * per row instead of one global stamp — same data, but a row that syncs in
 * late with an OLD created_date is still picked up, which a global
 * `ts >= max(source_ts)` cutoff would miss). Full scan of a small table per
 * pass, deduped by the unique (source, source_id) join.
 * shortcut: LIMIT 200/pass assumes cancellations arrive slowly; raise or
 * loop-until-empty if the upstream ever backfills thousands at once.
 */
export async function fetchCancelRows(
  db: AppDb,
  source: CancelSource,
  limit = 200
): Promise<CancelSourceRow[]> {
  const table = source === "cancel_invoice" ? sql`cancel_invoice` : sql`cancel_invoice_tn`;
  const cols =
    source === "cancel_invoice"
      ? sql`c.id, c.pi_invoice_num AS "piInvoiceNum", NULL::text AS "tnNumber", NULL::int AS "tnLineId", c.organization_id::int AS "orgId"`
      : sql`c.id, NULL::text AS "piInvoiceNum", c.tn_number AS "tnNumber", c.tn_line_id::int AS "tnLineId", c.org_id::int AS "orgId"`;
  return queryAll<CancelSourceRow>(
    db,
    sql`SELECT ${cols}, ${SOURCE_TS} AS "sourceTs"
        FROM ${table} c
        LEFT JOIN cancel_records r ON r.source = ${source} AND r.source_id = c.id
        WHERE r.id IS NULL
           OR r.status = 'error'
           -- compare at millisecond precision: source_ts is written from a JS
           -- Date, so a µs upstream stamp would look "updated" on every pass
           OR (r.status = 'done' AND date_trunc('milliseconds', ${SOURCE_TS}) > r.source_ts)
        ORDER BY ${SOURCE_TS}, c.id
        LIMIT ${limit}`
  );
}


/** Apply one source row in its own tx; records the outcome inside the same tx.
 *  Throws on any failure (the cron catches per row and logs an 'error' record).
 *  Returns the picking orders whose transfer promises were released — the cron
 *  fans out their scoped re-allocate AFTER the cancel tx commits (each scoped
 *  run is its own tx, same as the transfer-finish fan-out). */
export async function processCancelSourceRow(db: AppDb, source: CancelSource, row: CancelSourceRow): Promise<void> {
  const res = await db.transaction(async (tx) => {
    const res = await applyCancel(tx, source, row);
    await upsertCancelRecord(tx, source, row, res.outcome, res.message, res.orderId, res.itemId, res.transferOrderId, "done");
    await emitEvent(tx, {
      type: "cancel_record.processed",
      topics: ["/cancel-records"],
      data: { source, sourceId: row.id, outcome: res.outcome },
    });
    return res;
  });
  for (const pickingOrderId of res.promisedOrderIds) {
    try {
      await allocateForPickingOrder(db, pickingOrderId);
    } catch (err) {
      // Work lock / order not open / race — the order's demand stays stale
      // until the next manual Re-allocate (manual-only allocation model).
      console.warn(`cancel ${source}: re-allocate failed for picking order ${pickingOrderId}:`, err);
    }
  }
}

/** Record a processing failure (the main tx rolled back — this runs outside it). */
export async function recordCancelError(db: AppDb, source: CancelSource, row: CancelSourceRow, message: string): Promise<void> {
  await upsertCancelRecord(db, source, row, "error", message, null, null, null, "error");
}

interface ApplyResult {
  outcome: (typeof CANCEL_OUTCOMES)[number];
  message: string | null;
  orderId: string | null;
  itemId: string | null;
  /** Matched internal transfer order (TN cancels) — recorded on cancel_records for the admin link. */
  transferOrderId: string | null;
  /** Picking orders whose transfer promises were released — fanned out post-tx. */
  promisedOrderIds: string[];
}

async function applyCancel(tx: DbOrTx, source: CancelSource, row: CancelSourceRow): Promise<ApplyResult> {
  const key = source === "cancel_invoice" ? row.piInvoiceNum : row.tnNumber;
  if (!key) return { outcome: "no_match", message: "missing lookup key", orderId: null, itemId: null, transferOrderId: null, promisedOrderIds: [] };
  const ledgerReason = source === "cancel_invoice" ? "cancel invoice" : "cancel TN line";

  const orders = await queryAll<{ id: string; orderNo: string; status: string; orgId: number | null; subInventoryCode: string | null }>(
    tx,
    sql`SELECT id, order_no AS "orderNo", status, org_id AS "orgId", sub_inventory_code AS "subInventoryCode"
        FROM picking_orders WHERE order_no = ${key}`
  );
  let applied = false;
  let hadPutback = false;
  let sawOpen = false;
  let sawTerminal = false;
  let outcome: (typeof CANCEL_OUTCOMES)[number] = "ignored";
  let message: string | null = null;
  let firstOrderId: string | null = null;
  let firstItemId: string | null = null;
  let transferOrderId: string | null = null;
  const promisedOrderIds = new Set<string>();
  if (orders.length === 0) message = `picking order not found: ${key}`;

  // order_no is NOT unique upstream; every matching order is handled.
  for (const order of orders) {
    // Record the matched order even when nothing is applied (ignored rows) —
    // the admin ingest log links the invoice/TN straight to the order detail.
    firstOrderId = firstOrderId ?? order.id;
    if (order.status === "shipped") {
      sawTerminal = true;
      message = message ?? `order ${order.orderNo} already shipped`;
      continue;
    }
    sawOpen = true;
    // A 'cancelled' order FALLS THROUGH instead of being skipped (race heal,
    // 2026-12-09): the upstream sync can write picking_orders.status
    // directly — it landed before the cron read the cancel row, so the
    // order is already terminal here while the cancel WORK never ran
    // (allocations still reserve stock, items still open, picked packages
    // never got put-back rows; observed on HK ME2612-0139). Everything
    // below is idempotent, so running it on an already-cancelled order is
    // safe and heals the race; a fully-clean one applies nothing and stays
    // 'ignored' ("already cancelled").
    const healed = order.status === "cancelled";
    let releasedCount = 0;
    let flipCount = 0;
    let pbiCreated = 0;
    const items =
      source === "cancel_invoice"
        ? await queryAll<{ id: string }>(
            tx,
            sql`SELECT id FROM picking_items WHERE picking_order_id = ${order.id}`
          )
        : row.tnLineId === null
          ? []
          : await queryAll<{ id: string }>(
              tx,
              sql`SELECT id FROM picking_items WHERE picking_order_id = ${order.id} AND line_id = ${row.tnLineId}`
            );
    if (items.length === 0) {
      message = message ?? (source === "cancel_invoice" ? `no open items on ${order.orderNo}` : `tn line ${row.tnLineId} not found on ${order.orderNo}`);
      continue;
    }
    const itemIds = items.map((i) => i.id);
    firstItemId = firstItemId ?? itemIds[0] ?? null;

    // Allocated items include already-cancelled ones — the race leaves their
    // rows alive while the order status flips upstream.
    releasedCount = await releaseAllocationsForItemsTx(tx, itemIds, null, ledgerReason);
    if (releasedCount > 0) applied = true;

    // Packages of the cancelled items are the put-back material (one task
    // item each), EXCEPT those in a shipped box — that stock is gone; leave
    // its rows and box untouched. Un-boxing mirrors removePackageFromBox and
    // emptied boxes are deleted like cancelShippingBox.
    const pkgs = await queryAll<PutBackPackageRow>(
      tx,
      sql`SELECT pp.id, pp.picking_item_id AS "pickingItemId", pi.part_no AS "partNo", pp.qty,
                 pp.scanned_wcl_item_no AS "wclItemNo",
                 COALESCE(pp.scanned_date_code, pp.date_code) AS "dateCode",
                 COALESCE(pp.scanned_lot_code, pp.lot_code) AS "lotCode",
                 COALESCE(pp.scanned_coo, pp.coo) AS "coo",
                 COALESCE(pp.scanned_cow, pp.cow) AS "cow",
                 il.shelf_code AS "shelfCode",
                 COALESCE(il.org_id, po.org_id) AS "orgId",
                 COALESCE(il.sub_inventory_code, po.sub_inventory_code) AS "subInventoryCode",
                 pp.shipping_box_id AS "shippingBoxId"
          FROM picking_packages pp
          JOIN picking_items pi ON pi.id = pp.picking_item_id
          JOIN picking_orders po ON po.id = pi.picking_order_id
          LEFT JOIN inventory_lots il ON pp.source_type = 'inventory_lot' AND il.id = pp.source_id
          LEFT JOIN shipping_boxes sb ON sb.id = pp.shipping_box_id
          WHERE ${inArray(sql`pp.picking_item_id`, itemIds)}
            AND (pp.shipping_box_id IS NULL OR sb.shipped_at IS NULL)`
    );

    if (pkgs.length > 0) {
      const taskItemId = source === "cancel_invoice_tn" ? itemIds[0] : "";
      // Created as `awaiting`, not `pending`: the office usually re-raises a
      // corrected invoice for the cancelled one, so the admin confirms the
      // cancel (and records the replacement) on /cancel-records before the
      // stock is allowed to move back to the shelves (spec 2026-11-07 confirm
      // gate, 2026-11-09). The PDA queue and task assignment show `pending`
      // only, so an awaiting task is invisible to operators.
      const task = await queryGet<{ id: string }>(
        tx,
        sql`INSERT INTO put_back_tasks (id, cancel_source, cancel_source_id, picking_order_id, picking_item_id, status, created_date, last_update_date)
            VALUES (${newId()}, ${source}, ${row.id}, ${order.id}, ${taskItemId}, 'awaiting', ${now()}, ${now()})
            ON CONFLICT (cancel_source, cancel_source_id, picking_order_id, picking_item_id)
            DO UPDATE SET last_update_date = ${now()}
            RETURNING id`
      );
      if (task) {
        for (const p of pkgs) {
          const inserted = await queryGet<{ id: string }>(
            tx,
            sql`INSERT INTO put_back_task_items (id, put_back_task_id, picking_package_id, picking_item_id, part_no, wcl_item_no, qty,
                    date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, status, created_date, last_update_date)
                VALUES (${newId()}, ${task.id}, ${p.id}, ${p.pickingItemId}, ${p.partNo}, ${p.wclItemNo}, ${p.qty},
                    ${p.dateCode}, ${p.lotCode}, ${p.coo}, ${p.cow}, ${p.shelfCode}, ${p.orgId}, ${p.subInventoryCode},
                    'pending', ${now()}, ${now()})
                ON CONFLICT (picking_package_id) DO NOTHING
                RETURNING id`
          );
          if (inserted) {
            pbiCreated += 1;
            applied = true;
          }
        }
        await emitEvent(tx, {
          type: "put_back_task.created",
          topics: ["/put-back-tasks"],
          data: { taskId: task.id, pickingOrderId: order.id, orderNo: order.orderNo },
        });
      }
      // Un-box the returned packages, then drop boxes left empty. The
      // cancelled units' credited scan rows are void too (pack-at-verify
      // 2026-11-21) — shared boxes keep other orders' scans/packages.
      const boxIds = [...new Set(pkgs.map((p) => p.shippingBoxId).filter((b): b is string => !!b))];
      await queryRun(tx, sql`UPDATE picking_packages SET shipping_box_id = NULL WHERE ${inArray(sql`id`, pkgs.map((p) => p.id))}`);
      await queryRun(tx, sql`DELETE FROM pack_scans WHERE ${inArray(sql`picking_package_id`, pkgs.map((p) => p.id))}`);
      for (const boxId of boxIds) {
        const left = await queryGet<{ c: number }>(
          tx,
          sql`SELECT COUNT(*)::int AS c FROM (
            SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = ${boxId}
            UNION
            SELECT pp.id FROM picking_packages pp WHERE pp.shipping_box_id = ${boxId}
          ) box_pkgs`
        );
        if (!left || left.c === 0) {
          const box = await queryGet<{ pickingOrderId: string | null }>(
            tx,
            sql`SELECT picking_order_id AS "pickingOrderId" FROM shipping_boxes WHERE id = ${boxId}`
          );
          if (box) {
            // No box status since pack-at-verify (spec 2026-11-20) — the log
            // records the constant from-state.
            await logTransition(tx, {
              entityType: "shipping_box",
              entityId: boxId,
              fromState: "packed",
              toState: "cancelled",
              actorId: null,
              metadata: { picking_order: box.pickingOrderId, reason: ledgerReason },
            });
            await queryRun(tx, sql`DELETE FROM shipping_boxes WHERE id = ${boxId}`);
          }
        }
      }
      hadPutback = true;
    }

    // Flip open items to cancelled (already-cancelled ones stay — the race
    // leaves open items behind an upstream-cancelled order).
    const flipped = await queryRun(
      tx,
      sql`UPDATE picking_items SET status = 'cancelled', last_update_date = ${now()}
          WHERE ${inArray(sql`id`, itemIds)} AND status <> 'cancelled'`
    );
    flipCount = flipped.changes;
    if (flipCount > 0) applied = true;

    // Whole order closes when nothing but cancelled items is left (it may
    // already BE cancelled — the race — then the UPDATE no-ops and only the
    // flip counted as work).
    const remaining = await queryGet<{ c: number }>(
      tx,
      sql`SELECT COUNT(*)::int AS c FROM picking_items WHERE picking_order_id = ${order.id} AND status <> 'cancelled'`
    );
    if (!remaining || remaining.c === 0) {
      const closed = await queryRun(
        tx,
        sql`UPDATE picking_orders SET status = 'cancelled', working_by = NULL, working_at = NULL,
                  labeling_pending = false, label_printing_pending = false, label_check_pending = false, last_update_date = ${now()}
            WHERE id = ${order.id} AND status NOT IN ('cancelled', 'shipped')`
      );
      if (closed.changes > 0) {
        await logTransition(tx, {
          entityType: "picking_order",
          entityId: order.id,
          fromState: order.status,
          toState: "cancelled",
          actorId: null,
          metadata: { cancel_source: source, key, source_id: row.id },
        });
        await emitEvent(tx, {
          type: "picking_order.updated",
          topics: ["/picking-orders"],
          data: { id: order.id, orderNo: order.orderNo, cancelled: true },
        });
      }
    }
    if (healed && applied) {
      message = `order ${order.orderNo} was cancelled directly upstream — healed: released ${releasedCount} allocations, ${pbiCreated} put-back rows, ${flipCount} items cancelled`;
    } else if (healed) {
      message = message ?? `order ${order.orderNo} already cancelled`;
    } else {
      message = message ?? `${source === "cancel_invoice" ? "order" : "line"} cancelled on ${order.orderNo}`;
    }
  }

  // TN cancels also match internal transfer orders (order_no = tn_number):
  // the TN line's transfer promises are released so the promised picking
  // orders re-allocate elsewhere (spec
  // 2026-11-23-cancel-tn-release-transfer-promises-design.md).
  if (source === "cancel_invoice_tn" && row.tnLineId !== null) {
    const t = await applyTransferLineCancel(tx, row, key, ledgerReason);
    if (t.applied) {
      applied = true;
      hadPutback = hadPutback || t.hadPutback;
      message = message ?? t.message;
    }
    transferOrderId = t.transferOrderId;
    if (orders.length === 0 && t.message) message = t.message;
    // A transfer-only TN is still a match. The transfer branch owns its
    // cancelled/ignored result; a missing picking order is not no_match.
    if (orders.length === 0 && t.transferOrderId) sawTerminal = true;
    for (const id of t.promisedOrderIds) promisedOrderIds.add(id);
  }

  await refreshAllocationStatus(tx);
  if (applied) outcome = hadPutback ? "cancelled_with_putback" : "cancelled";
  else outcome = sawOpen || sawTerminal ? "ignored" : "no_match";
  // Terminal open-check: a TN that matched only a transfer order (no picking
  // order) still lands as cancelled/ignored via the transfer branch above;
  // matched-nothing stays no_match.
  return { outcome, message, orderId: firstOrderId, itemId: firstItemId, transferOrderId, promisedOrderIds: [...promisedOrderIds] };
}

// --- TN = internal transfer order branch (spec
// 2026-11-23-cancel-tn-release-transfer-promises-design.md) ---------------

interface TransferCancelResult {
  applied: boolean;
  hadPutback: boolean;
  message: string | null;
  transferOrderId: string | null;
  promisedOrderIds: string[];
}

interface TransferCancelPackageRow {
  id: string;
  transferItemId: string;
  sourceType: string;
  sourceId: string;
  qty: number;
  partNo: string;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

/** Cancel one TN line on matching internal transfer orders:
 *  1. delete the line's downstream picking promises (allocations) with
 *     RESERVE ledger rows — the cron fans out each affected picking order's
 *     scoped re-allocate after the tx;
 *  2. release the TN's own from_-partition reservations
 *     (internal_transfer_allocations);
 *  3. restore the line's unshelved, un-diverted picked packages to their
 *     source stock (mirror of removeInternalTransferPackage);
 *  4. create `awaiting` put-back tasks for diverted (direct-pick) packages;
 *  5. mark the item cancelled, the order cancelled when the last line goes.
 *  Finished orders are ignored (their promises materialized at finish);
 *  already-cancelled orders are skipped (idempotent reprocess). */
async function applyTransferLineCancel(
  tx: DbOrTx,
  row: CancelSourceRow,
  key: string,
  ledgerReason: string
): Promise<TransferCancelResult> {
  const orders = await queryAll<{ id: string; orderNo: string; status: string }>(
    tx,
    sql`SELECT id, order_no AS "orderNo", status FROM internal_transfer_orders WHERE order_no = ${key} ORDER BY id`
  );
  let applied = false;
  let hadPutback = false;
  let message: string | null = null;
  let transferOrderId: string | null = null;
  const promisedOrderIds = new Set<string>();

  for (const order of orders) {
    await lockInternalTransferOrderRow(tx, order.id);
    const current = await queryGet<{ status: string }>(
      tx,
      sql`SELECT status FROM internal_transfer_orders WHERE id = ${order.id}`
    );
    if (current) order.status = current.status;
    transferOrderId = transferOrderId ?? order.id;
    if (order.status === "cancelled") {
      message = message ?? `transfer order ${order.orderNo} already cancelled`;
      continue;
    }
    if (order.status === "finished") {
      message = message ?? `transfer order ${order.orderNo} already finished`;
      continue;
    }
    const items = await queryAll<{ id: string; status: string }>(
      tx,
      sql`SELECT id, status FROM internal_transfer_items
          WHERE transfer_order_id = ${order.id} AND line_id = ${row.tnLineId} AND status <> 'cancelled'`
    );
    if (items.length === 0) {
      message = message ?? `tn line ${row.tnLineId} not found on transfer order ${order.orderNo}`;
      continue;
    }
    applied = true;
    const itemIds = items.map((i) => i.id);
    const at = now();

    // 1. Downstream picking promises off this line.
    const promiseOrders = await queryAll<{ pickingOrderId: string }>(
      tx,
      sql`SELECT DISTINCT pi.picking_order_id AS "pickingOrderId"
          FROM allocations a JOIN picking_items pi ON pi.id = a.picking_item_id
          WHERE ${inArray(sql`a.internal_transfer_item_id`, itemIds)}`
    );
    const promises = await queryAll<{ id: string; qty: number; partNo: string; pickingItemId: string }>(
      tx,
      sql`SELECT a.id, a.qty, pi.part_no AS "partNo", a.picking_item_id AS "pickingItemId"
          FROM allocations a JOIN picking_items pi ON pi.id = a.picking_item_id
          WHERE ${inArray(sql`a.internal_transfer_item_id`, itemIds)} AND a.qty > 0`
    );
    await archiveAllocationDeletes(tx, {
      where: sql`${inArray(sql`internal_transfer_item_id`, itemIds)}`,
      reason: "released",
      actorId: null, // cron — no actor
    });
    await queryRun(tx, sql`DELETE FROM allocations WHERE ${inArray(sql`internal_transfer_item_id`, itemIds)}`);
    const downstreamItemIds = [...new Set(promises.map((p) => p.pickingItemId))];
    if (downstreamItemIds.length > 0) {
      // allocated_qty on the items is Σ allocations — refresh after the wipe.
      await queryRun(
        tx,
        sql`UPDATE picking_items pi SET allocated_qty = (
              SELECT COALESCE(SUM(a.qty), 0)::int FROM allocations a WHERE a.picking_item_id = pi.id
            ), last_update_date = ${at}
            WHERE ${inArray(sql`pi.id`, downstreamItemIds)}`
      );
    }
    for (const p of promiseOrders) promisedOrderIds.add(p.pickingOrderId);

    // 2. The TN's own from_-partition reservations.
    const own = await queryAll<{ id: string; qty: number; inventoryLotId: string | null; partNo: string }>(
      tx,
      sql`SELECT a.id, a.qty, a.inventory_lot_id AS "inventoryLotId", iti.part_no AS "partNo"
          FROM internal_transfer_allocations a
          JOIN internal_transfer_items iti ON iti.id = a.transfer_item_id
          WHERE ${inArray(sql`a.transfer_item_id`, itemIds)} AND a.qty > 0`
    );
    await queryRun(tx, sql`DELETE FROM internal_transfer_allocations WHERE ${inArray(sql`transfer_item_id`, itemIds)}`);
    const freedLotIds = new Set<string>();
    if (own.length > 0) {
      await tx.insert(inventoryTransactions).values(
        own.map((a) => {
          if (a.inventoryLotId) freedLotIds.add(a.inventoryLotId);
          return {
            id: newId(),
            inventoryLotId: a.inventoryLotId,
            partNo: a.partNo,
            txnType: "RESERVE",
            qtyType: "reserved",
            qtyDelta: -a.qty,
            referenceType: "internal_transfer_allocation",
            referenceId: a.id,
            actorId: null,
            txnReason: ledgerReason,
            txnAt: at,
          };
        })
      );
    }

    // 3. Restore unshelved, un-diverted picked packages to their source.
    const pkgs = await queryAll<TransferCancelPackageRow>(
      tx,
      sql`SELECT itp.id, itp.transfer_item_id AS "transferItemId", itp.source_type AS "sourceType",
                 itp.source_id AS "sourceId", itp.qty, iti.part_no AS "partNo",
                 itp.date_code AS "dateCode", itp.lot_code AS "lotCode", itp.coo, itp.cow
          FROM internal_transfer_packages itp
          JOIN internal_transfer_items iti ON iti.id = itp.transfer_item_id
          WHERE ${inArray(sql`itp.transfer_item_id`, itemIds)}
            AND itp.picking_package_id IS NULL AND itp.shelf_code IS NULL`
    );
    await restoreTransferPackages(tx, pkgs, ledgerReason, at);
    for (const lotId of freedLotIds) await recomputeLot(tx, lotId);

    // 4. Diverted (promise direct-pick) packages — the physical stock sits in
    // the downstream picking order's packages; put it back via the awaiting
    // put-back queue (admin confirm gate, same as the invoice cancel).
    const diverted = await queryAll<PutBackPackageRow>(
      tx,
      sql`SELECT pp.id, pp.picking_item_id AS "pickingItemId", pi.part_no AS "partNo", pp.qty,
                 pp.scanned_wcl_item_no AS "wclItemNo",
                 COALESCE(pp.scanned_date_code, pp.date_code) AS "dateCode",
                 COALESCE(pp.scanned_lot_code, pp.lot_code) AS "lotCode",
                 COALESCE(pp.scanned_coo, pp.coo) AS "coo",
                 COALESCE(pp.scanned_cow, pp.cow) AS "cow",
                 il.shelf_code AS "shelfCode",
                 COALESCE(il.org_id, po.org_id) AS "orgId",
                 COALESCE(il.sub_inventory_code, po.sub_inventory_code) AS "subInventoryCode",
                 pp.shipping_box_id AS "shippingBoxId"
          FROM internal_transfer_packages itp
          JOIN picking_packages pp ON pp.id = itp.picking_package_id
          JOIN picking_items pi ON pi.id = pp.picking_item_id
          JOIN picking_orders po ON po.id = pi.picking_order_id
          LEFT JOIN inventory_lots il ON pp.source_type = 'inventory_lot' AND il.id = pp.source_id
          WHERE ${inArray(sql`itp.transfer_item_id`, itemIds)}`
    );
    if (diverted.length > 0) {
      const first = diverted[0];
      const poRow = await queryGet<{ oid: string }>(
        tx,
        sql`SELECT picking_order_id AS "oid" FROM picking_items WHERE id = ${first.pickingItemId}`
      );
      const task = await queryGet<{ id: string }>(
        tx,
        sql`INSERT INTO put_back_tasks (id, cancel_source, cancel_source_id, picking_order_id, picking_item_id, status, created_date, last_update_date)
            VALUES (${newId()}, 'cancel_invoice_tn', ${row.id}, ${poRow?.oid ?? ""}, ${first.pickingItemId}, 'awaiting', ${at}, ${at})
            ON CONFLICT (cancel_source, cancel_source_id, picking_order_id, picking_item_id)
            DO UPDATE SET last_update_date = ${at}
            RETURNING id`
      );
      for (const p of diverted) {
        await queryRun(
          tx,
          sql`INSERT INTO put_back_task_items (id, put_back_task_id, picking_package_id, picking_item_id, part_no, wcl_item_no, qty,
                  date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, status, created_date, last_update_date)
              VALUES (${newId()}, ${task!.id}, ${p.id}, ${p.pickingItemId}, ${p.partNo}, ${p.wclItemNo}, ${p.qty},
                  ${p.dateCode}, ${p.lotCode}, ${p.coo}, ${p.cow}, ${p.shelfCode}, ${p.orgId}, ${p.subInventoryCode},
                  'pending', ${at}, ${at})
              ON CONFLICT (picking_package_id) DO NOTHING`
        );
      }
      await emitEvent(tx, {
        type: "put_back_task.created",
        topics: ["/put-back-tasks"],
        data: { taskId: task!.id, orderNo: order.orderNo, transfer: true },
      });
      hadPutback = true;
    }

    // 5. Item counters: allocated wiped; picked = what remains (shelved +
    //    diverted). Status is cancelled regardless of the counters —
    //    recomputeTransferItem would flip it back to pending/picked.
    await queryRun(
      tx,
      sql`UPDATE internal_transfer_items iti SET status = 'cancelled', allocated_qty = 0,
              picked_qty = (SELECT COALESCE(SUM(qty), 0)::int FROM internal_transfer_packages itp
                           WHERE itp.transfer_item_id = iti.id),
              last_update_date = ${at}
          WHERE ${inArray(sql`iti.id`, itemIds)}`
    );
    for (const item of items) {
      await logTransition(tx, {
        entityType: "internal_transfer_item",
        entityId: item.id,
        fromState: item.status,
        toState: "cancelled",
        actorId: null,
        metadata: { tn_line_id: row.tnLineId, source_id: row.id },
      });
    }

    // Whole order closes when nothing but cancelled items is left.
    const remaining = await queryGet<{ c: number }>(
      tx,
      sql`SELECT COUNT(*)::int AS c FROM internal_transfer_items
          WHERE transfer_order_id = ${order.id} AND status <> 'cancelled'`
    );
    if (!remaining || remaining.c === 0) {
      await queryRun(
        tx,
        sql`UPDATE internal_transfer_orders SET status = 'cancelled', working_by = NULL, working_at = NULL,
                  last_update_date = ${at}
            WHERE id = ${order.id} AND status <> 'cancelled'`
      );
      await logTransition(tx, {
        entityType: "internal_transfer_order",
        entityId: order.id,
        fromState: order.status,
        toState: "cancelled",
        actorId: null,
        metadata: { cancel_source: "cancel_invoice_tn", source_id: row.id, tn_line_id: row.tnLineId },
      });
      await emitEvent(tx, {
        type: "internal-transfer.updated",
        topics: ["/internal-transfer-orders"],
        data: { transferOrderId: order.id, status: "cancelled" },
      });
    }
    message = message ?? `line cancelled on transfer order ${order.orderNo}`;
  }

  return { applied, hadPutback, message, transferOrderId, promisedOrderIds: [...promisedOrderIds] };
}

/** Mirror of removeInternalTransferPackage's restore branches, minus the
 *  actor/permission context (the cron has none). Deletes the package rows it
 *  restored and writes the PICK-reversal ledger rows. Shelved packages are
 *  excluded by the caller (their stock already landed as destination lots). */
async function restoreTransferPackages(
  tx: DbOrTx,
  pkgs: TransferCancelPackageRow[],
  ledgerReason: string,
  at: Date
): Promise<void> {
  const txnRows: (typeof inventoryTransactions.$inferInsert)[] = [];
  for (const pkg of pkgs) {
    const base = {
      partNo: pkg.partNo,
      txnType: "PICK",
      dateCode: pkg.dateCode,
      lotCode: pkg.lotCode,
      coo: pkg.coo,
      cow: pkg.cow,
      referenceType: "internal_transfer_item",
      referenceId: pkg.transferItemId,
      actorId: null,
      txnReason: ledgerReason,
      txnAt: at,
    };
    if (pkg.sourceType === "inventory_lot") {
      const lot = await queryGet<{ id: string; shelfCode: string | null; boxId: string | null }>(
        tx,
        sql`SELECT id, shelf_code AS "shelfCode", box_id AS "boxId" FROM inventory_lots WHERE id = ${pkg.sourceId}`
      );
      if (!lot) continue; // source lot gone — keep the package row as the audit record
      await queryRun(tx, sql`UPDATE inventory_lots SET total_qty = total_qty + ${pkg.qty} WHERE id = ${lot.id}`);
      txnRows.push(
        { ...base, id: newId(), inventoryLotId: lot.id, shelfCode: lot.shelfCode, boxId: lot.boxId, receivingInvoiceItemId: null, qtyType: "reserved", qtyDelta: pkg.qty },
        { ...base, id: newId(), inventoryLotId: lot.id, shelfCode: lot.shelfCode, boxId: lot.boxId, receivingInvoiceItemId: null, qtyType: "on_hand", qtyDelta: pkg.qty }
      );
    } else if (pkg.sourceType === "receiving_invoice_item") {
      const rii = await queryGet<{ id: string; boxId: string | null }>(
        tx,
        sql`SELECT id, ctn_no AS "boxId" FROM receiving_invoice_items WHERE id = ${pkg.sourceId}`
      );
      if (!rii) continue;
      await queryRun(
        tx,
        sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${pkg.qty} WHERE id = ${rii.id}`
      );
      txnRows.push(
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: rii.boxId, receivingInvoiceItemId: rii.id, qtyType: "reserved", qtyDelta: pkg.qty },
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: rii.boxId, receivingInvoiceItemId: rii.id, qtyType: "on_hand", qtyDelta: pkg.qty }
      );
    } else if (pkg.sourceType === "receiving_order") {
      const lines = await queryAll<{ id: string; pickedQty: number; boxId: string | null }>(
        tx,
        sql`SELECT rii.id, rii.picked_qty AS "pickedQty", rii.ctn_no AS "boxId"
            FROM receiving_invoice_items rii
            JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            WHERE ri.receiving_order_id = ${pkg.sourceId}
              AND (rii.part_no = ${pkg.partNo} OR rii.wcl_item_no = ${pkg.partNo})
              AND rii.picked_qty > 0
            ORDER BY rii.date_code DESC NULLS FIRST, rii.id DESC`
      );
      let left = pkg.qty;
      for (const line of lines) {
        if (left <= 0) break;
        const give = Math.min(line.pickedQty, left);
        await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${give} WHERE id = ${line.id}`);
        txnRows.push(
          { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: line.boxId, receivingInvoiceItemId: line.id, qtyType: "reserved", qtyDelta: give },
          { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: line.boxId, receivingInvoiceItemId: line.id, qtyType: "on_hand", qtyDelta: give }
        );
        left -= give;
      }
      if (left > 0) continue; // cannot restore — keep the package row as the audit record
    } else {
      continue;
    }
    await queryRun(tx, sql`DELETE FROM internal_transfer_packages WHERE id = ${pkg.id}`);
  }
  if (txnRows.length > 0) await tx.insert(inventoryTransactions).values(txnRows);
}

interface PutBackPackageRow {
  id: string;
  pickingItemId: string;
  partNo: string;
  qty: number;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  shelfCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  shippingBoxId: string | null;
}

async function upsertCancelRecord(
  dbOrTx: DbOrTx,
  source: CancelSource,
  row: CancelSourceRow,
  outcome: string,
  message: string | null,
  orderId: string | null,
  itemId: string | null,
  transferOrderId: string | null,
  status: "done" | "error"
): Promise<void> {
  await queryRun(
    dbOrTx,
    sql`INSERT INTO cancel_records (id, source, source_id, pi_invoice_num, tn_number, tn_line_id, org_id,
            picking_order_id, picking_item_id, transfer_order_id, outcome, message, source_ts, status, created_date, last_update_date)
        VALUES (${newId()}, ${source}, ${row.id}, ${row.piInvoiceNum}, ${row.tnNumber}, ${row.tnLineId}, ${row.orgId},
            ${orderId}, ${itemId}, ${transferOrderId}, ${outcome}, ${message}, ${row.sourceTs}, ${status}, ${now()}, ${now()})
        ON CONFLICT (source, source_id) DO UPDATE SET
            outcome = ${outcome}, message = ${message},
            picking_order_id = ${orderId}, picking_item_id = ${itemId}, transfer_order_id = ${transferOrderId},
            source_ts = ${row.sourceTs}, status = ${status}, last_update_date = ${now()}`
  );
}

/** Admin list of the ingest log (newest first). Rows that matched nothing
 *  (`no_match`) are deliberately hidden — they are cron audit trail only, the
 *  admin page shows what the cancel-ingest actually had to take care of. */
export async function listCancelRecords(
  db: DbOrTx,
  filter?: { source?: string; outcome?: string }
): Promise<unknown[]> {
  return queryAll(
    db,
    sql`SELECT r.id, r.source, r.source_id AS "sourceId",
               COALESCE(r.pi_invoice_num, r.tn_number) AS "invoiceNum",
               r.tn_line_id::int AS "tnLineId",
               po.order_no AS "orderNo", r.picking_order_id AS "pickingOrderId",
               ito.order_no AS "transferOrderNo", r.transfer_order_id AS "transferOrderId",
               r.outcome, r.message, r.status,
               r.replacement_order_no AS "replacementOrderNo", rep.id AS "replacementOrderId",
               r.source_ts AS "sourceTs", r.created_date AS "createdDate", r.last_update_date AS "lastUpdateDate",
               (SELECT COUNT(*)::int FROM put_back_tasks t WHERE t.cancel_source = r.source AND t.cancel_source_id = r.source_id) AS "putBackTasks",
               (SELECT COUNT(*)::int FROM put_back_tasks t WHERE t.cancel_source = r.source AND t.cancel_source_id = r.source_id AND t.status = 'awaiting') AS "awaitingPutBacks"
        FROM cancel_records r
        LEFT JOIN picking_orders po ON po.id = r.picking_order_id
        LEFT JOIN internal_transfer_orders ito ON ito.id = r.transfer_order_id
        -- The replacement is matched by order_no (no FK — it may not be synced
        -- in yet); ambiguous duplicates resolve to no link.
        LEFT JOIN LATERAL (
          SELECT min(po2.id) AS id FROM picking_orders po2
          WHERE po2.order_no = r.replacement_order_no
          HAVING COUNT(DISTINCT po2.id) = 1
        ) rep ON TRUE
        WHERE r.outcome <> 'no_match'
          AND (${filter?.source ?? null}::text IS NULL OR r.source = ${filter?.source ?? null})
          AND (${filter?.outcome ?? null}::text IS NULL OR r.outcome = ${filter?.outcome ?? null})
        ORDER BY r.created_date DESC
        LIMIT 500`
  );
}

/** Admin: record the corrected invoice the office raised instead of the
 *  cancelled one. Free-text order number, no FK — the replacement order may
 *  not be synced in yet. Empty clears it. */
export async function setCancelReplacement(
  db: AppDb,
  input: { recordId: string; replacementOrderNo: string | null; actorId: string }
): Promise<{ id: string; replacementOrderNo: string | null }> {
  const value = input.replacementOrderNo?.trim() || null;
  return db.transaction(async (tx) => {
    const rec = await queryGet<{ id: string; source: CancelSource; sourceId: string; current: string | null }>(
      tx,
      sql`SELECT id, source, source_id AS "sourceId", replacement_order_no AS "current"
          FROM cancel_records WHERE id = ${input.recordId}`
    );
    if (!rec) throw new HTTPException(404, { message: "cancel_record_not_found" });
    await queryRun(
      tx,
      sql`UPDATE cancel_records SET replacement_order_no = ${value}, last_update_date = ${now()} WHERE id = ${rec.id}`
    );
    await logTransition(tx, {
      entityType: "cancel_record",
      entityId: rec.id,
      fromState: rec.current,
      toState: value ?? "(cleared)", // to_state is NOT NULL
      actorId: input.actorId,
      metadata: { source: rec.source, source_id: rec.sourceId, field: "replacement_order_no" },
    });
    await emitEvent(tx, {
      type: "cancel_record.processed",
      topics: ["/cancel-records"],
      data: { source: rec.source, sourceId: rec.sourceId, outcome: "replacement_set" },
    });
    return { id: rec.id, replacementOrderNo: value };
  });
}

/** Admin confirm gate: release the awaiting put-back tasks of one cancel row
 *  to the PDA queue. The cancel cron creates tasks as `awaiting` because the
 *  stock usually moves to a re-raised invoice — until an admin confirms here,
 *  no operator sees the task and it is not assignable. */
export async function confirmCancelPutBack(
  db: AppDb,
  input: { recordId: string; actorId: string }
): Promise<{ id: string; tasksReleased: number }> {
  return db.transaction(async (tx) => {
    const rec = await queryGet<{ id: string; source: CancelSource; sourceId: string; orderNo: string | null }>(
      tx,
      sql`SELECT r.id, r.source, r.source_id AS "sourceId", po.order_no AS "orderNo"
          FROM cancel_records r
          LEFT JOIN picking_orders po ON po.id = r.picking_order_id
          WHERE r.id = ${input.recordId}`
    );
    if (!rec) throw new HTTPException(404, { message: "cancel_record_not_found" });
    const tasks = await queryAll<{ id: string; pickingOrderId: string }>(
      tx,
      sql`SELECT id, picking_order_id AS "pickingOrderId" FROM put_back_tasks
          WHERE cancel_source = ${rec.source} AND cancel_source_id = ${rec.sourceId} AND status = 'awaiting'
          ORDER BY created_date`
    );
    if (tasks.length === 0) throw new HTTPException(409, { message: "no_awaiting_putback_tasks" });

    for (const task of tasks) {
      await queryRun(
        tx,
        sql`UPDATE put_back_tasks SET status = 'pending', last_update_date = ${now()} WHERE id = ${task.id}`
      );
      await logTransition(tx, {
        entityType: "put_back_task",
        entityId: task.id,
        fromState: "awaiting",
        toState: "pending",
        actorId: input.actorId,
        metadata: { cancel_source: rec.source, source_id: rec.sourceId, order_no: rec.orderNo },
      });
      await emitEvent(tx, {
        type: "put_back_task.created",
        topics: ["/put-back-tasks"],
        data: { taskId: task.id, pickingOrderId: task.pickingOrderId, orderNo: rec.orderNo },
      });
    }
    await emitEvent(tx, {
      type: "cancel_record.processed",
      topics: ["/cancel-records"],
      data: { source: rec.source, sourceId: rec.sourceId, outcome: "putback_confirmed" },
    });
    return { id: rec.id, tasksReleased: tasks.length };
  });
}
