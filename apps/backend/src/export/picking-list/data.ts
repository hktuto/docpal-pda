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
import type { PickingListItemOrder } from "../../config.js";
import type { PickingListAlloc, PickingListDocument } from "./model.js";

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
  qty: number;
  allocatedQty: number;
  pickedQty: number;
  lineNumber: number | null;
  orderNo: string | null; // additional_data->>'order_no' (upstream passthrough)
  createdDate: string; // row ordering anchor (same tiebreaks as the SQL)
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

/** itemOrder "partNo" reorders the items to the admin detail flat view's
 *  order (part_no, created_date, id — spec
 *  2026-12-15-sz-picking-per-line-and-picking-list-options-design.md);
 *  "line" (default) keeps the SQL's created_date order. */
export async function loadPickingListDocument(
  db: AppDb,
  id: string,
  opts: { itemOrder?: PickingListItemOrder } = {}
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
        COALESCE(po.delivery_date, po.created_date)::date::text AS "deliveryDate",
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
        pi.qty, pi.allocated_qty AS "allocatedQty", pi.picked_qty AS "pickedQty",
        pi.line_number AS "lineNumber",
        pi.additional_data->>'order_no' AS "orderNo",
        pi.created_date::text AS "createdDate"
      FROM picking_items pi
      -- picking_items.part_no IS the wcl_item_no; the manufacturer's part_no
      -- comes from the deduplicated parts master (one row per wcl_item_no —
      -- upstream-synced remotes may carry duplicate parts rows). LEFT so a
      -- part missing from parts is still listed.
      LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = pi.part_no
      WHERE pi.picking_order_id = ${id}
      ORDER BY pi.created_date, pi.id
    `
  );
  if (opts.itemOrder === "partNo") {
    items.sort(
      (a, b) =>
        a.partNo.localeCompare(b.partNo) ||
        a.createdDate.localeCompare(b.createdDate) ||
        a.id.localeCompare(b.id)
    );
  }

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

  function toAlloc(a: AllocRow): PickingListAlloc {
    return a.lotId
      ? {
          kind: "lot",
          shelfCode: a.shelfCode,
          boxId: a.boxId,
          dateCode: a.dateCode,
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
      qty: group.qty,
      allocatedQty: group.allocatedQty,
      pickedQty: group.pickedQty,
      allocs: mergeAllocs(group.items.flatMap((item) => allocsByItem.get(item.id) ?? [])).map(toAlloc),
      // Per-line rows keep their own order_no / line_number and their own
      // merged allocation rows — the SZ layout prints these instead of the
      // merged group block.
      lines: group.items.map((item) => ({
        orderNo:
          head.orderType === "vmi"
            ? head.poNo // VMI: the per-line order no is the Customer PO
            : item.orderNo,
        lineNumber: item.lineNumber,
        mfrPartNo: item.mfrPartNo,
        custPoNo: null, // filled by route-level enrichCustRefs (SZ layout)
        custPartNo: null,
        qty: item.qty,
        allocatedQty: item.allocatedQty,
        pickedQty: item.pickedQty,
        allocs: mergeAllocs(allocsByItem.get(item.id) ?? []).map(toAlloc),
      })),
    })),
  };
}
