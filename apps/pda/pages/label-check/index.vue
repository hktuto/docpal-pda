<template>
  <AppListPage
    v-model:search="search"
    search-placeholder="labelCheck.searchPlaceholder"
    :loading="loading"
    :error="loadError"
    :empty="rows.length === 0"
    empty-text="labelCheck.empty"
    :shown="rows.length"
    :total="total"
    :has-more="hasMore"
    :reload="refresh"
    :topics="['/label-check-orders', '/picking-orders']"
    :applyOnSearch="true"
    @apply="load(true)"
    @load-more="load(false)"
  >
    <AppListRow
      v-for="row in rows"
      :key="row.id"
      :to="`/label-check/${row.id}`"
      :title="rowView(row).title"
      :meta="rowView(row).meta"
      :chip-text="rowChip(row)?.text"
      :chip-class="rowChip(row)?.cls"
      :mine-text="mineText(row)"
    />
  </AppListPage>
</template>

<script setup lang="ts">
// Label-check queue (檢查, spec 2026-12-01-label-check-step-design.md):
// orders with printed inner labels awaiting the standalone pairing check
// after 貼標 confirm (label-check flow step on). Rows reuse the labeling
// list's view-config styling — same order shape, one stage later.
import { viewListChip, viewListRow } from "~/utils/viewConfig";
import type { LabelingOrderRow } from "~/services/types";

definePageMeta({ title: "meta.labelCheck" });

const { t } = useI18n();
useHead({ title: t("labelCheck.title") });

// Row title/meta/chip reuse the labeling list template (same row shape —
// order no / customer / label count).
const { viewConfig, renderChip } = useViewConfig();
const { mineText } = useAssignedToMe();
const { search, rows, total, loading, loadError, hasMore, load, refresh } = useLabelCheckOrders();

function rowFields(row: LabelingOrderRow) {
  return { ...row, labelCount: row.labelMatches.length };
}
const rowView = (row: LabelingOrderRow) => viewListRow("labeling", rowFields(row), viewConfig.value);
const rowChip = (row: LabelingOrderRow) =>
  renderChip(viewListChip("labeling", rowFields(row), viewConfig.value));
</script>
