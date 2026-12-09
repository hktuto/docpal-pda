import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryGet, queryRun } from "./query.js";
import { emitEvent } from "./events.js";
import { logTransition } from "./picking.js";
import { workLockExpiry } from "./allocate.js";

/**
 * Admin "Cancel VMI order" (owner request 2026-12-09): hard-DELETE a freshly
 * uploaded VMI picking order so the same VMI Ref.No can be re-uploaded
 * (vmi-create 409s on an existing order_no). The delete is unconditional
 * hard delete — no status flip, no tombstone — cascading to the order's
 * items, allocations (via items), picking_tasks, packages, pack scans,
 * packaging entries and cancel-line transfers.
 *
 * Guards (409) — a VMI order is only cancellable while nothing has touched it:
 *   not_vmi_picking_order        — picking_order_type != 'vmi' (the [TEST]
 *                                  creator has its own delete endpoint)
 *   picking_order_not_pending    — status != 'pending'
 *   picking_order_locked         — a live PDA work lock (someone has the
 *                                  picking page open; working_at within the
 *                                  10-min TTL)
 *   picking_order_has_allocations— any allocations row on the order's items
 *                                  (Σ allocated_qty alone is not trusted —
 *                                  orphaned counters drift)
 *   picking_order_has_scans      — picking_packages / pack_scans rows or
 *                                  Σ picked_qty > 0 (scan traces block the
 *                                  delete; package rows cascade anyway but
 *                                  we refuse before anything is removed)
 *   picking_order_has_boxes      — shipping_boxes / shipping_box_items rows
 *                                  (no FK cascade — they would block the
 *                                  delete with a raw FK error)
 *   picking_order_has_label_prints / _jobs — label_prints /
 *                                  auto_labeling_jobs rows (no FK cascade)
 *   picking_order_has_put_backs  — put_back_tasks rows (cascade exists, but a
 *                                  put-back means real stock movement)
 */
export async function cancelVmiPickingOrder(
  db: AppDb,
  input: { orderId: string; actorId: string }
): Promise<{ id: string; orderNo: string; deleted: boolean }> {
  return db.transaction(async (tx) => {
    // Row lock so a concurrent PDA scan/lock can't slip between the guards
    // and the DELETE.
    const order = await queryGet<{
      id: string;
      orderNo: string;
      pickingOrderType: string | null;
      status: string;
    }>(
      tx,
      sql`SELECT id, order_no AS "orderNo", picking_order_type AS "pickingOrderType", status
          FROM picking_orders WHERE id = ${input.orderId} FOR UPDATE`
    );
    if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
    if (order.pickingOrderType !== "vmi") throw new HTTPException(409, { message: "not_vmi_picking_order" });
    if (order.status !== "pending") throw new HTTPException(409, { message: "picking_order_not_pending" });

    const locked = await queryGet<{ n: number }>(
      tx,
      sql`SELECT COUNT(*)::int AS n FROM picking_orders
          WHERE id = ${order.id} AND working_by IS NOT NULL AND working_at > ${workLockExpiry()}`
    );
    if ((locked?.n ?? 0) > 0) throw new HTTPException(409, { message: "picking_order_locked" });

    const traces = await queryGet<{
      allocations: number;
      packages: number;
      packScans: number;
      pickedQty: number;
      boxes: number;
      boxItems: number;
      labelPrints: number;
      labelJobs: number;
      putBacks: number;
    }>(
      tx,
      sql`SELECT
            (SELECT COUNT(*)::int FROM allocations a
              JOIN picking_items pi ON pi.id = a.picking_item_id
              WHERE pi.picking_order_id = ${order.id}) AS allocations,
            (SELECT COUNT(*)::int FROM picking_packages WHERE picking_order_id = ${order.id}) AS packages,
            (SELECT COUNT(*)::int FROM pack_scans WHERE picking_order_id = ${order.id}) AS "packScans",
            (SELECT COALESCE(SUM(picked_qty), 0)::int FROM picking_items WHERE picking_order_id = ${order.id}) AS "pickedQty",
            (SELECT COUNT(*)::int FROM shipping_boxes WHERE picking_order_id = ${order.id}) AS boxes,
            (SELECT COUNT(*)::int FROM shipping_box_items
              WHERE picking_item_id IN (SELECT id FROM picking_items WHERE picking_order_id = ${order.id})) AS "boxItems",
            (SELECT COUNT(*)::int FROM label_prints WHERE picking_order_id = ${order.id}) AS "labelPrints",
            (SELECT COUNT(*)::int FROM auto_labeling_jobs WHERE picking_order_id = ${order.id}) AS "labelJobs",
            (SELECT COUNT(*)::int FROM put_back_tasks WHERE picking_order_id = ${order.id}) AS "putBacks"`
    );
    if ((traces?.allocations ?? 0) > 0) throw new HTTPException(409, { message: "picking_order_has_allocations" });
    if ((traces?.packages ?? 0) > 0 || (traces?.packScans ?? 0) > 0 || (traces?.pickedQty ?? 0) > 0)
      throw new HTTPException(409, { message: "picking_order_has_scans" });
    if ((traces?.boxes ?? 0) > 0 || (traces?.boxItems ?? 0) > 0)
      throw new HTTPException(409, { message: "picking_order_has_boxes" });
    if ((traces?.labelPrints ?? 0) > 0) throw new HTTPException(409, { message: "picking_order_has_label_prints" });
    if ((traces?.labelJobs ?? 0) > 0) throw new HTTPException(409, { message: "picking_order_has_label_jobs" });
    if ((traces?.putBacks ?? 0) > 0) throw new HTTPException(409, { message: "picking_order_has_put_backs" });

    // Hard delete — everything FK-cascades from the order row (items →
    // allocations; packages; pack scans; picking_tasks; packaging entries;
    // cancel-line transfers). shipping_boxes / label_prints / auto-labeling
    // jobs / shipping_box_items were guarded above (no FK cascade).
    await queryRun(tx, sql`DELETE FROM picking_orders WHERE id = ${order.id}`);

    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: order.status,
      toState: "deleted",
      actorId: input.actorId,
      metadata: { orderNo: order.orderNo, reason: "vmi order cancel" },
    });
    await emitEvent(tx, {
      type: "picking_order.deleted",
      topics: ["/picking-orders"],
      data: { id: order.id, orderNo: order.orderNo, actorId: input.actorId },
    });

    return { id: order.id, orderNo: order.orderNo, deleted: true };
  });
}
