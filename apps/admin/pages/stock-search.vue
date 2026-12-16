<script setup lang="ts">
import type { StockSearchLot, StockSearchOptions, StockSearchParams, StockSearchResult, StockSearchSummary } from "~/utils/flowApi";
import type { AdminColumnDef } from "~/composables/useAdminTable";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

const flow = useFlowApi();
const { t } = useI18n();

const options = ref<StockSearchOptions | null>(null);

// Filters (empty array = no filter / all).
// The supplier filter is hidden for now — inventory data carries no supplier
// info at the moment (backend supplierCode param stays available).
const brand = ref<string[]>([]);
// Combined location filter: exact "orgId:subInventoryCode" pairs.
const location = ref<string[]>([]);
const shelfCode = ref<string[]>([]);
const partNo = ref("");
const drawingNo = ref("");

// Date-code range (canonical YYWW): native date pickers converted to YYWW
// codes, same pattern as the picking availability modal (utils/dateCode.ts).
// The lots table displays codes converted to the label/operator format
// (dcFormat); the range filter itself stays canonical.
const dcFormat = useDateCodeFormat();
const dcFrom = ref("");
const dcTo = ref("");
const dcFromDate = computed(() => (dcFrom.value ? new Date(`${dcFrom.value}T00:00:00`) : null));
const dcToDate = computed(() => (dcTo.value ? new Date(`${dcTo.value}T00:00:00`) : null));
const dcFromCode = computed(() => (dcFromDate.value ? dateToDateCode(dcFromDate.value) : ""));
const dcToCode = computed(() => (dcToDate.value ? dateToDateCode(dcToDate.value) : ""));
const dcActive = computed(() => !!dcFromDate.value || !!dcToDate.value);

const result = ref<StockSearchResult | null>(null);
const summary = ref<StockSearchSummary | null>(null);
const searched = ref(false);
const loading = ref(false);
const error = ref("");

// Ungrouped mode is server-paged: lotsRows/lotsTotal come from the paged
// endpoint; group-by mode keeps the legacy full fetch in `result`.
const lotsRows = ref<StockSearchLot[]>([]);
const lotsTotal = ref(0);

// Lot-history drill-down (ledger + origin), one modal at a time.
const historyOpen = ref(false);
const historyLotId = ref<string | null>(null);
function openLotHistory(lot: StockSearchLot) {
  historyLotId.value = lot.lotId;
  historyOpen.value = true;
}

// Per-lot / batch editing (date code, COO, COW, drawing no) — same pattern as
// the receiving detail page: shared selection Set across all tables, the edit
// modal reused from receiving (lot code / ctn no fields hidden). Date codes
// display/enter in the label format; saveEdit converts back to canonical.
const selected = ref<Set<string>>(new Set());
type LotEditTarget = {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  ctnNo: string | null;
  drawingNo: string | null;
};
const editLots = ref<LotEditTarget[] | null>(null);
const savingEdit = ref(false);

const selectedLots = computed(() => {
  const pool = groupBy.value === "none" ? lotsRows.value : (result.value?.lots ?? []);
  return pool.filter((l) => selected.value.has(l.lotId));
});

const asLotEditTarget = (l: StockSearchLot): LotEditTarget => ({
  id: l.lotId,
  partNo: l.partNo,
  wclItemNo: l.wclItemNo,
  poNo: null,
  poLine: null,
  lineQty: null,
  receivedQty: l.totalQty,
  dateCode: dcFormat.toDisplay(l.brand, l.dateCode),
  lotCode: l.lotCode,
  coo: l.coo,
  cow: l.cow,
  ctnNo: null,
  drawingNo: l.drawingNo,
});

function openLotEdit(lot: StockSearchLot) {
  editLots.value = [asLotEditTarget(lot)];
}

function openBatchLotEdit() {
  if (selectedLots.value.length > 0) editLots.value = selectedLots.value.map(asLotEditTarget);
}

// --- whole-lot shelf move (batch bar) + split-shelf (per-row) ---------------
// Whole-lot move: every selected lot (including its allocated qty) moves to
// the target shelf on the same org/sub-inventory; lots merging into an
// existing same-identity lot on the target surface as per-lot errors only.
// Split: move a partial UNALLOCATED qty of one lot (the server caps it; the
// form pre-limits to the row's available qty).
const moveOpen = ref(false);
const moveTargetShelf = ref("");
const moveWorking = ref(false);

function openBatchMoveShelf() {
  if (selectedLots.value.length === 0) return;
  moveTargetShelf.value = "";
  moveOpen.value = true;
}

async function confirmMoveShelf() {
  const lots = selectedLots.value;
  if (!moveTargetShelf.value || lots.length === 0) return;
  moveWorking.value = true;
  error.value = "";
  const failed: string[] = [];
  for (const lot of lots) {
    try {
      await flow.moveLotShelf(lot.lotId, moveTargetShelf.value);
    } catch (e: any) {
      failed.push(`${lot.wclItemNo ?? lot.partNo}: ${e?.message ?? String(e)}`);
    }
  }
  moveWorking.value = false;
  moveOpen.value = false;
  if (failed.length > 0) error.value = failed.join("; ");
  else wipeMessage.value = t("stockSearch.moveShelfDone", { count: lots.length });
  await search();
}

const splitLot = ref<StockSearchLot | null>(null);
const splitTargetShelf = ref("");
const splitQty = ref<number | null>(null);
const splitWorking = ref(false);

function openSplitShelf(lot: StockSearchLot) {
  splitLot.value = lot;
  splitTargetShelf.value = "";
  splitQty.value = null;
}

