<template>
  <div
    v-if="modelValue && box"
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cn-box-title"
    @click.self="close"
    @keydown.esc="close"
  >
    <div class="modal">
      <div class="modal__header">
        <div>
          <h3 id="cn-box-title">{{ $t('putAway.cn.box.title', { ctnNo: box.ctnNo }) }}</h3>
          <p class="modal__subtitle">
            {{ $t('putAway.cn.box.subtitle', { invoiceNo: box.invoiceNo, boxSeq: box.boxSeq, totalBoxes: box.totalBoxes }) }}
          </p>
        </div>
        <button type="button" class="modal__close" :aria-label="$t('common.close')" @click="close">×</button>
      </div>

      <div class="modal__body">
        <ul class="box-lines">
          <li v-for="line in lines" :key="line.item.id">
            <div
              class="box-line"
              :class="{ 'box-line--pending': (pendingByItem[line.item.id] ?? 0) > 0, 'box-line--done': line.remaining <= 0 }"
            >
              <span class="box-line__main">
                <span class="box-line__part">{{ line.item.wclItemNo || line.item.partNo }}</span>
                <span v-if="line.item.wclItemNo && line.item.wclItemNo !== line.item.partNo" class="box-line__wcl">
                  {{ line.item.partNo }}
                </span>
              </span>
              <span class="box-line__meta">
                <span v-if="line.item.suggestedShelfCode" class="box-line__shelf">
                  {{ line.item.suggestedShelfCode }}
                </span>
                <span class="box-line__qty">
                  <template v-if="line.remaining <= 0">{{ $t('putAway.cn.box.done') }}</template>
                  <template v-else>{{ $t('putAway.cn.box.qty', { remaining: line.remaining, line: line.item.lineQty ?? '?' }) }}</template>
                </span>
                <!-- Batch-accumulation pending qty (scanned/entered this
                     session, not yet staged onto a shelf). -->
                <span v-if="(pendingByItem[line.item.id] ?? 0) > 0" class="box-line__staged">
                  {{ $t('putAway.cn.box.pendingChip', { n: pendingByItem[line.item.id] }) }}
                </span>
                <span v-if="line.staged > 0" class="box-line__staged">
                  {{ $t('putAway.cn.box.scanned', { n: line.staged }) }}
                </span>
                <!-- Committed qty (server put_away_qty) — stays visible after
                     the batch commit resets the staged counter. -->
                <span v-if="(line.putAway ?? 0) > 0" class="box-line__putaway">
                  {{ $t('putAway.cn.box.putAway', { n: line.putAway }) }}
                </span>
                <span v-if="(pendingByItem[line.item.id] ?? 0) > 0 && line.orderQty != null" class="box-line__order">
                  {{ $t('putAway.cn.box.orderTotal', { n: line.orderQty }) }}
                </span>
              </span>
            </div>
          </li>
        </ul>

        <!-- Accumulated pending list: one row per scanned/entered label.
             A shelf scan stages ALL of them onto that shelf in one go. -->
        <div v-if="pendingEntries.length > 0" class="box-pending">
          <p class="box-pending__title">
            {{ $t('putAway.cn.box.pendingTitle', { count: pendingQty }) }}
          </p>
          <ul class="box-pending__list">
            <li v-for="(entry, index) in pendingEntries" :key="index" class="box-pending__row">
              <span class="box-pending__main">
                <span class="box-pending__part">{{ entry.itemKey || entry.partNo }}</span>
                <span v-if="entry.itemKey && entry.itemKey !== entry.partNo" class="box-pending__wcl">
                  {{ entry.partNo }}
                </span>
                <span class="box-pending__batch">
                  <template v-if="entry.dateCode">{{ $t('putAway.cn.box.scannedDateCode', { value: entry.dateCode }) }}</template>
                  <template v-if="entry.lotCode"> · {{ $t('putAway.cn.box.scannedLotCode', { value: entry.lotCode }) }}</template>
                  <template v-if="entry.coo"> · {{ $t('putAway.cn.box.scannedCoo', { value: entry.coo }) }}</template>
                  <template v-if="entry.cow"> · {{ $t('putAway.cn.box.scannedCow', { value: entry.cow }) }}</template>
                  <template v-if="entry.drawingNo"> · {{ $t('putAway.cn.box.scannedDrawingNo', { value: entry.drawingNo }) }}</template>
                </span>
              </span>
              <span class="box-pending__meta">
                <span class="box-pending__qty">{{ $t('putAway.cn.box.pendingQty', { n: entry.qty }) }}</span>
                <button
                  type="button"
                  class="box-pending__remove"
                  :aria-label="$t('putAway.cn.box.removePending')"
                  @click="$emit('remove-pending', index)"
                >×</button>
              </span>
            </li>
          </ul>
        </div>

        <p class="box-hint">{{ $t('putAway.cn.box.hintBatch') }}</p>

        <div class="box-actions">
          <button
            type="button"
            class="box-ocr-btn"
            :disabled="ocrBusy"
            @click="$emit('camera')"
          >
            {{ $t('putAway.cn.box.ocrButton') }}
          </button>
          <button
            type="button"
            class="box-manual-btn"
            @click="manualOpen = !manualOpen"
          >
            {{ $t('putAway.cn.box.manualButton') }}
          </button>
        </div>

        <!-- Manual line entry (no scan): pick the line, type qty; date/lot
             optional. Confirm appends a pending entry exactly like a scan. -->
        <div v-if="manualOpen" class="box-manual">
          <div class="box-manual__field">
            <span>{{ $t('putAway.cn.box.manualPart') }}</span>
            <SearchableSelect
              v-model="manualItemId"
              :options="manualOptions"
              :all-label="$t('putAway.cn.box.manualPickLine')"
              :aria-label="$t('putAway.cn.box.manualPart')"
            />
          </div>
          <label class="box-manual__field">
            <span>{{ $t('putAway.cn.box.manualQty') }}</span>
            <input v-model.number="manualQty" class="box-manual__input" type="number" inputmode="numeric" min="1" step="1" />
          </label>
          <label class="box-manual__field">
            <span>{{ $t('putAway.cn.box.manualDateCode') }}</span>
            <input v-model="manualDateCode" class="box-manual__input" type="text" inputmode="numeric" />
          </label>
          <label class="box-manual__field">
            <span>{{ $t('putAway.cn.box.manualLotCode') }}</span>
            <input v-model="manualLotCode" class="box-manual__input" type="text" />
          </label>
          <button
            type="button"
            class="btn box-manual__confirm"
            :disabled="!manualValid"
            @click="confirmManual"
          >
            {{ $t('putAway.cn.box.manualConfirm') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import SearchableSelect from "~/components/SearchableSelect.vue";
import type { PutAwayExpectedItem } from "~/services/types";

useI18n();

export interface CnBoxDialogLine {
  item: PutAwayExpectedItem;
  /** Pieces staged this session for this line (scans[] may already hold some). */
  staged: number;
  /** remainingQty net of staged — what is still physically in the box. */
  remaining: number;
  /** Whole-order required qty for this product (all lines with the same
   *  part_no) — shown when the line has pending pieces so the operator sees
   *  how much of this part the entire order needs. */
  orderQty?: number | null;
  /** Committed put-away qty (server) — survives the batch commit that
   *  resets `staged`. */
  putAway?: number;
}

/** One accumulated label waiting for the shelf scan (batch-accumulation
 *  mode, spec 2026-12-10-cn-putaway-box-batch-review-manual-design.md). */
export interface CnBoxPendingEntry {
  /** wclItemNo || partNo display identity of the scanned/entered label. */
  itemKey: string;
  partNo: string;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
}

/** Manual-entry payload: the line picked by id (same part on two lines is
 *  ambiguous by part alone), typed qty, optional batch codes. */
export interface CnBoxManualPayload {
  itemId: string;
  qty: number;
  dateCode: string;
  lotCode: string;
}

const props = defineProps<{
  modelValue: boolean;
  box: { invoiceNo: string; ctnNo: string; boxSeq: number; totalBoxes: number } | null;
  lines: CnBoxDialogLine[];
  /** Accumulated pending labels (not yet staged onto a shelf). */
  pendingEntries: CnBoxPendingEntry[];
  /** Pending qty per line item id — drives the per-line pending chip. */
  pendingByItem: Record<string, number>;
  /** Camera OCR capture in flight — disables the camera button. */
  ocrBusy?: boolean;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  /** Camera (OCR) capture of the physical item label. */
  (e: "camera"): void;
  /** Remove one accumulated pending label (index into pendingEntries). */
  (e: "remove-pending", index: number): void;
  /** Manual line entry confirmed. */
  (e: "manual", payload: CnBoxManualPayload): void;
}>();

const pendingQty = computed(() =>
  props.pendingEntries.reduce((sum, e) => sum + e.qty, 0)
);

// --- Manual entry form -------------------------------------------------------
const manualOpen = ref(false);
const manualItemId = ref("");
const manualQty = ref<number | null>(null);
const manualDateCode = ref("");
const manualLotCode = ref("");
const manualTouched = ref(false);

// Line options: only lines with anything left in the box (remaining net of
// staged). The value is the LINE id — the operator picks the line, not the
// part (same part may sit on two lines).
const manualOptions = computed(() =>
  props.lines
    .filter((l) => l.remaining > 0)
    .map((l) => {
      const key = l.item.wclItemNo || l.item.partNo;
      const label =
        l.item.wclItemNo && l.item.wclItemNo !== l.item.partNo
          ? `${key} (${l.item.partNo})`
          : key;
      return { value: l.item.id, label };
    })
);

const manualValid = computed(
  () =>
    manualItemId.value !== "" &&
    typeof manualQty.value === "number" &&
    Number.isInteger(manualQty.value) &&
    manualQty.value > 0
);

watch(
  manualOpen,
  (open) => {
    if (!open) return;
    // Reset on every open; pre-select when the box has a single line left.
    manualTouched.value = false;
    const alive = props.lines.filter((l) => l.remaining > 0);
    manualItemId.value = alive.length === 1 ? alive[0].item.id : "";
    manualQty.value = null;
    manualDateCode.value = "";
    manualLotCode.value = "";
  }
);

function confirmManual() {
  manualTouched.value = true;
  if (!manualValid.value) return;
  emit("manual", {
    itemId: manualItemId.value,
    qty: manualQty.value as number,
    dateCode: manualDateCode.value.trim(),
    lotCode: manualLotCode.value.trim(),
  });
  manualOpen.value = false;
}

function close() {
  emit("update:modelValue", false);
}
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  z-index: 100;
}

.modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  width: 100%;
  max-width: 26rem;
  max-height: 85vh;
  display: flex;
  flex-direction: column;
}

