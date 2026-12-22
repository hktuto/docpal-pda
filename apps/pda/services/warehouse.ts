import type {
  ReceivingFilter,
  ReceivingOrderListQuery,
  PickingOrderListQuery,
  ListPage,
  ReceivingOrderListRow,
  ReceivingOrderDetail,
  ReceivingPickingSection,
  ReceivingScanInput,
  ReceivingScanResult,
  ReceivingItemMismatch,
  ReportMismatchInput,
  PickingOrderListRow,
  PickingOrderDetail,
  PickingWorkLock,
  LabelPrintRuleMatch,
  MappedPartSummary,
  PrintLabelOverride,
  LabelingApplyEntry,
  LabelingApplyList,
  LabelingVerifyResult,
  FinishLabelCheckResult,
  PrintPickingLabelResult,
  AutoLabelingJob,
  LabelingOrderListQuery,
  LabelingOrderRow,
  LabelPrintingOrderListQuery,
  LabelPrintingOrderRow,
  FinishPickingOrderResult,
  FinishLabelPrintingResult,
  ScanPickingItemInput,
  ScanPickingOrderReelInput,
  ScanPickingOrderReelResult,
  PickingShelfStockQuery,
  ReportPickingIssueEntry,
  ReportPickingIssuesResult,
  PutAwayCandidate,
  PutAwayDetail,
  PutAwayTaskDetail,
  PutAwayTaskListRow,
  PutBackTaskDetail,
  PutBackTaskListRow,
  InternalTransferQueueRow,
  InternalTransferPickingDetail,
  InternalTransferBatchRequest,
  InternalTransferBatchPreview,
  InternalTransferBatchCommitRequest,
  InternalTransferBatchCommitResult,
  PutAwayScanResult,
  CnPutAwayCompleteItem,
  CnManualReceiptOrder,
  ManualReceivingSessionItemInput,
  ManualReceivingSessionState,
  CnManualReceiptResult,
  CnScanGroupFlagInput,
  CnScanGroupResetInput,
  CnScanAggregateInput,
  CnScanAggregateResult,
  CnScanFinalizeInput,
  CnScanFinalizeResult,
  CnScanTaskDetail,
  CnScanTaskListRow,
  ScanPickingItemResult,
  Shelf,
  PackOrderListRow,
  PackOrderDetail,
  PackScanIdentity,
  PackScanResult,
  BoxPerItemResult,
  ShippingBoxListRow,
  PrintCartonLabelResult,
  PackagingOrderRow,
  PackagingOrderDetail,
  ConfirmPackagingResult,
  ConfirmPackagingPayload,
  FlowConfig,
  GoodsVerifyTaskListRow,
  GoodsVerifyTaskDetail,
  GoodsVerifyTaskFilters,
  StockSearchFilters,
  StockSearchResult,
  StockSearchPageResult,
  StockSearchOptions,
  StockSearchSummary,
  SupplierListRow,
  CountryRow,
  SupplierQrcodeTemplate,
  ScanPartException,
  ScanDecodeInput,
  ScanDecodeResult,
  DrawnoLearnInput,
  DrawnoLearnResult,
  PartOption,
  AdHocPutAwayItem,
  AdHocPutAwayResult,
  AdHocPutAwayLocation,
  AdHocPutAwayLocationsResult,
  ShelfExchangePreview,
  ShelfExchangeResult,
  ShelfExchangeBatchItem,
  ShelfExchangeBatchResult,
} from "./types";
import { createBackendWarehouseService } from "./adapters/backendWarehouse";

export interface WarehouseService {
  // Receiving
  getReceivingOrders(filter: ReceivingFilter, query?: ReceivingOrderListQuery): Promise<ListPage<ReceivingOrderListRow>>;
  getReceivingOrder(id: string): Promise<ReceivingOrderDetail>;
  confirmReceivingOrderArrived(id: string): Promise<void>;
  scanReceiving(orderId: string, input: ReceivingScanInput): Promise<ReceivingScanResult>;

