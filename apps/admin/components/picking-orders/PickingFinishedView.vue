<script setup lang="ts">
// picking_finished view (staged-views refactor, spec
// docs/superpowers/specs/2026-11-12-picking-order-detail-staged-views-design.md):
// a summary of what was actually picked — per-package REAL scan data (the
// scanned batch fields, re-scan credit, source label barcode), which
// shipping box each package went into, and the read-only flat items +
// allocation table (owner request 2026-12-13: the picking_finished status
// previously lost the detail/allocation view entirely).
import type { AdminColumnDef } from "~/composables/useAdminTable";
import type {
  CountryRow,
  OrderLogsParams,
  OrderLogsPage,
  PickingItemRow,
  PickingOrderDetail,
  PickingItemTransferRow,
  SubInventoryRow,
} from "~/utils/flowApi";
import { attachOrderScanRecord, latestArchivedOnly, orderScanPartNo } from "~/utils/pickingItemsDisplay";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

// Edit modal is auto-imported as ReceivingItemEditModal (receiving's shared
// ItemEditModal.vue — also used by the stock-search lot edit).
interface ScanEditTarget {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  ctnNo?: string | null;
  drawingNo?: string | null;
}

const props = defineProps<{
  order: PickingOrderDetail;
  /** Audit-log refresh key — bumped by page-level mutations too. */
  logsKey: number;
  /** Reload the order (and the page's audit-log key) after a mutation. */
  refresh: () => Promise<void>;
}>();

const { t } = useI18n();
// Packages store canonical YYWW — formatDcLabel converts to the
// label/operator format for display.
const { formatLabel: formatDcLabel } = useDateCodeDisplay();
// Per-brand label-format conversion for the edit modal boundary (the modal
// edits in label format; save converts back to canonical YYWW).
const dcFormat = useDateCodeFormat();

const route = useRoute();
const orderId = route.params.id as string;
const flow = useFlowApi();

// The audit-log table fetches itself; the page bumps logsKey after
// mutations that write logs (both view-internal and page-head actions).
const fetchLogs = (p: OrderLogsParams): Promise<OrderLogsPage> => flow.listPickingOrderLogs(orderId, p);

// ---------------------------------------------------------------------------
// Order-info section — mirrors OrderDetailView's info grid (customer, type,
// remark, ship-to, org/sub-inventory, delivery date) so those fields stay
// visible at picking_finished too (owner request: show them in every status;
// whether to lock editing here is decided later). Keep both copies in sync —
// a shared component can be extracted when needed.
// ---------------------------------------------------------------------------

// Delivery date AUTO-SAVE (owner request 2026-12-19): a date change PATCHes
// immediately (composable: optimistic, rolls back + banner on failure);
// ship-to / location pair keep the manual Save.
const deliveryAuto = useDeliveryDateAutoSave({
  save: (d) => flow.updatePickingOrder(orderId, { deliveryDate: d }),
  refresh: () => props.refresh(),
  failureMessage: (e: unknown) => `${t("admin.pages.pickingOrders.deliveryDateAutoSaveFailed")}: ${e?.message ?? String(e)}`,
});

const deliveryDate = deliveryAuto.value;
const deliverySaving = deliveryAuto.saving;
const deliveryError = deliveryAuto.error;

const shipToInput = ref(""); // country code; "" = none
const savingInfo = ref(false);
const infoSaved = ref(false);
const infoError = ref("");
// Info editing locks at shipped — the final status (goods out the door);
// values stay visible, the inputs go read-only.
const infoEditable = computed(() => props.order.status !== "shipped");

const countries = ref<CountryRow[]>([]);
const countryOptions = computed<SearchableSelectOption[]>(() =>
  [...countries.value].sort((a, b) => a.name.localeCompare(b.name, undefined,  { sensitivity: 'base' })).map((c) => ({ value: c.code, label: c.name }))
);

const subInventories = ref<SubInventoryRow[]>([]);
const editOrgId = ref(""); // "" = none
const editSubInventory = ref(""); // "" = none
const locationError = ref("");

const orgOptions = computed<SearchableSelectOption[]>(() => {
  const seen = new Set<number>();
  for (const r of subInventories.value) seen.add(r.orgId);
  return [...seen].sort((a, b) => a - b).map((o) => ({ value: String(o), label: String(o) }));
});

const subInventoryOptions = computed<SearchableSelectOption[]>(() =>
  subInventories.value
    .filter((r) => String(r.orgId) === editOrgId.value)
    .map((r) => ({
      value: r.secondaryInventoryName,
      label: r.subinvDescription ? `${r.secondaryInventoryName} — ${r.subinvDescription}` : r.secondaryInventoryName,
    }))
);

// A sub-inventory code only exists under its own org — drop the selection
// when the org changes to one that doesn't have it.
watch(editOrgId, () => {
  if (editSubInventory.value && !subInventoryOptions.value.some((o) => o.value === editSubInventory.value)) {
    editSubInventory.value = "";
  }
});

