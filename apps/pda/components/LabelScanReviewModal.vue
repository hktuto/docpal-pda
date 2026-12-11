<template>
  <div
    v-if="modelValue"
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="review-title"
    @click.self="!applying && !matching && close()"
    @keydown.esc="!applying && !matching && close()"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="review-title">{{ mode === 'manual' ? $t('labelScanReviewModal.titleManual') : $t('labelScanReviewModal.titleReview') }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('labelScanReviewModal.close')" :disabled="applying || matching" @click="close">×</button>
      </div>

      <div class="modal__body">
        <div v-if="imageSrc" class="preview">
          <img  :src="imageSrc" :alt="$t('labelScanReviewModal.capturedLabelAlt')" />
          <!-- <div v-else class="placeholder">{{ $t('labelScanReviewModal.noImage') }}</div> -->
        </div>

        <p class="subtitle">{{ $t('labelScanReviewModal.editSubtitle') }}</p>

        <form class="form" @submit.prevent="findMatch">
          <label class="field">
            <span>{{ $t('labelScanReviewModal.partNo') }}</span>
            <select v-model="editable.partNo">
              <option value="">{{ $t('labelScanReviewModal.placeholderPartNo') }}</option>
              <option v-for="opt in partNoOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
          </label>
          <label class="field">
            <span>{{ $t('labelScanReviewModal.qty') }}</span>
            <input @focus="selectAll" v-model.number="editable.qty" type="number" inputmode="numeric" min="1" :placeholder="$t('labelScanReviewModal.placeholderQty')" />
            <CandidateChips
              v-model="qtyChipValue"
              :candidates="qtyCandidates"
              :label="$t('labelScanReviewModal.qty')"
            />
          </label>
          <label class="field">
            <span>{{ $t('labelScanReviewModal.dateCode') }}</span>
            <input @focus="selectAll" @input="onDateCodeInput" v-model="editable.dateCode" type="text" inputmode="numeric" pattern="[0-9]*" :placeholder="$t('labelScanReviewModal.placeholderDateCode')" />
            <CandidateChips
              v-model="editable.dateCode"
              :candidates="dateCodeCandidates"
              :label="$t('labelScanReviewModal.dateCode')"
            />
            <p v-if="dateCodeError" class="field-error">{{ $t('manualEntry.dateCodeInvalid') }}</p>
          </label>
          <label class="field">
            <span>{{ $t('labelScanReviewModal.lotCode') }}</span>
            <input @focus="selectAll" v-model="editable.lotCode" type="text" :placeholder="$t('labelScanReviewModal.placeholderLotCode')" />
            <CandidateChips
              v-model="editable.lotCode"
              :candidates="lotCodeCandidates"
              :label="$t('labelScanReviewModal.lotCode')"
            />
          </label>
          <label class="field">
            <span>{{ $t('labelScanReviewModal.coo') }}</span>
            <CountrySelect v-model="editable.coo" :candidates="cooCandidates" :placeholder="$t('labelScanReviewModal.placeholderCoo')" :empty-label="$t('labelScanReviewModal.noCoo')" />
          </label>
          <label class="field">
            <span>{{ $t('labelScanReviewModal.cow') }}</span>
            <CountrySelect v-model="editable.cow" :candidates="cowCandidates" :placeholder="$t('labelScanReviewModal.placeholderCow')" :empty-label="$t('labelScanReviewModal.noCow')" />
          </label>
        </form>

        <div class="match-section">
          <template v-if="localMatchResult.type === 'single'">
            <div class="card card--success">
              <p><strong>{{ $t('labelScanReviewModal.matchSingle') }}</strong></p>
            </div>
            <button
              type="button"
              class="btn btn--full"
              :disabled="applying"
              @click="applyRecord(localMatchResult)"
            >
              <template v-if="applying">
                <InlineSpinner /> {{ $t('labelScanReviewModal.applying') }}
              </template>
              <template v-else>
                {{ $t('labelScanReviewModal.apply') }}
              </template>
            </button>
          </template>

          <template v-else-if="localMatchResult.type === 'multiple'">
            <p class="subtitle">{{ $t('labelScanReviewModal.matchMultiple') }}</p>
            <div class="options">
              <button
                v-for="(record, index) in localMatchResult.records"
                :key="index"
                type="button"
                class="option"
                :disabled="applying || matching"
                @click="applyRecord(record)"
              >
                <div class="letter">
                  <template v-if="applying"><InlineSpinner /></template>
                  <template v-else>📦</template>
                </div>
                <div class="content">
                  <p>{{ $t('labelScanReviewModal.matchN', { n: index + 1 }) }}</p>
                  <p class="multiple_match_label">{{ formatRecord(record.record) }}</p>
                </div>
              </button>
            </div>
          </template>

          <template v-else-if="localMatchResult.type === 'none'">
            <div class="card card--danger">
              <p><strong>{{ $t('labelScanReviewModal.matchNone') }}</strong></p>
            </div>
          </template>

          <template v-else-if="localMatchResult.type === 'error'">
            <div class="card card--danger">
              <p><strong>{{ $t('labelScanReviewModal.error') }}</strong></p>
              <p class="subtitle">{{ localMatchResult.message }}</p>
            </div>
          </template>
        </div>

        <p v-if="applyError" class="error">{{ applyError }}</p>

        <div class="actions">
          <button
            v-if="mode !== 'manual'"
            type="button"
            class="btn btn--secondary"
            :disabled="applying || matching"
            @click="emit('retake')"
          >
            {{ $t('labelScanReviewModal.retake') }}
          </button>
          <button type="button" class="btn btn--secondary" :disabled="applying || matching" @click="close">{{ $t('labelScanReviewModal.cancel') }}</button>
          <button type="button" class="btn" :disabled="applying || matching" @click="findMatch">
            <template v-if="matching">
              <InlineSpinner /> {{ $t('labelScanReviewModal.matching') }}
            </template>
            <template v-else>
              {{ $t('labelScanReviewModal.findMatch') }}
            </template>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { Capacitor } from '@capacitor/core';
import type { OcrInput } from '~/utils/ocrNormalize';
import { ymdQuickEntryDateCode } from '~/utils/dateCode';
import { runScanMatcher, useScanMatchers, type ScanMatchResult, type ScanTaskContext } from '~/composables/useScanMatchers';
import type { CandidateOptions } from '~/utils/parseOcrScan';

const { t } = useI18n();
const getErrorMessage = useErrorMessage();
const matchers = useScanMatchers();
// Flow's label date-code format (GET /config dateCodeFormat): YYYYMMDD quick
// entry on the date-code field converts to this.
const { dateCodeFormat } = useFlowSteps();

const props = defineProps<{
  modelValue: boolean;
  imagePath: string;
  text: string;
  barcodes: string;
  parsed: OcrInput;
  options: CandidateOptions;
  matchResult: ScanMatchResult;
  context: ScanTaskContext;
  mode?: 'review' | 'manual';
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'applied'): void;
  (e: 'retake'): void;
}>();

