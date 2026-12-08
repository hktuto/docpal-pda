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
              :class="{ 'box-line--selected': line.item.id === selectedItemId, 'box-line--done': line.remaining <= 0 }"
            >
              <span class="box-line__main">
                <span class="box-line__part">{{ line.item.wclItemNo || line.item.partNo }}</span>
                <span v-if="line.item.wclItemNo && line.item.wclItemNo !== line.item.partNo" class="box-line__wcl">
                  {{ line.item.partNo }}
                </span>
                <!-- Selected via a physical item QR scan: show the scanned
                     batch identity so the operator can verify before the
                     shelf scan. -->
                <span v-if="line.item.id === selectedItemId && selectedBatch" class="box-line__batch">
                  <template v-if="selectedBatch.dateCode">{{ $t('putAway.cn.box.scannedDateCode', { value: selectedBatch.dateCode }) }}</template>
                  <template v-if="selectedBatch.lotCode"> · {{ $t('putAway.cn.box.scannedLotCode', { value: selectedBatch.lotCode }) }}</template>
                  <template v-if="selectedBatch.coo"> · {{ $t('putAway.cn.box.scannedCoo', { value: selectedBatch.coo }) }}</template>
                  <template v-if="selectedBatch.cow"> · {{ $t('putAway.cn.box.scannedCow', { value: selectedBatch.cow }) }}</template>
                  <template v-if="selectedBatch.drawingNo"> · {{ $t('putAway.cn.box.scannedDrawingNo', { value: selectedBatch.drawingNo }) }}</template>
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
                <span v-if="line.staged > 0" class="box-line__staged">
                  {{ $t('putAway.cn.box.scanned', { n: line.staged }) }}
                </span>
                <!-- Committed qty (server put_away_qty) — stays visible after
                     the batch commit resets the staged counter. -->
                <span v-if="(line.putAway ?? 0) > 0" class="box-line__putaway">
                  {{ $t('putAway.cn.box.putAway', { n: line.putAway }) }}
                </span>
                <span v-if="line.item.id === selectedItemId && line.orderQty != null" class="box-line__order">
                  {{ $t('putAway.cn.box.orderTotal', { n: line.orderQty }) }}
                </span>
              </span>
            </div>
          </li>
        </ul>
        <p class="box-hint">{{ $t('putAway.cn.box.hint') }}</p>
        <button
          type="button"
          class="box-ocr-btn"
          :disabled="ocrBusy"
          @click="$emit('camera')"
        >
          {{ $t('putAway.cn.box.ocrButton') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { PutAwayExpectedItem } from "~/services/types";

useI18n();

export interface CnBoxDialogLine {
  item: PutAwayExpectedItem;
  /** Pieces staged this session for this line (scans[] may already hold some). */
  staged: number;
  /** remainingQty net of staged — what is still physically in the box. */
  remaining: number;
  /** Whole-order required qty for this product (all lines with the same
   *  part_no) — shown when the line is selected so the operator sees how
   *  much of this part the entire order needs. */
  orderQty?: number | null;
  /** Committed put-away qty (server) — survives the batch commit that
   *  resets `staged`. */
  putAway?: number;
}

/** Batch identity decoded from the selected line's physical item QR. */
export interface CnBoxScannedBatch {
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
}

defineProps<{
  modelValue: boolean;
  box: { invoiceNo: string; ctnNo: string; boxSeq: number; totalBoxes: number } | null;
  lines: CnBoxDialogLine[];
  selectedItemId: string | null;
  selectedBatch?: CnBoxScannedBatch | null;
  /** Camera OCR capture in flight — disables the camera button. */
  ocrBusy?: boolean;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  /** Camera (OCR) capture of the physical item label. */
  (e: "camera"): void;
}>();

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

.box-line--selected {
  border-color: var(--primary);
  outline: 2px solid var(--primary);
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

.box-ocr-btn {
  width: 100%;
  margin-top: 0.75rem;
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

.box-line__batch {
  font-size: 0.75rem;
  color: var(--primary);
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

.box-hint {
  margin: 0.75rem 0 0;
  font-size: 0.8125rem;
  color: var(--muted);
}
</style>
