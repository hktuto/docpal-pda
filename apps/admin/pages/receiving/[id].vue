<script setup lang="ts">
import type { OrderLogsParams, OrderLogsPage, ReceivingItemAllocation, ReceivingOrderDetail, ReceivingItemRow, ReceivingPutAwayLogRow, ReceivingRelatedPickingOrder } from "~/utils/flowApi";
import type { AdminColumnDef } from "~/composables/useAdminTable";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

const route = useRoute();
const orderId = route.params.id as string;
const flow = useFlowApi();
const { t } = useI18n();
const { format: formatDc } = useDateCodeDisplay();
const apiBaseUrl = useRuntimeConfig().public.apiBaseUrl as string;

const order = ref<ReceivingOrderDetail | null>(null);
// The audit-log table fetches itself; bump this key after mutations that
// write logs so it reloads.
const logsKey = ref(0);
// Put-away ledger entries ride along on the paged logs response; captured here
// for the put-away sub-table below the transition log.
const putAwayLogs = ref<ReceivingPutAwayLogRow[]>([]);
// Related picking orders (allocations/packages sourced from this receiving
// order) — shows which item was allocated and picked into which picking order.
const relatedPicking = ref<ReceivingRelatedPickingOrder[]>([]);
const fetchLogs = async (p: OrderLogsParams): Promise<OrderLogsPage> => {
  const res = await flow.listReceivingOrderLogs(orderId, p);
  putAwayLogs.value = res.putAway ?? [];
  return res;
};
const loading = ref(true);
const error = ref("");

// Order-level delivery-date editing (mirrors the picking-orders detail page).
const deliveryDate = ref("");
const savingDate = ref(false);
const dateMsg = ref("");

// Per-item / batch detail editing (date code, lot code, COO, COW, ctn no,
// drawing no). Drawing no has no top-level key on the row — it lives in
// additional_data, so the modal targets get it mapped on.
const selected = ref<Set<string>>(new Set());
type EditTarget = ReceivingItemRow & { drawingNo: string | null };
const editItems = ref<EditTarget[] | null>(null);
const savingEdit = ref(false);

const allItems = computed(() => (order.value?.invoices ?? []).flatMap((inv) => inv.items));
const selectedItems = computed(() => allItems.value.filter((it) => selected.value.has(it.id)));

const asEditTarget = (it: ReceivingItemRow): EditTarget => ({
  ...it,
  drawingNo: typeof it.additionalData?.drawing_no === "string" ? it.additionalData.drawing_no : null,
});

function openEdit(item: ReceivingItemRow) {
  editItems.value = [asEditTarget(item)];
}

function openBatchEdit() {
  if (selectedItems.value.length > 0) editItems.value = selectedItems.value.map(asEditTarget);
}

async function saveEdit(fields: Partial<Record<"dateCode" | "lotCode" | "coo" | "cow" | "ctnNo" | "drawingNo", string | null>>) {
  const items = editItems.value;
  if (!items || Object.keys(fields).length === 0) {
    editItems.value = null;
    return;
  }
  savingEdit.value = true;
  error.value = "";
  const failed: { id: string; message: string }[] = [];
  for (const item of items) {
    try {
      await flow.updateReceivingItem(item.id, fields);
    } catch (e: any) {
      failed.push({ id: item.wclItemNo ?? item.partNo, message: e?.message ?? String(e) });
    }
  }
  savingEdit.value = false;
  editItems.value = null;
  if (failed.length > 0) {
    error.value = failed.map((f) => `${f.id}: ${f.message}`).join("; ");
  }
  await load();
  logsKey.value++;
}

// Client-side invoice filter: an invoice matches when its invoiceNo contains
// the keyword (all items shown) or any item's partNo/wclItemNo/poNo/ctnNo does.
const invoiceFilter = ref("");

const filteredInvoices = computed(() => {
  const inv = order.value?.invoices ?? [];
  const needle = invoiceFilter.value.trim().toLowerCase();
  if (!needle) return inv;
  // Invoice-no match shows the whole invoice; otherwise only matching items.
  const out: typeof inv = [];
  for (const i of inv) {
    if (i.invoiceNo.toLowerCase().includes(needle)) {
      out.push(i);
      continue;
    }
    const items = i.items.filter(
      (it) =>
        it.partNo.toLowerCase().includes(needle) ||
        (it.wclItemNo ?? "").toLowerCase().includes(needle) ||
        (it.poNo ?? "").toLowerCase().includes(needle) ||
        (it.ctnNo ?? "").toLowerCase().includes(needle)
    );
    if (items.length > 0) out.push({ ...i, items });
  }
  return out;
});

// Group-by selector: invoice (default, current behavior), carton no, or item no.
// Persisted in localStorage so the choice survives reloads/navigation.
type GroupBy = "invoice" | "ctnNo" | "item";
const GROUP_BY_STORAGE_KEY = "admin-group:receiving-detail";
const groupBy = ref<GroupBy>("invoice");

const groupByOptions = computed<SearchableSelectOption[]>(() =>
  (["invoice", "ctnNo", "item"] as const).map((v) => ({
    value: v,
    label: `${t("admin.pages.receiving.groupBy")}: ${
      v === "invoice"
        ? t("admin.pages.receiving.groupByInvoice")
        : v === "ctnNo"
          ? t("admin.pages.receiving.groupByCarton")
          : t("admin.pages.receiving.groupByItem")
    }`,
  }))
);

if (typeof localStorage !== "undefined") {
  const stored = localStorage.getItem(GROUP_BY_STORAGE_KEY);
  if (stored === "invoice" || stored === "ctnNo" || stored === "item") groupBy.value = stored;
  watch(groupBy, (v) => {
    try {
      localStorage.setItem(GROUP_BY_STORAGE_KEY, v);
    } catch {
      // Storage unavailable — grouping still works.
    }
  });
}

type InvoiceRow = ReceivingOrderDetail["invoices"][number];
interface ItemGroup {
  key: string;
  invoice: InvoiceRow | null;
  items: ReceivingItemRow[];
}

