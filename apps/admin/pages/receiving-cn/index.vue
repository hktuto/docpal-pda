<script setup lang="ts">
import type { CnOrderRow, CnPendingRow } from "~/utils/flowApi";
import type { AdminColumnDef } from "~/composables/useAdminTable";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

// CN receiving orders (synced receiving_orders_cn rows), with uploads whose
// DocPal workflow is still running merged on top as non-clickable pending
// rows. Order rows drill into /receiving-cn/:batchNo.

type CnMergedRow = CnOrderRow | CnPendingRow;

// The completed-only view lives on its own route record
// (pages/completed-receiving-cn.vue renders this component; an alias would be
// rejected as "redundant navigation" between the two paths). completedOnly
// reads the actual route path
// (the default key interpolates the shared route record's path, so navigating
// between the two views would reuse the component and keep the old mode).
definePageMeta({ key: (route) => route.path });
const completedOnly = useRoute().path === "/completed-receiving-cn";

const flow = useFlowApi();
const { t, locale } = useI18n();
const rows = ref<CnMergedRow[]>([]);
const loading = ref(false);
const error = ref("");
const search = ref("");
const status = ref<string[]>([]);

// Order statuses (scanning renders inline via cnOrderStatusLabel). Fully-done
// `clear` lives behind the "include completed" checkbox: unchecked, the
// dropdown only offers the in-flight statuses and an empty filter means "not
// completed yet" (sent as an explicit any-of list); checking it adds `clear`
// to the dropdown and empty = everything. Upload placeholder rows (no order
// status) follow the in-flight statuses server-side: visible whenever the
// filter is empty or overlaps pending/scanning/in_hand, hidden only by an
// all-terminal filter (e.g. completed-only [clear]).
const STATUSES = ["pending", "scanning", "in_hand", "clear"];
const COMPLETED_STATUSES = ["clear"];
const ACTIVE_STATUSES = STATUSES.filter((s) => !COMPLETED_STATUSES.includes(s));
const includeCompleted = ref(false);

const statusOptions = computed<SearchableSelectOption[]>(() =>
  (completedOnly ? COMPLETED_STATUSES : includeCompleted.value ? STATUSES : ACTIVE_STATUSES).map((s) => ({
    value: s,
    label: cnOrderStatusLabel(s, t, locale.value),
  }))
);

const anyVerifyPending = computed(() => rows.value.some((r) => r.kind === "order" && r.verifyPending));

const columnDefs = computed<AdminColumnDef<CnMergedRow>[]>(() => [
  { key: "batchNo", label: t("admin.pages.receivingCn.batchNo"), size: 160 },
  { key: "invoiceNo", label: t("admin.pages.receivingCn.invoiceNo"), size: 160 },
  { key: "supplier", label: t("admin.pages.receivingCn.supplier"), size: 140 },
  {
    key: "deliveryDate",
    label: t("admin.pages.receivingCn.deliveryDate"),
    accessor: (r) => (r.kind === "order" ? r.deliveryDate : null),
    size: 120,
  },
  { key: "status", label: t("admin.pages.receivingCn.status"), size: 130 },
  { key: "putAwayStatus", label: t("admin.pages.receivingCn.putAwayStatus"), size: 110 },
  { key: "createdDate", label: t("admin.fields.createdDate"), size: 170 },
]);

// Server mode: paging is driven by query-param reloads. `total` counts order
// rows only — pending rows are merged in extra.
const total = ref(0);

const { table, pagination, resetColumnState } = useAdminTable({
  tableId: "receiving-cn-orders",
  columns: columnDefs,
  rows,
  getRowId: (r) => (r.kind === "order" ? `o:${r.batchNo}` : `p:${r.id}`),
  server: { total },
  defaultPageSize: 50,
});

// Pager uses a 1-based page; the table uses a 0-based pageIndex.
const page = computed({
  get: () => pagination.value.pageIndex + 1,
  set: (v: number) => {
    pagination.value = { ...pagination.value, pageIndex: v - 1 };
  },
});
const pageSize = computed({
  get: () => pagination.value.pageSize,
  set: (v: number) => {
    pagination.value = { pageIndex: 0, pageSize: v };
  },
});