async function saveInfo() {
  if (!infoEditable.value) return;
  infoSaved.value = false;
  infoError.value = "";
  locationError.value = "";
  const orgSet = editOrgId.value !== "";
  const subSet = editSubInventory.value !== "";
  if (orgSet !== subSet) {
    locationError.value = t("admin.pages.pickingOrders.locationPairRequired");
    return;
  }
  savingInfo.value = true;
  try {
    await flow.updatePickingOrder(orderId, {
      deliveryDate: deliveryAuto.value.value || null,
      shipTo: shipToInput.value || null,
      orgId: orgSet ? Number(editOrgId.value) : null,
      subInventoryCode: subSet ? editSubInventory.value : null,
    });
    await props.refresh();
    infoSaved.value = true;
  } catch (e: any) {
    infoError.value = e.message;
  } finally {
    savingInfo.value = false;
  }
}

// Fetch the dropdown sources once (pickers stay empty on failure; the order
// still renders) and sync edit inputs from the order prop on each reload.
onMounted(() => {
  flow
    .listSubInventories()
    .then((rows) => (subInventories.value = rows))
    .catch(() => {}); // picker options stay empty; the order still loads
  flow
    .listCountries()
    .then((rows) => (countries.value = rows))
    .catch(() => {});
});

watch(
  () => props.order,
  (o) => {
    deliveryAuto.syncFrom(o);
    shipToInput.value = o.shipTo ?? "";
    editOrgId.value = o.orgId != null ? String(o.orgId) : "";
    editSubInventory.value = o.subInventoryCode ?? "";
  },
  { immediate: true }
);


// ---------------------------------------------------------------------------
// Summary stats
// ---------------------------------------------------------------------------

const activeItems = computed(() => (props.order.items ?? []).filter((i) => i.status !== "cancelled"));
const requiredQty = computed(() => activeItems.value.reduce((sum, i) => sum + i.qty, 0));
const orderScanRecord = computed(() => props.order.orderScanRecord ?? []);
const pickedQty = computed(() =>
  activeItems.value.reduce((sum, i) => sum + i.pickedQty, 0) +
  orderScanRecord.value.reduce((sum, p) => sum + p.qty, 0)
);
const allPackages = computed(() => [
  ...activeItems.value.flatMap((i) => i.packages ?? []),
  ...orderScanRecord.value,
]);
const reScannedQty = computed(() => allPackages.value.reduce((sum, p) => sum + (p.rescannedQty ?? 0), 0));
const boxCount = computed(() => (props.order.boxes ?? []).length);
const verifiedPackageCount = computed(() => allPackages.value.filter((p) => p.verified).length);

const stats = computed(() => [
  { label: t("admin.pages.pickingOrders.pickingFinished.statRequired"), value: `${pickedQty.value} / ${requiredQty.value}` },
  { label: t("admin.pages.pickingOrders.pickingFinished.statPackages"), value: String(allPackages.value.length) },
  { label: t("admin.pages.pickingOrders.pickingFinished.statBoxes"), value: String(boxCount.value) },
  {
    label: t("admin.pages.pickingOrders.pickingFinished.statRescanned"),
    value: `${reScannedQty.value} / ${requiredQty.value}`,
  },
  {
    label: t("admin.pages.pickingOrders.pickingFinished.statVerified"),
    value: `${verifiedPackageCount.value} / ${allPackages.value.length}`,
  },
]);

// Packing record (打包, specs 2026-11-10 + 2026-11-16): once packaged the
// summary shows the PACKAGING figures instead of the scan stats — the record
// as entered at the packaging confirm (box mode: packing-record box count vs
// the scanned auto count; cart mode: the per-cart rows).
const packaged = computed(() => !!props.order.packagedAt);
const packingRows = computed<{ label: string; value: string }[]>(() => {
  const o = props.order;
  if (!o.packagedAt) return [];
  const rows = [
    { label: t("admin.pages.pickingOrders.packingRecord.weight"), value: `${o.packedWeight ?? "—"} kg` },
    { label: t("admin.pages.pickingOrders.packingRecord.mode"), value: o.packedCarts?.length ? t("admin.pages.pickingOrders.packingRecord.modeCart") : t("admin.pages.pickingOrders.packingRecord.modeBox") },
    { label: t("admin.pages.pickingOrders.packingRecord.inputBoxes"), value: o.packedInputBoxCount != null ? String(o.packedInputBoxCount) : "—" },
    { label: t("admin.pages.pickingOrders.pickingFinished.statBoxes"), value: String(o.packedBoxCount ?? "—") },
  ];
  if (o.packedPalletCount != null) {
    rows.push({ label: t("admin.pages.pickingOrders.packingRecord.carts"), value: String(o.packedPalletCount) });
  }
  rows.push({ label: t("admin.pages.pickingOrders.packingRecord.at"), value: formatDateTime(o.packagedAt) });
  rows.push({ label: t("admin.pages.pickingOrders.packingRecord.by"), value: o.packagedByName ?? o.packagedBy ?? "—" });
  return rows;
});

