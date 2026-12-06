<template>
  <div :style="hasSelection ? 'padding-bottom: 5rem;' : undefined">
    <AppListPage
      v-model:search="search"
      search-placeholder="common.searchByRefPoOrCustomer"
      search-inputmode="numeric"
      :loading="loading"
      :error="loadError"
      :notice="reportMessage"
      :empty="rows.length === 0"
      empty-text="common.noPickingOrders"
      :shown="rows.length"
      :total="total"
      :has-more="hasMore"
      :reload="refresh"
      :topics="['/picking-orders']"
      :applyOnSearch="true"
      @apply="load(true)"
      @load-more="load(false)"
    >
      <template #toolbar-actions>
        <button
          type="button"
          class="filter-btn"
          :class="{ 'filter-btn--active': hasActiveFilter }"
          :aria-label="$t('picking.filter.title')"
          @click="filterOpen = true"
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z" />
          </svg>
          <span v-if="hasActiveFilter" class="filter-btn__dot" aria-hidden="true"></span>
        </button>
      </template>

      <template v-for="group in groupedRows" :key="group.key">
        <h2 class="date-group__title">
          {{ group.label }}
          <span class="date-group__count">{{ group.rows.length }}</span>
        </h2>
        <AppListRow
          v-for="po in group.rows"
          :key="po.id"
          :to="`/picking/unified/${po.id}`"
          :disabled="!isSelectable(po.status)"
          :title="rowView(po).title"
          :meta="rowMeta(po)"
          :chip-text="rowChip(po)?.text"
          :chip-class="rowChip(po)?.cls"
          :mine-text="mineText(po)"
          :warn-text="rowWarnText(po)"
        >
          <template v-if="isSelectable(po.status)" #leading>
            <input
              type="checkbox"
              class="app-list-row__check"
              :checked="selectedIds.has(po.id)"
              @change="toggleSelection(po.id)"
            />
          </template>
        </AppListRow>
      </template>
    </AppListPage>

    <div v-if="hasSelection" class="bulk-actions">
      <span>{{ $t('common.selectedCount', { count: selectedOrders.length }) }}</span>
      <button class="btn btn--small btn--danger" @click="openModal">
        {{ $t('picking.reportIssue') }}
      </button>
    </div>

    <PickingIssueReportModal
      v-model="modalOpen"
      :orders="selectedOrders"
      :saving="reporting"
      @saved="onReportSaved"
    />

    <PickingFilterModal
      v-model="filterOpen"
      :statuses="filterStatuses"
      :allocation="filterAllocation"
      @apply="onFilterApply"
    />
  </div>
</template>

<script setup lang="ts">
import { useWarehouse } from "~/composables/useWarehouse";
import { badgeClass } from "~/composables/useStatusBadge";
import { viewListChip, viewListRow } from "~/utils/viewConfig";
import { formatDateOnly } from "~/utils/formatDateOnly";
import PickingFilterModal from "~/components/picking/PickingFilterModal.vue";
import PickingIssueReportModal from "~/components/PickingIssueReportModal.vue";
import type {
  PickingOrderListRow,
  PickingOrderListQuery,
  PickingIssueReason,
  ReportPickingIssueEntry,
} from "~/services/types";

definePageMeta({ title: "meta.picking" });

const { t } = useI18n();
const statusLabel = useStatusLabel();
const errorMessage = useErrorMessage();
const warehouse = useWarehouse();
const { mineText } = useAssignedToMe();
// Row title/meta/chip come from the warehouse's pdaViewConfig flow config
// (spec 2026-10-04-pda-app-rewrite-design.md); on a backend without the key
// the legacy listTemplates + the extra meta line + work-lock chip render.
const { viewConfig, viewConfigLoaded, renderChip } = useViewConfig();
const rowView = (po: PickingOrderListRow) => viewListRow("picking", po, viewConfig.value);
function rowMeta(po: PickingOrderListRow): string[] {
  const meta = rowView(po).meta;
  return viewConfigLoaded.value ? meta : [...meta, rowExtra(po)];
}
function rowChip(po: PickingOrderListRow) {
  if (!viewConfigLoaded.value) {
    // Legacy fallback: the group header carries the delivery date, so the
    // chip shows the status (with the work lock appended when held).
    const status = statusLabel.picking(po.status);
    return po.workingByName
      ? { text: `${status} · ${t("picking.lockedBy", { name: po.workingByName })}`, cls: "badge--pending" }
      : { text: status, cls: badgeClass(po.status) };
  }
  return renderChip(viewListChip("picking", po, viewConfig.value));
}

