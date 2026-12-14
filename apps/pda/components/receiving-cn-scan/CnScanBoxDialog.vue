<template>
  <div
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cn-scan-box-title"
    @click.self="emit('close')"
    @keydown.esc="emit('close')"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="cn-scan-box-title">{{ $t('receivingScan.box.title') }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('actions.close')" @click="emit('close')">×</button>
      </div>

      <div class="modal__body">
        <p class="subtitle">{{ $t('receivingScan.box.scanHint') }}</p>

        <input
          v-model="boxFilter"
          type="search"
          class="box-scan__search"
          :placeholder="$t('receivingScan.box.searchPlaceholder')"
          :aria-label="$t('receivingScan.box.searchPlaceholder')"
          @keydown.enter.prevent="onSearchEnter"
        />

        <ul class="box-scan__list">
          <li
            v-for="entry in filteredEntries"
            :key="entry.invoiceNo + '-' + entry.ctnNo"
            :class="{ 'box-scan__row--done': entry.takes.length === 0 }"
          >
            <button
              type="button"
              class="box-scan__row"
              :disabled="entry.takes.length === 0"
              @click="emit('select', entry)"
            >
              <span class="box-scan__ctn">{{ entry.ctnNo }}</span>
              <span class="box-scan__meta">
                <span v-if="multiInvoice" class="box-scan__invoice">{{ entry.invoiceNo }}</span>
                {{ $t('receivingScan.box.seq', { boxSeq: entry.boxSeq, totalBoxes: entry.totalBoxes }) }}
                · {{ $t('receivingScan.box.lines', { n: entry.lines.length }) }}
              </span>
              <span class="box-scan__qty">
                <template v-if="entry.takes.length > 0">
                  {{ $t('receivingScan.box.creditQty', { qty: entry.takeQty }) }}
                </template>
                <template v-else>{{ $t('receivingScan.box.done') }}</template>
              </span>
              <span v-if="entry.takes.length === 0" class="box-scan__done">✓</span>
            </button>
          </li>
        </ul>

        <p class="box-scan__hint">{{ $t('receivingScan.box.noBarcodeHint') }}</p>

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
import type { CnScanBoxEntry } from "~/utils/cnScanBox";
import { parseCnBoxQr, parseCnKoaCartonCheck } from "~/utils/cnBoxQr";

// Box-scan picker for the CN receiving scan page (掃箱). Same pattern as the
// CN put-away box picker: the task's box list doubles as the scan target —
// while open, a carton QR (or a carton number matching exactly one box) is
// routed by the page to the confirm step; rows are tappable, covering boxes
// without a printed QR. Selecting a box asks for a confirm (the box's live
// item count + total qty) BEFORE one aggregate takes event credits it all.
//
// Scanner-aware search (2026-12-11 fix): the wedge types into this input —
// a carton QR landing in boxFilter would otherwise just filter the list to
// nothing (the "選不了箱" report). So: a value that parses as a carton QR
// (printed or KOA carton-check) is emitted to the page's box handler
// immediately; an exact single ctnNo match is emitted as a direct select;
// anything else stays a filter.

const props = defineProps<{
  entries: CnScanBoxEntry[];
  /** Show each row's invoice no (tasks spanning several invoices). */
  multiInvoice: boolean;
}>();

const boxFilter = ref("");

const filteredEntries = computed(() => {
  const q = boxFilter.value.trim().toLowerCase();
  if (!q) return props.entries;
  return props.entries.filter(
    (e) => e.ctnNo.toLowerCase().includes(q) || e.invoiceNo.toLowerCase().includes(q)
  );
});

const emit = defineEmits<{
  (e: "select", entry: CnScanBoxEntry): void;
  (e: "scan", value: string): void;
  (e: "close"): void;
}>();

/** Route a scan-shaped value to the page's box handler: printed carton QR,
 *  KOA carton-check QR, or an exact single ctnNo. Returns true when it took
 *  the value (the caller should clear the filter); false = keep filtering. */
function resolveScan(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (parseCnBoxQr(v) || parseCnKoaCartonCheck(v)) {
    emit("scan", v);
    return true;
  }
  const exact = props.entries.filter((e) => e.ctnNo === v);
  if (exact.length === 1) {
    emit("select", exact[0]!);
    return true;
  }
  return false;
}

function onSearchEnter(): void {
  if (resolveScan(boxFilter.value)) boxFilter.value = "";
}

// Broadcast scans fill the focused input without an Enter — watch the filter
// and emit immediately when the value is scan-shaped.
watch(boxFilter, (v) => {
  const t = v.trim();
  if (t && (parseCnBoxQr(t) || parseCnKoaCartonCheck(t))) {
    boxFilter.value = "";
    emit("scan", t);
  }
});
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
  background: rgba(0, 0, 0, 0.5);
}
.modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 1rem;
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
  font-size: 1rem;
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
  font-size: 0.8125rem;
  margin: 0 0 0.75rem;
}
.box-scan__search {
  width: 100%;
  box-sizing: border-box;
  margin-bottom: 0.75rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: inherit;
  font: inherit;
}
.box-scan__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.375rem;
}
.box-scan__row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  text-align: left;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  font: inherit;
  color: inherit;
  cursor: pointer;
}
.box-scan__row:disabled {
  opacity: 0.55;
  cursor: default;
}
.box-scan__row--done .box-scan__ctn {
  text-decoration: line-through;
}
.box-scan__ctn {
  font-weight: 600;
}
.box-scan__meta {
  flex: 1;
  font-size: 0.8125rem;
  color: var(--muted);
  min-width: 0;
}
.box-scan__invoice {
  font-weight: 600;
  margin-right: 0.25rem;
}
.box-scan__qty {
  font-size: 0.8125rem;
  color: var(--muted);
  white-space: nowrap;
}
.box-scan__done {
  color: var(--success, #12b76a);
  font-weight: 700;
}
.box-scan__hint {
  margin: 0.625rem 0 0;
  font-size: 0.75rem;
  color: var(--muted);
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1rem;
}
</style>
