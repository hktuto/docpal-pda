<template>
  <div class="mdc-overlay" @click.self="emit('cancel')">
    <div class="mdc-card" role="dialog" aria-modal="true">
      <h3 class="mdc-title">{{ $t('adHocPutAway.missingDateCodeTitle') }}</h3>
      <p class="mdc-hint">{{ $t('adHocPutAway.missingDateCodeHint', { count: items.length }) }}</p>
      <div v-for="(row, idx) in rows" :key="idx" class="mdc-item">
        <div class="mdc-item__label">
          <span class="mdc-item__part">{{ row.item.wclItemNo ?? row.item.partNo }}</span>
          <span class="mdc-item__qty">{{ row.item.qty }} pcs</span>
        </div>
        <input
          v-model="row.raw"
          type="text"
          inputmode="numeric"
          pattern="[0-9]*"
          autocomplete="off"
          :placeholder="$t('adHocPutAway.dateCode')"
          :disabled="applying"
          @input="row.error = false"
        />
        <div v-if="row.error" class="mdc-item__error">{{ $t('adHocPutAway.dateCodeError') }}</div>
      </div>
      <div class="mdc-actions">
        <button type="button" class="mdc-btn" :disabled="applying" @click="emit('cancel')">
          {{ $t('actions.cancel') }}
        </button>
        <button type="button" class="mdc-btn mdc-btn--primary" :disabled="applying || !allFilled" @click="confirm">
          {{ $t('adHocPutAway.missingDateCodeConfirm') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive } from "vue";
import { resolveBatchDateCode } from "~/utils/adHocPutAwayDateCode";
import type { DateCodeFormat } from "~/utils/dateCode";
import type { AdHocPutAwayItem } from "~/services/types";

// Blocking date-code supplement dialog (owner 2026-12-31): a commit with
// items that carry NO date code (a scanned label without a date segment,
// or a manual entry left blank) is parked here — one input per missing
// item, the confirm stays disabled until every row holds a valid code.
// Values go through the same resolveBatchDateCode conversion as the
// batch / per-item inline inputs (YYYYMMDD → the flow's label format).
// Cancel returns to the list (the operator can remove items instead).

const props = defineProps<{
  /** The staged items whose dateCode is empty (page pre-filtered). */
  items: AdHocPutAwayItem[];
  /** The flow's date-code format (resolveBatchDateCode conversion). */
  format: DateCodeFormat;
  applying?: boolean;
}>();

const emit = defineEmits<{
  (e: "confirm", entries: Array<{ item: AdHocPutAwayItem; code: string }>): void;
  (e: "cancel"): void;
}>();

// One draft row per missing item — key by the item reference (staged items
// are stable objects; the dialog remounts per commit attempt via v-if).
const rows = props.items.map((item) => reactive({ item, raw: "", error: false }));

const allFilled = computed(() =>
  rows.every((row) => {
    const result = resolveBatchDateCode(row.raw, props.format);
    return result.ok && !!result.code;
  })
);

function confirm() {
  if (!allFilled.value || props.applying) return;
  const entries: Array<{ item: AdHocPutAwayItem; code: string }> = [];
  for (const row of rows) {
    const result = resolveBatchDateCode(row.raw, props.format);
    if (!result.ok || !result.code) {
      row.error = true;
      return;
    }
    entries.push({ item: row.item, code: result.code });
  }
  emit("confirm", entries);
}
</script>

<style scoped>
.mdc-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  display: grid;
  place-items: center;
  padding: 16px;
  z-index: 60;
}
.mdc-card {
  background: var(--color-surface, #fff);
  border-radius: 12px;
  padding: 16px;
  width: 100%;
  max-width: 360px;
  max-height: 80vh;
  overflow-y: auto;
  display: grid;
  gap: 10px;
}
.mdc-title {
  margin: 0;
  font-size: 1rem;
}
.mdc-hint {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--color-text-secondary, #52606d);
}
.mdc-item {
  display: grid;
  gap: 4px;
}
.mdc-item__label {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.mdc-item__part {
  font-size: 0.875rem;
  font-weight: 600;
}
.mdc-item__qty {
  font-size: 0.75rem;
  color: var(--color-text-secondary, #52606d);
}
.mdc-item input {
  padding: 8px 10px;
  border: 1px solid #cbd2d9;
  border-radius: 8px;
  font-size: 1rem;
  min-height: 40px;
}
.mdc-item__error {
  font-size: 0.75rem;
  color: var(--danger, #dc2626);
}
.mdc-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 4px;
}
.mdc-btn {
  padding: 8px 14px;
  border-radius: 8px;
  border: 1px solid #cbd2d9;
  background: transparent;
  font-size: 0.875rem;
  min-height: 40px;
}
.mdc-btn--primary {
  background: #0b5cab;
  border-color: #0b5cab;
  color: #fff;
}
.mdc-btn:disabled {
  opacity: 0.5;
}
</style>
