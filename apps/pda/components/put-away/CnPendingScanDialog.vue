<template>
  <div
    class="modal-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cn-pending-scan-title"
    @click.self="emit('close')"
    @keydown.esc="emit('close')"
  >
    <div class="modal">
      <div class="modal__header">
        <h3 id="cn-pending-scan-title">{{ $t('putAway.cn.pendingScan.title') }}</h3>
        <button type="button" class="modal__close" :aria-label="$t('actions.close')" @click="emit('close')">×</button>
      </div>

      <div class="modal__body">
        <p class="subtitle">{{ $t('putAway.cn.pendingScan.hint') }}</p>

        <table v-if="scans.length > 0" class="pending-scan__table">
          <thead>
            <tr>
              <th>{{ $t('putAway.cn.pendingScan.colPart') }}</th>
              <th>{{ $t('putAway.cn.pendingScan.colQty') }}</th>
              <th>{{ $t('putAway.cn.pendingScan.colDateCode') }}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="scan in scans" :key="scan.id">
              <td>
                {{ scan.partNo }}
                <span v-if="scan.wclItemNo && scan.wclItemNo !== scan.partNo" class="pending-scan__wcl">{{ scan.wclItemNo }}</span>
              </td>
              <td>{{ scan.qty }}</td>
              <td>{{ scan.dateCode || $t('common.stateNone') }}</td>
              <td>
                <button type="button" class="pending-scan__remove" :aria-label="$t('putAway.cn.pendingScan.remove')" @click="emit('remove', scan.id)">×</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="pending-scan__empty">{{ $t('putAway.cn.pendingScan.empty') }}</p>

        <p v-if="scans.length > 0" class="pending-scan__total">
          {{ $t('putAway.cn.pendingScan.total', { count: totalQty }) }}
        </p>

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
import type { PutAwayScan } from "~/services/types";

/** CN put-away pending-scan dialog (spec
 *  2026-12-04-cn-putaway-pending-scan-dialog-design.md): when the operator
 *  scans products before any shelf, the pieces stage shelf-less and this
 *  dialog lists everything scanned but not yet shelved — keep scanning to
 *  accumulate, then scan a shelf to put every piece onto it in one go
 *  (the existing selectShelf claim). Rows are removable; an empty list
 *  auto-closes the dialog (watch in the page). */

const props = defineProps<{ scans: PutAwayScan[] }>();

const emit = defineEmits<{
  (e: "remove", scanId: string): void;
  (e: "close"): void;
}>();

const totalQty = computed(() => props.scans.reduce((sum, s) => sum + s.qty, 0));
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
.pending-scan__table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
}
.pending-scan__table th,
.pending-scan__table td {
  text-align: left;
  padding: 0.5rem;
  border-bottom: 1px solid var(--border, #e5e7eb);
  word-break: break-word;
}
.pending-scan__wcl {
  display: block;
  color: var(--muted);
  font-size: 0.75rem;
}
.pending-scan__remove {
  background: transparent;
  border: none;
  color: var(--muted);
  font-size: 1.25rem;
  line-height: 1;
  cursor: pointer;
  padding: 0 0.25rem;
}
.pending-scan__empty {
  color: var(--muted);
  font-size: 0.875rem;
  margin: 0;
}
.pending-scan__total {
  margin: 0.75rem 0 0;
  font-weight: 600;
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
