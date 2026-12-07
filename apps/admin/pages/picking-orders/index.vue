<script setup lang="ts">
import type { AdminUserRow, PickingOrderRow } from "~/utils/flowApi";
import type { AdminColumnDef } from "~/composables/useAdminTable";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

// The completed-only view lives on its own route record
// (pages/completed-picking-orders.vue renders this component; an alias would
// be rejected as "redundant navigation" between the two paths). completedOnly
// reads the actual route path
// (the default key interpolates the shared route record's path, so navigating
// between the two views would reuse the component and keep the old mode).
definePageMeta({ key: (route) => route.path });
const completedOnly = useRoute().path === "/completed-picking-orders";

const flow = useFlowApi();
const { t } = useI18n();
const rows = ref<PickingOrderRow[]>([]);
const loading = ref(false);
const error = ref("");
const status = ref<string[]>([]);
const orderTypes = ref<string[]>([]);
const search = ref("");
const deliveryDateFrom = ref("");
const deliveryDateTo = ref("");
const selected = ref<Set<string>>(new Set());

const STATUSES = ["pending", "allocated", "skip", "picking", "picking_finished", "issue", "shipped", "cancelled"];
// Fully-done statuses (shipped/cancelled) live behind the "include completed"
// checkbox: unchecked, the dropdown only offers the in-flight statuses and an
// empty filter means "not completed yet" (sent as an explicit any-of list);
// checking it adds the completed statuses to the dropdown and empty = all.
const COMPLETED_STATUSES = ["shipped", "cancelled"];
const ACTIVE_STATUSES = STATUSES.filter((s) => !COMPLETED_STATUSES.includes(s));
const includeCompleted = ref(false);
const ORDER_TYPES = ["invoice", "tn", "vmi"];

const statusOptions = computed<SearchableSelectOption[]>(() =>
  (completedOnly ? COMPLETED_STATUSES : includeCompleted.value ? STATUSES : ACTIVE_STATUSES).map((s) => ({
    value: s,
    label: t(`status.picking.${s}`),
  }))
);

const orderTypeOptions = computed<SearchableSelectOption[]>(() =>
  ORDER_TYPES.map((v) => ({ value: v, label: v }))
);

// Assignee column shows the display name for the assigned username (one
// /admin/users load, like the detail page; falls back to the username).
const users = ref<AdminUserRow[]>([]);
const assigneeNames = computed(() => new Map(users.value.map((u) => [u.username, u.displayName])));

// accessors resolve the derived display values used for rendering (sorting is
// server-side — `sort`/`dir` query params keyed by the column key).
const columnDefs = computed<AdminColumnDef<PickingOrderRow>[]>(() => [
  { key: "orderNo", label: t("admin.pages.pickingOrders.orderNo"), size: 150 },
  { key: "status", label: t("admin.pages.pickingOrders.status"), size: 100 },
  {
    key: "pickingOrderType",
    label: t("admin.pages.pickingOrders.type"),
    accessor: (r) => r.pickingOrderType ?? "",
    size: 90,
  },
  { key: "customerCode", label: t("admin.pages.pickingOrders.customer"), size: 110 },
  { key: "poNo", label: t("admin.pages.pickingOrders.poNo"), size: 130 },
  { key: "shipTo", label: t("admin.pages.pickingOrders.shipTo"), size: 200 },
  {
    // First-item stock pair (allocation source; TN = item
    // additional_data.to_subinventory) — combined "org / sub" display like
    // the stock-search list.
    key: "orgSubInventory",
    label: t("admin.pages.pickingOrders.orgSubInventory"),
    accessor: (r) =>
      [r.firstItemOrgId, r.firstItemSubInventoryCode].filter((v) => v != null && v !== "").join(" / "),
    size: 140,
  },
  {
    key: "deliveryDate",
    label: t("admin.pages.pickingOrders.deliveryDate"),
    accessor: (r) => r.deliveryDate ?? "",
    size: 120,
  },
  { key: "itemCount", label: t("admin.pages.pickingOrders.items"), size: 80 },
  {
    key: "pickedRatio",
    label: t("admin.pages.pickingOrders.pickedTotal"),
    accessor: (r) => (r.totalQty > 0 ? r.pickedQty / r.totalQty : 0),
    size: 100,
  },
  {
    key: "allocation",
    label: t("admin.pages.pickingOrders.allocation"),
    accessor: (r) => (r.totalQty > 0 ? r.allocatedQty / r.totalQty : 0),
    size: 170,
  },
  { key: "workingByName", label: t("admin.pages.pickingOrders.lockedBy"), size: 110 },
  {
    key: "assignee",
    label: t("admin.pages.pickingOrders.assignee"),
    accessor: (r) => (r.assignee ? assigneeNames.value.get(r.assignee) ?? r.assignee : ""),
    size: 110,
  },
  {
    key: "remark",
    label: t("admin.pages.pickingOrders.remark"),
    accessor: (r) => r.remark ?? "",
    size: 200,
  },
  { key: "createdDate", label: t("admin.fields.createdDate"), size: 170 },
  { key: "lastUpdateDate", label: t("admin.fields.lastUpdateDate"), size: 170 },
]);