async function confirmSplitShelf() {
  const lot = splitLot.value;
  const qty = splitQty.value;
  if (!lot || !splitTargetShelf.value || !qty || qty <= 0) return;
  splitWorking.value = true;
  error.value = "";
  try {
    await flow.splitLotShelf(lot.lotId, splitTargetShelf.value, qty);
    splitWorking.value = false;
    splitLot.value = null;
    wipeMessage.value = t("stockSearch.splitShelfDone", { qty, shelf: splitTargetShelf.value });
    await search();
  } catch (e: any) {
    splitWorking.value = false;
    error.value = e?.message ?? String(e);
  }
}

// --- delete stock (batch whole-lot + per-row partial) ------------------------
// Spec docs/superpowers/specs/2026-12-18-stock-search-delete-stock.md: both
// modes confirm in a dialog, then run a 10 s client-side countdown (undo =
// cancel, data untouched); the request only fires when the countdown
// expires. Leaving the page / refreshing cancels (never commits) — the
// pending state is component-local and the timer is cleared on unmount.
const DELETE_COUNTDOWN_SECONDS = 10;

type PendingDeleteItem = { lotId: string; qty?: number; label: string };
type PendingDelete = {
  kind: "batch" | "row";
  /** Human summary for the undo toast. */
  label: string;
  items: PendingDeleteItem[];
  endsAt: number;
};
const pendingDelete = ref<PendingDelete | null>(null);
const pendingSeconds = ref(0);
let countdownTimer: ReturnType<typeof setInterval> | undefined;

const partLabel = (l: StockSearchLot) => `${l.wclItemNo ?? l.partNo}（${l.totalQty}）`;

function startPendingDelete(pending: Omit<PendingDelete, "endsAt">) {
  stopCountdown();
  pendingDelete.value = { ...pending, endsAt: Date.now() + DELETE_COUNTDOWN_SECONDS * 1000 };
  pendingSeconds.value = DELETE_COUNTDOWN_SECONDS;
  countdownTimer = setInterval(() => {
    const p = pendingDelete.value;
    if (!p) return stopCountdown();
    const left = Math.ceil((p.endsAt - Date.now()) / 1000);
    if (left <= 0) {
      stopCountdown();
      void commitPendingDelete();
    } else {
      pendingSeconds.value = left;
    }
  }, 250);
}

function stopCountdown() {
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = undefined;
}

// Page leave / refresh = cancel the pending delete (never commits).
onBeforeUnmount(stopCountdown);

function cancelPendingDelete() {
  stopCountdown();
  pendingDelete.value = null;
  pendingSeconds.value = 0;
  wipeMessage.value = t("stockSearch.deleteCancelled");
}

async function commitPendingDelete() {
  const pending = pendingDelete.value;
  if (!pending) return;
  pendingDelete.value = null;
  pendingSeconds.value = 0;
  error.value = "";
  const labelByLotId = new Map(pending.items.map((it) => [it.lotId, it.label]));
  try {
    const res = await flow.deleteStock(pending.items.map((it) => ({ lotId: it.lotId, qty: it.qty })));
    const failed = res.results.filter((r) => !r.ok);
    const deletedLots = res.results.filter((r) => r.ok && r.lotDeleted).length;
    const deletedQty = res.results.reduce((s, r) => (r.ok ? s + r.deletedQty : s), 0);
    if (failed.length > 0) {
      error.value = failed
        .map((f) => `${labelByLotId.get(f.lotId) ?? f.lotId}: ${f.error}`)
        .join("； ");
    } else {
      wipeMessage.value = t("stockSearch.deleteDone", { lots: deletedLots, qty: deletedQty });
    }
    await search();
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  }
}

// Batch mode: confirm dialog lists the selected lots; lots with allocated
// qty are shown blocked and excluded from the request.
const batchDeleteOpen = ref(false);
const deletableSelectedLots = computed(() => selectedLots.value.filter((l) => l.allocatedQty === 0));
const blockedSelectedLots = computed(() => selectedLots.value.filter((l) => l.allocatedQty > 0));
const batchDeleteTotalQty = computed(() => deletableSelectedLots.value.reduce((s, l) => s + l.totalQty, 0));

function openBatchDelete() {
  if (selectedLots.value.length === 0 || pendingDelete.value) return;
  batchDeleteOpen.value = true;
}

async function confirmBatchDelete() {
  const lots = deletableSelectedLots.value;
  if (lots.length === 0 || pendingDelete.value) return;
  batchDeleteOpen.value = false;
  startPendingDelete({
    kind: "batch",
    label: t("stockSearch.deleteBatchLabel", { count: lots.length, qty: batchDeleteTotalQty.value }),
    items: lots.map((l) => ({ lotId: l.lotId, label: partLabel(l) })),
  });
}

// Row mode: qty dialog → second confirm dialog → countdown.
const rowDeleteLot = ref<StockSearchLot | null>(null);
const rowDeleteQty = ref<number | null>(null);
const rowDeleteConfirmOpen = ref(false);

function openRowDelete(lot: StockSearchLot) {
  if (pendingDelete.value) return;
  rowDeleteLot.value = lot;
  rowDeleteQty.value = lot.availableQty > 0 ? lot.availableQty : null;
}

function gotoRowDeleteConfirm() {
  const lot = rowDeleteLot.value;
  const qty = rowDeleteQty.value;
  if (!lot || !qty || qty < 1 || qty > lot.availableQty) return;
  rowDeleteConfirmOpen.value = true;
}

function confirmRowDelete() {
  const lot = rowDeleteLot.value;
  const qty = rowDeleteQty.value;
  if (!lot || !qty || !rowDeleteConfirmOpen.value) return;
  rowDeleteConfirmOpen.value = false;
  const label = `${lot.wclItemNo ?? lot.partNo} −${qty}`;
  rowDeleteLot.value = null;
  rowDeleteQty.value = null;
  startPendingDelete({ kind: "row", label, items: [{ lotId: lot.lotId, qty, label }] });
}

