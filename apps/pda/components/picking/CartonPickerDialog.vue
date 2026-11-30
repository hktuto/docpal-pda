<template>
  <div
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="carton-picker-title"
    @click.self="emit('close')"
    @keydown.esc="emit('close')"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="carton-picker-title">{{ $t('picking.cartonPicker.title') }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('actions.close')" @click="emit('close')">×</button>
      </div>

      <div class="modal__body">
        <p class="subtitle">{{ $t('picking.cartonPicker.scanHint') }}</p>

        <ul class="carton-picker__list">
          <li v-for="carton in cartons" :key="carton.ctn" :class="{ 'carton-picker__row--done': carton.remaining <= 0 }">
            <button
              type="button"
              class="carton-picker__row"
              :disabled="carton.remaining <= 0"
              @click="emit('select', carton.ctn)"
            >
              <span class="carton-picker__ctn">{{ carton.ctn }}</span>
              <span class="carton-picker__meta">
                {{ $t('picking.cartonPicker.parts', { n: carton.parts.size }) }}
                · {{ carton.remaining }} / {{ carton.total }}
              </span>
              <span v-if="carton.remaining <= 0" class="carton-picker__done">✓</span>
            </button>
          </li>
        </ul>

        <p class="carton-picker__hint">{{ $t('picking.cartonPicker.noBarcodeHint') }}</p>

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
/** Carton picker (spec 2026-11-28-picking-carton-picker-dialog): the list of
 *  the picking order's cartons doubles as the scan target — while it is open
 *  the hardware scanner accepts any barcode type (the page widens the
 *  symbology scope), so a carton scan selects the box directly. Rows are
 *  tappable, which covers cartons without a barcode. Selecting a carton
 *  queues everything the order still needs from it (same semantics as a
 *  direct carton scan). */

export interface CartonPickerEntry {
  ctn: string;
  /** Distinct part numbers still needed from this carton. */
  parts: Set<string>;
  remaining: number;
  total: number;
}

defineProps<{ cartons: CartonPickerEntry[] }>();
const emit = defineEmits<{ (e: 'select', ctn: string): void; (e: 'close'): void }>();
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: #00000080;
}
.modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  max-height: 90vh;
  max-width: calc(100vw - 2rem);
  overflow-y: auto;
  width: 100%;
}
.modal__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 1rem;
  border-bottom: 1px solid var(--border);
}
.modal__header h3 {
  margin: 0;
}
.modal__close {
  background: transparent;
  border: none;
  color: var(--muted);
  cursor: pointer;
  font-size: 1.5rem;
  line-height: 1;
}
.modal__body {
  padding: 1rem;
}
.subtitle {
  color: var(--muted);
  font-size: 0.875rem;
  margin: 0 0 1rem;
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
  background: var(--primary);
  border: 1px solid var(--primary);
  border-radius: var(--radius);
  color: #fff;
  cursor: pointer;
  font-size: 0.9375rem;
  padding: 0.5rem 0.75rem;
}
.btn--secondary {
  background: var(--surface);
  border-color: var(--border);
  color: var(--text);
}
.carton-picker__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}
.carton-picker__row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  text-align: left;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--border, #d0d5dd);
  border-radius: 0.5rem;
  background: var(--surface, #fff);
  font: inherit;
  color: inherit;
}
.carton-picker__row:disabled {
  opacity: 0.55;
}
.carton-picker__row--done .carton-picker__ctn {
  text-decoration: line-through;
}
.carton-picker__ctn {
  font-weight: 600;
}
.carton-picker__meta {
  flex: 1;
  font-size: 0.8125rem;
  color: var(--text-secondary, #475467);
}
.carton-picker__done {
  color: var(--success, #12b76a);
  font-weight: 700;
}
.carton-picker__hint {
  margin: 0.625rem 0 0;
  font-size: 0.75rem;
  color: var(--text-tertiary, #98a2b3);
}
</style>
