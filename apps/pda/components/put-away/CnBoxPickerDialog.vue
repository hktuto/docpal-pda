<template>
  <div
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cn-box-picker-title"
    @click.self="emit('close')"
    @keydown.esc="emit('close')"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="cn-box-picker-title">{{ $t('putAway.cn.boxPicker.title') }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('actions.close')" @click="emit('close')">×</button>
      </div>

      <div class="modal__body">
        <p class="subtitle">{{ $t('putAway.cn.boxPicker.scanHint') }}</p>

        <input
          v-model="boxFilter"
          type="search"
          class="box-picker__search"
          :placeholder="$t('putAway.cn.boxPicker.searchPlaceholder')"
          :aria-label="$t('putAway.cn.boxPicker.searchPlaceholder')"
        />

        <ul class="box-picker__list">
          <li
            v-for="entry in filteredEntries"
            :key="entry.invoiceNo + '-' + entry.ctnNo"
            :class="{ 'box-picker__row--done': entry.remaining <= 0 }"
          >
            <button
              type="button"
              class="box-picker__row"
              :disabled="entry.remaining <= 0"
              @click="emit('select', entry)"
            >
              <span class="box-picker__ctn">{{ entry.ctnNo }}</span>
              <span class="box-picker__meta">
                <span v-if="multiInvoice" class="box-picker__invoice">{{ entry.invoiceNo }}</span>
                {{ $t('putAway.cn.boxPicker.seq', { boxSeq: entry.boxSeq, totalBoxes: entry.totalBoxes }) }}
                · {{ $t('putAway.cn.boxPicker.parts', { n: entry.parts.size }) }}
              </span>
              <span class="box-picker__qty">{{ entry.remaining }} / {{ entry.total }}</span>
              <span v-if="entry.remaining <= 0" class="box-picker__done">✓</span>
            </button>
          </li>
        </ul>

        <p class="box-picker__hint">{{ $t('putAway.cn.boxPicker.noBarcodeHint') }}</p>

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
export interface CnBoxPickerEntry {
  invoiceNo: string;
  ctnNo: string;
  boxSeq: number;
  totalBoxes: number;
  /** Distinct part numbers still remaining in this box. */
  parts: Set<string>;
  /** Net pcs remaining (declaration minus put-away minus local staged). */
  remaining: number;
  total: number;
}

/** Manual box picker for CN put-away (spec
 *  2026-12-04-cn-putaway-box-picker-exact-qty-design.md) — the port of
 *  picking's CartonPickerDialog (spec 2026-11-28): the task's box list
 *  doubles as the scan target (while open, a carton QR or a carton barcode
 *  selects the box); rows are tappable, which covers cartons without a
 *  barcode. Selecting a box opens the same box dialog a carton-QR scan
 *  would (same box numbering — listCnBoxes reuses resolveCnBox's rule). */

const props = defineProps<{
  entries: CnBoxPickerEntry[];
  /** Show each row's invoice no (tasks spanning several invoices). */
  multiInvoice: boolean;
}>();

const boxFilter = ref("");

/** Rows matching the search text (box no / invoice no, case-insensitive). */
const filteredEntries = computed(() => {
  const q = boxFilter.value.trim().toLowerCase();
  if (!q) return props.entries;
  return props.entries.filter(
    (e) => e.ctnNo.toLowerCase().includes(q) || e.invoiceNo.toLowerCase().includes(q)
  );
});

const emit = defineEmits<{
  (e: "select", entry: CnBoxPickerEntry): void;
  (e: "close"): void;
}>();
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
.box-picker__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}
.box-picker__search {
  width: 100%;
  box-sizing: border-box;
  margin-bottom: 0.75rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: inherit;
  font: inherit;
}
.box-picker__row {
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
  cursor: pointer;
}
.box-picker__row:disabled {
  opacity: 0.55;
  cursor: default;
}
.box-picker__row--done .box-picker__ctn {
  text-decoration: line-through;
}
.box-picker__ctn {
  font-weight: 600;
}
.box-picker__meta {
  flex: 1;
  font-size: 0.8125rem;
  color: var(--text-secondary, #475467);
}
.box-picker__invoice {
  font-weight: 600;
  margin-right: 0.25rem;
}
.box-picker__qty {
  font-size: 0.8125rem;
  color: var(--text-secondary, #475467);
  white-space: nowrap;
}
.box-picker__done {
  color: var(--success, #12b76a);
  font-weight: 700;
}
.box-picker__hint {
  margin: 0.625rem 0 0;
  font-size: 0.75rem;
  color: var(--text-tertiary, #98a2b3);
}
.actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 1rem;
}
.actions .btn {
  flex: 1;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  font-size: 0.9375rem;
  cursor: pointer;
}
.btn--secondary {
  background: var(--surface);
  border-color: var(--border);
  color: var(--text);
}
</style>