  // Mismatches (item-keyed: every call addresses the receiving invoice ITEM id)
  getActiveMismatch(itemId: string): Promise<ReceivingItemMismatch | null>;
  reportMismatch(itemId: string, input: ReportMismatchInput): Promise<void>;
  editMismatch(itemId: string, input: ReportMismatchInput): Promise<void>;
  confirmMismatch(itemId: string): Promise<void>;
  cancelMismatch(itemId: string): Promise<void>;

  // Picking (receiving detail view — nested orders with items/boxes/logs embedded)
  getPickingOrdersByReceivingOrder(id: string): Promise<ReceivingPickingSection>;

  // Picking — nested detail read; mutations mirror the backend verbs
  // one-to-one (docs/backend/api-design.md §Picking). The shipping-box
  // verbs are shared with the receiving picking tab and the measuring flow.
  getPickingOrders(query?: PickingOrderListQuery): Promise<ListPage<PickingOrderListRow>>;
  getPickingOrder(id: string): Promise<PickingOrderDetail>;
  // Label-print rules matching a finished picking order (spec 2026-10-27;
  // first-match-wins per label type, at most one carton/item_box/item match).
  getPickingLabelPrintRules(orderId: string): Promise<LabelPrintRuleMatch[]>;
  // Print-page preview for a MAPPED rule (spec 2026-12-02-label-print-
  // field-mapping): per-part qty / resolved MOQ/MPQ / label counts under both
  // chunk modes — the data the print-page editor shows for review/edit.
  getMappedLabelPreview(orderId: string, ruleId: string): Promise<{ parts: MappedPartSummary[] }>;
  // Label apply + verify (spec 2026-11-28-labeling-apply-verify): the printed
  // inner labels with apply state + the pack-gate unapplied count.
  getLabelingApplyList(orderId: string): Promise<LabelingApplyList>;
  // 貼標 pairing: apply ONE printed label (exact raw match; productRaw pairs
  // the reel). Sets label_verified when the package's labels are all applied.
  verifyLabelingLabel(orderId: string, raw: string, productRaw?: string | null): Promise<LabelingVerifyResult>;
  // Server-side label print (spec 2026-10-29): the backend converts the order
  // to printingParams and proxies the print service. `printer` is the
  // caller-picked agent printer (serviceId + deviceKey); absent = the
  // template's default printer.
  printPickingLabel(
    orderId: string,
    ruleId: string,
    printer?: { serviceId: string; deviceKey: string },
    inlinePackageId?: string,
    // Print-time chunk mode + MOQ/MPQ overrides (spec 2026-12-02) — mapped
    // rules only; absent → code-converter behavior unchanged.
    overrides?: { chunkBy?: string; overrides?: PrintLabelOverride[]; reuseLastPayload?: boolean }
  ): Promise<PrintPickingLabelResult>;
  // Auto labeling machine (spec 2026-11-12): create the pending print job
  // for an auto_machine rule; the machine claims it at its physical button.
  createAutoLabelingJob(
    orderId: string,
    ruleId: string,
    overrides?: { chunkBy?: string; overrides?: PrintLabelOverride[] }
  ): Promise<AutoLabelingJob>;
  getAutoLabelingJob(orderId: string): Promise<AutoLabelingJob | null>;
  scanPickingItem(
    itemId: string,
    input: ScanPickingItemInput
  ): Promise<ScanPickingItemResult>;
  // Aggregate order-level reel scan (flow config pickingScanRecord=aggregate).
  scanPickingOrderReel(
    orderId: string,
    input: ScanPickingOrderReelInput
  ): Promise<ScanPickingOrderReelResult>;
  // require-match scan-time presence check: stock of the part at the shelf.
  getPickingShelfStock(query: PickingShelfStockQuery): Promise<{ qty: number }>;
  removeScannedPackage(packageId: string): Promise<void>;
  // Explicit finish: all items picked → order finished (boxing moved to the
  // pack stage — spec 2026-11-20-pack-at-verify; `not_all_items_fully_boxed`
  // is a legacy message name). Boxing is not required to finish.
  // labelPrintingPending/labelingPending (specs 2026-11-02 / 2026-10-28):
  // true when the order entered the label-printing / labeling stage.
  finishPickingOrder(id: string): Promise<FinishPickingOrderResult>;
  // Label-printing queue (spec 2026-11-02): picking_finished orders awaiting
  // their internal labels at the printer bench; finishLabelPrinting clears
  // the stage (409 label_printing_not_pending when already done — treat as
  // done) and reports whether the order moved on to labeling.
  getLabelPrintingOrders(query?: LabelPrintingOrderListQuery): Promise<ListPage<LabelPrintingOrderRow>>;
  finishLabelPrinting(orderId: string): Promise<FinishLabelPrintingResult>;
  // Labeling queue (spec 2026-10-28): picking_finished orders still awaiting
  // their labels, paged like the picking list; finishLabeling clears the
  // stage (409 labeling_not_pending when already done — treat as done).
  getLabelingOrders(query?: LabelingOrderListQuery): Promise<ListPage<LabelingOrderRow>>;
  finishLabeling(orderId: string): Promise<{ id: string; status: string; labelingPending: boolean }>;
  // Label-check queue (檢查, spec 2026-12-01): standalone pairing check for
  // orders with printed inner labels after 貼標 confirm (label-check step on);
  // reuses the labeling apply-list/verify endpoints for the pairing scans.
  getLabelCheckOrders(query?: LabelingOrderListQuery): Promise<ListPage<LabelingOrderRow>>;
  finishLabelCheck(orderId: string): Promise<FinishLabelCheckResult>;
  reportPickingOrderIssues(
    entries: ReportPickingIssueEntry[]
  ): Promise<ReportPickingIssuesResult>;

