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
  PrintPickingLabelResult,
  AutoLabelingJob,
  LabelingOrderListQuery,
  LabelingOrderRow,
  LabelPrintingOrderListQuery,
  LabelPrintingOrderRow,
  FinishPickingOrderResult,
  FinishLabelPrintingResult,
  FinishLabelCheckResult,
  ScanPickingItemInput,
  ScanPickingOrderReelInput,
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
  ScanPickingItemResult,
  ScanPickingOrderReelResult,
  PutAwayScanResult,
  CnPutAwayCompleteItem,
  CnScannedLabel,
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
  AdHocPutAwayItem,
  AdHocPutAwayResult,
  AdHocPutAwayLocation,
  AdHocPutAwayLocationsResult,
  ShelfExchangePreview,
  ShelfExchangeResult,
  ShelfExchangeBatchItem,
  ShelfExchangeBatchResult,
} from "../types";
import type { WarehouseService, BugReportInput } from "../warehouse";
import { createApiClient, ApiError } from "../apiClient";
import { emitOutdatedWarning } from "../scanWarningBus";

export interface CreateBackendWarehouseServiceOptions {
  apiBaseUrl?: string;
}

/** Backend scan-templates row (GET /scan-templates). */
interface ScanTemplateRow {
  supplierCode: string;
  qrTemplate: string | null;
  qtyEncoding: string | null;
  dateCodeEncoding: string | null;
  barcodeTypes: string[] | null;
  brands: string[] | null;
}

// --- CN put-away (GET /put-away-cn/*) raw rows — normalized onto the
// standard put-away types by the service methods below.

/** GET /put-away-cn/tasks row. */
interface CnPutAwayTaskListRowRaw {
  id: string;
  status: string;
  receivingOrderCnId: string;
  batchNo: string;
  invoiceNos: string | null;
  deliveryDate: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  receivedItems: number;
  remainingItems: number;
  createdDate: string;
}

/** GET /put-away-cn/tasks/:id expected-item row (remaining = received −
 *  picked − put away; no allocation/staged deductions in the CN world). */
interface CnPutAwayItemRaw {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  invoiceNo: string;
  lineQty: number | null;
  receivedQty: number;
  pickedQty: number;
  putAwayQty: number;
  remainingQty: number;
  ctnNo: string | null;
  poNo: string | null;
  poLine: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  suggestedShelfCode: string | null;
  suggestionReason: PutAwayTaskDetail["items"][number]["suggestionReason"];
}

/** GET /put-away-cn/tasks/:id payload. */
interface CnPutAwayTaskDetailRaw {
  task: { id: string; status: string; receivingOrderCnId: string; createdDate: string };
  order: { id: string; batchNo: string; status: string; deliveryDate: string | null; invoiceNos: string | null; dateCode: string | null };
  items: CnPutAwayItemRaw[];
  lots: PutAwayTaskDetail["lots"];
  scannedLabels?: CnScannedLabel[];
}

/**
 * WarehouseService implementation talking to apps/backend (:3002).
 *
 * Step 2 (receiving flow): receiving list/detail/confirm-arrival, the nested
 * picking section, server-side receiving scans, the item-keyed mismatch
 * lifecycle, and scan templates are real HTTP calls. Step 3 (put-away flow):
 * candidates, the one aggregate detail read, staging-scan recording, box
 * membership verbs, and the shelf list are real HTTP calls.
 * Step 4 (picking flow): list/detail reads, scan-to-pick, package removal,
 * finish, and batch issue reports are real HTTP calls (boxing moved to the
 * pack stage — spec 2026-11-20-pack-at-verify). Step 5 (goods verify flow):
 * day-end task generation, the task queue reads, and per-task verify are
 * real HTTP calls. Step 7 (stock search): the one aggregate
 * `/stock-search` read plus the admin suppliers dropdown list are real
 * HTTP calls — every flow is now migrated (see docs/backend/api-design.md).
 * Step 8 (pack flow): the derived pack queue, the order detail, the
 * work-lock, the one-call pack scan (server-side matching), and the box
 * verbs (list/create/delete/move/carton print) are real HTTP calls, and
 * GET /config exposes the env-driven flow-step toggles.
 *
 * Auth: every request carries `Authorization: Bearer <token>` (wired in
 * apiClient via the shared token getter); the server derives the actor from
 * the JWT, so mutation bodies no longer send actorId.
 */
