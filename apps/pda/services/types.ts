// ------------------------------------------------------------------
// Shared service-layer DTOs. No Drizzle imports here.
// ------------------------------------------------------------------

export interface User {
  id: string;
  username: string;
  displayName: string;
  /** Permission group codes from the JWT session (GET /auth/me). */
  groupCodes: string[];
  // Nullable: the HTTP API auth payload may omit createdDate.
  createdDate: Date | null;
}

export interface SupplierQrcodeTemplate {
  code: string;
  qrcodeTemplate: string;
  qrcodeQtyEncoding: string | null;
  /** Date decoding from dateCode or lotCode, e.g. 'koa_month_counter' / 'ncc_lot_ymmdd'; null = raw value. */
  qrcodeDateCodeEncoding?: string | null;
  /**
   * Barcode-type whitelist (scanner symbology display names). Non-empty =
   * restrict the hardware decoder to these types while in this supplier's
   * scan context; null/empty = no restriction.
   */
  barcodeTypes?: string[] | null;
  /** parts.brand values this supplier covers — brand-scoped template lookup. */
  brands?: string[] | null;
  /** Per-brand REQUIRED batch fields (brand rows only, spec
   *  2026-12-17-brand-required-fields) — picking/ad-hoc queue pre-gate. */
  requiredFields?: string[] | null;
}

/** Active scan part-exception mapping (GET /scan-part-exceptions, owner
 *  2026-12-22): a scanned part key (normalized) that matches no parts-master
 *  row maps onto an existing parts.wcl_item_no. Purely manual (admin page);
 *  the picking scan consults it as the last net. */
export interface ScanPartException {
  keyType: 'part_no' | 'wcl_item_no';
  /** The scanned identity, already normalized (server-stored). */
  sourceKey: string;
  /** The parts.wcl_item_no the scan identity maps to. */
  targetKey: string;
  brand: string | null;
}

/** Request for POST /scan/drawno-learn — the NCC fallback scan (owner
 *  2026-12-11): after a `drawno_not_found` hard error the operator scans the
 *  reel's second barcode (parts name / part number) and it is posted here
 *  with the original drawing code so the association can be recorded. */
export interface DrawnoLearnInput {
  /** The label's unresolved drawing code (from the drawno_not_found error). */
  drawno: string;
  /** The scanned parts-name barcode content. */
  partName: string;
  /** The scanning context's part keys — a resolved part outside them is
   *  rejected (mis-scan), nothing recorded. */
  targets?: string[];
}

/** Response of POST /scan/drawno-learn. learned:false carries a reason i18n
 *  code under `errors.`; nothing is recorded unless learned:true. */
export interface DrawnoLearnResult {
  learned: boolean;
  reason?: 'part_not_found' | 'ambiguous_part_name' | 'part_not_on_order';
  partNo?: string;
  wclItemNo?: string;
  /** false only when the externally-managed table is missing (dev). */
  recorded?: boolean;
}

/** Request for POST /scan/decode — the server-side decode authority (spec
 *  docs/superpowers/specs/2026-11-03-backend-scan-decode-design.md). Order
 *  context rides along like the retired parseQrCapture options did. */
export interface ScanDecodeInput {
  raw: string;
  /** Part numbers (or WCL item nos) of the order being scanned — a template
   *  match only wins when its part/wclItemNo is among them. */
  targets?: string[];
  /** Profile whose template is tried first. */
  supplierCode?: string;
  /** Brands of the order's items — brand-intersecting templates try next. */
  brands?: string[];
}

/** Response: the old OcrParseResult shape minus `raw` (the capture is the
 *  client's own). matched:false → the client's no-DB OCR heuristics take
 *  over (utils/labelDecode.ts). */
export interface ScanDecodeResult {
  matched: boolean;
  /** Why the scan did not match, when known and actionable — e.g. the NCC
   *  `drawno_not_found` hard error (drawing code not in the parts master). */
  reason?: string;
  parsed: {
    itemId: string | null;
    qty?: number;
    coo?: string;
    dateCode?: string;
    lotCode?: string;
    cow?: string;
    wclItemNo?: string;
    serialNo?: string;
    /** The label's own drawing code (NCC-style labels). */
    drawingNo?: string;
  };
  options: {
    itemIds: string[];
    qtys: number[];
    coos: string[];
    dateCodes: string[];
    lotCodes: string[];
    cows: string[];
  };
  supplier?: { code: string; brands?: string[] };
}

// ------------------------------------------------------------------
// Receiving — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §Receiving. All reads are nested; statuses
// are plain strings (the backend treats them as an evolving enum:
// pending | provisional_received | in_hand | clear).
// ------------------------------------------------------------------

export type ReceivingFilter = "all" | "pending" | "provisional_received" | "in_hand" | "clear";

/** Paged list envelope returned by the order list endpoints. */
export interface ListPage<T> {
  rows: T[];
  total: number;
}

export interface ReceivingOrderListQuery {
  search?: string;
  limit?: number;
  offset?: number;
}

export interface PickingOrderListQuery {
  status?: string;
  allocation?: string;
  search?: string;
  limit?: number;
  offset?: number;
  /** Sort key — backend whitelist (e.g. "deliveryDate"); unknown keys fall
   *  back to the default priority order. */
  sort?: string;
  dir?: "asc" | "desc";
}

export interface ReceivingOrderListRow {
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
  invoiceCount: number;
  itemCount: number;
  remainingItems: number;
  pendingPickingOrders: number;
}

export interface ReceivingOrderSupplier {
  id: string;
  code: string | null;
  name: string | null;
  shortName: string | null;
  profile: {
    name: string | null;
    qrTemplate: string | null;
    qtyEncoding: string | null;
    remark: string | null;
  } | null;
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
  arrivedAt: string | null;
  arrivedBy: string | null;
  createdDate: string;
  lastUpdateDate: string;
  supplier: ReceivingOrderSupplier | null;
  invoices: ReceivingInvoice[];
}

export interface ReceivingInvoice {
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
  items: ReceivingItem[];
}

export interface ReceivingItem {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  /** Expected qty; null = unknown upstream. */
  lineQty: number | null;
  receivedQty: number;
  pickedQty: number;
  putAwayQty: number;
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  subInventoryCode: string | null;
  allocatedQty: number;
  /** Free-form jsonb extras from the upstream sync (nullable). */
  additionalData: Record<string, unknown> | null;
  /** Passthrough jsonb from the upstream order sync (optional). */
  orderData?: Record<string, unknown> | null;
  part: {
    id: string;
    partNo: string;
    wclItemNo: string | null;
    description: string | null;
  };
  mismatch: ReceivingItemMismatch | null;
}

// ------------------------------------------------------------------
// Mismatches — flat columns on the receiving invoice item (no separate
// mismatch table, no status/reporter: confirm writes a transition log,
// cancel clears the flag).
// ------------------------------------------------------------------

export const mismatchReasons = [
  "short_ship",
  "over_ship",
  "wrong_part",
  "expired",
  "no_product_date",
  "no_product_place",
  "other",
] as const;

export type MismatchReason = (typeof mismatchReasons)[number];

export interface ReceivingItemMismatch {
  reason: MismatchReason | null;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchText: string | null;
  note: string | null;
}

export interface ReportMismatchInput {
  reason: MismatchReason;
  mismatchQty?: number | null;
  wrongPartNo?: string | null;
  mismatchText?: string | null;
  note?: string;
}

// ------------------------------------------------------------------
// Picking section of a receiving order (GET /receiving-orders/:id/picking)
// — nested: orders embed items (allocations / packages / transition logs)
// and their shipping boxes.
// ------------------------------------------------------------------

export interface ReceivingPickingSection {
  pickingOrders: ReceivingPickingOrder[];
}

export interface ReceivingPickingOrder {
  id: string;
  orderNo: string;
  status: string;
  shipTo: string | null;
  customerCode: string | null;
  items: ReceivingPickingItem[];
  boxes: ReceivingPickingBox[];
}

export interface ReceivingPickingItem {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  allocations: ReceivingPickingAllocation[];
  packages: ReceivingPickingPackage[];
  transitionLogs: ReceivingPickingLog[];
}

export interface ReceivingPickingAllocation {  id: string;
  qty: number;
  lot: {
    shelfCode: string | null;
    /** shelves.warning for shelfCode — advisory operator warning. */
    shelfWarning: string | null;
    boxId: string | null;
    dateCode: string | null;
    /** Day-precision production date ("YYYY-MM-DD") recovered from the lot
     *  code when the brand codec carries one (spec 2026-12-02) — the Sunday
     *  week-convention render uses it instead of the week-anchor fallback.
     *  Optional — backends predating the key omit it. */
    dateCodeExact?: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    /** parts.brand of the lot's part — per-brand date-code display (spec
     *  2026-11-24). Null when the part isn't in the local master. */
    brand?: string | null;
  } | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  boxId: string | null;
  /** Source date code (canonical YYWW) older than the outdatedStockYears
   *  threshold (spec 2026-10-20). */
  outdated: boolean;
}