// ---------------------------------------------------------------------------
// Real scan data table — one row per package (the actual scanned pick)
// ---------------------------------------------------------------------------

interface ScanRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  /** PO No — the item's additional_data.order_no (owner request
   *  2026-12-20); null on orderScanRecord rows without a matching item. */
  poNo: string | null;
  line: string;
  qty: number;
  rescannedQty: number;
  /** Effective date code: pick-time scanned value wins over the source. */
  dc: string;
  /** True when the pick-time scan overrode the source snapshot. */
  dcOverridden: boolean;
  /** Source date code: the live shelf-lot / receiving-line value (falls back
   *  to the package's pick-time snapshot when the live source is gone). */
  sourceDc: string;
  lot: string;
  lotOverridden: boolean;
  coo: string;
  cooOverridden: boolean;
  cow: string;
  cowOverridden: boolean;
  shippingBoxId: string | null;
  verified: boolean;
  verifyVerified: boolean;
  labelBarcode: string | null;
  sourceType: string;
  /** Source identity: shelf code (lot-sourced) / receiving batch no. */
  source: string;
  /** Effective canonical values (scanned wins over source) — the edit
   *  modal boundary pre-fills label format from these. */
  dcRaw: string | null;
  lotRaw: string | null;
  cooRaw: string | null;
  cowRaw: string | null;
  brand: string | null;
}

function overrideMark(scanned: string | null, source: string | null): { value: string; overridden: boolean } {
  const value = scanned ?? source ?? "";
  return { value: value || "—", overridden: !!scanned && scanned !== (source ?? "") };
}

/** Source date code: live lot / receiving-line value first, pick-time
 *  snapshot as fallback (displayed in label format). */
function sourceDcLabel(p: {
  dateCode: string | null;
  sourceDateCode?: string | null;
  partBrand?: string | null;
}): string {
  const raw = p.sourceDateCode ?? p.dateCode;
  return formatDcLabel({ dateCode: raw }, p.partBrand) || "—";
}

/** Source column: shelf code for lot-sourced packages, receiving batch no
 *  for receiving-sourced ones. Values are the raw picking_packages
 *  source_type strings (inventory_lot / receiving_invoice_item /
 *  receiving_order — the legacy hyphenated names kept for old payloads). */
function sourceLabel(p: { sourceType: string; sourceShelfCode?: string | null; sourceBatchNo?: string | null }): string {
  if (p.sourceType === "inventory_lot" || p.sourceType === "lot") return p.sourceShelfCode || "—";
  if (
    p.sourceType === "receiving_invoice_item" ||
    p.sourceType === "receiving_order" ||
    p.sourceType === "receiving-item" ||
    p.sourceType === "receiving-order"
  )
    return p.sourceBatchNo || "—";
  return "—";
}

const scanRows = computed<ScanRow[]>(() => [
  ...activeItems.value.flatMap((item) =>
    (item.packages ?? []).map((p) => {
      const dc = overrideMark(p.scannedDateCode, p.dateCode);
      const lot = overrideMark(p.scannedLotCode, p.lotCode);
      const coo = overrideMark(p.scannedCoo, p.coo);
      const cow = overrideMark(p.scannedCow, p.cow);
      return {
        id: p.id,
        partNo: item.partNo,
        wclItemNo: item.wclItemNo,
        poNo: item.itemOrderNo ?? null,
        line: `${item.lineNumber ?? "—"} / ${item.shipmentNumber ?? "—"}`,
        qty: p.qty,
        rescannedQty: p.rescannedQty ?? 0,
        dc: formatDcLabel({ dateCode: dc.value === "—" ? null : dc.value }, p.partBrand) || "—",
        dcOverridden: dc.overridden,
        sourceDc: sourceDcLabel(p),
        lot: lot.value,
        lotOverridden: lot.overridden,
        coo: coo.value,
        cooOverridden: coo.overridden,
        cow: cow.value,
        cowOverridden: cow.overridden,
        shippingBoxId: p.shippingBoxId,
        verified: p.verified,
        verifyVerified: p.verifyVerified,
        labelBarcode: p.labelBarcode,
        sourceType: p.sourceType,
        source: sourceLabel(p),
        dcRaw: dc.value === "—" ? null : dc.value,
        lotRaw: lot.value === "—" ? null : lot.value,
        cooRaw: coo.value === "—" ? null : coo.value,
        cowRaw: cow.value === "—" ? null : cow.value,
        brand: p.partBrand ?? null,
      };
    })
  ),
  // Aggregate order-level scan record (pickingScanRecord=aggregate): unbound
  // reel-scan packages — the pick truth, independent of line items.
  ...(props.order.orderScanRecord ?? []).map((p) => {
    const dc = overrideMark(p.scannedDateCode, p.dateCode);
    const lot = overrideMark(p.scannedLotCode, p.lotCode);
    const coo = overrideMark(p.scannedCoo, p.coo);
    const cow = overrideMark(p.scannedCow, p.cow);
    return {
      id: p.id,
      partNo: orderScanPartNo(p),
      wclItemNo: p.scannedWclItemNo ?? null,
      poNo: p.itemOrderNo ?? null,
      line: "—",
      qty: p.qty,
      rescannedQty: p.rescannedQty ?? 0,
      dc: formatDcLabel({ dateCode: dc.value === "—" ? null : dc.value }, p.partBrand) || "—",
      dcOverridden: dc.overridden,
      sourceDc: sourceDcLabel(p),
      lot: lot.value,
      lotOverridden: lot.overridden,
      coo: coo.value,
      cooOverridden: coo.overridden,
      cow: cow.value,
      cowOverridden: cow.overridden,
      shippingBoxId: p.shippingBoxId,
      verified: p.verified,
      verifyVerified: p.verifyVerified,
      labelBarcode: p.labelBarcode,
      sourceType: p.sourceType,
      source: sourceLabel(p),
      dcRaw: dc.value === "—" ? null : dc.value,
      lotRaw: lot.value === "—" ? null : lot.value,
      cooRaw: coo.value === "—" ? null : coo.value,
      cowRaw: cow.value === "—" ? null : cow.value,
      brand: p.partBrand ?? null,
    };
  }),
]);

