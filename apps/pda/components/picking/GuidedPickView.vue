<template>
  <div class="guided">
    <p v-if="transferPendingParts.length" class="guided__transfer-note">
      {{ $t('picking.guided.transferNote', { count: transferPendingParts.length }) }}
    </p>

    <!-- All locations done / not yet allocated: an order with no usable
         allocations (never re-allocated) has no steps either — that is a
         waiting state, not completion. -->
    <div v-if="steps.length === 0" class="guided__done">
      <template v-if="noAllocations">
        <p class="guided__done-title">{{ $t('picking.guided.waitingAllocation') }}</p>
      </template>
      <template v-else>
        <div class="guided__done-icon">✓</div>
        <p class="guided__done-title">{{ $t('picking.guided.allDone') }}</p>
        <p class="guided__done-hint">{{ $t('picking.guided.donePrompt') }}</p>
      </template>
    </div>

    <template v-else-if="current">
      <!-- Pick state: the operator scanned a shelf and it still has work —
           show exactly what to scan and how many, whichever step it is. -->
      <div
        v-if="activeStep"
        class="guided__card guided__card--picking"
      >
        <p class="guided__shelf-label">{{ $t('picking.guided.shelfLabel') }} {{ activeStep.shelfCode }}</p>
        <!-- <p class="guided__shelf-name">{{ activeStep.shelfCode }}</p> -->
        <p class="guided__prompt">{{ $t('picking.guided.scanItemsPrompt', { count: fmtK(activeStep.totalQty) }) }}</p>
        <ul class="guided__entries">
          <li v-for="(entry, i) in activeStep.entries" :key="i" class="guided__entry">
            <span class="guided__entry-main">
              <span class="guided__entry-part">{{ entry.wclItemNo ?? entry.partNo }}</span>
              <span v-if="labelDateCode(entry.dateCode, entry.brand)" class="guided__entry-date">{{ labelDateCode(entry.dateCode, entry.brand) }}</span>
            </span>
            <span class="guided__entry-qty">×{{ fmtK(entry.qty) }} ({{ fmtK(entry.scannedQty) }}/{{ fmtK(entry.scannedQty + entry.qty) }})</span>
          </li>
        </ul>
      </div>

      <!-- Go-to state: where to walk to next + what to scan there. -->
      <div v-else class="guided__card" :class="{ 'guided__card--dock': current.kind === 'dock' }">
        <p class="guided__go-label">{{ $t('picking.guided.goTo') }}
        </p>
        <template v-if="current.kind === 'shelf'">
          <p class="guided__shelf-name">{{ current.shelfCode ?? $t('picking.guided.noShelf') }}</p>
          <p class="guided__prompt">
            {{ current.shelfCode ? $t('picking.guided.scanShelfPrompt', { shelf: current.shelfCode }) : $t('picking.guided.scanItemsPrompt', { count: fmtK(current.totalQty) }) }}
          </p>
        </template>
        <template v-else>
          <p class="guided__dock-name">
            <span v-if="current.batchNo">{{ $t('picking.guided.batchLabel') }} {{ current.batchNo }}</span>
            <span v-else>{{ $t('picking.guided.dockLabel') }}</span>
          </p>
          <p v-if="current.cartonNo" class="guided__carton-name">{{ $t('picking.guided.cartonLabel') }} {{ current.cartonNo }}</p>
          <p class="guided__prompt">
            {{ current.cartonNo ? $t('picking.guided.scanCartonPrompt', { carton: current.cartonNo }) : $t('picking.guided.scanItemsPrompt', { count: fmtK(current.totalQty) }) }}
          </p>
        </template>
        <!-- <ul class="guided__entries">
          <li v-for="(entry, i) in current.entries" :key="i" class="guided__entry">
            <span class="guided__entry-main">
              <span class="guided__entry-part">{{ entry.wclItemNo ?? entry.partNo }}</span>
              <span v-if="labelDateCode(entry.dateCode, entry.brand)" class="guided__entry-date">{{ labelDateCode(entry.dateCode, entry.brand) }}</span>
            </span>
            <span class="guided__entry-qty">×{{ fmtK(entry.qty) }} ({{ fmtK(entry.scannedQty) }}/{{ fmtK(entry.scannedQty + entry.qty) }})</span>
          </li>
        </ul> -->
      </div>

      <!-- Remaining steps after the current one. -->
      <div v-if="steps.length > 1" class="guided__upcoming">
        <p class="guided__upcoming-title">{{ $t('picking.guided.upcoming', { count: steps.length - 1 }) }}</p>
        <ul>
          <li v-for="step in steps.slice(1)" :key="step.key">
            <template v-if="step.kind === 'shelf'">{{ step.shelfCode ?? $t('picking.guided.noShelf') }}</template>
            <template v-else>{{ step.batchNo ?? $t('picking.guided.dockLabel') }}{{ step.cartonNo ? ` / ${step.cartonNo}` : '' }}</template>
          </li>
        </ul>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import type { GuidedStep } from "~/composables/useGuidedPicking";