// URL query params keep search/pagination across navigation.
useUrlQueryState({
  status: {
    state: status,
    defaultValue: [] as string[],
    parse: (raw) => raw.split(",").map((s) => s.trim()).filter(Boolean),
    serialize: (v: string[]) => v.join(","),
  },
  includeCompleted: {
    state: includeCompleted,
    defaultValue: false,
    parse: (raw) => raw === "1",
    serialize: (v: boolean) => (v ? "1" : ""),
  },
  search: { state: search, defaultValue: "" },
  page: { state: page, defaultValue: 1, parse: parsePositiveInt(1) },
  pageSize: { state: pageSize, defaultValue: 50, parse: parsePositiveInt(50) },
});

// Stale-response guard (audit 2026-11-03 #11) — background polls and manual
// loads interleave; only the newest response may land.
let loadSeq = 0;

async function load(opts: { background?: boolean } = {}) {
  // Background refresh (polls, SSE, manual refresh with data on screen):
  // keep showing the current rows — no loading flash. The placeholder only
  // appears on the very first load.
  const seq = ++loadSeq;
  const background = opts.background ?? rows.value.length > 0;
  if (!background) loading.value = true;
  loadInFlight = true;
  error.value = "";
  try {
    const res = await flow.listCnOrders({
      search: search.value.trim() || undefined,
      // Unchecked + empty selection still excludes completed statuses; the
      // completed-only alias page defaults empty to the completed statuses.
      // Placeholders are in-flight work server-side: visible unless the
      // filter is entirely terminal (the completed-only [clear] view).
      status: status.value.length
        ? status.value
        : completedOnly
          ? COMPLETED_STATUSES
          : includeCompleted.value
            ? undefined
            : ACTIVE_STATUSES,
      page: pagination.value.pageIndex + 1,
      pageSize: pagination.value.pageSize,
    });
    if (seq !== loadSeq) return;
    const next: CnMergedRow[] = [...res.pending, ...res.rows];
    // Skip the assignment (and the re-render) when nothing changed.
    if (res.total !== total.value || JSON.stringify(next) !== JSON.stringify(rows.value)) {
      rows.value = next;
      total.value = res.total;
    }
  } catch (e: any) {
    if (seq !== loadSeq) return;
    error.value = e.message;
  } finally {
    if (seq === loadSeq) {
      loadInFlight = false;
      if (!background) loading.value = false;
      syncPolling();
    }
  }
}

// While any upload is still waiting for its synced order (a pending row in
// `processing` — e.g. right after a pdf upload), poll the list every 10 s; the
// interval is cleared as soon as every workflow has its record back (or the
// page exits). Terminal failed/cancelled pending rows don't keep polling
// alive — they stay on the list until an admin removes them.
const POLL_INTERVAL_MS = 10_000;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let loadInFlight = false;