.modal__header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding: 1rem;
  border-bottom: 1px solid var(--border);
}

.modal__header h3 {
  margin: 0;
  font-size: 1.0625rem;
}

.modal__subtitle {
  margin: 0.25rem 0 0;
  font-size: 0.8125rem;
  color: var(--muted);
}

.modal__close {
  background: transparent;
  border: none;
  font-size: 1.5rem;
  line-height: 1;
  color: var(--muted);
  cursor: pointer;
}

.modal__body {
  padding: 0.5rem 1rem 1rem;
  overflow-y: auto;
}

.box-lines {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.box-line {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
}

/* A line with accumulated pending pieces — softer than the old selected
   outline (the accumulation list below carries the detail). */
.box-line--pending {
  border-color: var(--primary);
}

.box-line--done {
  opacity: 0.55;
  text-decoration: line-through;
}

.box-line__main {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.box-line__part {
  font-weight: 600;
  font-size: 0.8125rem;
  word-break: break-word;
}

.box-line__wcl {
  font-size: 0.75rem;
  color: var(--muted);
  word-break: break-word;
}

.box-line__meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.2rem;
  flex-shrink: 0;
}

.box-line__shelf {
  font-size: 0.75rem;
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--muted);
  /* shelf lists can be long ("A0102, A0103, …") — let the pill wrap */
  max-width: 100%;
  word-break: break-word;
}

