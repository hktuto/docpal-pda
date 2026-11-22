<template>
  <div
    v-if="open"
    class="modal-overlay"
    role="alertdialog"
    aria-modal="true"
    aria-labelledby="scan-block-title"
  >
    <div class="modal scan-block">
      <div class="modal__header">
        <h3 id="scan-block-title" class="scan-block__title">⚠ {{ $t('picking.scanBlocked.title') }}</h3>
      </div>
      <div class="modal__body">
        <p v-if="raw" class="scan-block__raw">{{ $t('picking.scanBlocked.scanned') }}<code>{{ raw }}</code></p>
        <p class="scan-block__reason">{{ reason }}</p>
        <p class="scan-block__hint">{{ $t('picking.scanBlocked.hint') }}</p>
      </div>
      <div class="scan-block__actions">
        <button type="button" class="btn scan-block__confirm" @click="emit('confirm')">
          {{ $t('picking.scanBlocked.confirm') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * Blocking scan-failure dialog (spec 2026-12-01-picking-guided-scan-mode):
 * a failed scan opens this modal and the operator MUST confirm manually
 * before scanning again — hardware intake is paused while it is open; a
 * newly scanned code is ignored, never auto-dismisses the dialog.
 */
defineProps<{
  open: boolean;
  raw: string;
  reason: string;
}>();

const emit = defineEmits<{ (e: "confirm"): void }>();
</script>

<style scoped>
.scan-block__title {
  color: #b91c1c;
}

.scan-block__raw {
  font-size: 0.875rem;
  color: var(--muted, #6b7280);
  margin-bottom: 0.5rem;
  word-break: break-all;
}

.scan-block__raw code {
  display: block;
  font-size: 1rem;
  color: var(--text, #111827);
  font-weight: 600;
}

.scan-block__reason {
  font-size: 1.05rem;
  font-weight: 600;
  color: #b91c1c;
  margin-bottom: 0.75rem;
}

.scan-block__hint {
  font-size: 0.875rem;
  color: var(--muted, #6b7280);
}

.scan-block__actions {
  padding: 0.75rem 1rem;
  border-top: 1px solid var(--muted-light, #e5e7eb);
}

.scan-block__confirm {
  width: 100%;
  min-height: 2.75rem;
  font-size: 1rem;
}
</style>
