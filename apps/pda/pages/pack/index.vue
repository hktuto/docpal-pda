<template>
  <AppListPage
    v-model:search="search"
    search-placeholder="pack.searchPlaceholder"
    :loading="loading"
    :error="loadError"
    :empty="rows.length === 0"
    empty-text="pack.empty"
    :shown="rows.length"
    :total="total"
    :has-more="hasMore"
    :reload="refresh"
    search-inputmode="numeric"
    :topics="['/pack-orders', '/shipping-orders']"
    :applyOnSearch="true"
    @apply="load(true)"
    @load-more="load(false)"
  >
    <AppListRow
      v-for="row in rows"
      :key="row.id"
      :to="`/pack/${row.id}`"
      :title="rowView(row).title"
      :meta="rowView(row).meta"
      :chip-text="rowChip(row)?.text"
      :chip-class="rowChip(row)?.cls"
      :mine-text="mineText(row)"
    />
  </AppListPage>
</template>

<script setup lang="ts">
// Pack queue (裝箱, spec 2026-11-20-pack-at-verify): derived from
// pick-finished, label-clear orders with remaining pack work; progress
// (rescanned/total + remaining) per order; work-lock holder chip; assignee
// visibility is handled server-side (rows assigned to others are hidden).
import { viewListChip, viewListRow } from "~/utils/viewConfig";
import type { PackOrderListRow } from "~/services/types";

definePageMeta({ title: "meta.pack" });

const { t } = useI18n();
useHead({ title: t("pack.title") });

// The list renders through the warehouse's pdaViewConfig `verify` list key —
// the key stays, its meaning changes to the pack queue (spec 2026-11-20).
const { viewConfig, renderChip } = useViewConfig();
const { mineText } = useAssignedToMe();
const { search, rows, total, loading, loadError, hasMore, load, refresh } = usePackOrders();

const rowView = (row: PackOrderListRow) => viewListRow("verify", row, viewConfig.value);
const rowChip = (row: PackOrderListRow) =>
  renderChip(viewListChip("verify", row, viewConfig.value));
</script>