export interface ReceivingPickingPackage {
  id: string;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  verified: boolean;
  shippingBoxId: string | null;
  /** parts.brand of the package's part — per-brand date-code display
   *  (spec 2026-11-24). Null when the part isn't in the local master. */
  brand?: string | null;
}

export interface ReceivingPickingLog {
  fromState: string | null;
  toState: string;
  actorId: string | null;
  createdDate: string;
}

export interface ReceivingPickingBox {
  id: string;
}

// ------------------------------------------------------------------
// Receiving scan (POST /receiving-orders/:id/scan). Server-side
// parse/match: on 409 the ApiError body carries
// {message: "no_match" | "multiple_matches", candidates: ReceivingScanCandidate[]}.
// ------------------------------------------------------------------

export interface ReceivingScanInput {
  raw?: string;
  partNo?: string;
  qty?: number;
  dateCode?: string;
  lotCode?: string;
  coo?: string;
  cow?: string;
  ctnNo?: string;
  serialNo?: string;
}

export interface ReceivingScanCandidate {
  /** Receiving invoice item id. */
  id: string;
  partNo: string;
  wclItemNo: string | null;
  /** Expected qty; null = unknown upstream. */
  lineQty: number | null;
  receivedQty: number;
}

export interface ReceivingScanResult extends ReceivingScanCandidate {
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  serialNo: string | null;
}

// ------------------------------------------------------------------
// OCR scan matching
// ------------------------------------------------------------------

export interface OcrParsedFields {
  partNo: string;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  qty: number;
}

// ------------------------------------------------------------------
// Supplier outdated date-code scan warnings (spec
// docs/superpowers/specs/2026-10-07-supplier-outdated-datecode-warning-design.md).
// Picking / put-away scans succeed even when the label's date code is older
// than the supplier's limit — the response then carries this payload and the
// PDA shows a dismissible alert; the order's completion is blocked until an
// admin resolves its warnings (the count rides on the order list/detail).
// ------------------------------------------------------------------

export interface OutdatedScanWarning {
  supplierCode: string;
  dateCode: string;
  limitMonths: number;
}

/** POST /picking-items/:id/scan response. */
export interface ScanPickingItemResult {
  packageIds: string[];
  /** Non-null when the scanned date code is older than the supplier's limit. */
  outdatedWarning: OutdatedScanWarning | null;
}

/** POST /receiving-orders/:id/put-away-scans response. */
export type PutAwayScanResult = PutAwayScan & {
  outdatedWarning: OutdatedScanWarning | null;
};

// ------------------------------------------------------------------
// Picking — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §Picking. All reads are nested (no client
// joins); statuses are plain strings (pending | allocated | picking |
// picking_finished | issue | shipped | skip). NOTE: after each scan the backend's allocateAll rebuilds an
// item's allocation rows with NEW ids until its packages are boxed —
// pages must re-fetch the detail after scan/box mutations instead of
// caching allocation ids.
// ------------------------------------------------------------------

export const pickingIssueReasons = [
  "insufficient_stock",
  "cannot_divide",
  "merge",
  "other",
] as const;

export type PickingIssueReason = (typeof pickingIssueReasons)[number];

/** GET /picking-orders?status= row. */
export interface PickingOrderListRow {
  id: string;
  orderNo: string;
  status: string;
  poNo: string | null;
  shipTo: string | null;
  customerCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  deliveryDate: string | null;
  prioritySeq: number;
  workingBy: string | null;
  workingByName: string | null;
  itemCount: number;
  totalQty: number;
  pickedQty: number;
  allocationStatus: string;
  allocatedQty: number;
  /** Unresolved outdated-scan warnings on the order (spec 2026-10-07). */
  outdatedWarningCount: number;
  /** Any allocation whose source date code is older than the outdated-stock
   *  threshold (spec 2026-10-20). */
  hasOutdatedAllocations: boolean;
  /** Username this task is assigned to; null/absent = unassigned (the backend
   *  hides tasks assigned to other users). */
  assignee?: string | null;
}

export interface PickingWorkLock {
  orderId: string;
  workingBy: string;
}

/** One label-print-rule match for a finished picking order
 *  (GET /picking-orders/:id/label-print-rules → {matches}) — first-match-wins
 *  per label type (spec 2026-10-27). labelCount is the backend-converted
 *  param-row count (spec 2026-10-29). */
export interface LabelingApplyEntry {
  labelPrintId: string;
  rowIndex: number;
  packageId: string;
  /** The QR content the operator scans (exact match key). */
  raw: string;
  /** MOQ pcs per label. */
  qtyPerLabel: number;
  applied: boolean;
  /** Package part (scanned part when pick-time decode found one). */
  partNo: string;
  /** Package wcl item no (the operator-facing product code). */
  wclItemNo: string;
}

export interface LabelingVerifyResult {
  applied: number;
  packageVerified: boolean;
  moqWarning: boolean;
  moq: number;
  reelQty: number;
  /** Template mode (spec 2026-12-04): the parsed label fields. */
  parsed?: Record<string, string | null>;
  /** Template mode: the per-field compare report. */
  compared?: LabelFieldCompare[];
}

/** One field's label-vs-expected outcome (label_verify_mismatch bodies and
 *  the verify response share the shape). */
export interface LabelFieldCompare {
  field: string;
  labelValue: string | null;
  expected: string | null;
  status: "match" | "mismatch" | "skipped";
}

/** Per-package external pairing target (external verify rule): the qty
 *  budget is consumed label by label. */
export interface ExternalVerifyTarget {
  packageId: string;
  partNo: string;
  wclItemNo: string;
  qty: number;
  appliedQty: number;
  remaining: number;
}

export interface LabelingApplyList {
  labels: LabelingApplyEntry[];
  unapplied: number;
  /** "raw" = legacy exact-match; "template" = internal rule verify
   *  settings; "external-template" = customer labels with verify settings. */
  verifyMode: "raw" | "template" | "external-template";
  codeType: string | null;
  externalTargets: ExternalVerifyTarget[];
}

export interface LabelPrintRuleMatch {
  ruleId: string;
  name: string;
  labelType: "carton" | "item_box" | "item";
  printTemplateId: string;
  labelCount: number;
  /** Label source (spec 2026-10-30 + 2026-11-12): internal = we print;
   *  external = the customer provides the label (info row only, never
   *  printable); auto_machine = the auto labeling machine prints it (the PDA
   *  creates a job, then the operator loads material). */
  labelSource: "internal" | "external" | "auto_machine";
  /** Admin-maintained field mapping (對照表, spec 2026-12-02-label-print-
   *  field-mapping): present → the print page offers the qty/MPQ review +
   *  chunk editor (2026-12-09: MPQ is the only editable field); absent →
   *  code-converter rule (no editor). */
  printParams?: Record<string, string> | null;
}

/** GET /picking-orders/:id/label-print-preview per-part row: the data the
 *  print page's mapped-rule editor shows for review/edit (master-resolved
 *  MOQ/MPQ; the page's MPQ edits ride the print request as overrides —
 *  MOQ is never overridden, 2026-12-09). */
export interface MappedPartSummary {
  partKey: string;
  partNo: string;
  wclItemNo: string;
  brand: string;
  packageCount: number;
  qty: number;
  moq: number | null;
  mpq: number | null;
  plainCount: number;
  chunkedCount: number;
  chunkedMpqCount: number;
}

/** Print-time correction for one part (spec 2026-12-02): MPQ override —
 *  applied per part key, wins over the parts master, never written back.
 *  (PDA stopped sending `moq` overrides 2026-12-09; the field stays for the
 *  backend payload shape.) */
export interface PrintLabelOverride {
  partKey: string;
  moq?: number;
  mpq?: number;
}

export interface PrintJob {
  jobId: string;
  status: string;
  diagnostics?: string[];
}

/** POST /picking-orders/:id/label-print result (spec 2026-10-29). */
export interface PrintPickingLabelResult {
  jobs: PrintJob[];
  labelCount: number;
}

/** POST /picking-orders/:id/auto-labeling-job result (spec 2026-11-12). */
export interface AutoLabelingJob {
  id: string;
  pickingOrderId: string;
  status: "pending" | "printing" | "completed" | "failed";
  statusNote: string | null;
  createdBy: string;
  fetchedDate: string | null;
  completedDate: string | null;
  createdDate: string;
  lastUpdateDate: string;
  labelCount: number;
}

/** GET /parts row — parts master for the print-product-label dropdowns. */
export interface PartOption {
  partNo: string;
  brand: string | null;
  description: string | null;
  wclItemNo: string | null;
}

// ------------------------------------------------------------------
// Labeling (待贴标签) — the stage between picking finish and the pack
// queue (spec 2026-10-28-picking-labeling-step-design.md).
// GET /labeling-orders lists picking_finished orders with
// labeling_pending; labelMatches are the LIVE rule matches per row.
// ------------------------------------------------------------------

