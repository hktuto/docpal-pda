// Shipper data assembly (spec
// docs/superpowers/specs/2026-09-21-admin-excel-export-renderer-separation-design.md):
// queries + grouping/merging moved verbatim from
// src/routes/admin/receivingShipper.ts. Behavior specs:
// docs/superpowers/specs/2026-09-14-admin-receiving-shipper-download-design.md
// + 2026-09-16-admin-receiving-shipper-related-allocated-design.md
// (supersedes 2026-09-07-admin-receiving-picking-list-design.md).
// Two modes (both read-only — re-allocation lives on
// POST /admin/receiving-orders/:id/reallocate):
//   default (?mode omitted): LIVE shipper for an in-hand order — slots come
//     from the current `allocations` table.
//   ?mode=finished: for a completed (`clear`) order — same layout, but slots
//     come from `picking_packages` (what was actually packed), because live
//     allocations are consumed/emptied once picking finishes.
// Split by location (spec
// docs/superpowers/specs/2026-09-21-shipper-split-by-location-design.md,
// grouped by share group per
// docs/superpowers/specs/2026-09-30-shipper-group-by-share-group-design.md):
// loadShipperDocuments returns one ShipperDocument per section of the order's
// items — items whose (org_id, sub_inventory_code) belongs to a
// sub_inventory_share_members group merge into one section keyed by the
// share_group string (mirroring allocate.ts), the section keeping the
// representative member's pair for naming/ordering; slot attribution for
// whole-order/package/related slots uses the picking order's pair, widened to
// share-group equivalence.

import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../../db.js";
import { queryAll, queryGet } from "../../db/query.js";
import type { ShipperDocument, ShipperGroup, ShipperSlot } from "./model.js";
import { businessDateText } from "../../db/dates.js";
import { loadTransferReservationSegments } from "../../db/transferReservationDisplay.js";
import { partsMasterByWcl } from "../../db/partsMaster.js";
import { brandDateCodeDisplay } from "../../db/brandDateCodeDisplay.js";

interface OrderHeadRow {
  orderId: string;
  batchNo: string;
  status: string;
  /** Date-only YYYY-MM-DD (delivery_date holds a UTC wall-clock timestamp;
   *  the select renders ::date::text so the sheet shows the calendar date). */
  deliveryDate: string | null;
  supplierCode: string | null;
  supplierName: string | null;
  totalCtn: number | null;
  /** org_id of the order's FIRST receiving_invoice (created_date, id order
   *  — owner decision 2026-12-23: the invoice carries the shipper's issuing
   *  office, not the receiving_orders row) + that org's office_code
   *  (nullable — synced org_info rows may leave it empty). */
  orgId: number | null;
  orgCode: string | null;
}

interface ItemRow {
  id: string;
  invoiceNo: string;
  drawingNo: string | null;
  poNo: string | null;
  poLine: string | null;
  partKey: string;
  partNo: string;
  wclItemNo: string | null;
  ctnNo: string | null;
  receivedQty: number;
  orgId: number | null;
  subInventoryCode: string | null;
  /** parts.brand via the item's part key (COALESCE(wcl_item_no, part_no)) —
   *  null when no parts master row matches (test-only/ad-hoc parts). */
  brand: string | null;
}

interface AllocRow {
  itemId: string | null;
  demandPartNo: string | null;
  partKey: string | null;
  orderId: string;
  orderNo: string;
  poNo: string | null;
  prioritySeq: number;
  customerCode: string | null;
  customerLabel: string | null;
  qty: number;
  // Picking order's stock partition — only selected where section attribution
  // needs it (whole-order / package slots); absent on item-level rows.
  orgId?: number | null;
  subInventoryCode?: string | null;
}

interface RelatedAllocRow {
  demandPartNo: string;
  qty: number;
  // The source LOT's own stock partition + shelf/date (shelf-stock sources
  // only — receiving/dock allocations are excluded by the lot join).
  orgId: number | null;
  subInventoryCode: string | null;
  shelfCode: string | null;
  dateCode: string | null;
}

function ymd(d: Date | string | null): string {
  if (!d) return "";
  // Date params come from JSON round-trips; timestamps parse as UTC (see
  // db/client.ts), so toISOString keeps the calendar day for both shapes.
  const iso = d instanceof Date ? d.toISOString() : d;
  return iso.slice(0, 10);
}