// Server mode: paging/sorting/filtering are driven by query-param reloads.
const total = ref(0);

const { table, sorting, pagination, resetColumnState } = useAdminTable({
  tableId: "picking-list",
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
  status: {
    state: status,
    defaultValue: [] as string[],
    parse: (raw) => raw.split(",").filter(Boolean),
    serialize: (v) => v.join(","),
  },
  type: {
    state: orderTypes,
    defaultValue: [] as string[],
    parse: (raw) => raw.split(",").filter(Boolean),
    serialize: (v) => v.join(","),
  },
  includeCompleted: {
    state: includeCompleted,
    defaultValue: false,
    parse: (raw) => raw === "1",
    serialize: (v: boolean) => (v ? "1" : ""),
  },
  q: { state: search, defaultValue: "" },
  deliveryDateFrom: { state: deliveryDateFrom, defaultValue: "" },
  deliveryDateTo: { state: deliveryDateTo, defaultValue: "" },
  page: { state: page, defaultValue: 1, parse: parsePositiveInt(1) },
  pageSize: { state: pageSize, defaultValue: 50, parse: parsePositiveInt(50) },
});

// Stale-response guard (audit 2026-11-03 #11) — a slow earlier load must not
// overwrite the rows of a newer filter/page change.
let loadSeq = 0;

function queryParams(pageIndex: number, pageSize: number) {
  const sort = sorting.value[0];
  return {
    // Unchecked + empty selection still excludes completed statuses; the
    // completed-only alias page defaults empty to the completed statuses.
    status: status.value.length
      ? status.value
      : completedOnly
        ? COMPLETED_STATUSES
        : includeCompleted.value
          ? undefined
          : ACTIVE_STATUSES,
    type: orderTypes.value.length ? orderTypes.value : undefined,
    search: search.value.trim() || undefined,
    deliveryDateFrom: deliveryDateFrom.value || undefined,
    deliveryDateTo: deliveryDateTo.value || undefined,
    page: pageIndex + 1,
    pageSize,
    sort: sort?.id,
    dir: sort?.desc ? "desc" : "asc",
  };
}

async function load() {
  const seq = ++loadSeq;
  loading.value = true;
  error.value = "";
  try {
    const res = await flow.listPickingOrders(
      queryParams(pagination.value.pageIndex, pagination.value.pageSize)
    );
    if (seq !== loadSeq) return;
    rows.value = res.rows;
    total.value = res.total;
    selected.value = new Set();
  } catch (e: any) {
    if (seq !== loadSeq) return;
    error.value = e.message;
  } finally {
    if (seq === loadSeq) loading.value = false;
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

// Unchecking prunes any completed status left in the selection (the status
// watcher then reloads; otherwise reload directly).
watch(includeCompleted, (on) => {
  if (on || completedOnly) return;
  const pruned = status.value.filter((s) => !COMPLETED_STATUSES.includes(s));
  if (pruned.length !== status.value.length) status.value = pruned;
  else resetPageAndLoad();
});

watch(status, resetPageAndLoad);
watch(orderTypes, resetPageAndLoad);
watch(deliveryDateFrom, resetPageAndLoad);
watch(deliveryDateTo, resetPageAndLoad);
watch(sorting, resetPageAndLoad);

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(resetPageAndLoad, 300);
});

