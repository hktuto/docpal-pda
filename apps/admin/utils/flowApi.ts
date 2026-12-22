/**
 * Typed wrappers over useApi for the backend's flow endpoints (non-`/admin`
 * reads the console needs: picking / receiving / shipping) plus the admin
 * flow-edit PATCHes. DTOs mirror the backend rows (camelCase JSON).
 */
import type { PickingListDocument } from "~/utils/documentPrintPicking";

// ---- picking ----

export interface PickingOrderRow {
  id: string;
  orderNo: string;
  status: string;
  pickingOrderType: string | null;
  remark: string | null;
  poNo: string | null;
  shipTo: string | null;
  customerCode: string | null;
  deliveryDate: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  /** First-item stock pair (owner spec 2026-12-17): the earliest
   *  non-cancelled item's first live allocation source pair (lot →
   *  receiving-invoice-item); TN orders show the first item's
   *  additional_data.to_subinventory (org null). Null when the first item
   *  holds no allocation. Optional — backends predating the field omit it. */
  firstItemOrgId?: number | null;
  firstItemSubInventoryCode?: string | null;
  prioritySeq: number;
  workingBy: string | null;
  workingByName: string | null;
  /** Picking-step assignee username (spec 2026-11-01); null = unassigned.
   *  Optional — backends predating the task-assignee feature omit it. */
  assignee?: string | null;
  itemCount: number;
  totalQty: number;
  pickedQty: number;
  allocationStatus: string;
  allocatedQty: number;
  /** Unresolved outdated date-code scan warnings on this order. */
  outdatedWarningCount: number;
  /** Any allocation whose source date code is older than the outdated-stock
   *  threshold (spec 2026-10-20). */
  hasOutdatedAllocations: boolean;
  /** Issue banner columns, carried by GET /picking-orders since audit
   *  2026-11-06 #8 (the issues page renders them without a detail fetch). */
  issueReason?: string | null;
  issueQty?: number | null;
  issuePackSize?: number | null;
  issueNote?: string | null;
  issueReportedAt?: string | null;
  /** Packaging stage truth (packaged_at, spec 2026-11-10): set once every
   *  holding box is closed (+ verify done when the step is on). Optional —
   *  backends predating the packaging step omit it. */
  packagedAt?: string | null;
  createdDate: string;
  lastUpdateDate: string;
}

export interface PickingItemRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  lineId: string | null;
  lineNumber: number | null;
  shipmentNumber: number | null;
  status: string;
  /** 客戶料號 — picking_items.cust_part_no from the VMI upload's "Customer
   *  Item" column; null on non-VMI/legacy rows (optional — backends predating
   *  the column omit it). */
  custPartNo?: string | null;
  /** PO/order no — picking_items.additional_data ->> 'order_no' (owner
   *  request 2026-12-20: the picking-finished scan table's PO No column).
   *  Distinct from the order-level poNo (picking_orders.po_no). Optional —
   *  backends predating the field omit it. */
  itemOrderNo?: string | null;
  /** Customer PO number — picking_items.cust_po_number (owner request
   *  2026-12-21: the picked-scan excel's customer_po_no column). All-null on
   *  today's data. Optional — backends predating the column omit it. */
  custPoNumber?: string | null;
  allocations: {
    id: string;
    qty: number;
    boxId: string | null;
    receivingInvoiceItemId: string | null;
    receivingOrderId: string | null;
    lot: {
      id: string;
      shelfCode: string | null;
      /** shelves.display_name for shelfCode — presentation-only alias. */
      shelfDisplayName?: string | null;
      /** shelves.warning for shelfCode — advisory operator warning. */
      shelfWarning: string | null;
      boxId: string | null;
      dateCode: string | null;
      dateCodeExact?: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      totalQty: number;
      allocatedQty: number;
      availableQty: number;
      /** parts.brand of the lot's part — per-brand date-code display
       *  (spec 2026-11-24). Optional — backends predating the field omit it. */
      brand?: string | null;
    } | null;
    receiving: {
      orderId: string;
      batchNo: string;
      invoiceNo: string | null;
      partNo: string | null;
      poNo: string | null;
      receivedQty: number | null;
      dateCode: string | null;
      coo: string | null;
    } | null;
    /** Internal-transfer promise (spec 2026-11-17): the stock is physically
     *  still on the transfer until its finish materializes the lots. */
    transfer: {
      orderId: string;
      orderNo: string;
      status: string;
      /** Distinct shelf display names of the transfer item's from-side lot
       *  allocations (FIFO by date code) — where the goods physically sit
       *  before the transfer finishes. */
      shelves: string[];
      dateCodes: string[];
    } | null;
    /** Source date code (canonical YYWW) older than the outdatedStockYears
     *  threshold (spec 2026-10-20). */
    outdated: boolean;
  }[];
  /** History of this item's removed/shrunk-away allocations (allocation
   *  history archive, 2026-12-13): released/picked/stolen/reallocated/…
   *  rows stay visible after the live rows are gone. Optional — backends
   *  predating the feature omit it. */
  archivedAllocations?: {
    /** allocation_history row id. */
    id: string;
    /** The archived allocation row's original id (RESERVE ledger linkage). */
    allocationId: string;
    qty: number;
    manual: boolean;
    /** released | picked | stolen | reallocated | auto-released | wipe. */
    reason: string;
    actorId: string | null;
    archivedAt: string;
    /** Denormalized display snapshot (allocation_history columns). */
    partNo: string | null;
    shelfCode: string | null;
    lotCode: string | null;
    dateCode: string | null;
    coo: string | null;
    cow: string | null;
    inventoryLotId: string | null;
    receivingInvoiceItemId: string | null;
    receivingOrderId: string | null;
    internalTransferItemId: string | null;
  }[];
  packages: {
    id: string;
    qty: number;
    dateCode: string | null;
    dateCodeExact?: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    verified: boolean;
    /** parts.brand of the package's part — per-brand date-code display
     *  (spec 2026-11-24). Null when the part isn't in the local master. */
    partBrand?: string | null;
    verifyVerified: boolean;
    /** Re-scan credit (aggregate re-scan completion, docs/backend/verify-measuring.md). */
    rescannedQty: number;
    /** Raw scan string of the source label (traceability/display only). */
    labelBarcode: string | null;
    /** Pick-time scanned batch fields — win over the source snapshot when set. */
    scannedDateCode: string | null;
    scannedLotCode: string | null;
    scannedCoo: string | null;
    scannedCow: string | null;
    shippingBoxId: string | null;
    sourceType: string;
    sourceId: string;
    /** Drawing number — joined from inventory_lots for lot-sourced packages;
     *  null for receiving-sourced packages. */
    drawingNo: string | null;
    /** The label's own drawing code as scanned (2026-11-19 scan-truth:
     *  NCC's itemId). NULL for legacy rows — Excel falls back to drawingNo. */
    scannedDrawingNo?: string | null;
    scannedPartNo?: string | null;
    scannedWclItemNo?: string | null;
    /** orderScanRecord rows only: the package's own part no
     *  (picking_packages.picking_part_no) — item-bound rows don't carry it. */
    partNo?: string | null;
    /** Live source identity: shelf code (lot-sourced) / receiving batch no
     *  (receiving-sourced) + current source date code. */
    sourceShelfCode?: string | null;
    sourceBatchNo?: string | null;
    sourceDateCode?: string | null;
    /** orderScanRecord rows only: the matching picking item's
     *  additional_data.order_no (part-level association; the package itself
     *  is unbound). Null on item-bound rows — the parent item carries it. */
    itemOrderNo?: string | null;
    /** orderScanRecord rows only: the matching picking item's cust_po_number
     *  (part-level association, same rule as itemOrderNo). Null on item-bound
     *  rows — the parent item carries it. Optional — backends predating the
     *  field omit it. */
    itemCustPoNumber?: string | null;
  }[];
  /** Order-level scan record (2026-11-19 aggregate scan-record): unbound
   *  reel-scan packages — one row per scan, independent of line items. */
  orderScanRecord?: PickingOrderDetail["items"][number]["packages"];
}

export interface PickingOrderDetail extends Omit<PickingOrderRow, "itemCount" | "totalQty" | "pickedQty" | "prioritySeq" | "workingBy" | "workingByName" | "hasOutdatedAllocations"> {
  issueReason: string | null;
  issueQty: number | null;
  issuePackSize: number | null;
  issueNote: string | null;
  issueRemark: string | null;
  issueReportedAt: string | null;
  issueReportedBy: string | null;
  issueReportedByName: string | null;
  /** Labeling stage state (spec 2026-10-28). Optional — backends predating
   *  the labeling step omit the fields. */
  labelingPending?: boolean;
  labelingDoneAt?: string | null;
  labelingDoneBy?: string | null;
  labelingDoneByName?: string | null;
  /** Label-printing stage state (spec 2026-11-02). Optional — backends
   *  predating the label-printing step omit the fields. */
  labelPrintingPending?: boolean;
  labelPrintingDoneAt?: string | null;
  labelPrintingDoneBy?: string | null;
  labelPrintingDoneByName?: string | null;
  /** Assigned username (spec 2026-11-01). Optional — backends predating the
   *  task-assignee feature omit it. */
  assignee?: string | null;
  /** Labeling / label-printing step assignees from picking_tasks (CR-048,
   *  plan 2026-11-06-uat-open-items.md); null = unassigned. Optional —
   *  backends predating the feature omit them. */
  labelingAssignee?: string | null;
  labelPrintingAssignee?: string | null;
  /** Packaging stage state + recorded figures (specs 2026-11-10 +
   *  2026-11-16). Optional — backends predating the packaging stage omit
   *  them; packaged_at IS the packaged truth. */
  packagedAt?: string | null;
  packagedBy?: string | null;
  packagedByName?: string | null;
  packedWeight?: number | null;
  packedBoxCount?: number | null;
  packedPalletCount?: number | null;
  packedInputBoxCount?: number | null;
  packedCarts?: { boxCount: number; weight: number }[] | null;
  items: PickingItemRow[];
  boxes: { id: string; packageCount: number }[];
  /** Order-level scan record (2026-11-19 aggregate scan-record): unbound
   *  reel-scan packages — one row per scan, independent of line items.
   *  Optional — backends predating the endpoint omit it. */
  orderScanRecord?: PickingItemRow["packages"];
  /** Cancel line transfers involving this order in either direction
   *  (spec 2026-12-09-cancel-line-transfer, enhancement). Optional —
   *  backends predating the feature omit it. */
  itemTransfers?: PickingItemTransferRow[];
}

/** One cancel line transfer touching the detail order (source or target). */
export interface PickingItemTransferRow {
  id: string;
  sourceItemId: string;
  sourceOrderId: string;
  sourceOrderNo: string;
  targetItemId: string;
  targetOrderId: string;
  targetOrderNo: string;
  qty: number;
  packagesCount: number;
  createdDate: string;
}

/** Admin-editable picking order fields (PATCH /admin/picking-orders/:id). */
export interface PickingOrderEditFields {
  deliveryDate?: string | null;
  shipTo?: string | null;
  orgId?: number | null;
  subInventoryCode?: string | null;
}

/** org_info row from GET /admin/sub-inventories (location-pair picker). */
export interface SubInventoryRow {
  orgId: number;
  secondaryInventoryName: string;
  subinvDescription: string | null;
  officeCode: string | null;
}

/** Test picking order creation payload (POST /admin/picking-orders/test-create). */
export interface TestPickingOrderCreate {
  orderNo: string;
  customerCode?: string;
  orgId: number;
  subInventoryCode: string;
  shipTo?: string;
  poNo?: string;
  deliveryDate?: string;
  prioritySeq?: number;
  pickingOrderType?: string;
  remark?: string;
  items: { partNo: string; qty: number; lineNumber?: number }[];
}

