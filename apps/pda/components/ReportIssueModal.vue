<template>
  <div
    v-if="modelValue"
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="report-issue-title"
    @click.self="!isBusy && onCancel()"
    @keydown.esc="!isBusy && onCancel()"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="report-issue-title">{{ title }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('reportIssueModal.close')" :disabled="isBusy" @click="onCancel">×</button>
      </div>

      <div class="modal__body">
        <form class="form" @submit.prevent="onConfirm">
          <label class="field">
            <span>{{ $t('reportIssueModal.reason') }}</span>
            <select v-model="reason" :disabled="isBusy">
              <option v-for="r in mismatchReasons" :key="r" :value="r">{{ formatReason(r) }}</option>
            </select>
          </label>

          <label v-if="showQty(reason)" class="field">
            <span>{{ $t('reportIssueModal.qtyLabel') }}</span>
            <input
              v-model.number="mismatchQty"
              type="number"
              min="0"
              step="1"
              inputmode="numeric"
              :placeholder="$t('reportIssueModal.qtyPlaceholder')"
              :disabled="isBusy"
            />
          </label>

          <label v-if="reason === 'wrong_part'" class="field">
            <span>{{ $t('reportIssueModal.wrongPartNumber') }}</span>
            <input v-model="wrongPartNo" type="text" :placeholder="$t('reportIssueModal.placeholderScanOrType')" :disabled="isBusy" />
          </label>

          <label v-if="reason === 'expired'" class="field">
            <span>{{ $t('reportIssueModal.dateCode') }}</span>
            <input v-model="mismatchText" type="text" inputmode="numeric" pattern="[0-9]*" :placeholder="$t('reportIssueModal.dateCodePlaceholder')" :disabled="isBusy" @input="onDateCodeInput" />
            <p v-if="dateCodeError" class="field-error">{{ $t('manualEntry.dateCodeInvalid') }}</p>
          </label>

          <label v-if="reason === 'other'" class="field">
            <span>{{ $t('reportIssueModal.otherReason') }}</span>
            <input v-model="mismatchText" type="text" :placeholder="$t('reportIssueModal.otherReasonPlaceholder')" :disabled="isBusy" />
          </label>

          <label class="field">
            <span>{{ $t('reportIssueModal.note') }}</span>
            <input v-model="note" type="text" :placeholder="$t('reportIssueModal.placeholderMismatchNote')" :disabled="isBusy" />
          </label>

          <p v-if="validationError" class="error">{{ validationError }}</p>

          <div class="actions">
            <button type="button" class="btn btn--secondary" :disabled="isBusy" @click="onCancel">{{ $t('reportIssueModal.cancel') }}</button>
            <button type="submit" class="btn" :disabled="isBusy">
              {{ isBusy ? $t('reportIssueModal.saving') : $t('reportIssueModal.confirm') }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { validateMismatchInputs } from "~/utils/mismatch";
import { ymdQuickEntryDateCode } from "~/utils/dateCode";
import { mismatchReasons, type MismatchReason } from "~/services/types";
import { I18nError } from "~/composables/i18nError";
import type { DisplayReceivingItem } from "~/components/receiving/types";

const { t } = useI18n();
const getErrorMessage = useErrorMessage();
// Flow's label date-code format (GET /config dateCodeFormat): YYYYMMDD quick
// entry on the expired-reason date-code field converts to this.
const { dateCodeFormat } = useFlowSteps();

const props = defineProps<{
  modelValue: boolean;
  item: DisplayReceivingItem | null;
  saving?: boolean;
}>();

const emit = defineEmits<{
  (e: "confirm", payload: {
    reason: MismatchReason;
    mismatchQty: number | null;
    wrongPartNo: string | null;
    mismatchText: string | null;
    note: string;
    isEdit: boolean;
  }): void;
  (e: "update:modelValue", value: boolean): void;
}>();

const reason = ref<MismatchReason | "">("");
const mismatchQty = ref<number | "" | null>(null);
const wrongPartNo = ref("");
const mismatchText = ref("");
const note = ref("");
const validationError = ref<string | null>(null);
const openedForEdit = ref(false);
const dateCodeError = ref(false);

// YYYYMMDD quick entry on the hand-typed date-code field (same pattern as
// ManualEntryModal): a complete, real 8-digit date immediately converts to
// the flow's label-format date code; an impossible date (e.g. 20261332)
// shows an explicit error instead of silently committing. Shorter inputs —
// 4-digit week codes and other label formats — pass through untouched. The
// mismatch-edit prefill (resetForm) updates the value programmatically (no
// input event), so a stored date code is never rewritten on open.
function onDateCodeInput() {
  const result = ymdQuickEntryDateCode(mismatchText.value, dateCodeFormat.value);
  if (result.status === "converted") {
    mismatchText.value = result.code;
    dateCodeError.value = false;
  } else {
    dateCodeError.value = result.status === "invalid";
  }
}

watch(reason, (r) => {
  if (r !== "expired") dateCodeError.value = false;
});

const isBusy = computed(() => props.saving);
const title = computed(() => openedForEdit.value ? t('reportIssueModal.titleEdit') : t('reportIssueModal.titleReport'));

function resetForm() {
  openedForEdit.value = !!props.item?.mismatch;
  validationError.value = null;
  dateCodeError.value = false;
  if (props.item?.mismatch) {
    reason.value = props.item.mismatch.reason ?? "";
    mismatchQty.value = props.item.mismatch.mismatchQty ?? null;
    wrongPartNo.value = props.item.mismatch.wrongPartNo || "";
    mismatchText.value = props.item.mismatch.mismatchText || "";
    note.value = props.item.mismatch.note || "";
  } else {
    reason.value = "";
    mismatchQty.value = null;
    wrongPartNo.value = "";
    mismatchText.value = "";
    note.value = "";
  }
}

watch(() => props.modelValue, (open) => {
  if (open) resetForm();
}, { immediate: true });

function formatReason(reason: MismatchReason): string {
  return t(`reportIssueModal.reasons.${reason}`);
}

function showQty(reason: MismatchReason | ""): boolean {
  return reason === "short_ship" || reason === "over_ship";
}

function toNumberOrNull(v: unknown): number | null {
  const n = v === "" || v == null ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
}

function onCancel() {
  emit("update:modelValue", false);
}

function onConfirm() {
  if (!props.item) return;
  validationError.value = null;

  try {
    const selectedReason = reason.value || null;
    if (!selectedReason) {
      throw new I18nError("mismatch_reason_required");
    }
    const qty = showQty(selectedReason)
      ? toNumberOrNull(mismatchQty.value)
      : null;
    const partNo = selectedReason === "wrong_part" ? wrongPartNo.value.trim() || null : null;
    const text = selectedReason === "expired" || selectedReason === "other"
      ? mismatchText.value.trim() || null
      : null;

    validateMismatchInputs(props.item.lineQty, selectedReason, qty, partNo, text);

    emit("confirm", {
      reason: selectedReason,
      mismatchQty: qty,
      wrongPartNo: partNo,
      mismatchText: text,
      note: note.value.trim(),
      isEdit: openedForEdit.value,
    });
  } catch (e: any) {
    validationError.value = getErrorMessage(e);
  }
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
  max-width: 26.25rem;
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
.field select {
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  font-size: 0.9375rem;
}

.error {
  color: var(--danger);
  font-size: 0.875rem;
  margin: 0.75rem 0 0;
}

.field-error {
  color: var(--danger);
  font-size: 0.75rem;
  margin: 0;
}

.actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.5rem;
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
