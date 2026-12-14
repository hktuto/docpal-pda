// Put-away auto-release of unconfirmed picking allocations
// (spec docs/superpowers/specs/2026-11-24-putaway-auto-release-dock-allocations-design.md).
//
// A picking order that is allocated (status 'pending'/'picking') but not
// finished holds RESERVE rows against a receiving order's dock stock —
// receiving_invoice_item rows, order-level dock rows (receiving_order_id) and
// box lots sourced from the order's items. Those reservations cap the put-away
// scan's remaining qty and hard-block the unbox guard (lot_has_pick_allocations),
// so a stale unconfirmed picking order physically freezes the warehouse's
// put-away. When the warehouse puts the receiving order away (first staging
// scan / shelf-direct commit / unbox), the put-away flow releases ALL such
// allocation rows first — manual pins included (product decision 2026-11-24:
// the put-away must not be blocked by anything) — except rows of orders holding
// a LIVE PDA work lock (an operator is actively scanning against those rows;
// the lock expires and a later put-away action releases them, same expiry rule
// as every reclaim path). Finished orders' rows are consumed at finish; any
// leftover picking_finished row is a phantom reservation and released too.
//
// Each released row gets a RESERVE-release ledger row, a lot allocated_qty
// recompute (lot-sourced rows) and a picking-item recompute; per affected
// picking order one allocation_released audit entry + one allocation.computed
// SSE event, then one refreshAllocationStatus pass at the end.

import { sql } from "drizzle-orm";
import { queryAll, queryRun, type DbOrTx } from "./query.js";
import { allocations, inventoryTransactions } from "./schema/index.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import { logTransition, recomputeLot, recomputePickingItem } from "./picking.js";
import { archiveAllocationDeletes } from "./allocationHistory.js";
import { workLockExpiry, refreshAllocationStatus } from "./allocate.js";

export interface DockReleaseSummary {
  releasedRows: number;
  releasedQty: number;
  /** How many of the released rows were admin manual pins. */
  manualRows: number;
  affectedOrders: { pickingOrderId: string; orderNo: string; qty: number }[];
  /** Order numbers whose rows were kept because of a live PDA work lock. */
  skippedLockedOrders: string[];
}

interface ReleaseRow {
  id: string;
  pickingItemId: string;
  pickingOrderId: string;
  orderNo: string;
  orderStatus: string;
  qty: number;
  manual: boolean;
  inventoryLotId: string | null;
  receivingInvoiceItemId: string | null;
  partNo: string;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  shelfCode: string | null;
  boxId: string | null;
  workingBy: string | null;
  workingAt: Date | null;
}

/**
 * Release every allocation row of unconfirmed (pending/picking), non-live-locked
 * picking orders holding stock from `receivingOrderId`'s dock sources. Runs
 * inside the caller's transaction — a guard failure or rollback undoes it.
 * Cheap no-op (one indexed query) when nothing holds the order's stock.
 */
export async function releaseUnconfirmedDockAllocations(
  tx: DbOrTx,
  receivingOrderId: string,
  actorId: string
): Promise<DockReleaseSummary> {
  const expiry = workLockExpiry();
  const rows = await queryAll<ReleaseRow>(
    tx,
    sql`SELECT a.id, a.picking_item_id AS "pickingItemId", po.id AS "pickingOrderId",
               po.order_no AS "orderNo", po.status AS "orderStatus", a.qty, a.manual,
               a.inventory_lot_id AS "inventoryLotId",
               a.receiving_invoice_item_id AS "receivingInvoiceItemId",
               COALESCE(il.part_no, rii.part_no, pi.part_no) AS "partNo",
               COALESCE(il.date_code, rii.date_code) AS "dateCode",
               COALESCE(il.lot_code, rii.lot_code) AS "lotCode",
               COALESCE(il.coo, rii.coo) AS "coo",
               COALESCE(il.cow, rii.cow) AS "cow",
               il.shelf_code AS "shelfCode",
               COALESCE(il.box_id, rii.ctn_no) AS "boxId",
               po.working_by AS "workingBy", po.working_at AS "workingAt"
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
        LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
        WHERE po.status IN ('pending', 'picking', 'picking_finished')
          AND (
            a.receiving_order_id = ${receivingOrderId}
            OR a.receiving_invoice_item_id IN (
              SELECT rii2.id FROM receiving_invoice_items rii2
              JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
              WHERE ri2.receiving_order_id = ${receivingOrderId})
            OR a.inventory_lot_id IN (
              SELECT ils.inventory_lot_id FROM inventory_lot_sources ils
              JOIN receiving_invoice_items rii3 ON rii3.id = ils.receiving_invoice_item_id
              JOIN receiving_invoices ri3 ON ri3.id = rii3.receiving_invoice_id
              WHERE ri3.receiving_order_id = ${receivingOrderId})
          )`
  );
  const summary: DockReleaseSummary = {
    releasedRows: 0,
    releasedQty: 0,
    manualRows: 0,
    affectedOrders: [],
    skippedLockedOrders: [],
  };
  if (rows.length === 0) return summary;

  const perOrder = new Map<string, { orderNo: string; status: string; qty: number }>();
  const skipped = new Set<string>();
  for (const r of rows) {
    if (r.workingBy && r.workingAt && r.workingAt >= expiry) {
      skipped.add(r.orderNo);
      continue;
    }
    await archiveAllocationDeletes(tx, { where: sql`id = ${r.id}`, reason: "auto-released", actorId });
    await queryRun(tx, sql`DELETE FROM allocations WHERE id = ${r.id}`);
    await tx.insert(inventoryTransactions).values({
      id: newId(),
      inventoryLotId: r.inventoryLotId,
      partNo: r.partNo,
      shelfCode: r.shelfCode,
      boxId: r.boxId,
      txnType: "RESERVE",
      qtyType: "reserved",
      qtyDelta: -r.qty,
      dateCode: r.dateCode,
      lotCode: r.lotCode,
      coo: r.coo,
      cow: r.cow,
      referenceType: "allocation",
      referenceId: r.id,
      receivingInvoiceItemId: r.receivingInvoiceItemId,
      actorId,
      txnReason: "put-away: release unconfirmed picking allocation",
      txnAt: now(),
    });
    if (r.inventoryLotId) await recomputeLot(tx, r.inventoryLotId);
    await recomputePickingItem(tx, r.pickingItemId);
    summary.releasedRows += 1;
    summary.releasedQty += r.qty;
    if (r.manual) summary.manualRows += 1;
    const agg = perOrder.get(r.pickingOrderId) ?? { orderNo: r.orderNo, status: r.orderStatus, qty: 0 };
    agg.qty += r.qty;
    perOrder.set(r.pickingOrderId, agg);
  }
  summary.skippedLockedOrders = [...skipped];

  for (const [pickingOrderId, agg] of perOrder) {
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: pickingOrderId,
      fromState: agg.status,
      toState: agg.status,
      actorId,
      metadata: {
        action: "allocation_released",
        reason: "putaway",
        qty: agg.qty,
        receivingOrderId,
      },
    });
    await emitEvent(tx, {
      type: "allocation.computed",
      topics: ["/picking-orders"],
      data: {
        scope: "picking-order",
        pickingOrderId,
        action: "released",
        qty: agg.qty,
        reason: "putaway",
      },
    });
    summary.affectedOrders.push({ pickingOrderId, orderNo: agg.orderNo, qty: agg.qty });
  }

  if (summary.releasedRows > 0) {
    await refreshAllocationStatus(tx);
  }
  return summary;
}
