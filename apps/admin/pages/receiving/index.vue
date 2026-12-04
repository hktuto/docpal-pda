<script setup lang="ts">
import type { ReceivingOrderRow } from "~/utils/flowApi";
import type { AdminColumnDef } from "~/composables/useAdminTable";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

// Alias route /completed-receiving: the same list in "completed only" mode —
// status locked to the completed statuses (empty selection = all completed),
// no "include completed" checkbox. Page key = the visited path (the default
// key interpolates the shared route record's path, so navigating between the
// two views would reuse the component and keep the old mode).
definePageMeta({ alias: ["/completed-receiving"], key: (route) => route.path });
const completedOnly = useRoute().path === "/completed-receiving";

const flow = useFlowApi();
const { t } = useI18n();
const rows = ref<ReceivingOrderRow[]>([]);
const loading = ref(false);
const error = ref("");
const status = ref<string[]>([]);
const search = ref("");
const selected = ref<Set<string>>(new Set());

const STATUSES = ["pending", "in_hand", "provisional_received", "clear"];
// Fully-done statuses live behind the "include completed" checkbox: unchecked,
// the dropdown only offers the in-flight statuses and an empty filter means
// "not completed yet" (sent as an explicit any-of list); checking it adds the
// completed statuses to the dropdown and empty = everything.
const COMPLETED_STATUSES = ["clear"];
const ACTIVE_STATUSES = STATUSES.filter((s) => !COMPLETED_STATUSES.includes(s));
const includeCompleted = ref(false);

const statusOptions = computed<SearchableSelectOption[]>(() =>
  (completedOnly ? COMPLETED_STATUSES : includeCompleted.value ? STATUSES : ACTIVE_STATUSES).map((s) => ({
    value: s,
    label: t(`status.receiving.${s}`),
  }))
);

// Unchecking prunes any completed status left in the selection (the status
// watcher then reloads; otherwise reload directly).
watch(includeCompleted, (on) => {
  if (on || completedOnly) return;
  const pruned = status.value.filter((s) => !COMPLETED_STATUSES.includes(s));
  if (pruned.length !== status.value.length) status.value = pruned;
  else resetPageAndLoad();
});

// accessors resolve the derived display values used for rendering (sorting is
// server-side — `sort`/`dir` query params keyed by the column key).
const columnDefs = computed<AdminColumnDef<ReceivingOrderRow>[]>(() => [
  {
    key: "batchNo",
    label: t("admin.pages.receiving.batchNo"),
    // Renders the configured display name (receivingOrderNameTemplate);
    // search above and sorting still use the raw batch_no / invoice fields.
    accessor: (r) => r.displayName ?? r.batchNo,
    size: 200,
  },
  { key: "status", label: t("admin.pages.receiving.status"), size: 160 },
  {
    key: "orgCode",
    label: t("admin.pages.receiving.org"),
    accessor: (r) => r.orgCode ?? String(r.orgId),
    size: 80,
  },
  {
    key: "supplier",
    label: t("admin.pages.receiving.supplier"),
    accessor: (r) => r.supplierName ?? r.supplierCode ?? "",
    size: 180,
  },
  {
    key: "deliveryDate",
    label: t("admin.pages.receiving.deliveryDate"),
    accessor: (r) => r.deliveryDate ?? "",
    size: 120,
  },
  { key: "invoiceCount", label: t("admin.pages.receiving.invoices"), size: 90 },
  {
    key: "invoiceNos",
    label: t("admin.pages.receiving.invoiceNos"),
    accessor: (r) => r.invoiceNos ?? "",
    size: 200,
  },
  { key: "itemCount", label: t("admin.pages.receiving.items"), size: 80 },
  { key: "remainingItems", label: t("admin.pages.receiving.remaining"), size: 100 },
  { key: "pendingPickingOrders", label: t("admin.pages.receiving.pendingPicking"), size: 130 },
  { key: "createdDate", label: t("admin.fields.createdDate"), size: 170 },
  { key: "lastUpdateDate", label: t("admin.fields.lastUpdateDate"), size: 170 },
]);

// Server mode: paging/sorting/filtering are driven by query-param reloads.
const total = ref(0);

const { table, sorting, pagination, resetColumnState } = useAdminTable({
  tableId: "receiving-list",
  columns: columnDefs,
  rows,
  getRowId: (r) => r.id,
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

// URL query params keep filter/keyword/pagination across navigation (browser
// back from a detail page restores the list as it was).
useUrlQueryState({
  // Multi-select; comma-joined on the wire (the backend matches any of the
  // listed statuses). Empty selection = all → param omitted.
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
  q: { state: search, defaultValue: "" },
  page: { state: page, defaultValue: 1, parse: parsePositiveInt(1) },
  pageSize: { state: pageSize, defaultValue: 50, parse: parsePositiveInt(50) },
});

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const sort = sorting.value[0];
    const res = await flow.listReceivingOrders({
      // Unchecked + empty selection still excludes completed statuses; the
      // completed-only alias page defaults empty to the completed statuses.
      status: status.value.length
        ? status.value
        : completedOnly
          ? COMPLETED_STATUSES
          : includeCompleted.value
            ? undefined
            : ACTIVE_STATUSES,
      search: search.value.trim() || undefined,
      // Orders with no invoices are hidden (upstream placeholders).
      hasInvoices: true,
      page: pagination.value.pageIndex + 1,
      pageSize: pagination.value.pageSize,
      sort: sort?.id,
      dir: sort?.desc ? "desc" : "asc",
    });
    rows.value = res.rows;
    total.value = res.total;
    selected.value = new Set();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

watch(pagination, load);

// Filter/search/sort changes reload from page 1.
function resetPageAndLoad() {
  if (pagination.value.pageIndex !== 0) {
    // The pagination watcher above performs the reload.
    pagination.value = { ...pagination.value, pageIndex: 0 };
  } else {
    load();
  }
}

watch(status, resetPageAndLoad);
watch(sorting, resetPageAndLoad);

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(resetPageAndLoad, 300);
});

