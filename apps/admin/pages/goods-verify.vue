<script setup lang="ts">
// Goods-verify day-end task queue (查貨) — admin comparison view. In count
// mode (flow config goodsVerify.mode) the operator blind-counts on the PDA and
// the admin compares counts against LIVE shelf totals on the detail page
// (confirm/reject); confirm-mode tasks appear here purely for monitoring (the
// operator self-verifies — no actions). Spec 2026-11-18-goods-verify-count
// -mode-design.md; the admin page itself is 2026-12-13.
import type { GoodsVerifyTaskQueueRow } from "~/utils/flowApi";
import type { AdminColumnDef } from "~/composables/useAdminTable";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

const flow = useFlowApi();
const { t } = useI18n();
const rows = ref<GoodsVerifyTaskQueueRow[]>([]);
const loading = ref(false);
const error = ref("");

const STATUSES = ["pending", "counted", "verified"];
// Backend takes a single status filter — single-select dropdown ("" = all).
const status = ref("");
const date = ref("");
const shelfCode = ref("");

// Flow config boot merge carries goodsVerify.mode ("confirm" | "count");
// unknown/omitted → confirm. Counted status only ever appears in count mode,
// so the confirm/reject actions key off status — the mode badge is cosmetic.
const mode = ref<"confirm" | "count">("confirm");
async function loadMode() {
  try {
    const cfg = await useApi().get<{ goodsVerify?: { mode?: string } }>("/config");
    if (cfg.goodsVerify?.mode === "count") mode.value = "count";
  } catch {
    // /config failure shouldn't block the list; badge just stays "confirm".
  }
}

const statusOptions = computed<SearchableSelectOption[]>(() =>
  STATUSES.map((s) => ({ value: s, label: t(`status.goodsVerify.${s}`) }))
);

const columnDefs = computed<AdminColumnDef<GoodsVerifyTaskQueueRow>[]>(() => [
  { key: "taskDate", label: t("admin.pages.goodsVerify.taskDate"), size: 120 },
  { key: "shelfCode", label: t("admin.pages.goodsVerify.shelfCode"), size: 140 },
  { key: "status", label: t("admin.pages.goodsVerify.status"), size: 110 },
  {
    key: "countsCount",
    label: t("admin.pages.goodsVerify.progress"),
    accessor: (r) => r.countsCount,
    size: 120,
  },
  { key: "movementsCount", label: t("admin.pages.goodsVerify.lines"), size: 90 },
  { key: "verifiedBy", label: t("admin.pages.goodsVerify.verifiedBy"), size: 130 },
  { key: "verifiedAt", label: t("admin.pages.goodsVerify.verifiedAt"), size: 170 },
]);

const { table, resetColumnState } = useAdminTable({
  tableId: "goods-verify-list",
  columns: columnDefs,
  rows,
  getRowId: (r) => r.id,
});

// Counted tasks are the admin's work queue in count mode — highlight them.
function rowClass(r: GoodsVerifyTaskQueueRow) {
  return r.status === "counted" ? "row-counted" : "";
}

async function load() {
  loading.value = true;
  error.value = "";
  try {
    rows.value = await flow.listGoodsVerifyTasks({
      status: status.value || undefined,
      date: date.value || undefined,
      shelfCode: shelfCode.value.trim() || undefined,
    });
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load();
  void loadMode();
});

watch(status, load);

// Live updates: day-end task generation, operator counts, admin confirm/reject.
const {
  pending: changePending,
  justUpdated: changeUpdated,
  refreshNow,
  dismiss,
} = useChangeNotice(
  ["goods_verify.tasks_created", "goods_verify.count_updated", "goods_verify.task_confirmed", "goods_verify.task_rejected"],
  load
);
</script>

<template>
  <div class="list-fill-page">
    <div class="page-head">
      <h1>{{ $t("admin.pages.goodsVerify.title") }}</h1>
      <div class="head-actions">
        <span class="mode-badge" :class="`mode-${mode}`">{{ $t(`admin.pages.goodsVerify.mode.${mode}`) }}</span>
        <button class="btn" :disabled="loading" @click="load">{{ $t("admin.common.refresh") }}</button>
      </div>
    </div>

    <div class="filters">
      <SearchableSelect
        v-model="status"
        :options="statusOptions"
        :all-label="$t('admin.pages.goodsVerify.statusFilter')"
        :aria-label="$t('admin.pages.goodsVerify.status')"
        :multiple="false"
        class="status-filter"
      />
      <input
        v-model="date"
        type="date"
        :aria-label="$t('admin.pages.goodsVerify.taskDate')"
        class="date-filter"
        @change="load"
      />
      <input
        v-model="shelfCode"
        :placeholder="$t('admin.pages.goodsVerify.shelfFilter')"
        class="shelf-filter"
        @keyup.enter="load"
      />
      <button class="btn" :disabled="loading" @click="load">{{ $t("admin.pages.goodsVerify.applyFilters") }}</button>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <ChangeNotice :pending="changePending" :just-updated="changeUpdated" @refresh="refreshNow" @dismiss="dismiss" />

    <DataTable
      fill
      :loading="loading"
      :table="table"
      :row-id="(r: GoodsVerifyTaskQueueRow) => r.id"
      :row-class="rowClass"
      :empty-text="$t('admin.pages.goodsVerify.none')"
      :on-reset-columns="resetColumnState"
      @row-click="(r: GoodsVerifyTaskQueueRow) => navigateTo(`/goods-verify/${r.id}`)"
    >
      <template #cell-taskDate="{ row }">
        <span class="clickable" @click="navigateTo(`/goods-verify/${row.id}`)">{{ row.taskDate }}</span>
      </template>
      <template #cell-status="{ row }">
        <span :class="`status-${row.status}`">{{ $t(`status.goodsVerify.${row.status}`) }}</span>
      </template>
      <template #cell-countsCount="{ row }">
        <span>{{ row.countsCount }} / {{ row.movementsCount }}</span>
      </template>
      <template #cell-verifiedAt="{ row }">{{ row.verifiedAt ? formatDateTime(row.verifiedAt) : "—" }}</template>
    </DataTable>
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  gap: 0.625rem;
  margin-bottom: 0.75rem;
  align-items: center;
}
.status-filter {
  min-width: 14rem;
}
.date-filter,
.shelf-filter {
  padding: 0.4375rem 0.5625rem;
  border: 1px solid #b6c2cd;
  border-radius: 0.25rem;
  font-size: 0.875rem;
}
.date-filter {
  width: 10rem;
}
.shelf-filter {
  width: 12rem;
}
.clickable {
  cursor: pointer;
  color: #0b5cab;
}
.mode-badge {
  font-size: 0.75rem;
  padding: 0.1875rem 0.5rem;
  border-radius: 999px;
  border: 1px solid #b6c2cd;
  color: #52606d;
}
.mode-count {
  border-color: var(--brand-teal);
  color: var(--brand-teal-dark);
}
.status-counted {
  font-weight: 600;
  color: var(--brand-teal-dark);
}
.status-verified {
  color: #2e7d32;
}
:deep(tr.row-counted) {
  background: #eef7f6;
}
</style>