export interface LabelingOrderListQuery {
  search?: string;
  limit?: number;
  offset?: number;
}

/** GET /labeling-orders row. */
export interface LabelingOrderRow {
  id: string;
  orderNo: string;
  pickingOrderType: string | null;
  customerCode: string | null;
  shipTo: string | null;
  deliveryDate: string | null;
  itemCount: number;
  totalQty: number;
  labelMatches: Omit<LabelPrintRuleMatch, "labelCount">[];
  lastUpdateDate: string;
  /** Username this task is assigned to; null/absent = unassigned. */
  assignee?: string | null;
}

// Label printing (打印标签) — the first of the two label stages (spec
// 2026-11-02-label-printing-step-design.md): GET /label-printing-orders
// mirrors GET /labeling-orders over label_printing_pending with the same
// row shape.
export type LabelPrintingOrderListQuery = LabelingOrderListQuery;
export type LabelPrintingOrderRow = LabelingOrderRow;

/** POST /picking-orders/:id/finish result (spec 2026-11-02): the two
 *  pending flags tell the PDA which label stage the order entered. */
export interface FinishPickingOrderResult {
  id: string;
  status: string;
  labelingPending: boolean;
  labelPrintingPending: boolean;
}

/** POST /picking-orders/:id/labeling-finish result: labelCheckPending true =
 *  the order moved on to the standalone label-check queue (檢查, spec
 *  2026-12-01-label-check-step-design.md) instead of the pack queue. */
export interface FinishLabelingResult {
  id: string;
  status: string;
  labelingPending: boolean;
  labelCheckPending?: boolean;
}

/** POST /picking-orders/:id/label-printing-finish result: labelingPending
 *  true = the order moved on to the labeling queue. */
export interface FinishLabelPrintingResult {
  id: string;
  status: string;
  labelPrintingPending: boolean;
  labelingPending: boolean;
}

/** POST /picking-orders/:id/label-check-finish result (owner 2026-12-21):
 *  the manual 完成檢查 — pairing no longer auto-clears the check task, so
 *  the operator finishes it explicitly once every pairing is done. 409
 *  label_check_incomplete {remaining} until fully paired;
 *  label_check_not_pending when already finished (another operator). */
export interface FinishLabelCheckResult {
  id: string;
  labelCheckPending: false;
}

export interface PickingAllocationLot {
  id: string;
  shelfCode: string | null;
  /** shelves.warning for shelfCode — advisory operator warning. */
  shelfWarning: string | null;
  boxId: string | null;
  dateCode: string | null;
  /** Exact production date ("YYYY-MM-DD") for convention rendering when the
   *  backend can recover it from the brand's lot code (spec 2026-12-02). */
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
}

/** One allocation row (qty > 0). `lot` null = receiving-area source
 *  (receivingInvoiceItemId / receivingOrderId; boxId from the invoice item)
 *  or an internal-transfer promise (`transfer` set — stock physically still
 *  on the transfer until its finish materializes the lots). */
export interface PickingAllocation {
  id: string;
  qty: number;
  lot: PickingAllocationLot | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  boxId: string | null;
  /** Dock-source detail (backend-joined): the receiving order's batch no +
   *  the source invoice line's fields; null on lot-sourced allocations. */
  receiving?: {
    orderId: string;
    batchNo: string;
    invoiceNo: string | null;
    partNo: string | null;
    poNo: string | null;
    receivedQty: number | null;
    dateCode: string | null;
  } | null;
  /** Internal-transfer promise (spec 2026-11-17): the allocation is promised
   *  against a confirmed transfer item; it becomes pickable when the transfer
   *  finishes and the re-allocate swaps this row for the materialized lots. */
  transfer: {
    orderId: string;
    orderNo: string;
    status: string;
    /** Distinct shelf display names of the transfer item's from-side lot
     *  allocations (FIFO by date code) — where the goods physically sit
     *  before the transfer finishes. */
    shelves: string[];
    /** Raw shelf codes for the same lots (the value shelf labels scan). */
    shelfCodes: string[];
    dateCodes: string[];
  } | null;
  /** Source date code (canonical YYWW) older than the outdatedStockYears
   *  threshold (spec 2026-10-20). */
  outdated: boolean;
}

export interface PickingPackage {
  id: string;
  qty: number;
  dateCode: string | null;
  /** Exact production date ("YYYY-MM-DD") for convention rendering when the
   *  backend can recover it from the brand's lot code (spec 2026-12-02). */
  dateCodeExact?: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  verified: boolean;
  rescannedQty: number;
  /** Raw scan string of the source label (traceability/display only). */
  labelBarcode: string | null;
  /** Composite reel-label identity "part|LOT|SERIAL|qty" (2026-12 KOA fix,
   *  backend buildReelIdentity) — the scan-time duplicate guard checks it
   *  against committed rows when present; legacy rows omit it. */
  reelIdentity?: string | null;
  shippingBoxId: string | null;
  sourceType: string;
  sourceId: string;
  /** Pick-time scanned batch fields (2026-10-14) — when present these are the
   *  physical label's values and win over the source snapshot above (same
   *  rule as verify re-scan matching). Optional: legacy rows omit them. */
  scannedDateCode?: string | null;
  scannedLotCode?: string | null;
  scannedCoo?: string | null;
  scannedCow?: string | null;
  /** Scanned part identity (2026-10-05): the label's keys as scanned; set on
   *  aggregate order-level scan-record rows for the per-part grouping. */
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
  /** The label's own drawing code as scanned (2026-11-19 scan-truth). */
  scannedDrawingNo?: string | null;
}

export interface PickingItem {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  /** parts.brand of the item's part — drives brand-scoped template lookup. */
  brand: string | null;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  /** Upstream Oracle order-line identifiers (stringified bigint); null when
   *  the upstream order line is unknown. */
  lineId: string | null;
  lineNumber: number | null;
  shipmentNumber: number | null;
  /** Backend-maintained: pending | picked. */
  status: string;
  /** Free-form jsonb extras from the upstream sync (nullable). */
  additionalData: Record<string, unknown> | null;
  allocations: PickingAllocation[];
  packages: PickingPackage[];
}

export interface PickingBox {
  id: string;
  status: string;
  packageCount: number;
  shippedAt: string | null;
  shippedBy: string | null;
}

/** GET /shipping-boxes row (pack-at-verify box switcher): an unshipped box
 *  with ≥1 package, any picking order. */
export interface ShippingBoxListRow {
  id: string;
  /** The box's creator order (informational; a box may hold other orders' packages). */
  creatorOrderId: string | null;
  creatorOrderNo: string | null;
  packageCount: number;
  /** Distinct non-empty COOs of the box's packages. */
  coos: string[];
  lastActivityAt: string | null;
}

/** Whole-box exact-match claim hint (removed 2026-11-20 pack-at-verify): kept
 *  on the detail type for backwards-compatible parsing — the backend may still
 *  serialize the field; the picking page ignores it. */
export interface SuggestedShelfBox {
  id: string;
  shelfCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  contents: { partNo: string; qty: number }[];
}

/** GET /picking-orders/:id — nested: order (incl. issue fields) +
 *  items(allocations, packages) + boxes. */
export interface PickingOrderDetail {
  id: string;
  orderNo: string;
  status: string;
  allocationStatus: string;
  deliveryDate: string | null;
  poNo: string | null;
  shipTo: string | null;
  customerCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  workingBy: string | null;
  workingByName: string | null;
  issueReason: string | null;
  issueQty: number | null;
  issuePackSize: number | null;
  issueNote: string | null;
  issueRemark: string | null;
  issueReportedAt: string | null;
  issueReportedBy: string | null;
  createdDate: string;
  lastUpdateDate: string;
  /** Unresolved outdated-scan warnings on the order (spec 2026-10-07). */
  outdatedWarningCount: number;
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
  /** Standalone label-check stage (檢查, spec 2026-12-01). Optional —
   *  backends predating the label-check step omit the field. */
  labelCheckPending?: boolean;
  items: PickingItem[];
  boxes: PickingBox[];
  suggestedBox: SuggestedShelfBox | null;
  /** Order-level scan record (2026-11-19 aggregate scan-record): unbound
   *  reel-scan packages — one row per scan, independent of line items.
   *  Optional — backends predating the endpoint omit it. */
  orderScanRecord?: PickingPackage[];
}

