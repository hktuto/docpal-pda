<template>
  <div
    v-if="modelValue"
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cn-box-review-title"
    @click.self="cancel"
    @keydown.esc="cancel"
  >
    <div class="modal">
      <div class="modal__header">
        <div>
          <h3 id="cn-box-review-title">{{ $t('putAway.cn.box.reviewTitle') }}</h3>
          <p class="modal__subtitle">{{ $t('putAway.cn.box.reviewSubtitle') }}</p>
        </div>
        <button type="button" class="modal__close" :aria-label="$t('common.close')" @click="cancel">×</button>
      </div>

      <div class="modal__body">
        <table class="rows">
          <thead>
            <tr>
              <th>{{ $t('putAway.cn.box.reviewPart') }}</th>
              <th class="col-qty">{{ $t('putAway.cn.box.reviewQty') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <select v-model="row.itemKey">
                  <option value="" disabled>{{ $t('putAway.cn.box.reviewPickPart') }}</option>
                  <option v-for="opt of options" :key="opt.value" :value="opt.value">
                    {{ opt.label }}
                  </option>
                </select>
              </td>
              <td class="col-qty">
                <input
                  v-model.number="row.qty"
                  type="number"
                  min="1"
                  step="1"
                  inputmode="numeric"
                />
              </td>
            </tr>
          </tbody>
        </table>

        <div class="batch-fields">
          <label class="batch-field">
            <span>{{ $t('putAway.cn.box.reviewDateCode') }}</span>
            <input v-model="row.dateCode" type="text" inputmode="numeric" />
          </label>
          <label class="batch-field">
            <span>{{ $t('putAway.cn.box.reviewLotCode') }}</span>
            <input v-model="row.lotCode" type="text" />
          </label>
          <!-- COO/COW editable (spec 2026-12-17-brand-required-fields): a
               brand-required COO/COW can be filled here instead of the
               post-409 supplement dialog; the server gate re-checks. -->
          <label class="batch-field">
            <span>{{ $t('putAway.cn.box.reviewCoo') }}</span>
            <input v-model="row.coo" type="text" />
          </label>
          <label class="batch-field">
            <span>{{ $t('putAway.cn.box.reviewCow') }}</span>
            <input v-model="row.cow" type="text" />
          </label>
        </div>

        <p v-if="batchChips.length" class="batch-chips">
          <span v-for="chip of batchChips" :key="chip" class="batch-chip">{{ chip }}</span>
        </p>

        <div class="actions">
          <button type="button" class="btn btn--secondary" @click="cancel">
            {{ $t('labelScanReviewModal.cancel') }}
          </button>
          <button type="button" class="btn" :disabled="!valid" @click="apply">
            {{ $t('putAway.cn.box.reviewConfirm') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/** CN box-dialog camera-capture review (multi-item label review pattern,
 *  one row — spec 2026-12-10-cn-putaway-box-batch-review-manual-design.md):
 *  the parsed capture opens an editable table before anything is applied —
 *  part (picked from the box's lines, the value IS the scan identity),
 *  qty, date code and lot code. Confirm routes through the page's
 *  applyBoxScan (append to the pending accumulation). */
export interface CnBoxReviewRow {
  /** wclItemNo || partNo of the chosen box line — empty until picked. */
  itemKey: string;
  qty: number | null;
  dateCode: string;
  lotCode: string;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  serialNo: string | null;
}

const props = defineProps<{
  modelValue: boolean;
  row: CnBoxReviewRow;
  /** Box line options: {value: scan identity, label: display}. */
  options: { value: string; label: string }[];
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "apply", row: CnBoxReviewRow): void;
}>();

const { t } = useI18n();

// Local editable copy so cancel discards the edits.
const row = reactive<CnBoxReviewRow>({ ...props.row });

watch(
  () => props.row,
  (v) => Object.assign(row, v),
  { deep: true }
);

const valid = computed(
  () =>
    row.itemKey !== "" &&
    typeof row.qty === "number" &&
    Number.isInteger(row.qty) &&
    row.qty > 0
);

const batchChips = computed(() => {
  const chips: string[] = [];
  if ((row.coo ?? "").trim()) chips.push(`${t("putAway.cn.box.scannedCoo", { value: row.coo })}`);
  if ((row.cow ?? "").trim()) chips.push(`${t("putAway.cn.box.scannedCow", { value: row.cow })}`);
  if ((row.drawingNo ?? "").trim()) chips.push(`${t("putAway.cn.box.scannedDrawingNo", { value: row.drawingNo })}`);
  return chips;
});

function apply() {
  if (!valid.value) return;
  emit("apply", { ...row, dateCode: row.dateCode.trim(), lotCode: row.lotCode.trim() });
}

function cancel() {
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
  z-index: 110;
}

.modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  width: 100%;
  max-width: calc(100vw - 2rem);
  max-height: 90vh;
  overflow-y: auto;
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
  padding: 1rem;
}

.rows {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.9375rem;
}

.rows th {
  text-align: left;
  font-size: 0.8125rem;
  font-weight: normal;
  color: var(--muted);
  padding: 0.25rem 0.5rem;
}

.rows td {
  border-top: 1px solid var(--border);
  padding: 0.4rem 0.5rem;
  vertical-align: middle;
}

.col-qty {
  width: 6.5rem;
}

.rows select,
.rows input {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  font-size: 0.9375rem;
}

.batch-fields {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.batch-field {
  flex: 1;
  display: grid;
  gap: 0.25rem;
  font-size: 0.8125rem;
  color: var(--muted);
}

.batch-field input {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  font-size: 0.9375rem;
  box-sizing: border-box;
}

.batch-chips {
  margin: 0.75rem 0 0;
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  font-size: 0.75rem;
}

.batch-chip {
  padding: 0.15rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--muted);
  word-break: break-word;
}

.actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 1rem;
}

.actions .btn {
  flex: 1;
}

.btn {
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--primary);
  border-radius: var(--radius);
  background: var(--primary);
  color: #fff;
  font-size: 0.9375rem;
  cursor: pointer;
}

.btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.btn--secondary {
  background: var(--surface);
  color: var(--text);
  border-color: var(--border);
}
</style>