const groups = computed<ItemGroup[]>(() => {
  const invoices = filteredInvoices.value;
  if (groupBy.value === "invoice") {
    return [...invoices]
      .sort((a, b) => a.invoiceNo.localeCompare(b.invoiceNo, undefined, { numeric: true, sensitivity: 'base'  }))
      .map((inv) => ({ key: inv.id, invoice: inv, items: inv.items }));
  }
  const buckets = new Map<string, ReceivingItemRow[]>();
  for (const inv of invoices) {
    for (const it of inv.items) {
      const k = groupBy.value === "ctnNo" ? (it.ctnNo ?? "") : (it.wclItemNo ?? it.partNo);
      const arr = buckets.get(k);
      if (arr) arr.push(it);
      else buckets.set(k, [it]);
    }
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base'  }))
    .map(([key, items]) => ({ key, invoice: null, items }));
});

// Select-all toggle spanning every visible group (respects the invoice
// filter): checks all items of all invoices/groups at once, or clears them.
const visibleItemIds = computed(() => groups.value.flatMap((g) => g.items.map((it) => it.id)));
const allVisibleSelected = computed(
  () => visibleItemIds.value.length > 0 && visibleItemIds.value.every((id) => selected.value.has(id))
);

function toggleSelectAll() {
  const next = new Set(selected.value);
  if (allVisibleSelected.value) {
    for (const id of visibleItemIds.value) next.delete(id);
  } else {
    for (const id of visibleItemIds.value) next.add(id);
  }
  selected.value = next;
}

// One DataTable per group, each with its own useAdminTable instance (created
// lazily and cached by group key). Sort/column state is per group table and
// persists under `admin-table:receiving-detail-items-<groupKey>`; the
// selection Set is shared across all group tables via v-model:selected, so
// DataTable's header checkbox matches the old per-invoice toggle.
// Group item lists were never paged, so pageSize stays large enough to render
// every row (no Pager on this page).
const itemColumnDefs = computed<AdminColumnDef<ReceivingItemRow>[]>(() => [
  {
    key: "partNo",
    label: t("admin.pages.receiving.partNo"),
    accessor: (it) => it.wclItemNo ?? it.partNo,
    size: 180,
  },
  {
    key: "poLine",
    label: t("admin.pages.receiving.poLine"),
    accessor: (it) => `${it.poNo ?? ""}/${it.poLine ?? ""}`,
    size: 140,
  },
  { key: "lineQty", label: t("admin.pages.receiving.expected"), size: 90 },
  { key: "receivedQty", label: t("admin.pages.receiving.received"), size: 90 },
  { key: "putAwayQty", label: t("admin.pages.receiving.putAway"), size: 90 },
  { key: "allocatedQty", label: t("admin.pages.receiving.allocated"), size: 90 },
  { key: "ctnNo", label: t("admin.pages.receiving.ctnNo"), size: 110 },
  {
    key: "drawingNo",
    label: t("admin.pages.receiving.drawingNo"),
    accessor: (it) => {
      const v = it.additionalData?.drawing_no;
      return typeof v === "string" && v !== "" ? v : "—";
    },
    size: 120,
  },
  {
    key: "dateCode",
    label: t("admin.pages.receiving.dateCode"),
    accessor: (it) => formatDc(it) || "—",
    size: 100,
  },
]);

type GroupTable = ReturnType<typeof useAdminTable<ReceivingItemRow>>;
const groupTables = new Map<string, GroupTable>();

function tableForGroup(key: string): GroupTable {
  let inst = groupTables.get(key);
  if (!inst) {
    inst = useAdminTable<ReceivingItemRow>({
      // All group tables are the same shape — syncKey makes them share
      // sort/column order/width/visibility live and persist under one key.
      tableId: "receiving-detail-items",
      syncKey: "receiving-detail-items",
      columns: itemColumnDefs,
      rows: computed(() => groups.value.find((g) => g.key === key)?.items ?? []),
      getRowId: (it) => it.id,
      defaultPageSize: 1000,
    });
    groupTables.set(key, inst);
  }
  return inst;
}

// Outdated date-code scan warnings (spec 2026-10-07): the receiving detail
// response carries no count, so the chip derives it from the unresolved
// putaway warnings for this order.
const outdatedWarningCount = ref(0);

async function loadOutdatedWarningCount() {
  try {
    const warnings = await flow.listOutdatedWarnings({ resolved: false, orderKind: "putaway" });
    outdatedWarningCount.value = warnings.filter((w) => w.orderId === orderId).length;
  } catch {
    // best-effort chip — the order itself still loads
  }
}

async function loadRelatedPicking() {
  try {
    relatedPicking.value = (await flow.listReceivingPickingOrders(orderId)).pickingOrders;
  } catch {
    relatedPicking.value = [];
  }
}

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const [detail] = await Promise.all([flow.getReceivingOrder(orderId), loadOutdatedWarningCount(), loadRelatedPicking()]);
    order.value = detail;
    deliveryDate.value = order.value.deliveryDate ? order.value.deliveryDate.slice(0, 10) : "";
    selected.value = new Set();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

// Receiving-item id → display map for the related-picking source column
// ("which receiving line this allocation came from").
const receivingItemById = computed(() => {
  const m = new Map<string, ReceivingItemRow>();
  for (const it of allItems.value) m.set(it.id, it);
  return m;
});

const receivingItemLabel = (id: string | null) => {
  if (!id) return null;
  const it = receivingItemById.value.get(id);
  return it ? (it.wclItemNo ?? it.partNo) : null;
};

const receivingItemCtn = (id: string | null) => receivingItemById.value.get(id)?.ctnNo ?? null;

async function saveDeliveryDate() {
  savingDate.value = true;
  dateMsg.value = "";
  error.value = "";
  try {
    await flow.updateReceivingDeliveryDate(orderId, deliveryDate.value || null);
    await load();
    logsKey.value++;
    dateMsg.value = "saved";
  } catch (e: any) {
    error.value = e.message;
  } finally {
    savingDate.value = false;
  }
}

// Per-item mismatch confirm/cancel (same semantics as the Issues page).
const mismatchActing = ref<Record<string, string>>({});

// Admin-side arrival confirmation (pending / provisional_received → in_hand),
// same endpoint the PDA uses.
const confirmingArrival = ref(false);

// Allocation after confirm-arrival runs SCOPED + synchronously in the
// request (allocateForReceivingOrder) — the response carries the summary.
// Only when the backend fell back to the background full recompute
// (allocation: null) do we wait for allocation.finished over SSE.
const events = useAdminEvents();
const allocState = ref<"" | "running" | "done" | "slow">("");
const allocDurationMs = ref(0);
let allocUnsub: (() => void) | undefined;
let allocTimer: ReturnType<typeof setTimeout> | undefined;

function showAllocationDone(durationMs: number | null) {
  allocUnsub?.();
  allocUnsub = undefined;
  clearTimeout(allocTimer);
  allocDurationMs.value = durationMs ?? 0;
  allocState.value = "done";
  setTimeout(() => {
    if (allocState.value === "done") allocState.value = "";
  }, 8000);
}

function waitForAllocation() {
  allocUnsub?.();
  clearTimeout(allocTimer);
  allocState.value = "running";
  allocUnsub = events.subscribe("allocation.finished", async () => {
    await load();
    logsKey.value++;
    showAllocationDone(null);
  });
  // No hard failure state — a slow recompute just keeps running in the
  // background; tell the user instead of spinning forever.
  allocTimer = setTimeout(() => {
    if (allocState.value === "running") allocState.value = "slow";
  }, 60_000);
}

onBeforeUnmount(() => {
  allocUnsub?.();
  clearTimeout(allocTimer);
});

async function confirmInHand() {
  if (!order.value) return;
  if (!window.confirm(t("admin.pages.receiving.confirmInHandConfirm", { batchNo: order.value.batchNo }))) return;
  confirmingArrival.value = true;
  error.value = "";
  allocState.value = "";
  try {
    const res = await flow.confirmReceivingArrival(orderId);
    await load();
    logsKey.value++;
    if (res.allocation) showAllocationDone(res.allocation.durationMs);
    else waitForAllocation();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    confirmingArrival.value = false;
  }
}

// "Re-allocate": awaited scoped recompute (allocateForReceivingOrder) —
// only meaningful once the order is in-hand (409 order_not_in_hand).
const reallocating = ref(false);
async function reallocate() {
  if (!order.value || reallocating.value) return;
  if (!window.confirm(t("admin.pages.receiving.reallocateConfirm", { batchNo: order.value.batchNo }))) return;
  reallocating.value = true;
  error.value = "";
  allocState.value = "";
  try {
    const res = await flow.reallocateReceivingOrder(orderId);
    await load();
    logsKey.value++;
    if (res.allocation) showAllocationDone(res.allocation.durationMs);
    else waitForAllocation();
  } catch (e: any) {
    let handled = false;
    try {
      const body = JSON.parse(e.message);
      if (body?.error === "lock_held") {
        error.value = t("admin.pages.pickingOrders.reallocateLocked", {
          orderNo: order.value.batchNo,
          name: body.holderName ?? body.holderId,
        });
        handled = true;
      } else if (body?.error === "order_not_in_hand") {
        error.value = t("admin.pages.receiving.reallocateNotInHand");
        handled = true;
      } else if (body?.error === "receiving_order_not_found") {
        error.value = t("admin.pages.receiving.reallocateNotFound");
        handled = true;
      }
    } catch {
      // not JSON — fall through to the raw message
    }
    if (!handled) error.value = e.message;
  } finally {
    reallocating.value = false;
  }
}

// "Confirm all allocations": flips every picking order holding allocations
// sourced from this receiving order to `allocated` server-side (the same
// lock as the picking detail's per-order Confirm allocation). The backend
// attempts every order and reports per-order failures.
const confirmingAll = ref(false);
const actionMsg = ref("");

async function confirmAllAllocations() {
  if (!order.value || confirmingAll.value) return;
  if (!window.confirm(t("admin.pages.receiving.confirmAllAllocationsConfirm", { batchNo: order.value.batchNo }))) return;
  confirmingAll.value = true;
  error.value = "";
  actionMsg.value = "";
  try {
    const res = await flow.confirmReceivingPickingAllocations(orderId, t("admin.pages.receiving.confirmAllAllocations"));
    await load();
    logsKey.value++;
    if (res.failed.length > 0) {
      error.value = t("admin.pages.receiving.confirmAllAllocationsFailed", {
        orders: res.failed.map((f) => `${f.orderNo}: ${f.message}`).join("; "),
      });
    } else if (res.total === 0) {
      actionMsg.value = t("admin.pages.receiving.confirmAllAllocationsNone");
    } else {
      actionMsg.value = t("admin.pages.receiving.confirmAllAllocationsDone", { n: res.confirmed.length });
    }
  } catch (e: any) {
    error.value = e.message;
  } finally {
    confirmingAll.value = false;
  }
}

// Shipper xlsx downloads (backend-generated, shipper layout) — read-only;
// re-allocation moved to the Re-allocate button above. Live mode (in-hand
// order) reports current allocations; finished mode (clear order) reports
// actual picked qtys.
const downloadingShipper = ref(false);

async function downloadShipper(finished: boolean) {
  if (!order.value || downloadingShipper.value) return;
  downloadingShipper.value = true;
  error.value = "";
  try {
    const token = localStorage.getItem("admin_token");
    const params = new URLSearchParams();
    if (finished) params.set("mode", "finished");
    const qs = params.toString();
    const res = await fetch(
      `${apiBaseUrl}/admin/receiving-orders/${orderId}/shipper${qs ? `?${qs}` : ""}`,
      {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      }
    );
    if (!res.ok) throw new Error((await res.text()).trim() || `Request failed (${res.status})`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = disposition.match(/filename\*=UTF-8''([^;]+)/i) ?? disposition.match(/filename="?([^";]+)"?/i);
    a.download = match
      ? decodeURIComponent(match[1]!.trim())
      : `${finished ? "finished-shipper" : "shipper"}-${order.value.batchNo}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e: any) {
    error.value = `${t("admin.pages.receiving.shipperError")}: ${e.message}`;
  } finally {
    downloadingShipper.value = false;
  }
}

// Put-away records (上貨記錄) xlsx (backend-generated, owner 2026-12-11) —
// one row per (put-away lot × source invoice). Same blob-download pattern as
// the shipper buttons above.
const downloadingPutawayRecords = ref(false);

async function downloadPutawayRecords() {
  if (!order.value || downloadingPutawayRecords.value) return;
  downloadingPutawayRecords.value = true;
  error.value = "";
  try {
    const token = localStorage.getItem("admin_token");
    const res = await fetch(`${apiBaseUrl}/admin/receiving-orders/${orderId}/putaway-records`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) throw new Error((await res.text()).trim() || `Request failed (${res.status})`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = disposition.match(/filename\*=UTF-8''([^;]+)/i) ?? disposition.match(/filename="?([^";]+)"?/i);
    a.download = match
      ? decodeURIComponent(match[1]!.trim())
      : `putaway-records-${order.value.batchNo}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e: any) {
    error.value = `${t("admin.pages.receiving.putawayRecordsError")}: ${e.message}`;
  } finally {
    downloadingPutawayRecords.value = false;
  }
}

async function actMismatch(item: ReceivingItemRow, action: "confirm" | "cancel") {
  mismatchActing.value[item.id] = action;
  error.value = "";
  try {
    if (action === "confirm") await flow.confirmReceivingMismatch(item.id);
    else await flow.cancelReceivingMismatch(item.id);
    await load();
    logsKey.value++;
  } catch (e: any) {
    error.value = e.message;
  } finally {
    delete mismatchActing.value[item.id];
  }
}

// "Mark issue" modal: admin-side mismatch report (mirrors the PDA's
// validation rules in apps/pda/utils/mismatch.ts).
const MISMATCH_REASONS = [
  "short_ship",
  "over_ship",
  "wrong_part",
  "expired",
  "no_product_date",
  "no_product_place",
  "other",
] as const;

const issueItem = ref<ReceivingItemRow | null>(null);
const issueReason = ref("");

const issueReasonOptions = computed<SearchableSelectOption[]>(() =>
  MISMATCH_REASONS.map((r) => ({ value: r, label: t(`logStates.${r}`) }))
);
const issueQtyInput = ref("");
const issueWrongPartNo = ref("");
const issueText = ref("");
const issueNote = ref("");
const issueError = ref("");
const issueSubmitting = ref(false);
const issueDismiss = useOverlayDismiss(() => (issueItem.value = null));

function openIssueModal(item: ReceivingItemRow) {
  issueItem.value = item;
  issueReason.value = "";
  issueQtyInput.value = "";
  issueWrongPartNo.value = "";
  issueText.value = "";
  issueNote.value = "";
  issueError.value = "";
}

function parseIssueQty(): number | null {
  const raw = issueQtyInput.value.trim();
  return raw === "" ? null : Number(raw);
}

function showIssueQty(reason: string): boolean {
  return reason === "short_ship" || reason === "over_ship";
}

// Returns an admin.pages.receiving.issueErr* key, or null when valid.
// expectedQty null = line qty unknown upstream — the expected-bound check
// can't apply (the server re-validates on submit anyway).
function validateIssue(expectedQty: number | null, qty: number | null): string | null {
  const reason = issueReason.value;
  if (!reason) return "issueErrReasonRequired";
  if (qty !== null && (!Number.isInteger(qty) || qty < 0)) return "issueErrQtyNonNegativeInt";
  if (showIssueQty(reason)) {
    if (qty === null) return "issueErrQtyRequired";
    if (reason === "over_ship" && qty <= 0) return "issueErrQtyGreaterThanZero";
    if (reason === "short_ship" && expectedQty !== null && qty >= expectedQty)
      return "issueErrQtyBelowExpected";
    if (reason === "over_ship" && expectedQty !== null && qty <= expectedQty)
      return "issueErrQtyAboveExpected";
  }
  if (reason === "wrong_part" && issueWrongPartNo.value.trim() === "") return "issueErrWrongPartRequired";
  if ((reason === "expired" || reason === "other") && issueText.value.trim() === "")
    return "issueErrTextRequired";
  return null;
}

async function submitIssue() {
  const item = issueItem.value;
  if (!item) return;
  const qty = parseIssueQty();
  const errKey = validateIssue(item.lineQty, qty);
  if (errKey) {
    issueError.value = t(`admin.pages.receiving.${errKey}`, { qty: item.lineQty ?? "—" });
    return;
  }
  issueSubmitting.value = true;
  issueError.value = "";
  try {
    const body: { reason: string; mismatchQty?: number; wrongPartNo?: string; mismatchText?: string; note?: string } = {
      reason: issueReason.value,
    };
    if (qty !== null) body.mismatchQty = qty;
    const wrongPartNo = issueWrongPartNo.value.trim();
    if (wrongPartNo) body.wrongPartNo = wrongPartNo;
    const text = issueText.value.trim();
    if (text) body.mismatchText = text;
    const note = issueNote.value.trim();
    if (note) body.note = note;
    await flow.reportReceivingMismatch(item.id, body);
    issueItem.value = null;
    await load();
    logsKey.value++;
  } catch (e: any) {
    issueError.value = e.message;
  } finally {
    issueSubmitting.value = false;
  }
}

// Per-item removal (only allowed by the backend while no work has started;
// a 409 item_work_started surfaces in the error banner as-is).
const removingItem = ref<Record<string, boolean>>({});

async function removeItem(item: ReceivingItemRow) {
  if (!window.confirm(t("admin.pages.receiving.removeItemConfirm", { partNo: item.partNo }))) return;
  removingItem.value[item.id] = true;
  error.value = "";
  try {
    await flow.removeReceivingItem(item.id);
    await load();
    logsKey.value++;
  } catch (e: any) {
    error.value = e.message;
  } finally {
    delete removingItem.value[item.id];
  }
}

onMounted(load);

// "Override status" modal — single-order status change (shared with the
// list page's batch action). Status changes write transaction logs, so bump
// logsKey after a successful apply.
const overrideOpen = ref(false);
const overriding = ref(false);

async function onOverrideStatus(payload: { status: string; reason: string }) {
  if (!order.value || overriding.value) return;
  overriding.value = true;
  error.value = "";
  try {
    await flow.overrideReceivingOrderStatus(order.value.id, payload.status, payload.reason);
    overrideOpen.value = false;
    await load();
    logsKey.value++;
  } catch (e: any) {
    error.value = e.message;
  } finally {
    overriding.value = false;
  }
}

// Part search + allocate modal: the row's 🔍 icon opens it; shows the part's
// open picking demand (matching/all tables with per-row Allocate) plus
// related stock lots.
const availOpen = ref(false);
const availItem = ref<ReceivingItemRow | null>(null);
const availOrgId = ref<number | null>(null);

function openAvailability(row: ReceivingItemRow, invoice: InvoiceRow | null) {
  availItem.value = row;
  availOrgId.value = row.orgId ?? invoice?.orgId ?? order.value?.orgId ?? null;
  availOpen.value = true;
}

async function onSearchAllocated() {
  await load();
  logsKey.value++;
}

// Per-allocation "Remove" (x) in the allocatedQty cell: DELETEs that one
// allocation row on the picking order it belongs to. 409 lock_held carries a
// JSON body ({error, holderId, holderName}).
const removingAlloc = ref<Record<string, boolean>>({});

async function removeAllocation(row: ReceivingItemRow, a: ReceivingItemAllocation) {
  if (removingAlloc.value[a.id]) return;
  // Transfer-reservation rows are display-only — the (x) is never rendered
  // for them; guard anyway (their pickingOrderId/pickingItemId are null).
  if (a.transfer || !a.pickingOrderId || !a.pickingItemId) return;
  const partNo = row.wclItemNo ?? row.partNo;
  if (!window.confirm(t("admin.pages.receiving.removeAllocationConfirm", { orderNo: a.orderNo, qty: a.qty, partNo }))) return;
  removingAlloc.value = { ...removingAlloc.value, [a.id]: true };
  error.value = "";
  try {
    await flow.removePickingAllocation(a.pickingOrderId, a.pickingItemId, a.id);
    await load();
    logsKey.value++;
  } catch (e: any) {
    let handled = false;
    try {
      const body = JSON.parse(e.message);
      if (body?.error === "lock_held") {
        error.value = t("admin.pages.pickingOrders.reallocateLocked", {
          orderNo: a.orderNo,
          name: body.holderName ?? body.holderId,
        });
        handled = true;
      }
    } catch {
      // not JSON — fall through to the raw message
    }
    if (!handled) error.value = e.message;
  } finally {
    removingAlloc.value = { ...removingAlloc.value, [a.id]: false };
  }
}

// Reload when this order's data changes elsewhere (PDA scans, sync,
// allocation runs, outdated-warning create/resolve). While the user is
// editing or has rows selected, show a refresh banner instead of yanking the
// data out from under them.
const changeBusy = computed(
  () => editItems.value !== null || selected.value.size > 0 || availOpen.value || overrideOpen.value
);
const {
  pending: changePending,
  justUpdated: changeUpdated,
  refreshNow,
  dismiss,
} = useChangeNotice(
  [
    "receiving_order.upserted",
    "receiving_order.item_removed",
    "allocation.finished",
    "outdated.warning.created",
    "outdated.warning.resolved",
  ],
  async () => {
    await load();
    logsKey.value++;
  },
  { busy: changeBusy }
);
</script>

<template>
  <div>
    <div class="page-head">
      <h1 class="page-title">{{ $t("admin.pages.receiving.detailTitle", { batchNo: order?.displayName ?? order?.batchNo ?? "" }) }}</h1>
      <OutdatedWarningChip class="head-chip" :count="outdatedWarningCount" order-kind="putaway" />
      <div class="head-actions">
        <!-- <button class="btn" disabled :title="$t('admin.common.downloadPendingTitle')">
          {{ $t("admin.pages.receiving.downloadDeliveryOrderList") }}
        </button> -->
        <button
          v-if="order && (order.status === 'in_hand')"
        class="btn" :disabled="downloadingShipper || !order" @click="downloadShipper(false)">
          {{ $t("admin.pages.receiving.downloadShipper") }}
        </button>
        <button
          v-if="order && (order.status === 'clear')"
        class="btn" :disabled="downloadingShipper || !order" @click="downloadShipper(true)">
          {{ $t("admin.pages.receiving.downloadFinishedShipper") }}
        </button>
        <button class="btn" :disabled="downloadingPutawayRecords || !order" @click="downloadPutawayRecords">
          {{ $t("admin.pages.receiving.downloadPutawayRecords") }}
        </button>
        <button
          v-if="order && order.status === 'in_hand'"
          class="btn"
          :disabled="reallocating"
          @click="reallocate"
        >
          {{ reallocating ? $t("admin.common.saving") : $t("admin.pages.receiving.reallocate") }}
        </button>
        <button class="btn" :disabled="!order || confirmingAll" @click="confirmAllAllocations">
          {{ confirmingAll ? $t("admin.common.saving") : $t("admin.pages.receiving.confirmAllAllocations") }}
        </button>
        <button
          v-if="order && (order.status === 'pending' || order.status === 'provisional_received')"
          class="btn btn-primary"
          :disabled="confirmingArrival"
          @click="confirmInHand"
        >
          {{ confirmingArrival ? $t("admin.common.saving") : $t("admin.pages.receiving.confirmInHand") }}
        </button>
        <NuxtLink to="/receiving" class="btn">{{ $t("admin.common.back") }}</NuxtLink>
        <button class="btn" :disabled="!order || overriding" @click="overrideOpen = true">
          {{ $t("admin.pages.receiving.overrideStatus") }}
        </button>
      </div>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <div v-if="actionMsg" class="alloc-banner alloc-done">{{ actionMsg }}</div>
    <ChangeNotice :pending="changePending" :just-updated="changeUpdated" @refresh="refreshNow" @dismiss="dismiss" />
    <div v-if="allocState" class="alloc-banner" :class="`alloc-${allocState}`">
      {{ allocState === "done" && allocDurationMs > 0
        ? $t("admin.pages.receiving.allocation.doneIn", { ms: allocDurationMs })
        : $t(`admin.pages.receiving.allocation.${allocState}`) }}
    </div>
    <div v-if="loading" class="loading">{{ $t("admin.common.loading") }}</div>

    <template v-else-if="order">
      <div class="detail-grid">
        <div><div class="dt">{{ $t("admin.pages.receiving.status") }}</div><div class="dd">{{ $t(`status.receiving.${order.status}`) }}</div></div>
        <div><div class="dt">{{ $t("admin.pages.receiving.supplier") }}</div><div class="dd">{{ order.supplier?.name ?? "—" }}</div></div>
        <div>
          <div class="dt">{{ $t("admin.pages.receiving.deliveryDate") }}</div>
          <div class="dd date-edit">
            <input v-model="deliveryDate" type="date" />
            <button class="btn btn-small btn-primary" :disabled="savingDate" @click="saveDeliveryDate">
              {{ savingDate ? $t("admin.common.saving") : $t("admin.common.save") }}
            </button>
            <span v-if="dateMsg" class="muted">{{ $t("admin.pages.receiving.saved") }}</span>
          </div>
        </div>
        <div><div class="dt">{{ $t("admin.pages.receiving.orderDateCode") }}</div><div class="dd">{{ order.dateCode ?? "—" }}</div></div>
      </div>

      <div class="search-bar">
        <input
          v-model="invoiceFilter"
          type="search"
          class="search-input"
          :placeholder="$t('admin.pages.receiving.invoiceFilterPlaceholder')"
        />
        <SearchableSelect
          v-model="groupBy"
          :options="groupByOptions"
          :all-label="$t('admin.pages.receiving.groupBy')"
          :aria-label="$t('admin.pages.receiving.groupBy')"
          :multiple="false"
          :show-all="false"
        />
        <label class="select-all-toggle">
          <input type="checkbox" :checked="allVisibleSelected" @change="toggleSelectAll" />
          {{ $t("admin.pages.receiving.selectAll") }}
        </label>
      </div>

      <div v-if="selected.size > 0" class="batch-bar">
        <span>{{ $t("admin.pages.receiving.selectedCount", { count: selected.size }) }}</span>
        <button class="btn btn-small btn-primary" @click="openBatchEdit">
          {{ $t("admin.pages.receiving.batchEdit") }}
        </button>
        <button class="btn btn-small" @click="selected = new Set()">
          {{ $t("admin.pages.receiving.clearSelection") }}
        </button>
      </div>

      <template v-for="group in groups" :key="group.key">
        <h2 class="section-title">
          <template v-if="group.invoice">
            {{ $t("admin.pages.receiving.invoiceTitle", { invoiceNo: group.invoice.invoiceNo }) }}
            <span class="muted">
              — {{ $t("admin.pages.receiving.orgSubInventory") }}: {{ group.invoice.orgId }}
              · {{ $t("admin.pages.receiving.itemsCount", { count: group.items.length })
              }}{{ group.invoice.deliveryDate ? $t("admin.pages.receiving.deliverySuffix", { date: formatDate(group.invoice.deliveryDate) }) : "" }}
            </span>
          </template>
          <template v-else-if="groupBy === 'ctnNo'">
            {{ $t("admin.pages.receiving.ctnGroupTitle", { ctnNo: group.key || "—" }) }}
            <span class="muted">— {{ $t("admin.pages.receiving.itemsCount", { count: group.items.length }) }}</span>
          </template>
          <template v-else>
            {{ $t("admin.pages.receiving.itemGroupTitle", { itemNo: group.key }) }}
            <span class="muted">— {{ $t("admin.pages.receiving.itemsCount", { count: group.items.length }) }}</span>
          </template>
        </h2>
        <DataTable
          :table="tableForGroup(group.key).table"
          v-model:selected="selected"
          selectable
          sync-scroll-key="receiving-detail-items"
          :empty-text="$t('admin.common.noRecords')"
          :on-reset-columns="tableForGroup(group.key).resetColumnState"
        >
          <template #cell-partNo="{ row }">
            <span class="partno-cell">
              {{ row.wclItemNo ?? row.partNo }}
              <button
                class="icon-btn"
                :title="$t('admin.pages.pickingOrders.searchAvailability')"
                @click.stop="openAvailability(row, group.invoice)"
              >
                🔍
              </button>
            </span>
            <div v-if="row.mismatch" class="mismatch-line">
              {{ $t("admin.pages.receiving.mismatch") }}: {{ row.mismatch.reason ?? "—"
              }}<template v-if="row.mismatch.mismatchQty != null"> × {{ row.mismatch.mismatchQty }}</template
              ><template v-if="row.mismatch.wrongPartNo"> — {{ row.mismatch.wrongPartNo }}</template
              ><template v-if="row.mismatch.mismatchText"> — {{ row.mismatch.mismatchText }}</template
              ><template v-if="row.mismatch.note"> — {{ row.mismatch.note }}</template>
            </div>
          </template>
          <template #cell-poLine="{ row }">
            {{ row.poNo ?? "—" }}<span v-if="row.poLine"> / {{ row.poLine }}</span>
          </template>
          <template #cell-allocatedQty="{ row }">
            <div>{{ row.allocatedQty }}</div>
            <template v-for="a in row.allocations" :key="a.id">
              <!-- Internal-transfer reservation rows (owner spec 2026-12-17):
                   divert → picking order number; pure reservation → transfer
                   order number. Display-only (no per-row remove). -->
              <AllocationsTransferAllocationRow
                v-if="a.transfer"
                :qty="a.qty"
                :removable="false"
                :removing="false"
                remove-title=""
              >
                {{ a.orderNo }}
                <span v-if="a.manual" class="manual-badge">{{ $t("admin.pages.receiving.manualBadge") }}</span>
                <span v-if="a.outdated" class="shelf-warning" :title="$t('stockAgeWarning.tooltip')">⚠️</span>
                <template #tooltip>
                  <template v-if="a.pickingOrderId">
                    <div class="alloc-tip-row">
                      <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.pickingOrder") }}</span>
                      <NuxtLink :to="`/picking-orders/${a.pickingOrderId}`">{{ a.orderNo }}</NuxtLink>
                    </div>
                    <div class="alloc-tip-row">
                      <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.status") }}</span>
                      <span>{{ $t(`status.picking.${a.orderStatus}`) }}</span>
                    </div>
                    <div class="alloc-tip-row">
                      <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.viaTransfer") }}</span>
                      <NuxtLink :to="`/internal-transfer-orders/${a.transfer.orderId}`">{{ a.transfer.orderNo }}</NuxtLink>
                    </div>
                  </template>
                  <template v-else>
                    <div class="alloc-tip-row">
                      <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.transferOrder") }}</span>
                      <NuxtLink :to="`/internal-transfer-orders/${a.transfer.orderId}`">{{ a.transfer.orderNo }}</NuxtLink>
                    </div>
                    <div class="alloc-tip-row">
                      <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.transferStatus") }}</span>
                      <span>{{ $t(`internalTransfer.status.${a.transfer.status}`) }}</span>
                    </div>
                  </template>
                  <div class="alloc-tip-row">
                    <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.qty") }}</span>
                    <span>{{ a.qty }}</span>
                  </div>
                </template>
              </AllocationsTransferAllocationRow>
              <AllocationsReceivingAllocationRow
                v-else
                class="alloc-line"
                :qty="a.qty"
                :removing="!!removingAlloc[a.id]"
                :remove-title="$t('admin.pages.pickingOrders.removeAllocation')"
                @remove="removeAllocation(row, a)"
              >
                {{ a.orderNo }}
                <span v-if="a.manual" class="manual-badge">{{ $t("admin.pages.receiving.manualBadge") }}</span>
                <span v-if="a.outdated" class="shelf-warning" :title="$t('stockAgeWarning.tooltip')">⚠️</span>
                <template #tooltip>
                  <div class="alloc-tip-row">
                    <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.pickingOrder") }}</span>
                    <NuxtLink :to="`/picking-orders/${a.pickingOrderId}`">{{ a.orderNo }}</NuxtLink>
                  </div>
                  <div class="alloc-tip-row">
                    <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.status") }}</span>
                    <span>{{ $t(`status.picking.${a.orderStatus}`) }}</span>
                  </div>
                  <div class="alloc-tip-row">
                    <span class="alloc-tip-label">{{ $t("admin.pages.allocationTip.qty") }}</span>
                    <span>{{ a.qty }}</span>
                  </div>
                </template>
              </AllocationsReceivingAllocationRow>
            </template>
          </template>
          <template #actions="{ row }">
            <button class="btn btn-small" @click="openEdit(row)">
              {{ $t("admin.pages.receiving.editDetail") }}
            </button>
            <template v-if="row.mismatch">
              <button
                class="btn btn-small btn-primary"
                :disabled="!!mismatchActing[row.id]"
                @click="actMismatch(row, 'confirm')"
              >
                {{ mismatchActing[row.id] === "confirm" ? $t("admin.common.saving") : $t("admin.pages.issues.confirm") }}
              </button>
              <button
                class="btn btn-small"
                :disabled="!!mismatchActing[row.id]"
                @click="actMismatch(row, 'cancel')"
              >
                {{ mismatchActing[row.id] === "cancel" ? $t("admin.common.saving") : $t("admin.common.cancel") }}
              </button>
              <button
                class="btn btn-small"
                :disabled="!!removingItem[row.id]"
                @click="removeItem(row)"
              >
                {{ removingItem[row.id] ? $t("admin.common.saving") : $t("admin.pages.receiving.removeItem") }}
              </button>
            </template>
            <button v-else class="btn btn-small" @click="openIssueModal(row)">
              {{ $t("admin.pages.receiving.markIssue") }}
            </button>
          </template>
        </DataTable>
      </template>
      <p v-if="order.invoices.length === 0" class="muted">{{ $t("admin.pages.receiving.noInvoices") }}</p>
      <p v-else-if="groups.length === 0" class="muted">
        {{ $t("admin.pages.receiving.noInvoicesMatch") }}
      </p>

      <h2 class="section-title">{{ $t("admin.pages.auditLog.putAwayTitle") }}</h2>
      <table v-if="putAwayLogs.length > 0" class="putaway-table">
        <thead>
          <tr>
            <th>{{ $t("stockSearch.partNo") }}</th>
            <th class="num">{{ $t("admin.pages.auditLog.putAwayQty") }}</th>
            <th>{{ $t("stockSearch.shelf") }}</th>
            <th>{{ $t("stockSearch.box") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in putAwayLogs" :key="`${p.wclItemNo ?? p.partNo}-${p.shelfCode ?? ''}-${p.boxId ?? ''}`">
            <td>{{ p.wclItemNo ?? p.partNo }}</td>
            <td class="num">{{ p.qty }}</td>
            <td>{{ p.shelfCode ?? "—" }}</td>
            <td>{{ p.boxId ?? "—" }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="muted">{{ $t("admin.pages.auditLog.putAwayEmpty") }}</p>

      <h2 class="section-title">{{ $t("admin.pages.auditLog.relatedPickingTitle") }}</h2>
      <template v-if="relatedPicking.length > 0">
        <template v-for="po in relatedPicking" :key="po.id">
          <div class="related-order-head">
            <NuxtLink :to="`/picking-orders/${po.id}`" class="related-order-no">{{ po.orderNo }}</NuxtLink>
            <span class="related-order-status">{{ $t(`status.picking.${po.status}`) }}</span>
            <span v-if="po.customerCode" class="muted">{{ po.customerCode }}<template v-if="po.shipTo"> · {{ po.shipTo }}</template></span>
            <span v-if="po.boxes.length > 0" class="muted">
              — {{ $t("admin.pages.auditLog.relatedPickingBoxes", { count: po.boxes.length }) }}
            </span>
          </div>
          <table class="putaway-table related-picking-table">
            <thead>
              <tr>
                <th>{{ $t("stockSearch.partNo") }}</th>
                <th class="num">{{ $t("admin.pages.auditLog.relatedPickingQty") }}</th>
                <th class="num">{{ $t("admin.pages.auditLog.relatedPickingAllocated") }}</th>
                <th class="num">{{ $t("admin.pages.auditLog.relatedPickingPicked") }}</th>
                <th>{{ $t("admin.pages.auditLog.relatedPickingSource") }}</th>
                <th>{{ $t("stockSearch.shelf") }}</th>
                <th>{{ $t("stockSearch.box") }}</th>
                <th>{{ $t("admin.pages.auditLog.relatedPickingPackages") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="it in po.items" :key="it.id">
                <td>{{ it.wclItemNo ?? it.partNo }}</td>
                <td class="num">{{ it.qty }}</td>
                <td class="num">{{ it.allocatedQty }}</td>
                <td class="num">{{ it.pickedQty }}</td>
                <td>
                  <template v-if="it.allocations.length > 0">
                    <div v-for="a in it.allocations" :key="a.id">
                      {{ receivingItemLabel(a.receivingInvoiceItemId) ?? $t("admin.pages.auditLog.relatedPickingWholeOrder") }}
                      <template v-if="receivingItemCtn(a.receivingInvoiceItemId)"> ({{ receivingItemCtn(a.receivingInvoiceItemId) }})</template>
                      <span v-if="a.outdated" class="shelf-warning" :title="$t('stockAgeWarning.tooltip')">⚠️</span>
                    </div>
                  </template>
                  <template v-else>—</template>
                </td>
                <td>{{ [...new Set(it.allocations.map((a) => a.lot?.shelfCode).filter(Boolean))].join(", ") || "—" }}</td>
                <td>{{ [...new Set(it.allocations.map((a) => a.lot?.boxId ?? a.boxId).filter(Boolean))].join(", ") || "—" }}</td>
                <td>
                  <template v-if="it.packages.length > 0">
                    {{ it.packages.reduce((s, p) => s + p.qty, 0) }}
                    <span class="muted">({{ $t("admin.pages.auditLog.relatedPickingPackagesCount", { count: it.packages.length }) }})</span>
                  </template>
                  <template v-else>—</template>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </template>
      <p v-else class="muted">{{ $t("admin.pages.auditLog.relatedPickingEmpty") }}</p>

      <AuditLogTable :fetch-logs="fetchLogs" :refresh-key="logsKey" />
    </template>

    <div
      v-if="issueItem"
      class="overlay"
      @mousedown="issueDismiss.onMousedown"
      @click="issueDismiss.onClick"
    >
      <div class="dialog">
        <button type="button" class="dialog-close" @click="issueItem = null" aria-label="Close">&times;</button>
        <h2>{{ $t("admin.pages.receiving.issueModalTitle", { partNo: issueItem.partNo }) }}</h2>
        <div v-if="issueError" class="error-banner">{{ issueError }}</div>
        <form @submit.prevent="submitIssue">
          <div class="form-row">
            <label for="mi-reason">{{ $t("admin.pages.receiving.issueReason") }}</label>
            <SearchableSelect
              v-model="issueReason"
              :options="issueReasonOptions"
              :all-label="$t('admin.pages.receiving.issueReasonPlaceholder')"
              :aria-label="$t('admin.pages.receiving.issueReason')"
              :multiple="false"
              :show-all="false"
            />
          </div>
          <div v-if="showIssueQty(issueReason)" class="form-row">
            <label for="mi-qty">{{ $t("admin.pages.receiving.issueQty") }}</label>
            <input id="mi-qty" v-model="issueQtyInput" type="number" min="0" step="1" />
            <div class="hint">{{ $t("admin.pages.receiving.issueQtyHint", { qty: issueItem.lineQty ?? "—" }) }}</div>
          </div>
          <div v-if="issueReason === 'wrong_part'" class="form-row">
            <label for="mi-wrong">{{ $t("admin.pages.receiving.issueWrongPartNo") }}</label>
            <input id="mi-wrong" v-model="issueWrongPartNo" type="text" />
          </div>
          <div v-if="issueReason === 'expired'" class="form-row">
            <label for="mi-text">{{ $t("admin.pages.receiving.issueDateCode") }}</label>
            <input id="mi-text" v-model="issueText" type="text" />
          </div>
          <div v-if="issueReason === 'other'" class="form-row">
            <label for="mi-text">{{ $t("admin.pages.receiving.issueOtherReason") }}</label>
            <input id="mi-text" v-model="issueText" type="text" />
          </div>
          <div class="form-row">
            <label for="mi-note">{{ $t("admin.pages.receiving.issueNote") }}</label>
            <input id="mi-note" v-model="issueNote" type="text" />
          </div>
          <div class="dialog-actions">
            <button type="button" class="btn" @click="issueItem = null">{{ $t("admin.common.cancel") }}</button>
            <button type="submit" class="btn btn-primary" :disabled="issueSubmitting">
              {{ issueSubmitting ? $t("admin.common.saving") : $t("admin.pages.receiving.issueSubmit") }}
            </button>
          </div>
        </form>
      </div>
    </div>

    <ReceivingItemEditModal
      v-if="editItems"
      :items="editItems"
      :saving="savingEdit"
      :with-drawing-no="true"
      @close="editItems = null"
      @save="saveEdit"
    />

    <ReceivingPartSearchModal
      :open="availOpen"
      :item="availItem"
      :receiving-order-id="String(orderId)"
      :context-org-id="availOrgId"
      @close="availOpen = false"
      @allocated="onSearchAllocated"
    />

    <ReceivingStatusOverrideModal
      :open="overrideOpen"
      :order-nos="order ? [order.displayName ?? order.batchNo] : []"
      :current-statuses="order ? [order.status] : []"
      @close="overrideOpen = false"
      @apply="onOverrideStatus"
    />
  </div>
</template>

<style scoped>
.page-title{
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
  flex: 1 0;
}
.head-chip {
  margin: 0 0.75rem;
  flex-shrink: 0;
}
.head-actions {
  display: flex;
  gap: 0.625rem;
}
.section-title {
  font-size: 0.9375rem;
  margin: 1.125rem 0 0.5rem;
  color: #52606d;
}
.putaway-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.8125rem;
}
.putaway-table th,
.putaway-table td {
  padding: 0.3125rem 0.5rem;
  border-bottom: 1px solid #e4e7eb;
  text-align: left;
  white-space: nowrap;
}
.putaway-table th {
  background: #f5f7fa;
}
.related-order-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin: 0.75rem 0 0.25rem;
  font-size: 0.875rem;
}
.related-order-no {
  font-weight: 600;
}
.related-order-status {
  padding: 0 0.375rem;
  border-radius: 0.25rem;
  font-size: 0.75rem;
  background: #eef2f7;
  border: 1px solid #d5dee7;
  color: #52606d;
}
.putaway-table .num {
  text-align: right;
}
.batch-bar {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  margin: 0.625rem 0;
  padding: 0.5rem 0.625rem;
  background: #eef2f7;
  border: 1px solid #d5dee7;
  border-radius: 0.375rem;
}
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
.mismatch-line {
  color: #b91c1c;
  font-size: 0.75rem;
  margin-top: 0.125rem;
}
.search-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.625rem;
  padding: 0.5rem 0;
}
.select-all-toggle {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  cursor: pointer;
  user-select: none;
}
:deep(td.actions) .btn {
  margin: 0 0.375rem 0.25rem 0;
}
.alloc-banner {
  margin-bottom: 0.75rem;
  padding: 0.5625rem 0.75rem;
  border-radius: 0.375rem;
  font-size: 0.875rem;
}
.alloc-running {
  background: #fff8e6;
  border: 1px solid #f0dca0;
  color: #8a6d1a;
}
.alloc-done {
  background: #e9f7ef;
  border: 1px solid #b5e2c8;
  color: #1e7a46;
}
.alloc-slow {
  background: #eef2f7;
  border: 1px solid #d5dee7;
  color: #52606d;
}
.alloc-line {
  font-size: 0.75rem;
  color: #52606d;
}
.manual-badge {
  margin-left: 0.25rem;
  padding: 0 0.3125rem;
  border-radius: 0.25rem;
  font-size: 0.6875rem;
  background: #eef2f7;
  border: 1px solid #d5dee7;
  color: #52606d;
}
.shelf-warning {
  cursor: help;
}
</style>