function syncPolling() {
  const hasPending = rows.value.some((r) => r.kind === "pending" && r.status === "processing");
  if (hasPending && !pollTimer) {
    pollTimer = setInterval(() => {
      if (!loadInFlight) load({ background: true });
    }, POLL_INTERVAL_MS);
  } else if (!hasPending && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

onBeforeUnmount(() => clearInterval(pollTimer));

watch(pagination, load);

// Search/filter changes reload from page 1 (300 ms debounce, same as the
// standard receiving list).
function resetPageAndLoad() {
  if (pagination.value.pageIndex !== 0) {
    pagination.value = { ...pagination.value, pageIndex: 0 };
  } else {
    load();
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(resetPageAndLoad, 300);
});

// Unchecking prunes any completed status left in the selection (the status
// watcher then reloads; otherwise reload directly).
watch(includeCompleted, (on) => {
  if (on || completedOnly) return;
  const pruned = status.value.filter((s) => !COMPLETED_STATUSES.includes(s));
  if (pruned.length !== status.value.length) status.value = pruned;
  else resetPageAndLoad();
});

watch(status, resetPageAndLoad);

onMounted(load);

// Reload when a workflow the cron tracks reaches a terminal state (SSE) —
// the completed upload flips from a pending row into an order row.
const {
  pending: changePending,
  justUpdated: changeUpdated,
  refreshNow,
  dismiss,
} = useChangeNotice(
  ["receiving_cn.completed", "receiving_cn.failed", "receiving_cn.cancelled", "receiving_cn.verify", "receiving_cn.scan_started", "receiving_cn.updated"],
  load
);

function orderStatusClass(s: string): string {
  return {
    pending: "chip chip-muted",
    scanning: "chip chip-processing",
    in_hand: "chip chip-info",
    clear: "chip chip-ok",
  }[s] ?? "chip";
}

// Pending-row chip by workflow status: the backend maps workflow_running →
// "processing" and passes failed/cancelled through verbatim.
function pendingStatusClass(s: string): string {
  return {
    processing: "chip chip-processing",
    failed: "chip chip-error",
    cancelled: "chip chip-muted",
  }[s] ?? "chip";
}

// "Remove" on a terminal failed/cancelled pending row — deletes the dead
// receiving_cn_workflows tracking row (409 workflow_not_removable otherwise).
const removingId = ref("");

async function removePending(row: CnMergedRow) {
  if (row.kind !== "pending") return;
  if (!confirm(t("admin.pages.receivingCn.removeConfirm", { batchNo: row.batchNo ?? row.filename ?? row.id }))) return;
  removingId.value = row.id;
  try {
    await flow.deleteCnWorkflow(row.id);
    await load();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    removingId.value = "";
  }
}

function putAwayStatusClass(s: string): string {
  return {
    pending: "chip chip-info",
    completed: "chip chip-ok",
  }[s] ?? "chip";
}
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ $t(completedOnly ? "admin.pages.receivingCn.completedTitle" : "admin.pages.receivingCn.title") }}</h1>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="load">{{ $t("admin.common.refresh") }}</button>
        <button v-if="!completedOnly" class="btn btn-primary" @click="navigateTo('/receiving-cn/new')">
          {{ $t("admin.pages.receivingCn.newUpload") }}
        </button>
      </div>
    </div>

    <div class="filters">
      <SearchableSelect
        v-model="status"
        :options="statusOptions"
        :all-label="$t('admin.common.allStatuses')"
        :aria-label="$t('admin.pages.receivingCn.status')"
      />
      <label v-if="!completedOnly" class="filter-check">
        <input v-model="includeCompleted" type="checkbox" />
        {{ $t("admin.common.includeCompleted") }}
      </label>
      <input v-model="search" :placeholder="$t('admin.pages.receivingCn.searchPlaceholder')" />
    </div>

    <p v-if="rows.some((r) => r.kind === 'pending' && r.status === 'processing')" class="hint-text">
      {{ $t("admin.pages.receivingCn.pendingHint") }}
    </p>
    <p v-if="rows.some((r) => r.kind === 'pending' && r.status === 'failed')" class="hint-text failed-hint">
      {{ $t("admin.pages.receivingCn.failedHint") }}
    </p>
    <p v-if="anyVerifyPending" class="hint-text verify-hint">
      {{ $t("admin.pages.receivingCn.verifyHint") }}
    </p>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <ChangeNotice :pending="changePending" :just-updated="changeUpdated" @refresh="refreshNow" @dismiss="dismiss" />
    <div v-if="loading" class="loading">{{ $t("admin.common.loading") }}</div>

    <DataTable
      v-else
      :table="table"
      :empty-text="$t('admin.pages.receivingCn.none')"
      :on-reset-columns="resetColumnState"
    >
      <template #cell-batchNo="{ row }">
        <span
          v-if="row.kind === 'order'"
          class="clickable"
          @click="navigateTo(`/receiving-cn/${encodeURIComponent(row.batchNo)}`)"
        >{{ row.batchNo }}</span>
        <span v-else class="pending-batch">{{ row.batchNo ?? row.filename ?? "—" }}</span>
      </template>
      <template #cell-invoiceNo="{ row }">
        <span :class="{ 'pending-text': row.kind === 'pending' }">{{ row.invoiceNo }}</span>
      </template>
      <template #cell-supplier="{ row }">
        <span :class="{ 'pending-text': row.kind === 'pending' }">{{ row.supplier || "—" }}</span>
      </template>
      <template #cell-deliveryDate="{ row }">
        <span :class="{ 'pending-text': row.kind === 'pending' }">
          {{ row.kind === "order" && row.deliveryDate ? formatDate(row.deliveryDate) : "—" }}
        </span>
      </template>
      <template #cell-status="{ row }">
        <template v-if="row.kind === 'pending'">
          <span :class="pendingStatusClass(row.status)">
            {{ $t(`admin.pages.receivingCn.statuses.${row.status}`) }}
          </span>
          <span v-if="row.status === 'failed' && row.error" class="pending-error" :title="row.error">
            {{ row.error }}
          </span>
          <button
            v-if="row.status === 'failed' || row.status === 'cancelled'"
            class="btn btn-small remove-btn"
            :disabled="removingId === row.id"
            @click="removePending(row)"
          >
            {{ $t("admin.pages.receivingCn.remove") }}
          </button>
        </template>
        <template v-else>
          <span :class="orderStatusClass(row.status)">{{ cnOrderStatusLabel(row.status, t, locale) }}</span>
          <span v-if="row.verifyPending" class="chip chip-verify">
            {{ $t("admin.pages.receivingCn.statuses.verifyPending") }}
          </span>
        </template>
      </template>
      <template #cell-putAwayStatus="{ row }">
        <span v-if="row.kind === 'pending'" class="pending-text">—</span>
        <span v-else-if="row.putAwayStatus" :class="putAwayStatusClass(row.putAwayStatus)">
          {{ $t(`status.putAway.${row.putAwayStatus}`) }}
        </span>
        <span v-else>—</span>
      </template>
      <template #cell-createdDate="{ row }">
        <span :class="{ 'pending-text': row.kind === 'pending' }">{{ formatDateTime(row.createdDate) }}</span>
      </template>
    </DataTable>
    <Pager v-model:page="page" v-model:page-size="pageSize" :total="total" />
  </div>
