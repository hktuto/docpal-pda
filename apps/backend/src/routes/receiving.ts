import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { inArray, sql } from "drizzle-orm";
import { db } from "../db.js";
import { queryAll, queryGet } from "../db/query.js";
import { partsMasterByWcl } from "../db/partsMaster.js";
import {
  cancelReceivingItemMismatch,
  confirmReceivingArrival,
  confirmReceivingItemMismatch,
  editReceivingItemMismatch,
  getReceivingItemMismatch,
  reportReceivingItemMismatch,
  scanReceivingOrder,
} from "../db/receiving.js";
import { allocateForReceivingOrder, awaitAllocationTask } from "../db/allocate.js";
import { loadTransferReservationSegments } from "../db/transferReservationDisplay.js";
import { actorFrom } from "../auth/middleware.js";
import { allowedOrgFilter } from "../db/org-filter.js";
import { getUserScope, receivingOrderScopeFilter, userScopeFilter } from "../db/user-scope.js";
import { receivingOrderNameTemplate, outdatedStockYears, dateCodeFormat } from "../config.js";
import { formatReceivingOrderName } from "../receivingOrderName.js";
import { dateCodeRank, outdatedThresholdRank, toCanonicalDateCode } from "../db/dateCode.js";
import { businessDateText } from "../db/dates.js";

// Empty bodies parse as {} — after the auth migration several mutations no
// longer carry any body fields (the actor comes from the token).
async function readJson<T>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

export interface ReceivingOrderListRow {
  id: string;
  batchNo: string;
  status: string;
  deliveryDate: string | null;
  dateCode: string | null;
  supplierCode: string | null;
  supplierName: string | null;
  orgId: number;
  /** Org office code from org_info (display form of orgId). */
  orgCode: string | null;
  invoiceCount: number;
  invoiceNos: string | null;
  itemCount: number;
  remainingItems: number;
  pendingPickingOrders: number;
  createdDate: Date;
  lastUpdateDate: Date;
}

export const receivingRoute = new Hono();

/** Default row order — also the tiebreaker tail for stable pagination when a
 *  sort key is active. */
const RECEIVING_LIST_DEFAULT_ORDER = sql`ro.created_date DESC, ro.id`;

/** Sort key whitelist → SQL expression(s), each rendered `<expr> ASC|DESC
 *  NULLS LAST` followed by the default order as tiebreakers. Keys are the
 *  admin receiving-list column keys (aggregate/subquery columns sort by their
 *  output alias). `batchNo` sorts by the raw batch_no — the configured
 *  display name is a JS-side render, same as the column's client-side sort. */
const RECEIVING_LIST_SORTS: Record<string, ReturnType<typeof sql>[]> = {
  batchNo: [sql`ro.batch_no`],
  status: [sql`ro.status`],
  orgCode: [sql`"orgCode"`],
  supplier: [sql`COALESCE(s.name, ro.supplier_code)`],
  deliveryDate: [sql`ro.delivery_date`],
  invoiceCount: [sql`"invoiceCount"`],
  invoiceNos: [sql`"invoiceNos"`],
  itemCount: [sql`"itemCount"`],
  remainingItems: [sql`"remainingItems"`],
  pendingPickingOrders: [sql`"pendingPickingOrders"`],
  createdDate: [sql`ro.created_date`],
  lastUpdateDate: [sql`ro.last_update_date`],
};

function receivingListOrderBy(sort?: string, dir?: string) {
  const exprs = sort ? RECEIVING_LIST_SORTS[sort] : undefined;
  if (!exprs?.length) return sql`ORDER BY ${RECEIVING_LIST_DEFAULT_ORDER}`;
  const dirSql = dir === "desc" ? sql`DESC` : sql`ASC`;
  return sql`ORDER BY ${sql.join(
    exprs.map((e) => sql`${e} ${dirSql} NULLS LAST`),
    sql`, `
  )}, ${RECEIVING_LIST_DEFAULT_ORDER}`;
}