onMounted(load);

// Batch "Set status": one override per selected order (the API helper
// attempts every id and lists per-order failures on `failed`, same as the
// picking batch). The modal is shared with the detail page.
const selectedIds = computed(() => [...selected.value]);
const selectedRows = computed(() => rows.value.filter((r) => selected.value.has(r.id)));
const overrideOpen = ref(false);
const overriding = ref(false);

async function onOverrideStatus(payload: { status: string; reason: string }) {
  const ids = selectedIds.value;
  if (ids.length === 0 || overriding.value) return;
  overriding.value = true;
  error.value = "";
  try {
    await flow.overrideReceivingOrdersStatus(ids, payload.status, payload.reason);
    overrideOpen.value = false;
    await load();
  } catch (e: any) {
    // Partial failure: failed lists the per-order failures.
    const failed: { id: string; message: string }[] = e?.failed ?? [];
    error.value =
      failed.length > 0
        ? t("admin.pages.receiving.overrideFailed", {
            orders: failed.map((f) => {
              const row = rows.value.find((r) => r.id === f.id);
              return row ? (row.displayName ?? row.batchNo) : f.id;
            }).join(", "),
          })
        : e.message;
    await load();
  } finally {
    overriding.value = false;
  }
}

// Reload when receiving data changes elsewhere (PDA scans, sync, confirms).
// Busy while a selection is active (load() clears it): banner instead of
// silent reload.
const changeBusy = computed(() => selected.value.size > 0);
const {
  pending: changePending,
  justUpdated: changeUpdated,
  refreshNow,
  dismiss,
} = useChangeNotice(["receiving_order.upserted", "receiving_order.deleted", "allocation.finished"], load, {
  busy: changeBusy,
});
</script>

<template>
  <div class="list-fill-page">
    <div class="page-head">
      <h1>{{ $t(completedOnly ? "admin.pages.receiving.completedTitle" : "admin.pages.receiving.title") }}</h1>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="load">{{ $t("admin.common.refresh") }}</button>
        <button
          class="btn"
          :disabled="selectedIds.length === 0 || overriding"
          @click="overrideOpen = true"
        >
          {{
            selectedIds.length
              ? $t("admin.pages.receiving.overrideStatusSelected", { n: selectedIds.length })
              : $t("admin.pages.receiving.overrideStatus")
          }}
        </button>
      </div>
    </div>

    <div class="filters">
      <SearchableSelect
        v-model="status"
        :options="statusOptions"
        :all-label="$t('admin.common.allStatuses')"
        :aria-label="$t('admin.pages.receiving.status')"
      />
      <label v-if="!completedOnly" class="filter-check">
        <input v-model="includeCompleted" type="checkbox" />
        {{ $t("admin.common.includeCompleted") }}
      </label>
      <input v-model="search" :placeholder="$t('admin.pages.receiving.searchPlaceholder')" />
      <UserScopeFilterButton @saved="load" />
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <ChangeNotice :pending="changePending" :just-updated="changeUpdated" @refresh="refreshNow" @dismiss="dismiss" />

    <DataTable
      fill
      v-model:selected="selected"
      :loading="loading"
      :table="table"
      selectable
      :row-id="(r: ReceivingOrderRow) => r.id"
      :empty-text="$t('admin.pages.receiving.none')"
      :on-reset-columns="resetColumnState"
      @row-dblclick="(row: ReceivingOrderRow) => navigateTo(`/receiving/${row.id}`)"
    >
      <template #cell-batchNo="{ row }">
        <span class="clickable" @click="navigateTo(`/receiving/${row.id}`)">{{ row.displayName ?? row.batchNo }}</span>
      </template>
      <template #cell-status="{ row }">{{ $t(`status.receiving.${row.status}`) }}</template>
      <template #cell-orgCode="{ row }">{{ row.orgCode ?? row.orgId }}</template>
      <template #cell-deliveryDate="{ row }">
        {{ row.deliveryDate ? formatDate(row.deliveryDate) : "—" }}
      </template>
      <template #cell-supplier="{ row }">{{ row.supplierName ?? row.supplierCode ?? "—" }}</template>
      <template #cell-createdDate="{ row }">{{ formatDateTime(row.createdDate) }}</template>
      <template #cell-lastUpdateDate="{ row }">{{ formatDateTime(row.lastUpdateDate) }}</template>
      <template #footer>
        <Pager v-model:page="page" v-model:page-size="pageSize" :total="total" />
      </template>
    </DataTable>
    <ReceivingStatusOverrideModal
      :open="overrideOpen"
      :order-nos="selectedRows.map((r) => r.displayName ?? r.batchNo)"
      :current-statuses="selectedRows.map((r) => r.status)"
      @close="overrideOpen = false"
      @apply="onOverrideStatus"
    />
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  gap: 0.625rem;
  margin-bottom: 0.75rem;
}
.filters > input {
  flex: 1;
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
.head-actions {
  display: flex;
  gap: 0.625rem;
}
.clickable {
  cursor: pointer;
  color: #0b5cab;
}
</style>
