import { sql, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import { logTransition, recomputePickingItem, reduceAllocation } from "./picking.js";
import { allocateForPickingOrder } from "./allocate.js";
import { normalizePartNo } from "../decode/codecs.js";

// ---------------------------------------------------------------------------
// Cancel line transfer (spec
// docs/superpowers/specs/2026-12-09-cancel-line-transfer-design.md).
// A cancelled invoice/TN line's picked stock usually belongs to the
// replacement invoice the office re-raises — instead of put-back → shelf →
// re-allocate → re-pick, the admin moves the picked packages straight onto
// the replacement order's matching line from /cancel-records.
//
// Accounting mirrors a real scan (db/picking.ts scanPickingOrderReel):
//   - picking_packages re-point to the target item/order (the physical stock
//     left its lot/receiving source at the ORIGINAL pick — never deducted
//     twice);
//   - the target item's allocations shrink FIFO by the transferred qty (the
//     plan is consumed exactly as if the operator had scanned these reels);
//   - transfer-promise allocations (internal_transfer_item_id) are skipped,
//     same as the scan — they are not physically consumable;
//   - qty beyond the target's allocations is tolerated as picked-without-
//     allocation (manual-only recompute policy: the next admin Re-allocate
//     nets it out — open demand is qty − Σ packages, so it never double-books);
//   - picked_qty / status recompute via recomputePickingItem; the target
//     order flips pending/allocated → picking like a first scan. A full
//     target line is NOT auto-finished — finishing stays with the operator.
//
// The put-back side: transferred put_back_task_items flip to 'transferred'
// (never credited back to a shelf); a task whose items all left this way
// closes as 'transferred' (it was never worked). Items already put back are
// untouchable — only status 'pending' rows transfer.
//
// Un-picked path (enhancement, same day): a cancelled line whose demand the
// cancel ingest already released (no packages) also transfers — the target
// line's part gets an on-the-spot scoped allocation run over the pool the
// cancel just freed (allocateForPickingOrder with partNos narrowed). Nothing
// physical moves; cancel_line_transfers records the outcome of BOTH paths
// (the picking order detail shows 已轉去 / 接收自 links from it).
//
// Label decision (owner, 2026-12-09): packages with printed inner labels
// transfer as-is — labels are per-order, the replacement order prints its
// own; the operator handles the stale physical labels.
// ---------------------------------------------------------------------------

/** picking_orders statuses a transfer may land on (owner decision: open
 *  orders only — never picking_finished/shipped/cancelled/skip/issue). */
const TARGET_OPEN_STATUSES = ["pending", "allocated", "picking"];

export interface TransferableLine {
  pickingItemId: string;
  orderId: string;
  orderNo: string;
  partNo: string;
  wclItemNo: string | null;
  brand: string | null;
  itemQty: number;
  pendingPackages: number;
  pendingQty: number;
  putBackPackages: number;
  putBackQty: number;
  transferredPackages: number;
  transferredQty: number;
  /** How this line transfers: 'packages' = picked stock moves (pending
   *  put-back rows > 0); 'allocate' = the demand was released to the pool
   *  (no packages) — the target line gets an on-the-spot scoped allocation
   *  run instead. */
  path: "packages" | "allocate";
  /** Set only when a targetOrderNo was supplied: the matching open item on
   *  the target order (NULL = the target has no line for this part — the
   *  transfer is refused, owner decision 3). */
  targetItemId: string | null;
  targetItemQty: number | null;
  targetItemPickedQty: number | null;
}

export interface TransferableLinesResult {
  record: {
    id: string;
    source: string;
    invoiceNum: string | null;
    tnLineId: number | null;
    orderNo: string | null;
    pickingOrderId: string | null;
    replacementOrderNo: string | null;
  };
  targetOrder: { id: string; orderNo: string; status: string; open: boolean } | null;
  /** Why the supplied targetOrderNo cannot take a transfer (null = usable). */
  targetError: "target_order_not_found" | "target_order_ambiguous" | "target_order_not_open" | null;
  lines: TransferableLine[];
}

interface RecordRow {
  id: string;
  source: string;
  sourceId: string;
  invoiceNum: string | null;
  tnLineId: number | null;
  pickingOrderId: string | null;
  orderNo: string | null;
  replacementOrderNo: string | null;
}

async function loadRecord(db: DbOrTx, recordId: string): Promise<RecordRow> {
  const rec = await queryGet<RecordRow>(
    db,
    sql`SELECT r.id, r.source, r.source_id AS "sourceId",
               COALESCE(r.pi_invoice_num, r.tn_number) AS "invoiceNum",
               r.tn_line_id::int AS "tnLineId",
               r.picking_order_id AS "pickingOrderId", po.order_no AS "orderNo",
               r.replacement_order_no AS "replacementOrderNo"
        FROM cancel_records r
        LEFT JOIN picking_orders po ON po.id = r.picking_order_id
        WHERE r.id = ${recordId}`
  );
  if (!rec) throw new HTTPException(404, { message: "cancel_record_not_found" });
  return rec;
}

interface TaskItemRow {
  pbiId: string;
  status: string;
  qty: number;
  partNo: string;
  wclItemNo: string | null;
  /** The cancelled line the package was picked for (survives re-pointing). */
  lineItemId: string | null;
  orderId: string;
  orderNo: string;
}

/** Every put-back row of one cancel record, across its tasks/orders. Shipped
 *  boxes are excluded (that stock is gone — same rule as the ingest), and
 *  only CANCELLED lines count — a diverted-transfer task's downstream line
 *  (item still open) is not transferable material. */
async function loadTaskItemRows(db: DbOrTx, rec: RecordRow): Promise<TaskItemRow[]> {
  return queryAll<TaskItemRow>(
    db,
    sql`SELECT pbi.id AS "pbiId", pbi.status, pbi.qty,
               pbi.part_no AS "partNo", pbi.wcl_item_no AS "wclItemNo",
               COALESCE(pbi.picking_item_id, pp.picking_item_id) AS "lineItemId",
               t.picking_order_id AS "orderId", po.order_no AS "orderNo"
        FROM put_back_task_items pbi
        JOIN put_back_tasks t ON t.id = pbi.put_back_task_id
        JOIN picking_packages pp ON pp.id = pbi.picking_package_id
        JOIN picking_orders po ON po.id = t.picking_order_id
        JOIN picking_items pi ON pi.id = COALESCE(pbi.picking_item_id, pp.picking_item_id) AND pi.status = 'cancelled'
        LEFT JOIN shipping_boxes sb ON sb.id = pp.shipping_box_id
        WHERE t.cancel_source = ${rec.source} AND t.cancel_source_id = ${rec.sourceId}
          AND (pp.shipping_box_id IS NULL OR sb.shipped_at IS NULL)
        ORDER BY pbi.created_date, pbi.id`
  );
}

interface TargetResolution {
  order: { id: string; orderNo: string; status: string; open: boolean } | null;
  error: TransferableLinesResult["targetError"];
}

/** Resolve the replacement order by order_no (not unique upstream — exactly
 *  one OPEN match is required; several open matches are ambiguous). */
async function resolveTargetOrder(db: DbOrTx, targetOrderNo: string): Promise<TargetResolution> {
  const orders = await queryAll<{ id: string; orderNo: string; status: string }>(
    db,
    sql`SELECT id, order_no AS "orderNo", status FROM picking_orders WHERE order_no = ${targetOrderNo} ORDER BY id`
  );
  if (orders.length === 0) return { order: null, error: "target_order_not_found" };
  const open = orders.filter((o) => TARGET_OPEN_STATUSES.includes(o.status));
  if (open.length === 0) return { order: { ...orders[0], open: false }, error: "target_order_not_open" };
  if (open.length > 1) return { order: null, error: "target_order_ambiguous" };
  return { order: { ...open[0], open: true }, error: null };
}

/** Part keys a line answers to (scan mirror: normalizePartNo on both sides;
 *  the pbi wcl_item_no covers the wcl-vs-MPN part_no dual convention). */
function linePartKeys(partNo: string, wclItemNo: string | null): Set<string> {
  const keys = new Set<string>([normalizePartNo(partNo)]);
  if (wclItemNo?.trim()) keys.add(normalizePartNo(wclItemNo));
  return keys;
}

/** Admin dialog data: the record's cancelled lines with their put-back
 *  package counts by disposition, plus (when targetOrderNo is given) the
 *  target order resolution and per-line target item match — the frontend
 *  pre-blocks a target that has no line for the part. */
export async function listCancelTransferableLines(
  db: AppDb,
  recordId: string,
  targetOrderNo?: string
): Promise<TransferableLinesResult> {
  const rec = await loadRecord(db, recordId);
  const rows = await loadTaskItemRows(db, rec);

  const byLine = new Map<string, TransferableLine>();
  // A transfer only makes sense for a cancelled line — a diverted-transfer
  // task's downstream line (item NOT cancelled) is out of scope here.
  const cancelledItems = await queryAll<{ id: string; orderId: string; orderNo: string; partNo: string; qty: number; brand: string | null }>(
    db,
    sql`SELECT pi.id, pi.picking_order_id AS "orderId", po.order_no AS "orderNo",
               pi.part_no AS "partNo", pi.qty, pb.brand
        FROM picking_items pi
        JOIN picking_orders po ON po.id = pi.picking_order_id
        LEFT JOIN (SELECT wcl_item_no, MIN(brand) AS brand FROM parts GROUP BY wcl_item_no) pb
          ON pb.wcl_item_no = pi.part_no
        WHERE pi.status = 'cancelled'
          AND (po.order_no = ${rec.invoiceNum}
               OR EXISTS (SELECT 1 FROM put_back_tasks t
                          WHERE t.cancel_source = ${rec.source} AND t.cancel_source_id = ${rec.sourceId}
                            AND t.picking_order_id = po.id))`
  );
  for (const it of cancelledItems) {
    byLine.set(it.id, {
      pickingItemId: it.id,
      orderId: it.orderId,
      orderNo: it.orderNo,
      partNo: it.partNo,
      wclItemNo: null,
      brand: it.brand,
      itemQty: it.qty,
      pendingPackages: 0,
      pendingQty: 0,
      putBackPackages: 0,
      putBackQty: 0,
      transferredPackages: 0,
      transferredQty: 0,
      path: "allocate",
      targetItemId: null,
      targetItemQty: null,
      targetItemPickedQty: null,
    });
  }
  for (const row of rows) {
    if (!row.lineItemId) continue;
    let line = byLine.get(row.lineItemId);
    if (!line) {
      // pbi rows only — a line the cancel-item enumeration above missed
      // (item already transferred/cancelled away or the order not matched
      // by the key) still shows its dispositions.
      line = {
        pickingItemId: row.lineItemId,
        orderId: row.orderId,
        orderNo: row.orderNo,
        partNo: row.partNo,
        wclItemNo: row.wclItemNo,
        brand: null,
        itemQty: 0,
        pendingPackages: 0,
        pendingQty: 0,
        putBackPackages: 0,
        putBackQty: 0,
        transferredPackages: 0,
        transferredQty: 0,
        path: "packages",
        targetItemId: null,
        targetItemQty: null,
        targetItemPickedQty: null,
      };
      byLine.set(row.lineItemId, line);
    }
    if (row.status === "pending") {
      line.pendingPackages += 1;
      line.pendingQty += row.qty;
    } else if (row.status === "put_back") {
      line.putBackPackages += 1;
      line.putBackQty += row.qty;
    } else if (row.status === "transferred") {
      line.transferredPackages += 1;
      line.transferredQty += row.qty;
    }
  }

  // Lines whose pbi rows exist but whose enumeration row was missing above
  // (path not yet decided): a line with pending packages transfers as
  // packages; one with only put_back/transferred rows keeps 'allocate' —
  // its un-picked demand can still transfer even after the stock returned
  // to the shelves.
  for (const line of byLine.values()) {
    if (line.pendingPackages > 0) line.path = "packages";
  }

  let targetOrder: TransferableLinesResult["targetOrder"] = null;
  let targetError: TransferableLinesResult["targetError"] = null;
  const wanted = targetOrderNo?.trim();
  if (wanted) {
    const res = await resolveTargetOrder(db, wanted);
    targetOrder = res.order;
    targetError = res.error;
    if (res.order?.open) {
      const targetItems = await queryAll<{ id: string; partNo: string; qty: number; pickedQty: number }>(
        db,
        sql`SELECT id, part_no AS "partNo", qty, picked_qty AS "pickedQty"
            FROM picking_items WHERE picking_order_id = ${res.order.id} AND status <> 'cancelled'`
      );
      for (const line of byLine.values()) {
        const keys = linePartKeys(line.partNo, line.wclItemNo);
        const match = targetItems.find((it) => keys.has(normalizePartNo(it.partNo)));
        if (match) {
          line.targetItemId = match.id;
          line.targetItemQty = match.qty;
          line.targetItemPickedQty = match.pickedQty;
        }
      }
    }
  }

  return {
    record: {
      id: rec.id,
      source: rec.source,
      invoiceNum: rec.invoiceNum,
      tnLineId: rec.tnLineId,
      orderNo: rec.orderNo,
      pickingOrderId: rec.pickingOrderId,
      replacementOrderNo: rec.replacementOrderNo,
    },
    targetOrder,
    targetError,
    lines: [...byLine.values()],
  };
}

export interface TransferCancelLineResult {
  recordId: string;
  pickingItemId: string;
  targetOrderId: string;
  targetOrderNo: string;
  targetItemId: string;
  /** Which path ran. */
  path: "packages" | "allocate";
  /** Packages path: Σ package qty; allocate path: what the scoped run
   *  allocated (0 when the pool stock was taken by other orders first). */
  packages: number;
  qty: number;
  /** Put-back tasks closed as 'transferred' (every item moved). */
  tasksTransferred: number;
}

/** Move one cancelled line onto the replacement order's matching line.
 *  Whole-line granularity (owner decision 2). Two paths:
 *  - packages (picked stock): every pending put-back package re-points to
 *    the target, one tx;
 *  - allocate (un-picked demand): the tx records the transfer, then a
 *    part-scoped allocateForPickingOrder run lands the released stock on the
 *    target line post-commit (the run opens its own tx). */
export async function transferCancelLine(
  db: AppDb,
  input: { recordId: string; pickingItemId: string; targetOrderNo: string; actorId: string }
): Promise<TransferCancelLineResult> {
  const txResult = await db.transaction(async (tx) => {
    const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${input.actorId}`);
    if (!actor) throw new HTTPException(400, { message: "actor_not_found" });
    const rec = await loadRecord(tx, input.recordId);

    const item = await queryGet<{ id: string; partNo: string; status: string; pickingOrderId: string; orderNo: string }>(
      tx,
      sql`SELECT pi.id, pi.part_no AS "partNo", pi.status, pi.picking_order_id AS "pickingOrderId",
                 po.order_no AS "orderNo"
          FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
          WHERE pi.id = ${input.pickingItemId}`
    );
    if (!item) throw new HTTPException(404, { message: "picking_item_not_found" });
    if (item.status !== "cancelled") throw new HTTPException(409, { message: "picking_item_not_cancelled" });

    // The line's transferable stock: pending put-back rows of THIS cancel
    // record anchored to THIS cancelled line.
    const rows = await queryAll<{ pbiId: string; packageId: string; qty: number; wclItemNo: string | null; taskId: string }>(
      tx,
      sql`SELECT pbi.id AS "pbiId", pbi.picking_package_id AS "packageId", pbi.qty,
                 pbi.wcl_item_no AS "wclItemNo", t.id AS "taskId"
          FROM put_back_task_items pbi
          JOIN put_back_tasks t ON t.id = pbi.put_back_task_id
          JOIN picking_packages pp ON pp.id = pbi.picking_package_id
          LEFT JOIN shipping_boxes sb ON sb.id = pp.shipping_box_id
          WHERE t.cancel_source = ${rec.source} AND t.cancel_source_id = ${rec.sourceId}
            AND COALESCE(pbi.picking_item_id, pp.picking_item_id) = ${item.id}
            AND pbi.status = 'pending'
            AND (pp.shipping_box_id IS NULL OR sb.shipped_at IS NULL)
          ORDER BY pbi.created_date, pbi.id`
    );

    const wanted = input.targetOrderNo?.trim();
    if (!wanted) throw new HTTPException(400, { message: "target_order_required" });
    const target = await resolveTargetOrder(tx, wanted);
    if (target.error === "target_order_not_found") throw new HTTPException(404, { message: "target_order_not_found" });
    if (target.error === "target_order_ambiguous") throw new HTTPException(409, { message: "target_order_ambiguous" });
    if (target.error === "target_order_not_open" || !target.order) {
      throw new HTTPException(409, { message: "target_order_not_open" });
    }
    if (target.order.id === item.pickingOrderId) throw new HTTPException(409, { message: "target_is_cancelled_order" });

    const targetItems = await queryAll<{ id: string; partNo: string; qty: number }>(
      tx,
      sql`SELECT id, part_no AS "partNo", qty FROM picking_items
          WHERE picking_order_id = ${target.order.id} AND status <> 'cancelled'`
    );
    // Match keys: the line's part + the wcl item nos registered for it in
    // parts (covers the wcl-vs-MPN part_no dual convention on BOTH sides —
    // the allocate path has no pbi row to read wcl_item_no from).
    const keys = linePartKeys(item.partNo, rows[0]?.wclItemNo ?? null);
    for (const w of await queryAll<{ wcl: string | null }>(
      tx,
      sql`SELECT DISTINCT wcl_item_no AS wcl FROM parts WHERE part_no = ${item.partNo}`
    )) {
      if (w.wcl?.trim()) keys.add(normalizePartNo(w.wcl));
    }
    const targetItem = targetItems.find((it) => keys.has(normalizePartNo(it.partNo)));
    if (!targetItem) throw new HTTPException(409, { message: "target_order_missing_part" });

    const at = now();
    const totalQty = rows.reduce((s, r) => s + r.qty, 0);

    // Un-picked path: nothing physical to move — refuse a target line that
    // is already fully picked (open demand 0). Reason: the transfer only
    // pre-books released stock against demand that still exists; on a full
    // line the scoped allocate run would allocate nothing and the recorded
    // transfer would be a no-op lie. (Decision 2026-12-09 enhancement.)
    if (rows.length === 0) {
      const picked = await queryGet<{ s: number }>(
        tx,
        sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM picking_packages WHERE picking_item_id = ${targetItem.id}`
      );
      if ((picked?.s ?? 0) >= targetItem.qty) {
        throw new HTTPException(409, { message: "target_item_fulfilled" });
      }
      const transferId = newId();
      await queryRun(
        tx,
        sql`INSERT INTO cancel_line_transfers (id, cancel_record_id, source_picking_item_id, target_order_id, target_item_id,
                qty, packages_count, actor_id, created_date)
            VALUES (${transferId}, ${rec.id}, ${item.id}, ${target.order.id}, ${targetItem.id}, 0, 0, ${input.actorId}, ${at})`
      );
      await logTransition(tx, {
        entityType: "picking_item",
        entityId: item.id,
        fromState: "cancelled",
        toState: "transferred_unpicked",
        actorId: input.actorId,
        metadata: {
          fromOrderNo: item.orderNo,
          toOrderId: target.order.id,
          toOrderNo: target.order.orderNo,
          toItemId: targetItem.id,
          cancelRecordId: rec.id,
          transferId,
        },
      });
      await emitEvent(tx, {
        type: "cancel_record.processed",
        topics: ["/cancel-records"],
        data: { source: rec.source, sourceId: rec.sourceId, outcome: "line_transferred", pickingItemId: item.id, targetOrderNo: target.order.orderNo, path: "allocate" },
      });
      await emitEvent(tx, {
        type: "picking_order.updated",
        topics: ["/picking-orders"],
        data: { id: target.order.id, orderNo: target.order.orderNo, transferred: true },
      });
      return {
        recordId: rec.id,
        pickingItemId: item.id,
        targetOrderId: target.order.id,
        targetOrderNo: target.order.orderNo,
        targetItemId: targetItem.id,
        path: "allocate" as const,
        packages: 0,
        qty: 0,
        tasksTransferred: 0,
        partNo: targetItem.partNo,
        transferId,
      };
    }

    // Re-point the packages and mark the put-back rows transferred. Reel
    // identity / label barcode / scanned batch fields stay untouched — the
    // target order's duplicate-reel guard now covers these physical reels.
    for (const row of rows) {
      await queryRun(
        tx,
        sql`UPDATE picking_packages SET picking_item_id = ${targetItem.id}, picking_order_id = ${target.order.id},
                  last_update_date = ${at}
            WHERE id = ${row.packageId}`
      );
      await queryRun(
        tx,
        sql`UPDATE put_back_task_items SET status = 'transferred', last_update_date = ${at} WHERE id = ${row.pbiId}`
      );
      await logTransition(tx, {
        entityType: "picking_package",
        entityId: row.packageId,
        fromState: "put_back_pending",
        toState: "transferred",
        actorId: input.actorId,
        metadata: {
          fromOrderId: item.pickingOrderId,
          fromOrderNo: item.orderNo,
          fromItemId: item.id,
          toOrderId: target.order.id,
          toOrderNo: target.order.orderNo,
          toItemId: targetItem.id,
          qty: row.qty,
          cancelRecordId: rec.id,
        },
      });
    }

    // Consume the target line's allocations FIFO — the plan shrinks exactly
    // as if these reels had been scanned (physical stock left its source at
    // the original pick; lots are NOT deducted again). Transfer-promise rows
    // are skipped like the scan does. Qty beyond the allocations stays as
    // picked-without-allocation until the next manual Re-allocate.
    let left = totalQty;
    if (left > 0) {
      const allocs = await queryAll<{ id: string; qty: number }>(
        tx,
        sql`SELECT id, qty FROM allocations
            WHERE picking_item_id = ${targetItem.id} AND qty > 0 AND internal_transfer_item_id IS NULL
            ORDER BY created_date, id`
      );
      for (const alloc of allocs) {
        if (left <= 0) break;
        const take = Math.min(alloc.qty, left);
        await reduceAllocation(tx, alloc.id, take);
        left -= take;
      }
    }

    // Bookkeeping: the cancelled line keeps its cancelled status with the
    // packages gone; the target line's picked_qty/status follow the packages.
    await recomputePickingItem(tx, item.id);
    await recomputePickingItem(tx, targetItem.id);

    // First "activity" on a fresh target order flips it to picking (scan
    // mirror) — but a full line is never auto-finished.
    if (target.order.status === "pending" || target.order.status === "allocated") {
      await queryRun(tx, sql`UPDATE picking_orders SET status = 'picking', last_update_date = ${at} WHERE id = ${target.order.id}`);
      await logTransition(tx, {
        entityType: "picking_order",
        entityId: target.order.id,
        fromState: target.order.status,
        toState: "picking",
        actorId: input.actorId,
        metadata: { via: "cancel_line_transfer", cancelRecordId: rec.id },
      });
    }

    // The audit row both detail views read (已轉去 / 接收自 links).
    await queryRun(
      tx,
      sql`INSERT INTO cancel_line_transfers (id, cancel_record_id, source_picking_item_id, target_order_id, target_item_id,
              qty, packages_count, actor_id, created_date)
          VALUES (${newId()}, ${rec.id}, ${item.id}, ${target.order.id}, ${targetItem.id}, ${totalQty}, ${rows.length}, ${input.actorId}, ${at})`
    );

    // Close put-back tasks whose items all moved (never worked by an
    // operator). The status guard keeps a concurrently-completed task
    // 'completed'.
    const taskIds = [...new Set(rows.map((r) => r.taskId))];
    let tasksTransferred = 0;
    for (const taskId of taskIds) {
      const remaining = await queryGet<{ c: number }>(
        tx,
        sql`SELECT COUNT(*)::int AS c FROM put_back_task_items WHERE put_back_task_id = ${taskId} AND status = 'pending'`
      );
      if (remaining && remaining.c > 0) continue;
      const prior = await queryGet<{ status: string }>(tx, sql`SELECT status FROM put_back_tasks WHERE id = ${taskId}`);
      const closed = await queryGet<{ id: string }>(
        tx,
        sql`UPDATE put_back_tasks SET status = 'transferred', last_update_date = ${at}
            WHERE id = ${taskId} AND status IN ('awaiting', 'pending') RETURNING id`
      );
      if (closed) {
        tasksTransferred += 1;
        await logTransition(tx, {
          entityType: "put_back_task",
          entityId: taskId,
          fromState: prior?.status ?? "pending",
          toState: "transferred",
          actorId: input.actorId,
          metadata: { via: "cancel_line_transfer", cancelRecordId: rec.id, targetOrderNo: target.order.orderNo },
        });
      }
    }

    await emitEvent(tx, {
      type: "cancel_record.processed",
      topics: ["/cancel-records"],
      data: { source: rec.source, sourceId: rec.sourceId, outcome: "line_transferred", pickingItemId: item.id, targetOrderNo: target.order.orderNo, path: "packages" },
    });
    await emitEvent(tx, {
      type: "picking_order.updated",
      topics: ["/picking-orders"],
      data: { id: target.order.id, orderNo: target.order.orderNo, transferred: true },
    });
    await emitEvent(tx, {
      type: "put_back_task.updated",
      topics: ["/put-back-tasks"],
      data: { taskIds, transferred: true },
    });

    return {
      recordId: rec.id,
      pickingItemId: item.id,
      targetOrderId: target.order.id,
      targetOrderNo: target.order.orderNo,
      targetItemId: targetItem.id,
      path: "packages" as const,
      packages: rows.length,
      qty: totalQty,
      tasksTransferred,
    };
  });

  // Allocate path only: land the released stock on the target line (the run
  // opens its own tx; the transfer is already recorded). A failure — work
  // lock held, pool stock taken by other orders in the meantime — leaves the
  // demand for the admin's manual Re-allocate; the recorded transfer stays
  // truthful (qty stays 0).
  if (txResult.path === "allocate") {
    try {
      await allocateForPickingOrder(db, txResult.targetOrderId, [txResult.partNo]);
    } catch (err) {
      console.warn(
        `cancel transfer: allocate-on-target failed for picking order ${txResult.targetOrderId} (part ${txResult.partNo}):`,
        err
      );
    }
    const allocated = await queryGet<{ s: number }>(
      db,
      sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM allocations WHERE picking_item_id = ${txResult.targetItemId} AND qty > 0`
    );
    const qty = allocated?.s ?? 0;
    await queryRun(db, sql`UPDATE cancel_line_transfers SET qty = ${qty} WHERE id = ${txResult.transferId}`);
    return { ...txResult, qty, partNo: undefined, transferId: undefined } as TransferCancelLineResult;
  }
  return txResult as TransferCancelLineResult;
}