/** VMI picking-order batch creation payload (POST /admin/picking-orders/vmi-create,
 *  spec 2026-11-09-vmi-picking-excel-upload-design.md). One entry per VMI
 *  Ref.No group; the backend fixes pickingOrderType to 'vmi'. */
export interface VmiPickingOrderCreate {
  orderNo: string;
  /** VMI sheet Customer Name — stored as the order's customer display
   *  (falls back to customerCode when absent). */
  customerName?: string;
  customerCode?: string;
  orgId: number;
  subInventoryCode: string;
  shipTo?: string;
  poNo?: string;
  items: {
    partNo: string;
    qty: number;
    lineNumber?: number | null;
    poLine?: string;
    /** VMI sheet "Customer Item" → picking_items.cust_part_no. */
    customerItem?: string;
    /** VMI sheet "Customer PO" (per row) → additional_data.customer_po. */
    customerPo?: string;
  }[];
}

/** customer_accounts row (GET /admin/customer-accounts) — dropdown source for customer_code. */
export interface CustomerAccountRow {
  custAccountId: number;
  partyId: number;
  partyName: string;
  partyType: string;
  accountNumber: string;
  accountStatus: string;
}

/** inventory_labels row (GET /admin/inventory-labels) — org/sub-inventory picker source. */
export interface InventoryLabelRow {
  id: string;
  orgId: number;
  subInventoryCode: string;
  label: string;
  sortOrder: number;
  isActive: boolean;
  remark: string | null;
}

/** parts master row (GET /admin/parts — server-paged). */
export interface PartMasterRow {
  id: string;
  brand: string;
  partNo: string;
  wclItemNo: string;
  description: string | null;
}

/** Draft line item on the test-order create page (managed by the item dialog). */
export interface PickingOrderItemDraft {
  partNo: string;
  wclItemNo: string | null;
  brand: string | null;
  description: string | null;
  qty: number | null;
  lineNumber: number | null;
}

/** Exported test picking order template (GET /admin/picking-orders/:id/export). */
export interface TestPickingOrderTemplate {
  orderNo: string;
  customerCode: string | null;
  orgId: number;
  subInventoryCode: string;
  shipTo: string | null;
  poNo: string | null;
  deliveryDate: string | null;
  prioritySeq: number;
  pickingOrderType: string | null;
  remark: string | null;
  items: { partNo: string; qty: number; lineNumber: number | null }[];
}

/** country_list row from GET /admin/countries (ship-to picker: show name, store code). */
export interface CountryRow {
  id: string;
  code: string;
  name: string;
}

// ---- receiving ----

export interface AllocationRunSummary {
  demands: number;
  fullyAllocated: number;
  partiallyAllocated: number;
  allocationsCreated: number;
  allocationsRemoved: number;
  skippedReceivingSources: number;
  changed: boolean;
  durationMs: number;
}

export interface ConfirmArrivalResult {
  id: string;
  batchNo: string;
  status: string;
  allocation: AllocationRunSummary | null;
}

export interface ReceivingOrderRow {
  id: string;
  batchNo: string;
  /** Order name per the warehouse's receivingOrderNameTemplate flow config. */
  displayName?: string;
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
  createdDate: string;
  lastUpdateDate: string;
}

export interface ReceivingItemAllocation {
  id: string;
  qty: number;
  manual: boolean;
  /** Null on internal-transfer reservation rows (no picking order behind a
   *  pure transfer reservation). */
  pickingItemId: string | null;
  pickingOrderId: string | null;
  orderNo: string;
  orderStatus: string;
  /** Source date code (canonical YYWW) older than the outdatedStockYears
   *  threshold (spec 2026-10-20). */
  outdated: boolean;
  /** Internal-transfer reservation display (owner spec 2026-12-17): non-null
   *  when the row is stock reserved by a transfer
   *  (internal_transfer_allocations). pickingOrderId set → the transfer item
   *  is promised to that picking order (divert; orderNo is the picking
   *  order's number); null → pure transfer reservation (orderNo is the
   *  transfer order's own number). Display-only — no per-row remove. */
  transfer: { orderId: string; orderNo: string; status: string } | null;
}

