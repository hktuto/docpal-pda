<template>
  <div
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cn-pending-scan-title"
    @click.self="emit('close')"
    @keydown.esc="emit('close')"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="cn-pending-scan-title">{{ $t('putAway.cn.pendingScan.title') }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('actions.close')" @click="emit('close')">×</button>
      </div>

      <div class="modal__body">
        <p class="subtitle">{{ $t('putAway.cn.pendingScan.hint') }}</p>

        <template v-if="groups.length > 0">
          <ul class="pending-scan__list">
            <li v-for="group in groups" :key="group.partNo">
              <button type="button" class="pending-scan__group" @click="toggleGroup(group.partNo)">
                <span class="pending-scan__part">
                  {{ group.label }}
                  <!-- Recommended shelf for this part (owner 2026-12-11):
                       from the expected items' suggestedShelfCode — hidden
                       when the part has none. -->
                  <span v-if="suggestionOf(group.partNo)" class="pending-scan__suggested">
                    {{ $t('putAway.cn.pendingScan.suggested', { shelves: suggestionOf(group.partNo) }) }}
                  </span>
                </span>
                <span class="pending-scan__summary">
                  {{ $t('putAway.cn.pendingScan.groupQty', { count: group.scans.length, qty: fmtQty(group.total) }) }}
                </span>
                <!-- Order-level requirement for this part (owner 2026-12-08:
                     要見到張單要掃幾多，唔止已掃幾多). -->
                <span v-if="requiredOf(group.partNo) != null" class="pending-scan__required">
                  {{ $t('putAway.cn.pendingScan.required', { qty: fmtQty(requiredOf(group.partNo)!) }) }}
                </span>
                <span class="pending-scan__chevron" :class="{ 'pending-scan__chevron--open': expanded.has(group.partNo) }">▾</span>
              </button>
              <ul v-if="expanded.has(group.partNo)" class="pending-scan__details">
                <li v-for="scan in group.scans" :key="scan.id" class="pending-scan__detail">
                  <span class="pending-scan__detail-part">
                    {{ scan.wclItemNo?.trim() || group.partNo }}<span v-if="scan.dateCode" class="pending-scan__dc">({{ scan.dateCode }})</span>
                  </span>
                  <span class="pending-scan__detail-qty">{{ fmtQty(scan.qty) }}</span>
                  <button type="button" class="pending-scan__remove" :aria-label="$t('putAway.cn.pendingScan.remove')" @click="emit('remove', scan.id)">×</button>
                </li>
              </ul>
            </li>
          </ul>

          <p class="pending-scan__total">
            {{ $t('putAway.cn.pendingScan.total', { count: totalQty }) }}
          </p>
        </template>
        <p v-else class="pending-scan__empty">{{ $t('putAway.cn.pendingScan.empty') }}</p>

        <div class="actions">
          <button type="button" class="btn btn--secondary" @click="emit('close')">
            {{ $t('actions.close') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { PutAwayScan } from "~/services/types";

/** CN put-away pending-scan dialog (spec
 *  2026-12-04-cn-putaway-pending-scan-dialog-design.md; display amended
 *  2026-12-04 after warehouse feedback): scanned-but-not-yet-shelved pieces
 *  collapse to ONE row per part — "N pcs / total" — and tapping the chevron
 *  expands that part's individual scans (part (date code) / qty / × remove).
 *  Keep scanning to accumulate, then scan a shelf to put every piece onto it
 *  in one go (the existing selectShelf claim); an empty list auto-closes
 *  the dialog (watch in the page). */

const props = defineProps<{
  scans: PutAwayScan[];
  /** Whole-order required qty per part_no — shown per group so the operator
   *  sees how much the order needs, not just what is staged. */
  requiredByPart?: Record<string, number>;
  /** Recommended shelf per part_no (owner 2026-12-11) — the page joins the
   *  expected items' suggestedShelfCode values; hidden when absent. */
  suggestedByPart?: Record<string, string>;
}>();

function requiredOf(partNo: string): number | null {
  const v = props.requiredByPart?.[partNo];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function suggestionOf(partNo: string): string | null {
  const v = props.suggestedByPart?.[partNo]?.trim();
  return v || null;
}

const emit = defineEmits<{
  (e: "remove", scanId: string): void;
  (e: "close"): void;
}>();

interface PendingScanGroup {
  partNo: string;
  /** Display label: the master's wcl item no when the scan carried one
   *  (owner 2026-12-11 — part_no shows the TE AMP() wrapper form). */
  label: string;
  scans: PutAwayScan[];
  total: number;
}

// One group per part in first-scan order; the scans keep their staging
// order inside the group.
const groups = computed<PendingScanGroup[]>(() => {
  const order: string[] = [];
  const byPart = new Map<string, PutAwayScan[]>();
  for (const scan of props.scans) {
    let list = byPart.get(scan.partNo);
    if (!list) {
      list = [];
      byPart.set(scan.partNo, list);
      order.push(scan.partNo);
    }
    list.push(scan);
  }
  return order.map((partNo) => {
    const scans = byPart.get(partNo)!;
    return {
      partNo,
      label: scans[0]?.wclItemNo?.trim() || partNo,
      scans,
      total: scans.reduce((sum, s) => sum + s.qty, 0),
    };
  });
});

const totalQty = computed(() => props.scans.reduce((sum, s) => sum + s.qty, 0));

// Expanded part keys; a group disappears when its scans are removed, so
// prune stale keys on render input change.
const expanded = ref<Set<string>>(new Set());
watch(
  () => props.scans,
  () => {
    if (expanded.value.size === 0) return;
    const alive = new Set(props.scans.map((s) => s.partNo));
    if ([...expanded.value].some((k) => !alive.has(k))) {
      expanded.value = new Set([...expanded.value].filter((k) => alive.has(k)));
    }
  }
);

function toggleGroup(partNo: string) {
  const next = new Set(expanded.value);
  if (next.has(partNo)) next.delete(partNo);
  else next.add(partNo);
  expanded.value = next;
}

/** Compact qty: 10000 → "10K", 10500 → "10.5K", 30000 → "30K"; small
 *  quantities stay plain (Chrome 101-safe string math). */
function fmtQty(qty: number): string {
  if (qty < 1000) return String(qty);
  const k = Math.round(qty / 100) / 10; // one decimal, .0 dropped below
  return `${String(k).replace(/\.0$/, "")}K`;
}
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: #00000080;
}
.modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  max-height: 90vh;
  max-width: calc(100vw - 2rem);
  overflow-y: auto;
  width: 100%;
}
.modal__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 1rem;
  border-bottom: 1px solid var(--border);
}
.modal__header h3 {
  margin: 0;
}
.modal__close {
  background: transparent;
  border: none;
  color: var(--muted);
  cursor: pointer;
  font-size: 1.5rem;
  line-height: 1;
}
.modal__body {
  padding: 1rem;
}
.subtitle {
  color: var(--muted);
  font-size: 0.875rem;
  margin: 0 0 1rem;
}
.pending-scan__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}
.pending-scan__group {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  text-align: left;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--border, #d0d5dd);
  border-radius: 0.5rem;
  background: var(--surface, #fff);
  font: inherit;
  font-weight: 600;
  color: inherit;
  cursor: pointer;
}
.pending-scan__part {
  flex: 1;
  word-break: break-word;
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}
.pending-scan__suggested {
  font-weight: 400;
  font-size: 0.75rem;
  color: var(--muted);
}
.pending-scan__summary {
  font-weight: 400;
  font-size: 0.8125rem;
  color: var(--text-secondary, #475467);
  white-space: nowrap;
}
.pending-scan__required {
  font-weight: 600;
  font-size: 0.8125rem;
  color: var(--primary, #0f766e);
  white-space: nowrap;
}
.pending-scan__chevron {
  color: var(--muted);
  transition: transform 0.15s;
}
.pending-scan__chevron--open {
  transform: rotate(180deg);
}
.pending-scan__details {
  list-style: none;
  margin: 0.25rem 0 0;
  padding: 0 0 0 0.75rem;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}
.pending-scan__detail {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.375rem 0.625rem;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 0.375rem;
  font-size: 0.8125rem;
}
.pending-scan__detail-part {
  flex: 1;
  word-break: break-word;
}
.pending-scan__dc {
  color: var(--muted);
  margin-left: 0.25rem;
}
.pending-scan__detail-qty {
  white-space: nowrap;
}
.pending-scan__remove {
  background: transparent;
  border: none;
  color: var(--muted);
  font-size: 1.25rem;
  line-height: 1;
  cursor: pointer;
  padding: 0 0.25rem;
}
.pending-scan__empty {
  color: var(--muted);
  font-size: 0.875rem;
  margin: 0;
}
.pending-scan__total {
  margin: 0.75rem 0 0;
  font-weight: 600;
}
.actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 1rem;
}
.actions .btn {
  flex: 1;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  font-size: 0.9375rem;
  cursor: pointer;
}
.btn--secondary {
  background: var(--surface);
  border-color: var(--border);
  color: var(--text);
}
</style>