const localMatchResult = ref<ScanMatchResult>(props.matchResult);
// COO/COW default to empty — the operator picks explicitly from the country
// dropdown; the OCR-parsed values stay available there as extra options.
const editable = ref<OcrInput>({ ...props.parsed, coo: '', cow: '' });

const partNoCandidates = computed(() => props.options.itemIds);
const dateCodeCandidates = computed(() => props.options.dateCodes);
const lotCodeCandidates = computed(() => props.options.lotCodes);
const cooCandidates = computed(() => props.options.coos);
const cowCandidates = computed(() => props.options.cows);
const qtyCandidates = computed(() => props.options.qtys.map(String));

// Part-no select: the possible scan targets come from the parent context
// (receiving order items for put-away, the picking item for picking); the
// parsed value / OCR candidates not in that list stay as raw extra options.
const partNoOptions = computed(() => {
  const ctx = props.context;
  let parts: string[] = [];
  if (ctx.task === 'put-away') {
    parts = (ctx.putAwayItems ?? (ctx.receivingItem ? [ctx.receivingItem] : [])).map((i) => i.partNo);
  } else if (ctx.task === 'picking' && ctx.pickingItem) {
    parts = [ctx.pickingItem.partNo];
  }
  const values = [...new Set(parts.filter(Boolean))];
  const extras = [...new Set(
    [editable.value.partNo, ...partNoCandidates.value]
      .map((v) => (v == null ? '' : String(v).trim()))
      .filter((v) => v !== '' && !values.includes(v))
  )];
  return [...values, ...extras].map((v) => ({ value: v, label: v }));
});

const qtyChipValue = computed({
  get: () => String(editable.value.qty),
  set: (v) => {
    if (v === "") {
      editable.value.qty = "";
    } else {
      const n = Number(v);
      editable.value.qty = Number.isNaN(n) ? "" : n;
    }
  },
});

const applying = ref(false);
const matching = ref(false);
const applyError = ref<string | null>(null);
const dateCodeError = ref(false);

// YYYYMMDD quick entry on the hand-typed date-code field (same pattern as
// ManualEntryModal): a complete, real 8-digit date immediately converts to
// the flow's label-format date code; an impossible date (e.g. 20261332)
// shows an explicit error instead of silently committing. Shorter inputs —
// 4-digit week codes and other label formats — pass through untouched.
// Scan prefill and candidate chips update the value programmatically (no
// input event), so scanned label codes are never rewritten.
function onDateCodeInput() {
  const result = ymdQuickEntryDateCode(editable.value.dateCode, dateCodeFormat.value);
  if (result.status === "converted") {
    editable.value.dateCode = result.code;
    dateCodeError.value = false;
  } else {
    dateCodeError.value = result.status === "invalid";
  }
}