const scanColumnDefs = computed<AdminColumnDef<ScanRow>[]>(() => [
  { key: "partNo", label: t("admin.fields.partNo"), accessor: (r) => r.wclItemNo ?? r.partNo, size: 150 },
  { key: "poNo", label: t("admin.pages.pickingOrders.pickingFinished.poNo"), accessor: (r) => r.poNo ?? "—", size: 120 },
  { key: "line", label: t("admin.pages.pickingOrders.line"), accessor: (r) => r.line, size: 100 },
  { key: "qty", label: t("admin.pages.pickingOrders.required"), size: 80 },
  { key: "rescannedQty", label: t("admin.pages.pickingOrders.pickingFinished.rescanned"), size: 90 },
  { key: "source", label: t("admin.pages.pickingOrders.pickingFinished.source"), accessor: (r) => r.source, size: 110 },
  { key: "sourceDc", label: t("admin.pages.pickingOrders.pickingFinished.sourceDc"), accessor: (r) => r.sourceDc, size: 100 },
  { key: "dc", label: t("admin.pages.pickingOrders.pickingFinished.dc"), accessor: (r) => r.dc, size: 100 },
  { key: "lot", label: t("admin.pages.pickingOrders.pickingFinished.lot"), accessor: (r) => r.lot, size: 120 },
  { key: "coo", label: t("admin.pages.pickingOrders.pickingFinished.coo"), accessor: (r) => r.coo, size: 80 },
  { key: "cow", label: t("admin.pages.pickingOrders.pickingFinished.cow"), accessor: (r) => r.cow, size: 80 },
  { key: "shippingBoxId", label: t("admin.pages.pickingOrders.boxId"), accessor: (r) => r.shippingBoxId ?? "—", size: 130 },
  { key: "verified", label: t("admin.pages.pickingOrders.pickingFinished.verified"), accessor: (r) => r.verified, size: 110 },
  { key: "labelBarcode", label: t("admin.pages.pickingOrders.pickingFinished.labelBarcode"), accessor: (r) => r.labelBarcode ?? "—", size: 220 },
]);

const { table: scanTable, resetColumnState: resetScanColumns } = useAdminTable({
  tableId: "picking-detail-finished-scans",
  columns: scanColumnDefs,
  rows: scanRows,
  getRowId: (r) => r.id,
  defaultPageSize: 100,
});

// ---------------------------------------------------------------------------
// Scan edit — per-row + batch (stock-search lot edit pattern, spec
// docs/superpowers/specs/2026-12-01-picking-finished-scan-edit-design.md):
// writes the package's pick-truth scanned date/lot/COO/COW; clearing a field
// falls back to the source snapshot. The backend rejects rows whose order is
// shipped/cancelled or whose box is already shipped (goods out the door).
// ---------------------------------------------------------------------------

const selected = ref<Set<string>>(new Set());
const selectedRows = computed(() => scanRows.value.filter((r) => selected.value.has(r.id)));

const editTargets = ref<ScanEditTarget[] | null>(null);
const savingEdit = ref(false);
const editError = ref("");

const asEditTarget = (r: ScanRow): ScanEditTarget => ({
  id: r.id,
  partNo: r.wclItemNo ?? r.partNo,
  wclItemNo: r.wclItemNo,
  poNo: null,
  poLine: null,
  lineQty: null,
  receivedQty: r.qty,
  // Modal pre-fills label format (canonical source: picking_packages stores
  // canonical YYWW); save converts back via toCanonicalDateCode.
  dateCode: dcFormat.toDisplay(r.brand, r.dcRaw) ?? "",
  lotCode: r.lotRaw ?? "",
  coo: r.cooRaw ?? "",
  cow: r.cowRaw ?? "",
  ctnNo: null,
  drawingNo: null,
});

function openScanEdit(row: ScanRow) {
  editError.value = "";
  editTargets.value = [asEditTarget(row)];
}

