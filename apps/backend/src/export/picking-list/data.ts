// Picking-list data assembly (spec
// docs/superpowers/specs/2026-09-21-admin-excel-export-renderer-separation-design.md):
// queries + grouping/merging moved verbatim from
// src/routes/admin/pickingList.ts. Behavior spec:
// docs/superpowers/specs/2026-09-14-admin-picking-list-download-design.md
// (mirrors the receiving shipper, 2026-09-14-admin-receiving-shipper-download-design.md).
// Read-only — no in-request recompute; the detail page has an explicit
// Reallocate action.

import { HTTPException } from "hono/http-exception";
import { inArray, sql } from "drizzle-orm";
import type { AppDb } from "../../db.js";
import { queryAll, queryGet } from "../../db/query.js";
import { partsMasterByWcl } from "../../db/partsMaster.js";
import { brandDateCodeDisplay } from "../../db/brandDateCodeDisplay.js";
import type { PickingListItemOrder } from "../../config.js";
import type { PickingListAlloc, PickingListDocument } from "./model.js";
import { businessDateText, deliveryDateText } from "../../db/dates.js";

interface OrderHeadRow {
  orderId: string;
  orderNo: string;
  poNo: string | null;
  /** picking_orders.picking_order_type — 'vmi' orders have no upstream
   *  Oracle order lines; their per-line Order No prints the Customer PO. */
  orderType: string | null;
  customerCode: string | null;
  deliveryDate: string | null;
  shipTo: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  status: string;
  allocationStatus: string;
  remark: string | null;
}

interface ItemRow {
  id: string;
  partNo: string; // picking_items.part_no — the WCL item no
  mfrPartNo: string | null; // parts master part_no (real manufacturer part no)
  // parts.brand via the deduped parts master — drives the per-brand
  // date-code DISPLAY render on the lot allocations (same chain as the
  // admin/pda screens; display-only, storage stays canonical).
  brand: string | null;
  qty: number;
  allocatedQty: number;
  pickedQty: number;
  lineNumber: number | null;
  orderNo: string | null; // additional_data->>'order_no' (upstream passthrough)
  // Customer refs captured at VMI upload: cust_part_no is the sheet's
  // "Customer Item" cell (column on new orders, additional_data.customerItem
  // passthrough on legacy rows); customer_po is the per-row "Customer PO"
  // cell. The DocPal order-item-refs enrich (custRefs.ts) only fills what
  // these leave null.
  custPartNo: string | null;
  customerPo: string | null;
}

interface AllocRow {
  pickingItemId: string;
  qty: number;
  lotId: string | null;
  shelfCode: string | null;
  boxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  lotOrgId: number | null;
  lotSubInventoryCode: string | null;
  receivingBatchNo: string | null;
}

/** Explicit sort override (query params ?sort=&dir= — the admin detail
 *  page's current TanStack column sort, owner request 2026-12-21): the keys
 *  mirror the admin detail flat table's sortable columns (counts / status /
 *  transfer stay client-side — they are display-derived and not exported).
 *  Ties break part_no, created_date, id so the sheet stays deterministic;
 *  the DB collation applies to text keys (same as the itemOrder=partNo
 *  branch — a JS alphanumeric sort may disagree on punctuation). */
export const PICKING_LIST_SORT_KEYS = [
  "partNo",
  "custPartNo",
  "line",
  "qty",
  "allocatedQty",
  "pickedQty",
] as const;
export type PickingListSortKey = (typeof PICKING_LIST_SORT_KEYS)[number];

export interface PickingListSort {
  key: PickingListSortKey;
  dir: "asc" | "desc";
}

function sortOrderExpr(sort: PickingListSort) {
  const key = sort.key;
  const dir = sort.dir === "desc" ? sql`DESC` : sql`ASC`;
  const tiebreak = sql`pi.part_no ASC, pi.created_date, pi.id`;
  if (key === "partNo") return sql`ORDER BY pi.part_no ${dir}, pi.created_date, pi.id`;
  if (key === "custPartNo") {
    // Same source the admin page's custPartNo accessor reads: the upload
    // column with the legacy additional_data passthrough fallback.
    return sql`ORDER BY COALESCE(pi.cust_part_no, pi.additional_data->>'customerItem') ${dir} NULLS LAST, ${tiebreak}`;
  }
  if (key === "line") return sql`ORDER BY pi.line_number ${dir} NULLS LAST, ${tiebreak}`;
  if (key === "qty") return sql`ORDER BY pi.qty ${dir}, ${tiebreak}`;
  if (key === "allocatedQty") return sql`ORDER BY pi.allocated_qty ${dir}, ${tiebreak}`;
  return sql`ORDER BY pi.picked_qty ${dir}, ${tiebreak}`;
}

