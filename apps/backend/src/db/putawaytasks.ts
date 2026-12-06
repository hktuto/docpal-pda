import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppDb } from "../db.js";
import { newId } from "./id.js";
import { queryAll, queryGet, type DbOrTx } from "./query.js";
import { transactionLogs } from "./schema/index.js";
import { emitEvent } from "./events.js";
import { now } from "./now.js";
import { getPutAwayAggregate, orderPair, type PutAwayAggregate } from "./putaway.js";
import { isStepEnabled, putAwayConfig } from "../config.js";
import { receivingOrderNameTemplate } from "../config.js";
import { formatReceivingOrderName } from "../receivingOrderName.js";
import { assigneeFilter } from "./user-scope.js";
import { businessDateText } from "./dates.js";

// ---------------------------------------------------------------------------
// Put-away tasks (spec 2026-08-10-put-away-tasks-design.md). One task per
// receiving order; auto-created in confirmReceivingArrival's tx when
// FLOW_CONFIG steps.put-away.autoCreateTasks is on, completed by the
// auto-clear in putaway.ts. The derived /put-away/candidates list stays the
// source for manual mode — tasks are an overlay, not a replacement.
// ---------------------------------------------------------------------------

/**
 * Backfill for upstream-synced arrivals (spec gap found 2026-11-28): the
 * external sync writes receiving orders straight to `in_hand`, bypassing
 * confirmReceivingArrival — and with it the task auto-create. Runs on every
 * task-list read (idempotent via the receiving_order_id unique index) so the
 * queue self-heals for orders the sync brought in.
 */
export async function reconcilePutAwayTasks(db: AppDb): Promise<void> {
  if (!isStepEnabled("put-away") || !putAwayConfig().autoCreateTasks) return;
  const missing = await queryAll<{ id: string }>(
    db,
    sql`SELECT ro.id
        FROM receiving_orders ro
        WHERE ro.status = 'in_hand'
          AND NOT EXISTS (SELECT 1 FROM put_away_tasks t WHERE t.receiving_order_id = ro.id)`
  );
  for (const o of missing) {
    await createPutAwayTaskTx(db, { receivingOrderId: o.id, actorId: null });
  }
}

/**
 * Create the pending task for an order that just went in_hand (same tx as the
 * arrival confirm so it can't be lost). Idempotent via the
 * receiving_order_id unique index — a re-confirm after provisional receipt is
 * a no-op.
 */
export async function createPutAwayTaskTx(
  tx: DbOrTx,
  input: { receivingOrderId: string; actorId: string | null }
): Promise<void> {
  const order = await queryGet<{ id: string }>(
    tx,
    sql`SELECT id FROM receiving_orders WHERE id = ${input.receivingOrderId}`
  );
  if (!order) return;
  // The task's denormalized pair is the order's item-derived uniform pair
  // (NULL when the items are mixed — see orderPair in putaway.ts).
  const pair = await orderPair(tx, input.receivingOrderId);
  const id = newId();
  const inserted = await queryAll<{ id: string }>(
    tx,
    sql`INSERT INTO put_away_tasks (id, receiving_order_id, org_id, sub_inventory_code, status)
        VALUES (${id}, ${order.id}, ${pair.orgId}, ${pair.subInventoryCode}, 'pending')
        ON CONFLICT (receiving_order_id) DO NOTHING
        RETURNING id`
  );
  if (inserted.length === 0) return;
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "put_away_task",
    entityId: id,
    fromState: null,
    toState: "pending",
    actorId: input.actorId,
    createdDate: now(),
  });
  await emitEvent(tx, {
    type: "put_away_task.created",
    topics: ["/put-away-tasks"],
    data: { taskId: id, receivingOrderId: order.id },
  });
}

export interface PutAwayTaskListRow {
  id: string;
  status: string;
  receivingOrderId: string;
  batchNo: string;
  /** Order name per the receivingOrderNameTemplate flow config ([name] on the
   *  put-away PDA list). */
  displayName: string;
  supplierCode: string | null;
  supplierName: string | null;
  invoiceNos: string | null;
  /** Date-only YYYY-MM-DD (delivery_date holds a UTC wall-clock timestamp;
   *  selects render ::date::text so clients never shift days). */
  deliveryDate: string | null;
  dateCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  receivedItems: number;
  unboxedItems: number;
  /** Optional assignee username (spec 2026-11-01-task-assignee-design.md). */
  assignee: string | null;
  createdDate: Date;
}

/** Task queue, oldest truck first. Item counts use the candidates formula.
 *  No allowedOrgIds filter: a task row only exists after its order arrived in
 *  this warehouse — it's actionable work here regardless of org scope (same
 *  rule as the CN list below). `username` applies the assignee filter. */