async function saveLotEdit(fields: Partial<Record<"dateCode" | "coo" | "cow" | "drawingNo", string | null>>) {
  const lots = editLots.value;
  if (!lots || Object.keys(fields).length === 0) {
    editLots.value = null;
    return;
  }
  savingEdit.value = true;
  error.value = "";
  // The modal edits in the label format; inventory_lots stores canonical YYWW.
  const payload: Record<string, string | null> = { ...fields };
  if (fields.dateCode !== undefined) {
    payload.dateCode = toCanonicalDateCode(fields.dateCode, dcFormat.format.value);
  }
  const failed: string[] = [];
  for (const lot of lots) {
    try {
      await flow.updateInventoryLot(lot.id, payload);
    } catch (e: any) {
      failed.push(`${lot.wclItemNo ?? lot.partNo}: ${e?.message ?? String(e)}`);
    }
  }
  savingEdit.value = false;
  editLots.value = null;
  if (failed.length > 0) error.value = failed.join("; ");
  await search();
}

// --- filter dropdown options (from /stock-search/options) ---

const brandOptions = computed<SearchableSelectOption[]>(() =>
  (options.value?.brands ?? []).map((b) => ({ value: b, label: b }))
);
// Combined location dropdown: one option per org_info (org, sub-inventory)
// pair, grouped by org (org_info.office_code label, falling back to the org
// id). The value is the exact "orgId:code" pair — the same sub-inventory
// code can exist in several orgs, and the backend matches pairs, not the
// code alone. The backend already limits locations to the caller's
// user_profiles sub-inventory scope.
const locationOptions = computed<SearchableSelectOption[]>(() => {
  const out: SearchableSelectOption[] = [];
  for (const l of options.value?.locations ?? []) {
    if (l.orgId === null || !l.subInventoryCode) continue;
    const orgLabel = l.officeCode ?? String(l.orgId);
    const display = l.label ?? (l.description ? `${orgLabel} / ${l.subInventoryCode} — ${l.description}` : `${orgLabel} / ${l.subInventoryCode}`);
    out.push({
      value: `${l.orgId}:${l.subInventoryCode}`,
      label: display,
      group: orgLabel,
    });
  }
  return out;
});
const shelfOptions = computed<SearchableSelectOption[]>(() =>
  (options.value?.shelves ?? []).map((s) => {
    const name = formatShelf(s.code, s.displayName);
    return { value: s.code, label: s.zone ? `${name} — ${s.zone}` : name };
  })
);

// --- group-by (lots table): none / brand / shelf / zone ----------------------

type GroupBy = "none" | "brand" | "shelf" | "zone";
const GROUP_BY_STORAGE_KEY = "admin-group:stock-search";
const groupBy = ref<GroupBy>("none");

const groupByOptions = computed<SearchableSelectOption[]>(() => [
  { value: "none", label: t("stockSearch.groupNone") },
  { value: "brand", label: t("stockSearch.groupBrand") },
  { value: "shelf", label: t("stockSearch.groupShelf") },
  { value: "zone", label: t("stockSearch.groupZone") },
]);

if (typeof localStorage !== "undefined") {
  const stored = localStorage.getItem(GROUP_BY_STORAGE_KEY);
  if (stored === "none" || stored === "brand" || stored === "shelf" || stored === "zone") {
    groupBy.value = stored;
  }
  watch(groupBy, (v) => {
    try {
      localStorage.setItem(GROUP_BY_STORAGE_KEY, v);
    } catch {
      // Storage unavailable — grouping still works.
    }
  });
}

interface LotGroup {
  key: string;
  label: string;
  lots: StockSearchLot[];
}