/** itemOrder "partNo" orders the items like the admin detail flat view:
 *  ORDER BY part_no (the DB's collation — a JS localeCompare disagrees with
 *  it on punctuation like KOA+ vs KOA/, CR-080 follow-up 2026-12-03);
 *  "line" (default) keeps the created_date entry order. An explicit sort
 *  (the admin page's current column sort, passed through the export
 *  endpoints) wins over itemOrder. */
export async function loadPickingListDocument(
  db: AppDb,
  id: string,
  opts: { itemOrder?: PickingListItemOrder; sort?: PickingListSort } = {}
): Promise<PickingListDocument> {
  const head = await queryGet<OrderHeadRow>(
    db,
    sql`
      SELECT
        po.id AS "orderId",
        po.order_no AS "orderNo",
        po.po_no AS "poNo",
        po.picking_order_type AS "orderType",
        po.customer_code AS "customerCode",
        -- VMI (and any other order type) without a delivery date prints the
        -- order created date instead — the header column must not be blank.
        -- delivery_date is stored HK wall-clock (deliveryDateText) while
        -- created_date is a real UTC instant (businessDateText), so each
        -- branch renders with its own convention.
        COALESCE(
          ${deliveryDateText(sql`po.delivery_date`)},
          ${businessDateText(sql`po.created_date`)}
        ) AS "deliveryDate",
        po.ship_to AS "shipTo",
        po.org_id AS "orgId",
        po.sub_inventory_code AS "subInventoryCode",
        po.status,
        po.allocation_status AS "allocationStatus",
        po.remark
      FROM picking_orders po
      WHERE po.id = ${id}
    `
  );
  if (!head) throw new HTTPException(404, { message: "picking_order_not_found" });

  const items = await queryAll<ItemRow>(
    db,
    sql`
      SELECT
        pi.id, pi.part_no AS "partNo",
        pm.part_no AS "mfrPartNo",
        pm.brand AS "brand",
        pi.qty, pi.allocated_qty AS "allocatedQty", pi.picked_qty AS "pickedQty",
        pi.line_number AS "lineNumber",
        pi.additional_data->>'order_no' AS "orderNo",
        COALESCE(pi.cust_part_no, pi.additional_data->>'customerItem') AS "custPartNo",
        pi.additional_data->>'customer_po' AS "customerPo"
      FROM picking_items pi
      -- picking_items.part_no IS the wcl_item_no; the manufacturer's part_no
      -- comes from the deduplicated parts master (one row per wcl_item_no —
      -- upstream-synced remotes may carry duplicate parts rows). LEFT so a
      -- part missing from parts is still listed.
      LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = pi.part_no
      WHERE pi.picking_order_id = ${id}
      ${opts.sort
        ? sortOrderExpr(opts.sort)
        : opts.itemOrder === "partNo"
          ? sql`ORDER BY pi.part_no ASC, pi.created_date, pi.id`
          : sql`ORDER BY pi.created_date, pi.id`}
    `
  );
  const itemIds = items.map((i) => i.id);

  const allocations = itemIds.length
    ? await queryAll<AllocRow>(
        db,
        sql`
          SELECT
            a.picking_item_id AS "pickingItemId", a.qty,
            il.id AS "lotId",
            il.shelf_code AS "shelfCode", il.box_id AS "boxId",
            il.date_code AS "dateCode", il.lot_code AS "lotCode",
            il.coo, il.cow,
            il.org_id AS "lotOrgId", il.sub_inventory_code AS "lotSubInventoryCode",
            COALESCE(ro_direct.batch_no, ro_item.batch_no) AS "receivingBatchNo"
          FROM allocations a
          LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
          LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
          LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          LEFT JOIN receiving_orders ro_item ON ro_item.id = ri.receiving_order_id
          LEFT JOIN receiving_orders ro_direct ON ro_direct.id = a.receiving_order_id
          WHERE ${inArray(sql`a.picking_item_id`, itemIds)} AND a.qty > 0
          ORDER BY a.picking_item_id, il.shelf_code NULLS LAST, il.box_id NULLS LAST, a.created_date, a.id
        `
      )
    : [];

  const allocsByItem = new Map<string, AllocRow[]>();
  for (const a of allocations) {
    const list = allocsByItem.get(a.pickingItemId) ?? [];
    list.push(a);
    allocsByItem.set(a.pickingItemId, list);
  }

  // Merge items sharing a part number into one block (first-seen order):
  // summed qty columns, allocation rows from all lines concatenated.
  const groups: { partNo: string; qty: number; allocatedQty: number; pickedQty: number; items: ItemRow[] }[] = [];
  const groupByPart = new Map<string, (typeof groups)[number]>();
  for (const item of items) {
    let g = groupByPart.get(item.partNo);
    if (!g) {
      g = { partNo: item.partNo, qty: 0, allocatedQty: 0, pickedQty: 0, items: [] };
      groupByPart.set(item.partNo, g);
      groups.push(g);
    }
    g.qty += item.qty;
    g.allocatedQty += item.allocatedQty;
    g.pickedQty += item.pickedQty;
    g.items.push(item);
  }

  // Within a part block, allocations from the same location + date code +
  // COO merge into one row with a summed qty (same rule as the admin
  // grouped items view): lot sources keyed by shelf+box/dateCode/coo,
  // receiving sources by receiving order + carton + date code.
  function allocKey(a: AllocRow): string {
    if (a.lotId) {
      return ["lot", a.shelfCode ?? "", a.boxId ?? "", a.dateCode ?? "", a.coo ?? ""].join("|");
    }
    return ["rec", a.receivingBatchNo ?? "", a.boxId ?? "", a.dateCode ?? ""].join("|");
  }
  function mergeAllocs(list: AllocRow[]): AllocRow[] {
    const merged = new Map<string, AllocRow>();
    for (const a of list) {
      const key = allocKey(a);
      const existing = merged.get(key);
      if (existing) existing.qty += a.qty;
      else merged.set(key, { ...a });
    }
    return [...merged.values()];
  }

  function toAlloc(a: AllocRow, brand: string | null): PickingListAlloc {
    return a.lotId
      ? {
          kind: "lot",
          shelfCode: a.shelfCode,
          boxId: a.boxId,
          // Display-only render (2026-12-19): the sheet is printed for the
          // warehouse staff, so the Date Code column follows the same
          // per-brand display chain as the admin/pda screens instead of the
          // raw canonical YYWW. Merging/sorting above stay canonical.
          dateCode: brandDateCodeDisplay(a.dateCode, brand),
          lotCode: a.lotCode,
          coo: a.coo,
          cow: a.cow,
          orgId: a.lotOrgId,
          subInventoryCode: a.lotSubInventoryCode,
          qty: a.qty,
        }
      : { kind: "receiving", receivingBatchNo: a.receivingBatchNo, qty: a.qty };
  }

  return {
    head: { ...head },
    generatedAt: new Date().toISOString(),
    groups: groups.map((group) => ({
      partNo: group.partNo,
      mfrPartNo: group.items[0]!.mfrPartNo,
      // The group's brand — the first item's parts-master brand (all items
      // of a merged block share the wcl_item_no, so the brand is common).
      brand: group.items[0]!.brand,
      qty: group.qty,
      allocatedQty: group.allocatedQty,
      pickedQty: group.pickedQty,
      allocs: mergeAllocs(group.items.flatMap((item) => allocsByItem.get(item.id) ?? [])).map((a) => toAlloc(a, group.items[0]!.brand)),
      // Per-line rows keep their own order_no / line_number and their own
      // merged allocation rows — the SZ layout prints these instead of the
      // merged group block.
      lines: group.items.map((item) => ({
        // VMI orders have no real (upstream Oracle) order no — the Order No
        // column stays blank; their Customer PO prints in the Cust PO No
        // column instead (per-row additional_data.customer_po, falling back
        // to the order-level po_no on legacy rows created before per-row
        // capture). Other types keep the additional_data passthrough.
        orderNo: head.orderType === "vmi" ? null : item.orderNo,
        lineNumber: item.lineNumber,
        mfrPartNo: item.mfrPartNo,
        // Upload-sourced refs pre-fill the columns; route-level
        // enrichCustRefs (SZ layout) fills only what is left null.
        custPoNo: item.customerPo ?? (head.orderType === "vmi" ? head.poNo : null),
        custPartNo: item.custPartNo,
        qty: item.qty,
        allocatedQty: item.allocatedQty,
        pickedQty: item.pickedQty,
        allocs: mergeAllocs(allocsByItem.get(item.id) ?? []).map((a) => toAlloc(a, item.brand)),
      })),
    })),
  };
}
