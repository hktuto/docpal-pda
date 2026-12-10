<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <div class="modal date-code-entry">
      <h3 class="entry__title">{{ $t("adHocPutAway.picker.title") }}</h3>

      <!-- Single entry field (owner change 2026-12-09): the calendar day
           grid is gone — an 8-digit YYYYMMDD date converts through
           ymdQuickEntryDateCode (strict parse + label-format code, same
           helper as ManualEntryModal); a 4-digit week code is accepted
           verbatim (the old manual-override path). -->
      <label class="entry__field">
        <span class="entry__label">{{ $t("adHocPutAway.picker.inputLabel") }}</span>
        <input
          v-model="value"
          type="text"
          inputmode="numeric"
          pattern="[0-9]*"
          class="entry__input"
          :placeholder="$t('adHocPutAway.picker.inputPlaceholder')"
          @input="onInput"
        />
      </label>
      <div v-if="dateError" class="entry__error">{{ $t("adHocPutAway.picker.dateError") }}</div>

      <div v-if="preview" class="entry__preview">
        <span>{{ $t("adHocPutAway.picker.preview") }}</span>
        <strong class="entry__preview-code">{{ preview }}</strong>
      </div>

      <div class="entry__actions">
        <button v-if="initialCode" type="button" class="btn btn--secondary" @click="clearCode">
          {{ $t("adHocPutAway.picker.clear") }}
        </button>
        <button type="button" class="btn btn--secondary" @click="close">
          {{ $t("adHocPutAway.picker.cancel") }}
        </button>
        <button type="button" class="btn btn--primary" :disabled="!preview" @click="confirm">
          {{ $t("adHocPutAway.picker.confirm") }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ymdQuickEntryDateCode } from "~/utils/dateCode";

// Date-code entry dialog for ad-hoc put-away. Replaces the 2026-12 calendar
// picker (owner decision: the calendar dialog was the KOA problem) with a
// simple input — a complete, real 8-digit YYYYMMDD converts to the flow's
// label-format code (the shape the commit endpoint expects; it canonicalizes
// server-side), an impossible 8-digit date (e.g. 20261332) shows an explicit
// error instead of committing, and a 4-digit week code passes verbatim.
const props = defineProps<{
  open: boolean;
  initialCode?: string;
  /** Flow dateCodeFormat ("wwyy" | "yyww") — applied on top of the canonical ISO week code. */
  format: "wwyy" | "yyww";
}>();
const emit = defineEmits<{
  (e: "update:open", value: boolean): void;
  (e: "confirm", code: string): void;
}>();

const value = ref("");
const dateError = ref(false);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    value.value = props.initialCode ?? "";
    dateError.value = false;
  },
  { immediate: true }
);

function close() {
  emit("update:open", false);
}

// Resolve the current input: an 8-digit real date converts; an impossible
// 8-digit date errors; anything else passes — but only a complete 4-digit
// week code is confirmable (the old manual-override gate).
function resolve(raw: string): { error: boolean; preview: string | null } {
  const result = ymdQuickEntryDateCode(raw, props.format);
  if (result.status === "invalid") return { error: true, preview: null };
  if (result.status === "converted") return { error: false, preview: result.code };
  const trimmed = raw.trim();
  return { error: false, preview: /^\d{4}$/.test(trimmed) ? trimmed : null };
}

function onInput() {
  const resolved = resolve(value.value);
  dateError.value = resolved.error;
}

const preview = computed<string | null>(() => resolve(value.value).preview);

function clearCode() {
  // Empty confirm = wipe the current code.
  emit("confirm", "");
  close();
}

function confirm() {
  if (!preview.value) return;
  emit("confirm", preview.value);
  close();
}
</script>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}

.modal {
  background: var(--surface);
  border-radius: 1rem;
  padding: 1rem;
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
}

.date-code-entry {
  width: min(20rem, calc(100vw - 2rem));
}

.entry__title {
  margin: 0 0 0.75rem;
  font-size: 1rem;
}

.entry__field {
  display: block;
  margin-bottom: 0.75rem;
}

.entry__label {
  display: block;
  font-size: 0.75rem;
  color: var(--text-secondary, #777);
  margin-bottom: 0.25rem;
}

.entry__input {
  width: 100%;
  box-sizing: border-box;
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.9375rem;
}

.entry__error {
  margin: -0.5rem 0 0.5rem;
  font-size: 0.8125rem;
  color: var(--danger, #dc2626);
}

.entry__preview {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.75rem;
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
}

.entry__preview-code {
  font-size: 1.0625rem;
  letter-spacing: 0.06em;
}

.entry__actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.btn {
  padding: 0.5rem 1rem;
  border: none;
  border-radius: var(--radius);
  font-size: 0.9375rem;
  font-weight: 600;
  cursor: pointer;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn--primary {
  background: var(--primary, #2563eb);
  color: white;
}

.btn--secondary {
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
}
</style>
