import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, type DbOrTx } from "./query.js";
import { logTransition, logsQueryParts, type OrderLogsParams, type TransactionLogRow, type OrderLogsPage } from "./picking.js";
import { emitEvent } from "./events.js";
import { now } from "./now.js";
import { dateCodeFormat, outdatedStockYears } from "../config.js";
import { dateCodeRank, isOutdatedRank, outdatedThresholdRank, toCanonicalDateCode } from "./dateCode.js";

// ---------------------------------------------------------------------------
// Internal transfer orders — admin console view. The allocation engine
// lives in internalTransferAllocate.ts; picking promises live in
// allocations.internal_transfer_item_id (spec
// 2026-11-17-internal-transfer-allocation-supply-design.md). Upstream sync
// (external service, like the cancel_invoice tables) writes
// internal_transfer_orders / _items; our writes into those rows
// (allocation_status, allocated_qty) must be insert-only from the sync
// side, never clobbered. The old order-level picking_order_id link is
// deprecated — the migration NULLs it and app code never writes it.
// ---------------------------------------------------------------------------

/**
 * Order page (newest first) with per-order item aggregates.
 * Server-paged like GET /admin/picking-orders: `page` is 1-based,
 * `pageSize` capped at 200 (same convention as the crud endpoints);
 * `total` counts the whole filtered set.
 */
export async function listInternalTransferOrders(
  db: DbOrTx,
  filter?: { status?: string; search?: string; page?: number; pageSize?: number }
): Promise<{ rows: unknown[]; total: number }> {
  const pageSize = Math.min(Math.max(Math.floor(filter?.pageSize ?? 50), 1), 200);
  const page = Math.max(Math.floor(filter?.page ?? 1), 1);
  const rows = await queryAll<Record<string, unknown>>(
    db,
    sql`SELECT COUNT(*) OVER ()::int AS total, o.id, o.order_no AS "orderNo",
               o.from_org_id AS "fromOrgId", o.from_sub_inventory_code AS "fromSubInventoryCode",
               o.to_org_id AS "toOrgId", o.to_sub_inventory_code AS "toSubInventoryCode",
               o.status, o.allocation_status AS "allocationStatus",
               (SELECT COUNT(*)::int FROM internal_transfer_items i
                WHERE i.transfer_order_id = o.id
                  AND EXISTS (SELECT 1 FROM allocations a WHERE a.internal_transfer_item_id = i.id)) AS "promisedItems",
               o.customer_name AS "customerName", o.remark,
               o.created_date AS "createdDate", o.last_update_date AS "lastUpdateDate",
               (SELECT COUNT(*)::int FROM internal_transfer_items i WHERE i.transfer_order_id = o.id) AS "itemCount",
               (SELECT COALESCE(SUM(i.qty), 0)::int FROM internal_transfer_items i WHERE i.transfer_order_id = o.id) AS "totalQty",
               (SELECT COALESCE(SUM(i.picked_qty), 0)::int FROM internal_transfer_items i WHERE i.transfer_order_id = o.id) AS "pickedQty",
               (SELECT COALESCE(SUM(i.allocated_qty), 0)::int FROM internal_transfer_items i WHERE i.transfer_order_id = o.id) AS "allocatedQty"
        FROM internal_transfer_orders o
        WHERE (${filter?.status ?? null}::text IS NULL OR o.status = ${filter?.status ?? null})
          AND (${filter?.search ?? null}::text IS NULL
               OR o.order_no ILIKE '%' || ${filter?.search ?? null} || '%'
               OR o.customer_name ILIKE '%' || ${filter?.search ?? null} || '%')
        ORDER BY o.created_date DESC, o.order_no
        LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`
  );
  const total = rows.length > 0 ? (rows[0].total as number) : 0;
  for (const row of rows) delete row.total;
  return { rows, total };
}

