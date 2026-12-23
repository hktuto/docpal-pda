import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { inArray, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { queryAll } from "../../db/query.js";
import { allowDockStock, outdatedStockYears, dateCodeFormat } from "../../config.js";
import {
  resolveDemandLocation,
  resolveTransferSupplyPair,
  transferSupplyPairMatches,
  workLockExpiry,
  type DemandRow as AllocateDemandRow,
} from "../../db/allocate.js";
import { transferFromScope } from "../../db/internalTransferAllocate.js";
import { dateCodeRank, isOutdatedRank, outdatedThresholdRank, toCanonicalDateCode } from "../../db/dateCode.js";
import { locationMatches, type LocationMatchContext } from "../../db/locationMatch.js";
import { transferConsumedPackageQtySql } from "../../db/internalTransferAvailability.js";
import { deliveryDateText } from "../../db/dates.js";

// Admin part-availability lookup: every stock location (inventory_lots) and
// every receiving line (any status) holding a part, matched exactly by
// part_no OR wcl_item_no. Read-only.
//
// Both endpoints accept an optional `orgId` + `subInventoryCode` context pair.
// They never filter the result — every row comes back with a `matched` flag
// computed with the same rule the allocation engine uses (same org, and the
// same sub-inventory or a sibling in the same `sub_inventory_share_members`
// group), so the dialogs can hide non-applicable rows while the exact-match
// highlight still tells the two cases apart.
// `/part-availability` also returns `transferSupply` — confirmed internal
// transfer items as picking supply (spec
// 2026-11-17-internal-transfer-allocation-supply-design.md): order status in
// `allocated | picking | issue`, available = item qty − Σ picking allocations
// on the item (all picking orders), pair resolved per item like the engine's
// resolveTransferSupplyPair, `matched` computed with the engine's pair rule
// (transferSupplyPairMatches, share-members widened).
// `/part-availability` additionally accepts repeated `pickingItemId` /
// `transferItemId` params: the context is then resolved server-side per item
// via the engine's transfer conversion (resolveDemandLocation — a tn line
// searches its from_subinventory source partition, not the order's destination
// pair; transferFromScope — an internal transfer order searches its raw from_
// pair, share-group widened) and echoed
// back as `context` for the dialog's highlight/display.

interface StockRow {
  lotId: string;
  orgId: number | null;
  subInventoryCode: string | null;
  shelfCode: string | null;
  shelfDisplayName: string | null;
  boxId: string | null;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
  /** parts.brand of the lot's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand: string | null;
  /** Row satisfies the requested org / sub-inventory context (see header). */
  matched: boolean;
  /** False when shelf_code is missing from shelves (upstream sync wrote the
   *  lot past the FK) — the allocate endpoints reject new pins on it. */
  shelfKnown: boolean;
}

interface ReceivingRow {
  receivingOrderId: string;
  batchNo: string;
  supplierCode: string | null;
  status: string;
  invoiceNo: string;
  receivingInvoiceItemId: string;
  lineQty: number | null;
  receivedQty: number;
  putAwayQty: number;
  pickedQty: number;
  /** Qty of this line reserved by picking allocations (item-level rows). */
  allocatedQty: number;
  orgId: number;
  subInventoryCode: string | null;
  ctnNo: string | null;
  dateCode: string | null;
  /** parts.brand of the line's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand: string | null;
  matched: boolean;
}

interface TransferSupplyRow {
  internalTransferItemId: string;
  transferOrderId: string;
  transferOrderNo: string;
  poNo: string | null;
  /** Resolved supply pair (to_sub_inventory_code when the order sets one,
   *  else rule match over to_org_id/po_no — resolveTransferSupplyPair). */
  orgId: number | null;
  subInventoryCode: string | null;
  /** item.qty − Σ picking allocations on the item (all picking orders). */
  available: number;
  /** Row satisfies the requested org / sub-inventory context (see header). */
  matched: boolean;
}

interface DemandRow {
  pickingOrderId: string;
  orderNo: string;
  orderStatus: string;
  deliveryDate: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  pickingItemId: string;
  partNo: string;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  remainingQty: number;
  matched: boolean;
  /** Qty this row holds from `fromReceivingItemId` (0 when no context given). */
  fromItemQty: number;
  /** The order has a live PDA work lock — the re-allocate form rejects it. */
  locked: boolean;
  workingByName: string | null;
}

export const adminPartAvailabilityRoute = new Hono();

// The dialog's context partition. A missing/blank value means "no context".
function readMatchContext(c: { req: { query: (k: string) => string | undefined } }): LocationMatchContext {
  const rawOrg = c.req.query("orgId")?.trim() ?? "";
  const orgId = rawOrg === "" ? null : Number(rawOrg);
  const subInventoryCode = c.req.query("subInventoryCode")?.trim() || null;
  return { orgId: orgId !== null && Number.isInteger(orgId) ? orgId : null, subInventoryCode };
}

// Dialog-context resolution for picking-item-backed lookups (the picking
// detail's availability modal passes the target item ids). Transfer lines
// (additional_data.from_subinventory — the order's pair is the DESTINATION)
// must search the converted SOURCE partition: the same resolveDemandLocation
// the allocation engine uses, so the rows the dialog highlights/hides are
// exactly the rows the engine can allocate. Every item must resolve to the
// same pair; a mixed group (or no resolvable item) returns null and the
// caller-passed context applies, matching the pre-transfer behavior.
async function resolvePickingItemContext(pickingItemIds: string[]): Promise<LocationMatchContext | null> {
  if (pickingItemIds.length === 0) return null;
  const items = await queryAll<AllocateDemandRow>(
    db,
    sql`SELECT pi.id AS "pickingItemId",
               pi.part_no AS "partNo",
               (pi.qty - COALESCE(pkg.qty, 0)) AS "openQty",
               po.customer_code AS "customerCode",
               po.org_id AS "orgId",
               po.sub_inventory_code AS "subInventoryCode",
               pi.additional_data ->> 'order_no' AS "orderNo",
               pi.additional_data ->> 'po_no' AS "itemPoNo",
               pi.additional_data ->> 'from_subinventory' AS "fromSubinventory"
        FROM picking_items pi
        JOIN picking_orders po ON po.id = pi.picking_order_id
        LEFT JOIN (
          SELECT picking_item_id, SUM(qty)::int AS qty
          FROM picking_packages GROUP BY picking_item_id
        ) pkg ON pkg.picking_item_id = pi.id
        WHERE ${inArray(sql`pi.id`, pickingItemIds)}`
  );
  if (items.length === 0) return null;
  const resolved = items.map(resolveDemandLocation);
  const first = resolved[0];
  const same = resolved.every(
    (d) => d.orgId === first.orgId && d.subInventoryCode === first.subInventoryCode
  );
  return same ? { orgId: first.orgId, subInventoryCode: first.subInventoryCode } : null;
}

// Same server-side context resolution for internal transfer items — the
// dialog passes transferItemId and the order's from_ pair goes through
// transferFromScope (the raw pair, share-group widened; foreign offices
// without their own rule group keep the tn conversion), so the highlighted
// rows are exactly the rows allocateForInternalTransferOrder can source.
async function resolveTransferItemContext(transferItemIds: string[]): Promise<LocationMatchContext | null> {
  if (transferItemIds.length === 0) return null;
  const rows = await queryAll<{
    fromOrgId: number | null;
    fromSubInventoryCode: string | null;
    orderNo: string;
    poNo: string | null;
  }>(
    db,
    sql`SELECT o.from_org_id AS "fromOrgId", o.from_sub_inventory_code AS "fromSubInventoryCode",
               o.order_no AS "orderNo", o.additional_data ->> 'po_no' AS "poNo"
        FROM internal_transfer_items i
        JOIN internal_transfer_orders o ON o.id = i.transfer_order_id
        WHERE ${inArray(sql`i.id`, transferItemIds)}`
  );
  if (rows.length === 0) return null;
  const scopes = rows.map((r) => transferFromScope(r));
  const first = scopes[0];
  const same = scopes.every(
    (s) => s.orgId === first.orgId && s.subInventoryCode === first.subInventoryCode
  );
  return same ? { orgId: first.orgId, subInventoryCode: first.subInventoryCode } : null;
}

// Reverse lookup for the receiving-detail Allocate modal: open picking items
// (pending/picking orders) needing a part, with the remaining uncovered qty.
adminPartAvailabilityRoute.get("/part-demand", async (c) => {
  const partNo = c.req.query("partNo")?.trim() ?? "";
  if (partNo === "") throw new HTTPException(400, { message: "part_no_required" });
  const wclItemNo = c.req.query("wclItemNo")?.trim() ?? "";
  const ctx = readMatchContext(c);
  // The re-allocate form is a final-state form, so it needs to know what each
  // row already holds from the receiving item being redistributed.
  const fromReceivingItemId = c.req.query("fromReceivingItemId")?.trim() || null;

  const demand = await queryAll<DemandRow>(
    db,
    sql`
      SELECT
        po.id AS "pickingOrderId",
        po.order_no AS "orderNo",
        po.status AS "orderStatus",
        ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate",
        po.org_id AS "orgId",
        po.sub_inventory_code AS "subInventoryCode",
        pi.id AS "pickingItemId",
        pi.part_no AS "partNo",
        pi.qty,
        COALESCE(pkg.qty, 0)::int AS "pickedQty",
        COALESCE(alloc.qty, 0)::int AS "allocatedQty",
        GREATEST(0, pi.qty - COALESCE(pkg.qty, 0) - COALESCE(alloc.qty, 0))::int AS "remainingQty",
        ${locationMatches(ctx, sql`po.org_id`, sql`po.sub_inventory_code`)} AS "matched",
        COALESCE(selfalloc.qty, 0)::int AS "fromItemQty",
        (po.working_by IS NOT NULL AND po.working_at >= ${workLockExpiry()}) AS "locked",
        u.display_name AS "workingByName"
      FROM picking_items pi
      JOIN picking_orders po ON po.id = pi.picking_order_id
      LEFT JOIN users u ON u.id = po.working_by
      LEFT JOIN (
        SELECT picking_item_id, SUM(qty) AS qty FROM picking_packages GROUP BY picking_item_id
      ) pkg ON pkg.picking_item_id = pi.id
      LEFT JOIN (
        SELECT picking_item_id, SUM(qty) AS qty FROM allocations GROUP BY picking_item_id
      ) alloc ON alloc.picking_item_id = pi.id
      LEFT JOIN (
        SELECT picking_item_id, SUM(qty) AS qty FROM allocations
        WHERE receiving_invoice_item_id = ${fromReceivingItemId}
        GROUP BY picking_item_id
      ) selfalloc ON selfalloc.picking_item_id = pi.id
      WHERE po.status IN ('pending', 'picking', 'allocated')
        AND (pi.part_no = ${partNo}
             OR (${wclItemNo} <> '' AND (
                  pi.part_no = ${wclItemNo}
                  OR ${wclItemNo} = (SELECT p.wcl_item_no FROM parts p WHERE p.part_no = pi.part_no LIMIT 1))))
        AND pi.qty - COALESCE(pkg.qty, 0) - COALESCE(alloc.qty, 0) > 0
      ORDER BY po.priority_seq, po.delivery_date NULLS LAST, po.order_no, pi.id
    `
  );

  return c.json({ demand });
});

adminPartAvailabilityRoute.get("/part-availability", async (c) => {
  const partNo = c.req.query("partNo")?.trim() ?? "";
  if (partNo === "") throw new HTTPException(400, { message: "part_no_required" });
  const wclItemNo = c.req.query("wclItemNo")?.trim() ?? "";
  const itemIds = (c.req.queries("pickingItemId") ?? []).map((s) => s.trim()).filter(Boolean);
  const transferIds = (c.req.queries("transferItemId") ?? []).map((s) => s.trim()).filter(Boolean);
  const itemCtx = await resolvePickingItemContext(itemIds);
  const transferCtx = itemCtx === null ? await resolveTransferItemContext(transferIds) : null;
  const ctx = itemCtx ?? transferCtx ?? readMatchContext(c);

  const stock = await queryAll<StockRow>(
    db,
    sql`
      SELECT
        il.id AS "lotId",
        il.org_id AS "orgId",
        il.sub_inventory_code AS "subInventoryCode",
        il.shelf_code AS "shelfCode",
        s.display_name AS "shelfDisplayName",
        il.box_id AS "boxId",
        il.part_no AS "partNo",
        il.wcl_item_no AS "wclItemNo",
        il.date_code AS "dateCode",
        il.lot_code AS "lotCode",
        il.coo,
        il.cow,
        il.total_qty AS "totalQty",
        il.allocated_qty AS "allocatedQty",
        il.available_qty AS "availableQty",
        (SELECT pt.brand FROM parts pt
         WHERE upper(replace(pt.wcl_item_no, ' ', '')) = upper(replace(COALESCE(il.wcl_item_no, il.part_no), ' ', ''))
         LIMIT 1) AS "brand",
        (il.shelf_code IS NULL OR s.code IS NOT NULL) AS "shelfKnown",
        ${locationMatches(ctx, sql`il.org_id`, sql`il.sub_inventory_code`)} AS "matched"
      FROM inventory_lots il
      LEFT JOIN shelves s ON s.code = il.shelf_code
      WHERE il.part_no = ${partNo} OR (${wclItemNo} <> '' AND il.wcl_item_no = ${wclItemNo})
      ORDER BY il.org_id, il.sub_inventory_code, il.shelf_code
    `
  );

  // Dock stock is only allocatable when the flow config allows it — the dialogs
  // hide the receiving-sources table entirely when it is off.
  const dockStock = allowDockStock();
  const receiving: ReceivingRow[] = dockStock
    ? await queryAll<ReceivingRow>(
        db,
        sql`
          SELECT
            ro.id AS "receivingOrderId",
            ro.batch_no AS "batchNo",
            ro.supplier_code AS "supplierCode",
            ro.status,
            ri.invoice_no AS "invoiceNo",
            rii.id AS "receivingInvoiceItemId",
            rii.line_qty AS "lineQty",
            rii.received_qty AS "receivedQty",
            rii.put_away_qty AS "putAwayQty",
            rii.picked_qty AS "pickedQty",
            COALESCE((
              -- Shared-pool invariant: both engines' rows reserve the same
              -- dock stock — net picking and transfer allocations together.
              SELECT SUM(qty) FROM (
                SELECT a.qty FROM allocations a
                WHERE a.receiving_invoice_item_id = rii.id
                UNION ALL
                SELECT ita.qty FROM internal_transfer_allocations ita
                WHERE ita.receiving_invoice_item_id = rii.id
              ) u
            ), 0)::int AS "allocatedQty",
            rii.org_id AS "orgId",
            rii.sub_inventory_code AS "subInventoryCode",
            rii.ctn_no AS "ctnNo",
            rii.date_code AS "dateCode",
            (SELECT pt.brand FROM parts pt
             WHERE upper(replace(pt.wcl_item_no, ' ', '')) = upper(replace(COALESCE(rii.wcl_item_no, rii.part_no), ' ', ''))
             LIMIT 1) AS "brand",
            ${locationMatches(ctx, sql`rii.org_id`, sql`rii.sub_inventory_code`)} AS "matched"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
          WHERE rii.part_no = ${partNo} OR (${wclItemNo} <> '' AND rii.wcl_item_no = ${wclItemNo})
          ORDER BY ro.created_date DESC
        `
      )
    : [];

  // Confirmed internal transfer items as picking supply — same supply pool
  // and part match as loadTransferSupplySources, but netted across ALL
  // picking orders (a read-only view: no wipe/scope semantics apply).
  const transferRaw = await queryAll<{
    internalTransferItemId: string;
    transferOrderId: string;
    transferOrderNo: string;
    poNo: string | null;
    toOrgId: number | null;
    toSubInventoryCode: string | null;
    available: number;
  }>(
    db,
    sql`
      SELECT
        iti.id AS "internalTransferItemId",
        ito.id AS "transferOrderId",
        ito.order_no AS "transferOrderNo",
        iti.po_no AS "poNo",
        ito.to_org_id AS "toOrgId",
        ito.to_sub_inventory_code AS "toSubInventoryCode",
        (iti.qty - ${transferConsumedPackageQtySql(sql`iti.id`)} - COALESCE(promised.qty, 0))::int AS "available"
      FROM internal_transfer_items iti
      JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
      LEFT JOIN (
        SELECT internal_transfer_item_id AS iti_id, SUM(qty)::int AS qty
        FROM allocations
        WHERE internal_transfer_item_id IS NOT NULL
        GROUP BY internal_transfer_item_id
      ) promised ON promised.iti_id = iti.id
      WHERE ito.status IN ('allocated', 'picking', 'issue')
        AND iti.qty - ${transferConsumedPackageQtySql(sql`iti.id`)} - COALESCE(promised.qty, 0) > 0
        AND (iti.part_no = ${partNo}
             OR (${wclItemNo} <> '' AND (iti.part_no = ${wclItemNo} OR iti.wcl_item_no = ${wclItemNo}))
             OR iti.wcl_item_no = ${partNo})
      ORDER BY ito.priority_seq, ito.created_date, iti.id
    `
  );
  const shareMembers = await queryAll<{ orgId: number; code: string; shareGroup: string }>(
    db,
    sql`SELECT org_id AS "orgId", code, share_group AS "shareGroup" FROM sub_inventory_share_members`
  );
  const transferSupply: TransferSupplyRow[] = transferRaw.map((r) => {
    const pair = resolveTransferSupplyPair(r);
    return {
      internalTransferItemId: r.internalTransferItemId,
      transferOrderId: r.transferOrderId,
      transferOrderNo: r.transferOrderNo,
      poNo: r.poNo,
      orgId: pair.orgId,
      subInventoryCode: pair.subInventoryCode,
      available: r.available,
      matched: transferSupplyPairMatches(shareMembers, ctx, pair.orgId, pair.subInventoryCode),
    };
  });

  return c.json({ stock, receiving, transferSupply, dockStockAllowed: dockStock, context: itemCtx ?? transferCtx });
});

interface AllocationBreakdownRow {
  allocationId: string;
  /** Which demand world holds the row — picking order or internal transfer
   *  (spec 2026-11-10-internal-transfer-admin-allocate §Visibility). */
  demandType: "picking" | "internal-transfer";
  pickingOrderId: string | null;
  transferOrderId: string | null;
  orderNo: string;
  orderStatus: string;
  pickingItemId: string | null;
  transferItemId: string | null;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  manual: boolean;
  sourceType: "lot" | "receiving-item" | "receiving-order";
  inventoryLotId: string | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  shelfCode: string | null;
  shelfDisplayName: string | null;
  boxId: string | null;
  dateCode: string | null;
  /** Canonical lot date code (NULL for receiving-side sources). */
  lotDateCode: string | null;
  /** Receiving-item (enclave label format) date code. */
  recvDateCode: string | null;
  /** Source date code is valid and older than the flow-config
   *  outdatedStockYears threshold (spec 2026-10-20); receiving-item codes are
   *  canonicalized before the age rank (spec 2026-10-22). */
  outdated: boolean;
  lotCode: string | null;
  locked: boolean;
  workingByName: string | null;
}

// Per-order breakdown of every allocation row holding a part (spec
// docs/superpowers/specs/2026-10-14-admin-cross-order-allocation-control-design.md):
// the availability dialogs' "allocated" counter lists WHICH orders hold the
// stock, so an admin can transfer or remove a specific row in place. Same part
// matching as part-availability; all picking orders and statuses are included;
// `locked`/`workingByName` reuse the part-demand work-lock rule. Internal
// transfer rows join the list (demandType "internal-transfer") so transfer
// reservations are never invisible — the shared pool books the same stock.
adminPartAvailabilityRoute.get("/part-allocations", async (c) => {
  const partNo = c.req.query("partNo")?.trim() ?? "";
  if (partNo === "") throw new HTTPException(400, { message: "part_no_required" });
  const wclItemNo = c.req.query("wclItemNo")?.trim() ?? "";

  const picking = await queryAll<AllocationBreakdownRow>(
    db,
    sql`
      SELECT
        a.id AS "allocationId",
        'picking' AS "demandType",
        po.id AS "pickingOrderId",
        NULL AS "transferOrderId",
        po.order_no AS "orderNo",
        po.status AS "orderStatus",
        pi.id AS "pickingItemId",
        NULL AS "transferItemId",
        COALESCE(il.part_no, rii.part_no, pi.part_no) AS "partNo",
        COALESCE(il.wcl_item_no, rii.wcl_item_no) AS "wclItemNo",
        a.qty,
        a.manual,
        CASE
          WHEN a.inventory_lot_id IS NOT NULL THEN 'lot'
          WHEN a.receiving_invoice_item_id IS NOT NULL THEN 'receiving-item'
          ELSE 'receiving-order'
        END AS "sourceType",
        a.inventory_lot_id AS "inventoryLotId",
        a.receiving_invoice_item_id AS "receivingInvoiceItemId",
        a.receiving_order_id AS "receivingOrderId",
        COALESCE(il.org_id, rii.org_id,
          (SELECT rii2.org_id FROM receiving_invoice_items rii2
           JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
           WHERE ri2.receiving_order_id = a.receiving_order_id
           ORDER BY rii2.created_date LIMIT 1)) AS "orgId",
        COALESCE(il.sub_inventory_code, rii.sub_inventory_code,
          (SELECT rii2.sub_inventory_code FROM receiving_invoice_items rii2
           JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
           WHERE ri2.receiving_order_id = a.receiving_order_id
           ORDER BY rii2.created_date LIMIT 1)) AS "subInventoryCode",
        il.shelf_code AS "shelfCode",
        s.display_name AS "shelfDisplayName",
        COALESCE(il.box_id, rii.ctn_no) AS "boxId",
        COALESCE(il.date_code, rii.date_code) AS "dateCode",
        il.date_code AS "lotDateCode",
        rii.date_code AS "recvDateCode",
        COALESCE(il.lot_code, rii.lot_code) AS "lotCode",
        (po.working_by IS NOT NULL AND po.working_at >= ${workLockExpiry()}) AS "locked",
        u.display_name AS "workingByName"
      FROM allocations a
      JOIN picking_items pi ON pi.id = a.picking_item_id
      JOIN picking_orders po ON po.id = pi.picking_order_id
      LEFT JOIN users u ON u.id = po.working_by
      LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
      LEFT JOIN shelves s ON s.code = il.shelf_code
      LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
      WHERE COALESCE(il.part_no, rii.part_no, pi.part_no) = ${partNo}
         OR (${wclItemNo} <> '' AND COALESCE(il.wcl_item_no, rii.wcl_item_no) = ${wclItemNo})
      ORDER BY po.priority_seq, po.order_no, a.created_date
    `
  );

  const transfers = await queryAll<AllocationBreakdownRow>(
    db,
    sql`
      SELECT
        ita.id AS "allocationId",
        'internal-transfer' AS "demandType",
        NULL AS "pickingOrderId",
        ito.id AS "transferOrderId",
        ito.order_no AS "orderNo",
        ito.status AS "orderStatus",
        NULL AS "pickingItemId",
        iti.id AS "transferItemId",
        COALESCE(il.part_no, rii.part_no, iti.part_no) AS "partNo",
        COALESCE(il.wcl_item_no, rii.wcl_item_no) AS "wclItemNo",
        ita.qty,
        ita.manual,
        CASE
          WHEN ita.inventory_lot_id IS NOT NULL THEN 'lot'
          WHEN ita.receiving_invoice_item_id IS NOT NULL THEN 'receiving-item'
          ELSE 'receiving-order'
        END AS "sourceType",
        ita.inventory_lot_id AS "inventoryLotId",
        ita.receiving_invoice_item_id AS "receivingInvoiceItemId",
        ita.receiving_order_id AS "receivingOrderId",
        COALESCE(il.org_id, rii.org_id,
          (SELECT rii2.org_id FROM receiving_invoice_items rii2
           JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
           WHERE ri2.receiving_order_id = ita.receiving_order_id
           ORDER BY rii2.created_date LIMIT 1)) AS "orgId",
        COALESCE(il.sub_inventory_code, rii.sub_inventory_code,
          (SELECT rii2.sub_inventory_code FROM receiving_invoice_items rii2
           JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
           WHERE ri2.receiving_order_id = ita.receiving_order_id
           ORDER BY rii2.created_date LIMIT 1)) AS "subInventoryCode",
        il.shelf_code AS "shelfCode",
        s.display_name AS "shelfDisplayName",
        COALESCE(il.box_id, rii.ctn_no) AS "boxId",
        COALESCE(il.date_code, rii.date_code) AS "dateCode",
        il.date_code AS "lotDateCode",
        rii.date_code AS "recvDateCode",
        COALESCE(il.lot_code, rii.lot_code) AS "lotCode",
        (ito.working_by IS NOT NULL AND ito.working_at >= ${workLockExpiry()}) AS "locked",
        u.display_name AS "workingByName"
      FROM internal_transfer_allocations ita
      JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
      JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
      LEFT JOIN users u ON u.id = ito.working_by
      LEFT JOIN inventory_lots il ON il.id = ita.inventory_lot_id
      LEFT JOIN shelves s ON s.code = il.shelf_code
      LEFT JOIN receiving_invoice_items rii ON rii.id = ita.receiving_invoice_item_id
      WHERE COALESCE(il.part_no, rii.part_no, iti.part_no) = ${partNo}
         OR (${wclItemNo} <> '' AND COALESCE(il.wcl_item_no, rii.wcl_item_no) = ${wclItemNo})
      ORDER BY ito.priority_seq, ito.order_no, ita.created_date
    `
  );

  const allocations = [...picking, ...transfers];

  const outdatedRank = outdatedThresholdRank(outdatedStockYears());
  const dcFmt = dateCodeFormat();
  return c.json({
    allocations: allocations.map((a) => {
      // Lot codes are canonical; receiving-item (enclave) codes canonicalize
      // before the age rank (spec 2026-10-22-datecode-format-config-design.md).
      const { lotDateCode, recvDateCode, ...rest } = a;
      return {
        ...rest,
        outdated: isOutdatedRank(dateCodeRank(lotDateCode ?? toCanonicalDateCode(recvDateCode, dcFmt)), outdatedRank),
      };
    }),
  });
});
