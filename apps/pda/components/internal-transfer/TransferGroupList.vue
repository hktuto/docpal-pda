<template>
  <div class="transfer-groups">
    <AppListRow
      v-for="group in groups"
      :key="group.key"
      expandable
      :expanded="expanded.has(group.key)"
      :title="group.wclItemNo ?? group.partNo"
      :meta="groupMeta(group)"
      :chip-text="groupChip(group)"
      :chip-class="pending(group).length ? 'badge--assigned' : undefined"
      :done="group.shelfableQty === 0 && pending(group).length === 0"
      @toggle="toggleExpanded(group.key)"
    >
      <template v-if="showCheckbox(group)" #leading>
        <label class="select-box" :aria-label="$t('internalTransfer.batch.selectAll', { part: groupTitle(group) })">
          <input
            type="checkbox"
            :checked="checked(group)"
            :disabled="disabled"
            @change="onCheckbox(group, $event)"
          />
        </label>
      </template>

      <section v-if="pending(group).length" class="detail-section">
        <h4>{{ $t('internalTransfer.batch.pendingTitle') }}</h4>
        <div v-for="entry in pending(group)" :key="entry.entryId" class="pending-entry">
          <div>
            <strong>{{ entry.qty.toLocaleString() }}</strong>
            <span class="entry-mode">{{ $t(`internalTransfer.batch.mode.${entry.mode}`) }}</span>
            <span v-if="staleIds.has(entry.entryId)" class="stale">{{ $t('internalTransfer.batch.stale') }}</span>
            <p class="entry-batch">{{ entryBatch(entry) }}</p>
          </div>
          <div class="entry-actions">
            <button v-if="entry.mode !== 'all'" type="button" class="btn btn-small" :disabled="disabled" @click="emit('edit', entry)">
              {{ $t('internalTransfer.batch.changeQuantity') }}
            </button>
            <button type="button" class="btn btn-small btn-danger" :disabled="disabled" @click="emit('remove', entry.entryId)">
              {{ $t('internalTransfer.batch.remove') }}
            </button>
          </div>
        </div>
      </section>

      <section class="detail-section">
        <h4>{{ $t('internalTransfer.batch.linesTitle') }}</h4>
        <div v-for="line in group.items" :key="line.id" class="member-line">
          <strong>#{{ line.lineNumber ?? '—' }}</strong>
          <span>{{ $t('internalTransfer.batch.lineQuantities', { shelfable: line.shelfableQty, picked: line.pickedQty, total: line.qty }) }}</span>
          <span v-if="line.promisedQty" class="promised">{{ $t('internalTransfer.batch.promisedShort', { qty: line.promisedQty }) }}</span>
          <span v-if="line.poNo" class="muted">{{ line.poNo }}</span>
        </div>
      </section>

      <section v-if="dateRows(group).length" class="detail-section">
        <h4>{{ $t('internalTransfer.batch.splitByDate') }}</h4>
        <div v-for="row in dateRows(group)" :key="row.key" class="source-line">
          <div class="date-source">
            <strong>{{ dateRowLabel(row) }}</strong>
            <span v-if="row.sources.length" class="muted">{{ row.sources.join(' / ') }}</span>
          </div>
          <button
            type="button"
            class="btn btn-small"
            :disabled="disabled || internalTransferEntryCapacity(group, entries) <= 0"
            @click="emit('manual', group, row)"
          >
            {{ $t('internalTransfer.batch.splitQuantity') }}
          </button>
        </div>
      </section>
    </AppListRow>
  </div>
</template>

<script setup lang="ts">
import type {
  InternalTransferBatchEntryInput,
  InternalTransferPackageRow,
  InternalTransferPickingAllocation,
} from "~/services/types";
import { toBrandDateCode } from "~/utils/dateCode";
import {
  internalTransferDateRows,
  internalTransferEntryCapacity,
  internalTransferEntryIsChecked,
  internalTransferPendingQty,
  type InternalTransferDateRow,
  type InternalTransferItemGroup,
} from "~/utils/internalTransferBatch";

const props = defineProps<{
  groups: InternalTransferItemGroup[];
  packages: InternalTransferPackageRow[];
  entries: InternalTransferBatchEntryInput[];
  staleIds: Set<string>;
  disabled: boolean;
}>();