function openBatchScanEdit() {
  if (selectedRows.value.length === 0) return;
  editError.value = "";
  editTargets.value = selectedRows.value.map(asEditTarget);
}

async function saveScanEdit(fields: Partial<Record<"dateCode" | "lotCode" | "coo" | "cow", string | null>>) {
  const targets = editTargets.value;
  if (!targets || Object.keys(fields).length === 0) {
    editTargets.value = null;
    return;
  }
  savingEdit.value = true;
  editError.value = "";
  // The modal edits in the label format; picking_packages stores canonical YYWW.
  const payload: Record<string, string | null> = { ...fields };
  if (fields.dateCode !== undefined) {
    payload.dateCode = toCanonicalDateCode(fields.dateCode, dcFormat.format.value);
  }
  const failed: string[] = [];
  for (const target of targets) {
    try {
      await flow.updatePickingPackageScan(target.id, payload);
    } catch (e: any) {
      failed.push(`${target.partNo}: ${e?.message ?? String(e)}`);
    }
  }
  savingEdit.value = false;
  editTargets.value = null;
  if (failed.length > 0) editError.value = failed.join("; ");
  await props.refresh();
}

// ---------------------------------------------------------------------------
// Items detail (owner request 2026-12-13): picking_finished previously lost
// the flat items + allocation table entirely. The order detail payload
// carries items[].allocations in every status, so render the same flat
// table here (below the scan data) — READ-ONLY: no availability search, no
// allocation remove, no grouped toggle; those actions stay in the
// pending/allocated views (head area + OrderDetailView).
// ---------------------------------------------------------------------------

const detailItems = computed<PickingItemRow[]>(() =>
  // Only the latest archived batch shows in the allocation column (owner
  // 2026-12-15) — same trimming as OrderDetailView.
  latestArchivedOnly(attachOrderScanRecord(props.order.items ?? [], props.order.orderScanRecord))
);

// Cancelled lines (cancel-invoice cron) strike through, same as the detail view.
const detailRowClass = (row: PickingItemRow) => (row.status === "cancelled" ? "row-cancelled" : "");

// Cancel line transfer links (same as OrderDetailView's flat rows).
const transferByItemId = computed(() => {
  const map = new Map<string, PickingItemTransferRow[]>();
  for (const tr of props.order.itemTransfers ?? []) {
    for (const itemId of [tr.sourceItemId, tr.targetItemId]) {
      const list = map.get(itemId) ?? [];
      list.push(tr);
      map.set(itemId, list);
    }
  }
  return map;
});

function transferLabel(item: PickingItemRow): string | null {
  const list = transferByItemId.value.get(item.id);
  if (!list?.length) return null;
  return list.map((tr) => (tr.sourceItemId === item.id ? tr.targetOrderNo : tr.sourceOrderNo)).join(", ");
}

const detailColumnDefs = computed<AdminColumnDef<PickingItemRow>[]>(() => [
  { key: "partNo", label: t("admin.fields.partNo"), accessor: (i) => i.wclItemNo ?? i.partNo, size: 150 },
  { key: "custPartNo", label: t("admin.pages.pickingOrders.custPartNo"), accessor: (i) => i.custPartNo ?? "", size: 110 },
  { key: "line", label: t("admin.pages.pickingOrders.line"), accessor: (i) => `${i.lineNumber ?? "—"} / ${i.shipmentNumber ?? "—"}`, size: 110 },
  { key: "qty", label: t("admin.pages.pickingOrders.required"), size: 90 },
  { key: "status", label: t("admin.pages.pickingOrders.status"), accessor: (i) => t(`admin.pages.pickingOrders.itemStatus.${i.status ?? ""}`), size: 90 },
  { key: "allocatedQty", label: t("admin.pages.pickingOrders.allocated"), size: 90 },
  { key: "pickedQty", label: t("admin.pages.pickingOrders.picked"), size: 80 },
  { key: "allocations", label: t("admin.pages.pickingOrders.allocations"), accessor: (i) => i.allocations.length, size: 240 },
  { key: "packages", label: t("admin.pages.pickingOrders.packages"), accessor: (i) => i.packages.length, size: 240 },
  { key: "transfer", label: t("admin.pages.pickingOrders.transferCol"), accessor: (i) => transferLabel(i) ?? "", size: 160 },
]);

const { table: detailTable, sorting: detailSortingRef, resetColumnState: resetDetailColumns } = useAdminTable({
  tableId: "picking-detail-finished-items",
  columns: detailColumnDefs,
  rows: detailItems,
  getRowId: (i) => i.id,
  defaultPageSize: 100,
});