// List endpoint. `remainingItems` = invoice items not fully put away;
// `pendingPickingOrders` = distinct open picking orders with allocations
// pointing at this order (whole-order or via a boxed invoice item).
// `?status=` is a pass-through filter (statuses evolve, no enum here);
// comma-separated values match any of the listed statuses (e.g.
// "pending,in_hand"); `?search=` matches batch_no / supplier code / supplier
// name / invoice no;
// `?hasInvoices=1` hides orders with no invoices (upstream placeholders);
// `?limit=`/`?offset=` page; `?sort=`/`?dir=` sort by a whitelisted column key.
receivingRoute.get("/receiving-orders", async (c) => {
  const statuses = (c.req.query("status") ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  const search = c.req.query("search")?.trim();
  const hasInvoices = c.req.query("hasInvoices") === "1" || c.req.query("hasInvoices") === "true";
  const limitParam = Number(c.req.query("limit"));
  const offsetParam = Number(c.req.query("offset"));
  const limit = Number.isNaN(limitParam) ? undefined : limitParam;
  const offset = Number.isNaN(offsetParam) ? undefined : offsetParam;
  const sort = c.req.query("sort");
  const dir = c.req.query("dir");
  // Per-user scope applies at order level: an order stays visible when it
  // has no items, or any item is in scope (exact pair, or NULL-sub item in
  // a scope-covered org); aggregates are unchanged.
  const scope = await getUserScope(db, actorFrom(c).username);
  const rows = await queryAll<ReceivingOrderListRow & { total: number }>(
    db,
    sql`
      SELECT
        ro.id,
        ro.batch_no AS "batchNo",
        ro.status,
        ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate",
        ro.date_code AS "dateCode",
        s.code AS "supplierCode",
        s.name AS "supplierName",
        ro.org_id AS "orgId",
        (
          SELECT MAX(oi.office_code)
          FROM org_info oi
          WHERE oi.org_id = ro.org_id
        ) AS "orgCode",
        COUNT(DISTINCT inv.id)::int AS "invoiceCount",
        string_agg(DISTINCT inv.invoice_no, ', ') AS "invoiceNos",
        COUNT(rii.id)::int AS "itemCount",
        COUNT(rii.id) FILTER (WHERE rii.line_qty IS NULL OR rii.put_away_qty < rii.line_qty)::int AS "remainingItems",
        (
          SELECT COUNT(DISTINCT po.id)::int
          FROM picking_orders po
          JOIN picking_items pi ON pi.picking_order_id = po.id
          JOIN allocations a ON a.picking_item_id = pi.id
          LEFT JOIN receiving_invoice_items rii2 ON rii2.id = a.receiving_invoice_item_id
          LEFT JOIN receiving_invoices inv2 ON inv2.id = rii2.receiving_invoice_id
          WHERE po.status IN ('pending', 'picking', 'allocated')
            AND (a.receiving_order_id = ro.id OR inv2.receiving_order_id = ro.id)
        ) AS "pendingPickingOrders",
        ro.created_date AS "createdDate",
        ro.last_update_date AS "lastUpdateDate",
        COUNT(*) OVER ()::int AS "total"
      FROM receiving_orders ro
      LEFT JOIN suppliers s ON s.code = ro.supplier_code
      LEFT JOIN receiving_invoices inv ON inv.receiving_order_id = ro.id
      LEFT JOIN receiving_invoice_items rii ON rii.receiving_invoice_id = inv.id
      WHERE TRUE
      ${statuses.length ? sql`AND ro.status = ANY(ARRAY[${sql.join(statuses, sql`, `)}])` : sql``}
      ${search ? sql`AND (ro.batch_no ILIKE ${"%" + search + "%"} OR s.code ILIKE ${"%" + search + "%"} OR s.name ILIKE ${"%" + search + "%"} OR inv.invoice_no ILIKE ${"%" + search + "%"})` : sql``}
      ${allowedOrgFilter(sql`ro.org_id`)}
      ${receivingOrderScopeFilter(sql`ro.id`, scope)}
      GROUP BY ro.id, s.id
      ${hasInvoices ? sql`HAVING COUNT(DISTINCT inv.id) > 0` : sql``}
      ${receivingListOrderBy(sort, dir)}
      ${limit && limit > 0 ? sql`LIMIT ${limit} OFFSET ${offset ?? 0}` : sql``}
    `
  );
  const total = rows[0]?.total ?? 0;
  const nameTemplate = receivingOrderNameTemplate();
  return c.json(
    {
      rows: rows.map(({ total: _total, ...row }) => ({
        ...row,
        // Display name per the warehouse's receivingOrderNameTemplate flow
        // config (spec 2026-09-21-receiving-order-name-template-design.md).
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
      })),
      total,
    },
    200
  );
});

// ------------------------------------------------------------------
// GET /receiving-orders/:id — nested detail
// ------------------------------------------------------------------

interface OrderDetailRow {
  id: string;
  batchNo: string;
  status: string;
  deliveryDate: string | null;
  dateCode: string | null;
  orgId: number;
  arrivedAt: string | null;
  arrivedBy: string | null;
  createdDate: string;
  lastUpdateDate: string;
  supplierId: string | null;
  supplierCode: string | null;
  supplierName: string | null;
  supplierShortName: string | null;
  profileId: string | null;
  profileName: string | null;
  profileQrTemplate: string | null;
  profileQtyEncoding: string | null;
  profileRemark: string | null;
}

interface InvoiceRow {
  id: string;
  invoiceNo: string;
  supplierCode: string | null;
  wclCompanyName: string | null;
  totalQty: number | null;
  totalCtn: number | null;
  deliveryDate: string | null;
  orgId: number;
  createdDate: string;
  lastUpdateDate: string;
}

interface ItemRow {
  id: string;
  receivingInvoiceId: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  pickedQty: number;
  putAwayQty: number;
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  reportedMismatch: boolean;
  mismatchReason: string | null;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchText: string | null;
  mismatchNote: string | null;
  additionalData: unknown;
  allocatedQty: number;
  orgId: number | null;
  subInventoryCode: string | null;
  partPk: string;
  partWclItemNo: string | null;
  partDescription: string | null;
}

// True when an allocation source date code (canonical lot → receiving enclave
// label format, canonicalized for the comparison) is valid and older than the
// flow-config outdatedStockYears threshold (spec 2026-10-20); invalid/null
// codes are never flagged.
function isOutdatedAllocationSource(dateCode: string | null): boolean {
  const rank = dateCodeRank(dateCode);
  return rank !== null && rank < outdatedThresholdRank(outdatedStockYears());
}

// Complete nested read: order + supplier (with profile) + invoices + items,
// each item embedding its part, allocation total, and active mismatch.
receivingRoute.get("/receiving-orders/:id", async (c) => {
  const id = c.req.param("id");
  const scope = await getUserScope(db, actorFrom(c).username);

  const order = await queryGet<OrderDetailRow>(
    db,
    sql`
      SELECT
        ro.id, ro.batch_no AS "batchNo", ro.status,
        ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate", ro.date_code AS "dateCode",
        ro.org_id AS "orgId",
        ro.arrived_at AS "arrivedAt", ro.arrived_by AS "arrivedBy",
        ro.created_date AS "createdDate", ro.last_update_date AS "lastUpdateDate",
        s.id AS "supplierId", s.code AS "supplierCode", s.name AS "supplierName",
        s.short_name AS "supplierShortName",
        sp.id AS "profileId", sp.name AS "profileName",
        sp.qr_template AS "profileQrTemplate", sp.qty_encoding AS "profileQtyEncoding",
        sp.remark AS "profileRemark"
      FROM receiving_orders ro
      LEFT JOIN suppliers s ON s.code = ro.supplier_code
      LEFT JOIN supplier_profiles sp ON sp.supplier_code = s.code
      WHERE ro.id = ${id}
      ${allowedOrgFilter(sql`ro.org_id`)}
      ${receivingOrderScopeFilter(sql`ro.id`, scope)}
    `
  );
  if (!order) throw new HTTPException(404, { message: "receiving_order_not_found" });

  const invoices = await queryAll<InvoiceRow>(
    db,
    sql`
      SELECT
        id, invoice_no AS "invoiceNo", supplier_code AS "supplierCode",
        wcl_company_name AS "wclCompanyName", total_qty AS "totalQty", total_ctn AS "totalCtn",
        ${businessDateText(sql`delivery_date`)} AS "deliveryDate", org_id AS "orgId",
        created_date AS "createdDate", last_update_date AS "lastUpdateDate"
      FROM receiving_invoices
      WHERE receiving_order_id = ${id}
      ORDER BY created_date, id
    `
  );

  const items = await queryAll<ItemRow>(
    db,
    sql`
      WITH order_alloc_pool AS (
        SELECT part_no, SUM(qty)::int AS qty FROM (
          SELECT pi.part_no AS part_no, a.qty
          FROM allocations a
          JOIN picking_items pi ON pi.id = a.picking_item_id
          JOIN picking_orders po ON po.id = pi.picking_order_id
          WHERE a.receiving_order_id = ${id}
            AND po.status IN ('pending', 'picking', 'allocated')
          UNION ALL
          -- Transfer reservations net the same dock stock (shared-pool
          -- invariant, allocate.ts) — count them in the pool too.
          SELECT iti.part_no, ita.qty
          FROM internal_transfer_allocations ita
          JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
          WHERE ita.receiving_order_id = ${id} AND ita.qty > 0
        ) pool_rows
        GROUP BY part_no
      )
      SELECT
        rii.id, rii.receiving_invoice_id AS "receivingInvoiceId",
        rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo",
        rii.po_no AS "poNo", rii.po_line AS "poLine",
        rii.line_qty AS "lineQty", rii.received_qty AS "receivedQty", rii.picked_qty AS "pickedQty",
        rii.put_away_qty AS "putAwayQty",
        rii.ctn_no AS "ctnNo", rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
        rii.coo, rii.cow,
        rii.reported_mismatch AS "reportedMismatch", rii.mismatch_reason AS "mismatchReason",
        rii.mismatch_qty AS "mismatchQty", rii.wrong_part_no AS "wrongPartNo", rii.mismatch_text AS "mismatchText",
        rii.mismatch_note AS "mismatchNote",
        rii.additional_data AS "additionalData",
        rii.org_id AS "orgId", rii.sub_inventory_code AS "subInventoryCode",
        -- item-level (carton) allocations plus this line's FIFO share of the
        -- whole-order (dock, receiving_order_id) allocation pool for its part.
        -- Part match mirrors loadReceivingSources (part_no OR wcl_item_no).
        -- The pool is depleted line by line in rii.id order, each line taking
        -- at most its remaining open qty (line_qty − item-level allocated), so
        -- the same pool qty is never counted on two lines.
        -- Item-level allocations = picking rows + transfer reservations
        -- (internal_transfer_allocations — same stock, other table).
        (
          COALESCE((
            SELECT SUM(a.qty) FROM allocations a
            WHERE a.receiving_invoice_item_id = rii.id
          ), 0)
          + COALESCE((
            SELECT SUM(ita.qty) FROM internal_transfer_allocations ita
            WHERE ita.receiving_invoice_item_id = rii.id AND ita.qty > 0
          ), 0)
          + GREATEST(0, LEAST(
              GREATEST(rii.line_qty - COALESCE((
                SELECT SUM(a.qty) FROM allocations a
                WHERE a.receiving_invoice_item_id = rii.id
              ), 0) - COALESCE((
                SELECT SUM(ita.qty) FROM internal_transfer_allocations ita
                WHERE ita.receiving_invoice_item_id = rii.id AND ita.qty > 0
              ), 0), 0),
              COALESCE((SELECT SUM(pool.qty) FROM order_alloc_pool pool
                        WHERE pool.part_no IN (rii.part_no, rii.wcl_item_no)), 0)
              - COALESCE((
                SELECT SUM(LEAST(
                  GREATEST(r2.line_qty - COALESCE((
                    SELECT SUM(a2.qty) FROM allocations a2
                    WHERE a2.receiving_invoice_item_id = r2.id
                  ), 0) - COALESCE((
                    SELECT SUM(ita2.qty) FROM internal_transfer_allocations ita2
                    WHERE ita2.receiving_invoice_item_id = r2.id AND ita2.qty > 0
                  ), 0), 0),
                  COALESCE((SELECT SUM(pool2.qty) FROM order_alloc_pool pool2
                            WHERE pool2.part_no IN (r2.part_no, r2.wcl_item_no)), 0)
                ))
                FROM receiving_invoice_items r2
                JOIN receiving_invoices inv2 ON inv2.id = r2.receiving_invoice_id
                WHERE inv2.receiving_order_id = ${id}
                  AND r2.id < rii.id
                  -- sibling line: draws from the same pool rows as rii
                  AND EXISTS (SELECT 1 FROM order_alloc_pool pm
                              WHERE pm.part_no IN (r2.part_no, r2.wcl_item_no)
                                AND pm.part_no IN (rii.part_no, rii.wcl_item_no))
                  ${userScopeFilter(sql`r2.org_id`, sql`r2.sub_inventory_code`, scope)}
              ), 0)
            ))
        )::int AS "allocatedQty",
        p.id AS "partPk", p.wcl_item_no AS "partWclItemNo",
        p.description AS "partDescription"
      FROM receiving_invoice_items rii
      JOIN receiving_invoices inv ON inv.id = rii.receiving_invoice_id
      -- parts wcl_item_no is no longer unique on upstream-synced DBs: join
      -- the deduped master (partsMaster.ts) to avoid fan-out per item.
      LEFT JOIN ${partsMasterByWcl} p ON p.wcl_item_no = rii.wcl_item_no
      LEFT JOIN order_alloc_pool ON order_alloc_pool.part_no IN (rii.part_no, rii.wcl_item_no)
      WHERE inv.receiving_order_id = ${id}
      ${userScopeFilter(sql`rii.org_id`, sql`rii.sub_inventory_code`, scope)}
      ORDER BY rii.wcl_item_no ASC, rii.part_no ASC, rii.po_no, rii.po_line, rii.id
    `
  );

  // Per-item allocation rows (which picking order/item holds stock from this
  // receiving line) — powers the admin console's per-allocation (x) remove.
  const itemIds = items.map((i) => i.id);
  const allocRows = itemIds.length === 0
    ? []
    : await queryAll<{
        id: string;
        receivingInvoiceItemId: string;
        qty: number;
        manual: boolean;
        pickingItemId: string;
        pickingOrderId: string;
        orderNo: string;
        orderStatus: string;
        lotDateCode: string | null;
        receivingOrderId: string | null;
        pickingPartNo: string;
      }>(
        db,
        sql`
          SELECT
            a.id, a.receiving_invoice_item_id AS "receivingInvoiceItemId",
            a.qty, a.manual,
            pi.id AS "pickingItemId",
            po.id AS "pickingOrderId", po.order_no AS "orderNo", po.status AS "orderStatus",
            il.date_code AS "lotDateCode",
            a.receiving_order_id AS "receivingOrderId",
            pi.part_no AS "pickingPartNo"
          FROM allocations a
          JOIN picking_items pi ON pi.id = a.picking_item_id
          JOIN picking_orders po ON po.id = pi.picking_order_id
          LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
          WHERE ${inArray(sql`a.receiving_invoice_item_id`, itemIds)}
             OR (a.receiving_order_id = ${id}
                 AND pi.part_no IN (
                   SELECT part_no FROM receiving_invoice_items WHERE id IN (${sql.join(itemIds, sql`, `)})
                   UNION SELECT wcl_item_no FROM receiving_invoice_items WHERE id IN (${sql.join(itemIds, sql`, `)})
                 ))
          ORDER BY po.order_no, a.id
        `
      );

  // Earliest invoice line per part — whole-order (dock) allocation rows are
  // attributed to it so they surface exactly once in the per-item lists.
  // Keys cover both match forms (part_no and wcl_item_no) used by the
  // allocator's receiving-source lookup.
  const firstItemByPart = new Map<string, string>();
  for (const i of items) {
    if (i.partNo && !firstItemByPart.has(i.partNo)) firstItemByPart.set(i.partNo, i.id);
    if (i.wclItemNo && !firstItemByPart.has(i.wclItemNo)) firstItemByPart.set(i.wclItemNo, i.id);
  }

  // Internal-transfer reservations sourced from this order (owner display
  // spec 2026-12-17): diverted to picking → row under the PICKING order's
  // number; pure reservation → row under the TRANSFER order's number.
  // Rows are display-only (no per-row remove — a divert slice has no 1:1
  // backing row). Merged per item by target order; dock (order-level) rows
  // attach to the earliest line of their part, mirroring allocRows.
  const itSegments = await loadTransferReservationSegments(db, id);
  const itemIdSet = new Set(itemIds);
  interface ItDisplayRow {
    key: string;
    qty: number;
    manual: boolean;
    pickingItemId: string | null;
    pickingOrderId: string | null;
    orderNo: string;
    orderStatus: string;
    transfer: { orderId: string; orderNo: string; status: string };
  }
  const itRowsByItem = new Map<string, ItDisplayRow[]>();
  for (const seg of itSegments) {
    let itemId: string | null = null;
    if (seg.ita.receivingInvoiceItemId && itemIdSet.has(seg.ita.receivingInvoiceItemId)) {
      itemId = seg.ita.receivingInvoiceItemId;
    } else if (!seg.ita.receivingInvoiceItemId && seg.ita.receivingOrderId === order.id) {
      itemId = firstItemByPart.get(seg.ita.partNo) ?? null;
    }
    if (!itemId) continue;
    const key = seg.divert ? `po:${seg.divert.pickingOrderId}` : `it:${seg.ita.transferOrderId}`;
    const list = itRowsByItem.get(itemId) ?? [];
    let row = list.find((r) => r.key === key);
    if (!row) {
      row = {
        key,
        qty: 0,
        manual: true,
        pickingItemId: seg.divert?.pickingItemId ?? null,
        pickingOrderId: seg.divert?.pickingOrderId ?? null,
        orderNo: seg.divert?.pickingOrderNo ?? seg.ita.transferOrderNo,
        orderStatus: seg.divert?.pickingOrderStatus ?? seg.ita.transferStatus,
        transfer: {
          orderId: seg.ita.transferOrderId,
          orderNo: seg.ita.transferOrderNo,
          status: seg.ita.transferStatus,
        },
      };
      list.push(row);
      itRowsByItem.set(itemId, list);
    }
    row.qty += seg.qty;
    row.manual = row.manual && seg.ita.manual;
  }

  return c.json(
    {
      id: order.id,
      batchNo: order.batchNo,
      displayName: formatReceivingOrderName(
        {
          batchNo: order.batchNo,
          invoiceNo: invoices.map((inv) => inv.invoiceNo).join(", ") || null,
          supplierCode: order.supplierCode,
          supplierName: order.supplierName,
          deliveryDate: order.deliveryDate,
          dateCode: order.dateCode,
        },
        receivingOrderNameTemplate()
      ),
      status: order.status,
      deliveryDate: order.deliveryDate,
      dateCode: order.dateCode,
      orgId: order.orgId,
      arrivedAt: order.arrivedAt,
      arrivedBy: order.arrivedBy,
      createdDate: order.createdDate,
      lastUpdateDate: order.lastUpdateDate,
      supplier: order.supplierId
        ? {
            id: order.supplierId,
            code: order.supplierCode,
            name: order.supplierName,
            shortName: order.supplierShortName,
            profile: order.profileId
              ? {
                  name: order.profileName,
                  qrTemplate: order.profileQrTemplate,
                  qtyEncoding: order.profileQtyEncoding,
                  remark: order.profileRemark,
                }
              : null,
          }
        : null,
      invoices: invoices.map((inv) => ({
        ...inv,
        items: items
          .filter((i) => i.receivingInvoiceId === inv.id)
          .map((i) => ({
            id: i.id,
            partNo: i.partNo,
            wclItemNo: i.wclItemNo,
            poNo: i.poNo,
            poLine: i.poLine,
            lineQty: i.lineQty,
            receivedQty: i.receivedQty,
            pickedQty: i.pickedQty,
            putAwayQty: i.putAwayQty,
            ctnNo: i.ctnNo,
            dateCode: i.dateCode,
            lotCode: i.lotCode,
            coo: i.coo,
            cow: i.cow,
            additionalData: i.additionalData,
            allocatedQty: i.allocatedQty,
            orgId: i.orgId,
            subInventoryCode: i.subInventoryCode,
            allocations: [
              ...allocRows
                .filter((a) =>
                  a.receivingInvoiceItemId === i.id ||
                  // whole-order (dock) allocations trace by part — show each on
                  // the earliest matching invoice line only
                  (a.receivingOrderId === order.id &&
                   a.receivingInvoiceItemId === null &&
                   firstItemByPart.get(a.pickingPartNo) === i.id)
                )
                .map((a) => ({
                  id: a.id,
                  qty: a.qty,
                  manual: a.manual,
                  pickingItemId: a.pickingItemId,
                  pickingOrderId: a.pickingOrderId,
                  orderNo: a.orderNo,
                  orderStatus: a.orderStatus,
                  outdated: isOutdatedAllocationSource(a.lotDateCode ?? toCanonicalDateCode(i.dateCode, dateCodeFormat())),
                  transfer: null,
                })),
              ...(itRowsByItem.get(i.id) ?? []).map((r) => ({
                id: r.key,
                qty: r.qty,
                manual: r.manual,
                pickingItemId: r.pickingItemId,
                pickingOrderId: r.pickingOrderId,
                orderNo: r.orderNo,
                orderStatus: r.orderStatus,
                outdated: isOutdatedAllocationSource(toCanonicalDateCode(i.dateCode, dateCodeFormat())),
                transfer: r.transfer,
              })),
            ],
            part: {
              id: i.partPk,
              partNo: i.partNo,
              wclItemNo: i.partWclItemNo,
              description: i.partDescription,
            },
            mismatch: i.reportedMismatch
              ? {
                  reason: i.mismatchReason,
                  mismatchQty: i.mismatchQty,
                  wrongPartNo: i.wrongPartNo,
                  mismatchText: i.mismatchText,
                  note: i.mismatchNote,
                }
              : null,
          })),
      })),
    },
    200
  );
});

// ------------------------------------------------------------------
// POST /receiving-orders/:id/confirm-arrival — pending → in_hand
// ------------------------------------------------------------------

// Applies full receipt (received_qty = qty per line, date-code fallback from
// the order), writes RECEIVE_TO_DOCK ledger rows + a transition log, then runs
// the allocation recompute SCOPED to this order's part keys
// (allocateForReceivingOrder) synchronously — it only touches demands/sources
// of those parts, so it fits in the request. On scoped failure the demand
// stays stale until the next Re-allocate (allocation: null in the response).
// Accepts pending and provisional_received orders (a provisional order is
// completed to full receipt).
receivingRoute.post("/receiving-orders/:id/confirm-arrival", async (c) => {
  const result = await confirmReceivingArrival(db, c.req.param("id"), actorFrom(c).id);
  try {
    // Serialized through the allocation runner so a concurrent scoped run
    // (admin Re-allocate / snapshot restore) can't wipe-and-rebuild the same
    // part keys twice (audit 2026-11-03 #3).
    const allocation = await awaitAllocationTask(db, "confirm-arrival", (runnerDb) =>
      allocateForReceivingOrder(runnerDb, c.req.param("id"))
    );
    return c.json({ ...result, allocation }, 200);
  } catch (err) {
    console.error("scoped allocation after confirm-arrival failed; demand stays stale until the next Re-allocate", err);
    return c.json({ ...result, allocation: null }, 200);
  }
});

// ------------------------------------------------------------------
// GET /receiving-orders/:id/picking — nested picking section
// ------------------------------------------------------------------

interface PickingDemandRow {
  orderId: string;
  orderNo: string;
  status: string;
  shipTo: string | null;
  customerCode: string | null;
  itemId: string;
  partNo: string;
  wclItemNo: string | null;
  itemQty: number;
  pickedQty: number;
  allocatedQty: number;
}

interface PickingAllocationRow {
  id: string;
  pickingItemId: string;
  qty: number;
  inventoryLotId: string | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  boxId: string | null;
  shelfCode: string | null;
  shelfWarning: string | null;
  lotBoxId: string | null;
  dateCode: string | null;
  recvDateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  brand: string | null;
}

interface PickingPackageRow {
  id: string;
  pickingItemId: string;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  verified: boolean;
  shippingBoxId: string | null;
  brand: string | null;
}

interface PickingBoxRow {
  id: string;
  pickingOrderId: string;
  status: string;
}

interface PickingLogRow {
  entityId: string;
  fromState: string | null;
  toState: string;
  actorId: string | null;
  createdDate: string;
}

// Picking orders with allocations tracing to this receiving order
// (allocations.receiving_order_id, or allocations.receiving_invoice_item_id →
// receiving_invoices → this order) — plus orders that no longer have such
// allocations but already have scanned PACKAGES tracing back here (a fully
// picked item loses its allocation rows when a recompute rebuilds them, and the
// order must stay visible until boxing is done). Items embed ALL their
// allocations (full sourcing picture), their packages, and their
// picking_item transition logs; orders embed their shipping boxes.
receivingRoute.get("/receiving-orders/:id/picking", async (c) => {
  const id = c.req.param("id");
  const order = await queryGet<{ id: string }>(db, sql`SELECT id FROM receiving_orders WHERE id = ${id}`);
  if (!order) throw new HTTPException(404, { message: "receiving_order_not_found" });

  const rows = await queryAll<PickingDemandRow>(
    db,
    sql`
      SELECT
        po.id AS "orderId", po.order_no AS "orderNo", po.status,
        po.ship_to AS "shipTo", po.customer_code AS "customerCode",
        pi.id AS "itemId", pi.part_no AS "partNo", p.wcl_item_no AS "wclItemNo",
        pi.qty AS "itemQty", pi.picked_qty AS "pickedQty", pi.allocated_qty AS "allocatedQty"
      FROM picking_items pi
      JOIN picking_orders po ON po.id = pi.picking_order_id
      -- parts wcl_item_no is no longer unique on upstream-synced DBs: join
      -- the deduped master (partsMaster.ts) to avoid fan-out per item.
      LEFT JOIN ${partsMasterByWcl} p ON p.wcl_item_no = pi.part_no
      WHERE EXISTS (
        SELECT 1 FROM allocations a
        LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
        LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE a.picking_item_id = pi.id
          AND (a.receiving_order_id = ${id} OR ri.receiving_order_id = ${id})
      ) OR EXISTS (
        SELECT 1 FROM picking_packages pp
        LEFT JOIN receiving_invoice_items prii
          ON pp.source_type = 'receiving_invoice_item' AND prii.id = pp.source_id
        LEFT JOIN receiving_invoices pri ON pri.id = prii.receiving_invoice_id
        LEFT JOIN inventory_lot_sources ils
          ON pp.source_type = 'inventory_lot' AND ils.inventory_lot_id = pp.source_id
        LEFT JOIN receiving_invoice_items lrii ON lrii.id = ils.receiving_invoice_item_id
        LEFT JOIN receiving_invoices lri ON lri.id = lrii.receiving_invoice_id
        WHERE pp.picking_item_id = pi.id
          AND ((pp.source_type = 'receiving_order' AND pp.source_id = ${id})
            OR pri.receiving_order_id = ${id}
            OR lri.receiving_order_id = ${id})
      )
      ORDER BY po.order_no, pi.id
    `
  );

  const itemIds = [...new Set(rows.map((r) => r.itemId))];
  const orderIds = [...new Set(rows.map((r) => r.orderId))];

  const allocations = itemIds.length
    ? await queryAll<PickingAllocationRow>(
        db,
        sql`
          SELECT
            a.id, a.picking_item_id AS "pickingItemId", a.qty,
            a.inventory_lot_id AS "inventoryLotId",
            a.receiving_invoice_item_id AS "receivingInvoiceItemId",
            a.receiving_order_id AS "receivingOrderId",
            rii.ctn_no AS "boxId",
            il.shelf_code AS "shelfCode", il.box_id AS "lotBoxId",
            sh.warning AS "shelfWarning",
            il.date_code AS "dateCode", rii.date_code AS "recvDateCode",
            il.lot_code AS "lotCode", il.coo, il.cow,
            (SELECT pt.brand FROM parts pt
             WHERE upper(replace(pt.wcl_item_no, ' ', '')) = upper(replace(COALESCE(il.wcl_item_no, il.part_no), ' ', ''))
             LIMIT 1) AS "brand"
          FROM allocations a
          LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
          LEFT JOIN shelves sh ON sh.code = il.shelf_code
          LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
          WHERE ${inArray(sql`a.picking_item_id`, itemIds)}
          ORDER BY a.created_date, a.id
        `
      )
    : [];

  const packages = itemIds.length
    ? await queryAll<PickingPackageRow>(
        db,
        sql`
          SELECT
            pp2.id, pp2.picking_item_id AS "pickingItemId", pp2.qty,
            pp2.date_code AS "dateCode", pp2.lot_code AS "lotCode",
            pp2.verified, pp2.shipping_box_id AS "shippingBoxId",
            (SELECT pt.brand FROM parts pt
             WHERE upper(replace(pt.wcl_item_no, ' ', '')) = upper(replace(COALESCE(picking_part_no, pi3.part_no), ' ', ''))
             LIMIT 1) AS "brand"
          FROM picking_packages pp2
          LEFT JOIN picking_items pi3 ON pi3.id = pp2.picking_item_id
          WHERE ${inArray(sql`picking_item_id`, itemIds)}
          ORDER BY pp2.created_date, pp2.id
        `
      )
    : [];

  const boxes = orderIds.length
    ? await queryAll<PickingBoxRow>(
        db,
        sql`
          SELECT
            id, picking_order_id AS "pickingOrderId"
          FROM shipping_boxes
          WHERE ${inArray(sql`picking_order_id`, orderIds)}
          ORDER BY id
        `
      )
    : [];

  const logs = itemIds.length
    ? await queryAll<PickingLogRow>(
        db,
        sql`
          SELECT
            entity_id AS "entityId", from_state AS "fromState", to_state AS "toState",
            actor_id AS "actorId", created_date AS "createdDate"
          FROM transaction_logs
          WHERE entity_type = 'picking_item' AND ${inArray(sql`entity_id`, itemIds)}
          ORDER BY created_date
        `
      )
    : [];

  const byOrder = new Map<
    string,
    {
      id: string;
      orderNo: string;
      status: string;
      shipTo: string | null;
      customerCode: string | null;
      items: unknown[];
      boxes: unknown[];
    }
  >();
  for (const r of rows) {
    let o = byOrder.get(r.orderId);
    if (!o) {
      o = {
        id: r.orderId,
        orderNo: r.orderNo,
        status: r.status,
        shipTo: r.shipTo,
        customerCode: r.customerCode,
        items: [],
        boxes: boxes
          .filter((b) => b.pickingOrderId === r.orderId)
          .map((b) => ({
            id: b.id,
          })),
      };
      byOrder.set(r.orderId, o);
    }
    o.items.push({
      id: r.itemId,
      partNo: r.partNo,
      wclItemNo: r.wclItemNo,
      qty: r.itemQty,
      pickedQty: r.pickedQty,
      allocatedQty: r.allocatedQty,
      allocations: allocations
        .filter((a) => a.pickingItemId === r.itemId)
        .map((a) => ({
          id: a.id,
          qty: a.qty,
          lot: a.inventoryLotId
            ? {
                shelfCode: a.shelfCode,
                shelfWarning: a.shelfWarning,
                boxId: a.lotBoxId,
                dateCode: a.dateCode,
                lotCode: a.lotCode,
                coo: a.coo,
                cow: a.cow,
                brand: a.brand,
              }
            : null,
          receivingInvoiceItemId: a.receivingInvoiceItemId,
          receivingOrderId: a.receivingOrderId,
          boxId: a.boxId,
          outdated: isOutdatedAllocationSource(a.dateCode ?? toCanonicalDateCode(a.recvDateCode, dateCodeFormat())),
        })),
      packages: packages
        .filter((p) => p.pickingItemId === r.itemId)
        .map((p) => ({
          id: p.id,
          qty: p.qty,
          dateCode: p.dateCode,
          lotCode: p.lotCode,
          verified: p.verified,
          shippingBoxId: p.shippingBoxId,
          brand: p.brand,
        })),
      transitionLogs: logs
        .filter((l) => l.entityId === r.itemId)
        .map((l) => ({
          fromState: l.fromState,
          toState: l.toState,
          actorId: l.actorId,
          createdDate: l.createdDate,
        })),
    });
  }

  return c.json({ pickingOrders: [...byOrder.values()] }, 200);
});

// ------------------------------------------------------------------
// POST /receiving-orders/:id/scan — scan-based partial receipt
// ------------------------------------------------------------------

// Parses `raw` through the order's supplier QR template (explicit body fields
// override parsed ones), matches against the order's items, and auto-applies
// the partial receipt on a single match (order pending → provisional_received,
// RECEIVE_TO_DOCK ledger row). The full raw QR string is deduped per order via
// receiving_scan_labels — a repeat of the same label → 409
// label_already_scanned (manual scans with no raw fall back to the part-scoped
// serial). Zero/multiple matches → 409 {message, candidates}.
receivingRoute.post("/receiving-orders/:id/scan", async (c) => {
  const body = await readJson<{
    raw?: string;
    partNo?: string;
    qty?: number;
    dateCode?: string;
    lotCode?: string;
    coo?: string;
    cow?: string;
    ctnNo?: string;
    serialNo?: string;
  }>(c);
  const result = await scanReceivingOrder(db, c.req.param("id"), {
    actorId: actorFrom(c).id,
    raw: body.raw ?? null,
    partNo: body.partNo ?? null,
    qty: body.qty ?? null,
    dateCode: body.dateCode ?? null,
    lotCode: body.lotCode ?? null,
    coo: body.coo ?? null,
    cow: body.cow ?? null,
    ctnNo: body.ctnNo ?? null,
    serialNo: body.serialNo ?? null,
  });
  return c.json(result, 200);
});

// ------------------------------------------------------------------
// Mismatch lifecycle on receiving_invoice_items flat columns
// (?source=cn switches to the CN trio tables — admin issues page)
// ------------------------------------------------------------------

function mismatchSource(c: { req: { query: (name: string) => string | undefined } }): "hk" | "cn" {
  return c.req.query("source") === "cn" ? "cn" : "hk";
}

receivingRoute.get("/receiving-invoice-items/:id/mismatch", async (c) => {
  return c.json(await getReceivingItemMismatch(db, c.req.param("id"), mismatchSource(c)), 200);
});

interface MismatchBody {
  reason?: string;
  mismatchQty?: number | null;
  wrongPartNo?: string | null;
  mismatchText?: string | null;
  note?: string | null;
}

function parseMismatchBody(body: MismatchBody): MismatchBody {
  if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim() === "")) {
    throw new HTTPException(400, { message: "mismatch_reason_required" });
  }
  if (
    body.mismatchQty !== undefined &&
    body.mismatchQty !== null &&
    (!Number.isInteger(body.mismatchQty) || body.mismatchQty < 0)
  ) {
    throw new HTTPException(400, { message: "invalid_mismatch_qty" });
  }
  return body;
}