/** POST /picking-items/:id/scan body (the actor comes from the JWT). */
export interface ScanPickingItemInput {
  allocationId: string;
  qty: number;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  /** Raw scan string of the physical label (hardware scans only); stored on
   *  the created package rows for verify re-scan label matching. */
  barcode?: string | null;
  /** Scanned part identity: the label's itemId / wclItemNo groups as scanned,
   *  stored on the package rows so pack shows + matches the scanned
   *  part rather than the picking item's (allocated) part. */
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
  /** The label's batch fields as scanned (2026-10-14) — stored verbatim on the
   *  package rows (scanned_date_code/lot_code/coo/cow) so verify re-scans
   *  compare against the physical label instead of the source snapshot. */
  scannedDateCode?: string | null;
  scannedLotCode?: string | null;
  scannedCoo?: string | null;
  scannedCow?: string | null;
  /** The label's own drawing code as scanned (2026-11-19 scan-truth: NCC's
   *  itemId is the numeric drawing code) — stored on the package rows. */
  scannedDrawingNo?: string | null;
  /** Sticky shelf-scan context (flow config pickingShelfScan require-* modes):
   *  the shelf/box the operator last scanned; sent with every item scan. */
  shelfCode?: string | null;
  boxId?: string | null;
}

/** POST /picking-orders/:id/scan-reel — aggregate order-level scan (2026-11-19
 *  aggregate scan-record spec, flow config pickingScanRecord=aggregate): ONE
 *  package row per scan, guards per part (on-order identity + room check). */
export interface ScanPickingOrderReelInput {
  actorNotePlaceholder?: never;
  qty: number;
  /** Decoded label identity — any of these matches an order line. */
  partNo?: string | null;
  wclItemNo?: string | null;
  drawingNo?: string | null;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  /** The label's parsed serial (2026-12 reel-identity duplicate guard:
  *  part+lot+serial+qty). Optional — absent → the backend falls back to the
  *  legacy raw-string guard. */
  serialNo?: string | null;
  barcode?: string | null;
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
  scannedDateCode?: string | null;
  scannedLotCode?: string | null;
  scannedCoo?: string | null;
  scannedCow?: string | null;
  scannedDrawingNo?: string | null;
  shelfCode?: string | null;
  boxId?: string | null;
  /** Scanned carton barcode (2026-11-23): consume THIS carton's allocations
   *  exactly instead of FIFO — carton identity drives consumption. */
  ctnNo?: string | null;
}

export interface ScanPickingOrderReelResult {
  packageIds: string[];
  partNo: string;
  outdatedWarning?: unknown;
}

/** GET /picking-shelf-stock query — the require-match scan-time presence
 *  check: stock of a part at the scanned shelf/box. orgId/subInventoryCode
 *  come from the order detail and scope the lookup like the backend's
 *  require-* lot resolver. */
export interface PickingShelfStockQuery {
  partNo?: string;
  wclItemNo?: string;
  shelfCode?: string;
  boxId?: string;
  orgId?: number | null;
  subInventoryCode?: string | null;
  /** Picking order being scanned — the backend resolves the org/sub-inventory
   *  scope server-side from the order + item (transfer orders convert to the
   *  from_subinventory source location). */
  orderId?: string;
}

/** POST /picking-orders/report-issues — per-order entries (the dialog's
 *  shared fields apply to each selected order). */
export interface ReportPickingIssueEntry {
  pickingOrderId: string;
  reason: PickingIssueReason;
  qty?: number | null;
  packSize?: number | null;
  note?: string | null;
  remark?: string | null;
}

export interface ReportPickingIssuesResult {
  reported: string[];
  skipped: string[];
}

// ------------------------------------------------------------------
// Put-away — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §Put-away. The detail screen reads ONE
// aggregate (GET /receiving-orders/:id/put-away): the order's expected
// items, the materialized inventory lots, the staging scans, and the
// non-staging boxes with their item rows.
// ------------------------------------------------------------------

export interface PutAwayCandidate {
  id: string;
  batchNo: string;
  /** Order name per the warehouse's receivingOrderNameTemplate flow config. */
  displayName?: string;
  status: string;
  supplierCode: string | null;
  supplierName: string | null;
  invoiceNos?: string | null;
  deliveryDate?: string | null;
  dateCode?: string | null;
  orgId: number;
  subInventoryCode: string | null;
  receivedItems: number;
  unboxedItems: number;
  /** Unresolved outdated-scan warnings on the order (spec 2026-10-07). */
  outdatedWarningCount: number;
  /** Username the order's put-away task is assigned to (via the task join);
   *  null/absent = unassigned. */
  assignee?: string | null;
}

/** GET /put-away-tasks?status= row — the auto-created put-away work queue
 *  (one task per receiving order, oldest first; pending | completed). Only
 *  exists when the backend's putAway.autoCreateTasks config is on; the
 *  candidates list above stays the manual-mode list source. */
export interface PutAwayTaskListRow {
  id: string;
  status: string;
  receivingOrderId: string;
  batchNo: string;
  /** Order name per the warehouse's receivingOrderNameTemplate flow config. */
  displayName?: string;
  supplierCode: string | null;
  supplierName: string | null;
  invoiceNos?: string | null;
  deliveryDate?: string | null;
  dateCode?: string | null;
  orgId: number;
  subInventoryCode: string | null;
  receivedItems: number;
  unboxedItems: number;
  createdDate: string;
  /** Username this task is assigned to; null/absent = unassigned. */
  assignee?: string | null;
}

/** PUT /put-back-tasks?status= row — the put-back queue created by the
 *  cancel-invoice ingest cron (spec 2026-11-07-cancel-invoice-putback-design.md):
 *  picked stock of cancelled orders/lines must go back onto shelves. */
export interface PutBackTaskListRow {
  id: string;
  status: string; // pending | completed
  pickingOrderId: string;
  orderNo: string;
  totalQty: number;
  itemCount: number;
  createdDate: string;
  assignee?: string | null;
}

export interface PutBackTaskItem {
  id: string;
  pickingPackageId: string;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** parts.brand of the item's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand?: string | null;
  /** Source shelf (where the stock came from); null = dock-sourced — the
   *  operator's scanned shelf is used on completion. */
  shelfCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  status: string; // pending | put_back | transferred (moved to a replacement order)
  doneShelfCode?: string | null;
  doneAt?: string | null;
}

export interface PutBackTaskDetail extends PutBackTaskListRow {
  cancelSource: string;
  cancelSourceId: string;
  pickingItemId: string;
  lastUpdateDate: string;
  items: PutBackTaskItem[];
}

// ---- internal transfer PDA flow (spec 2026-11-10 stage 2) ----

/** GET /internal-transfer-orders row — the PDA queue: pickable orders
 *  (allocated/picking/issue) plus finished unlinked orders with unshelved
 *  packages (put-away pending). */
export interface InternalTransferQueueRow {
  id: string;
  orderNo: string;
  status: string; // allocated | picking | issue | finished
  allocationStatus: string;
  pickingOrderId: string | null;
  fromOrgId: number | null;
  fromSubInventoryCode: string | null;
  toOrgId: number | null;
  toSubInventoryCode: string | null;
  issueReason: string | null;
  itemCount: number;
  totalQty: number;
  pickedQty: number;
  unshelvedQty: number;
  workingBy: string | null;
  workingByName: string | null;
}

/** Pick guidance: one remaining reservation of an item (shelf/box/date-code
 *  or receiving batch/ctn — where to take the goods from). */
export interface InternalTransferPickingAllocation {
  id: string;
  transferItemId: string;
  qty: number;
  sourceType: "lot" | "receiving-item" | "receiving-order";
  inventoryLotId: string | null;
  shelfCode: string | null;
  boxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  /** parts.brand of the lot's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand?: string | null;
  receivingInvoiceItemId: string | null;
  ctnNo: string | null;
  receivingBatchNo: string | null;
}

export interface InternalTransferPickingItem {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  status: string; // pending | picked
  lineNumber: number | null;
  poNo: string | null;
  /** Picking allocations promised from this item (allocations.internal_transfer_item_id). */
  promisedQty: number;
  /** Promised picking order numbers (comma-joined, from the detail payload). */
  promisedOrders: string | null;
  /** Server-issued WCL-first grouping identity for direct batch shelving. */
  groupKey: string;
  /** Supply-backed, unpromised quantity available to the direct batch flow. */
  shelfableQty: number;
  allocations: InternalTransferPickingAllocation[];
}

export interface InternalTransferPackageRow {
  id: string;
  transferItemId: string;
  partNo: string;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** parts.brand of the package's part — per-brand date-code display
   *  (spec 2026-11-24). Null when the part isn't in the local master. */
  brand?: string | null;
  shelfCode: string | null;
  /** Non-null when a downstream picking package adopted/diverted this row. */
  pickingPackageId: string | null;
  sourceType: string;
  createdDate: string;
}

export interface InternalTransferPickingDetail {
  order: {
    id: string;
    orderNo: string;
    status: string;
    allocationStatus: string;
    pickingOrderId: string | null;
    fromOrgId: number | null;
    fromSubInventoryCode: string | null;
    toOrgId: number | null;
    toSubInventoryCode: string | null;
    issueReason: string | null;
    issueQty: number | null;
    issueNote: string | null;
    workingBy: string | null;
    workingByName: string | null;
    createdDate: string;
  };
  items: InternalTransferPickingItem[];
  packages: InternalTransferPackageRow[];
}

export type InternalTransferBatchMode = "all" | "qr" | "manual";

