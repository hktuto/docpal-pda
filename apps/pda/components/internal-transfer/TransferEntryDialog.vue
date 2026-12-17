<template>
  <Teleport to="body">
    <div v-if="modelValue" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="transfer-entry-title">
      <form class="modal" @submit.prevent="save">
        <div class="modal__header">
          <h3 id="transfer-entry-title">
            {{ lockDate ? $t('internalTransfer.batch.splitQuantity') : draft?.mode === 'qr' ? $t('internalTransfer.batch.changeQuantity') : $t('internalTransfer.batch.customQuantity') }}
          </h3>
        </div>
        <div class="modal__body">
          <label class="field">
            <span>{{ $t('internalTransfer.colPartNo') }}</span>
            <select v-if="!lockGroup" v-model="groupKey" required>
              <option value="" disabled>{{ $t('internalTransfer.batch.chooseItem') }}</option>
              <option v-for="group in groups" :key="group.key" :value="group.key">
                {{ group.wclItemNo ?? group.partNo }} · {{ group.partNo }}
              </option>
            </select>
            <strong v-else>{{ selectedGroup?.wclItemNo ?? selectedGroup?.partNo }}</strong>
          </label>
          <p v-if="selectedGroup" class="hint">{{ $t('internalTransfer.batch.maxQuantity', { qty: maxQty }) }}</p>

          <label class="field">
            <span>{{ $t('internalTransfer.batch.quantity') }}</span>
            <input v-model.number="qty" type="number" inputmode="numeric" min="1" step="1" :max="maxQty" required autofocus />
          </label>
          <label class="field">
            <span>{{ $t('manualEntry.dateCode') }}</span>
            <strong v-if="lockDate">{{ dateDisplay || dateCode || $t('internalTransfer.batch.dateFifo') }}</strong>
            <input v-else v-model="dateCode" type="text" inputmode="numeric" pattern="[0-9]*" :class="{ 'field-input--error': dateCodeError }" :placeholder="$t('internalTransfer.batch.dateFifoPlaceholder')" @input="onDateCodeInput" />
          </label>
          <p v-if="dateCodeError" class="form-error">{{ /^\d{4}$/.test(dateCode.trim()) ? $t('manualEntry.dateCodeFormatInvalid') : $t('manualEntry.dateCodeInvalid') }}</p>
          <p v-if="!lockDate" class="hint">{{ $t('internalTransfer.batch.dateFifoHint') }}</p>

          <details class="advanced-fields" :open="!!(lotCode || coo || cow)">
            <summary>{{ $t('internalTransfer.batch.batchDetails') }}</summary>
            <label class="field">
              <span>{{ $t('manualEntry.lotCode') }}</span>
              <input v-model="lotCode" type="text" />
            </label>
            <label class="field">
              <span>{{ $t('manualEntry.coo') }}</span>
              <CountrySelect v-model="coo" :placeholder="$t('manualEntry.coo')" />
            </label>
            <label class="field">
              <span>{{ $t('manualEntry.cow') }}</span>
              <CountrySelect v-model="cow" :placeholder="$t('manualEntry.cow')" />
            </label>
          </details>
          <p v-if="formError" class="form-error">{{ formError }}</p>
          <div class="actions">
            <button type="button" class="btn" @click="close">{{ $t('actions.cancel') }}</button>
            <button type="submit" class="btn btn-primary" :disabled="!selectedGroup">{{ $t('actions.confirm') }}</button>
          </div>
        </div>
      </form>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import type { InternalTransferBatchEntryInput } from "~/services/types";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { internalTransferEntryCapacity, type InternalTransferItemGroup } from "~/utils/internalTransferBatch";
import { typedDateCodeStatus } from "~/utils/dateCode";

const props = defineProps<{
  modelValue: boolean;
  groups: InternalTransferItemGroup[];
  entries: InternalTransferBatchEntryInput[];
  /** New manual draft, decoded QR missing qty, or an existing entry to edit. */
  draft: InternalTransferBatchEntryInput | null;
  lockGroup: boolean;
  lockDate: boolean;
  dateDisplay?: string;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: boolean];
  save: [entry: InternalTransferBatchEntryInput];
}>();

