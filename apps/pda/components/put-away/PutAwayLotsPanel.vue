<template>
  <div class="lots-panel">
    <!-- <h2 class="section-title">{{ $t('putAway.lotsPanel.title') }}</h2> -->
    <p v-if="groups.length === 0" class="empty">{{ emptyText ?? $t('common.noLots') }}</p>

    <div
      v-for="group in groups"
      :key="group.key"
      :data-item-id="group.key"
      class="card"
      :class="{ 'card--armed': armedItemId === group.key, 'card--done': isDone(group) }"
    >
      <div v-if="armedItemId === group.key" class="armed-banner">
        <span class="armed-badge">{{ $t('putAway.lotsPanel.armedBadge') }}</span>
        <span class="armed-hint">{{ $t('putAway.lotsPanel.armedHint') }}</span>
      </div>

      <AppListRow
        :expandable="isExpandable(group)"
        :expanded="expandedItems.has(group.key)"
        :title="groupTitle(group)"
        :meta="[fieldsMeta(group), progressMeta(group)]"
        :chip-text="isDone(group) ? $t('putAway.lotsPanel.done') : undefined"
        chip-class="badge--done"
        :warn-text="!isDone(group) && group.allocatedQty > 0
          ? $t('putAway.lotsPanel.allocatedChip', { qty: group.allocatedQty })
          : undefined"
        :done="isDone(group)"
        @toggle="toggleExpand(group.key)"
      >
        <!-- Skip-scan selection (spec 2026-11-04): checking a group means
             "shelve the whole remaining qty of this part" — the next shelf
             scan commits it without label scans. Sits in the leading slot,
             outside the expand-toggle button. -->
        <template v-if="skipScan && !isDone(group)" #leading>
          <label class="select-box" :aria-label="$t('putAway.skipScan.selectAll', { part: groupTitle(group) })">
            <input
              type="checkbox"
              :checked="selectedKeys.has(group.key)"
              @change="emit('toggle-select', group)"
            />
          </label>
        </template>
        <DetailRow
          v-for="field in detailConfig.expandedFields"
          :key="field"
          :label="$t(`viewConfig.fields.${field}`)"
          :value="putAwayGroupFieldValue(field, group)"
        />
        <div v-for="line in group.items" :key="line.id" class="line-detail">
          <div v-if="group.items.length > 1" class="member-line">
            <span class="member-line__part">{{ line.partNo }}</span>
            <span>{{ $t('viewConfig.fields.remaining_qty') }}: {{ line.remainingQty }}</span>
            <span v-if="line.ctnNo" class="member-line__carton">
              {{ $t('viewConfig.fields.box_id') }} {{ line.ctnNo }}
            </span>
            <span class="member-line__batch">
              {{ putAwayItemFieldValue('date_code', line) }} / {{ putAwayItemFieldValue('lot_code', line) }} / {{ putAwayItemFieldValue('coo', line) }} / {{ putAwayItemFieldValue('cow', line) }}
            </span>
          </div>
          <div v-if="!scansByItem[line.id]?.length && group.items.length === 1" class="empty">
            {{ $t('putAway.lotsPanel.noScans') }}
          </div>
          <div
            v-for="scan in scansByItem[line.id]"
            :key="scan.id"
            class="scan-row"
            :class="{ 'scan-row--shelved': !!scan.shelfCode }"
          >
            <div class="scan-info">
              <span>{{ scan.qty }} {{ $t('common.pcs') }}</span>
              <span class="scan-meta">
                {{ scan.dateCode || $t('common.stateNone') }} / {{ scan.lotCode || $t('common.stateNone') }} / {{ scan.coo || $t('common.stateNone') }} / {{ scan.cow || $t('common.stateNone') }}
              </span>
              <span v-if="scan.shelfCode" class="scan-shelf">
                {{ scan.shelfCode }}<template v-if="scan.boxId"> / {{ scan.boxId }}</template>
              </span>
            </div>
            <div class="scan-actions">
              <template v-if="!scan.shelfCode">
                <button
                  class="btn btn--small"
                  :disabled="!shelfCode || addingScan[scan.id] || removingScan[scan.id]"
                  @click="emit('add-to-shelf', scan.id)"
                >
                  <template v-if="addingScan[scan.id]">
                    <InlineSpinner /> {{ $t('putAway.pendingPanel.addingToShelf') }}
                  </template>
                  <template v-else>
                    {{ $t('putAway.pendingPanel.addToShelf') }}
                  </template>
                </button>
                <button
                  class="btn btn--small btn--secondary"
                  :disabled="addingScan[scan.id] || removingScan[scan.id]"
                  @click="emit('remove-scan', scan.id)"
                >
                  <template v-if="removingScan[scan.id]">
                    <InlineSpinner /> {{ $t('putAway.lotsPanel.removingScan') }}
                  </template>
                  <template v-else>
                    {{ $t('putAway.lotsPanel.removeScan') }}
                  </template>
                </button>
              </template>
              <button
                v-else
                class="btn btn--small btn--secondary"
                :disabled="removingScan[scan.id]"
                @click="emit('remove-from-shelf', scan)"
              >
                <template v-if="removingScan[scan.id]">
                  <InlineSpinner /> {{ $t('putAway.lotsPanel.removingFromShelf') }}
                </template>
                <template v-else>
                  {{ $t('putAway.lotsPanel.removeFromShelf') }}
                </template>
              </button>
            </div>
          </div>
        </div>
      </AppListRow>

      <div v-if="!isDone(group)" class="lot-actions">
        <button
          class="btn btn--small"
          :disabled="scanning"
          @click="emit('scan', group)"
        >
          {{ $t('putAway.lotsPanel.scan') }}
        </button>
        <button
          class="btn btn--small"
          :class="armedItemId === group.key ? '' : 'btn--ghost'"
          :disabled="scanning"
          @click="emit('arm-scan', group)"
        >
          {{ armedItemId === group.key ? $t('putAway.lotsPanel.gunScanDisarm') : $t('putAway.lotsPanel.gunScan') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import AppListRow from "~/components/AppListRow.vue";
import InlineSpinner from "~/components/InlineSpinner.vue";
import { IDENTITY_DETAIL_FIELDS, putAwayItemFieldValue } from "~/utils/viewConfig";
import {
  putAwayGroupFieldValue,
  putAwayGroupSuggestion,
  putAwayGroupDone,
  type PutAwayItemGroup,
} from "~/utils/putAwayGroups";
import type { PutAwayScan } from "~/services/types";

interface Props {
  groups: PutAwayItemGroup[];
  /** Pending (not yet shelved) scans — listed inside each item's expanded
   *  detail, under the matching invoice line. */
  scans: PutAwayScan[];
  /** Selected shelf: enables the per-scan "Add to shelf" action. */
  shelfCode: string | null;
  scanning: boolean;
  addingScan: Record<string, boolean>;
  removingScan: Record<string, boolean>;
  expandedItems: Set<string>;
  armedItemId: string | null;
  /** Skip-scan mode (flow config steps.put-away.skipScan, spec 2026-11-04):
   *  not-done groups render a leading checkbox; checking one selects the
   *  whole part for shelve-without-scanning. */
  skipScan: boolean;
  selectedKeys: Set<string>;
  /** Overrides the empty-list message — the hide-done toggle swaps in an
   *  "all items are put away" note when everything got filtered out. */
  emptyText?: string;
}

const props = defineProps<Props>();

// The card follows the same pdaViewConfig-driven design as the receiving /
// picking detail rows (spec 2026-10-04): the identity field is the title,
// the collapsed meta line renders the configured itemFields ("Label: value"
// segments, empty values omitted — `suggested_shelf` renders the group
// suggestion) + a Total/Scanned/Put-away progress line, the expanded block
// renders the configured expandedFields, the member lines of multi-line
// part groups, and the group's pending scans. Cards are part GROUPS
// (spec 2026-10-05): qty fields sum, batch fields join.
const { t } = useI18n();
const { viewConfig } = useViewConfig();
const detailConfig = computed(() => viewConfig.value.putAwayDetail);

const emit = defineEmits<{
  scan: [group: PutAwayItemGroup];
  "arm-scan": [group: PutAwayItemGroup];
  "add-to-shelf": [scanId: string];
  "remove-scan": [scanId: string];
  "remove-from-shelf": [scan: PutAwayScan];
  "toggle-select": [group: PutAwayItemGroup];
  "update:expandedItems": [value: Set<string>];
}>();

const scansByItem = computed(() => {
  const map: Record<string, PutAwayScan[]> = {};
  for (const scan of props.scans) {
    if (!scan.receivingInvoiceItemId) continue;
    if (!map[scan.receivingInvoiceItemId]) map[scan.receivingInvoiceItemId] = [];
    map[scan.receivingInvoiceItemId].push(scan);
  }
  return map;
});

function isExpandable(group: PutAwayItemGroup): boolean {
  return (
    detailConfig.value.expandedFields.length > 0 ||
    group.items.length > 1 ||
    group.stagedQty > 0 ||
    isDone(group)
  );
}

/** Fully put away: every member line scanned/shelved up to the qty this flow
 *  handles (received − picked) and nothing staged. Deliberately does NOT
 *  follow the backend remainingQty (which nets out allocations) — a part
 *  whose stock was allocated to picking must not read as Done while the
 *  operator has unscanned pieces; an "allocated" chip explains the gap.
 *  Done groups stay on the list — dimmed, with a done chip — and no longer
 *  offer scan actions. Same predicate the hide-done toggle filters on. */
function isDone(group: PutAwayItemGroup): boolean {
  return putAwayGroupDone(group);
}

function groupTitle(group: PutAwayItemGroup): string {
  const fields = detailConfig.value.itemFields;
  if (fields.includes("part_no") && !fields.includes("wcl_item_no")) return group.partNo;
  return (group.wclItemNo ?? group.partNo) || t("common.noData");
}

// Collapsed meta line 1: the configured item fields. suggested_shelf gets
// the dedicated group suggestion (distinct shelves, single box appended).
// The carton (箱號) rides along when any member line carries one — rendered
// here rather than only via pdaViewConfig so warehouses whose stored config
// predates the box_id field still see which physical carton to pick up.
function fieldsMeta(group: PutAwayItemGroup): string {
  const segments: string[] = [];
  for (const field of detailConfig.value.itemFields) {
    if (IDENTITY_DETAIL_FIELDS.has(field)) continue;
    if (field === "suggested_shelf") {
      const suggestion = putAwayGroupSuggestion(group);
      if (suggestion) segments.push(`${t("viewConfig.fields.suggested_shelf")}: ${suggestion}`);
      continue;
    }
    const value = putAwayGroupFieldValue(field, group);
    if (value === "—") continue;
    segments.push(`${t(`viewConfig.fields.${field}`)}: ${value}`);
  }
  const cartons = [
    ...new Set(group.items.map((i) => (i.ctnNo ?? "").trim()).filter((v) => v !== "")),
  ];
  if (cartons.length > 0) {
    segments.push(`${t("viewConfig.fields.box_id")}: ${cartons.join(" / ")}`);
  }
  return segments.join(" · ");
}

// Collapsed meta line 2: the put-away progress triplet.
function progressMeta(group: PutAwayItemGroup): string {
  return [
    `${t("putAway.lotsPanel.totalQty")}: ${group.lineQty ?? "—"}`,
    `${t("putAway.lotsPanel.scannedQty")}: ${group.putAwayQty + group.stagedQty}`,
    `${t("putAway.lotsPanel.boxedQty")}: ${group.putAwayQty}`,
  ].join(" · ");
}

function toggleExpand(groupKey: string) {
  const next = new Set(props.expandedItems);
  if (next.has(groupKey)) {
    next.delete(groupKey);
  } else {
    next.add(groupKey);
  }
  emit("update:expandedItems", next);
}
</script>

<style scoped>
.lots-panel {
  margin-top: 1.5rem;
}

.section-title {
  margin: 0 0 1rem;
  font-size: 1rem;
}

.lot-actions {
  margin-top: 0.75rem;
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.card--armed {
  border: 2px solid var(--primary);
}

.card--done {
  opacity: 0.55;
}

.select-box {
  display: flex;
  align-items: center;
  padding: 0 0.5rem 0 0.125rem;
  cursor: pointer;
}

.select-box input {
  width: 1.375rem;
  height: 1.375rem;
  accent-color: var(--primary);
  cursor: pointer;
}

.armed-banner {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-bottom: 0.5rem;
}

.armed-badge {
  font-size: 0.75rem;
  font-weight: 600;
  color: #fff;
  background: var(--primary);
  border-radius: 0.25rem;
  padding: 0.125rem 0.375rem;
}

.armed-hint {
  font-size: 0.8rem;
  color: var(--muted);
}

.line-detail {
  margin-top: 0.5rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--border);
}

.line-detail:first-of-type {
  margin-top: 0;
  padding-top: 0;
  border-top: none;
}

.member-line {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.375rem 0;
  font-size: 0.875rem;
  font-weight: 600;
}

.member-line__part {
  font-weight: 600;
}

.member-line__batch {
  color: var(--muted);
  font-weight: 400;
}

.member-line__carton {
  color: var(--primary);
}

.scan-row {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.5rem 0;
  border-bottom: 1px solid var(--border);
}

.scan-row--shelved {
  opacity: 0.85;
}

.scan-shelf {
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--primary);
}

.scan-row:last-child {
  border-bottom: none;
}

.scan-info {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  font-size: 0.875rem;
  align-items: center;
}

.scan-meta {
  color: var(--muted);
}

.scan-actions {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
  align-items: center;
}

.empty {
  margin: 0.25rem 0;
  font-size: 0.875rem;
}
</style>