/**
 * Guided picking view (spec 2026-12-01-picking-guided-scan-mode): the
 *傻瓜式 walk screen — big "where to go next" card, then the pick screen
 * with per-part countdowns. Scan handling stays in the page's deliverScan;
 * this component is presentation only.
 */
const props = defineProps<{
  steps: GuidedStep[];
  current: GuidedStep | null;
  pendingShelf: { label: string; shelfCode: string | null; boxId: string | null } | null;
  transferPendingParts: string[];
  /** True when the order carries no usable allocations yet (never
   *  re-allocated) — an empty steps list then means waiting, not done. */
  noAllocations?: boolean;
}>();

// The pick state matches the sticky shelf against ANY remaining step — the
// operator may scan shelves in any order. When the scanned shelf's step is
// gone (fully scanned), activeStep is null and the go-to card of steps[0]
// (the next location) takes over.
const activeStep = computed(() =>
  props.pendingShelf?.shelfCode
    ? props.steps.find(
        (s) => s.kind === "shelf" && s.shelfCode === props.pendingShelf!.shelfCode
      ) ?? null
    : null
);

const current = computed(() => props.steps[0] ?? null);

// Date code renders in the label format (canonical YYWW stored source-side);
// parenthetical default-format hint when the brand format differs from the
// warehouse default (2026-12-18 owner rule 1).
const { dateCodeDisplayFor } = useFlowSteps();
function labelDateCode(code: string | null | undefined, brand?: string | null): string {
  return code ? dateCodeDisplayFor(brand, code) || code : "";
}

/** 7000 → "7K", 2600 → "2.6K", 800 → "800". */
function fmtK(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  const rounded = Math.round(k * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}K`;
}
</script>

<style scoped>
.guided__card {
  background-color: #edf8f1;
  border: 2px solid var(--primary, #2563eb);
  border-radius: 0.75rem;
  padding: 1.25rem 1rem;
  margin-bottom: 1rem;
}

.guided__card--picking {
  border-color: #16a34a;
  background-color: #edf8f1;
}

.guided__card--dock {
  border-color: #d97706;
}

.guided__go-label,
.guided__shelf-label {
  font-size: 0.875rem;
  color: var(--muted, #6b7280);
  margin-bottom: 0.25rem;
}

.guided__shelf-name,
.guided__dock-name,
.guided__carton-name {
  font-size: 2.25rem;
  font-weight: 800;
  line-height: 1.15;
  color: var(--text, #111827);
  margin-bottom: 0.5rem;
  word-break: break-all;
}

.guided__carton-name {
  font-size: 1.5rem;
  color: #b45309;
}

.guided__prompt {
  font-size: 1rem;
  font-weight: 600;
  color: var(--text, #111827);
  margin-bottom: 0.75rem;
}

.guided__entries {
  list-style: none;
  padding: 0;
  margin: 0;
}

.guided__entry {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.25rem;
  padding: 0.5rem 0.25rem;
  border-top: 1px solid var(--muted-light, #e5e7eb);
  font-size: 1.05rem;
}

.guided__entry-main {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  min-width: 0;
}

.guided__entry-date {
  font-size: 0.8125rem;
  color: var(--muted, #6b7280);
  font-weight: 600;
  letter-spacing: 0.02em;
}

.guided__entry-part {
  word-break: break-all;
}

.guided__entry-qty {
  font-weight: 700;
  color: var(--primary, #2563eb);
}

.guided__upcoming {
  background: var(--bg, #fff);
  border: 1px solid var(--muted-light, #e5e7eb);
  border-radius: 0.5rem;
  padding: 0.75rem 1rem;
}

.guided__upcoming-title {
  font-size: 0.875rem;
  color: var(--muted, #6b7280);
  margin-bottom: 0.25rem;
}

.guided__upcoming ul {
  list-style: none;
  padding: 0;
  margin: 0;
  font-size: 0.95rem;
}

.guided__upcoming li {
  padding: 0.25rem 0;
}

.guided__done {
  text-align: center;
  background: #f0fdf4;
  border: 2px solid #16a34a;
  border-radius: 0.75rem;
  padding: 2rem 1rem;
}

.guided__done-icon {
  font-size: 3rem;
  color: #16a34a;
}

.guided__done-title {
  font-size: 1.25rem;
  font-weight: 700;
  color: #166534;
  margin-bottom: 0.25rem;
}

.guided__done-hint {
  font-size: 0.95rem;
  color: #166534;
}

.guided__transfer-note {
  font-size: 0.875rem;
  color: #92400e;
  background: #fef3c7;
  border: 1px solid #f59e0b;
  border-radius: 0.375rem;
  padding: 0.5rem 0.75rem;
  margin-bottom: 1rem;
}
</style>