const { t } = useI18n();
// Flow's label date-code format (GET /config dateCodeFormat): YYYYMMDD quick
// entries convert to this shape — the backend canonicalizes the posted value
// with the same config (toCanonicalDateCode server-side).
const { dateCodeFormat } = useFlowSteps();
const groupKey = ref("");
const qty = ref<number | null>(null);
const dateCode = ref("");
// Set when the operator typed a complete 8-digit "date" that is not a real
// calendar date (20261332) — the entry is NOT saved in that state.
const dateCodeError = ref(false);
const lotCode = ref("");
const coo = ref("");
const cow = ref("");
const formError = ref("");

const selectedGroup = computed(() => props.groups.find((group) => group.key === groupKey.value) ?? null);
const maxQty = computed(() =>
  selectedGroup.value
    ? internalTransferEntryCapacity(selectedGroup.value, props.entries, props.draft?.entryId)
    : 0
);

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    groupKey.value = props.draft?.groupKey ?? "";
    qty.value = props.draft && props.draft.qty > 0 ? props.draft.qty : null;
    dateCode.value = props.draft?.dateCode ?? "";
    dateCodeError.value = false;
    lotCode.value = props.draft?.lotCode ?? "";
    coo.value = props.draft?.coo ?? "";
    cow.value = props.draft?.cow ?? "";
    formError.value = "";
  }
);

function close() {
  emit("update:modelValue", false);
}

// Date-code quick entry (same pattern as ManualEntryModal): a complete,
// real 8-digit date converts to the flow's label-format date code; an
// impossible date (e.g. 20261332) or a 4-digit week code that is not
// plausible under the flow's format reading (wwyy: week first) shows an
// explicit error. Other inputs pass through untouched.
function onDateCodeInput() {
  const result = typedDateCodeStatus(dateCode.value, dateCodeFormat.value);
  if (result.status === "converted") {
    dateCode.value = result.code;
    dateCodeError.value = false;
  } else {
    dateCodeError.value = result.status === "invalid";
  }
}

function save() {
  const group = selectedGroup.value;
  if (!group || !props.draft) return;
  if (dateCodeError.value) {
    formError.value = t("manualEntry.dateCodeFormatInvalid");
    return;
  }
  if (!Number.isInteger(qty.value) || (qty.value ?? 0) <= 0) {
    formError.value = t("manualEntry.qtyRequired");
    return;
  }
  if (qty.value! > maxQty.value) {
    formError.value = t("internalTransfer.batch.overQuantity", { qty: maxQty.value });
    return;
  }
  emit("save", {
    ...props.draft,
    entryId: props.draft.entryId,
    groupKey: group.key,
    // Saving from this dialog is always manual/custom semantics, including a
    // real label whose quantity was explicitly changed or was missing.
    mode: "manual",
    qty: qty.value!,
    dateCode: dateCode.value.trim() || null,
    lotCode: lotCode.value.trim() || null,
    coo: coo.value.trim() || null,
    cow: cow.value.trim() || null,
  });
  close();
}
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(0, 0, 0, 0.5);
}
.modal {
  width: 100%;
  max-width: 32rem;
  max-height: 90vh;
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.modal__header,
.modal__body {
  padding: 1rem;
}
.modal__header {
  border-bottom: 1px solid var(--border);
}
.modal__header h3 {
  margin: 0;
  font-size: 1rem;
}
.field {
  display: grid;
  gap: 0.35rem;
  margin-bottom: 0.75rem;
}
.field > span {
  font-size: 0.8125rem;
  color: var(--muted);
}
.field input,
.field select {
  width: 100%;
  padding: 0.65rem;
  font: inherit;
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.field input.field-input--error {
  border-color: var(--danger);
}
.hint {
  margin: -0.35rem 0 0.75rem;
  color: var(--muted);
  font-size: 0.8125rem;
}
.advanced-fields {
  margin-bottom: 0.75rem;
}
.advanced-fields summary {
  margin-bottom: 0.75rem;
  cursor: pointer;
}
.form-error {
  color: var(--danger);
}
.actions {
  display: flex;
  gap: 0.5rem;
}
.actions .btn {
  flex: 1;
}
</style>