export interface ReceivingRelatedLot {
  shelfCode: string | null;
  shelfWarning: boolean | null;
  boxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

export interface ReceivingRelatedAllocation {
  id: string;
  qty: number;
  lot: ReceivingRelatedLot | null;
  /** Receiving invoice item this allocation sourced from (null = whole-order
   *  dock allocation). Maps to a ReceivingItemRow id on the detail response. */
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  boxId: string | null;
  outdated: boolean;
}

export interface ReceivingRelatedPackage {
  id: string;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  verified: boolean;
  shippingBoxId: string | null;
}

export interface ReceivingRelatedItem {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  allocations: ReceivingRelatedAllocation[];
  packages: ReceivingRelatedPackage[];
  transitionLogs: { fromState: string; toState: string; actorId: string | null; createdDate: string }[];
}

export interface ReceivingRelatedPickingOrder {
  id: string;
  orderNo: string;
  status: string;
  shipTo: string | null;
  customerCode: string | null;
  boxes: { id: string }[];
  items: ReceivingRelatedItem[];
}

export interface ReceivingItemRow {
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
  allocatedQty: number;
  /** Item's stock partition (re-stamped by receivingSubInventoryRules at confirm-arrival). */
  orgId: number | null;
  subInventoryCode: string | null;
  /** Allocation rows sourced from this receiving item. */
  allocations: ReceivingItemAllocation[];
  /** Passthrough jsonb from the upstream order sync (optional). */
  orderData?: Record<string, unknown> | null;
  /** Item-level upstream extras jsonb (e.g. drawing_no). */
  additionalData?: Record<string, unknown> | null;
  mismatch: { reason: string | null; mismatchQty: number | null; wrongPartNo: string | null; mismatchText: string | null; note: string | null } | null;
}

export interface ReceivingOrderDetail {
  id: string;
  batchNo: string;
  /** Order name per the warehouse's receivingOrderNameTemplate flow config. */
  displayName?: string;
  status: string;
  deliveryDate: string | null;
  dateCode: string | null;
  orgId: number;
  supplier: { id: string; code: string; name: string; shortName: string | null } | null;
  invoices: {
    id: string;
    invoiceNo: string;
    totalQty: number | null;
    totalCtn: number | null;
    deliveryDate: string | null;
    orgId: number;
    items: ReceivingItemRow[];
  }[];
}

// ---- shipping (per-box: closed, unshipped boxes ready to ship) ----

export interface ShippingBoxRow {
  boxId: string;
  orderNos: string[];
  shipTos: string[];
  packageCount: number;
  /** Packaging step: every non-cancelled order in the box is packaged
   *  (spec 2026-11-10-packaging-shipping-steps-design.md). */
  packaged: boolean;
  closedAt: string;
}

/** Order-keyed view of the shipping feed (GET /shipping-orders/by-order): one
 *  row per picking order with its ready-to-ship box/cart counts. */
// Goods-verify day-end tasks (admin comparison UI). The queue row mirrors the
// backend GoodsVerifyTaskQueueRow; the detail carries count-mode lines with the
// LIVE shelf total (the admin's comparison baseline) + submitted counts.
export interface GoodsVerifyMovementItem {
  partNo: string;
  wclItemNo: string | null;
  description: string | null;
  qtyChange: number;
  currentTotal: number;
}

export interface GoodsVerifyTaskQueueRow {
  id: string;
  taskDate: string; // YYYY-MM-DD
  shelfCode: string;
  status: "pending" | "counted" | "verified";
  movements: GoodsVerifyMovementItem[];
  movementsCount: number;
  /** Count-mode lines submitted so far (0 in confirm mode). */
  countsCount: number;
  verifiedBy: string | null;
  verifiedAt: string | null;
}

export interface GoodsVerifyTaskLine extends GoodsVerifyMovementItem {
  /** Live shelf total right now (the admin comparison baseline). */
  liveTotal: number;
  countedQty: number | null;
  countedBy: string | null;
  countedAt: string | null;
}

export interface GoodsVerifyTaskDetail {
  task: GoodsVerifyTaskQueueRow & { createdDate: string };
  lines: GoodsVerifyTaskLine[];
  progress: { countedLines: number; totalLines: number };
}

export interface ShippingOrderGroupRow {
  orderId: string;
  orderNo: string;
  customerCode: string | null;
  shipTo: string | null;
  poNo: string | null;
  /** Ready-to-ship (closed, unshipped, gate-passing) boxes. */
  boxCount: number;
  packageCount: number;
  /** Recorded cart (卡板) count from the packaging confirm; NULL = not recorded. */
  cartCount: number | null;
  packaged: boolean;
  /** The ready-to-ship box ids (per-order ship + box-search filter). */
  boxIds: string[];
  lastUpdateDate: string;
}

// ---- packaging (打包: order-keyed queue after verify, spec
// 2026-11-10-packaging-shipping-steps-design.md + 2026-11-16 box/cart modes) ----

/** POST /packaging-orders/:orderId/confirm payload: box mode = 打包記錄 box
 *  count + total weight; cart (卡板) mode = one row per cart, each with its
 *  box count + weight. */
export type ConfirmPackagingPayload =
  | { mode: "box"; weight: number; boxCount: number }
  | { mode: "pallet"; pallets: { boxCount: number; weight: number }[] };

export interface PackagingOrderRow {
  id: string;
  orderNo: string;
  customerCode: string | null;
  shipTo: string | null;
  poNo: string | null;
  boxCount: number;
  packageCount: number;
  assignee: string | null;
  packagedAt: string | null;
  packagedBy: string | null;
  packedWeight: number | null;
  packedBoxCount: number | null;
  packedPalletCount: number | null;
  /** Box mode: operator-entered 打包記錄 box count; cart mode: Σ cart boxCount.
   *  NULL = legacy confirm (pre-2026-11-16). */
  packedInputBoxCount: number | null;
  /** Cart (卡板) mode array [{boxCount, weight}] (array order = cart number). */
  packedCarts: { boxCount: number; weight: number }[] | null;
  lastUpdateDate: string;
}

export interface PackagingOrderDetail extends PackagingOrderRow {
  boxes: { id: string; packageCount: number; lastActivityAt: string }[];
}

// ---- stock search ----

export interface StockSearchPart {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  description: string | null;
  onHandQty: number;
}

export interface StockSearchLot {
  /** Lot PK for the history drill-down (/admin/inventory-lots/:id/history). */
  lotId: string;
  partNo: string;
  wclItemNo: string | null;
  description: string | null;
  brand: string;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  shelfCode: string | null;
  shelfDisplayName?: string | null;
  zone: string | null;
  boxId: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  /** Org office code from org_info (display form of orgId). */
  officeCode?: string | null;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
}

/** Per-item outcome of POST /admin/inventory-lots/delete-stock (spec
 *  docs/superpowers/specs/2026-12-18-stock-search-delete-stock.md). */
export interface StockDeleteResult {
  lotId: string;
  ok: boolean;
  error?: string;
  deletedQty: number;
  lotDeleted: boolean;
  remainingTotal: number;
  remainingAvailable: number;
}

export interface StockSearchResult {
  parts: StockSearchPart[];
  lots: StockSearchLot[];
}

/** Filters shared by /stock-search and /stock-search/summary. */
export interface StockSearchParams {
  supplierCode?: string[];
  partNo?: string;
  drawingNo?: string;
  shelfCode?: string[];
  zone?: string[];
  brand?: string[];
  /** Exact location pairs as "orgId:subInventoryCode" strings (the combined
   *  location dropdown values) — matched as (org, sub-inventory) pairs, not
   *  as independent org/sub-inventory dimensions. */
  location?: string[];
  dateCodeFrom?: string;
  dateCodeTo?: string;
}

/** Opt-in server paging for /stock-search — any `page` switches the response
 *  to StockSearchPage. `sort` is a lots-table column key (backend whitelist). */
export interface StockSearchPageParams extends StockSearchParams {
  page: number;
  pageSize: number;
  sort?: string;
  dir?: "asc" | "desc";
}

/** Paged lot rows (no `parts` — a whole-result aggregate the admin doesn't use). */
export interface StockSearchPage {
  rows: StockSearchLot[];
  total: number;
}

function stockSearchQuery(params: StockSearchParams & Partial<StockSearchPageParams>): string {
  const qs = new URLSearchParams();
  for (const v of params.supplierCode ?? []) qs.append("supplierCode", v);
  if (params.partNo) qs.set("partNo", params.partNo);
  if (params.drawingNo) qs.set("drawingNo", params.drawingNo);
  for (const v of params.shelfCode ?? []) qs.append("shelfCode", v);
  for (const v of params.zone ?? []) qs.append("zone", v);
  for (const v of params.brand ?? []) qs.append("brand", v);
  for (const v of params.location ?? []) qs.append("location", v);
  if (params.dateCodeFrom) qs.set("dateCodeFrom", params.dateCodeFrom);
  if (params.dateCodeTo) qs.set("dateCodeTo", params.dateCodeTo);
  if (params.page !== undefined) qs.set("page", String(params.page));
  if (params.pageSize !== undefined) qs.set("pageSize", String(params.pageSize));
  if (params.sort) qs.set("sort", params.sort);
  if (params.dir) qs.set("dir", params.dir);
  return qs.toString();
}

/** Stock totals for the summary header (follows the search filters). */
export interface StockSearchSummary {
  partCount: number;
  lotCount: number;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
  shelfCount: number;
  lastUpdateDate: string | null;
  /** Outdated threshold in force (flow config outdatedStockYears). */
  outdatedYears: number;
  outdatedPartCount: number;
  outdatedLotCount: number;
  outdatedQty: number;
}

/** Distinct filter values present in the current stock (for dropdowns). */
export interface StockSearchOptions {
  brands: string[];
  zones: string[];
  shelves: { code: string; displayName?: string | null; zone: string | null }[];
  locations: { orgId: number | null; subInventoryCode: string | null; description: string | null; officeCode: string | null; label: string | null }[];
}

// ---- per-shelf inventory import (spec 2026-11-13-uat-inventory-tools) ----

/** (org, sub-inventory) pairs a shelf import may target (scope-restricted). */
export interface ShelfOrgOptions {
  pairs: { orgId: number; code: string; description: string | null }[];
}

export interface ShelfInventoryImportRow {
  wclItemNo: string;
  dateCode?: string | null;
  /** Optional lot identity field — blank/null; distinct drawing_no = distinct lot. */
  drawingNo?: string | null;
  qty: number;
}

export interface ShelfInventoryImportPayload {
  shelfCode: string;
  orgId: number;
  subInventoryCode: string;
  rows: ShelfInventoryImportRow[];
}

export interface ShelfInventoryImportResult {
  ok: boolean;
  inserted: number;
  merged: number;
  errors: { row: number; message: string }[];
}

// ---- issues ----

export interface MismatchListRow {
  itemId: string;
  receivingOrderId: string;
  batchNo: string;
  invoiceId: string;
  invoiceNo: string;
  partNo: string;
  wclItemNo: string | null;
  supplierCode: string | null;
  reason: string | null;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchText: string | null;
  note: string | null;
  source: "hk" | "cn";
}

// ---- outdated date-code scan warnings (spec 2026-10-07) ----

export interface OutdatedWarningRow {
  id: string;
  orderKind: "picking" | "putaway";
  orderId: string;
  orderNo: string | null;
  orderItemId: string | null;
  packageId: string | null;
  supplierCode: string;
  supplierName: string | null;
  wclItemNo: string | null;
  partNo: string | null;
  dateCode: string;
  limitMonths: number;
  qty: number | null;
  scannedBy: string;
  scannedByName: string | null;
  scannedAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolutionNote: string | null;
}

export interface OutdatedWarningListParams {
  /** Absent = all. */
  resolved?: boolean;
  orderKind?: "picking" | "putaway";
}

// ---- task assignments (per-flow assignee editing, spec 2026-11-01) ----

/** Flows the admin task-assignment endpoint accepts. */
export type TaskAssignmentFlow =
  | "receiving-cn"
  | "picking"
  | "label-printing"
  | "labeling"
  | "label-check"
  | "put-away"
  | "put-away-cn"
  | "pack"
  | "packaging"
  | "put-back";

/** GET /admin/task-assignments?flow= row — id/label/status/assignee are
 *  guaranteed; any other keys are flow-specific context rendered as-is. */
export interface TaskAssignmentRow {
  id: string;
  label: string;
  status: string;
  /** Username of the assignee, null = unassigned (visible to everyone). */
  assignee: string | null;
  [key: string]: unknown;
}

/** GET /admin/users row (assignee dropdown source). */
export interface AdminUserRow {
  id: string;
  username: string;
  displayName: string;
  groupCodes: string[];
}

/** GET /admin/cancel-records row — the cancel-invoice ingest log
 *  (spec 2026-11-07-cancel-invoice-putback-design.md). */
export interface CancelRecordRow {
  id: string;
  source: "cancel_invoice" | "cancel_invoice_tn";
  sourceId: string;
  invoiceNum: string | null;
  tnLineId: number | null;
  orderNo: string | null;
  pickingOrderId: string | null;
  /** Transfer-order matches (TN cancels on internal transfer orders) — the
   *  invoice/TN cell links here when there is no picking-order match. */
  transferOrderNo: string | null;
  transferOrderId: string | null;
  outcome: string; // cancelled | cancelled_with_putback | ignored | no_match | error
  message: string | null;
  status: string; // done | error
  /** Corrected invoice the office raised instead (admin-entered, nullable). */
  replacementOrderNo: string | null;
  /** Resolved picking order id for the replacement (null when unknown/ambiguous). */
  replacementOrderId: string | null;
  sourceTs: string;
  createdDate: string;
  lastUpdateDate: string;
  putBackTasks: number;
  /** Put-back tasks waiting for the admin confirm (hidden from the PDA). */
  awaitingPutBacks: number;
}

/** GET /admin/cancel-records/:id/transferable — one cancelled line with its
 *  put-back packages by disposition (spec 2026-12-09-cancel-line-transfer). */
export interface CancelTransferableLine {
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
  /** How this line transfers (see backend TransferableLine). */
  path: "packages" | "allocate";
  /** Matching open item on the target order (null = target has no such part). */
  targetItemId: string | null;
  targetItemQty: number | null;
  targetItemPickedQty: number | null;
}

export interface CancelTransferableResult {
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
  targetError: "target_order_not_found" | "target_order_ambiguous" | "target_order_not_open" | null;
  lines: CancelTransferableLine[];
}

/** POST /admin/cancel-records/:id/transfer result. */
export interface CancelTransferResult {
  recordId: string;
  pickingItemId: string;
  targetOrderId: string;
  targetOrderNo: string;
  targetItemId: string;
  /** Which path ran (see backend TransferCancelLineResult). */
  path: "packages" | "allocate";
  packages: number;
  qty: number;
  tasksTransferred: number;
}

/** GET /admin/internal-transfer-orders row — upstream-synced transfer order
 *  with per-order item aggregates. */
export interface InternalTransferOrderRow {
  id: string;
  orderNo: string;
  fromOrgId: number | null;
  fromSubInventoryCode: string | null;
  toOrgId: number | null;
  toSubInventoryCode: string | null;
  status: string; // pending | allocated | picking | issue | finished
  allocationStatus: string; // unallocated | partial | allocated
  /** Lines with promised picking demand (2026-11-17 allocation-supply model). */
  promisedItems: number;
  customerName: string | null;
  remark: string | null;
  createdDate: string;
  lastUpdateDate: string;
  itemCount: number;
  totalQty: number;
  pickedQty: number;
  allocatedQty: number;
}

/** One allocation row embedded on a transfer item line (detail payload) —
 *  shaped like PickingItemRow's allocations so the items table reuses the
 *  shared Allocations*Row / AllocationDetail components. */
export interface InternalTransferAllocationRow {
  id: string;
  transferItemId: string;
  qty: number;
  manual: boolean;
  sourceType: "lot" | "receiving-item" | "receiving-order";
  inventoryLotId: string | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  /** Receiving ctn no (box-level dock sources). */
  boxId: string | null;
  lot: {
    id: string;
    shelfCode: string | null;
    shelfDisplayName?: string | null;
    shelfWarning: string | null;
    boxId: string | null;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    totalQty: number;
    allocatedQty: number;
    availableQty: number;
    /** parts.brand of the lot's part — per-brand date-code display
     *  (spec 2026-11-24). Null when the part isn't in the local master. */
    brand?: string | null;
  } | null;
  receiving: {
    orderId: string;
    batchNo: string;
    invoiceNo: string | null;
    partNo: string | null;
    poNo: string | null;
    receivedQty: number | null;
    dateCode: string | null;
    coo: string | null;
  } | null;
  /** Batch no for order-level dock rows (no invoice line to embed). */
  orderLevelBatchNo: string | null;
  /** Source date code (canonical YYWW) older than the outdatedStockYears
   *  threshold (spec 2026-10-20). */
  outdated: boolean;
}

/** POST /admin/internal-transfer-orders/:id/reallocate summary. */
export interface TransferAllocateSummary {
  demands: number;
  fullyAllocated: number;
  partiallyAllocated: number;
  allocationsCreated: number;
  allocationsRemoved: number;
  skippedReceivingSources: number;
  changed: boolean;
  durationMs: number;
}

/** GET /admin/internal-transfer-orders/:id order header (no aggregates). */
export interface InternalTransferOrderDetailRow
  extends Omit<InternalTransferOrderRow, "itemCount" | "totalQty" | "pickedQty" | "allocatedQty" | "promisedItems"> {
  prioritySeq: number;
  issueReason: string | null;
  issueQty: number | null;
  issueNote: string | null;
  issueRemark: string | null;
  issueReportedAt: string | null;
  additionalData: Record<string, unknown> | null;
}

/** GET /admin/internal-transfer-orders/:id item line. */
export interface InternalTransferItemRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  /** Qty promised to picking demand (2026-11-17 allocation-supply model). */
  promisedQty: number;
  /** Comma-joined picking order nos holding the promise (null when none). */
  promisedOrders: string | null;
  status: string; // pending | picked
  poNo: string | null;
  lineId: number | null;
  lineNumber: number | null;
  additionalData: Record<string, unknown> | null;
  allocations: InternalTransferAllocationRow[];
  createdDate: string;
  lastUpdateDate: string;
}

// ---- part availability (stock lots + open receiving sources for a part) ----

export interface PartAvailabilityStockRow {
  lotId: string;
  orgId: number | null;
  subInventoryCode: string | null;
  shelfCode: string | null;
  shelfDisplayName?: string | null;
  boxId: string | null;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  dateCodeExact?: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** parts.brand of the lot's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand?: string | null;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
  /** Satisfies the requested org / sub-inventory context (incl. share-group siblings). */
  matched: boolean;
  /** False when shelf_code is missing from shelves — new pins are rejected (409 shelf_not_found). */
  shelfKnown: boolean;
}

export interface PartAvailabilityReceivingRow {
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
  orgId: number | null;
  subInventoryCode: string | null;
  ctnNo: string | null;
  dateCode: string | null;
  /** parts.brand of the line's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand?: string | null;
  matched: boolean;
}

export interface PartAvailabilityTransferRow {
  internalTransferItemId: string;
  transferOrderId: string;
  transferOrderNo: string;
  poNo: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  /** Qty this transfer line can still supply (promised − picked). */
  available: number;
  /** Satisfies the requested org / sub-inventory context. */
  matched: boolean;
}