export interface InternalTransferBatchEntryInput {
  entryId: string;
  groupKey: string;
  mode: InternalTransferBatchMode;
  qty: number;
  partNo?: string | null;
  wclItemNo?: string | null;
  sourceShelfCode?: string | null;
  sourceBoxId?: string | null;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
}

export interface InternalTransferBatchRequest {
  batchId: string;
  destinationShelfCode: string;
  entries: InternalTransferBatchEntryInput[];
}

export interface InternalTransferBatchSplit {
  entryId: string;
  mode: InternalTransferBatchMode;
  groupKey: string;
  transferItemId: string;
  lineNumber: number | null;
  qty: number;
  sourceKind: "package" | "allocation";
  packageId: string | null;
  allocationId: string | null;
  reservationLotId: string | null;
  sourceType: string;
  sourceId: string;
  sourcePortionId: string | null;
  sourceShelfCode: string | null;
  sourceBoxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  brand: string | null;
}

export interface InternalTransferBatchPreview {
  orderId: string;
  batchId: string;
  planHash: string;
  destinationShelfCode: string;
  totalQty: number;
  willAutoFinish: boolean;
  splits: InternalTransferBatchSplit[];
}

export interface InternalTransferBatchCommitResult {
  orderId: string;
  batchId: string;
  planHash: string;
  destinationShelfCode: string;
  totalQty: number;
  newlyPickedQty: number;
  orderStatus: string;
  autoFinished: boolean;
  remainingUnshelvedQty: number;
  packageIdsByEntry: Record<string, string[]>;
}

export interface InternalTransferBatchCommitRequest extends InternalTransferBatchRequest {
  planHash: string;
}

/** Expected (receivable) invoice item; remainingQty = received − picked −
 *  putAway − allocated − staged. */
export interface PutAwayExpectedItem {
  /** Receiving invoice item id. */
  id: string;
  partNo: string;
  wclItemNo: string | null;
  /** The invoice item's plain-text carton number (箱号) — the scan-match key
   *  for the whole-carton put-away (scan the carton barcode to record every
   *  line of that carton in one go). */
  ctnNo?: string | null;
  /** CN put-away only: the invoice item's PO no / PO line — the detail list
   *  sorts by po_line, then part_no. Standard backends omit the fields. */
  poNo?: string | null;
  poLine?: string | null;
  /** CN put-away only: the parent CN invoice's no — carton-QR box targeting
   *  scopes boxes per invoice. Standard backends omit the field. */
  invoiceNo?: string | null;
  /** Expected qty; null = unknown upstream. */
  lineQty: number | null;
  receivedQty: number;
  pickedQty: number;
  putAwayQty: number;
  allocatedQty: number;
  remainingQty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** Advisory shelf suggestion (2026-12-11 owner rule): every shelf the same
   *  part occupies in the item's sub-inventory, comma-joined
   *  ("A0102, A0103"); no stock → the sub-inventory location
   *  ("NHK/STORE1"). Null when the item's pair is NULL or suggestions are
   *  off. */
  suggestedShelfCode?: string | null;
  /** Which strategy produced the suggestion. */
  suggestionReason?: "existing-shelves" | "no-stock-subinventory" | null;
}

/** Inventory lot materialized from this order (via inventory_lot_sources). */
export interface PutAwayLot {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  shelfCode: string | null;
  boxId: string | null;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
}

/** A scan row sitting in the order's staging box (not yet assigned). */
export interface PutAwayScan {
  id: string;
  receivingInvoiceItemId: string | null;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** Drawing no decoded from the scanned label (NCC); null when absent. */
  drawingNo?: string | null;
  /** Client-side only (CN staging): the label identity riding on this scan —
   *  the commit payload sends both; the backend writes one
   *  put_away_cn_scan_events row per label and rejects a repeat with 409
   *  label_already_scanned. Removing a pending piece releases the guard only
   *  when no sibling scan still carries the same value. */
  serialNo?: string | null;
  raw?: string | null;
  /** The shelf the scan is committed to; null = still pending (staging). */
  shelfCode: string | null;
  /** The (invisible) shelf box holding the committed scan; null when pending. */
  boxId: string | null;
}

export interface PutAwayBoxItem {
  id: string;
  receivingInvoiceItemId: string | null;
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  verified: boolean | null;
  verifiedAt: string | null;
}

export interface PutAwayBox {
  id: string;
  shelfCode: string | null;
  status: string;
  createdDate: string;
  items: PutAwayBoxItem[];
}

export interface PutAwayDetail {
  order: { id: string; batchNo: string; status: string };
  /** CN put-away only: the CN order's delivery date (the CN task detail
   *  embeds the order row). Standard backends omit the field. */
  taskOrderDeliveryDate?: string | null;
  /** CN put-away only: comma-joined invoice numbers + date code of the CN
   *  order (same values as the task list rows — they feed the header title
   *  template, which the detail renders like the list). Standard backends
   *  omit the fields. */
  taskOrderInvoiceNos?: string | null;
  taskOrderDateCode?: string | null;
  /** Unresolved outdated-scan warnings on the order (spec 2026-10-07). */
  outdatedWarningCount: number;
  items: PutAwayExpectedItem[];
  lots: PutAwayLot[];
  scans: PutAwayScan[];
  /** The order's open staging box id (null when nothing is staged yet) — the
   *  put-away page recognizes a scan of this box's QR label as "use staging". */
  stagingBoxId: string | null;
  boxes: PutAwayBox[];
  /** CN put-away only: physical-label identities already committed on this
   *  order (spec 2026-12-17-cn-putaway-scan-dedup-design.md) — the PDA seeds
   *  its duplicate-scan sets from these on load. */
  cnScannedLabels?: CnScannedLabel[];
}

/** GET /put-away-tasks/:id — the same aggregate as PutAwayDetail plus the
 *  task row; each item carries suggestedShelfCode (see PutAwayExpectedItem). */
export interface PutAwayTaskDetail extends PutAwayDetail {
  task: {
    id: string;
    status: string;
    receivingOrderId: string;
    createdDate: string;
  };
}

// ------------------------------------------------------------------
// CN put-away — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §CN put-away. The backend serves
// /put-away-cn/* (404 unless the flow config's cnReceiving flag is on);
// the adapter normalizes those responses onto the standard put-away
// task types above so the put-away pages stay shared.
// ------------------------------------------------------------------

/** One item entry of POST /put-away-cn/tasks/:id/complete. */
export interface CnPutAwayCompleteItem {
  /** receiving_invoice_items_cn row id. */
  itemId: string;
  qty: number;
  shelfCode: string;
  /** Optional scanned physical box QR — the lot's box_id (plain text). */
  boxId?: string | null;
  /** Scanned physical-label batch fields — the label is the source of truth;
   *  a present field (even null) wins over the receiving declaration. */
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  drawingNo?: string | null;
  /** Scanned-label identity (spec 2026-12-17-cn-putaway-scan-dedup-design.md) —
   *  verbatim label string / decoded supplier serial, carried on EVERY split
   *  portion of one label with identical values. The commit groups by
   *  equality, writes one put_away_cn_scan_events row per label, and rejects
   *  a repeat with 409 label_already_scanned. */
  raw?: string | null;
  serialNo?: string | null;
}

/** A committed physical-label identity on a CN put-away order — the task
 *  detail hands these back so the PDA seeds its session duplicate sets. */
export interface CnScannedLabel {
  raw: string | null;
  serialNo: string | null;
  partNo: string | null;
  /** The committed label's lot (2026-12-18 part+lot serial-guard scope);
   *  null for older rows / labels that decoded no lot. */
  lotCode: string | null;
}

// ------------------------------------------------------------------
// CN manual receiving (手動收貨) — POST /receiving-cn/manual-receipts (spec
// 2026-10-27-manual-receiving-pda-design): the PDA stages the task locally and
// commits it in one call; the backend writes the _cn order (in_hand) + one
// invoice per order number + items + the CN put-away task.

/** One scanned label item within a manual-receiving order. */
export interface CnManualReceiptItem {
  partNo: string;
  qty: number;
  /** Client-resolved parts key from the label parse. */
  wclItemNo?: string;
  /** Task brand from the matched supplier template (drives the invoice no). */
  brand?: string;
  dateCode?: string;
  lotCode?: string;
  coo?: string;
  cow?: string;
  ctnNo?: string;
  supplierCode?: string;
  /** The scanned label text — traceability only. */
  raw?: string;
}

/** One order number (訂單號) with its scanned items → po_no on the items. */
// ---- 手動收貨 shared session (owner 2026-12-08) ----

export interface ManualReceivingSessionItem {
  id: string;
  orderId: string;
  partNo: string;
  wclItemNo: string | null;
  brand: string | null;
  supplierCode: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  raw: string | null;
  serialNo: string | null;
  scannedBy: string;
  scannedByName: string | null;
  createdDate: string;
}

export interface ManualReceivingSessionOrder {
  id: string;
  orderNo: string;
  createdByName: string | null;
  createdDate: string;
  items: ManualReceivingSessionItem[];
}