interface ShipperData {
  head: OrderHeadRow;
  items: ItemRow[];
  itemAllocs: AllocRow[];
  orderAllocs: AllocRow[];
  packageAllocs: AllocRow[];
  relatedAllocs: RelatedAllocRow[];
}

async function loadShipperData(db: AppDb, id: string, finished: boolean): Promise<ShipperData> {
  const head = await queryGet<OrderHeadRow>(
    db,
    sql`
      SELECT
        ro.id AS "orderId",
        ro.batch_no AS "batchNo",
        ro.status,
        ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate",
        ro.supplier_code AS "supplierCode",
        s.name AS "supplierName",
        (SELECT SUM(ri.total_ctn)::int FROM receiving_invoices ri WHERE ri.receiving_order_id = ro.id) AS "totalCtn",
        -- Head org = the FIRST invoice's org (owner 2026-12-23): id is a
        -- time-ordered UUID v7, so (created_date, id) picks the earliest
        -- invoice deterministically even when rows share a timestamp.
        (SELECT ri2.org_id FROM receiving_invoices ri2
         WHERE ri2.receiving_order_id = ro.id
         ORDER BY ri2.created_date, ri2.id LIMIT 1) AS "orgId",
        -- office_code of that same first-invoice org (independent subquery so
        -- an org whose org_info row lacks office_code does not skip to the
        -- NEXT invoice's org).
        (SELECT oi.office_code FROM org_info oi
         WHERE oi.org_id = (SELECT ri3.org_id FROM receiving_invoices ri3
                            WHERE ri3.receiving_order_id = ro.id
                            ORDER BY ri3.created_date, ri3.id LIMIT 1)
           AND oi.office_code IS NOT NULL LIMIT 1) AS "orgCode"
      FROM receiving_orders ro
      LEFT JOIN suppliers s ON s.code = ro.supplier_code
      WHERE ro.id = ${id}
    `
  );
  if (!head) throw new HTTPException(404, { message: "receiving_order_not_found" });

  const items = await queryAll<ItemRow>(
    db,
    sql`
      SELECT
        rii.id,
        ri.invoice_no AS "invoiceNo",
        rii.additional_data->>'drawing_no' AS "drawingNo",
        rii.po_no AS "poNo",
        rii.po_line AS "poLine",
        COALESCE(rii.wcl_item_no, rii.part_no) AS "partKey",
        rii.part_no AS "partNo",
        rii.wcl_item_no AS "wclItemNo",
        rii.ctn_no AS "ctnNo",
        rii.received_qty AS "receivedQty",
        rii.org_id AS "orgId",
        rii.sub_inventory_code AS "subInventoryCode",
        COALESCE(pbw.brand, pbn.brand) AS "brand"
      FROM receiving_invoice_items rii
      JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
      -- Brand via the part key (allocate.ts COALESCE rule): the wcl match
      -- through the deduped parts master when the item carries wcl_item_no,
      -- else one deterministic parts row by part_no (part_no is NOT unique;
      -- observed duplicates carry identical brand, so MIN/LIMIT 1 is safe).
      LEFT JOIN LATERAL (
        SELECT pm.brand FROM ${partsMasterByWcl} pm WHERE pm.wcl_item_no = rii.wcl_item_no
      ) pbw ON rii.wcl_item_no IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT p.brand FROM parts p WHERE p.part_no = rii.part_no ORDER BY p.id LIMIT 1
      ) pbn ON rii.wcl_item_no IS NULL
      WHERE ri.receiving_order_id = ${id}
      ORDER BY COALESCE(rii.wcl_item_no, rii.part_no), rii.po_no, rii.po_line, rii.ctn_no, rii.id
    `
  );

  // Slot sources differ by mode:
  //   live     → itemAllocs (per-carton) + orderAllocs (whole-order, no ctn)
  //   finished → packageAllocs (per part GROUP per order, from actual packages)
  let itemAllocs: AllocRow[] = [];
  let orderAllocs: AllocRow[] = [];
  let packageAllocs: AllocRow[] = [];
  let relatedAllocs: RelatedAllocRow[] = [];

  if (finished) {
    // Actual picked qtys traced back to this order's invoice items:
    //   - direct dock picks: pp.source_type='receiving_invoice_item'
    //   - put-away picks: pp.source_type='inventory_lot' via
    //     inventory_lot_sources. A lot maps to ONE part key here
    //     (MIN over its sources from this order) so multi-source lots never
    //     double-count a package; cross-part-key lots land on one key.
    packageAllocs = await queryAll<AllocRow>(
      db,
      sql`
        WITH src AS (
          SELECT
            COALESCE(dir."partKey", lotsrc."partKey") AS "partKey",
            pp.id AS package_id, pp.qty, pp.picking_item_id
          FROM picking_packages pp
          LEFT JOIN (
            SELECT rii.id AS item_id, COALESCE(rii.wcl_item_no, rii.part_no) AS "partKey"
            FROM receiving_invoice_items rii
            JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            WHERE ri.receiving_order_id = ${id}
          ) dir ON pp.source_type = 'receiving_invoice_item' AND pp.source_id = dir.item_id
          LEFT JOIN (
            SELECT ils.inventory_lot_id AS lot_id,
                   MIN(COALESCE(rii.wcl_item_no, rii.part_no)) AS "partKey"
            FROM inventory_lot_sources ils
            JOIN receiving_invoice_items rii ON rii.id = ils.receiving_invoice_item_id
            JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            WHERE ri.receiving_order_id = ${id}
            GROUP BY ils.inventory_lot_id
          ) lotsrc ON pp.source_type = 'inventory_lot' AND pp.source_id = lotsrc.lot_id
        )
        SELECT
          NULL AS "itemId",
          NULL AS "demandPartNo",
          src."partKey",
          po.id AS "orderId", po.order_no AS "orderNo", po.po_no AS "poNo",
          po.priority_seq AS "prioritySeq",
          po.customer_code AS "customerCode", cp.label AS "customerLabel",
          po.org_id AS "orgId", po.sub_inventory_code AS "subInventoryCode",
          SUM(src.qty)::int AS qty
        FROM src
        JOIN picking_items pi ON pi.id = src.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        LEFT JOIN customer_profiles cp ON cp.customers ? po.customer_code
        WHERE src."partKey" IS NOT NULL
        GROUP BY src."partKey", po.id, po.order_no, po.po_no, po.priority_seq, po.customer_code, cp.label, po.org_id, po.sub_inventory_code
      `
    );
  } else {
    // Item-level allocations (receiving line carries ctn_no → boxed source).
    itemAllocs = await queryAll<AllocRow>(
      db,
      sql`
        SELECT
          a.receiving_invoice_item_id AS "itemId",
          NULL AS "demandPartNo",
          NULL AS "partKey",
          po.id AS "orderId", po.order_no AS "orderNo", po.po_no AS "poNo",
          po.priority_seq AS "prioritySeq",
          po.customer_code AS "customerCode", cp.label AS "customerLabel",
          SUM(a.qty)::int AS qty
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        LEFT JOIN customer_profiles cp ON cp.customers ? po.customer_code
        JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${id}
        GROUP BY a.receiving_invoice_item_id, po.id, po.order_no, po.po_no, po.priority_seq, po.customer_code, cp.label
      `
    );

    // Order-level allocations (receiving line without ctn_no → whole-order
    // source, allocate.ts:53-55). Matched back to a part group in JS via the
    // allocate.ts part-key rule (demand part_no = source part_no OR wcl_item_no).
    orderAllocs = await queryAll<AllocRow>(
      db,
      sql`
        SELECT
          NULL AS "itemId",
          pi.part_no AS "demandPartNo",
          NULL AS "partKey",
          po.id AS "orderId", po.order_no AS "orderNo", po.po_no AS "poNo",
          po.priority_seq AS "prioritySeq",
          po.customer_code AS "customerCode", cp.label AS "customerLabel",
          po.org_id AS "orgId", po.sub_inventory_code AS "subInventoryCode",
          SUM(a.qty)::int AS qty
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        LEFT JOIN customer_profiles cp ON cp.customers ? po.customer_code
        WHERE a.receiving_order_id = ${id} AND a.receiving_invoice_item_id IS NULL
        GROUP BY pi.part_no, po.id, po.order_no, po.po_no, po.priority_seq, po.customer_code, cp.label, po.org_id, po.sub_inventory_code
      `
    );

    // Internal-transfer reservations sourced from this order (owner display
    // spec 2026-12-17): diverted to a picking order → slot under the PICKING
    // order's number (merges with that order's direct slots, same column);
    // pure reservation → slot under the TRANSFER order's own number. Item
    // rows follow their carton line; dock rows trace by the transfer item's
    // part and are section-attributed by the diverting picking order's pair
    // (or the transfer's from_ pair when standalone).
    const orderItemIds = new Set(items.map((i) => i.id));
    const itemItSlots = new Map<string, AllocRow>();
    const orderItSlots = new Map<string, AllocRow>();
    for (const seg of await loadTransferReservationSegments(db, id)) {
      const itemLevel = seg.ita.receivingInvoiceItemId !== null && orderItemIds.has(seg.ita.receivingInvoiceItemId);
      const orderLevel = seg.ita.receivingInvoiceItemId === null && seg.ita.receivingOrderId === id;
      if (!itemLevel && !orderLevel) continue;
      const orderKey = seg.divert?.pickingOrderId ?? seg.ita.transferOrderId;
      const row: AllocRow = {
        itemId: itemLevel ? seg.ita.receivingInvoiceItemId : null,
        demandPartNo: orderLevel ? seg.ita.partNo : null,
        partKey: null,
        orderId: orderKey,
        orderNo: seg.divert?.pickingOrderNo ?? seg.ita.transferOrderNo,
        poNo: null,
        prioritySeq: seg.divert?.pickingPrioritySeq ?? seg.ita.transferPrioritySeq,
        customerCode: seg.divert?.customerCode ?? null,
        // Diverted slots carry the picking order's customer; pure transfer
        // reservations carry the transfer order's own customer_name (owner
        // feedback 2026-12-18 — the slot previously fell back to the order
        // number on both customer and order-ref rows).
        customerLabel: (seg.divert ? seg.divert.customerLabel : seg.ita.transferCustomerName) ?? null,
        orgId: seg.divert?.pickingOrgId ?? seg.ita.transferFromOrgId,
        subInventoryCode: seg.divert?.pickingSubInventoryCode ?? seg.ita.transferFromSubInventoryCode,
        qty: seg.qty,
      };
      const slots = itemLevel ? itemItSlots : orderItSlots;
      const mergeKey = itemLevel ? `${row.itemId}|${orderKey}` : `${row.demandPartNo}|${orderKey}`;
      const existing = slots.get(mergeKey);
      if (existing) existing.qty += row.qty;
      else slots.set(mergeKey, row);
    }
    itemAllocs.push(...itemItSlots.values());
    orderAllocs.push(...orderItSlots.values());

    // Related-order allocated qty per demand part (spec 2026-09-16, refined by
    // 2026-09-21-shipper-split-by-location-design.md): the group header cell
    // shows how much of each part is already allocated to the picking orders
    // this receiving order feeds, from SHELF STOCK only — receiving/dock
    // sources are excluded (the lot join), which also covers the own-order
    // exclusion (its carton / whole-order slots are already the block's
    // columns). Lots stay even when lot-traced to this batch via
    // inventory_lot_sources (once shelved they are stock). Section
    // attribution uses the LOT's own (org_id, sub_inventory_code). Matched
    // back to a part group via the allocate.ts part-key rule.
    relatedAllocs = await queryAll<RelatedAllocRow>(
      db,
      sql`
        WITH related_orders AS (
          SELECT DISTINCT pi.picking_order_id AS order_id
          FROM allocations a
          JOIN picking_items pi ON pi.id = a.picking_item_id
          LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
          LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE a.receiving_order_id = ${id} OR ri.receiving_order_id = ${id}
        )
        SELECT pi.part_no AS "demandPartNo", SUM(a.qty)::int AS qty,
          il.org_id AS "orgId", il.sub_inventory_code AS "subInventoryCode",
          il.shelf_code AS "shelfCode", il.date_code AS "dateCode"
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN related_orders ro ON ro.order_id = pi.picking_order_id
        JOIN inventory_lots il ON il.id = a.inventory_lot_id
        GROUP BY pi.part_no, il.org_id, il.sub_inventory_code, il.shelf_code, il.date_code
      `
    );
  }

  return { head, items, itemAllocs, orderAllocs, packageAllocs, relatedAllocs };
}