  // Page-driven work lock: acquire/refresh while the order page is open
  // (throws ApiError 409 with body {error: "lock_held", holderName} when held
  // by another user); release is fire-and-forget on page leave.
  acquirePickingWorkLock(id: string): Promise<PickingWorkLock>;
  releasePickingWorkLock(id: string): void;

  // Put-away — one aggregate read replaces the old lots/scans/boxes stitch;
  // scan matching stays client-side (QR templates), mutations are per-verb.
  getPutAwayCandidates(): Promise<PutAwayCandidate[]>;
  getPutAwayDetail(receivingOrderId: string): Promise<PutAwayDetail>;
  // Put-away tasks (GET /put-away-tasks*) — the auto-created work queue used
  // when the backend's putAway.autoCreateTasks config is on; the detail is
  // the same aggregate plus the task row and per-item shelf hints.
  listPutAwayTasks(status?: string): Promise<PutAwayTaskListRow[]>;
  getPutAwayTaskDetail(id: string): Promise<PutAwayTaskDetail>;
  listPutBackTasks(status?: string): Promise<PutBackTaskListRow[]>;
  getPutBackTaskDetail(id: string): Promise<PutBackTaskDetail>;
  completePutBackTask(id: string, shelfCode?: string | null): Promise<{ id: string; itemsCredited: number; totalQty: number }>;