// Supplier scan-warning chip (outdatedWarning) and the allocation stock-age
// warning (stockAgeWarning) share the single warn span, joined when both apply.
function rowWarnText(po: PickingOrderListRow): string | undefined {
  const parts: string[] = [];
  if (po.outdatedWarningCount > 0) {
    parts.push(t("outdatedWarning.chip", { count: po.outdatedWarningCount }));
  }
  if (po.hasOutdatedAllocations) {
    parts.push(t("stockAgeWarning.chip"));
  }
  return parts.length ? parts.join(" · ") : undefined;
}

useHead({ title: t("picking.title") });

const search = ref("");
const rows = ref<PickingOrderListRow[]>([]);
const total = ref(0);
const loading = ref(true);
const loadError = ref<string | null>(null);
const reportMessage = ref<string | null>(null);
const selectedIds = ref<Set<string>>(new Set());
const modalOpen = ref(false);
const reporting = ref(false);
const filterOpen = ref(false);
// Applied list filters; an empty array means "no filter" for that group.
const filterStatuses = ref<string[]>([]);
const filterAllocation = ref<string[]>([]);

// The PDA only ever shows confirmed work: statuses at/after `allocated`
// (pending/skip/issue/shipped stay admin-only). An empty status filter
// falls back to this default set — in-progress and ready-to-pick orders;
// the finished statuses stay reachable by ticking them in the filter modal.
const DEFAULT_STATUSES = ["allocated", "picking"];

const hasActiveFilter = computed(
  () => filterStatuses.value.length > 0 || filterAllocation.value.length > 0
);

// The list renders as one section per delivery date (earliest first, orders
// without a date last), paged 50 rows at a time with the shared load-more
// footer (a section can be partial until every page is loaded). The backend
// sorts by delivery_date asc (priority_seq tiebreak), so sections stay
// contiguous as pages stream in.
const groupedRows = computed(() => {
  const byDate = new Map<string, PickingOrderListRow[]>();
  for (const row of rows.value) {
    const key = row.deliveryDate ? row.deliveryDate.slice(0, 10) : "";
    const list = byDate.get(key);
    if (list) list.push(row);
    else byDate.set(key, [row]);
  }
  return [...byDate.keys()]
    .sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)))
    .map((key) => {
      const groupRows = byDate.get(key)!;
      const first = groupRows[0]!;
      return {
        key,
        // deliveryDate is a date-only "YYYY-MM-DD" string — format the parts
        // directly (never through new Date(), which shifts the day by TZ).
        label: formatDateOnly(first.deliveryDate) || t("common.noDate"),
        rows: groupRows,
      };
    });
});

// The old aside carried the delivery date / ship-to; the delivery date is now
// the group header, so the legacy extra meta line keeps just the ship-to. The
// work lock merges into the inline status chip.
function rowExtra(po: PickingOrderListRow): string {
  return t("picking.shipTo", { destination: po.shipTo || t("common.noData") });
}

function onFilterApply(payload: { statuses: string[]; allocation: string[] }) {
  filterStatuses.value = payload.statuses;
  filterAllocation.value = payload.allocation;
  load(true);
}

const PAGE_SIZE = 50;
const hasMore = computed(() => rows.value.length < total.value);