// Shipper block layout: allocation columns are PER-BLOCK slots, not a
// global column per picking order (each receipt's order set differs, so
// global columns would sprawl). Every part group prints as one block:
//   one row per carton: `invoice_no ctn_no` | part | qty
//   live mode: each allocation gets its own column with the qty on its
//   carton's row (order ref above, customer two above); finished mode:
//   the slot rows overlay the block's last three rows
// Slot count = the widest block's merged slot count.
// `[brand]-[sub_inventory]` tag printed at the end of every item row (owner
// feedback 2026-12-23, supersedes the 2026-12-18 `[brand]-[orgId(office)]`
// form). The sub-inventory part comes from a FIXED po_no prefix map (owner
// follow-up 2026-12-23: NOT the flow-config receivingSubInventoryRules the
// confirm-arrival stamping uses): two-digit po_no prefixes, first match
// wins. Missing pieces drop out: only brand → `[brand]`, only sub-inv →
// `[sub-inv]`, neither → empty string.
function brandOrgTag(
  brand: string | null,
  subInventoryCode: string | null
): string {
  if (brand && subInventoryCode) return `${brand}-${subInventoryCode}`;
  return brand ?? subInventoryCode ?? "";
}

// po_no prefix → sub-inventory short code for the row-end tag (owner
// 2026-12-23). Two-digit prefixes are enough (317… → SZ via "31", 327… → GZ
// via "32"); po_no outside the table (HWN/ZTE-style suffixes, or empty)
// yields no sub-inventory part.
const PO_PREFIX_SUB_INVENTORY: [prefix: string, sub: string][] = [
  ["31", "SZ"],
  ["32", "GZ"],
  ["33", "SH"],
  ["34", "BJ"],
  ["11", "HK"],
];

