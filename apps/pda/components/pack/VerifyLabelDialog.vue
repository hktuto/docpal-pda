<template>
  <div
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="verify-label-title"
    @click.self="emit('close')"
    @keydown.esc="emit('close')"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="verify-label-title">{{ $t('pack.verifyLabel.title') }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('actions.close')" @click="emit('close')">×</button>
      </div>

      <div class="modal__body">
        <p class="subtitle">{{ $t('pack.verifyLabel.scanHint') }}</p>

        <ul class="verify-label__list">
          <li v-for="label in labels" :key="label.raw" :class="{ 'verify-label__row--done': label.credited >= label.count }">
            <button
              type="button"
              class="verify-label__row"
              :disabled="label.credited >= label.count"
              @click="emit('select', label.raw)"
            >
              <span class="verify-label__raw">{{ label.raw }}</span>
              <span class="verify-label__meta">
                {{ label.partNo }}
                · {{ $t('pack.verifyLabel.chunks', { done: label.credited, total: label.count }) }}
                · {{ $t('pack.verifyLabel.each', { qty: label.qtyPerLabel }) }}
              </span>
              <span v-if="label.credited >= label.count" class="verify-label__done">✓</span>
            </button>
          </li>
        </ul>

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
/** Verify-label dialog (spec 2026-11-28-pack-moq-label-verify): lists the
 *  order's printed inner labels; scanning inside credits one MOQ chunk per
 *  scan (the page's handleScan routes the print-row match). Rows are also
 *  tappable — same credit path, for testing or a damaged QR. */
export interface VerifyLabelEntry {
  raw: string;
  partNo: string;
  /** MOQ per label. */
  qtyPerLabel: number;
  /** Number of printed labels sharing this QR text. */
  count: number;
  /** Chunks already credited. */
  credited: number;
}

defineProps<{ labels: VerifyLabelEntry[] }>();
const emit = defineEmits<{ (e: 'select', raw: string): void; (e: 'close'): void }>();
</script>

<style scoped>
.verify-label__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  max-height: 50vh;
  overflow-y: auto;
}
.verify-label__row {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  width: 100%;
  text-align: left;
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--border, #d0d5dd);
  border-radius: 0.5rem;
  background: var(--surface, #fff);
  font: inherit;
  color: inherit;
}
.verify-label__row:disabled {
  opacity: 0.55;
}
.verify-label__row--done .verify-label__raw {
  text-decoration: line-through;
}
.verify-label__raw {
  font-weight: 600;
  word-break: break-all;
}
.verify-label__meta {
  font-size: 0.8125rem;
  color: var(--text-secondary, #475467);
}
.verify-label__done {
  color: var(--success, #12b76a);
  font-weight: 700;
}
</style>