export async function listPutAwayTasks(db: AppDb, status?: string, username?: string): Promise<PutAwayTaskListRow[]> {
  // Self-heal the queue before reading: arrivals written by the upstream sync
  // never pass confirmReceivingArrival, so their task rows are missing.
  await reconcilePutAwayTasks(db);
  const rows = await queryAll<Omit<PutAwayTaskListRow, "displayName">>(
    db,
    sql`
      SELECT
        t.id, t.status,
        ro.id AS "receivingOrderId",
        ro.batch_no AS "batchNo",
        s.code AS "supplierCode",
        s.name AS "supplierName",
        string_agg(DISTINCT ri.invoice_no, ', ') AS "invoiceNos",
        ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate",
        ro.date_code AS "dateCode",
        t.org_id AS "orgId",
        t.sub_inventory_code AS "subInventoryCode",
        COUNT(rii.id) FILTER (WHERE rii.received_qty > 0)::int AS "receivedItems",
        COUNT(rii.id) FILTER (WHERE
          rii.received_qty - rii.picked_qty - rii.put_away_qty
            - COALESCE(alloc.qty, 0) - COALESCE(staged.qty, 0) > 0)::int AS "unboxedItems",
        t.assignee,
        t.created_date AS "createdDate"
      FROM put_away_tasks t
      JOIN receiving_orders ro ON ro.id = t.receiving_order_id
      LEFT JOIN suppliers s ON s.code = ro.supplier_code
      JOIN receiving_invoices ri ON ri.receiving_order_id = ro.id
      JOIN receiving_invoice_items rii ON rii.receiving_invoice_id = ri.id
      LEFT JOIN (
        SELECT receiving_invoice_item_id, SUM(qty)::int AS qty
        FROM allocations
        WHERE receiving_invoice_item_id IS NOT NULL
        GROUP BY receiving_invoice_item_id
      ) alloc ON alloc.receiving_invoice_item_id = rii.id
      LEFT JOIN (
        SELECT sbi.receiving_invoice_item_id, SUM(sbi.qty)::int AS qty
        FROM shelf_box_items sbi
        JOIN shelf_boxes sb ON sb.id = sbi.shelf_box_id
        WHERE sb.shelf_code IS NULL
        GROUP BY sbi.receiving_invoice_item_id
      ) staged ON staged.receiving_invoice_item_id = rii.id
      WHERE TRUE
      ${status ? sql`AND t.status = ${status}` : sql``}
      ${assigneeFilter(sql`t.assignee`, username)}
      GROUP BY t.id, ro.id, s.id
      ORDER BY t.created_date ASC, t.id
    `
  );
  const nameTemplate = receivingOrderNameTemplate();
  return rows.map((row) => ({
    ...row,
    displayName: formatReceivingOrderName(
      {
        batchNo: row.batchNo,
        invoiceNo: row.invoiceNos,
        supplierCode: row.supplierCode,
        supplierName: row.supplierName,
        deliveryDate: row.deliveryDate,
        dateCode: row.dateCode,
      },
      nameTemplate
    ),
  }));
}

export interface PutAwayTaskDetail extends PutAwayAggregate {
  task: { id: string; status: string; receivingOrderId: string; assignee: string | null; createdDate: Date };
}

/**
 * Task detail = the per-order put-away aggregate (which already includes the
 * per-item shelf/box suggestions, ranked within each item's org +
 * sub-inventory) plus the task row. 404 put_away_task_not_found when the task
 * is assigned to a different username (no existence leak).
 */
export async function getPutAwayTaskDetail(db: AppDb, taskId: string, username?: string): Promise<PutAwayTaskDetail> {
  const task = await queryGet<PutAwayTaskDetail["task"]>(
    db,
    sql`SELECT id, status, receiving_order_id AS "receivingOrderId", assignee,
               created_date AS "createdDate"
        FROM put_away_tasks WHERE id = ${taskId}
        ${assigneeFilter(sql`assignee`, username)}`
  );
  if (!task) throw new HTTPException(404, { message: "put_away_task_not_found" });

  const aggregate = await getPutAwayAggregate(db, task.receivingOrderId);
  return { ...aggregate, task };
}

/**
 * Complete the order's task when the order auto-clears (nothing left to put
 * away or pick). Called from tryMarkReceivingOrderClear in the same tx.
 */
export async function completePutAwayTaskTx(
  tx: DbOrTx,
  input: { receivingOrderId: string; actorId: string | null }
): Promise<void> {
  const rows = await queryAll<{ id: string }>(
    tx,
    sql`UPDATE put_away_tasks SET status = 'completed', last_update_date = ${now()}
        WHERE receiving_order_id = ${input.receivingOrderId} AND status = 'pending'
        RETURNING id`
  );
  if (rows.length === 0) return;
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "put_away_task",
    entityId: rows[0].id,
    fromState: "pending",
    toState: "completed",
    actorId: input.actorId,
    createdDate: now(),
  });
  await emitEvent(tx, {
    type: "put_away_task.completed",
    topics: ["/put-away-tasks"],
    data: { taskId: rows[0].id, receivingOrderId: input.receivingOrderId },
  });
}

/**
 * Complete the order's pending put-away task only when the receiving order is
 * already 'clear' AND nothing is left in a staging box. Since 2026-12 the
 * auto-clear no longer completes the task unconditionally (product decision:
 * picking-driven clear must not strand stock that is staged but not yet on a
 * shelf) — staged-but-unassigned scans keep the task open until the operator
 * commits them onto shelves (or deletes them).
 */
export async function completePutAwayTaskIfClearTx(
  tx: DbOrTx,
  input: { receivingOrderId: string; actorId: string | null }
): Promise<void> {
  const order = await queryGet<{ status: string }>(
    tx,
    sql`SELECT status FROM receiving_orders WHERE id = ${input.receivingOrderId}`
  );
  if (!order || order.status !== "clear") return;
  const staged = await queryGet<{ e: boolean }>(
    tx,
    sql`SELECT EXISTS (
          SELECT 1 FROM shelf_box_items sbi
          JOIN shelf_boxes sb ON sb.id = sbi.shelf_box_id
          JOIN receiving_invoice_items rii ON rii.id = sbi.receiving_invoice_item_id
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE sb.shelf_code IS NULL AND ri.receiving_order_id = ${input.receivingOrderId}
        ) AS e`
  );
  if (staged?.e) return;
  await completePutAwayTaskTx(tx, input);
}