/** One order + its item lines (each embedding its allocation rows) + the
 *  assigned delegated picking order summary. Returns null when the id is
 *  unknown.
 *
 *  `sort` — admin detail items-table ?sort=&dir= (owner 2026-12-23): the
 *  client-side JS sort disagreed with the DB collation, so the column sort
 *  moved server-side (same pattern as the picking-list ?sort= override).
 *  Keys are whitelisted (routes/admin sort param helper 400s the rest);
 *  text columns sort on the DB collation, numbers on the numeric value;
 *  NULLS LAST in both directions, matching the default order. Absent →
 *  the payload default `line_number NULLS LAST, part_no`. */
export const TRANSFER_ITEM_SORT_KEYS = [
  "lineNumber",
  "partNo",
  "wclItemNo",
  "qty",
  "pickedQty",
  "allocatedQty",
  "status",
  "poNo",
] as const;
export type TransferItemSortKey = (typeof TRANSFER_ITEM_SORT_KEYS)[number];

export interface TransferItemSort {
  key: TransferItemSortKey;
  dir: "asc" | "desc";
}

function transferItemSortExpr(sort: TransferItemSort) {
  // Explicit NULLS LAST on desc too (Postgres defaults desc to NULLS FIRST).
  const dirSql = sort.dir === "desc" ? sql`DESC NULLS LAST` : sql`ASC NULLS LAST`;
  // Same tiebreak shape as the default order: line → part → id.
  const tiebreak = sql`internal_transfer_items.line_number NULLS LAST, internal_transfer_items.part_no, internal_transfer_items.id`;
  const col = {
    lineNumber: sql`internal_transfer_items.line_number`,
    partNo: sql`internal_transfer_items.part_no`,
    wclItemNo: sql`internal_transfer_items.wcl_item_no`,
    qty: sql`internal_transfer_items.qty`,
    pickedQty: sql`internal_transfer_items.picked_qty`,
    allocatedQty: sql`internal_transfer_items.allocated_qty`,
    status: sql`internal_transfer_items.status`,
    poNo: sql`internal_transfer_items.po_no`,
  }[sort.key];
  return sql`ORDER BY ${col} ${dirSql}, ${tiebreak}`;
}