export interface PartAvailability {
  stock: PartAvailabilityStockRow[];
  /** Empty when the warehouse config disallows allocation from receiving dock stock. */
  receiving: PartAvailabilityReceivingRow[];
  /** Internal transfer lines that can supply this part (2026-11-17). */
  transferSupply: PartAvailabilityTransferRow[];
  dockStockAllowed: boolean;
  /** Server-resolved dialog context when `pickingItemIds` / `transferItemIds`
   *  were passed: the transfer-source partition for tn lines, the tn-converted
   *  from_ pair for internal transfer items, the order pair otherwise. Null
   *  when the caller-passed context applies. */
  context: { orgId: number | null; subInventoryCode: string | null } | null;
}

// ---- part demand (open picking items needing a part) ----

export interface PartDemandRow {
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
  /** Qty this row holds from the `fromReceivingItemId` context (re-allocate form). */
  fromItemQty: number;
  /** The order is open on a PDA — the re-allocate form rejects the whole batch. */
  locked: boolean;
  workingByName: string | null;
}

export interface PartDemand {
  demand: PartDemandRow[];
}

// ---- part allocations (per-order breakdown of a part's allocation rows) ----

export interface PartAllocationRow {
  allocationId: string;
  /** Which demand world holds the row — picking or internal transfer. */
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
  shelfDisplayName?: string | null;
  boxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  /** Source date code (canonical YYWW) older than the outdatedStockYears
   *  threshold (spec 2026-10-20). */
  outdated: boolean;
  /** The holding order is open on a PDA — transfer/remove is rejected (409 lock_held). */
  locked: boolean;
  workingByName: string | null;
}

export interface PartAllocations {
  allocations: PartAllocationRow[];
}

// ---- picking-item allocate form -----------------------------------------

/** Desired FINAL total from one source for the picking item (0 releases it). */
export interface AllocateFormInput {
  inventoryLotId?: string | null;
  receivingInvoiceItemId?: string | null;
  qty: number;
  /** Pin above the source's availability, reclaiming the shortfall. */
  override?: boolean;
}

export interface AllocateFormResult {
  pickingItemId: string;
  /** qty − Σ packages: the ceiling Σ allocations may not pass. */
  openQty: number;
  /** Σ allocations for the item after the change. */
  allocated: number;
  changed: { key: string; inventoryLotId: string | null; receivingInvoiceItemId: string | null; from: number; to: number }[];
}

/** Grouped allocate-form result: the per-source group totals split per line. */
export interface AllocateGroupResult {
  partNo: string;
  itemIds: string[];
  /** Σ (qty − Σ packages) over the group. */
  openQty: number;
  /** Σ allocations over the group after the change. */
  allocated: number;
  changed: {
    key: string;
    pickingItemId: string;
    inventoryLotId: string | null;
    receivingInvoiceItemId: string | null;
    from: number;
    to: number;
  }[];
}

// ---- receiving item re-allocation form -------------------------------------

/** Desired FINAL totals per picking item (0 releases the row). */
export interface ReallocateDemandInput {
  pickingItemId: string;
  qty: number;
}

export interface ReallocateDemandResult {
  itemId: string;
  /** The pool size (receivedQty - pickedQty). */
  available: number;
  /** Σ holdings across every row after the change. */
  fromItemQty: number;
  changed: { pickingItemId: string; orderNo: string; from: number; to: number }[];
}

// ---- flow config (warehouse_config row "flow") ----

export interface SubInventoryPatternRuleRow {
  /** po_no glob pattern: "*" matches any run — "319*" prefix, "*W" suffix. */
  poNoPattern: string;
  /** sub_inventory_code stamped on matching items. */
  subInventoryCode: string;
}

export interface SubInventoryRuleGroupRow {
  /** Item org_ids the group applies to. */
  orgIds: number[];
  /** Ordered glob patterns, first match wins. */
  patterns: SubInventoryPatternRuleRow[];
  /** Stamped when the org matches but no pattern does; null = leave unchanged. */
  default: string | null;
}

export interface FromSubinventoryOrgGroupRow {
  /** Converted org_id used for allocation matching. */
  orgId: number;
  /** Exact additional_data.from_subinventory codes (case-sensitive). */
  fromSubinventories: string[];
}

export interface FlowConfigState {
  /** Effective config currently in force on the backend. */
  config: {
    steps: Record<string, { enabled: boolean }>;
    pickingAllocation: { allowDockStock: boolean };
    putAway: { autoCreateTasks: boolean; suggestShelf: "existing-stock" | "off"; skipScan?: boolean };
    /** Goods-verify mode: "confirm" (one-press pure confirmation) | "count"
     *  (PDA blind-counts per line; admin compares against live totals and
     *  confirms/rejects). Optional — backends predating the key omit it. */
    goodsVerify?: { mode?: "confirm" | "count" };
    /** Label apply+verify placement (spec 2026-11-28-labeling-apply-verify);
     *  top-level — the backend hoists steps.labeling.applyMode out of steps.
     *  Optional — backends predating the key omit it (= "labeling"). */
    labelingApplyMode?: "labeling" | "inline";
    /** Per-box packaging entries gate (spec 2026-11-23-packaging-per-box-
     *  entries); top-level — the backend hoists steps.packaging.boxEntries
     *  out of steps. Optional — backends predating the key omit it (= false). */
    packagingBoxEntries?: boolean;
    /** Org partitions this warehouse accepts; [] = all orgs (no filtering). */
    allowedOrgIds: number[];
    /** Stock age threshold (years) for the stock-search outdated count. */
    outdatedStockYears: number;
    /** Confirm-arrival sub-inventory defaulting rule groups. */
    receivingSubInventoryRules: SubInventoryRuleGroupRow[];
    /** Transfer-order from_subinventory → org conversion groups. */
    pickingFromSubinventoryOrgs: FromSubinventoryOrgGroupRow[];
    /** Display template for lot date code / lot code / COO / COW. */
    dateCodeDisplayTemplate: string;
    /** Display template for the receiving order name (list/detail titles). */
    receivingOrderNameTemplate: string;
    /** Per-PDA-list {title, meta} display templates (fully resolved). */
    pdaListTemplates: Record<string, { title: string; meta: string }>;
    /** PDA view config overrides as stored (validated partial). */
    pdaViewConfig?: {
      lists?: Record<string, { title?: string; meta?: string[]; chip?: string }>;
      receivingDetail?: { defaultGrouping?: string; itemFields?: string[]; expandedFields?: string[] };
      pickingDetail?: { itemFields?: string[]; expandedFields?: string[]; mergeByPart?: boolean };
      putAwayDetail?: { itemFields?: string[]; expandedFields?: string[] };
    };
    /** Picking shelf-scan mode ("off" | "require-match" | "require-any"). */
    pickingShelfScan: "off" | "require-match" | "require-any";
    /** Label/upstream (receiving enclave) date-code format; canonical storage
     *  downstream of receiving is always YYWW (spec 2026-10-22). */
    dateCodeFormat: "wwyy" | "yyww";
    /** Week convention for human/customer-facing rendering only; canonical
     *  storage and supplier decode stay ISO (spec 2026-12-02). */
    dateCodeWeekConvention?: "iso" | "sunday";
    /** Per-brand display date-code formats (spec 2026-11-24): parts.brand →
     *  "wwyy" | "yyww" | "yymm" | "yymmdd" | "mmyy"; display-only, canonical
     *  storage stays YYWW. Optional — backends predating the key omit it (=
     *  {}). */
    dateCodeBrandFormats?: Record<string, "wwyy" | "yyww" | "yymm" | "yymmdd" | "mmyy">;
    /** Admin picking-list download options (spec 2026-12-15): item order +
     *  whether the 同行/分行 date-code picker shows at download. Optional —
     *  backends predating the key omit it (= defaults). */
    pickingList?: { itemOrder?: "line" | "partNo"; dateCodeLayoutOption?: boolean };
    /** CN receiving extras. Optional — backends predating the key omit it
     *  (= default off). */
    receivingCn?: { directPutAway?: boolean };
  };
  /** Raw warehouse_config row value (partial JSON as stored). */
  stored: Record<string, unknown>;
  /** True when the FLOW_CONFIG env override is active — DB edits don't apply. */
  envOverride: boolean;
  /** PUT only: false when the env override blocked runtime apply. */
  applied?: boolean;
}

// ---- customer receiving (CN) workflow uploads (spec 2026-10-16) ----

/** receiving_cn_workflows row (one customer-receiving upload tracking entry). */
export interface CnWorkflowRow {
  id: string;
  phase: "excel" | "pdf";
  /** CN 編號 — becomes the receiving order batch_no on finalization. */
  invoiceNo: string;
  supplier: string;
  filename: string;
  docpalDocumentId: string | null;
  docpalProcessId: string | null;
  docpalBusinessKey: string | null;
  status: "workflow_running" | "completed" | "failed" | "cancelled";
  error: string | null;
  createdBy: string;
  createdDate: string;
  lastUpdateDate: string;
}

export interface CnWorkflowListParams {
  status?: string;
  page?: number;
  pageSize?: number;
}

function cnWorkflowQuery(params: CnWorkflowListParams): string {
  const qs = new URLSearchParams();
  if (params.status) qs.set("status", params.status);
  if (params.page !== undefined) qs.set("page", String(params.page));
  if (params.pageSize !== undefined) qs.set("pageSize", String(params.pageSize));
  const s = qs.toString();
  return s ? `?${s}` : "";
}

// Multipart upload helpers (the JSON api client can't send FormData) — same
// pattern as utils/print.ts: own fetch with the admin token from localStorage.
function cnApiBaseUrl(): string {
  return (useRuntimeConfig().public.apiBaseUrl as string).replace(/\/+$/, "");
}