// Enter runs the search now; if the query matches exactly one order, open its
// detail page instead of making the user click it.
async function searchNow() {
  clearTimeout(searchTimer);
  if (!search.value.trim()) return;
  try {
    const res = await flow.listPickingOrders(queryParams(0, 2));
    if (res.total === 1 && res.rows[0]) {
      navigateTo(`/picking-orders/${res.rows[0].id}`);
      return;
    }
  } catch (e: any) {
    error.value = e.message;
    return;
  }
  resetPageAndLoad();
}

onMounted(() => {
  load();
  flow
    .listAdminUsers()
    .then((list) => (users.value = list))
    .catch(() => {}); // assignee column falls back to usernames; the list still loads
});

// Batch "Set status": one override per selected order (the API helper
// attempts every id and lists per-order failures on `failed`, same as the
// shipping batch). The modal is shared with the detail page.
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
    await flow.overridePickingOrdersStatus(ids, payload.status, payload.reason);
    overrideOpen.value = false;
    await load();
  } catch (e: any) {
    // Partial failure: failed lists the per-order failures.
    const failed: { id: string; message: string }[] = e?.failed ?? [];
    error.value =
      failed.length > 0
        ? t("admin.pages.pickingOrders.overrideFailed", {
            orders: failed.map((f) => rows.value.find((r) => r.id === f.id)?.orderNo ?? f.id).join(", "),
          })
        : e.message;
    await load();
  } finally {
    overriding.value = false;
  }
}

// Reload when picking data changes elsewhere (PDA picks, sync, allocation).
// Busy while a selection is active (load() clears it): banner instead of
// silent reload.
const changeBusy = computed(() => selected.value.size > 0);
const {
  pending: changePending,
  justUpdated: changeUpdated,
  refreshNow,
  dismiss,
} = useChangeNotice(
  [
    "picking_order.created",
    "picking_order.updated",
    "picking_order.deleted",
    "picking.reordered",
    "allocation.computed",
  ],
  load,
  { busy: changeBusy }
);
</script>