  // Internal transfer PDA flow (spec 2026-11-10 stage 2): queue + detail,
  // work lock, allocation-capped pick scans, package removal, issue report,
  // finish branches, native shelving for the unlinked branch.
  listInternalTransferQueue(): Promise<InternalTransferQueueRow[]>;
  getInternalTransferPickingDetail(id: string): Promise<InternalTransferPickingDetail>;
  acquireInternalTransferWorkLock(id: string): Promise<{ orderId: string; workingBy: string }>;
  releaseInternalTransferWorkLock(id: string): void;
  scanInternalTransferItem(
    itemId: string,
    input: { allocationId: string; qty: number; dateCode?: string | null; lotCode?: string | null; coo?: string | null; cow?: string | null; shelfCode?: string | null; boxId?: string | null }
  ): Promise<{ packageIds: string[] }>;
  /** Item-QR-label scan — the label's qty IS the pick qty (no prompt);
   *  consumes the item's remaining reservations FIFO, spanning rows when
   *  one label crosses two lots. */
  scanInternalTransferLabel(
    itemId: string,
    input: { qty: number; dateCode?: string | null; lotCode?: string | null; coo?: string | null; cow?: string | null; shelfCode?: string | null; boxId?: string | null }
  ): Promise<{ packageIds: string[] }>;
  removeInternalTransferPackage(packageId: string): Promise<void>;
  reportInternalTransferIssue(id: string, input: { reason: string; qty?: number; note?: string | null }): Promise<void>;
  finishInternalTransferOrder(id: string): Promise<{ id: string; status: string; allocations: Record<string, { fullyAllocated: number; demands: number } | null> }>;
  previewInternalTransferBatch(id: string, input: InternalTransferBatchRequest): Promise<InternalTransferBatchPreview>;
  commitInternalTransferBatch(id: string, input: InternalTransferBatchCommitRequest): Promise<InternalTransferBatchCommitResult>;
  shelveInternalTransferPackages(
    id: string,
    input: { partNo: string; qty?: number; dateCode?: string | null; shelfCode: string }
  ): Promise<{ shelved: number; taskCompleted: boolean }>;
  getShelves(): Promise<Shelf[]>;
  // Scans with a shelfCode commit straight onto that shelf in the same tx
  // (the order's invisible box there is found-or-created backend-side — spec
  // 2026-10-06); without one the scan waits in the pending (staging) list.
  recordPutAwayScan(
    receivingOrderId: string,
    receivingInvoiceItemId: string,
    qty: number,
    dateCode: string | null,
    lotCode: string | null,
    coo: string | null,
    cow: string | null,
    shelfCode?: string | null,
    /** Supplier-template serial (e.g. iC-Haus LTS); fallback dedup key when
     *  no raw is sent. */
    serialNo?: string | null,
    /** Full scanned QR string; the backend rejects a repeat raw on the same
     *  order with 409 label_already_scanned (sent on the first split portion
     *  of a label only). */
    raw?: string | null
  ): Promise<PutAwayScanResult>;
  // Commit pending scans onto a shelf in one tx (all of them, or just the
  // given scanIds for the pending list's per-row "Add to shelf").
  commitPutAwayToShelf(
    receivingOrderId: string,
    shelfCode: string,
    scanIds?: string[]
  ): Promise<{ count: number; qty: number }>;
  removePutAwayScannedPiece(scanId: string): Promise<void>;
  /** Reverse a committed scan: the stock leaves the shelf (lot + ledger
   *  reversal); 409 lot_has_pick_allocations when the lot feeds picks. */
  removePutAwayScanFromShelf(scanId: string, boxId: string): Promise<void>;

  // CN put-away (docs/backend/api-design.md §CN put-away) — served by
  // /put-away-cn/* while the flow config's cnReceiving flag is on (every
  // endpoint 404s when off). Normalized onto the standard put-away task
  // types above so the put-away pages stay one UI: the task list/detail
  // feed the same rows/aggregate; completion is one batch call per task
  // (the CN world has no per-scan staging, so the PDA holds the in-progress
  // pieces locally and posts them on confirm — same pattern as ad-hoc
  // put-away).
  listCnPutAwayTasks(status?: string): Promise<PutAwayTaskListRow[]>;
  getCnPutAwayTaskDetail(id: string): Promise<PutAwayTaskDetail>;
  completeCnPutAwayTask(
    taskId: string,
    items: CnPutAwayCompleteItem[]
  ): Promise<{ taskCompleted: boolean }>;