function poPrefixSubInventory(poNo: string | null): string | null {
  if (!poNo) return null;
  for (const [prefix, sub] of PO_PREFIX_SUB_INVENTORY) {
    if (poNo.startsWith(prefix)) return sub;
  }
  return null;
}

function buildShipperDocument(
  head: OrderHeadRow,
  finished: boolean,
  items: ItemRow[],
  itemAllocs: AllocRow[],
  orderAllocs: AllocRow[],
  packageAllocs: AllocRow[],
  relatedAllocs: RelatedAllocRow[]
): ShipperDocument {
  interface SlotAlloc {
    orderId: string; // picking_orders.id — column identity (order_no is NOT unique)
    customer: string; // customer name (fallback code / order_no)
    orderRef: string; // order_no (fallback po_no)
    qty: number;
    prioritySeq: number;
    orderNo: string;
  }

  function toSlot(a: AllocRow): SlotAlloc {
    return {
      orderId: a.orderId,
      customer: a.customerLabel ?? a.customerCode ?? a.orderNo,
      orderRef: a.orderNo || (a.poNo ?? ""),
      qty: a.qty,
      prioritySeq: a.prioritySeq,
      orderNo: a.orderNo,
    };
  }

  const bySlotOrder = (x: SlotAlloc, y: SlotAlloc) =>
    x.prioritySeq - y.prioritySeq || x.orderNo.localeCompare(y.orderNo);

  const allocsByItem = new Map<string, SlotAlloc[]>();
  for (const a of itemAllocs) {
    const list = allocsByItem.get(a.itemId!) ?? [];
    list.push(toSlot(a));
    allocsByItem.set(a.itemId!, list);
  }
  for (const list of allocsByItem.values()) list.sort(bySlotOrder);

  // Finished mode: actuals aggregated per part group (not pinnable to a
  // carton row once stock moved through put-away lots).
  const packageSlotsByPartKey = new Map<string, SlotAlloc[]>();
  for (const a of packageAllocs) {
    const list = packageSlotsByPartKey.get(a.partKey!) ?? [];
    list.push(toSlot(a));
    packageSlotsByPartKey.set(a.partKey!, list);
  }
  for (const list of packageSlotsByPartKey.values()) list.sort(bySlotOrder);

  // Group items by part, preserving the query's ordering.
  const groups: { partKey: string; items: ItemRow[]; orderAllocs: SlotAlloc[] }[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.partKey === item.partKey) last.items.push(item);
    else groups.push({ partKey: item.partKey, items: [item], orderAllocs: [] });
  }
  // Whole-order (no ctn_no) allocations attach to their part group via the
  // allocate.ts part-key rule (demand part_no = source part_no OR wcl_item_no).
  for (const group of groups) {
    const byOrder = new Map<string, SlotAlloc>();
    for (const a of orderAllocs) {
      if (!group.items.some((i) => i.partNo === a.demandPartNo || i.wclItemNo === a.demandPartNo)) continue;
      const slot = byOrder.get(a.orderId);
      if (slot) slot.qty += a.qty;
      else byOrder.set(a.orderId, toSlot(a));
    }
    group.orderAllocs = [...byOrder.values()].sort(bySlotOrder);
  }

  // Related-order allocated qty per part group (same part-key rule as the
  // whole-order slot matching above), broken down by source lot
  // (shelf/date — spec 2026-09-21-shipper-split-by-location-design.md):
  // summed per (shelf, date_code), sorted qty desc then shelf then
  // date_code. Live mode only — finished mode has no group header cell.
  // The date code renders through the per-brand display chain (2026-12-19:
  // same as the picking list — the header is printed for the warehouse
  // staff, not the raw canonical YYWW); sorting stays canonical.
  const relatedSourcesByGroup = new Map<string, { qty: number; shelfCode: string | null; dateCode: string | null }[]>();
  for (const group of groups) {
    const brand = group.items[0]?.brand ?? null;
    const byLocation = new Map<string, { qty: number; shelfCode: string | null; dateCode: string | null }>();
    for (const r of relatedAllocs) {
      if (!group.items.some((i) => i.partNo === r.demandPartNo || i.wclItemNo === r.demandPartNo)) continue;
      const key = `${r.shelfCode ?? ""}::${r.dateCode ?? ""}`;
      const entry = byLocation.get(key);
      if (entry) entry.qty += r.qty;
      else byLocation.set(key, { qty: r.qty, shelfCode: r.shelfCode, dateCode: brandDateCodeDisplay(r.dateCode, brand) });
    }
    relatedSourcesByGroup.set(
      group.partKey,
      [...byLocation.values()].sort(
        (a, b) =>
          b.qty - a.qty ||
          (a.shelfCode ?? "").localeCompare(b.shelfCode ?? "") ||
          (a.dateCode ?? "").localeCompare(b.dateCode ?? "")
      )
    );
  }

  // Slot count = the widest block's slot count. Live mode: cartons of the
  // same part merge into one block, so a group's slots are the SUM of its
  // items' allocations (or the order-level slot count). Finished mode: the
  // group-level package slots.
  let slotCount = 0;
  for (const group of groups) {
    if (finished) {
      slotCount = Math.max(slotCount, packageSlotsByPartKey.get(group.partKey)?.length ?? 0);
    } else {
      slotCount = Math.max(slotCount, group.orderAllocs.length);
      // Live per-carton slots share one column per distinct picking order.
      const orderIds = new Set<string>();
      for (const item of group.items) {
        for (const s of allocsByItem.get(item.id) ?? []) orderIds.add(s.orderId);
      }
      slotCount = Math.max(slotCount, orderIds.size);
    }
  }

  return {
    mode: finished ? "finished" : "live",
    head: {
      orderId: head.orderId,
      batchNo: head.batchNo,
      supplierCode: head.supplierCode,
      supplierName: head.supplierName,
      deliveryDate: ymd(head.deliveryDate),
      totalCtn: head.totalCtn,
      orgId: head.orgId,
      orgCode: head.orgCode,
    },
    slotCount,
    groups: groups.map((group) => {
      const totalQty = group.items.reduce((s, i) => s + i.receivedQty, 0);

      const blockItems: ShipperGroup["blockItems"] = [];
      let mergedSlots: SlotAlloc[];
      let allocatedTotal: number;

      if (finished) {
        mergedSlots = packageSlotsByPartKey.get(group.partKey) ?? [];
        allocatedTotal = mergedSlots.reduce((s, a) => s + a.qty, 0);
      } else {
        allocatedTotal =
          group.items.reduce(
            (s, i) => s + (allocsByItem.get(i.id) ?? []).reduce((t, a) => t + a.qty, 0),
            0
          ) + group.orderAllocs.reduce((s, a) => s + a.qty, 0);

        mergedSlots = [];
        for (const item of group.items) {
          mergedSlots.push(...(allocsByItem.get(item.id) ?? []));
        }
      }

      for (const item of group.items) {
        blockItems.push({
          invoiceNo: item.invoiceNo,
          drawingNo: item.drawingNo,
          ctnNo: item.ctnNo,
          qty: item.receivedQty,
          brandOrg: brandOrgTag(
            item.brand,
            // Fixed po_no prefix map (owner 2026-12-23) — org-independent.
            poPrefixSubInventory(item.poNo)
          ),
          slots: finished ? [] : allocsByItem.get(item.id) ?? [],
        });
      }

      const slots: ShipperSlot[] = mergedSlots;
      return {
        partKey: group.partKey,
        blockItems,
        slots,
        relatedSources: finished ? [] : relatedSourcesByGroup.get(group.partKey) ?? [],
        totalQty,
        allocatedTotal,
        orderLevel: !finished && group.orderAllocs.length > 0 ? { slots: group.orderAllocs } : null,
      };
    }),
  };
}