</template>

<style scoped>
.head-actions {
  display: flex;
  gap: 0.625rem;
}
.filters {
  display: flex;
  gap: 0.625rem;
  margin-bottom: 0.75rem;
}
.filters > input {
  flex: 1;
  max-width: 24rem;
}
.filter-check {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  white-space: nowrap;
  font-size: 0.875rem;
}
/* don't inherit the flex:1 the search input gets */
.filter-check input {
  flex: none;
}
.hint-text {
  margin: 0 0 0.5rem;
  font-size: 0.85rem;
  color: var(--muted, #666);
}
.clickable {
  cursor: pointer;
  color: #0b5cab;
}
.pending-batch,
.pending-text {
  color: #9aa5b1;
}
.chip {
  display: inline-block;
  padding: 0.125rem 0.5rem;
  border-radius: 999px;
  font-size: 0.75rem;
  white-space: nowrap;
}
.chip-info {
  background: #dbeafe;
  color: #1d4ed8;
}
.chip-ok {
  background: #dcfce7;
  color: #15803d;
}
.chip-muted {
  background: #e5e7eb;
  color: #52606d;
}
.chip-processing {
  background: #fef3c7;
  color: #b45309;
}
.chip-error {
  background: #fee2e2;
  color: #b91c1c;
}
.pending-error {
  display: block;
  max-width: 20rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.7rem;
  color: #b91c1c;
}
.remove-btn {
  display: block;
  margin-top: 0.125rem;
  padding: 0 0.375rem;
  font-size: 0.7rem;
  line-height: 1.4;
}
.chip-verify {
  background: #ede9fe;
  color: #6d28d9;
  margin-left: 0.25rem;
}
.verify-hint {
  color: #6d28d9;
}
.failed-hint {
  color: #b91c1c;
}
</style>