const imageSrc = computed(() => {
  if (!props.imagePath) return '';
  return Capacitor.convertFileSrc(props.imagePath);
});

watch(() => props.matchResult, (v) => { localMatchResult.value = v; });
watch(() => props.parsed, (v) => { editable.value = { ...v, coo: '', cow: '' }; dateCodeError.value = false; });

async function findMatch() {
  matching.value = true;
  applyError.value = null;
  try {
    const result = await runScanMatcher(props.context, editable.value, matchers);
    localMatchResult.value = result;
  } catch (e: any) {
    localMatchResult.value = { type: 'error', message: e?.message ? getErrorMessage(e) : t('labelScanReviewModal.matchFailed') };
  } finally {
    matching.value = false;
  }
}

async function applyRecord(item: { record: unknown; apply: () => Promise<void> }) {
  applying.value = true;
  applyError.value = null;
  try {
    // Re-match against the edited fields first — the passed-in match was built
    // from the original OCR parse, so applying it directly would discard edits.
    const fresh = await runScanMatcher(props.context, editable.value, matchers);
    if (fresh.type !== 'single') {
      localMatchResult.value = fresh;
      return;
    }
    await fresh.apply();
    // Refresh the match result so remainingQty reflects the just-applied scan.
    await findMatch();
    emit('applied');
  } catch (e: any) {
    applyError.value = e?.message ? getErrorMessage(e) : t('labelScanReviewModal.applyFailed');
  } finally {
    applying.value = false;
  }
}

function close() {
  emit('update:modelValue', false);
}

function selectAll(event: FocusEvent) {
  const target = event.target as HTMLInputElement;
  target.select();
}

function formatRecord(record: unknown): string {
  if (record == null) return t('common.noData');
  if (typeof record === 'object') {

    const obj = record as Record<string, unknown>;
    if (typeof obj.picking === 'object' && obj.picking !== null) {
      const picking = obj.picking as Record<string, unknown>;
      if (typeof picking.pickingOrderRefNo === 'string') return `${picking.pickingOrderRefNo} (${picking.remainingQty} / ${picking.requiredQty} )`;
      return t('receiving.pickingTab.pickingOrder');
    }
    if (typeof obj.pickingOrderRefNo === 'string') return obj.pickingOrderRefNo;
    if (typeof obj.partNo === 'string') return obj.partNo;
    if (typeof obj.id === 'string') return obj.id;
  }
  return String(record);
}
</script>

<style scoped>

.multiple_match_label{
    font-size: 1rem;
    font-weight: 700;
    color:#000;
}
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
  max-width: calc(100vw - 2rem);
  max-height: 90vh;
  overflow-y: auto;
}

.modal__header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 1rem;
  border-bottom: 1px solid var(--border);
}

.modal__header h3 {
  margin: 0;
}

.modal__close {
  background: transparent;
  border: none;
  font-size: 1.5rem;
  line-height: 1;
  cursor: pointer;
  color: var(--muted);
}

.modal__body {
  padding: 1rem;
}

.preview {
  margin-bottom: 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
  background: var(--bg);
}

.preview img {
  width: 100%;
  display: block;
}

.placeholder {
  padding: 2rem;
  text-align: center;
  color: var(--muted);
}

.subtitle {
  color: var(--muted);
  font-size: 0.875rem;
  margin: 0 0 1rem;
}

.form {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  font-size: 0.875rem;
}

.field span {
  color: var(--muted);
}

.field input,
.field select,
.field textarea {
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  font-size: 0.9375rem;
}

.field-error {
  color: var(--danger);
  font-size: 0.75rem;
  margin: 0;
}

.field textarea {
  resize: vertical;
  min-height: 4rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.error {
  color: var(--danger);
  font-size: 0.875rem;
  margin: 0.75rem 0 0;
}

.match-section {
  margin-top: 1rem;
}

.card {
  padding: 0.75rem;
  background: var(--bg);
  border-radius: var(--radius);
}

.card p {
  margin: 0;
}

.card--success {
  border-left: 4px solid #16a34a;
}

.card--danger {
  border-left: 4px solid #dc2626;
}

.options {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.option {
  display: flex;
  gap: 0.75rem;
  align-items: center;
  width: 100%;
  padding: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  font-size: 1rem;
  text-align: left;
  cursor: pointer;
}

.option:hover:not(:disabled) {
  border-color: var(--primary);
}

.option:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.option .letter {
  font-size: 1.25rem;
}

.option .content h3 {
  margin: 0;
  font-size: 0.9375rem;
}

.option .content p {
  margin: 0.25rem 0 0;
  font-size: 0.8125rem;
  color: var(--muted);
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

.btn--full {
  width: 100%;
  margin-top: 1rem;
}
</style>