export interface ManualReceivingSessionState {
  id: string;
  status: string;
  brand: string | null;
  supplierCode: string | null;
  scanRevision: number;
  createdByName: string | null;
  createdDate: string;
  orders: ManualReceivingSessionOrder[];
}

export interface ManualReceivingSessionItemInput {
  orderId: string;
  partNo: string;
  wclItemNo?: string | null;
  brand?: string | null;
  supplierCode?: string | null;
  qty: number;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  raw?: string | null;
  /** Decoded supplier serial — gates the backend's session-wide raw dedup
   *  (owner rule 2026-12-13: serial-less labels are exempt). */
  serialNo?: string | null;
}

export interface CnManualReceiptOrder {
  orderNo: string;
  items: CnManualReceiptItem[];
}

export interface CnManualReceiptResult {
  id: string;
  batchNo: string;
  putAwayTaskId: string;
}

// ------------------------------------------------------------------
// CN receiving scan task (收貨掃描, spec 2026-11-01-cn-receiving-scan):
// PDF-upload CN orders confirmed via OCR land in status `scanning`; the
// PDA scans each physical item against the OCR'd expected items, flags
// problem items, and finalizes — only `ok` items flow into put-away.
// Routes: /receiving-cn/scan-tasks/* (SSE topic
// `/receiving-cn-scan-tasks`).
// ------------------------------------------------------------------

export type CnScanStatus = "ok" | "warning" | "error";

export type CnScanReason =
  | "qty_mismatch"
  | "short_ship"
  | "over_ship"
  | "wrong_part"
  | "expired"
  | "no_product_date"
  | "no_product_place"
  | "other";

/** GET /receiving-cn/scan-tasks row. */
export interface CnScanTaskListRow {
  id: string;
  batchNo: string;
  /** Comma-joined invoice numbers (string_agg), NULL when the order has none. */
  invoiceNos: string | null;
  deliveryDate: string | null;
  orgId: number;
  itemCount: number;
  resolvedCount: number;
  createdDate: string;
  /** Username this task is assigned to; null/absent = unassigned. */
  assignee?: string | null;
}

/** One expected item of a CN scan task with its scan outcome. */
export interface CnScanTaskItem {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  /** Invoice no of the line's invoice (box grouping key; null on legacy rows). */
  invoiceNo: string | null;
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  orgId: number;
  subInventoryCode: string | null;
  /** NULL = unresolved. */
  scanStatus: CnScanStatus | null;
  /** Physically scanned qty (NULL until scanned). */
  scanQty: number | null;
  scanReason: CnScanReason | null;
  scanNote: string | null;
  scannedAt: string | null;
  scannedBy: string | null;
}

/** One per-line credit of a scan event (CR-046, FIFO take). */
export interface CnScanEventTake {
  itemId: string;
  qty: number;
}

/** One physical label scan on a CN scan task (CR-046). Scans recorded before
 *  this feature have no event rows and cannot be removed individually. */
export interface CnScanEvent {
  id: string;
  qty: number;
  raw: string | null;
  clientScanId: string | null;
  source: "scan" | "manual";
  serialNo: string | null;
  overQty: number;
  scannedBy: string | null;
  scannedByName: string | null;
  scannedAt: string | null;
  takes: CnScanEventTake[];
}

/** GET /receiving-cn/scan-tasks/:id. */
export interface CnScanTaskDetail {
  order: {
    id: string;
    batchNo: string;
    status: string;
    deliveryDate: string | null;
    /** Comma-joined invoice numbers (string_agg), NULL when none. */
    invoiceNos: string | null;
    dateCode: string | null;
    scanRevision: number;
  };
  items: CnScanTaskItem[];
  /** Individual active scans of this order, newest first. */
  scanEvents: CnScanEvent[];
}

/** POST /receiving-cn/scan-tasks/:id/scan-aggregate body (spec
 *  2026-11-04-cn-receiving-scan-grouping): one scanned label, matched and
 *  credited server-side across the matching group of lines (FIFO). */
export interface CnScanAggregateInput {
  clientScanId: string;
  source: "scan" | "manual";
  itemId?: string;
  wclItemNo?: string;
  partNo?: string;
  qty?: number;
  /** Box-scan mode (整箱掃描): explicit per-line takes across any parts of
   *  the order, capped server-side at each line's remaining qty; resolved
   *  lines are skipped. qty must be omitted (derived as the take sum). */
  takes?: { itemId: string; qty: number }[];
  dateCode?: string;
  lotCode?: string;
  coo?: string;
  cow?: string;
  serialNo?: string;
  /** Full trimmed label for traceability; serial-bearing raw is server-deduped. */
  raw?: string;
}

/** POST .../scan-aggregate response: the refreshed task detail plus the last
 *  scan's over-received qty (credited beyond the ordered quantities). */
export type CnScanAggregateResult = CnScanTaskDetail & {
  lastScan: { overQty: number; eventId: string; clientScanId: string };
};

/** POST /receiving-cn/scan-tasks/:id/items/:itemId/flag body. Same reason
 *  vocabulary as the HK mismatch flow; `qty` (CR-047) flags that many units
 *  short on a partially-scanned short_ship line (positive int ≤ line_qty −
 *  scan_qty); omit for a whole-line flag. over_ship qty = surplus units. */
export interface CnFlagItemInput {
  reason:
    | "short_ship"
    | "over_ship"
    | "wrong_part"
    | "expired"
    | "no_product_date"
    | "no_product_place"
    | "other";
  note?: string;
  wrongPartNo?: string;
  mismatchText?: string;
  qty?: number;
}

export type CnScanGroupFlagInput = CnFlagItemInput & {
  itemIds: string[];
  expectedRevision: number;
};

export interface CnScanGroupResetInput {
  itemIds: string[];
  expectedRevision: number;
}

/** POST /receiving-cn/scan-tasks/:id/finalize body. */
export interface CnScanFinalizeInput {
  expectedRevision: number;
  unresolvedAs?: "short_ship";
}

export interface CnScanFinalizeResult {
  id: string;
  batchNo: string;
  /** NULL when every item was flagged (nothing to put away). */
  putAwayTaskId: string | null;
  revision: number;
}

/** POST /shelf-boxes response (a real, non-staging box). */
export interface ShelfBox {
  id: string;
  receivingOrderId: string | null;  shelfCode: string | null;
  status: string;
  createdDate: string;
}

/** GET /admin/shelves row (the admin CRUD read doubles as the PDA shelf list). */
export interface Shelf {
  code: string;
  zone: string | null;
  createdDate: string;
  lastUpdateDate: string;
}

// ------------------------------------------------------------------
// Pack (裝箱, spec docs/superpowers/specs/2026-11-20-pack-at-verify-
// design.md) — boxing moved from picking to the reworked verify
// stage. The queue is derived (pick-finished, label-clear orders with
// remaining pack work); the pack page scan credits rescanned_qty AND
// writes shipping_box_id in one server tx. Cross-order boxes: any
// unshipped box with ≥1 package is a valid scan target.
// ------------------------------------------------------------------

/** GET /pack-orders row — one picking order with remaining pack work. */
export interface PackOrderListRow {
  id: string;
  orderNo: string;
  pickingOrderType: string | null;
  customerCode: string | null;
  shipTo: string | null;
  deliveryDate: string | null;
  /** Username this order's pack task is assigned to (picking_tasks step='pack'). */
  assignee: string | null;
  packageCount: number;
  totalQty: number;
  rescannedQty: number;
  /** Packages not fully packed (rescanned < qty or not boxed yet). */
  remainingCount: number;
  workingBy: string | null;
  workingByName: string | null;
  workingAt: string | null;
  lastUpdateDate: string;
}

/** One package row inside a pack detail group. */
export interface PackPackageRow {
  id: string;
  qty: number;
  rescannedQty: number;
  shippingBoxId: string | null;
  labelVerified: boolean;
  labelBarcode: string | null;
  coo: string | null;
}

/** Pick-truth group per part + batch anchor (scanned_* fallback snapshot). */
export interface PackGroupRow {
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  qty: number;
  rescannedQty: number;
  packages: PackPackageRow[];
}

/** One of the order's boxes holding ≥1 of its packages (contents summary). */
export interface PackBoxRow {
  id: string;
  creatorOrderNo: string | null;
  /** Total packages in the box (any order). */
  packageCount: number;
  /** The order's packages in the box. */
  orderPackageCount: number;
  coos: string[];
  shippedAt: string | null;
  lastActivityAt: string | null;
}