const lotGroups = computed<LotGroup[]>(() => {
  if (groupBy.value === "none") return [];
  const keyOf = (l: StockSearchLot) =>
    groupBy.value === "brand" ? l.brand : groupBy.value === "shelf" ? (l.shelfCode ?? "") : (l.zone ?? "");
  const labelOf = (key: string, lots: StockSearchLot[]) =>
    groupBy.value === "shelf" ? formatShelf(key, lots[0]?.shelfDisplayName) : key;
  const buckets = new Map<string, StockSearchLot[]>();
  for (const l of result.value?.lots ?? []) {
    const k = keyOf(l);
    const arr = buckets.get(k);
    if (arr) arr.push(l);
    else buckets.set(k, [l]);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base'  }))
    .map(([key, lots]) => ({ key, label: labelOf(key, lots), lots }));
});

// --- tables -------------------------------------------------------------------

const lotsColumnDefs = computed<AdminColumnDef<StockSearchLot>[]>(() => [
  {
    key: "partNo",
    label: t("stockSearch.partNo"),
    accessor: (l) => l.wclItemNo ?? l.partNo,
    size: 150,
  },
  {
    key: "description",
    label: t("stockSearch.description"),
    accessor: (l) => l.description ?? "",
    size: 200,
  },
  { key: "brand", label: t("stockSearch.brand"), size: 80 },
  {
    key: "dateCode",
    label: t("stockSearch.dateCode"),
    // Canonical — the accessor also drives client-side (grouped) sorting, and
    // canonical YYWW sorts chronologically. Display converts via the
    // #cell-dateCode slot; exportExcel converts for the sheet too.
    accessor: (l) => l.dateCode ?? "",
    size: 100,
  },
  {
    key: "lotCode",
    label: t("stockSearch.lotCode"),
    accessor: (l) => l.lotCode ?? "",
    size: 110,
  },
  {
    key: "drawingNo",
    label: t("stockSearch.drawingNo"),
    accessor: (l) => l.drawingNo ?? "",
    size: 110,
  },
  {
    key: "coo",
    label: t("stockSearch.coo"),
    accessor: (l) => l.coo ?? "",
    size: 110,
  },
  {
    key: "cow",
    label: t("stockSearch.cow"),
    accessor: (l) => l.cow ?? "",
    size: 110,
  },
  {
    key: "shelfCode",
    label: t("stockSearch.shelf"),
    accessor: (l) => formatShelf(l.shelfCode, l.shelfDisplayName),
    size: 90,
  },
  {
    key: "zone",
    label: t("stockSearch.zone"),
    accessor: (l) => l.zone ?? "",
    size: 70,
  },
  {
    key: "boxId",
    label: t("stockSearch.box"),
    accessor: (l) => l.boxId ?? "",
    size: 100,
  },
  {
    key: "orgSubInventory",
    label: t("stockSearch.orgSubInventory"),
    accessor: (l) => `${l.officeCode ?? l.orgId ?? "—"} / ${l.subInventoryCode ?? "—"}`,
    size: 130,
  },
  { key: "totalQty", label: t("stockSearch.totalQty"), size: 90 },
  { key: "allocatedQty", label: t("stockSearch.allocatedQty"), size: 100 },
  { key: "availableQty", label: t("stockSearch.availableQty"), size: 100 },
]);

const {
  table: lotsTable,
  sorting: lotsSorting,
  pagination: lotsPagination,
  resetColumnState: resetLotsColumns,
} = useAdminTable({
  tableId: "stock-search-lots",
  columns: lotsColumnDefs,
  rows: lotsRows,
  getRowId: (l) => l.lotId,
  server: { total: lotsTotal },
});

// Grouped mode: one DataTable per group, lazily created and cached by group
// key (same idiom as receiving detail). syncKey shares sort/column state
// across all group tables and with the ungrouped lots table. Groups render
// all their rows (no Pager), so pageSize stays large.
type GroupTable = ReturnType<typeof useAdminTable<StockSearchLot>>;
const groupTables = new Map<string, GroupTable>();

function tableForGroup(key: string): GroupTable {
  let inst = groupTables.get(key);
  if (!inst) {
    inst = useAdminTable<StockSearchLot>({
      tableId: "stock-search-lots",
      syncKey: "stock-search-lots",
      columns: lotsColumnDefs,
      rows: computed(() => lotGroups.value.find((g) => g.key === key)?.lots ?? []),
      getRowId: (l) => l.lotId,
      defaultPageSize: 1000,
    });
    groupTables.set(key, inst);
  }
  return inst;
}

// Pager uses a 1-based page; the table uses a 0-based pageIndex.
const lotsPage = computed({
  get: () => lotsPagination.value.pageIndex + 1,
  set: (v: number) => {
    lotsPagination.value = { ...lotsPagination.value, pageIndex: v - 1 };
  },
});
const lotsPageSize = computed({
  get: () => lotsPagination.value.pageSize,
  set: (v: number) => {
    lotsPagination.value = { pageIndex: 0, pageSize: v };
  },
});

async function loadOptions() {
  try {
    options.value = await flow.stockSearchOptions();
  } catch {
    options.value = null;
  }
}

// Summary header totals — follows the current search filters ({} = overall).
async function loadSummary(params: StockSearchParams = {}) {
  try {
    summary.value = await flow.stockSearchSummary(params);
  } catch {
    summary.value = null;
  }
}

function currentFilters(): StockSearchParams {
  return {
    brand: brand.value.length ? brand.value : undefined,
    location: location.value.length ? location.value : undefined,
    shelfCode: shelfCode.value.length ? shelfCode.value : undefined,
    partNo: partNo.value.trim() || undefined,
    drawingNo: drawingNo.value.trim() || undefined,
    dateCodeFrom: dcFromCode.value || undefined,
    dateCodeTo: dcToCode.value || undefined,
  };
}

// Sort params for the paged endpoint from the shared table sorting state.
function sortParams(): { sort?: string; dir?: "asc" | "desc" } {
  const sort = lotsSorting.value[0];
  return sort ? { sort: sort.id, dir: sort.desc ? "desc" : "asc" } : {};
}

// Refetch the current server page with the current filters/sort. No-op
// outside ungrouped mode (the sorting/page state is shared with the
// client-side group tables).
async function reloadPage() {
  if (!searched.value || groupBy.value !== "none") return;
  const res = await flow.stockSearchPage({
    ...currentFilters(),
    page: lotsPage.value,
    pageSize: lotsPagination.value.pageSize,
    ...sortParams(),
  });
  lotsRows.value = res.rows;
  lotsTotal.value = res.total;
}

watch([lotsPage, lotsPageSize], reloadPage);
watch(lotsSorting, () => {
  if (!searched.value || groupBy.value !== "none") return;
  if (lotsPage.value !== 1) lotsPage.value = 1; // the page watcher refetches
  else reloadPage();
});
// Mode switch refetches in the right mode (server-paged vs full client-side).
watch(groupBy, () => {
  if (searched.value) search();
});

async function search() {
  loading.value = true;
  error.value = "";
  try {
    const filters = currentFilters();
    if (groupBy.value === "none") {
      result.value = null;
      await loadSummary(filters);
      searched.value = true;
      // Reset to page 1 — the page watcher refetches; when already on page 1,
      // fetch directly.
      if (lotsPage.value !== 1) lotsPage.value = 1;
      else await reloadPage();
    } else {
      const [res] = await Promise.all([flow.stockSearch(filters), loadSummary(filters)]);
      result.value = res;
      searched.value = true;
    }
    // Stock may have changed — refresh the dropdown option sets too.
    loadOptions();
    // Fresh result set: drop any stale row selection.
    selected.value = new Set();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

// Export ALL lots matching the current filters (ignoring paging/grouping) as
// .xlsx — same columns and labels as the lots table. Group mode reuses the
// full fetch already in `result`; server mode does a full fetch at export
// time.
async function exportExcel() {
  if (!searched.value) return;
  const lots = groupBy.value !== "none" ? (result.value?.lots ?? []) : (await flow.stockSearch(currentFilters())).lots;
  if (!lots.length) return;
  const XLSX = await import("xlsx");
  const cols = lotsColumnDefs.value;
  const aoa = [
    cols.map((c) => c.label),
    ...lots.map((l) =>
      cols.map((c) => {
        const v = c.accessor ? c.accessor(l) : (((l as Record<string, unknown>)[c.key] as string | number | null) ?? "");
        // The sheet is an operator deliverable — date codes render in the
        // label format, like the on-screen column.
        return c.key === "dateCode" ? (dcFormat.toDisplay(l.brand, String(v) || null) ?? "") : v;
      })
    ),
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, t("stockSearch.lots"));
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  XLSX.writeFile(wb, `stock-search-${stamp}.xlsx`);
}

onMounted(() => {
  loadOptions();
  loadSummary();
});

// UAT inventory wipe (spec 2026-11-13-uat-inventory-tools-design.md) — the
// danger button always renders for admins; the type-"DELETE" confirm dialog
// below is the safeguard. Must be removed before a production release.
const wipeOpen = ref(false);
const wipeConfirmWord = ref("");
const wipeWorking = ref(false);
const wipeError = ref("");
const wipeMessage = ref("");
const WIPE_WORD = "DELETE";

async function runInventoryWipe() {
  wipeWorking.value = true;
  wipeError.value = "";
  try {
    const res = await flow.uatInventoryWipe();
    wipeMessage.value = t("stockSearch.wipeDone", { count: res.deletedLots });
    wipeOpen.value = false;
    wipeConfirmWord.value = "";
    searched.value = false;
    await loadSummary();
  } catch (e: any) {
    wipeError.value = e?.message ?? String(e);
  } finally {
    wipeWorking.value = false;
  }
}

// Re-run the current search when stock levels change elsewhere. No-op until
// the user has searched at least once.
const {
  pending: changePending,
  justUpdated: changeUpdated,
  refreshNow,
  dismiss,
} = useChangeNotice(["allocation.computed", "put_away_task.completed"], async () => {
  if (searched.value) await search();
  else await loadSummary();
});
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ $t("stockSearch.title") }}</h1>
      <button class="btn btn-danger wipe-btn" @click="wipeOpen = true">
        {{ $t("stockSearch.wipe") }}
      </button>
    </div>

    <div v-if="wipeMessage" class="success-banner">
      <button class="banner-close" @click="wipeMessage = ''">&times;</button>
      <span>{{ wipeMessage }}</span>
    </div>

    <div v-if="wipeOpen" class="overlay" @click.self="wipeOpen = false">
      <div class="dialog" role="dialog" :aria-label="$t('stockSearch.wipeConfirmTitle')">
        <h2>{{ $t("stockSearch.wipeConfirmTitle") }}</h2>
        <p>{{ $t("stockSearch.wipeConfirmMessage") }}</p>
        <div v-if="wipeError" class="error-banner">{{ wipeError }}</div>
        <label class="form-row">
          <span>{{ $t("stockSearch.wipeConfirmPrompt", { word: WIPE_WORD }) }}</span>
          <input v-model="wipeConfirmWord" autocomplete="off" />
        </label>
        <div class="dialog-actions">
          <button class="btn" :disabled="wipeWorking" @click="wipeOpen = false">
            {{ $t("admin.common.cancel") }}
          </button>
          <button
            class="btn btn-danger"
            :disabled="wipeWorking || wipeConfirmWord !== WIPE_WORD"
            @click="runInventoryWipe"
          >
            {{ wipeWorking ? $t("admin.common.loading") : $t("stockSearch.wipeConfirmButton") }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="summary" class="summary">
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryItems") }}</span>
        <span class="summary-value">{{ summary.partCount.toLocaleString() }}</span>
      </div>
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryOnHandQty") }}</span>
        <span class="summary-value">{{ summary.totalQty.toLocaleString() }}</span>
      </div>
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryAllocatedQty") }}</span>
        <span class="summary-value">{{ summary.allocatedQty.toLocaleString() }}</span>
      </div>
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryAvailableQty") }}</span>
        <span class="summary-value">{{ summary.availableQty.toLocaleString() }}</span>
      </div>
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryOutdatedItems", { years: summary.outdatedYears }) }}</span>
        <span class="summary-value">{{ summary.outdatedPartCount.toLocaleString() }}</span>
        <span class="summary-note">{{
          $t("stockSearch.summaryOutdatedNote", {
            lots: summary.outdatedLotCount.toLocaleString(),
            qty: summary.outdatedQty.toLocaleString(),
          })
        }}</span>
      </div>
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryLots") }}</span>
        <span class="summary-value">{{ summary.lotCount.toLocaleString() }}</span>
      </div>
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryShelves") }}</span>
        <span class="summary-value">{{ summary.shelfCount.toLocaleString() }}</span>
      </div>
      <div class="summary-card">
        <span class="summary-label">{{ $t("stockSearch.summaryLastUpdate") }}</span>
        <span class="summary-value summary-date">{{ formatDateTime(summary.lastUpdateDate) }}</span>
      </div>
    </div>

    <div class="filters">
      <SearchableSelect
        v-model="brand"
        :options="brandOptions"
        :all-label="$t('stockSearch.allBrands')"
        :aria-label="$t('stockSearch.brand')"
        class="filter-item"
      />
      <SearchableSelect
        v-model="location"
        :options="locationOptions"
        :all-label="$t('stockSearch.allLocations')"
        :aria-label="$t('stockSearch.location')"
        class="filter-item"
      />
      <SearchableSelect
        v-model="shelfCode"
        :options="shelfOptions"
        :all-label="$t('stockSearch.allShelves')"
        :aria-label="$t('stockSearch.shelf')"
        class="filter-item"
      />
      <input
        v-model="partNo"
        :placeholder="$t('stockSearch.partNoPlaceholder')"
        @keyup.enter="search"
      />
      <input
        v-model="drawingNo"
        :placeholder="$t('stockSearch.drawingNoPlaceholder')"
        @keyup.enter="search"
      />
      <label class="dc-filter">
        {{ $t("stockSearch.dateCodeFrom") }}
        <input v-model="dcFrom" type="date" />
        <span v-if="dcFromCode" class="muted">{{ dcFromCode }}</span>
      </label>
      <label class="dc-filter">
        {{ $t("stockSearch.dateCodeTo") }}
        <input v-model="dcTo" type="date" />
        <span v-if="dcToCode" class="muted">{{ dcToCode }}</span>
      </label>
      <button v-if="dcActive" class="btn btn-small" @click="dcFrom = ''; dcTo = ''">
        {{ $t("stockSearch.dateCodeClear") }}
      </button>
      <SearchableSelect
        v-model="groupBy"
        :options="groupByOptions"
        :all-label="$t('stockSearch.groupBy')"
        :aria-label="$t('stockSearch.groupBy')"
        :multiple="false"
        :show-all="false"
      />
      <button class="btn btn-primary" :disabled="loading" @click="search">
        {{ $t("admin.common.search") }}
      </button>
      <button class="btn" :disabled="loading || !searched" @click="exportExcel">
        {{ $t("stockSearch.exportExcel") }}
      </button>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <ChangeNotice :pending="changePending" :just-updated="changeUpdated" @refresh="refreshNow" @dismiss="dismiss" />
    <div v-if="loading" class="loading">{{ $t("admin.common.loading") }}</div>
    <p v-else-if="!searched" class="muted">{{ $t("stockSearch.hint") }}</p>

    <template v-else-if="searched">
      <h2 v-if="groupBy !== 'none'" class="section-title">{{ $t("stockSearch.lots") }}</h2>
      <div v-if="selected.size > 0" class="batch-bar">
        <span>{{ $t("admin.pages.receiving.selectedCount", { count: selected.size }) }}</span>
        <button class="btn btn-small btn-primary" @click="openBatchLotEdit">
          {{ $t("admin.pages.receiving.batchEdit") }}
        </button>
        <button class="btn btn-small btn-primary" @click="openBatchMoveShelf">
          {{ $t("stockSearch.moveShelf") }}
        </button>
        <button
          class="btn btn-small btn-danger"
          :disabled="pendingDelete !== null || deletableSelectedLots.length === 0"
          :title="
            deletableSelectedLots.length === 0 ? $t('stockSearch.deleteNone') : undefined
          "
          @click="openBatchDelete"
        >
          {{ $t("stockSearch.deleteStock") }}
        </button>
        <button class="btn btn-small" @click="selected = new Set()">
          {{ $t("admin.pages.receiving.clearSelection") }}
        </button>
      </div>
      <template v-if="groupBy === 'none'">
        <DataTable
          :table="lotsTable"
          v-model:selected="selected"
          selectable
          :empty-text="$t('stockSearch.noLots')"
          :on-reset-columns="resetLotsColumns"
        >
          <template #cell-partNo="{ row }">
            <span class="part-cell">
              {{ row.wclItemNo ?? row.partNo }}
              <button class="btn-icon" :title="$t('lotHistory.open')" @click="openLotHistory(row)">🕒</button>
              <button class="btn-icon" :title="$t('admin.pages.receiving.editDetail')" @click="openLotEdit(row)">✏️</button>
              <button class="btn-icon" :title="$t('stockSearch.splitShelf')" @click="openSplitShelf(row)">✂️</button>
              <button
                class="btn-icon"
                :title="$t('stockSearch.deleteStock')"
                :disabled="pendingDelete !== null || row.availableQty === 0"
                @click="openRowDelete(row)"
              >🗑️</button>
            </span>
          </template>
          <template #cell-description="{ row }">
            <span class="wrap">{{ row.description ?? "—" }}</span>
          </template>
          <template #cell-dateCode="{ row }">
            {{ dcFormat.toDisplay(row.brand, row.dateCode) ?? "—" }}
          </template>
        </DataTable>
        <Pager v-model:page="lotsPage" v-model:page-size="lotsPageSize" :total="lotsTotal" />
      </template>
      <template v-else>
        <template v-for="g in lotGroups" :key="g.key">
          <h3 class="group-title">
            {{ g.label || "—" }}
            <span class="muted">— {{ $t("stockSearch.lotsCount", { count: g.lots.length }) }}</span>
          </h3>
          <DataTable
            :table="tableForGroup(g.key).table"
            v-model:selected="selected"
            selectable
            sync-scroll-key="stock-search-lots"
            :empty-text="$t('stockSearch.noLots')"
            :on-reset-columns="tableForGroup(g.key).resetColumnState"
          >
            <template #cell-partNo="{ row }">
              <span class="part-cell">
                {{ row.wclItemNo ?? row.partNo }}
                <button class="btn-icon" :title="$t('lotHistory.open')" @click="openLotHistory(row)">🕒</button>
                <button class="btn-icon" :title="$t('admin.pages.receiving.editDetail')" @click="openLotEdit(row)">✏️</button>
                <button class="btn-icon" :title="$t('stockSearch.splitShelf')" @click="openSplitShelf(row)">✂️</button>
                <button
                  class="btn-icon"
                  :title="$t('stockSearch.deleteStock')"
                  :disabled="pendingDelete !== null || row.availableQty === 0"
                  @click="openRowDelete(row)"
                >🗑️</button>
              </span>
            </template>
            <template #cell-description="{ row }">
              <span class="wrap">{{ row.description ?? "—" }}</span>
            </template>
            <template #cell-dateCode="{ row }">
              {{ dcFormat.toDisplay(row.brand, row.dateCode) ?? "—" }}
            </template>
          </DataTable>
        </template>
        <p v-if="lotGroups.length === 0" class="muted">{{ $t("stockSearch.noLots") }}</p>
      </template>
    </template>

    <StockSearchLotHistoryModal :open="historyOpen" :lot-id="historyLotId" @close="historyOpen = false" />

    <ReceivingItemEditModal
      v-if="editLots"
      :items="editLots"
      :saving="savingEdit"
      with-drawing-no
      :with-lot-code="false"
      :with-ctn-no="false"
      @save="saveLotEdit"
      @close="editLots = null"
    />

    <!-- Whole-lot shelf move (batch selection) -->
    <div v-if="moveOpen" class="overlay" @click.self="moveOpen = false">
      <div class="dialog" role="dialog" :aria-label="$t('stockSearch.moveShelfTitle')">
        <h2>{{ $t("stockSearch.moveShelfTitle") }}</h2>
        <p class="muted">{{ $t("stockSearch.moveShelfDesc", { count: selected.size }) }}</p>
        <label class="form-row">
          <span>{{ $t("stockSearch.moveShelfTarget") }}</span>
          <SearchableSelect
            v-model="moveTargetShelf"
            :options="shelfOptions"
            :aria-label="$t('stockSearch.moveShelfTarget')"
            :multiple="false"
            :show-all="false"
          />
        </label>
        <div class="dialog-actions">
          <button class="btn" :disabled="moveWorking" @click="moveOpen = false">
            {{ $t("admin.common.cancel") }}
          </button>
          <button class="btn btn-primary" :disabled="moveWorking || !moveTargetShelf" @click="confirmMoveShelf">
            {{ moveWorking ? $t("admin.common.loading") : $t("stockSearch.moveShelf") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Split-shelf: move a partial unallocated qty of one lot -->
    <div v-if="splitLot" class="overlay" @click.self="splitLot = null">
      <div class="dialog" role="dialog" :aria-label="$t('stockSearch.splitShelfTitle')">
        <h2>{{ $t("stockSearch.splitShelfTitle") }}</h2>
        <div class="split-summary">
          <div>{{ splitLot.wclItemNo ?? splitLot.partNo }}</div>
          <div class="muted">
            {{ $t("stockSearch.splitShelfCurrentShelf") }}:
            {{ formatShelf(splitLot.shelfCode, splitLot.shelfDisplayName) || "—" }}
          </div>
        </div>
        <label class="form-row">
          <span>{{ $t("stockSearch.splitShelfQty") }}</span>
          <input v-model.number="splitQty" type="number" min="1" :max="splitLot.availableQty" />
        </label>
        <p class="muted">
          {{ $t("stockSearch.splitShelfMax", { max: splitLot.availableQty, allocated: splitLot.allocatedQty }) }}
        </p>
        <label class="form-row">
          <span>{{ $t("stockSearch.splitShelfTarget") }}</span>
          <SearchableSelect
            v-model="splitTargetShelf"
            :options="shelfOptions"
            :aria-label="$t('stockSearch.splitShelfTarget')"
            :multiple="false"
            :show-all="false"
          />
        </label>
        <div class="dialog-actions">
          <button class="btn" :disabled="splitWorking" @click="splitLot = null">
            {{ $t("admin.common.cancel") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="splitWorking || !splitTargetShelf || !splitQty || splitQty < 1 || splitQty > splitLot.availableQty"
            @click="confirmSplitShelf"
          >
            {{ splitWorking ? $t("admin.common.loading") : $t("stockSearch.splitShelf") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Delete stock, batch mode: whole-lot confirm (allocated lots blocked) -->
    <div v-if="batchDeleteOpen" class="overlay" @click.self="batchDeleteOpen = false">
      <div class="dialog" role="dialog" :aria-label="$t('stockSearch.deleteBatchTitle')">
        <h2>{{ $t("stockSearch.deleteBatchTitle") }}</h2>
        <p class="muted">{{ $t("stockSearch.deleteBatchDesc", { count: deletableSelectedLots.length, qty: batchDeleteTotalQty }) }}</p>
        <ul class="delete-lot-list">
          <li v-for="l in selectedLots" :key="l.lotId">
            {{ partLabel(l) }}
            <span v-if="l.allocatedQty > 0" class="muted">
              — {{ $t("stockSearch.deleteBlockedLot", { qty: l.allocatedQty }) }}
            </span>
          </li>
        </ul>
        <p v-if="blockedSelectedLots.length > 0" class="muted">
          {{ $t("stockSearch.deleteBlockedNote", { count: blockedSelectedLots.length }) }}
        </p>
        <p class="muted">{{ $t("stockSearch.deleteUndoHint") }}</p>
        <div class="dialog-actions">
          <button class="btn" @click="batchDeleteOpen = false">{{ $t("admin.common.cancel") }}</button>
          <button
            class="btn btn-danger"
            :disabled="deletableSelectedLots.length === 0"
            @click="confirmBatchDelete"
          >
            {{ $t("stockSearch.deleteConfirmButton") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Delete stock, row mode step 1: qty to deduct -->
    <div v-if="rowDeleteLot" class="overlay" @click.self="rowDeleteLot = null">
      <div class="dialog" role="dialog" :aria-label="$t('stockSearch.deleteRowTitle')">
        <h2>{{ $t("stockSearch.deleteRowTitle") }}</h2>
        <div class="split-summary">
          <div>{{ rowDeleteLot.wclItemNo ?? rowDeleteLot.partNo }}</div>
          <div class="muted">
            {{ $t("stockSearch.splitShelfCurrentShelf") }}:
            {{ formatShelf(rowDeleteLot.shelfCode, rowDeleteLot.shelfDisplayName) || "—" }}
          </div>
        </div>
        <label class="form-row">
          <span>{{ $t("stockSearch.deleteQtyLabel") }}</span>
          <input v-model.number="rowDeleteQty" type="number" min="1" :max="rowDeleteLot.availableQty" />
        </label>
        <p class="muted">
          {{ $t("stockSearch.deleteQtyHint", { max: rowDeleteLot.availableQty, allocated: rowDeleteLot.allocatedQty }) }}
        </p>
        <div class="dialog-actions">
          <button class="btn" @click="rowDeleteLot = null">{{ $t("admin.common.cancel") }}</button>
          <button
            class="btn btn-danger"
            :disabled="!rowDeleteQty || rowDeleteQty < 1 || rowDeleteQty > rowDeleteLot.availableQty"
            @click="gotoRowDeleteConfirm"
          >
            {{ $t("stockSearch.deleteStock") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Delete stock, row mode step 2: double confirm -->
    <div v-if="rowDeleteConfirmOpen" class="overlay">
      <div class="dialog" role="dialog" :aria-label="$t('stockSearch.deleteConfirmTitle')">
        <h2>{{ $t("stockSearch.deleteConfirmTitle") }}</h2>
        <p>
          {{
            $t("stockSearch.deleteConfirmRow", {
              part: rowDeleteLot?.wclItemNo ?? rowDeleteLot?.partNo ?? "",
              qty: rowDeleteQty ?? 0,
              total: rowDeleteLot?.totalQty ?? 0,
            })
          }}
        </p>
        <p class="muted">{{ $t("stockSearch.deleteUndoHint") }}</p>
        <div class="dialog-actions">
          <button class="btn" @click="rowDeleteConfirmOpen = false">{{ $t("admin.common.cancel") }}</button>
          <button class="btn btn-danger" @click="confirmRowDelete">{{ $t("stockSearch.deleteConfirmButton") }}</button>
        </div>
      </div>
    </div>

    <!-- 10 s undo toast — the countdown commit; undo just cancels -->
    <div v-if="pendingDelete" class="undo-toast" role="status">
      <span>{{ $t("stockSearch.deleteUndoToast", { seconds: pendingSeconds, desc: pendingDelete.label }) }}</span>
      <button class="btn btn-small" @click="cancelPendingDelete">{{ $t("stockSearch.deleteUndoButton") }}</button>
    </div>
  </div>
</template>

<style scoped>
.summary {
  display: flex;
  flex-wrap: wrap;
  gap: 0.625rem;
  margin-bottom: 0.875rem;
}
.summary-card {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  padding: 0.5rem 0.875rem;
  border: 1px solid #d9e2ec;
  border-radius: 0.375rem;
  background: #f8fafc;
  min-width: 6.875rem;
}
.summary-label {
  font-size: 0.6875rem;
  color: #7b8794;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.summary-value {
  font-size: 1.125rem;
  font-weight: 600;
  color: #243b53;
}
.summary-date {
  font-size: 0.8125rem;
  font-weight: 500;
  align-self: flex-end;
  margin-top: auto;
}
.summary-note {
  font-size: 0.6875rem;
  color: #7b8794;
}
.dc-filter {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.8125rem;
  color: #52606d;
}
.dc-filter input[type="date"] {
  padding: 0.25rem 0.375rem;
  border: 1px solid #b6c2cd;
  border-radius: 0.25rem;
  font-size: 0.8125rem;
}
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 0.625rem;
  margin-bottom: 0.75rem;
}
.filters input {
  flex: 1;
  min-width: 10rem;
}
.filter-item {
  width: 11.875rem;
}
.filter-narrow {
  width: 7.5rem;
}
.section-title {
  font-size: 0.9375rem;
  margin: 1.125rem 0 0.5rem;
  color: #52606d;
}
.group-title {
  font-size: 0.875rem;
  margin: 0.875rem 0 0.25rem;
  color: #37424e;
}
.wrap {
  white-space: normal;
}
.part-cell {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
}
.batch-bar {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  margin: 0 0 0.5rem;
  padding: 0.375rem 0.75rem;
  border: 1px solid #d9e2ec;
  border-radius: 0.375rem;
  background: #f0f4f8;
  font-size: 0.8125rem;
  color: #37424e;
}
.btn-icon {
  border: none;
  background: none;
  cursor: pointer;
  padding: 0 0.125rem;
  font-size: 0.8125rem;
  line-height: 1;
  opacity: 0.7;
}
.btn-icon:hover {
  opacity: 1;
}
.split-summary {
  margin-bottom: 0.75rem;
  font-weight: 600;
}
.split-summary .muted {
  font-weight: 400;
  font-size: 0.8125rem;
}
.form-row {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin-bottom: 0.75rem;
  font-size: 0.875rem;
  color: #37424e;
}
.form-row input[type="number"] {
  padding: 0.375rem 0.5rem;
  border: 1px solid #b6c2cd;
  border-radius: 0.25rem;
  max-width: 10rem;
}
.dialog h2 {
  margin: 0 0 0.5rem;
  font-size: 1rem;
}
.dialog p {
  margin: 0 0 0.75rem;
}
.delete-lot-list {
  margin: 0 0 0.75rem;
  padding-left: 1.25rem;
  font-size: 0.8125rem;
  max-height: 15rem;
  overflow-y: auto;
}
.undo-toast {
  position: fixed;
  left: 50%;
  bottom: 1.25rem;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.625rem 1rem;
  border: 1px solid #f0b429;
  border-radius: 0.375rem;
  background: #fff9e6;
  color: #52606d;
  font-size: 0.875rem;
  box-shadow: 0 0.25rem 0.75rem rgba(36, 59, 83, 0.18);
  z-index: 60;
  max-width: min(90vw, 40rem);
}
</style>