  // CN manual receiving (手動收貨) — POST /receiving-cn/manual-receipts (spec
  // 2026-10-27-manual-receiving-pda-design): commits the whole PDA-staged
  // task in one call; 404 while the cnReceiving flag is off.
  createCnManualReceipt(orders: CnManualReceiptOrder[]): Promise<CnManualReceiptResult>;
  // 手動收貨 shared session (owner 2026-12-08): several operators scan into
  // the same task — every mutation returns the fresh session state.
  getCurrentManualSession(): Promise<{ session: ManualReceivingSessionState | null }>;
  ensureManualSession(): Promise<{ session: ManualReceivingSessionState }>;
  addManualSessionOrder(sessionId: string, orderNo: string, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState }>;
  renameManualSessionOrder(sessionId: string, orderId: string, orderNo: string, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState }>;
  removeManualSessionOrder(sessionId: string, orderId: string, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState }>;
  addManualSessionItem(sessionId: string, item: ManualReceivingSessionItemInput, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState }>;
  updateManualSessionItem(sessionId: string, itemId: string, patch: Partial<ManualReceivingSessionItemInput>, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState }>;
  removeManualSessionItem(sessionId: string, itemId: string, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState }>;
  completeManualSession(sessionId: string, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState; receipt: CnManualReceiptResult }>;
  cancelManualSession(sessionId: string, expectedRevision?: number): Promise<{ session: ManualReceivingSessionState }>;

  // CN receiving scan (收貨掃描, spec 2026-11-01-cn-receiving-scan) —
  // /receiving-cn/scan-tasks/*: PDF-upload CN orders confirmed via OCR sit
  // in status `scanning`; the PDA scans/flags each item server-side (one
  // small tx per action) and finalizes the order into put-away. 404 while
  // the cnReceiving flag is off.
  listCnScanTasks(): Promise<CnScanTaskListRow[]>;
  getCnScanTask(id: string): Promise<CnScanTaskDetail>;
  scanCnTaskAggregate(taskId: string, input: CnScanAggregateInput): Promise<CnScanAggregateResult>;
  flagCnScanGroup(taskId: string, input: CnScanGroupFlagInput): Promise<CnScanTaskDetail>;
  resetCnScanGroup(taskId: string, input: CnScanGroupResetInput): Promise<CnScanTaskDetail>;
  // Undo one active event once; the reviewed revision prevents stale removal.
  removeCnScanEvent(taskId: string, eventId: string, input: { expectedRevision: number }): Promise<CnScanTaskDetail>;
  finalizeCnScanTask(taskId: string, input: CnScanFinalizeInput): Promise<CnScanFinalizeResult>;

  // Pack (裝箱, spec 2026-11-20-pack-at-verify) — the reworked verify stage:
  // order-scoped queue + per-order pack page. The scan is matched and
  // credited server-side (aggregate per part + batch anchor, FIFO partial
  // credits, label-mode dedupe, one-COO-per-box) — the client only decodes
  // the label (POST /scan/decode via utils/labelDecode) and posts the raw +
  // identity + current box. Work-lock: same mechanism/expiry as picking
  // (acquire on page mount, refresh, keepalive release on leave); the
  // completing scan releases the lock server-side.
  getPackOrders(opts?: { search?: string; limit?: number; offset?: number }): Promise<ListPage<PackOrderListRow>>;
  getPackOrder(id: string): Promise<PackOrderDetail>;
  // 409 {error: "lock_held", holderName} when another operator holds the
  // order; 409 picking_order_not_open when the order left the pack stage.
  lockPackOrder(id: string): Promise<PickingWorkLock>;
  // Best-effort release on page leave (keepalive DELETE, fire-and-forget).
  unlockPackOrder(id: string): void;
  scanPack(
    orderId: string,
    input: { raw: string; boxId?: string; newBox?: boolean; identity?: PackScanIdentity; qty?: number }
  ): Promise<PackScanResult>;
  // Unshipped boxes with ≥1 package (any order) — the box switcher list.
  listShippingBoxes(): Promise<ShippingBoxListRow[]>;
  // Create an empty box (creator = the pack order) and select it.
  createShippingBox(orderId: string): Promise<{ id: string }>;
  // Only empty + unshipped boxes are deletable (409 box_not_empty).
  deleteShippingBox(boxId: string): Promise<void>;
  // Correction path: move a package between boxes / out of a box (boxId
  // null); credits untouched; the one-COO-per-box rule applies (409
  // box_coo_mismatch).
  movePackage(packageId: string, boxId: string | null): Promise<void>;
  confirmPackComplete(orderId: string): Promise<{ id: string; orderNo: string }>;
  movePackScan(scanId: string, boxId: string): Promise<void>;
  removePackScan(scanId: string): Promise<void>;
  // Box per item: one new box per selected pack scan of this order (one
  // transaction; credits untouched, package pointer follows its scan).
  boxPerItem(orderId: string, scanIds: string[]): Promise<BoxPerItemResult>;
  // Per-box outer (carton) label from the pack page (spec §10): the box's
  // creator order's active carton rule; reprints allowed.
  printCartonLabel(
    boxId: string,
    input: { ruleId: string; serviceId?: string; deviceKey?: string }
  ): Promise<PrintCartonLabelResult>;