function detailAllocationSource(a: PickingItemRow["allocations"][number]): string {
  if (a.lot)
    return t("admin.pages.pickingOrders.allocLot", {
      shelf: a.lot.shelfCode ?? "",
      box: a.lot.boxId ? ` / ${a.lot.boxId}` : "",
      dc: formatDcLabel(a.lot, a.lot.brand) || "—",
    });
  if (a.receivingInvoiceItemId) return t("admin.pages.pickingOrders.allocReceivingBox", { box: a.boxId ?? "" });
  if (a.receivingOrderId) return t("admin.pages.pickingOrders.allocReceivingOrder");
  if (a.transfer)
    return t("admin.pages.pickingOrders.allocTransfer", { orderNo: a.transfer.orderNo })
      + (a.transfer.shelves.length ? ` · ${a.transfer.shelves.join(", ")}` : "");
  return "—";
}

// ---------------------------------------------------------------------------
// Boxes summary — packages per box (read-only; pack assignees are managed
// per order on the task-assignments page, spec 2026-11-20-pack-at-verify)
// ---------------------------------------------------------------------------

const boxesColumnDefs = computed<AdminColumnDef<PickingOrderDetail["boxes"][number]>[]>(() => [
  { key: "id", label: t("admin.pages.pickingOrders.boxId"), size: 130 },
  { key: "packageCount", label: t("admin.pages.pickingOrders.packages"), size: 100 },
]);

const boxesRows = computed(() => props.order.boxes ?? []);

const { table: boxesTable, resetColumnState: resetBoxesColumns } = useAdminTable({
  tableId: "picking-detail-finished-boxes",
  columns: boxesColumnDefs,
  rows: boxesRows,
  getRowId: (b) => b.id,
  defaultPageSize: 100,
});

defineExpose({
  changeBusy: computed(() => false),
  // Same export-sort pass-through as OrderDetailView (owner request
  // 2026-12-21): the finished view's read-only detail table also sorts.
  itemsSorting: computed(() => detailSortingRef.value[0] ?? null),
});
</script>