/** GET /pack-orders/:id — order header + totals + groups + boxes. */
export interface PackOrderDetail {
  order: {
    id: string;
    orderNo: string;
    status: string;
    customerCode: string | null;
    shipTo: string | null;
    deliveryDate: string | null;
    assignee: string | null;
    /** Label mode (≥1 active internal label rule): inner-label orders scan
     *  the printed label — handled server-side per scan. */
    labelMode: boolean;
    /** Active carton rule matching this order (pack-at-verify): powers the
     *  per-box "Print outer label" action; null when none matches. */
    cartonRule: { ruleId: string; name: string } | null;
    /** Operator-confirmed completion (null = still in progress / ready). */
    packConfirmedAt: string | null;
    workingBy: string | null;
    workingByName: string | null;
    workingAt: string | null;
  };
  totals: {
    packageCount: number;
    totalQty: number;
    rescannedQty: number;
    remainingCount: number;
  };
  groups: PackGroupRow[];
  boxes: PackBoxRow[];
  /** This order's pack-scan rows — the box contents display + move/remove
   *  targets. Batch fields are what the scan carried (may differ from the
   *  pick-time anchor). */
  scans: PackScanRow[];
  /** Printed inner labels (label-mode orders): one row per printed label.
   *  `raw` = the QR content; each scan credits `qty` (MOQ) pcs. */
  printedLabels: { packageId: string; raw: string; qty: number; partNo: string; credited: number }[];
}

/** One accepted pack scan (POST /pack-orders/:orderId/scan → one row per
 *  credited portion). */
export interface PackScanRow {
  id: string;
  packageId: string;
  boxId: string | null;
  raw: string;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  qty: number;
  createdDate: string;
}

/** Client-side label decode result shape (POST /scan/decode, utils/labelDecode)
 *  as accepted by the pack scan's `identity` field. */
export interface PackScanIdentity {
  parsed?: {
    itemId?: string | null;
    qty?: number | null;
    coo?: string | null;
    dateCode?: string | null;
    lotCode?: string | null;
    cow?: string | null;
    wclItemNo?: string | null;
  };
}

/** POST /pack-orders/:orderId/scan result. */
export interface PackScanResult {
  orderId: string;
  boxId: string;
  credited: { packageId: string; qty: number }[];
  /** True when the page order is now fully packed (the server released the
   *  work-lock; the order drops off the pack queue). */
  orderComplete: boolean;
}

/** POST /pack-orders/:id/box-per-item result — one new box per selected
 *  pack scan, created in one transaction. */
export interface BoxPerItemResult {
  items: { scanId: string; packageId: string; boxId: string }[];
}

/** POST /shipping-boxes/:id/print-carton result. */
export interface PrintCartonLabelResult {
  labelCount: number;
  jobs: PrintJob[];
}

// ------------------------------------------------------------------
// Packaging stage (打包, spec docs/superpowers/specs/2026-11-10-packaging-
// shipping-steps-design.md) — order-keyed queue after verify: total weight +
// auto box count (server-recomputed at confirm) or pallet count, one confirm.
// GET /packaging-orders*
// ------------------------------------------------------------------

/** GET /packaging-orders?status= row. */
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

/** GET /packaging-orders/:orderId — row + the order's boxes. */
export interface PackagingOrderDetail extends PackagingOrderRow {
  boxes: {
    id: string;
    status: string;
    packageCount: number;
    closedAt: string;
    /** Per-box mode suggestions (spec 2026-11-23-packaging-per-box-entries):
     *  net weight from net_weight_formula × contents (kg); COO from the
     *  box's packages. Optional — older backends omit them. */
    suggestedNetWeight?: number;
    defaultCoo?: string;
  }[];
}

/** Per-box confirm entry: size = box_size_list code or free text; net
 *  pre-filled from the suggestion, editable; gross manual; COO editable. */
export interface PackagingBoxEntryInput {
  boxId: string;
  boxSize: string;
  netWeight: number;
  grossWeight: number;
  coo?: string | null;
}

/** POST /packaging-orders/:orderId/confirm payload (spec
 *  2026-11-16-packaging-box-cart-modes-design.md): box mode = 打包記錄 box
 *  count + total weight; cart (卡板) mode = one row per cart, each with its
 *  box count + weight; per-box mode (spec 2026-11-23-packaging-per-box-entries)
 *  = one entry per physical box, gated on steps.packaging.boxEntries. */
export type ConfirmPackagingPayload =
  | { mode: "box"; weight: number; boxCount: number }
  | { mode: "pallet"; pallets: { boxCount: number; weight: number }[] }
  | { mode: "per-box"; boxes: PackagingBoxEntryInput[] };

/** POST /packaging-orders/:orderId/confirm result. */
export interface ConfirmPackagingResult {
  id: string;
  boxCount: number;
}

// ------------------------------------------------------------------
// Flow config — GET /config, driven by the backend's warehouse_config row
// "flow" (FLOW_CONFIG env override; legacy FLOW_STEPS_DISABLED deprecated).
// Disabled steps hide their home tile.
// ------------------------------------------------------------------

export type FlowStep =
  | "receiving"
  | "receiving-cn"
  | "put-away"
  | "picking"
  | "label-printing"
  | "labeling"
  | "label-check"
  | "goods-verify"
  | "verify"
  | "packaging"
  | "shipping"
  | "put-back"
  | "stock-search"
  | "ad-hoc-put-away"
  | "shelf-exchange"
  | "internal-transfer";

export interface FlowConfig {
  flowSteps: Record<FlowStep, boolean>;
  /** Resolved steps.put-away section: autoCreateTasks switches the PDA
   *  put-away list from derived candidates to the task queue; suggestShelf
   *  is the backend's shelf-hint strategy ("existing-stock" | "off");
   *  skipScan shows the shelve-without-scanning checkboxes (spec
   *  2026-11-04). Optional — backends predating the knob omit it. */
  putAway: { autoCreateTasks: boolean; suggestShelf: string; skipScan?: boolean };
  /** Resolved steps.picking.allocation section: allowDockStock=false means
   *  only put-away stock allocates — receiving and picking are decoupled. */
  pickingAllocation: { allowDockStock: boolean };
  /** Resolved pdaListTemplates section: per-list {title, meta} display
   *  templates for the five PDA list pages. Optional — backends predating the
   *  feature omit it and the defaults render. */
  listTemplates?: Partial<
    Record<"receiving" | "picking" | "put-away" | "goods-verify" | "verify", { title?: string; meta?: string }>
  >;
  /** Org partitions this warehouse accepts ([] = all). Informational — the
   *  backend filters list/detail queries server-side. */
  allowedOrgIds: number[];
  /** Picking shelf-scan mode ("off" | "require-match" | "require-any").
   *  Optional — backends predating the feature omit it (= "off"). */
  pickingShelfScan?: "off" | "require-match" | "require-any";
  /** Picking scan-record mode (2026-11-19 aggregate scan-record spec):
   *  "item" (default) = per-line item-bound scans; "aggregate" = the PDA
   *  posts order-level reel scans (one package row per scan, per-part room
   *  checks). Optional — backends predating the key omit it (= "item"). */
  pickingScanRecord?: "item" | "aggregate";
  /** The receiving enclave's label date-code format ("wwyy" | "yyww").
   *  Canonical storage downstream of receiving is always YYWW; the PDA
   *  canonicalizes scanned label codes before comparing them against lots.
   *  Optional — backends predating the key omit it (= "wwyy"). */
  dateCodeFormat?: "wwyy" | "yyww";
  /** Week-numbering convention for RENDERING date codes (spec 2026-12-02):
   *  "iso" (default) = ISO Monday-start; "sunday" = Sunday-start, Jan 1
   *  always week 1. Render-only — storage stays ISO. Optional — backends
   *  predating the key omit it (= "iso"). */
  dateCodeWeekConvention?: "iso" | "sunday";
  /** Per-brand display date-code formats (spec 2026-11-24):
   *  parts.brand → "wwyy" | "yyww" | "yymm" | "yymmdd" | "mmyy"; display-only,
   *  canonical storage stays YYWW. Optional — backends predating the key
   *  omit it (= {}). */
  dateCodeBrandFormats?: Record<string, "wwyy" | "yyww" | "yymm" | "yymmdd" | "mmyy">;
  /** Resolved pdaViewConfig (spec 2026-10-04-pda-app-rewrite-design.md):
   *  per-list {title, meta[1-2], chip} + detail field lists. Optional —
   *  backends predating the key omit it and the legacy listTemplates render
   *  via the migration fallback. */
  viewConfig?: PdaViewConfigDto;
  /** CN receiving flow (backed by the `receiving-cn` flow step): when on,
   *  the warehouse runs the customer-receiving flow and the put-away pages
   *  read /put-away-cn/* instead of the standard put-away endpoints.
   *  Optional — backends predating the key omit it (= off). */
  cnReceiving?: boolean;
  /** Resolved steps.goods-verify section: mode "confirm" (default, HK —
   *  one-press pure confirmation) | "count" (PDA blind-counts per line, an
   *  admin compares against live totals and confirms/rejects). Optional —
   *  backends predating the key omit it (= "confirm"). */
  goodsVerify?: { mode?: "confirm" | "count" };
  /** Per-box packaging entries gate (spec 2026-11-23-packaging-per-box-entries):
   *  when on, the packaging confirm gains the 每箱 mode. Optional — older
   *  backends omit it (= off). */
  packagingBoxEntries?: boolean;
  labelingApplyMode?: "labeling" | "inline";
}