  // Packaging stage (打包, spec 2026-11-10 + 2026-11-16 box/cart modes):
  // order-keyed queue after verify; confirm takes the box-mode payload
  // (打包記錄 box count + total weight) or the cart-mode payload (one row per
  // 卡板, each box count + weight). 409 packaging_not_ready covers double-confirm.
  getPackagingOrders(status?: string): Promise<PackagingOrderRow[]>;
  getPackagingOrder(orderId: string): Promise<PackagingOrderDetail>;
  confirmPackaging(orderId: string, payload: ConfirmPackagingPayload): Promise<ConfirmPackagingResult>;
  /** Box-size master options for the per-box size dropdown (spec 2026-11-23). */
  getBoxSizes(): Promise<{ id: string; code: string; description: string | null }[]>;

  // Flow config (GET /config) — which home tiles the backend's flow config
  // (warehouse_config row "flow") disables, plus the picking allocation
  // policy (allowDockStock).
  getFlowConfig(): Promise<FlowConfig>;

  // Goods verify — task-based (docs/backend/api-design.md §Goods verify).
  // Tasks are generated by the backend day-end cron job (no client trigger);
  // verify is one call per task (countedQty optional; a mismatch corrects the
  // lot and writes an ADJUST ledger row server-side).
  getGoodsVerifyTasks(filters?: GoodsVerifyTaskFilters): Promise<GoodsVerifyTaskListRow[]>;
  getGoodsVerifyTask(id: string): Promise<GoodsVerifyTaskDetail>;
  verifyGoodsVerifyTask(id: string, countedQty?: number): Promise<GoodsVerifyTaskListRow>;

  // Supplier QR templates — barcode-type whitelists for the hardware
  // scanner (GET /scan-templates). Label decoding moved server-side.
  getSupplierQrTemplates(): Promise<SupplierQrcodeTemplate[]>;

  // Active scan part-exception mappings (GET /scan-part-exceptions, owner
  // 2026-12-22): manual "source key → target wcl_item_no" map — the picking
  // scan translates scanned part keys against this cache client-side.
  getScanPartExceptions(): Promise<ScanPartException[]>;

  // Server-side label decode (POST /scan/decode): supplier templates +
  // month-counter periods + NCC drawing-code resolution need DB lookups.
  decodeScan(input: ScanDecodeInput): Promise<ScanDecodeResult>;

  // NCC fallback scan (POST /scan/drawno-learn): after drawno_not_found the
  // operator scans the reel's parts-name barcode — a unique parts-master
  // resolution is recorded into wcl_part_drawno so the drawing code
  // resolves on every later scan.
  learnDrawnoPart(input: DrawnoLearnInput): Promise<DrawnoLearnResult>;