<template>
  <div>
    <!-- Order info: same fields as the detail view's info grid, shown here
         too so they are visible in every status (keep both copies in sync). -->
    <div v-if="deliveryError" class="error-banner">{{ deliveryError }}</div>
    <div v-if="infoError" class="error-banner">{{ infoError }}</div>
    <div class="detail-grid">
      <div><div class="dt">{{ $t("admin.pages.pickingOrders.customer") }}</div><div class="dd">{{ order.customerCode ?? "—" }}</div></div>
      <div><div class="dt">{{ $t("admin.pages.pickingOrders.type") }}</div><div class="dd">{{ order.pickingOrderType ?? "—" }}</div></div>
      <div><div class="dt">{{ $t("admin.pages.pickingOrders.remark") }}</div><div class="dd">{{ order.remark ?? "—" }}</div></div>
      <div>
        <div class="dt">{{ $t("admin.pages.pickingOrders.shipTo") }}</div>
        <div class="dd date-edit">
          <SearchableSelect
            v-model="shipToInput"
            :options="countryOptions"
            :all-label="$t('admin.pages.pickingOrders.locationNone')"
            :aria-label="$t('admin.pages.pickingOrders.shipTo')"
            :multiple="false"
            :disabled="!infoEditable"
            class="ship-to-select"
          />
        </div>
      </div>
      <div>
        <div class="dt">{{ $t("admin.pages.pickingOrders.orgSubInventory") }}</div>
        <div class="dd location-edit">
          <SearchableSelect
            v-model="editOrgId"
            :options="orgOptions"
            :all-label="$t('admin.pages.pickingOrders.locationNone')"
            :aria-label="$t('admin.pages.pickingOrders.locationOrg')"
            :multiple="false"
            :disabled="!infoEditable"
          />
          <SearchableSelect
            v-model="editSubInventory"
            :options="subInventoryOptions"
            :all-label="$t('admin.pages.pickingOrders.locationNone')"
            :aria-label="$t('admin.pages.pickingOrders.locationSubInventory')"
            :multiple="false"
            :disabled="!infoEditable"
          />
        </div>
        <div v-if="locationError" class="field-error">{{ locationError }}</div>
      </div>
      <div>
        <div class="dt">
          {{ $t("admin.pages.pickingOrders.deliveryDate") }}
          <span v-if="deliverySaving" class="muted">{{ $t("admin.common.saving") }}</span>
        </div>
        <div class="dd date-edit">
          <input v-model="deliveryDate" type="date" :disabled="!infoEditable || deliverySaving" @change="deliveryAuto.onChange" />
        </div>
      </div>
    </div>
    <div class="info-actions">
      <span v-if="infoSaved" class="muted">{{ $t("admin.pages.pickingOrders.saved") }}</span>
      <button class="btn btn-primary" :disabled="savingInfo || !infoEditable" @click="saveInfo">
        {{ savingInfo ? $t("admin.common.saving") : $t("admin.common.save") }}
      </button>
    </div>

    <!-- Summary: packaged orders show the PACKING record table (the 打包
         figures); otherwise the scan-stat cards. -->
    <template v-if="packaged">
      <h2 class="section-title">{{ $t("admin.pages.pickingOrders.packingRecord.title") }}</h2>
      <table class="data packing-table">
        <tbody>
          <tr v-for="r in packingRows" :key="r.label">
            <td class="packing-table__label">{{ r.label }}</td>
            <td>{{ r.value }}</td>
          </tr>
        </tbody>
      </table>
      <!-- Cart mode: the per-cart breakdown. -->
      <table v-if="order.packedCarts && order.packedCarts.length" class="data packing-table">
        <thead>
          <tr>
            <th>{{ $t("admin.pages.pickingOrders.packingRecord.cart") }}</th>
            <th>{{ $t("admin.pages.pickingOrders.packingRecord.cartBoxes") }}</th>
            <th>{{ $t("admin.pages.pickingOrders.packingRecord.cartWeight") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(cart, i) in order.packedCarts" :key="i">
            <td>{{ $t("admin.pages.pickingOrders.packagingCartNo", { no: i + 1 }) }}</td>
            <td>{{ cart.boxCount }}</td>
            <td>{{ cart.weight }} kg</td>
          </tr>
        </tbody>
      </table>
    </template>
    <div v-else class="stats-row">
      <div v-for="s in stats" :key="s.label" class="stat-card">
        <div class="stat-value">{{ s.value }}</div>
        <div class="stat-label">{{ s.label }}</div>
      </div>
    </div>

    <!-- Real scan data: one row per picked package -->
    <h2 class="section-title">{{ $t("admin.pages.pickingOrders.pickingFinished.scanDataTitle") }}</h2>
    <!-- Batch bar (selected rows → batch edit) -->
    <div v-if="selected.size > 0" class="batch-bar">
      <span>{{ $t("admin.pages.receiving.selectedCount", { count: selected.size }) }}</span>
      <button class="btn btn-small btn-primary" @click="openBatchScanEdit">
        {{ $t("admin.pages.receiving.batchEdit") }}
      </button>
      <button class="btn btn-small" @click="selected = new Set()">
        {{ $t("admin.pages.receiving.clearSelection") }}
      </button>
    </div>
    <p v-if="editError" class="edit-error">{{ editError }}</p>
    <DataTable :table="scanTable" :on-reset-columns="resetScanColumns" selectable v-model:selected="selected">
      <template #cell-partNo="{ row }">
        <span class="partno-cell">
          <span class="partno-text" :title="row.wclItemNo ?? row.partNo">{{ row.wclItemNo ?? row.partNo }}</span>
          <button type="button" class="btn btn-small edit-btn" :aria-label="$t('admin.common.edit')" @click="openScanEdit(row)">✏️</button>
        </span>
      </template>
      <template #cell-dc="{ row }">
        <span :class="{ overridden: row.dcOverridden }" :title="row.dcOverridden ? $t('admin.pages.pickingOrders.pickingFinished.overriddenHint') : undefined">
          {{ row.dc }}
        </span>
      </template>
      <template #cell-lot="{ row }">
        <span :class="{ overridden: row.lotOverridden }" :title="row.lotOverridden ? $t('admin.pages.pickingOrders.pickingFinished.overriddenHint') : undefined">
          {{ row.lot }}
        </span>
      </template>
      <template #cell-coo="{ row }">
        <span :class="{ overridden: row.cooOverridden }">{{ row.coo }}</span>
      </template>
      <template #cell-cow="{ row }">
        <span :class="{ overridden: row.cowOverridden }">{{ row.cow }}</span>
      </template>
      <template #cell-verified="{ row }">
        <template v-if="row.verified">{{ $t("admin.pages.pickingOrders.verified") }}</template>
        <span v-else class="muted">—</span>
      </template>
      <template #cell-labelBarcode="{ row }">
        <span v-if="row.labelBarcode" class="barcode-cell" :title="row.labelBarcode">{{ row.labelBarcode }}</span>
        <span v-else class="muted">—</span>
      </template>
    </DataTable>

    <!-- Items detail (read-only): the flat per-line table with its
         allocation rows, visible at picking_finished too (owner request
         2026-12-13). No actions — availability search / allocation remove
         stay in the pending/allocated views. -->
    <h2 class="section-title">{{ $t("admin.pages.pickingOrders.items") }}</h2>
    <DataTable :table="detailTable" :on-reset-columns="resetDetailColumns" :row-class="detailRowClass">
      <template #cell-partNo="{ row }">
        <span class="partno-text" :title="row.wclItemNo ?? row.partNo">{{ row.wclItemNo ?? row.partNo }}</span>
      </template>
      <template #cell-allocations="{ row }">
        <AllocationsTooltip v-for="a in row.allocations" :key="a.id">
          <div class="alloc-readonly">
            <AllocationsDot :source="a.lot ? 'stock' : a.transfer ? 'transfer' : 'receiving'" />
            <span>{{ detailAllocationSource(a) }} x {{ formatCompactQty(a.qty) }}</span>
            <span v-if="a.lot?.shelfWarning" class="shelf-warning" :title="a.lot.shelfWarning">⚠️</span>
            <span v-if="a.outdated" class="shelf-warning" :title="$t('stockAgeWarning.tooltip')">⚠️</span>
          </div>
          <template v-if="a.lot || a.receiving || a.transfer" #popup>
            <AllocationsAllocationDetail :a="a" />
          </template>
        </AllocationsTooltip>
        <span v-if="row.allocations.length === 0" class="muted">—</span>
        <AllocationsArchivedAllocationRow
          v-for="h in row.archivedAllocations ?? []"
          :key="h.id"
          :a="h"
        />
      </template>
      <template #cell-packages="{ row }">
        <div v-for="p in row.packages" :key="p.id">
          {{ p.qty }} (dc {{ formatDcLabel(p, p.brand) || "—"
          }}{{ p.shippingBoxId ? `, ${$t("admin.pages.pickingOrders.boxed")}` : `, ${$t("admin.pages.pickingOrders.unboxed")}`
          }}{{ p.verified ? `, ${$t("admin.pages.pickingOrders.verified")}` : "" }})
        </div>
        <span v-if="row.packages.length === 0" class="muted">—</span>
      </template>
      <template #cell-transfer="{ row }">
        <NuxtLink
          v-for="tr in transferByItemId.get(row.id) ?? []"
          :key="tr.id"
          :to="`/picking-orders/${tr.sourceItemId === row.id ? tr.targetOrderId : tr.sourceOrderId}`"
          class="transfer-link"
        >
          {{ tr.sourceItemId === row.id ? $t('admin.pages.pickingOrders.transferredTo') : $t('admin.pages.pickingOrders.receivedFrom') }}
          {{ tr.sourceItemId === row.id ? tr.targetOrderNo : tr.sourceOrderNo }}
        </NuxtLink>
      </template>
    </DataTable>

    <!-- Boxes: which packages went into which box -->
    <h2 class="section-title">{{ $t("admin.pages.pickingOrders.shippingBoxes") }}</h2>
    <DataTable
      :table="boxesTable"
      :empty-text="$t('admin.pages.pickingOrders.noBoxes')"
      :on-reset-columns="resetBoxesColumns"
    >
    </DataTable>

    <!-- Per-row / batch scan edit (receiving's shared modal, no ctn-no and
         drawing-no fields here) -->
    <ReceivingItemEditModal
      v-if="editTargets"
      :items="editTargets"
      :saving="savingEdit"
      :with-ctn-no="false"
      :with-drawing-no="false"
      @close="editTargets = null"
      @save="saveScanEdit"
    />

    <AuditLogTable :fetch-logs="fetchLogs" :refresh-key="logsKey" />
  </div>
</template>

<style scoped>
.stats-row {
  display: flex;
  gap: 0.625rem;
  flex-wrap: wrap;
  margin-bottom: 0.875rem;
}
.stat-card {
  min-width: 8.75rem;
  padding: 0.5625rem 0.875rem;
  border: 1px solid #d3dde5;
  border-radius: 0.375rem;
  background: #f7fafc;
}
.stat-value {
  font-size: 1.125rem;
  font-weight: 600;
  color: #243b53;
}
.stat-label {
  font-size: 0.75rem;
  color: #52606d;
  margin-top: 0.125rem;
}
.packing-table {
  max-width: 30rem;
  margin-bottom: 0.875rem;
}
.packing-table__label {
  color: #52606d;
  width: 12rem;
}
.section-title {
  font-size: 0.9375rem;
  margin: 1.125rem 0 0.5rem;
  color: #52606d;
}
.overridden {
  color: #0b5cab;
  font-weight: 600;
}
.barcode-cell {
  display: inline-block;
  max-width: 13.75rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  font-family: monospace;
}
.batch-bar {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  margin-bottom: 0.5rem;
  font-size: 0.8125rem;
  color: #52606d;
}
.edit-error {
  color: #b91c1c;
  font-size: 0.8125rem;
  margin-bottom: 0.5rem;
}
.partno-cell {
  display: inline-flex;
  gap: 0.375rem;
  align-items: center;
}
.partno-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.edit-btn {
  padding: 0 0.375rem;
}
/* Items-detail table (read-only) */
:deep(.row-cancelled) {
  text-decoration: line-through;
  color: var(--muted);
  opacity: 0.75;
}
.transfer-link {
  display: inline-block;
  margin-right: 0.5rem;
  text-decoration: none;
  text-decoration-line: none;
  color: var(--primary, #2563eb);
  font-weight: 600;
  white-space: nowrap;
}
.alloc-readonly {
  display: flex;
  align-items: center;
  gap: 0.375rem;
}
.shelf-warning {
  cursor: help;
}
/* Order-info grid (copied from OrderDetailView — same block, keep in sync) */
.date-edit {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.date-edit input {
  padding: 0.3125rem 0.4375rem;
  border: 1px solid #b6c2cd;
  border-radius: 0.25rem;
}
.info-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.5rem;
}
.ship-to-select {
  min-width: 13.75rem;
}
.location-edit {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.location-edit > * {
  min-width: 8.75rem;
}
.field-error {
  margin-top: 0.25rem;
  font-size: 0.8125rem;
  color: #b3261e;
}
</style>