export async function loadShipperDocument(
  db: AppDb,
  id: string,
  { finished }: { finished: boolean }
): Promise<ShipperDocument> {
  const d = await loadShipperData(db, id, finished);
  return buildShipperDocument(
    d.head,
    finished,
    d.items,
    d.itemAllocs,
    d.orderAllocs,
    d.packageAllocs,
    d.relatedAllocs
  );
}

export interface ShipperSectionDocument {
  section: { orgId: number | null; subInventoryCode: string | null };
  doc: ShipperDocument;
}

// Split-by-location assembly (specs
// docs/superpowers/specs/2026-09-21-shipper-split-by-location-design.md +
// 2026-09-30-shipper-group-by-share-group-design.md): one document per
// section of the order's items. Sections are keyed by share group where the
// item's (org_id, sub_inventory_code) is a sub_inventory_share_members
// member (key = the share_group string, exactly mirroring allocate.ts;
// code match case-insensitive), else by the raw pair. The section carries
// the representative member's pair (first in section order) for file naming
// and ordering (orgId then subInventoryCode, NULLS LAST). Item-level slots
// follow their item; whole-order / package slots are attributed by the
// picking order's pair, related stock rows by the source lot's own pair —
// both widened to share-group equivalence (case-insensitive sub-inventory
// compare), falling back to the section holding the slot's part group,
// first in section order.
export async function loadShipperDocuments(
  db: AppDb,
  id: string,
  { finished }: { finished: boolean }
): Promise<ShipperSectionDocument[]> {
  const d = await loadShipperData(db, id, finished);

  // share_group lookup keyed by "${orgId}::${UPPER(code)}" — allocate.ts
  // compares codes case-insensitively (upper()), so the same here.
  const shareGroups = new Map<string, string>(
    (
      await queryAll<{ orgId: number; code: string; shareGroup: string }>(
        db,
        sql`SELECT org_id AS "orgId", upper(code) AS "code", share_group AS "shareGroup" FROM sub_inventory_share_members`
      )
    ).map((m) => [`${m.orgId}::${m.code}`, m.shareGroup])
  );
  const groupOf = (orgId: number | null, code: string | null): string | null =>
    orgId === null || code === null ? null : (shareGroups.get(`${orgId}::${code.toUpperCase()}`) ?? null);

  interface Section {
    orgId: number | null;
    subInventoryCode: string | null;
    items: ItemRow[];
  }
  const sectionByKey = new Map<string, Section>();
  for (const item of d.items) {
    const group = groupOf(item.orgId, item.subInventoryCode);
    const key = group !== null ? `group:${group}` : `${item.orgId}::${item.subInventoryCode?.toLowerCase() ?? ""}`;
    let section = sectionByKey.get(key);
    if (!section) {
      section = { orgId: item.orgId, subInventoryCode: item.subInventoryCode, items: [] };
      sectionByKey.set(key, section);
    }
    section.items.push(item);
  }
  const sections = [...sectionByKey.values()];
  // Representative pair = the lowest member pair in section order (orgId
  // asc, code asc, NULLS LAST) — drives file naming and section ordering.
  // Item order inside the section is untouched (buildShipperDocument groups
  // consecutive same-part rows in query order).
  const byPair = (a: ItemRow, b: ItemRow) =>
    (a.orgId ?? Number.MAX_SAFE_INTEGER) - (b.orgId ?? Number.MAX_SAFE_INTEGER) ||
    (a.subInventoryCode ?? "￿").localeCompare(b.subInventoryCode ?? "￿");
  for (const section of sections) {
    const rep = section.items.reduce((min, i) => (byPair(i, min) < 0 ? i : min));
    section.orgId = rep.orgId;
    section.subInventoryCode = rep.subInventoryCode;
  }
  sections.sort(
    (a, b) =>
      (a.orgId ?? Number.MAX_SAFE_INTEGER) - (b.orgId ?? Number.MAX_SAFE_INTEGER) ||
      (a.subInventoryCode ?? "￿").localeCompare(b.subInventoryCode ?? "￿")
  );

  const pairMatches = (a: AllocRow | RelatedAllocRow, s: Section) => {
    if (
      a.orgId === s.orgId &&
      (a.subInventoryCode ?? "").toLowerCase() === (s.subInventoryCode ?? "").toLowerCase()
    ) {
      return true;
    }
    // Share-group equivalence: a slot whose pair is a sibling member of the
    // section's group belongs to this section (allocate.ts would have
    // matched the same source).
    const aGroup = groupOf(a.orgId ?? null, a.subInventoryCode ?? null);
    return aGroup !== null && aGroup === groupOf(s.orgId, s.subInventoryCode);
  };

  // Candidate sections for a slot = those holding its part group (part-key
  // rule), in section order; the picking-order pair wins, else the first.
  function attribute(a: AllocRow | RelatedAllocRow, match: (i: ItemRow) => boolean): number | null {
    const candidates: number[] = [];
    sections.forEach((s, i) => {
      if (s.items.some(match)) candidates.push(i);
    });
    if (candidates.length === 0) return null;
    for (const i of candidates) if (pairMatches(a, sections[i]!)) return i;
    return candidates[0]!;
  }

  const perSection: {
    orderAllocs: AllocRow[];
    packageAllocs: AllocRow[];
    relatedAllocs: RelatedAllocRow[];
  }[] = sections.map(() => ({ orderAllocs: [], packageAllocs: [], relatedAllocs: [] }));

  for (const a of d.orderAllocs) {
    const i = attribute(a, (it) => it.partNo === a.demandPartNo || it.wclItemNo === a.demandPartNo);
    if (i !== null) perSection[i]!.orderAllocs.push(a);
  }
  for (const a of d.packageAllocs) {
    const i = attribute(a, (it) => it.partKey === a.partKey);
    if (i !== null) perSection[i]!.packageAllocs.push(a);
  }
  for (const r of d.relatedAllocs) {
    const i = attribute(r, (it) => it.partNo === r.demandPartNo || it.wclItemNo === r.demandPartNo);
    if (i !== null) perSection[i]!.relatedAllocs.push(r);
  }

  return sections.map((section, i) => {
    // Per-section Total Ctn: the cartons physically in this section (count of
    // distinct non-null ctn_no) — invoice-level total_ctn can't be
    // apportioned when one invoice spans sections. Carton-less sections show
    // a blank rather than a misleading 0.
    const ctns = new Set(section.items.map((it) => it.ctnNo).filter((c): c is string => c !== null));
    const head = { ...d.head, totalCtn: ctns.size > 0 ? ctns.size : null };
    return {
      section: { orgId: section.orgId, subInventoryCode: section.subInventoryCode },
      doc: buildShipperDocument(
        head,
        finished,
        section.items,
        d.itemAllocs,
        perSection[i]!.orderAllocs,
        perSection[i]!.packageAllocs,
        perSection[i]!.relatedAllocs
      ),
    };
  });
}