export function createBackendWarehouseService(
  options: CreateBackendWarehouseServiceOptions
): WarehouseService {
  const client = createApiClient({ baseUrl: options.apiBaseUrl ?? "" });

  // Simple in-memory caches for dropdown data that rarely changes. These
  // persist for the lifetime of the service instance (i.e. the app session),
  // avoiding redundant fetches when users navigate back to the page.
  let shelvesCache: Shelf[] | null = null;
  let adHocPutAwayBrandsCache: string[] | null = null;
  let adHocPutAwayLocationsCache: AdHocPutAwayLocationsResult | null = null;

  return {
    // Receiving
    async getReceivingOrders(
      filter: ReceivingFilter,
      query?: ReceivingOrderListQuery
    ): Promise<ListPage<ReceivingOrderListRow>> {
      return client.get("/receiving-orders", {
        status: filter === "all" ? undefined : filter,
        search: query?.search,
        limit: query?.limit,
        offset: query?.offset,
      });
    },
    async getReceivingOrder(id: string): Promise<ReceivingOrderDetail> {
      return client.get(`/receiving-orders/${id}`);
    },
    async confirmReceivingOrderArrived(id: string): Promise<void> {
      await client.post(`/receiving-orders/${id}/confirm-arrival`, {});
    },
    // Server-side parse/match. A 409 {message: no_match|multiple_matches,
    // candidates} propagates as an ApiError with the parsed body — the caller
    // surfaces the candidates in the review modal.
    async scanReceiving(
      orderId: string,
      input: ReceivingScanInput
    ): Promise<ReceivingScanResult> {
      return client.post(`/receiving-orders/${orderId}/scan`, { ...input });
    },

    // Mismatches (item-keyed)
    async getActiveMismatch(
      itemId: string
    ): Promise<ReceivingItemMismatch | null> {
      return client.get(`/receiving-invoice-items/${itemId}/mismatch`);
    },
    async reportMismatch(
      itemId: string,
      input: ReportMismatchInput
    ): Promise<void> {
      await client.post(`/receiving-invoice-items/${itemId}/mismatch`, {
        ...input,
      });
    },
    async editMismatch(
      itemId: string,
      input: ReportMismatchInput
    ): Promise<void> {
      await client.patch(`/receiving-invoice-items/${itemId}/mismatch`, {
        ...input,
      });
    },
    async confirmMismatch(itemId: string): Promise<void> {
      await client.post(`/receiving-invoice-items/${itemId}/mismatch/confirm`, {});
    },
    async cancelMismatch(itemId: string): Promise<void> {
      await client.post(`/receiving-invoice-items/${itemId}/mismatch/cancel`, {});
    },

    // Picking (receiving detail view)
    async getPickingOrdersByReceivingOrder(
      id: string
    ): Promise<ReceivingPickingSection> {
      return client.get(`/receiving-orders/${id}/picking`);
    },

    // Picking — list + nested detail, then the mutation verbs in design-doc
    // order. Allocation ids are unstable after scans (allocateAll rebuilds
    // them), so callers must re-fetch the detail rather than cache ids.
    async getPickingOrders(query?: PickingOrderListQuery): Promise<ListPage<PickingOrderListRow>> {
      return client.get("/picking-orders", {
        status: query?.status,
        allocation: query?.allocation,
        search: query?.search,
        limit: query?.limit,
        offset: query?.offset,
        sort: query?.sort,
        dir: query?.dir,
      });
    },
    async getPickingOrder(id: string): Promise<PickingOrderDetail> {
      return client.get(`/picking-orders/${id}`);
    },
    async getPickingLabelPrintRules(orderId: string): Promise<LabelPrintRuleMatch[]> {
      const res = await client.get<{ matches: LabelPrintRuleMatch[] }>(
        `/picking-orders/${orderId}/label-print-rules`
      );
      return res.matches;
    },
    async getMappedLabelPreview(orderId: string, ruleId: string): Promise<{ parts: MappedPartSummary[] }> {
      return client.get<{ parts: MappedPartSummary[] }>(`/picking-orders/${orderId}/label-print-preview`, {
        ruleId,
      });
    },
    async getLabelingApplyList(orderId: string): Promise<LabelingApplyList> {
      return client.get(`/labeling/${orderId}/apply-list`);
    },
    async verifyLabelingLabel(orderId: string, raw: string, productRaw?: string | null): Promise<LabelingVerifyResult> {
      return client.post(`/labeling/verify-label`, { orderId, raw, productRaw: productRaw ?? null });
    },
    async printPickingLabel(
      orderId: string,
      ruleId: string,
      printer?: { serviceId: string; deviceKey: string },
      inlinePackageId?: string,
      overrides?: { chunkBy?: string; overrides?: PrintLabelOverride[]; reuseLastPayload?: boolean }
    ): Promise<PrintPickingLabelResult> {
      return client.post<PrintPickingLabelResult>(`/picking-orders/${orderId}/label-print`, {
        ruleId,
        ...printer,
        ...(inlinePackageId ? { inlinePackageId } : {}),
        ...(overrides?.chunkBy ? { chunkBy: overrides.chunkBy } : {}),
        ...(overrides?.overrides?.length ? { overrides: overrides.overrides } : {}),
        ...(overrides?.reuseLastPayload ? { reuseLastPayload: true } : {}),
      });
    },
    // Auto labeling machine (spec 2026-11-12): create the pending print job;
    // the machine claims it when the operator presses its physical button.
    async createAutoLabelingJob(
      orderId: string,
      ruleId: string,
      overrides?: { chunkBy?: string; overrides?: PrintLabelOverride[] }
    ): Promise<AutoLabelingJob> {
      return client.post<AutoLabelingJob>(`/picking-orders/${orderId}/auto-labeling-job`, {
        ruleId,
        ...(overrides?.chunkBy ? { chunkBy: overrides.chunkBy } : {}),
        ...(overrides?.overrides?.length ? { overrides: overrides.overrides } : {}),
      });
    },
    async getAutoLabelingJob(orderId: string): Promise<AutoLabelingJob | null> {
      const res = await client.get<{ job: AutoLabelingJob | null }>(
        `/picking-orders/${orderId}/auto-labeling-job`
      );
      return res.job;
    },
    // The one canonical scan-to-pick (covers lot and receiving-area sources;
    // the old applyOcrPick path is gone). Null batch fields are omitted so the
    // source's own attrs win.
    async scanPickingItem(
      itemId: string,
      input: ScanPickingItemInput
    ): Promise<ScanPickingItemResult> {
      const result = await client.post<ScanPickingItemResult>(`/picking-items/${itemId}/scan`, {
        allocationId: input.allocationId,
        qty: input.qty,
        dateCode: input.dateCode ?? undefined,
        lotCode: input.lotCode ?? undefined,
        coo: input.coo ?? undefined,
        cow: input.cow ?? undefined,
        barcode: input.barcode ?? undefined,
        scannedPartNo: input.scannedPartNo ?? undefined,
        scannedWclItemNo: input.scannedWclItemNo ?? undefined,
        scannedDateCode: input.scannedDateCode ?? undefined,
        scannedLotCode: input.scannedLotCode ?? undefined,
        scannedCoo: input.scannedCoo ?? undefined,
        scannedCow: input.scannedCow ?? undefined,
        scannedDrawingNo: input.scannedDrawingNo ?? undefined,
        shelfCode: input.shelfCode ?? undefined,
        boxId: input.boxId ?? undefined,
      });
      // Supplier outdated date-code warning (spec 2026-10-07): the scan
      // succeeded — the alert dialog pops while scanning continues.
      emitOutdatedWarning(result.outdatedWarning);
      return result;
    },
    // require-match scan-time presence check (pickingShelfScan flow config).
    // Aggregate order-level reel scan (flow config pickingScanRecord=aggregate):
    // one package row per scan, guards per part on the backend.
    async scanPickingOrderReel(
      orderId: string,
      input: ScanPickingOrderReelInput
    ): Promise<ScanPickingOrderReelResult> {
      const result = await client.post<ScanPickingOrderReelResult>(`/picking-orders/${orderId}/scan-reel`, {
        qty: input.qty,
        partNo: input.partNo ?? undefined,
        wclItemNo: input.wclItemNo ?? undefined,
        drawingNo: input.drawingNo ?? undefined,
        dateCode: input.dateCode ?? undefined,
        lotCode: input.lotCode ?? undefined,
        coo: input.coo ?? undefined,
        cow: input.cow ?? undefined,
        serialNo: input.serialNo ?? undefined,
        barcode: input.barcode ?? undefined,
        scannedPartNo: input.scannedPartNo ?? undefined,
        scannedWclItemNo: input.scannedWclItemNo ?? undefined,
        scannedDateCode: input.scannedDateCode ?? undefined,
        scannedLotCode: input.scannedLotCode ?? undefined,
        scannedCoo: input.scannedCoo ?? undefined,
        scannedCow: input.scannedCow ?? undefined,
        scannedDrawingNo: input.scannedDrawingNo ?? undefined,
        shelfCode: input.shelfCode ?? undefined,
        boxId: input.boxId ?? undefined,
        ctnNo: input.ctnNo ?? undefined,
      });
      if (result.outdatedWarning) emitOutdatedWarning(result.outdatedWarning as never);
      return result;
    },
    async getPickingShelfStock(query: PickingShelfStockQuery): Promise<{ qty: number }> {
      return client.get("/picking-shelf-stock", {
        partNo: query.partNo,
        wclItemNo: query.wclItemNo,
        shelfCode: query.shelfCode,
        boxId: query.boxId,
        orgId: query.orgId ?? undefined,
        subInventoryCode: query.subInventoryCode ?? undefined,
        orderId: query.orderId,
      });
    },
    // Remove an unboxed, unverified package (reverses source + allocation).
    async removeScannedPackage(packageId: string): Promise<void> {
      await client.del(`/packages/${packageId}`);
    },
    async finishPickingOrder(id: string): Promise<FinishPickingOrderResult> {
      return client.post(`/picking-orders/${id}/finish`, {});
    },
    // Label-printing queue (spec 2026-11-02): picking_finished orders
    // awaiting their internal labels; label-printing-finish clears the stage
    // (409 label_printing_not_pending when already done).
    async getLabelPrintingOrders(query?: LabelPrintingOrderListQuery): Promise<ListPage<LabelPrintingOrderRow>> {
      return client.get("/label-printing-orders", {
        search: query?.search,
        limit: query?.limit,
        offset: query?.offset,
      });
    },
    async finishLabelPrinting(orderId: string): Promise<FinishLabelPrintingResult> {
      return client.post(`/picking-orders/${orderId}/label-printing-finish`, {});
    },
    // Labeling queue (spec 2026-10-28): picking_finished orders awaiting
    // their labels; labeling-finish clears the stage (409
    // labeling_not_pending when already done).
    async getLabelingOrders(query?: LabelingOrderListQuery): Promise<ListPage<LabelingOrderRow>> {
      return client.get("/labeling-orders", {
        search: query?.search,
        limit: query?.limit,
        offset: query?.offset,
      });
    },
    async finishLabeling(orderId: string): Promise<{ id: string; status: string; labelingPending: boolean }> {
      return client.post(`/picking-orders/${orderId}/labeling-finish`, {});
    },
    // Label-check manual finish (owner 2026-12-21): 完成檢查 — pairing no
    // longer auto-clears the check task; see FinishLabelCheckResult.
    async finishLabelCheck(orderId: string): Promise<FinishLabelCheckResult> {
      return client.post(`/picking-orders/${orderId}/label-check-finish`, {});
    },
    // Label-check queue (檢查, spec 2026-12-01): standalone pairing check —
    // same row shape as the labeling queue over label_check_pending.
    async getLabelCheckOrders(query?: LabelingOrderListQuery): Promise<ListPage<LabelingOrderRow>> {
      return client.get("/label-check-orders", {
        search: query?.search,
        limit: query?.limit,
        offset: query?.offset,
      });
    },
    // Batch issue report: per-order entries (the dialog's shared fields are
    // already folded into each entry by the caller).
    async reportPickingOrderIssues(
      entries: ReportPickingIssueEntry[]
    ): Promise<ReportPickingIssuesResult> {
      return client.post(`/picking-orders/report-issues`, { entries });
    },

    async acquirePickingWorkLock(id: string): Promise<PickingWorkLock> {
      return client.post(`/picking-orders/${id}/work-lock`);
    },
    releasePickingWorkLock(id: string): void {
      client.keepaliveDel(`/picking-orders/${id}/work-lock`);
    },

    // Put-away — one aggregate read (order + expected items + materialized
    // lots + staging scans + boxes), per-verb mutations. Scan label matching
    // stays client-side (see useScanMatchers.matchPutAway).
    async getPutAwayCandidates(): Promise<PutAwayCandidate[]> {
      return client.get("/put-away/candidates");
    },
    async getPutAwayDetail(receivingOrderId: string): Promise<PutAwayDetail> {
      return client.get(`/receiving-orders/${receivingOrderId}/put-away`);
    },
    // Put-away tasks — the auto-created work queue (list source when
    // putAway.autoCreateTasks is on); the detail is the same aggregate as
    // getPutAwayDetail plus the task row.
    async listPutAwayTasks(status?: string): Promise<PutAwayTaskListRow[]> {
      return client.get("/put-away-tasks", { status });
    },
    async getPutAwayTaskDetail(id: string): Promise<PutAwayTaskDetail> {
      return client.get(`/put-away-tasks/${id}`);
    },
    // Put-back queue (cancel-invoice cron, spec 2026-11-07) — returned stock
    // goes back onto shelves; complete credits the lots server-side.
    async listPutBackTasks(status?: string): Promise<PutBackTaskListRow[]> {
      return client.get("/put-back-tasks", { status });
    },
    async getPutBackTaskDetail(id: string): Promise<PutBackTaskDetail> {
      return client.get(`/put-back-tasks/${id}`);
    },
    async completePutBackTask(id: string, shelfCode?: string | null): Promise<{ id: string; itemsCredited: number; totalQty: number }> {
      return client.post(`/put-back-tasks/${id}/complete`, { shelfCode });
    },
    // Internal transfer PDA flow (spec 2026-11-10 stage 2)
    async listInternalTransferQueue(): Promise<InternalTransferQueueRow[]> {
      return client.get("/internal-transfer-orders");
    },
    async getInternalTransferPickingDetail(id: string): Promise<InternalTransferPickingDetail> {
      return client.get(`/internal-transfer-orders/${id}`);
    },
    async acquireInternalTransferWorkLock(id: string): Promise<{ orderId: string; workingBy: string }> {
      return client.post(`/internal-transfer-orders/${id}/work-lock`, {});
    },
    // Fire-and-forget keepalive DELETE so the release survives page unload
    // (same best-effort pattern as picking/pack work locks).
    releaseInternalTransferWorkLock(id: string): void {
      client.keepaliveDel(`/internal-transfer-orders/${id}/work-lock`);
    },
    async scanInternalTransferItem(
      itemId: string,
      input: { allocationId: string; qty: number; dateCode?: string | null; lotCode?: string | null; coo?: string | null; cow?: string | null; shelfCode?: string | null; boxId?: string | null }
    ): Promise<{ packageIds: string[] }> {
      return client.post(`/internal-transfer-items/${itemId}/scan`, input);
    },
    async scanInternalTransferLabel(
      itemId: string,
      input: { qty: number; dateCode?: string | null; lotCode?: string | null; coo?: string | null; cow?: string | null; shelfCode?: string | null; boxId?: string | null }
    ): Promise<{ packageIds: string[] }> {
      return client.post(`/internal-transfer-items/${itemId}/scan-label`, input);
    },
    async removeInternalTransferPackage(packageId: string): Promise<void> {
      await client.del(`/internal-transfer-packages/${packageId}`);
    },
    async reportInternalTransferIssue(id: string, input: { reason: string; qty?: number; note?: string | null }): Promise<void> {
      await client.post(`/internal-transfer-orders/${id}/report-issue`, input);
    },
    async finishInternalTransferOrder(id: string): Promise<{ id: string; status: string; allocations: Record<string, { fullyAllocated: number; demands: number } | null> }> {
      return client.post(`/internal-transfer-orders/${id}/finish`, {});
    },
    async previewInternalTransferBatch(id: string, input: InternalTransferBatchRequest): Promise<InternalTransferBatchPreview> {
      return client.post(`/internal-transfer-orders/${id}/batch/preview`, input);
    },
    async commitInternalTransferBatch(id: string, input: InternalTransferBatchCommitRequest): Promise<InternalTransferBatchCommitResult> {
      return client.post(`/internal-transfer-orders/${id}/batch/commit`, input);
    },
    async shelveInternalTransferPackages(
      id: string,
      input: { partNo: string; qty?: number; dateCode?: string | null; shelfCode: string }
    ): Promise<{ shelved: number; taskCompleted: boolean }> {
      return client.post(`/internal-transfer-orders/${id}/shelve`, input);
    },
    // The admin CRUD read doubles as the PDA shelf list. Cached in-memory
    // for the app session — shelf layouts change rarely.
    async getShelves(): Promise<Shelf[]> {
      if (shelvesCache) return shelvesCache;
      shelvesCache = await client.get("/admin/shelves");
      return shelvesCache;
    },
    async recordPutAwayScan(
      receivingOrderId: string,
      receivingInvoiceItemId: string,
      qty: number,
      dateCode: string | null,
      lotCode: string | null,
      coo: string | null,
      cow: string | null,
      shelfCode?: string | null,
      serialNo?: string | null,
      raw?: string | null
    ): Promise<PutAwayScanResult> {
      const result = await client.post<PutAwayScanResult>(`/receiving-orders/${receivingOrderId}/put-away-scans`, {
        receivingInvoiceItemId,
        qty,
        dateCode: dateCode ?? undefined,
        lotCode: lotCode ?? undefined,
        coo: coo ?? undefined,
        cow: cow ?? undefined,
        shelfCode: shelfCode ?? undefined,
        serialNo: serialNo ?? undefined,
        raw: raw ?? undefined,
      });
      emitOutdatedWarning(result.outdatedWarning);
      return result;
    },

    // Shelf-direct commit (spec 2026-10-06): assign every pending scan of the
    // order onto the shelf in one tx — optionally restricted to those scanIds
    // (the pending list's per-row "Add to shelf").
    async commitPutAwayToShelf(
      receivingOrderId: string,
      shelfCode: string,
      scanIds?: string[]
    ): Promise<{ count: number; qty: number }> {
      return client.post(`/receiving-orders/${receivingOrderId}/put-away-commit`, {
        shelfCode,
        scanIds: scanIds ?? undefined,
      });
    },
    // Hard-delete a pending scan (mis-scan correction; committed scans are
    // reversed backend-side via the shelf-box endpoints).
    async removePutAwayScannedPiece(scanId: string): Promise<void> {
      await client.del(`/put-away-scans/${scanId}`);
    },
    // Reverse a committed scan: stock leaves the shelf (lot + ledger
    // reversal, one tx backend-side).
    async removePutAwayScanFromShelf(scanId: string, boxId: string): Promise<void> {
      await client.del(`/shelf-boxes/${boxId}/scans/${scanId}`);
    },

    // CN put-away (spec 2026-10-16-customer-receiving-upload-design.md) —
    // /put-away-cn/* reads normalized onto the standard put-away task
    // types so the put-away pages stay one UI. CN orders have no supplier
    // or displayName (supplierCode/supplierName/dateCode default null), the
    // task's remainingItems become unboxedItems, and the CN world has no
    // staging scans/boxes (scans/stagingBoxId/boxes default empty).
    async listCnPutAwayTasks(status?: string): Promise<PutAwayTaskListRow[]> {
      const rows = await client.get<CnPutAwayTaskListRowRaw[]>("/put-away-cn/tasks", { status });
      return rows.map((r) => ({
        id: r.id,
        status: r.status,
        receivingOrderId: r.receivingOrderCnId,
        batchNo: r.batchNo,
        supplierCode: null,
        supplierName: null,
        invoiceNos: r.invoiceNos,
        deliveryDate: r.deliveryDate,
        dateCode: null,
        orgId: r.orgId ?? 0,
        subInventoryCode: r.subInventoryCode,
        receivedItems: r.receivedItems,
        unboxedItems: r.remainingItems,
        createdDate: r.createdDate,
      }));
    },
    async getCnPutAwayTaskDetail(id: string): Promise<PutAwayTaskDetail> {
      const raw = await client.get<CnPutAwayTaskDetailRaw>(`/put-away-cn/tasks/${id}`);
      return {
        task: {
          id: raw.task.id,
          status: raw.task.status,
          receivingOrderId: raw.task.receivingOrderCnId,
          createdDate: raw.task.createdDate,
        },
        order: {
          id: raw.order.id,
          batchNo: raw.order.batchNo,
          status: raw.order.status,
        },
        taskOrderDeliveryDate: raw.order.deliveryDate,
        taskOrderInvoiceNos: raw.order.invoiceNos,
        taskOrderDateCode: raw.order.dateCode,
        outdatedWarningCount: 0,
        items: raw.items.map((i) => ({
          id: i.id,
          partNo: i.partNo,
          wclItemNo: i.wclItemNo,
          invoiceNo: i.invoiceNo,
          lineQty: i.lineQty,
          receivedQty: i.receivedQty,
          pickedQty: i.pickedQty,
          putAwayQty: i.putAwayQty,
          remainingQty: i.remainingQty,
          allocatedQty: 0,
          dateCode: i.dateCode,
          lotCode: i.lotCode,
          coo: i.coo,
          cow: i.cow,
          ctnNo: i.ctnNo,
          poNo: i.poNo,
          poLine: i.poLine,
          suggestedShelfCode: i.suggestedShelfCode,
          suggestionReason: i.suggestionReason,
        })),
        lots: raw.lots,
        scans: [],
        stagingBoxId: null,
        boxes: [],
        cnScannedLabels: raw.scannedLabels ?? [],
      };
    },
    // One-batch completion: per-item put_away_qty updates + on-hand lot
    // upserts + PUT_AWAY ledger rows in one backend tx; the task completes
    // when every item is fully put away.
    async completeCnPutAwayTask(
      taskId: string,
      items: CnPutAwayCompleteItem[]
    ): Promise<{ taskCompleted: boolean }> {
      return client.post(`/put-away-cn/tasks/${taskId}/complete`, { items });
    },

    // CN manual receiving (手動收貨) — one commit call for the whole
    // PDA-staged task (spec 2026-10-27-manual-receiving-pda-design).
    async getCurrentManualSession(): Promise<{ session: ManualReceivingSessionState | null }> {
      return client.get("/manual-receiving/current");
    },
    async ensureManualSession(): Promise<{ session: ManualReceivingSessionState }> {
      return client.post("/manual-receiving/sessions", {});
    },
    async addManualSessionOrder(sessionId: string, orderNo: string, expectedRevision?: number) {
      return client.post(`/manual-receiving/sessions/${sessionId}/orders`, { orderNo, expectedRevision });
    },
    async renameManualSessionOrder(sessionId: string, orderId: string, orderNo: string, expectedRevision?: number) {
      return client.patch(`/manual-receiving/sessions/${sessionId}/orders/${orderId}`, { orderNo, expectedRevision });
    },
    async removeManualSessionOrder(sessionId: string, orderId: string, expectedRevision?: number) {
      const q = expectedRevision === undefined ? "" : `?expectedRevision=${expectedRevision}`;
      return client.del(`/manual-receiving/sessions/${sessionId}/orders/${orderId}${q}`);
    },
    async addManualSessionItem(sessionId: string, item: ManualReceivingSessionItemInput, expectedRevision?: number) {
      return client.post(`/manual-receiving/sessions/${sessionId}/items`, { ...item, expectedRevision });
    },
    async updateManualSessionItem(sessionId: string, itemId: string, patch: Partial<ManualReceivingSessionItemInput>, expectedRevision?: number) {
      return client.patch(`/manual-receiving/sessions/${sessionId}/items/${itemId}`, { ...patch, expectedRevision });
    },
    async removeManualSessionItem(sessionId: string, itemId: string, expectedRevision?: number) {
      const q = expectedRevision === undefined ? "" : `?expectedRevision=${expectedRevision}`;
      return client.del(`/manual-receiving/sessions/${sessionId}/items/${itemId}${q}`);
    },
    async completeManualSession(sessionId: string, expectedRevision?: number) {
      return client.post(`/manual-receiving/sessions/${sessionId}/complete`, { expectedRevision });
    },
    async cancelManualSession(sessionId: string, expectedRevision?: number) {
      return client.post(`/manual-receiving/sessions/${sessionId}/cancel`, { expectedRevision });
    },
    async createCnManualReceipt(orders: CnManualReceiptOrder[]): Promise<CnManualReceiptResult> {
      return client.post("/receiving-cn/manual-receipts", { orders });
    },

    // CN receiving scan (收貨掃描, spec 2026-11-01-cn-receiving-scan) — the
    // responses already match the DTOs one-to-one, so no normalization.
    async listCnScanTasks(): Promise<CnScanTaskListRow[]> {
      return client.get("/receiving-cn/scan-tasks");
    },
    async getCnScanTask(id: string): Promise<CnScanTaskDetail> {
      return client.get(`/receiving-cn/scan-tasks/${id}`);
    },
    async scanCnTaskAggregate(taskId: string, input: CnScanAggregateInput): Promise<CnScanAggregateResult> {
      return client.post(`/receiving-cn/scan-tasks/${taskId}/scan-aggregate`, input);
    },
    async flagCnScanGroup(taskId: string, input: CnScanGroupFlagInput): Promise<CnScanTaskDetail> {
      return client.post(`/receiving-cn/scan-tasks/${taskId}/scan-groups/flag`, input);
    },
    async resetCnScanGroup(taskId: string, input: CnScanGroupResetInput): Promise<CnScanTaskDetail> {
      return client.post(`/receiving-cn/scan-tasks/${taskId}/scan-groups/reset`, input);
    },
    async removeCnScanEvent(
      taskId: string,
      eventId: string,
      input: { expectedRevision: number }
    ): Promise<CnScanTaskDetail> {
      return client.post(`/receiving-cn/scan-tasks/${taskId}/scan-events/${eventId}/remove`, input);
    },
    async finalizeCnScanTask(
      taskId: string,
      input: CnScanFinalizeInput
    ): Promise<CnScanFinalizeResult> {
      return client.post(`/receiving-cn/scan-tasks/${taskId}/finalize`, input);
    },

    // Pack (裝箱, spec 2026-11-20-pack-at-verify) — the derived queue, the
    // order detail, the work-lock, the one-call scan (server-side matching),
    // and the box verbs (switcher list / create / delete / move / carton
    // print). Boxing happens here, never at picking.
    async getPackOrders(opts?: { search?: string; limit?: number; offset?: number }): Promise<ListPage<PackOrderListRow>> {
      return client.get("/pack-orders", {
        search: opts?.search,
        limit: opts?.limit,
        offset: opts?.offset,
      });
    },
    async getPackOrder(id: string): Promise<PackOrderDetail> {
      return client.get(`/pack-orders/${id}`);
    },
    async lockPackOrder(id: string): Promise<PickingWorkLock> {
      return client.post(`/pack-orders/${id}/lock`);
    },
    unlockPackOrder(id: string): void {
      client.keepaliveDel(`/pack-orders/${id}/lock`);
    },
    async scanPack(
      orderId: string,
      input: { raw: string; boxId?: string; newBox?: boolean; identity?: PackScanIdentity; qty?: number }
    ): Promise<PackScanResult> {
      return client.post<PackScanResult>(`/pack-orders/${orderId}/scan`, {
        raw: input.raw,
        boxId: input.boxId,
        ...(input.newBox ? { newBox: true } : {}),
        identity: input.identity,
        ...(input.qty === undefined ? {} : { qty: input.qty }),
      });
    },
    async listShippingBoxes(): Promise<ShippingBoxListRow[]> {
      const res = await client.get<{ boxes: ShippingBoxListRow[] }>("/shipping-boxes");
      return res.boxes;
    },
    async createShippingBox(orderId: string): Promise<{ id: string }> {
      return client.post<{ id: string }>("/shipping-boxes", { orderId });
    },
    async deleteShippingBox(boxId: string): Promise<void> {
      await client.del(`/shipping-boxes/${boxId}`);
    },
    async movePackage(packageId: string, boxId: string | null): Promise<void> {
      await client.post(`/packages/${packageId}/move`, { boxId });
    },
    async printCartonLabel(
      boxId: string,
      input: { ruleId: string; serviceId?: string; deviceKey?: string }
    ): Promise<PrintCartonLabelResult> {
      return client.post<PrintCartonLabelResult>(`/shipping-boxes/${boxId}/print-carton`, {
        ruleId: input.ruleId,
        ...(input.serviceId ? { serviceId: input.serviceId, deviceKey: input.deviceKey! } : {}),
      });
    },

    // Packaging queue (打包, spec 2026-11-10): the derived post-verify queue;
    // the confirm recomputes the box count server-side (auto count).
    async getPackagingOrders(status?: string): Promise<PackagingOrderRow[]> {
      return client.get("/packaging-orders", { status });
    },
    async getPackagingOrder(orderId: string): Promise<PackagingOrderDetail> {
      return client.get(`/packaging-orders/${orderId}`);
    },
    async confirmPackaging(orderId: string, payload: ConfirmPackagingPayload): Promise<ConfirmPackagingResult> {
      return client.post(`/packaging-orders/${orderId}/confirm`, payload);
    },
    // Box-size master for the per-box size dropdown (spec 2026-11-23).
    async getBoxSizes(): Promise<{ id: string; code: string; description: string | null }[]> {
      return (await client.get("/box-sizes")).rows;
    },

    // Flow-step config (GET /config) — env-driven, read once after login.
    async getFlowConfig(): Promise<FlowConfig> {
      return client.get("/config");
    },

    // Goods verify — tasks are generated by the backend day-end cron job (no
    // client trigger); these are the task queue reads and the one-call
    // Shelf-summary verify — pure confirmation, no countedQty.
    async getGoodsVerifyTasks(
      filters: GoodsVerifyTaskFilters = {}
    ): Promise<GoodsVerifyTaskListRow[]> {
      return client.get("/goods-verify-tasks", {
        date: filters.date,
        status: filters.status,
        shelfCode: filters.shelfCode,
      });
    },
    async getGoodsVerifyTask(id: string): Promise<GoodsVerifyTaskDetail> {
      return client.get(`/goods-verify-tasks/${id}`);
    },
    async verifyGoodsVerifyTask(id: string): Promise<GoodsVerifyTaskListRow> {
      return client.post(`/goods-verify-tasks/${id}/verify`, {});
    },

    // Supplier QR templates for client-side label parsing
    async getSupplierQrTemplates(): Promise<SupplierQrcodeTemplate[]> {
      const rows = await client.get<ScanTemplateRow[]>("/scan-templates");
      return rows.map((row) => ({
        code: row.supplierCode,
        qrcodeTemplate: row.qrTemplate ?? "",
        qrcodeQtyEncoding: row.qtyEncoding,
        qrcodeDateCodeEncoding: row.dateCodeEncoding,
        barcodeTypes: row.barcodeTypes ?? null,
        brands: row.brands ?? null,
      }));
    },

    // Active scan part-exception mappings (GET /scan-part-exceptions) — the
    // picking scan translates scanned part keys against this cache.
    async getScanPartExceptions(): Promise<ScanPartException[]> {
      return client.get<ScanPartException[]>("/scan-part-exceptions");
    },

    // Server-side label decode — templates, month-counter periods and NCC
    // drawing-code resolution require DB lookups (POST /scan/decode).
    async decodeScan(input: ScanDecodeInput): Promise<ScanDecodeResult> {
      return client.post<ScanDecodeResult>("/scan/decode", input);
    },

    // NCC fallback scan (POST /scan/drawno-learn): records the drawing code
    // ↔ part association learned from the reel's second (parts-name)
    // barcode after a drawno_not_found error.
    async learnDrawnoPart(input: DrawnoLearnInput): Promise<DrawnoLearnResult> {
      return client.post<DrawnoLearnResult>("/scan/drawno-learn", input);
    },

    // Stock search — one aggregate read; filters are optional ANDed query
    // params (arrays become repeated any-of params). Zero-qty lots come back
    // by design.
    async searchStock(
      filters: StockSearchFilters = {}
    ): Promise<StockSearchResult> {
      return client.get("/stock-search", {
        supplierCode: filters.supplierCode,
        partNo: filters.partNo,
        drawingNo: filters.drawingNo,
        shelfCode: filters.shelfCode,
        zone: filters.zone,
        brand: filters.brand,
        location: filters.location,
        dateCodeFrom: filters.dateCodeFrom,
        dateCodeTo: filters.dateCodeTo,
      });
    },
    // Paged lot rows for the mobile load-more list — same filters plus a
    // 1-based page and page size.
    async searchStockPage(
      filters: StockSearchFilters,
      page: number,
      pageSize: number
    ): Promise<StockSearchPageResult> {
      return client.get("/stock-search", {
        supplierCode: filters.supplierCode,
        partNo: filters.partNo,
        drawingNo: filters.drawingNo,
        shelfCode: filters.shelfCode,
        zone: filters.zone,
        brand: filters.brand,
        location: filters.location,
        dateCodeFrom: filters.dateCodeFrom,
        dateCodeTo: filters.dateCodeTo,
        page,
        pageSize,
      });
    },
    // Distinct filter values in the current stock; locations are limited to
    // the caller's user_profiles sub-inventory scope server-side.
    async getStockSearchOptions(): Promise<StockSearchOptions> {
      return client.get("/stock-search/options");
    },
    // Filtered totals for the summary strip — same filter set as searchStock.
    async getStockSearchSummary(
      filters: StockSearchFilters = {}
    ): Promise<StockSearchSummary> {
      return client.get("/stock-search/summary", {
        supplierCode: filters.supplierCode,
        partNo: filters.partNo,
        drawingNo: filters.drawingNo,
        shelfCode: filters.shelfCode,
        zone: filters.zone,
        brand: filters.brand,
        location: filters.location,
        dateCodeFrom: filters.dateCodeFrom,
        dateCodeTo: filters.dateCodeTo,
      });
    },
    // The admin suppliers CRUD read doubles as the PDA supplier dropdown
    // (same trick as getShelves).
    async getSuppliers(): Promise<SupplierListRow[]> {
      return client.get("/admin/suppliers");
    },
    // The admin countries CRUD read doubles as the PDA COO/COW dropdown.
    async getCountries(): Promise<CountryRow[]> {
      return client.get("/admin/countries");
    },

    // Parts master search for the /print-product-label part dropdown.
    async getParts(query?: { search?: string; brand?: string }): Promise<PartOption[]> {
      const result = await client.get<{ parts: PartOption[] }>("/parts", query);
      return result.parts;
    },

    // Ad-hoc put-away (spec 2026-10-07-ad-hoc-put-away-design.md)
    // Both dropdowns are cached in-memory for the app session — the lists
    // change only when an admin edits sub-inventories or parts.
    async getAdHocPutAwayLocations(): Promise<AdHocPutAwayLocationsResult> {
      if (adHocPutAwayLocationsCache) return adHocPutAwayLocationsCache;
      const result = await client.get<AdHocPutAwayLocationsResult>(
        "/ad-hoc-put-away/locations"
      );
      adHocPutAwayLocationsCache = result;
      return result;
    },
    async getAdHocPutAwayBrands(): Promise<string[]> {
      if (adHocPutAwayBrandsCache) return adHocPutAwayBrandsCache;
      const result = await client.get<{ brands: string[] }>(
        "/ad-hoc-put-away/brands"
      );
      adHocPutAwayBrandsCache = result.brands;
      return adHocPutAwayBrandsCache;
    },
    // Canonical master keys for a scanned part — 404 = unknown part → null.
    async lookupAdHocPutAwayPart(partNo: string) {
      try {
        return await client.get<{ partNo: string; wclItemNo: string; brand: string }>(
          "/ad-hoc-put-away/part-lookup",
          { partNo }
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    async commitAdHocPutAway(input: {
      brand: string;
      shelfCode: string;
      items: AdHocPutAwayItem[];
    }): Promise<AdHocPutAwayResult> {
      return client.post("/ad-hoc-put-away", input);
    },
    // Shelf exchange (spec 2026-10-12-shelf-exchange-design.md): preview
    // resolves the source lot for a scanned label; commit moves the qty.
    async previewShelfExchange(input: {
      sourceShelfCode: string;
      partNo?: string;
      wclItemNo?: string | null;
      qty: number;
      dateCode?: string | null;
      lotCode?: string | null;
      coo?: string | null;
      cow?: string | null;
    }): Promise<ShelfExchangePreview> {
      return client.post("/shelf-exchange/preview", input);
    },
    async commitShelfExchange(input: {
      sourceShelfCode: string;
      targetShelfCode: string;
      lotId: string;
      qty: number;
    }): Promise<ShelfExchangeResult> {
      return client.post("/shelf-exchange", input);
    },
    async commitShelfExchangeBatch(input: {
      sourceShelfCode: string;
      targetShelfCode: string;
      items: ShelfExchangeBatchItem[];
    }): Promise<ShelfExchangeBatchResult> {
      return client.post("/shelf-exchange/batch", input);
    },
    async reportBug(input: BugReportInput): Promise<{ id: string }> {
      return client.post("/bug-reports", input);
    },

    async confirmPackComplete(orderId: string): Promise<{ id: string; orderNo: string }> {
      return client.post(`/pack-orders/${orderId}/complete`, {});
    },

    async movePackScan(scanId: string, boxId: string): Promise<void> {
      return client.post(`/pack-scans/${scanId}/move`, { boxId });
    },

    async removePackScan(scanId: string): Promise<void> {
      return client.del(`/pack-scans/${scanId}`);
    },

    async boxPerItem(orderId: string, scanIds: string[]): Promise<BoxPerItemResult> {
      return client.post(`/pack-orders/${orderId}/box-per-item`, { scanIds });
    },
  }
}