function listQuery(limit: number, offset: number): PickingOrderListQuery {
  const term = search.value.trim();
  return {
    status: (filterStatuses.value.length > 0 ? filterStatuses.value : DEFAULT_STATUSES).join(","),
    allocation: filterAllocation.value.length > 0 ? filterAllocation.value.join(",") : undefined,
    search: term || undefined,
    sort: "deliveryDate",
    dir: "asc",
    limit,
    offset,
  };
}

async function load(reset: boolean) {
  loading.value = true;
  loadError.value = null;
  reportMessage.value = null;
  try {
    const page = await warehouse.getPickingOrders(
      listQuery(PAGE_SIZE, reset ? 0 : rows.value.length)
    );
    rows.value = reset ? page.rows : [...rows.value, ...page.rows];
    total.value = page.total;
  } catch (e) {
    loadError.value = errorMessage(e);
    if (reset) {
      rows.value = [];
      total.value = 0;
    }
  } finally {
    loading.value = false;
  }
}

// Visibility regain / SSE: re-fetch the already-loaded window in one shot so
// the loaded row count (and every section) survives.
async function refresh() {
  loading.value = true;
  loadError.value = null;
  try {
    const page = await warehouse.getPickingOrders(
      listQuery(Math.max(rows.value.length, PAGE_SIZE), 0)
    );
    rows.value = page.rows;
    total.value = page.total;
  } catch (e) {
    loadError.value = errorMessage(e);
  } finally {
    loading.value = false;
  }
}

const selectedOrders = computed(() =>
  rows.value
    .filter((r) => selectedIds.value.has(r.id))
    .map((r) => ({ id: r.id, orderNo: r.orderNo, totalQty: r.totalQty }))
);

const hasSelection = computed(() => selectedOrders.value.length > 0);

function isSelectable(status: string) {
  return !["picking_finished", "issue", "shipped"].includes(status);
}

function toggleSelection(id: string) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  selectedIds.value = next;
}

function openModal() {
  if (!hasSelection.value) return;
  modalOpen.value = true;
}

async function onReportSaved(payload: {
  reason: PickingIssueReason;
  qty: number | null;
  packSize: number | null;
  note: string | null;
  remarks: Record<string, string>;
}) {
  reporting.value = true;
  try {
    // The dialog's shared fields apply to every selected order; only the
    // remark is per-order.
    const entries: ReportPickingIssueEntry[] = selectedOrders.value.map((o) => ({
      pickingOrderId: o.id,
      reason: payload.reason,
      qty: payload.qty,
      packSize: payload.packSize,
      note: payload.note,
      remark: payload.remarks[o.id]?.trim() || null,
    }));
    const result = await warehouse.reportPickingOrderIssues(entries);
    selectedIds.value = new Set();
    modalOpen.value = false;
    await refresh();
    if (result.reported.length > 0) {
      reportMessage.value = t('picking.issueReportSummary', {
        reported: result.reported.length,
        skipped: result.skipped.length,
      });
    }
  } catch (e) {
    loadError.value = errorMessage(e);
  } finally {
    reporting.value = false;
  }
}
</script>

<style scoped>
.filter-btn {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2.75rem;
  height: 2.75rem;
  flex-shrink: 0;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
}

.filter-btn--active {
  color: var(--primary);
  border-color: var(--primary);
}

.filter-btn__dot {
  position: absolute;
  top: 0.35rem;
  right: 0.35rem;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: var(--primary);
}

.date-group__title {
  display: flex;
  align-items: center;
  padding: 0.35rem 0.75rem;
  gap: 0.5rem;
  font-size: 0.8125rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.02em;
  color: var(--muted);
  margin: 0;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
}

.date-group__count {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 9999px;
  padding: 0 0.5rem;
  font-size: 0.75rem;
  line-height: 1.25rem;
}

.app-list-row__check {
  width: 1.25rem;
  height: 1.25rem;
  flex-shrink: 0;
  accent-color: var(--primary);
}

.bulk-actions {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.75rem 1rem;
  background: var(--surface);
  border-top: 1px solid var(--border);
  box-shadow: 0 -2px 8px rgba(0, 0, 0, 0.06);
}
</style>