<template>
  <div class="list-fill-page">
    <div class="page-head">
      <h1>{{ $t(completedOnly ? "admin.pages.pickingOrders.completedTitle" : "admin.pages.pickingOrders.title") }}</h1>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="load">{{ $t("admin.common.refresh") }}</button>
        <button
          class="btn"
          :disabled="selectedIds.length === 0 || overriding"
          @click="overrideOpen = true"
        >
          {{
            selectedIds.length
              ? $t("admin.pages.pickingOrders.overrideStatusSelected", { n: selectedIds.length })
              : $t("admin.pages.pickingOrders.overrideStatus")
          }}
        </button>
        <NuxtLink v-if="!completedOnly" to="/picking-orders/vmi" class="btn">{{ $t("admin.pages.pickingOrders.newVmi") }}</NuxtLink>
      </div>
    </div>

    <div class="filters">
      <SearchableSelect
        v-model="status"
        :options="statusOptions"
        :all-label="$t('admin.common.allStatuses')"
        :aria-label="$t('admin.pages.pickingOrders.status')"
      />
      <label v-if="!completedOnly" class="filter-check">
        <input v-model="includeCompleted" type="checkbox" />
        {{ $t("admin.common.includeCompleted") }}
      </label>
      <SearchableSelect
        v-model="orderTypes"
        :options="orderTypeOptions"
        :all-label="$t('admin.pages.pickingOrders.allTypes')"
        :aria-label="$t('admin.pages.pickingOrders.type')"
        class="filter-type"
      />
      <label class="filter-date">
        <span>{{ $t("admin.pages.pickingOrders.deliveryDateFrom") }}</span>
        <input v-model="deliveryDateFrom" type="date" />
      </label>
      <label class="filter-date">
        <span>{{ $t("admin.pages.pickingOrders.deliveryDateTo") }}</span>
        <input v-model="deliveryDateTo" type="date" />
      </label>
      <input
        v-model="search"
        class="filter-search"
        :placeholder="$t('admin.pages.pickingOrders.searchPlaceholder')"
        @keydown.enter="searchNow"
      />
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
      :row-id="(r: PickingOrderRow) => r.id"
      :empty-text="$t('admin.pages.pickingOrders.none')"
      :on-reset-columns="resetColumnState"
      @row-dblclick="(row: PickingOrderRow) => navigateTo(`/picking-orders/${row.id}`)"
    >
      <template #cell-orderNo="{ row }">
        <span class="clickable" @click="navigateTo(`/picking-orders/${row.id}`)">{{ row.orderNo }}</span>
      </template>
      <template #cell-status="{ row }">{{ $t(`status.picking.${row.status}`) }}</template>
      <template #cell-pickingOrderType="{ row }">{{ row.pickingOrderType ?? "" }}</template>
      <template #cell-prioritySeq="{ row }">
        <span class="muted">{{ row.prioritySeq }}</span>
      </template>
      <template #cell-deliveryDate="{ row }">
        {{ row.deliveryDate ? formatDate(row.deliveryDate) : "—" }}
      </template>
      <template #cell-orgSubInventory="{ row }">
        {{
          [row.firstItemOrgId, row.firstItemSubInventoryCode].filter((v) => v != null && v !== "").join(" / ") || "—"
        }}
      </template>
      <template #cell-pickedRatio="{ row }">{{ row.pickedQty }} / {{ row.totalQty }}</template>
      <template #cell-allocation="{ row }">
        {{ $t(`admin.pages.pickingOrders.allocationLabels.${row.allocationStatus}`) }}
        ({{ row.allocatedQty }} / {{ row.totalQty }})
      </template>
      <template #cell-workingByName="{ row }">{{ row.workingByName ?? "" }}</template>
      <template #cell-remark="{ row }">{{ row.remark ?? "" }}</template>
      <template #cell-createdDate="{ row }">{{ formatDateTime(row.createdDate) }}</template>
      <template #cell-lastUpdateDate="{ row }">{{ formatDateTime(row.lastUpdateDate) }}</template>
      <template #footer>
        <Pager v-model:page="page" v-model:page-size="pageSize" :total="total" />
      </template>
    </DataTable>
    <PickingOrdersStatusOverrideModal
      :open="overrideOpen"
      :order-nos="selectedRows.map((r) => r.orderNo)"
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
  align-items: flex-end;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.filter-date {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  font-size: 0.8125rem;
}
.filter-date input {
  padding: 0.375rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
}
.filters input {
  flex: 1;
}
.filters .filter-search {
  padding: 0.4375rem 0.5625rem;
  border: 1px solid #b6c2cd;
  border-radius: 0.25rem;
  font-size: 0.875rem;
}
.filter-check {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  white-space: nowrap;
  font-size: 0.875rem;
  padding-bottom: 0.25rem;
}
/* don't inherit the flex:1 the search/date inputs get */
.filter-check input {
  flex: none;
}
.filter-type {
  width: 11.25rem;
}
.clickable {
  cursor: pointer;
  color: #0b5cab;
}
.alloc-done-banner {
  margin-bottom: 0.75rem;
  padding: 0.5625rem 0.75rem;
  border-radius: 0.375rem;
  font-size: 0.875rem;
  background: #e9f7ef;
  border: 1px solid #b5e2c8;
  color: #1e7a46;
}
</style>