.box-line__qty {
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
}

.box-line__putaway {
  color: var(--success, #047857);
  font-weight: 600;
  white-space: nowrap;
}
.box-line__staged {
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--primary);
  font-variant-numeric: tabular-nums;
}

.box-line__order {
  font-size: 0.75rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

/* --- Accumulated pending list --- */
.box-pending {
  margin-top: 0.75rem;
  padding: 0.625rem 0.75rem;
  border: 1px dashed var(--primary);
  border-radius: var(--radius);
}

.box-pending__title {
  margin: 0 0 0.5rem;
  font-weight: 600;
  font-size: 0.875rem;
}

.box-pending__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}

.box-pending__row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  padding: 0.375rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
}

.box-pending__main {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  min-width: 0;
}

.box-pending__part {
  font-weight: 600;
  font-size: 0.8125rem;
  word-break: break-word;
}

.box-pending__wcl {
  font-size: 0.75rem;
  color: var(--muted);
  word-break: break-word;
}

.box-pending__batch {
  font-size: 0.75rem;
  color: var(--primary);
  word-break: break-word;
}

.box-pending__meta {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  flex-shrink: 0;
}

.box-pending__qty {
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.box-pending__remove {
  background: transparent;
  border: none;
  color: var(--muted);
  font-size: 1.25rem;
  line-height: 1;
  cursor: pointer;
  padding: 0 0.25rem;
}

.box-hint {
  margin: 0.75rem 0 0;
  font-size: 0.8125rem;
  color: var(--muted);
}

.box-actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.box-ocr-btn,
.box-manual-btn {
  flex: 1;
  padding: 0.625rem 0.75rem;
  border: 1px dashed var(--border);
  border-radius: var(--radius);
  background: transparent;
  color: inherit;
  font: inherit;
}

.box-ocr-btn:disabled {
  opacity: 0.5;
}

.box-manual-btn {
  border-style: solid;
}

/* --- Manual entry form --- */
.box-manual {
  margin-top: 0.75rem;
  padding: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  display: grid;
  gap: 0.625rem;
}

.box-manual__field {
  display: grid;
  gap: 0.25rem;
  font-size: 0.8125rem;
  color: var(--muted);
}

.box-manual__input {
  width: 100%;
  box-sizing: border-box;
  padding: 0.5rem 0.75rem;
  font-size: 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
}

.box-manual__confirm {
  width: 100%;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--primary);
  border-radius: var(--radius);
  background: var(--primary);
  color: #fff;
  font-size: 0.9375rem;
  cursor: pointer;
}

.box-manual__confirm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Keep the SearchableSelect dropdown panels inside the narrow modal card. */
.box-manual :deep(.ssel-panel) {
  width: 100%;
  min-width: 0;
  max-width: none;
}
.box-manual :deep(.ssel-item),
.box-manual :deep(.ssel-item-label) {
  white-space: normal;
}
</style>