export async function getInternalTransferOrder(
  db: DbOrTx,
  id: string,
  sort?: TransferItemSort
): Promise<{ order: Record<string, unknown>; items: unknown[]; packages: unknown[] } | null> {
  const order = await queryGet<Record<string, unknown>>(
    db,
    sql`SELECT o.id, o.order_no AS "orderNo",
               o.from_org_id AS "fromOrgId", o.from_sub_inventory_code AS "fromSubInventoryCode",
               o.to_org_id AS "toOrgId", o.to_sub_inventory_code AS "toSubInventoryCode",
               o.priority_seq AS "prioritySeq",
               o.status, o.allocation_status AS "allocationStatus",
               o.working_by AS "workingBy", wu.display_name AS "workingByName",
               (SELECT json_build_object('id', pat.id, 'status', pat.status, 'createdDate', pat.created_date)
                FROM put_away_tasks pat WHERE pat.internal_transfer_order_id = o.id LIMIT 1)
                 AS "putAwayTask",
               (SELECT COUNT(*)::int FROM internal_transfer_items i
                WHERE i.transfer_order_id = o.id
                  AND EXISTS (SELECT 1 FROM allocations a WHERE a.internal_transfer_item_id = i.id)) AS "promisedItems",
               o.customer_name AS "customerName", o.remark,
               o.issue_reason AS "issueReason", o.issue_qty AS "issueQty",
               o.issue_note AS "issueNote", o.issue_remark AS "issueRemark",
               o.issue_reported_at AS "issueReportedAt",
               o.additional_data AS "additionalData",
               o.created_date AS "createdDate", o.last_update_date AS "lastUpdateDate"
        FROM internal_transfer_orders o
        LEFT JOIN users wu ON wu.id = o.working_by
        WHERE o.id = ${id}`
  );
  if (!order) return null;
  const items = await queryAll<Record<string, unknown>>(
    db,
    sql`SELECT id, part_no AS "partNo", wcl_item_no AS "wclItemNo",
               internal_transfer_items.qty, internal_transfer_items.picked_qty AS "pickedQty", internal_transfer_items.allocated_qty AS "allocatedQty",
               internal_transfer_items.status, po_no AS "poNo", line_id AS "lineId", line_number AS "lineNumber",
               additional_data AS "additionalData",
               COALESCE(prm.qty, 0) AS "promisedQty",
               prm.order_nos AS "promisedOrders",
               created_date AS "createdDate", last_update_date AS "lastUpdateDate"
        FROM internal_transfer_items
        LEFT JOIN (
          SELECT a.internal_transfer_item_id AS iti_id, SUM(a.qty)::int AS qty,
                 string_agg(DISTINCT po.order_no, ', ') AS order_nos
          FROM allocations a
          JOIN picking_items pi ON pi.id = a.picking_item_id
          JOIN picking_orders po ON po.id = pi.picking_order_id
          WHERE a.internal_transfer_item_id IS NOT NULL
          GROUP BY a.internal_transfer_item_id
        ) prm ON prm.iti_id = internal_transfer_items.id
        WHERE transfer_order_id = ${id}
        ${sort ? transferItemSortExpr(sort) : sql`ORDER BY line_number NULLS LAST, part_no`}`
  );
  // Allocation rows shaped like the picking detail's (lot / receiving embeds
  // + outdated flag) so the admin items table reuses the same
  // Allocations*Row / AllocationDetail components verbatim.
  interface AllocQueryRow {
    id: string;
    transferItemId: string;
    qty: number;
    manual: boolean;
    sourceType: "lot" | "receiving-item" | "receiving-order";
    inventoryLotId: string | null;
    receivingInvoiceItemId: string | null;
    receivingOrderId: string | null;
    boxId: string | null;
    lotId: string | null;
    lotShelfCode: string | null;
    lotShelfDisplayName: string | null;
    lotShelfWarning: string | null;
    lotBoxId: string | null;
    lotDateCode: string | null;
    lotLotCode: string | null;
    lotCoo: string | null;
    lotCow: string | null;
    lotBrand: string | null;
    lotTotalQty: number;
    lotAllocatedQty: number;
    lotAvailableQty: number;
    recvOrderId: string | null;
    recvBatchNo: string | null;
    recvInvoiceNo: string | null;
    recvPartNo: string | null;
    recvPoNo: string | null;
    recvReceivedQty: number | null;
    recvDateCode: string | null;
    recvCoo: string | null;
    orderLevelBatchNo: string | null;
  }
  const allocations = await queryAll<AllocQueryRow>(
    db,
    sql`SELECT ita.id, ita.transfer_item_id AS "transferItemId", ita.qty, ita.manual,
               CASE WHEN ita.inventory_lot_id IS NOT NULL THEN 'lot'
                    WHEN ita.receiving_invoice_item_id IS NOT NULL THEN 'receiving-item'
                    ELSE 'receiving-order' END AS "sourceType",
               ita.inventory_lot_id AS "inventoryLotId",
               ita.receiving_invoice_item_id AS "receivingInvoiceItemId",
               ita.receiving_order_id AS "receivingOrderId",
               rii.ctn_no AS "boxId",
               il.id AS "lotId", il.shelf_code AS "lotShelfCode",
               s.display_name AS "lotShelfDisplayName", s.warning AS "lotShelfWarning",
               il.box_id AS "lotBoxId", il.date_code AS "lotDateCode", il.lot_code AS "lotLotCode",
               il.coo AS "lotCoo", il.cow AS "lotCow",
               il.total_qty AS "lotTotalQty", il.allocated_qty AS "lotAllocatedQty",
               il.available_qty AS "lotAvailableQty",
               pb.brand AS "lotBrand",
               ro.id AS "recvOrderId", ro.batch_no AS "recvBatchNo", ri.invoice_no AS "recvInvoiceNo",
               rii.part_no AS "recvPartNo", rii.po_no AS "recvPoNo",
               rii.received_qty AS "recvReceivedQty", rii.date_code AS "recvDateCode",
               rii.coo AS "recvCoo",
               ro2.batch_no AS "orderLevelBatchNo"
        FROM internal_transfer_allocations ita
        JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
        LEFT JOIN inventory_lots il ON il.id = ita.inventory_lot_id
        LEFT JOIN (SELECT wcl_item_no, MIN(brand) AS brand FROM parts GROUP BY wcl_item_no) pb
          ON pb.wcl_item_no = COALESCE(il.wcl_item_no, il.part_no)
        LEFT JOIN shelves s ON s.code = il.shelf_code
        LEFT JOIN receiving_invoice_items rii ON rii.id = ita.receiving_invoice_item_id
        LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        LEFT JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
        LEFT JOIN receiving_orders ro2 ON ro2.id = ita.receiving_order_id
        WHERE iti.transfer_order_id = ${id}
        ORDER BY ita.created_date, ita.id`
  );
  const outdatedRank = outdatedThresholdRank(outdatedStockYears());
  const dcFmt = dateCodeFormat();
  const byItem = new Map<string, Record<string, unknown>[]>();
  for (const a of allocations) {
    const shaped = {
      id: a.id,
      transferItemId: a.transferItemId,
      qty: a.qty,
      manual: a.manual,
      sourceType: a.sourceType,
      inventoryLotId: a.inventoryLotId,
      receivingInvoiceItemId: a.receivingInvoiceItemId,
      receivingOrderId: a.receivingOrderId,
      boxId: a.boxId,
      lot: a.lotId
        ? {
            id: a.lotId,
            shelfCode: a.lotShelfCode,
            shelfDisplayName: a.lotShelfDisplayName,
            shelfWarning: a.lotShelfWarning,
            boxId: a.lotBoxId,
            dateCode: a.lotDateCode,
            lotCode: a.lotLotCode,
            coo: a.lotCoo,
            cow: a.lotCow,
            brand: a.lotBrand ?? null,
            totalQty: a.lotTotalQty,
            allocatedQty: a.lotAllocatedQty,
            availableQty: a.lotAvailableQty,
          }
        : null,
      receiving: a.receivingInvoiceItemId && a.recvOrderId
        ? {
            orderId: a.recvOrderId,
            batchNo: a.recvBatchNo,
            invoiceNo: a.recvInvoiceNo,
            partNo: a.recvPartNo,
            poNo: a.recvPoNo,
            receivedQty: a.recvReceivedQty,
            dateCode: a.recvDateCode,
            coo: a.recvCoo,
          }
        : null,
      // Order-level dock rows carry no invoice line — surface the batch no
      // for the source label (the tooltip stays empty, same as picking).
      orderLevelBatchNo: a.orderLevelBatchNo,
      outdated: isOutdatedRank(dateCodeRank(a.lotDateCode ?? toCanonicalDateCode(a.recvDateCode, dcFmt)), outdatedRank),
    };
    const list = byItem.get(a.transferItemId) ?? [];
    list.push(shaped);
    byItem.set(a.transferItemId, list);
  }
  for (const item of items) item.allocations = byItem.get(item.id as string) ?? [];
  // Promise rows with their picking-order join (spec
  // 2026-11-24-internal-transfer-admin-staged-views-design.md): the finished
  // view links each item to the picking orders it feeds; the link dialog's
  // unlink action targets these rows. Shaped per item.
  const promises = await queryAll<Record<string, unknown>>(
    db,
    sql`SELECT a.id AS "allocationId", a.internal_transfer_item_id AS "transferItemId",
               a.qty, a.manual, a.picking_item_id AS "pickingItemId",
               po.id AS "pickingOrderId", po.order_no AS "pickingOrderNo", po.status AS "pickingStatus"
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE a.internal_transfer_item_id IN (SELECT id FROM internal_transfer_items WHERE transfer_order_id = ${id})
        ORDER BY a.created_date, a.id`
  );
  const promisesByItem = new Map<string, Record<string, unknown>[]>();
  for (const p of promises) {
    const list = promisesByItem.get(p.transferItemId as string) ?? [];
    list.push(p);
    promisesByItem.set(p.transferItemId as string, list);
  }
  for (const item of items) item.promises = promisesByItem.get(item.id as string) ?? [];
  // Picked packages (same shape as the PDA picking detail) — the finished
  // view's per-item outcome (date-code / lot / COO snapshot, destination
  // shelf stamp or staging).
  const packages = await queryAll<Record<string, unknown>>(
    db,
    sql`SELECT itp.id, itp.transfer_item_id AS "transferItemId", iti.part_no AS "partNo",
               itp.qty, itp.date_code AS "dateCode", itp.lot_code AS "lotCode",
               itp.coo, itp.cow, itp.shelf_code AS "shelfCode",
               itp.source_type AS "sourceType", itp.created_date AS "createdDate",
               pb.brand AS "brand"
        FROM internal_transfer_packages itp
        JOIN internal_transfer_items iti ON iti.id = itp.transfer_item_id
        LEFT JOIN (SELECT wcl_item_no, MIN(brand) AS brand FROM parts GROUP BY wcl_item_no) pb
          ON pb.wcl_item_no = COALESCE(iti.wcl_item_no, iti.part_no)
        WHERE itp.transfer_order_id = ${id}
        ORDER BY itp.created_date, itp.id`
  );
  return { order, items, packages };
}

