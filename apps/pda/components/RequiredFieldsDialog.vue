<template>
  <div class="rfd-overlay" @click.self="emit('cancel')">
    <div class="rfd-card" role="dialog" aria-modal="true">
      <h3 class="rfd-title">{{ $t('scan.requiredFields.title') }}</h3>
      <p class="rfd-hint">{{ $t('scan.requiredFields.hint') }}</p>
      <div v-for="field in missing" :key="field" class="rfd-field">
        <span class="rfd-label">{{ $t(fieldLabel(field)) }}</span>
        <input
          v-if="field === 'date_code'"
          ref="firstInput"
          v-model="values.dateCode"
          type="text"
          inputmode="numeric"
          autocomplete="off"
          :placeholder="$t('scan.requiredFields.placeholder.dateCode')"
          :disabled="applying"
          @keyup.enter="confirm"
        />
        <input
          v-else-if="field === 'lot_code'"
          v-model="values.lotCode"
          type="text"
          autocomplete="off"
          :disabled="applying"
          @keyup.enter="confirm"
        />
        <input
          v-else-if="field === 'coo'"
          v-model="values.coo"
          type="text"
          autocomplete="off"
          :disabled="applying"
          @keyup.enter="confirm"
        />
        <input
          v-else
          v-model="values.cow"
          type="text"
          autocomplete="off"
          :disabled="applying"
          @keyup.enter="confirm"
        />
      </div>
      <div class="rfd-actions">
        <button type="button" class="rfd-btn" :disabled="applying" @click="emit('cancel')">
          {{ $t('common.cancel') }}
        </button>
        <button type="button" class="rfd-btn rfd-btn--primary" :disabled="applying || !filled" @click="confirm">
          {{ $t('scan.requiredFields.confirm') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";

// Shared required-fields supplement dialog (spec
// docs/superpowers/specs/2026-12-17-brand-required-fields-design.md): a
// 409 missing_required_fields (or a client-side queue pre-gate) asks for the
// missing batch values; the caller re-submits the scan with them. One input
// per MISSING field only, prefilled from the label parse where available.
export interface RequiredFieldsValues {
  dateCode: string;
  coo: string;
  cow: string;
  lotCode: string;
}

const props = defineProps<{
  /** Backend enum members: date_code | coo | cow | lot_code. */
  missing: string[];
  /** Prefill from the label parse / prior attempt (may be empty). */
  prefill?: Partial<RequiredFieldsValues>;
  applying?: boolean;
}>();

const emit = defineEmits<{
  (e: "confirm", values: RequiredFieldsValues): void;
  (e: "cancel"): void;
}>();

const values = reactive<RequiredFieldsValues>({ dateCode: "", coo: "", cow: "", lotCode: "" });
const firstInput = ref<HTMLInputElement | null>(null);

watch(
  () => props.missing,
  () => {
    values.dateCode = props.prefill?.dateCode ?? "";
    values.coo = props.prefill?.coo ?? "";
    values.cow = props.prefill?.cow ?? "";
    values.lotCode = props.prefill?.lotCode ?? "";
  },
  { immediate: true }
);

watch(
  firstInput,
  (el) => el?.focus(),
  { flush: "post" }
);

const filled = computed(() =>
  props.missing.every((field) => {
    const v =
      field === "date_code" ? values.dateCode
      : field === "coo" ? values.coo
      : field === "cow" ? values.cow
      : values.lotCode;
    return v.trim() !== "";
  })
);

function fieldLabel(field: string): string {
  const map: Record<string, string> = {
    date_code: "scan.requiredFields.field.dateCode",
    coo: "scan.requiredFields.field.coo",
    cow: "scan.requiredFields.field.cow",
    lot_code: "scan.requiredFields.field.lotCode",
  };
  return map[field] ?? "scan.requiredFields.hint";
}

function confirm() {
  if (!filled.value || props.applying) return;
  emit("confirm", {
    dateCode: values.dateCode.trim(),
    coo: values.coo.trim(),
    cow: values.cow.trim(),
    lotCode: values.lotCode.trim(),
  });
}
</script>

<style scoped>
.rfd-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  display: grid;
  place-items: center;
  padding: 16px;
  z-index: 60;
}
.rfd-card {
  background: var(--color-surface, #fff);
  border-radius: 12px;
  padding: 16px;
  width: 100%;
  max-width: 360px;
  display: grid;
  gap: 10px;
}
.rfd-title {
  margin: 0;
  font-size: 1rem;
}
.rfd-hint {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--color-text-secondary, #52606d);
}
.rfd-field {
  display: grid;
  gap: 4px;
}
.rfd-label {
  font-size: 0.75rem;
  color: var(--color-text-secondary, #52606d);
}
.rfd-field input {
  padding: 8px 10px;
  border: 1px solid #cbd2d9;
  border-radius: 8px;
  font-size: 1rem;
  min-height: 40px;
}
.rfd-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 4px;
}
.rfd-btn {
  padding: 8px 14px;
  border-radius: 8px;
  border: 1px solid #cbd2d9;
  background: transparent;
  font-size: 0.875rem;
  min-height: 40px;
}
.rfd-btn--primary {
  background: #0b5cab;
  border-color: #0b5cab;
  color: #fff;
}
.rfd-btn:disabled {
  opacity: 0.5;
}
</style>