  // Stock search — one aggregate read (GET /stock-search) replaces the old
  // suppliers → parts → lots cascade; zero-qty lots come back by design.
  // The filter set mirrors the admin console so both surfaces query the
  // same way. The admin suppliers CRUD read doubles as the supplier filter
  // dropdown (same trick as getShelves).
  searchStock(filters?: StockSearchFilters): Promise<StockSearchResult>;
  /** Paged lot rows (`?page=&pageSize=`) for the mobile load-more list. */
  searchStockPage(
    filters: StockSearchFilters,
    page: number,
    pageSize: number
  ): Promise<StockSearchPageResult>;
  // Distinct filter values present in the current stock (brands, zones,
  // shelves, locations) — locations are limited to the caller's user scope.
  getStockSearchOptions(): Promise<StockSearchOptions>;
  // Filtered totals (items / on-hand / available) for the summary strip.
  getStockSearchSummary(filters?: StockSearchFilters): Promise<StockSearchSummary>;
  getSuppliers(): Promise<SupplierListRow[]>;
  // Country list for the COO/COW dropdowns (admin CRUD read, code = ISO alpha-2).
  getCountries(): Promise<CountryRow[]>;

  // Parts master search for the /print-product-label part dropdown (GET
  // /parts?search=&brand=) — server-side ILIKE, capped at 200 rows so the PDA
  // never ships the ~100k-row table.
  getParts(query?: { search?: string; brand?: string }): Promise<PartOption[]>;

  // Ad-hoc put-away (spec 2026-10-07-ad-hoc-put-away-design.md) — items
  // with no receiving order put away directly to a shelf. The PDA holds the
  // in-progress scan list in local state; the backend only sees the confirmed
  // batch.
  getAdHocPutAwayLocations(): Promise<AdHocPutAwayLocationsResult>;
  getAdHocPutAwayBrands(): Promise<string[]>;
  /** Canonical parts-master row for a scanned part (null when unknown) — the
   *  screen shows these keys instead of the client-side single-brand guess. */
  lookupAdHocPutAwayPart(partNo: string): Promise<{ partNo: string; wclItemNo: string; brand: string } | null>;
  commitAdHocPutAway(input: {
    brand: string;
    shelfCode: string;
    items: AdHocPutAwayItem[];
  }): Promise<AdHocPutAwayResult>;

  // Shelf exchange (spec 2026-10-12-shelf-exchange-design.md) — move stock
  // from one shelf to another: scan source shelf → item label (qty from the
  // label) → target shelf → confirm. preview resolves + validates the source
  // lot right after the item scan; commit performs the move atomically.
  previewShelfExchange(input: {
    sourceShelfCode: string;
    partNo?: string;
    wclItemNo?: string | null;
    qty: number;
    dateCode?: string | null;
    lotCode?: string | null;
    coo?: string | null;
    cow?: string | null;
  }): Promise<ShelfExchangePreview>;
  commitShelfExchange(input: {
    sourceShelfCode: string;
    targetShelfCode: string;
    lotId: string;
    qty: number;
  }): Promise<ShelfExchangeResult>;
  /** Batch commit (spec 2026-12-03-shelf-exchange-batch-design.md): the
   *  whole scanned-items list moves atomically on one target-shelf confirm. */
  commitShelfExchangeBatch(input: {
    sourceShelfCode: string;
    targetShelfCode: string;
    items: ShelfExchangeBatchItem[];
  }): Promise<ShelfExchangeBatchResult>;

  // Bug reporting (spec docs/superpowers/specs/2026-11-05-in-app-bug-report-design.md)
  reportBug(input: BugReportInput): Promise<{ id: string }>;
}

/** POST /bug-reports payload; reporter comes from the JWT server-side. */
export interface BugReportInput {
  app: "pda" | "admin";
  route: string;
  category: string | null;
  note: string;
  context: { userAgent: string; sessionId: string; appVersion?: string; apiBaseUrl?: string };
  trail: unknown[];
  photo?: string | null;
  photoMime?: string | null;
}

export interface CreateWarehouseServiceOptions {
  apiBaseUrl?: string;
}

export function createWarehouseService(
  options: CreateWarehouseServiceOptions
): WarehouseService {
  return createBackendWarehouseService(options);
}