receivingRoute.post("/receiving-invoice-items/:id/mismatch", async (c) => {
  const body = parseMismatchBody(await readJson<MismatchBody>(c));
  if (body.reason === undefined) throw new HTTPException(400, { message: "mismatch_reason_required" });
  const row = await reportReceivingItemMismatch(db, c.req.param("id"), {
    ...body,
    actorId: actorFrom(c).id,
    reason: body.reason,
    source: mismatchSource(c),
  });
  return c.json(row, 200);
});

receivingRoute.patch("/receiving-invoice-items/:id/mismatch", async (c) => {
  const body = parseMismatchBody(await readJson<MismatchBody>(c));
  const row = await editReceivingItemMismatch(db, c.req.param("id"), {
    ...body,
    actorId: actorFrom(c).id,
    source: mismatchSource(c),
  });
  return c.json(row, 200);
});

receivingRoute.post("/receiving-invoice-items/:id/mismatch/confirm", async (c) => {
  const row = await confirmReceivingItemMismatch(db, c.req.param("id"), actorFrom(c).id, mismatchSource(c));
  return c.json(row, 200);
});

receivingRoute.post("/receiving-invoice-items/:id/mismatch/cancel", async (c) => {
  const row = await cancelReceivingItemMismatch(db, c.req.param("id"), actorFrom(c).id, mismatchSource(c));
  return c.json(row, 200);
});