/**
 * Audit trail for one internal transfer order (spec
 * 2026-11-24-internal-transfer-admin-staged-views-design.md): order rows +
 * item rows, newest first. With `params.page` set returns `{ rows, total }`
 * (same convention as listPickingOrderLogs). 404 when the order is unknown.
 */
export async function listInternalTransferOrderLogs(
  db: AppDb,
  orderId: string,
  params?: OrderLogsParams
): Promise<TransactionLogRow[] | OrderLogsPage> {
  const order = await queryGet<{ id: string }>(db, sql`SELECT id FROM internal_transfer_orders WHERE id = ${orderId}`);
  if (!order) throw new HTTPException(404, { message: "internal_transfer_order_not_found" });
  const { where, orderBy } = logsQueryParts(
    params,
    sql`(tl.entity_type = 'internal_transfer_order' AND tl.entity_id = ${orderId})
        OR (tl.entity_type = 'internal_transfer_item' AND tl.entity_id IN (
              SELECT id FROM internal_transfer_items WHERE transfer_order_id = ${orderId}))`
  );
  const from = sql`FROM transaction_logs tl LEFT JOIN users u ON u.id = tl.actor_id WHERE ${where}`;
  if (params?.page !== undefined) {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 50));
    const [rows, count] = await Promise.all([
      queryAll<TransactionLogRow>(
        db,
        sql`SELECT tl.id, tl.entity_type AS "entityType", tl.entity_id AS "entityId",
                   tl.from_state AS "fromState", tl.to_state AS "toState",
                   tl.actor_id AS "actorId", u.display_name AS "actorName",
                   tl.metadata, tl.created_date AS "createdDate"
            ${from} ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`
      ),
      queryGet<{ total: number }>(db, sql`SELECT COUNT(*)::int AS total ${from}`),
    ]);
    return { rows, total: count?.total ?? 0 };
  }
  return queryAll<TransactionLogRow>(
    db,
    sql`SELECT tl.id, tl.entity_type AS "entityType", tl.entity_id AS "entityId",
               tl.from_state AS "fromState", tl.to_state AS "toState",
               tl.actor_id AS "actorId", u.display_name AS "actorName",
               tl.metadata, tl.created_date AS "createdDate"
        ${from} ${orderBy}`
  );
}