function cnAuthHeaders(): Record<string, string> {
  const token = import.meta.client ? localStorage.getItem("admin_token") : null;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** GET /admin/picking-orders/:id/picking-list-document — the picking-list
 *  document model as JSON for the client-side PNG print renderer
 *  (utils/documentPrintPicking.ts). Read-only, no in-request recompute —
 *  same contract as the picking-list xlsx route. Plain fetch (not the
 *  useApi client) so the print dialog can call it like the other document
 *  helpers. */
export async function getPickingListDocument(
  orderId: string,
  opts: {
    dateCodes?: "per-row" | "same-row";
    /** Current admin items-table column sort (owner request 2026-12-21) —
     *  the download / PNG print follow the page order. Omit → the flow
     *  config pickingList.itemOrder default. */
    sort?: string;
    dir?: "asc" | "desc";
  } = {}
): Promise<PickingListDocument> {
  const qs = new URLSearchParams();
  if (opts.dateCodes === "same-row") qs.set("dateCodes", "same-row");
  if (opts.sort) {
    qs.set("sort", opts.sort);
    qs.set("dir", opts.dir === "desc" ? "desc" : "asc");
  }
  const query = qs.toString();
  const res = await fetch(
    `${cnApiBaseUrl()}/admin/picking-orders/${encodeURIComponent(orderId)}/picking-list-document${query ? `?${query}` : ""}`,
    { headers: cnAuthHeaders() }
  );
  if (!res.ok) {
    const text = (await res.text()).trim();
    throw new Error(text || `Request failed (${res.status})`);
  }
  return (await res.json()) as PickingListDocument;
}

/** POST /admin/receiving-cn/pdf — the scanned receiving confirmation PDF(s)
 *  only (phase 2: DocPal OCR extracts the data inside the workflow). One or
 *  more PDFs per upload — all are kicked under the same workflow. 400
 *  file_required / invalid_file_type; 502 docpal_workflow: …; 500
 *  docpal_workflow_token_not_configured /
 *  docpal_workflow_definition_not_configured. Returns the created workflow
 *  row. */
export async function submitCnPdfUpload(files: File[]): Promise<CnWorkflowRow> {
  const form = new FormData();
  for (const file of files) form.append("file", file, file.name);
  const res = await fetch(`${cnApiBaseUrl()}/admin/receiving-cn/pdf`, {
    method: "POST",
    headers: cnAuthHeaders(),
    body: form,
  });
  if (!res.ok) {
    const text = (await res.text()).trim();
    throw new Error(text || `Request failed (${res.status})`);
  }
  return (await res.json()) as CnWorkflowRow;
}

/** One locally decoded Excel receiving confirmation (spec
 *  docs/superpowers/specs/2026-11-08-receiving-cn-excel-local-upload-design.md).
 *  `payload` uses the sheet wire contract: item poNo carries the 訂單號,
 *  orderNo the 发货项. */
export interface CnExcelFileEntry {
  filename: string;
  /** Truck-manifest (車單) file: ONE order with every invoice on it, created
   *  arrived (`in_hand`) with the CN put-away task — no confirm/scan step
   *  (spec 2026-11-17-receiving-cn-manifest-single-order-design.md).
   *  "packlist" = KOA Packlist (spec 2026-11-24-receiving-cn-koa-packlist-
   *  upload-design.md): same invoices[] payload, but ONE pending order — the
   *  confirm → scan chain runs. Omitted = a single-invoice confirmation
   *  sheet → one pending order on the scan chain. */
  mode?: "manifest" | "packlist";
  /** Drives the `[brand]-yyyymmdd-seq` batch/invoice numbering (confirmation
   *  and KOA packlist files — manifest orders number from the truck Ref :).
   *  Blank = derived server-side from the first item's parts-master brand. */
  brand?: string;
  payload: unknown;
}

/** POST /admin/receiving-cn/excel — the verified payloads the browser decoded
 *  from the customer receiving Excel file(s). One upload creates every file's
 *  order in one transaction (confirmation files → pending orders for the
 *  confirm + PDA receiving-scan chain; manifest files → one arrived order with
 *  the put-away task, N invoices); 400 invalid_payload on shape errors. */
export async function submitCnExcelUpload(
  files: CnExcelFileEntry[]
): Promise<{ orders: { id: string; batchNo: string }[] }> {
  const res = await fetch(`${cnApiBaseUrl()}/admin/receiving-cn/excel`, {
    method: "POST",
    headers: { ...cnAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ files }),
  });
  if (!res.ok) {
    const text = (await res.text()).trim();
    throw new Error(text || `Request failed (${res.status})`);
  }
  return (await res.json()) as { orders: { id: string; batchNo: string }[] };
}

// ---- customer receiving (CN) orders (synced receiving_orders_cn rows) ----

/** Finalized CN receiving order row (kind "order"). */
export interface CnOrderRow {
  kind: "order";
  /** receiving_orders_cn.batch_no — the CN 編號; also the detail route param. */
  batchNo: string;
  invoiceNo: string;
  supplier: string;
  /** receiving_orders_cn.status (pending | scanning | in_hand | clear). */
  status: string;
  deliveryDate: string | null;
  arrivedAt: string | null;
  arrivedBy: string | null;
  /** Display name of arrivedBy when resolvable from the users row. */
  arrivedByName: string | null;
  /** put_away_tasks_cn.status, null when no task exists yet. */
  putAwayStatus: "pending" | "completed" | null;
  docpalBusinessKey: string | null;
  /** true = the latest workflow for this batch is parked in `verify` —
   *  the order was pulled/created but the admin has not confirmed it yet
   *  (確認收貨 on the detail page flips the workflow to completed). */
  verifyPending: boolean;
  createdDate: string;
}

/** Upload whose DocPal workflow is still running — merged above the order
 *  rows in the list; never clickable, no detail page (kind "pending"). */
export interface CnPendingRow {
  kind: "pending";
  /** receiving_cn_workflows id — the remove-failed-upload action targets it. */
  id: string;
  /** NULL until DocPal returns data — the row shows `filename` instead. */
  batchNo: string | null;
  invoiceNo: string | null;
  supplier: string | null;
  filename: string | null;
  /** "processing" while the workflow runs; "failed"/"cancelled" pass through. */
  status: string;
  error: string | null;
  docpalBusinessKey: string | null;
  createdDate: string;
}

export interface CnOrderListResult {
  rows: CnOrderRow[];
  /** Order rows only — pending rows are extra and don't count toward paging. */
  total: number;
  pending: CnPendingRow[];
}

/** receiving_invoice_items_cn row on the order detail. */
export interface CnOrderItemRow {
  id: string;
  receivingInvoiceId: string;
  invoiceNo: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  putAwayQty: number;
  ctnNo: string | null;
  packingListNum: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  /** Where this item has been put away (shelf/box + qty per location). */
  putAwayLocations: { shelfCode: string | null; boxId: string | null; qty: number }[];
  /** Resolved suggestion (user override ?? computed); null = none. */
  suggestedShelf: string | null;
  /** Item-level upstream extras jsonb passthrough. */
  additionalData?: Record<string, unknown> | null;
  /** Order-level upstream extras jsonb passthrough. */
  orderData?: Record<string, unknown> | null;
  /** PDA receiving-scan outcome: null = unresolved, else ok | warning | error. */
  scanStatus?: "ok" | "warning" | "error" | null;
  /** Physically scanned qty (null until scanned). */
  scanQty?: number | null;
  /** qty_mismatch (auto warning) | missing | damaged | wrong_part | other. */
  scanReason?: string | null;
  scanNote?: string | null;
  scannedBy?: string | null;
  scannedAt?: string | null;
}

export interface CnOrderDetail {
  order: {
    id: string;
    batchNo: string;
    status: string;
    deliveryDate: string | null;
    arrivedAt: string | null;
    arrivedBy: string | null;
    arrivedByName: string | null;
    /** Display names of the users who scanned this order's items (distinct,
     *  comma-joined; null until the PDA scan step writes scanned_by). Falls
     *  back to the assignee in the Excel export's 收貨人 line. */
    scannedByNames?: string | null;
    orgId: number;
    dateCode: string | null;
    createdDate: string;
    /** Assigned username (spec 2026-11-01). Optional — backends predating the
     *  task-assignee feature omit it. */
    assignee?: string | null;
  };
  invoices: { id: string; invoiceNo: string; totalQty: number | null; totalCtn: number | null; deliveryDate: string | null }[];
  items: CnOrderItemRow[];
  putAway: { id: string; status: string } | null;
  /** Matched upload workflow — header fields the _cn tables don't carry; the
   *  Excel export falls back to these. */
  workflow: {
    supplier: string | null;
    receivedOffice: string | null;
    receiptNo: string | null;
    invoiceNo: string | null;
    receivedDate: string | null;
  } | null;
}

// ---- audit logs (transaction_logs rows for an order + its child entities) ----

export interface TransactionLogRow {
  id: string;
  entityType: string;
  entityId: string;
  fromState: string | null;
  toState: string;
  actorId: string | null;
  actorName: string | null;
  metadata: Record<string, unknown>;
  createdDate: string;
}

export interface OrderLogsParams {
  page: number;
  pageSize: number;
  q: string;
  sort: string;
  dir: "asc" | "desc";
}

export interface ReceivingPutAwayLogRow {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  shelfCode: string | null;
  boxId: string | null;
}

export interface OrderLogsPage {
  rows: TransactionLogRow[];
  total: number;
  /** Receiving orders only: the order's current put-away state — net ledger
   *  quantity per part × shelf × box (reversals netted out). */
  putAway?: ReceivingPutAwayLogRow[];
}

// ---- lot history (stock-search drill-down) ----

export interface LotHistorySummary {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  shelfCode: string | null;
  boxId: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  totalQty: number;
  allocatedQty: number;
  createdDate: string;
}

export interface LotHistorySource {
  receivingInvoiceItemId: string;
  receivingOrderId: string;
  batchNo: string;
  partNo: string;
  qty: number;
  createdDate: string;
}

export interface LotHistoryMovement {
  id: string;
  txnType: string;
  qtyType: string;
  qtyDelta: number;
  shelfCode: string | null;
  boxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  referenceType: string | null;
  referenceId: string | null;
  receivingInvoiceItemId: string | null;
  actorId: string | null;
  actorName: string | null;
  txnReason: string | null;
  metadata: Record<string, unknown>;
  txnAt: string;
  pickingOrderId: string | null;
  pickingOrderNo: string | null;
  shippingBoxId: string | null;
  receivingBatchNo: string | null;
}

export interface LotHistory {
  lot: LotHistorySummary;
  sources: LotHistorySource[];
  movements: LotHistoryMovement[];
}

// ---- item ledger (item-ledger page: per-part stock + in/out history) ----

export interface PartLedgerPart {
  partNo: string;
  wclItemNo: string;
  description: string | null;
  brand: string;
}

export interface PartLedgerStockRow {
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
}

export interface PartLedgerTransaction {
  id: string;
  txnType: string;
  qtyType: string;
  qtyDelta: number;
  shelfCode: string | null;
  shelfDisplayName: string | null;
  boxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  referenceType: string | null;
  referenceId: string | null;
  actorName: string | null;
  txnReason: string | null;
  txnAt: string;
  pickingOrderId: string | null;
  pickingOrderNo: string | null;
  receivingOrderId: string | null;
  receivingBatchNo: string | null;
}

export interface PartLedger {
  part: PartLedgerPart | null;
  stock: PartLedgerStockRow[];
  totals: { totalQty: number; allocatedQty: number; availableQty: number };
  /** Newest first, capped at 1000 rows server-side. */
  transactions: PartLedgerTransaction[];
}

function logsQuery(p: OrderLogsParams): string {
  const qs = new URLSearchParams();
  qs.set("page", String(p.page));
  qs.set("pageSize", String(p.pageSize));
  if (p.q) qs.set("q", p.q);
  if (p.sort) qs.set("sort", p.sort);
  qs.set("dir", p.dir);
  return `?${qs}`;
}

/** List filters/paging for /picking-orders and /receiving-orders (both return
 *  { rows, total }; page/pageSize convert to limit/offset, omitted = full
 *  list). `sort` is a backend-whitelisted column key. */
export interface OrderListParams {
  /** Any-of status filter (comma-joined for the wire), both lists. */
  status?: string[];
  /** Picking only: order types, any-of (comma-joined for the wire). */
  type?: string[];
  search?: string;
  /** Receiving only: hide orders with no invoices (upstream placeholders). */
  hasInvoices?: boolean;
  page?: number;
  pageSize?: number;
  sort?: string;
  dir?: "asc" | "desc";
  /** Picking only: delivery-date range bounds (YYYY-MM-DD, inclusive). */
  deliveryDateFrom?: string;
  deliveryDateTo?: string;
}