/** GET /config viewConfig section (fully resolved server-side; the client
 *  still merges defensively over its own defaults). */
export interface PdaViewConfigDto {
  lists?: Partial<
    Record<string, { title?: string; meta?: string[]; chip?: string }>
  >;
  receivingDetail?: {
    defaultGrouping?: string;
    itemFields?: string[];
    expandedFields?: string[];
  };
  pickingDetail?: { itemFields?: string[]; expandedFields?: string[]; mergeByPart?: boolean };
  putAwayDetail?: { itemFields?: string[]; expandedFields?: string[] };
}

// ------------------------------------------------------------------
// Goods verify — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §Goods verify (redesigned 2026-10-17 —
// shelf summary; count mode added 2026-11-18). Day-end generation
// creates one pending task per shelf with net on-hand movement that day
// (idempotent per task_date + shelf_code). The `movements` array carries
// the per-part summary.
// Mode "confirm" (default): verify is a pure confirmation — no countedQty,
// no adjustment. Mode "count": the operator blind-counts per line; an admin
// compares against live totals and confirms/rejects.
// Statuses are plain strings (pending | counted | verified; skipped is
// declared but unused).
// ------------------------------------------------------------------

/** One part's movement summary within a shelf task. */
export interface GoodsVerifyMovement {
  partNo: string;
  wclItemNo: string | null;
  description: string | null;
  /** Net on-hand quantity change this day (+/-). NEVER render this on the
   *  PDA in count mode — the count must be blind. */
  qtyChange: number;
  /** Current total on-hand quantity across all lots for this part on this shelf. */
  currentTotal: number;
}

/** GET /goods-verify-tasks row (also the verify/count response shape). */
export interface GoodsVerifyTaskListRow {
  id: string;
  /** YYYY-MM-DD. */
  taskDate: string;
  shelfCode: string;
  status: string;
  movements: GoodsVerifyMovement[];
  movementsCount: number;
  /** Count-mode lines submitted (0 in confirm mode). */
  countsCount: number;
  verifiedBy: string | null;
  verifiedAt: string | null;
}

/** Query filters for GET /goods-verify-tasks (all optional, ANDed). */
export interface GoodsVerifyTaskFilters {
  /** YYYY-MM-DD. */
  date?: string;
  status?: string;
  shelfCode?: string;
}

/** A movement line enriched server-side: the snapshot fields plus the LIVE
 *  shelf total (the admin's comparison baseline — the currentTotal snapshot
 *  goes stale after later stock moves) and the submitted count. */
export interface GoodsVerifyTaskLine extends GoodsVerifyMovement {
  liveTotal: number;
  countedQty: number | null;
  countedBy: string | null;
  countedAt: string | null;
}

/** GET /goods-verify-tasks/:id — task + enriched lines + count progress. */
export interface GoodsVerifyTaskDetail {
  task: GoodsVerifyTaskListRow & {
    createdDate: string;
  };
  lines: GoodsVerifyTaskLine[];
  progress: { countedLines: number; totalLines: number };
}

// ------------------------------------------------------------------
// Stock search — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §Stock search. One aggregate read
// (GET /stock-search) replaces the old suppliers → parts → lots
// cascade: `parts` is the distinct part list of the matching lots with
// onHandQty = Σ totalQty per part. Zero-qty lots are included by
// design. Read-only — no actorId.
// ------------------------------------------------------------------

/** Query filters for GET /stock-search (all optional, ANDed; partNo is a
 *  normalized substring match over part_no / wcl_item_no). The array-valued
 *  filters are any-of (IN) matches sent as repeated query params;
 *  `location` entries are exact "orgId:subInventoryCode" pairs. supplierCode
 *  traces the lot back to its receiving order (lot sources → invoices →
 *  order); dateCodeFrom/To are canonical YYWW range bounds. */
export interface StockSearchFilters {
  supplierCode?: string;
  partNo?: string;
  drawingNo?: string;
  shelfCode?: string[];
  zone?: string[];
  brand?: string[];
  /** Exact "orgId:subInventoryCode" pairs — matched as (org, sub-inventory)
   *  pairs, not independent dimensions. */
  location?: string[];
  dateCodeFrom?: string;
  dateCodeTo?: string;
}

export interface StockSearchPart {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  description: string | null;
  onHandQty: number;
}

export interface StockSearchLot {
  partNo: string;
  wclItemNo: string | null;
  description: string | null;
  brand: string;
  dateCode: string | null;
  /** Exact production date for Sunday-convention rendering (spec 2026-12-02). */
  dateCodeExact?: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** From inventory_lots.drawing_no. */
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

export interface StockSearchResult {
  parts: StockSearchPart[];
  lots: StockSearchLot[];
}

/** Paged variant of GET /stock-search (`?page=&pageSize=`) — flat lot rows
 *  plus the total matching row count (1-based page). */
export interface StockSearchPageResult {
  rows: StockSearchLot[];
  total: number;
}

/** Distinct filter values present in the current stock (GET
 *  /stock-search/options). Locations are limited to the caller's
 *  user_profiles sub-inventory scope (no scope row = unrestricted). */
export interface StockSearchOptions {
  brands: string[];
  zones: string[];
  shelves: { code: string; displayName?: string | null; zone: string | null }[];
  locations: {
    orgId: number | null;
    subInventoryCode: string | null;
    description: string | null;
    officeCode: string | null;
  }[];
}

/** GET /stock-search/summary — totals for the current filters ({} = overall). */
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

/** GET /admin/suppliers row (the admin CRUD read doubles as the PDA
 *  supplier dropdown list — same trick as the shelf list). */
export interface SupplierListRow {
  id: string;
  code: string;
  name: string;
  shortName: string | null;
}

/** GET /admin/countries row (the admin CRUD read doubles as the PDA country
 *  dropdown list — same trick as the supplier/shelf lists). code = ISO 3166-1
 *  alpha-2; shortCode = single char for the date-code display template. */
export interface CountryRow {
  id: string;
  code: string;
  name: string;
  shortCode: string | null;
}

// ------------------------------------------------------------------
// Ad-hoc put-away — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §Ad-hoc put-away. Items with no receiving
// order (old store stock, write-out returns) put away directly to a shelf.
// ------------------------------------------------------------------

/** One scanned item in an ad-hoc put-away batch. */
export interface AdHocPutAwayItem {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  serialNo: string | null;
  orgId: number;
  subInventoryCode: string;
}

/** POST /ad-hoc-put-away response. */
export interface AdHocPutAwayResult {
  id: string;
  itemCount: number;
  totalQty: number;
  shelfCode: string;
}

/** One valid (org_id, sub_inventory_code) pair for the location selector. */
export interface AdHocPutAwayLocation {
  orgId: number;
  subInventoryCode: string;
  label: string | null;
}

/** GET /ad-hoc-put-away/locations response — defaultLocation is the
 *  ADHOC_PUTAWAY_DEFAULT_SUB env pre-select (validated against the pairs;
 *  null = unset or no match). */
export interface AdHocPutAwayLocationsResult {
  locations: AdHocPutAwayLocation[];
  defaultLocation: AdHocPutAwayLocation | null;
}

/** GET /ad-hoc-put-away/brands response. */
export interface AdHocPutAwayBrandsResult {
  brands: string[];
}

// ------------------------------------------------------------------
// Shelf exchange — DTOs matching apps/backend (:3002), see
// docs/backend/api-design.md §Shelf exchange. Move stock from one shelf
// to another: scan source shelf → item label (qty from the label) →
// target shelf → confirm.
// ------------------------------------------------------------------

/** POST /shelf-exchange/preview response — the resolved source lot. */
export interface ShelfExchangePreview {
  lotId: string;
  partNo: string;
  wclItemNo: string | null;
  /** parts.brand of the lot's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand?: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  totalQty: number;
  availableQty: number;
  qty: number;
}

/** POST /shelf-exchange response. */
export interface ShelfExchangeResult {
  id: string;
  sourceShelfCode: string;
  targetShelfCode: string;
  partNo: string;
  qty: number;
  sourceRemaining: number;
  targetTotal: number;
}

/** POST /shelf-exchange/batch request item — one queued (previewed) lot. */
export interface ShelfExchangeBatchItem {
  lotId: string;
  qty: number;
}

/** POST /shelf-exchange/batch response — one result per source lot. */
export interface ShelfExchangeBatchItemResult {
  lotId: string;
  id: string;
  partNo: string;
  qty: number;
  sourceRemaining: number;
  targetTotal: number;
}

/** POST /shelf-exchange/batch response — the whole list moves atomically. */
export interface ShelfExchangeBatchResult {
  sourceShelfCode: string;
  targetShelfCode: string;
  items: ShelfExchangeBatchItemResult[];
  totalQty: number;
}