const emit = defineEmits<{
  toggle: [group: InternalTransferItemGroup, checked: boolean];
  edit: [entry: InternalTransferBatchEntryInput];
  remove: [entryId: string];
  manual: [group: InternalTransferItemGroup, row: InternalTransferDateRow];
}>();

const { dateCodeFormatFor, dateCodeRender } = useFlowSteps();
const { t } = useI18n();
const expanded = ref(new Set<string>());

function toggleExpanded(key: string) {
  const next = new Set(expanded.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expanded.value = next;
}

function pending(group: InternalTransferItemGroup) {
  return props.entries.filter((entry) => entry.groupKey === group.key);
}

function checked(group: InternalTransferItemGroup): boolean {
  return internalTransferEntryIsChecked(props.entries, group.key);
}

function showCheckbox(group: InternalTransferItemGroup): boolean {
  return group.shelfableQty > 0 && (checked(group) || internalTransferEntryCapacity(group, props.entries) > 0);
}

function onCheckbox(group: InternalTransferItemGroup, event: Event) {
  emit("toggle", group, (event.target as HTMLInputElement).checked);
}

function groupTitle(group: InternalTransferItemGroup): string {
  return group.wclItemNo ?? group.partNo;
}

function groupAllocations(group: InternalTransferItemGroup): InternalTransferPickingAllocation[] {
  return group.items.flatMap((line) => line.allocations);
}

function groupMeta(group: InternalTransferItemGroup): string[] {
  const selected = internalTransferPendingQty(props.entries, group.key);
  return [
    t("internalTransfer.batch.groupMeta", { part: group.partNo, qty: group.shelfableQty.toLocaleString() }),
    selected
      ? t("internalTransfer.batch.selectedMeta", { qty: selected.toLocaleString() })
      : group.promisedQty
        ? t("internalTransfer.batch.promisedMeta", { qty: group.promisedQty.toLocaleString(), orders: group.promisedOrders.join(", ") })
        : groupSources(group),
  ];
}

function groupChip(group: InternalTransferItemGroup): string | undefined {
  const selected = internalTransferPendingQty(props.entries, group.key);
  if (selected) return t("internalTransfer.batch.selectedChip", { qty: selected.toLocaleString() });
  if (group.shelfableQty === 0) return t(group.promisedQty > 0 ? "internalTransfer.batch.promisedChip" : "internalTransfer.batch.doneChip");
  return undefined;
}

function groupSources(group: InternalTransferItemGroup): string {
  const sources = [
    ...new Set(
      groupAllocations(group)
        .map((allocation) => allocation.shelfCode ?? allocation.receivingBatchNo ?? allocation.ctnNo)
        .filter((value): value is string => Boolean(value))
    ),
  ];
  return sources.join(" / ");
}

function dateRows(group: InternalTransferItemGroup): InternalTransferDateRow[] {
  return internalTransferDateRows(group, props.packages);
}

function dateRowLabel(row: InternalTransferDateRow): string {
  return toBrandDateCode(row.dateCode, dateCodeFormatFor(row.brand), dateCodeRender()) || t("internalTransfer.batch.dateFifo");
}

function entryBatch(entry: InternalTransferBatchEntryInput): string {
  return [entry.dateCode, entry.lotCode, entry.coo, entry.cow].filter(Boolean).join(" · ");
}
</script>

<style scoped>
.select-box {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 2.75rem;
  min-height: 2.75rem;
  cursor: pointer;
}
.select-box input {
  width: 1.35rem;
  height: 1.35rem;
}
.detail-section {
  padding: 0.625rem 0;
  border-top: 1px solid var(--border);
}
.detail-section h4 {
  margin: 0 0 0.5rem;
  font-size: 0.875rem;
}
.detail-heading,
.pending-entry,
.source-line,
.member-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.625rem;
  flex-wrap: wrap;
}
.pending-entry {
  padding: 0.5rem 0;
}
.entry-mode,
.stale {
  margin-left: 0.5rem;
  font-size: 0.75rem;
  color: var(--muted);
}
.stale,
.btn-danger {
  color: var(--danger);
}
.entry-batch {
  margin: 0.2rem 0 0;
  color: var(--muted);
  font-size: 0.8125rem;
}
.entry-actions {
  display: flex;
  gap: 0.375rem;
}
.member-line,
.source-line {
  padding: 0.3rem 0;
  font-size: 0.8125rem;
}
.date-source {
  display: grid;
  gap: 0.2rem;
}
.promised,
.muted {
  color: var(--muted);
}
</style>