function orderListQuery(params: OrderListParams): string {
  const qs = new URLSearchParams();
  if (params.status?.length) qs.set("status", params.status.join(","));
  if (params.type?.length) qs.set("type", params.type.join(","));
  if (params.search) qs.set("search", params.search);
  if (params.hasInvoices) qs.set("hasInvoices", "1");
  if (params.deliveryDateFrom) qs.set("deliveryDateFrom", params.deliveryDateFrom);
  if (params.deliveryDateTo) qs.set("deliveryDateTo", params.deliveryDateTo);
  if (params.page !== undefined && params.pageSize !== undefined) {
    qs.set("limit", String(params.pageSize));
    qs.set("offset", String((Math.max(1, params.page) - 1) * params.pageSize));
  }
  if (params.sort) {
    qs.set("sort", params.sort);
    qs.set("dir", params.dir ?? "asc");
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export function useFlowApi() {
  const api = useApi();
  return {
    // Picking
    // The backend list endpoints return { rows, total } — the admin tables
    // page/sort/filter server-side; omit page/pageSize for the full list.
    listPickingOrders: (params: OrderListParams = {}) =>
      api.get<{ rows: PickingOrderRow[]; total: number }>(`/picking-orders${orderListQuery(params)}`),
    getPickingOrder: (id: string) => api.get<PickingOrderDetail>(`/picking-orders/${id}`),
    reorderPickingOrders: (orderIds: string[]) =>
      api.post<{ reordered: number }>(`/picking-orders/reorder`, { orderIds }),
    // Manual allocation triggers — both await the scoped recompute in the
    // request. There is no fleet-wide run: allocation is manual-only.
    reallocatePickingOrder: (id: string) =>
      api.post<{ allocation: AllocationRunSummary }>(`/admin/picking-orders/${id}/reallocate`, {}),
    // "Reset order": wipe picked/boxed progress, KEEP allocations (spec
    // 2026-11-07-admin-order-reset-design.md).
    resetPickingOrder: (id: string) =>
      api.post<{ id: string; previousStatus: string; packagesRemoved: number; boxesRemoved: number }>(
        `/admin/picking-orders/${id}/reset`,
        {}
      ),
    // "Cancel VMI order": HARD-deletes a freshly uploaded VMI picking order
    // (owner request 2026-12-09) so the same VMI Ref.No can be re-uploaded.
    // Backend 409s (plain snake-code text) when the order has been touched:
    // not_vmi_picking_order / picking_order_not_pending / picking_order_locked
    // / picking_order_has_allocations / _has_scans / _has_boxes /
    // _has_label_prints / _has_label_jobs / _has_put_backs.
    cancelVmiPickingOrder: (id: string) =>
      api.del<{ id: string; orderNo: string; deleted: boolean }>(`/admin/picking-orders/${id}/vmi`),
    // allocation is null when the scoped recompute failed (same as
    // confirm-arrival) — demand stays stale until the next Re-allocate.
    reallocateReceivingOrder: (id: string) =>
      api.post<{ allocation: AllocationRunSummary | null }>(`/admin/receiving-orders/${id}/reallocate`, {}),
    // "Confirm all allocations" on the receiving detail: flips every related
    // pending picking order to `allocated` server-side (whole-order and
    // invoice-item allocation links). Per-order failures ride the response
    // instead of failing the request.
    confirmReceivingPickingAllocations: (id: string, reason?: string) =>
      api.post<{ confirmed: string[]; failed: { orderNo: string; message: string }[]; total: number }>(
        `/admin/receiving-orders/${id}/confirm-picking-allocations`,
        reason?.trim() ? { reason: reason.trim() } : {}
      ),
    removePickingAllocation: (orderId: string, itemId: string, allocationId: string) =>
      api.del<{ removed: number; qty: number }>(`/admin/picking-orders/${orderId}/items/${itemId}/allocations/${allocationId}`),
    addManualPickingAllocation: (
      orderId: string,
      itemId: string,
      body: { qty: number; inventoryLotId?: string; receivingInvoiceItemId?: string; internalTransferItemId?: string; override?: boolean }
    ) =>
      api.post<{ allocationId: string; qty: number }>(
        `/admin/picking-orders/${orderId}/items/${itemId}/allocations`,
        body
      ),
    // One Confirm for the whole availability modal: every row of the
    // picking-item allocate form in a single all-or-nothing call. Each `qty`
    // is the DESIRED FINAL total from that source; sources omitted keep their
    // current value. 409 allocate_rejected carries per-row `key`
    // (`l:<lotId>` / `r:<receivingItemId>`) + reason.
    allocatePickingItemFromSources: (orderId: string, itemId: string, rows: AllocateFormInput[]) =>
      api.post<AllocateFormResult>(`/admin/picking-orders/${orderId}/items/${itemId}/allocate-form`, { rows }),
    // The same final-state form opened from the GROUPED items view: each `qty`
    // is the desired final GROUP total from that source for every line sharing
    // `partNo`; the backend splits it across the lines (growth in line order,
    // shrink from the last line backwards). Same error codes as allocate-form.
    allocatePickingGroupFromSources: (orderId: string, partNo: string, rows: AllocateFormInput[]) =>
      api.post<AllocateGroupResult>(`/admin/picking-orders/${orderId}/allocate-group`, { partNo, rows }),
    // Order info edit: delivery date, ship-to (country code) and/or the
    // ship-from location pair (orgId + subInventoryCode, set together; both
    // null clears the pair) — one PATCH for the whole info section.
    updatePickingOrder: (id: string, fields: PickingOrderEditFields) =>
      api.patch(`/admin/picking-orders/${id}`, fields),
    // Picked-package scan edit (picking finished view, spec
    // docs/superpowers/specs/2026-12-01-picking-finished-scan-edit-design.md):
    // sets the package's pick-truth scanned batch fields; null clears (falls
    // back to the source snapshot); date code arrives canonical YYWW.
    updatePickingPackageScan: (
      packageId: string,
      fields: Partial<Record<"dateCode" | "lotCode" | "coo" | "cow", string | null>>
    ) => api.patch(`/admin/picking-packages/${packageId}`, fields),
    // Admin status override (spec 2026-09-17-admin-picking-status-override-design.md):
    // any of pending/picking/issue/picking_finished/shipped,
    // no transition guards; a live PDA work lock is force-cleared. changed=false
    // when already the target.
    overridePickingOrderStatus: (id: string, status: string, reason?: string) =>
      api.patch<{ id: string; orderNo: string; status: string; previousStatus: string; changed: boolean }>(
        `/admin/picking-orders/${id}/status`,
        { status, ...(reason?.trim() ? { reason: reason.trim() } : {}) }
      ),
    listSubInventories: () => api.get<SubInventoryRow[]>("/admin/sub-inventories"),
    listCountries: () => api.get<CountryRow[]>("/admin/countries"),

    // Test picking order creator — dropdown sources (customer accounts,
    // inventory labels) + parts master search for the item dialog.
    listCustomerAccounts: () => api.get<CustomerAccountRow[]>("/admin/customer-accounts"),
    listInventoryLabels: () => api.get<InventoryLabelRow[]>("/admin/inventory-labels"),
    searchParts: (params: { q?: string; brand?: string; pageSize?: number }) => {
      const qs = new URLSearchParams({ page: "1", pageSize: String(params.pageSize ?? 20) });
      if (params.q?.trim()) qs.set("q", params.q.trim());
      if (params.brand?.trim()) qs.set("brand", params.brand.trim());
      return api.get<{ rows: PartMasterRow[]; total: number }>(`/admin/parts?${qs}`);
    },
    // CN excel upload verify sweep: batch parts-master existence/brand check
    // (one request per distinct-key batch — POST /admin/parts-lookup,
    // spec 2026-11-08-receiving-cn-excel-local-upload-design.md).
    checkParts: (keys: string[]) =>
      api.post<{ matches: { key: string; found: boolean; brand: string | null }[] }>(
        "/admin/parts-lookup",
        { keys }
      ),
    createTestPickingOrder: (body: TestPickingOrderCreate) =>
      api.post<{ id: string; orderNo: string; items: { id: string; partNo: string; qty: number; lineNumber: number | null }[] }>(
        "/admin/picking-orders/test-create",
        body
      ),
    createVmiPickingOrders: (orders: VmiPickingOrderCreate[]) =>
      api.post<{ created: { id: string; orderNo: string }[] }>(
        "/admin/picking-orders/vmi-create",
        { orders }
      ),
    exportTestPickingOrder: (id: string) =>
      api.get<TestPickingOrderTemplate>(`/admin/picking-orders/${id}/export`),
    deleteTestPickingOrder: (id: string) =>
      api.del<{ deleted: boolean; id: string }>(`/admin/picking-orders/${id}/test`),

    // Receiving
    listReceivingOrders: (params: OrderListParams = {}) =>
      api.get<{ rows: ReceivingOrderRow[]; total: number }>(`/receiving-orders${orderListQuery(params)}`),
    getReceivingOrder: (id: string) => api.get<ReceivingOrderDetail>(`/receiving-orders/${id}`),
    // Related picking orders: every picking order holding allocations (or
    // already-scanned packages) sourced from this receiving order, with
    // per-item allocations/lots/packages and transition logs.
    listReceivingPickingOrders: (id: string) =>
      api.get<{ pickingOrders: ReceivingRelatedPickingOrder[] }>(`/receiving-orders/${id}/picking`),
    // confirm-arrival runs the scoped allocation recompute synchronously;
    // allocation is null when it fell back to the background full recompute.
    confirmReceivingArrival: (id: string) =>
      api.post<ConfirmArrivalResult>(`/receiving-orders/${id}/confirm-arrival`, {}),
    updateReceivingDeliveryDate: (id: string, deliveryDate: string | null) =>
      api.patch(`/admin/receiving-orders/${id}`, { deliveryDate }),
    // Admin status override: any of pending/provisional_received/in_hand/clear,
    // no transition guards. changed=false when already the target.
    overrideReceivingOrderStatus: (id: string, status: string, reason?: string) =>
      api.patch<{ id: string; batchNo: string; status: string; previousStatus: string; changed: boolean }>(
        `/admin/receiving-orders/${id}/status`,
        { status, ...(reason?.trim() ? { reason: reason.trim() } : {}) }
      ),
    updateReceivingItem: (
      id: string,
      fields: Partial<Record<"dateCode" | "lotCode" | "coo" | "cow" | "ctnNo" | "drawingNo", string | null>>
    ) => api.patch(`/admin/receiving-invoice-items/${id}`, fields),

    // Stock-search lot edit (batch): date code, COO, COW, drawing no.
    updateInventoryLot: (
      lotId: string,
      fields: Partial<Record<"dateCode" | "coo" | "cow" | "drawingNo", string | null>>
    ) => api.patch(`/admin/inventory-lots/${lotId}`, fields),

    // Stock-search delete stock: { items: [{ lotId }] } deletes the WHOLE
    // lot (batch bar, requires allocated = 0); { items: [{ lotId, qty }] }
    // deducts qty (per-row 🗑, capped at available). Per-item results —
    // failed items carry an error code, never a silent skip.
    deleteStock: (items: { lotId: string; qty?: number }[]) =>
      api.post<{ results: StockDeleteResult[] }>("/admin/inventory-lots/delete-stock", { items }),

    // Stock-search whole-lot shelf move: the lot (including its allocated
    // qty) moves to the target shelf on the same org/sub-inventory; when the
    // target shelf already holds a lot with the same identity they merge.
    moveLotShelf: (lotId: string, targetShelfCode: string) =>
      api.post<{ sourceLotId: string; targetLotId: string; targetShelfCode: string; merged: boolean }>(
        `/admin/inventory-lots/${lotId}/move-shelf`,
        { targetShelfCode }
      ),

    // Stock-search split-shelf: move a partial (unallocated) qty of one lot
    // to another shelf (reuses the PDA shelf-exchange commit server-side).
    splitLotShelf: (lotId: string, targetShelfCode: string, qty: number) =>
      api.post<{ targetLotId: string; targetTotal: number }>(
        `/admin/inventory-lots/${lotId}/split-shelf`,
        { targetShelfCode, qty }
      ),

    // Customer receiving (CN) workflow upload tracking (admin only).
    listCnWorkflows: (params: CnWorkflowListParams = {}) =>
      api.get<{ rows: CnWorkflowRow[]; total: number }>(`/admin/receiving-cn${cnWorkflowQuery(params)}`),
    getCnWorkflow: (id: string) => api.get<CnWorkflowRow>(`/admin/receiving-cn/${id}`),

    // Customer receiving (CN) orders — the synced receiving_orders_cn world.
    // The list merges still-running workflow uploads (pending[]) above the
    // paged order rows; total counts order rows only. `search` ILIKE-matches
    // batch no / 編號 / supplier across both rows and pending.
    listCnOrders: (
      params: { page?: number; pageSize?: number; search?: string; status?: string[] } = {}
    ) => {
      const qs = new URLSearchParams();
      if (params.search) qs.set("search", params.search);
      // Any-of status filter — repeated params (the backend matches any of
      // the listed statuses).
      for (const s of params.status ?? []) qs.append("status", s);
      if (params.page !== undefined) qs.set("page", String(params.page));
      if (params.pageSize !== undefined) qs.set("pageSize", String(params.pageSize));
      const s = qs.toString();
      return api.get<CnOrderListResult>(`/admin/receiving-cn/orders${s ? `?${s}` : ""}`);
    },
    getCnOrder: (batchNo: string) =>
      api.get<CnOrderDetail>(`/admin/receiving-cn/orders/${encodeURIComponent(batchNo)}`),
    // CN receiving item edit: subset of { dateCode, lotCode, coo, cow, ctnNo,
    // packingListNum, subInventory, suggestedShelf } (null/"" clears, absent =
    // unchanged). 400 when no known keys present; 404 receiving_cn_item_not_found.
    updateCnItem: (
      id: string,
      fields: Partial<
        Record<
          "partNo" | "wclItemNo" | "poNo" | "dateCode" | "lotCode" | "coo" | "cow" | "ctnNo" | "packingListNum" | "subInventory" | "suggestedShelf",
          string | null
        >
      > & { lineQty?: number }
    ) => api.patch<CnOrderItemRow>(`/admin/receiving-cn/items/${id}`, fields),
    // Admin confirm of a pending CN order (pdf path): → scanning (no put-away
    // task — it is created only when the PDA receiving scan finalizes).
    confirmCnOrder: (batchNo: string) =>
      api.post<{ id: string; batchNo: string; putAwayTaskId: string | null }>(
        `/admin/receiving-cn/orders/${encodeURIComponent(batchNo)}/confirm`,
        {}
      ),
    // "Reset order": clear scan/receive/put-away progress, order → pending.
    resetCnOrder: (batchNo: string) =>
      api.post<{ id: string; batchNo: string; previousStatus: string }>(
        `/admin/receiving-cn/orders/${encodeURIComponent(batchNo)}/reset`,
        {}
      ),
    // Remove a terminal failed/cancelled upload's tracking row from the list.
    // 404 receiving_cn_workflow_not_found; 409 workflow_not_removable.
    deleteCnWorkflow: (id: string) =>
      api.del<{ id: string }>(`/admin/receiving-cn/workflows/${id}`),
    // CN order audit log — same page/search/sort convention as the standard
    // receiving order logs.
    listCnOrderLogs: (batchNo: string, params: OrderLogsParams) =>
      api.get<OrderLogsPage>(`/admin/receiving-cn/orders/${encodeURIComponent(batchNo)}/logs${logsQuery(params)}`),

    // Issues (actor comes from the JWT — the backend ignores any body actorId)
    listReceivingMismatches: () => api.get<MismatchListRow[]>("/admin/receiving-mismatches"),
    confirmReceivingMismatch: (itemId: string, source?: "hk" | "cn") =>
      api.post(`/receiving-invoice-items/${itemId}/mismatch/confirm${source === "cn" ? "?source=cn" : ""}`, {}),
    cancelReceivingMismatch: (itemId: string, source?: "hk" | "cn") =>
      api.post(`/receiving-invoice-items/${itemId}/mismatch/cancel${source === "cn" ? "?source=cn" : ""}`, {}),
    resolvePickingIssue: (orderId: string, resolutionNote?: string) => {
      const note = (resolutionNote ?? "").trim();
      return api.post(`/picking-orders/${orderId}/resolve-issue`, note ? { resolutionNote: note } : {});
    },
    reportPickingIssue: (
      orderId: string,
      entry: { reason: string; qty?: number; packSize?: number; note?: string; remark?: string }
    ) => api.post(`/picking-orders/report-issues`, { entries: [{ pickingOrderId: orderId, ...entry }] }),
    reportReceivingMismatch: (
      itemId: string,
      body: { reason: string; mismatchQty?: number; wrongPartNo?: string; mismatchText?: string; note?: string }
    ) => api.post(`/receiving-invoice-items/${itemId}/mismatch`, body),
    removeReceivingItem: (itemId: string) => api.del(`/admin/receiving-invoice-items/${itemId}`),

    // Outdated date-code scan warnings (spec 2026-10-07): the list is newest
    // first; resolution is whole-order (stamps every unresolved row, completes
    // a held order) and returns how many rows were stamped.
    listOutdatedWarnings: (params: OutdatedWarningListParams = {}) => {
      const qs = new URLSearchParams();
      if (params.resolved !== undefined) qs.set("resolved", String(params.resolved));
      if (params.orderKind) qs.set("orderKind", params.orderKind);
      const s = qs.toString();
      return api.get<OutdatedWarningRow[]>(`/admin/outdated-warnings${s ? `?${s}` : ""}`);
    },
    resolveOrderOutdatedWarnings: (orderKind: "picking" | "putaway", orderId: string, note?: string) =>
      api.post<{ resolved: number }>(`/admin/outdated-warnings/resolve-order`, {
        orderKind,
        orderId,
        ...(note?.trim() ? { note: note.trim() } : {}),
      }),

    // Task assignees (spec 2026-11-01): one generic endpoint for every PDA
    // task queue; assignee is a username, null clears it.
    listAdminUsers: () => api.get<AdminUserRow[]>("/admin/users"),
    listTaskAssignments: (flow: TaskAssignmentFlow) =>
      api.get<TaskAssignmentRow[]>(`/admin/task-assignments?flow=${encodeURIComponent(flow)}`),
    setTaskAssignment: (flow: TaskAssignmentFlow, id: string, assignee: string | null) =>
      api.patch<{ ok: true; flow: string; id: string; assignee: string | null }>(`/admin/task-assignment`, {
        flow,
        id,
        assignee,
      }),

    // Cancel-invoice ingest log (spec 2026-11-07): read-only view of the
    // cancel-invoice cron's per-row outcomes.
    listCancelRecords: (params: { source?: string; outcome?: string }) => {
      const q = new URLSearchParams();
      if (params.source) q.set("source", params.source);
      if (params.outcome) q.set("outcome", params.outcome);
      const suffix = q.toString() ? `?${q.toString()}` : "";
      return api.get<CancelRecordRow[]>(`/admin/cancel-records${suffix}`);
    },

    // Confirm gate: the replacement invoice the office raised for the
    // cancelled one, and the release of the awaiting put-back tasks.
    setCancelReplacement: (id: string, replacementOrderNo: string | null) =>
      api.patch<{ id: string; replacementOrderNo: string | null }>(`/admin/cancel-records/${id}`, {
        replacementOrderNo,
      }),

    confirmCancelPutBack: (id: string) =>
      api.post<{ id: string; tasksReleased: number }>(`/admin/cancel-records/${id}/confirm-putback`, {}),

    // Cancel line transfer (spec 2026-12-09): the record's cancelled lines
    // with put-back dispositions + the target-order pre-check, and the
    // whole-line transfer onto the replacement order.
    listCancelTransferable: (id: string, targetOrderNo?: string) => {
      const q = targetOrderNo?.trim() ? `?targetOrderNo=${encodeURIComponent(targetOrderNo.trim())}` : "";
      return api.get<CancelTransferableResult>(`/admin/cancel-records/${id}/transferable${q}`);
    },

    transferCancelLine: (id: string, input: { pickingItemId: string; targetOrderNo: string }) =>
      api.post<CancelTransferResult>(`/admin/cancel-records/${id}/transfer`, input),

    // Internal transfer orders (upstream-synced; read-only until the flow
    // itself lands — spec 2026-09-28-internal-transfer-order-design.md).
    // Server-paged: 1-based page, default 50 rows.
    listInternalTransferOrders: (params: { status?: string; search?: string; page?: number; pageSize?: number }) => {
      const q = new URLSearchParams();
      if (params.status) q.set("status", params.status);
      if (params.search) q.set("search", params.search);
      if (params.page) q.set("page", String(params.page));
      if (params.pageSize) q.set("pageSize", String(params.pageSize));
      const suffix = q.toString() ? `?${q.toString()}` : "";
      return api.get<{ rows: InternalTransferOrderRow[]; total: number }>(`/admin/internal-transfer-orders${suffix}`);
    },
    // `params` — detail items-table ?sort=&dir= (owner 2026-12-23): the
    // column sort rides on the fetch so the DB collation orders the rows
    // (same move as the picking-list ?sort= override); absent → payload
    // default order.
    getInternalTransferOrder: (id: string, params?: { sort?: string; dir?: "asc" | "desc" }) => {
      const q = new URLSearchParams();
      if (params?.sort) {
        q.set("sort", params.sort);
        q.set("dir", params.dir ?? "asc");
      }
      const suffix = q.toString() ? `?${q.toString()}` : "";
      return api.get<{ order: InternalTransferOrderDetailRow; items: InternalTransferItemRow[] }>(
        `/admin/internal-transfer-orders/${encodeURIComponent(id)}${suffix}`
      );
    },
    // Internal transfer stage-1 mutations (spec
    // 2026-11-10-internal-transfer-admin-allocate-design.md): per-order
    // Re-allocate (from_-partition scoped), manual pin add/remove.
    reallocateInternalTransferOrder: (id: string) =>
      api.post<{ allocation: TransferAllocateSummary }>(
        `/admin/internal-transfer-orders/${encodeURIComponent(id)}/reallocate`,
        {}
      ),
    // Admin Confirm/Unconfirm (pending ↔ allocated, work-lock steal on
    // confirm — spec 2026-11-10-internal-transfer-pda-picking §lifecycle).
    setInternalTransferStatus: (id: string, status: "pending" | "allocated") =>
      api.patch<{ id: string; status: string }>(
        `/admin/internal-transfer-orders/${encodeURIComponent(id)}/status`,
        { status }
      ),
    addInternalTransferAllocation: (
      id: string,
      itemId: string,
      input: { qty: number; inventoryLotId?: string; receivingInvoiceItemId?: string }
    ) =>
      api.post<{ allocationId: string; qty: number }>(
        `/admin/internal-transfer-orders/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/allocations`,
        input
      ),
    addInternalTransferAllocationsBatch: (
      id: string,
      itemId: string,
      rows: { qty: number; inventoryLotId?: string; receivingInvoiceItemId?: string }[]
    ) =>
      api.post<{ allocations: { allocationId: string; qty: number }[]; totalQty: number }>(
        `/admin/internal-transfer-orders/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/allocations/batch`,
        { rows }
      ),
    removeInternalTransferAllocation: (id: string, itemId: string, allocationId: string) =>
      api.del<{ removed: number; qty: number }>(
        `/admin/internal-transfer-orders/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/allocations/${encodeURIComponent(allocationId)}`
      ),

    // Flow config (warehouse_config row "flow"; applies at runtime on save
    // unless the FLOW_CONFIG env override is active)
    getFlowConfig: () => api.get<FlowConfigState>("/admin/flow-config"),
    saveFlowConfig: (value: Record<string, unknown>) =>
      api.put<FlowConfigState>("/admin/flow-config", value),

    // Audit logs (server-paged)
    listReceivingOrderLogs: (orderId: string, params: OrderLogsParams) =>
      api.get<OrderLogsPage>(`/admin/receiving-orders/${orderId}/logs${logsQuery(params)}`),
    listPickingOrderLogs: (orderId: string, params: OrderLogsParams) =>
      api.get<OrderLogsPage>(`/admin/picking-orders/${orderId}/logs${logsQuery(params)}`),
    listLotHistory: (lotId: string) => api.get<LotHistory>(`/admin/inventory-lots/${lotId}/history`),

    // Stock search (multi-value filters — each value appended as a repeated
    // query param; the backend treats them as any-of)
    stockSearch: (params: StockSearchParams) =>
      api.get<StockSearchResult>(`/stock-search?${stockSearchQuery(params)}`),
    // Opt-in server-paged variant ({ rows, total }) — the lots table in
    // ungrouped mode; stockSearch (full) stays for group-by and Excel export.
    stockSearchPage: (params: StockSearchPageParams) =>
      api.get<StockSearchPage>(`/stock-search?${stockSearchQuery(params)}`),
    stockSearchOptions: () => api.get<StockSearchOptions>("/stock-search/options"),
    // Per-shelf inventory Excel import (spec 2026-11-13-uat-inventory-tools-
    // design.md) — the modal's org/sub-inventory picker + the row import POST.
    shelfOrgOptions: (shelfCode?: string) =>
      api.get<ShelfOrgOptions>(
        shelfCode
          ? `/admin/shelves/import-inventory/org-options?shelfCode=${encodeURIComponent(shelfCode)}`
          : "/admin/shelves/import-inventory/org-options"
      ),
    importShelfInventory: (payload: ShelfInventoryImportPayload) =>
      api.post<ShelfInventoryImportResult>("/admin/shelves/import-inventory", payload),
    // UAT inventory wipe — always available to admins (type-"DELETE"
    // confirm dialog in the UI is the safeguard); remove before production.
    uatInventoryWipe: () => api.post<{ ok: boolean; deletedLots: number }>("/admin/uat/inventory-wipe"),
    // Same filters as stockSearch ({} = overall totals).
    stockSearchSummary: (params: StockSearchParams = {}) =>
      api.get<StockSearchSummary>(`/stock-search/summary?${stockSearchQuery(params)}`),
    // Part availability for the picking-detail modal (stock lots + open
    // receiving sources, all orgs/sub-inventories). The optional context pair
    // makes every row carry a `matched` flag (same org + same sub-inventory or
    // a sibling in the same share group) so the modal can hide the rest.
    // `pickingItemIds` lets the backend resolve the context itself — a
    // transfer (tn) line searches its additional_data.from_subinventory
    // source partition, not the order's destination pair; `transferItemIds`
    // does the same for internal transfer items (tn-converted from_ pair) —
    // and the response echoes the resolved pair as `context`.
    getPartAvailability: (
      partNo: string,
      wclItemNo?: string | null,
      ctx?: {
        orgId?: number | null;
        subInventoryCode?: string | null;
        pickingItemIds?: string[] | null;
        transferItemIds?: string[] | null;
      }
    ) => {
      const qs = new URLSearchParams();
      qs.set("partNo", partNo);
      if (wclItemNo) qs.set("wclItemNo", wclItemNo);
      if (ctx?.orgId != null) qs.set("orgId", String(ctx.orgId));
      if (ctx?.subInventoryCode) qs.set("subInventoryCode", ctx.subInventoryCode);
      for (const id of ctx?.pickingItemIds ?? []) qs.append("pickingItemId", id);
      for (const id of ctx?.transferItemIds ?? []) qs.append("transferItemId", id);
      return api.get<PartAvailability>(`/admin/part-availability?${qs}`);
    },
    // Open picking-order demand for a part (uncovered remaining qty > 0).
    // Same optional context pair / `matched` flag as getPartAvailability.
    getPartDemand: (
      partNo: string,
      wclItemNo?: string | null,
      ctx?: { orgId?: number | null; subInventoryCode?: string | null; fromReceivingItemId?: string | null }
    ) => {
      const qs = new URLSearchParams();
      qs.set("partNo", partNo);
      if (wclItemNo) qs.set("wclItemNo", wclItemNo);
      if (ctx?.orgId != null) qs.set("orgId", String(ctx.orgId));
      if (ctx?.subInventoryCode) qs.set("subInventoryCode", ctx.subInventoryCode);
      if (ctx?.fromReceivingItemId) qs.set("fromReceivingItemId", ctx.fromReceivingItemId);
      return api.get<PartDemand>(`/admin/part-demand?${qs}`);
    },
    // Per-order breakdown of every allocation row holding a part (spec
    // docs/superpowers/specs/2026-10-14-admin-cross-order-allocation-control-design.md):
    // the availability dialogs' "allocated" counter expands to this list so an
    // admin can transfer or remove a specific order's row in place.
    getPartAllocations: (partNo: string, wclItemNo?: string | null) => {
      const qs = new URLSearchParams();
      qs.set("partNo", partNo);
      if (wclItemNo) qs.set("wclItemNo", wclItemNo);
      return api.get<PartAllocations>(`/admin/part-allocations?${qs}`);
    },
    // Move qty (default: the whole row) from another order's allocation onto
    // this picking item as a manual pin. 404 *_not_found / 409 same_item /
    // lock_held / location_mismatch / over_allocation / 400 invalid_qty.
    transferPickingAllocation: (
      orderId: string,
      itemId: string,
      allocationId: string,
      qty?: number
    ) =>
      api.post<{ pickingItemId: string; allocationId: string; qty: number }>(
        `/admin/picking-orders/${orderId}/items/${itemId}/allocations/transfer`,
        qty === undefined ? { allocationId } : { allocationId, qty }
      ),
    // Item ledger (item-ledger page): current stock lots + totals and the
    // part's in/out movement history (dock + on_hand rows, newest first).
    // partNo or wclItemNo may be blank, not both.
    getPartLedger: (partNo: string, wclItemNo?: string | null) => {
      const qs = new URLSearchParams();
      if (partNo) qs.set("partNo", partNo);
      if (wclItemNo) qs.set("wclItemNo", wclItemNo);
      return api.get<PartLedger>(`/admin/part-ledger?${qs}`);
    },
    // Redistribute one receiving item's dock stock across open picking demand
    // in a single all-or-nothing call. `rows[].qty` is the desired FINAL total
    // from this receiving item (0 releases the row); rows omitted from the
    // body keep their current value. 409 reallocate_rejected carries a per-row
    // `rows: [{pickingItemId, orderNo, reason}]` body.
    reallocateReceivingItemDemand: (receivingOrderId: string, itemId: string, rows: ReallocateDemandInput[]) =>
      api.post<ReallocateDemandResult>(
        `/admin/receiving-orders/${receivingOrderId}/items/${itemId}/reallocate-demand`,
        { rows }
      ),

    // Shipping (per-box — closed, unshipped boxes ready to ship)
    listShippingBoxes: () => api.get<ShippingBoxRow[]>("/shipping-orders"),
    // Order-keyed shipping list: one row per order (box/cart counts).
    listShippingOrderGroups: () => api.get<ShippingOrderGroupRow[]>("/shipping-orders/by-order"),
    // Marks each box shipped (POST /shipping-orders/:boxId/ship). Attempts all
    // ids; on any failure throws an Error whose `failed` property lists the
    // per-box failures ({ id, message }) so callers can surface them.
    shipShippingBoxes: async (boxIds: string[]): Promise<void> => {
      const failed: { id: string; message: string }[] = [];
      for (const id of boxIds) {
        try {
          await api.post(`/shipping-orders/${id}/ship`);
        } catch (e: any) {
          failed.push({ id, message: e?.message ?? String(e) });
        }
      }
      if (failed.length > 0) {
        const err = new Error(failed.map((f) => `${f.id}: ${f.message}`).join("; "));
        (err as any).failed = failed;
        throw err;
      }
    },

    // Goods-verify day-end tasks. The queue/detail reads are auth-protected
    // root routes; confirm/reject are admin-only count-mode actions — 409
    // snake codes: goods_verify_count_mode_disabled / _task_not_counted /
    // _task_incomplete (some line uncounted) / _task_mismatch (count ≠ live).
    listGoodsVerifyTasks: (params: { date?: string; status?: string; shelfCode?: string } = {}) => {
      const qs = new URLSearchParams();
      if (params.date) qs.set("date", params.date);
      if (params.status) qs.set("status", params.status);
      if (params.shelfCode) qs.set("shelfCode", params.shelfCode);
      const s = qs.toString();
      return api.get<GoodsVerifyTaskQueueRow[]>(`/goods-verify-tasks${s ? `?${s}` : ""}`);
    },
    getGoodsVerifyTask: (id: string) => api.get<GoodsVerifyTaskDetail>(`/goods-verify-tasks/${id}`),
    confirmGoodsVerifyTask: (id: string) =>
      api.post<GoodsVerifyTaskQueueRow>(`/admin/goods-verify-tasks/${id}/confirm`, {}),
    rejectGoodsVerifyTask: (id: string) =>
      api.post<GoodsVerifyTaskQueueRow>(`/admin/goods-verify-tasks/${id}/reject`, {}),

    // Per-order ship (admin picking-order detail button): ships every ready
    // box of the order; per-box failures come back in `failed`.
    shipPickingOrder: (orderId: string) =>
      api.post<{ shippedBoxIds: string[]; failed: { boxId: string; message: string }[] }>(
        `/picking-orders/${orderId}/ship`,
        {}
      ),

    // Packaging (打包 — order-keyed queue after verify; confirm takes the
    // box-mode payload (打包記錄 box count + total weight) or the cart-mode
    // payload (one row per 卡板, each box count + weight); 409
    // packaging_not_ready covers double-confirm)
    listPackagingOrders: (status: "pending" | "completed") =>
      api.get<PackagingOrderRow[]>(`/packaging-orders?status=${status}`),
    getPackagingOrder: (orderId: string) =>
      api.get<PackagingOrderDetail>(`/packaging-orders/${orderId}`),
    confirmPackagingOrder: (orderId: string, payload: ConfirmPackagingPayload) =>
      api.post<{ id: string; boxCount: number }>(`/packaging-orders/${orderId}/confirm`, payload),

    // Batch status override on the picking order list: one PATCH per id (same
    // shipShippingBoxes contract — attempts every id, throws with `failed`
    // listing the per-order failures on partial failure).
    overridePickingOrdersStatus: async (ids: string[], status: string, reason?: string): Promise<void> => {
      const failed: { id: string; message: string }[] = [];
      for (const id of ids) {
        try {
          await api.patch(`/admin/picking-orders/${id}/status`, {
            status,
            ...(reason?.trim() ? { reason: reason.trim() } : {}),
          });
        } catch (e: any) {
          failed.push({ id, message: e?.message ?? String(e) });
        }
      }
      if (failed.length > 0) {
        const err = new Error(failed.map((f) => `${f.id}: ${f.message}`).join("; "));
        (err as any).failed = failed;
        throw err;
      }
    },
    // Batch status override on the receiving order list: one PATCH per id
    // (same overridePickingOrdersStatus contract — attempts every id, throws
    // with `failed` listing the per-order failures on partial failure).
    overrideReceivingOrdersStatus: async (ids: string[], status: string, reason?: string): Promise<void> => {
      const failed: { id: string; message: string }[] = [];
      for (const id of ids) {
        try {
          await api.patch(`/admin/receiving-orders/${id}/status`, {
            status,
            ...(reason?.trim() ? { reason: reason.trim() } : {}),
          });
        } catch (e: any) {
          failed.push({ id, message: e?.message ?? String(e) });
        }
      }
      if (failed.length > 0) {
        const err = new Error(failed.map((f) => `${f.id}: ${f.message}`).join("; "));
        (err as any).failed = failed;
        throw err;
      }
    },
  };
}
