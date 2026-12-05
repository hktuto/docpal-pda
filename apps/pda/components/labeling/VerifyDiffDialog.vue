<template>
  <!-- Label-verify per-field diff (spec 2026-12-04-label-verify-template-
       decode): label value vs expected value rows, same per-field style as
       the pack page's label_item_mismatch toasts — but with the values, since
       template mode compares field by field. -->
  <div v-if="open" class="verify-diff" role="alertdialog" @click.self="close">
    <div class="verify-diff__card">
      <p class="verify-diff__title">{{ $t('labeling.apply.diffTitle') }}</p>
      <p v-if="message" class="verify-diff__message">{{ message }}</p>
      <table class="verify-diff__table">
        <thead>
          <tr>
            <th>{{ $t('labeling.apply.diffField') }}</th>
            <th>{{ $t('labeling.apply.diffLabel') }}</th>
            <th>{{ $t('labeling.apply.diffExpected') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.field" :class="{ 'verify-diff__row--bad': row.bad }">
            <td>{{ fieldLabel(row.field) }}</td>
            <td>{{ row.labelValue ?? '—' }}</td>
            <td>{{ row.expected ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
      <button class="btn btn--primary verify-diff__ok" @click="close">{{ $t('common.ok') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { LabelFieldCompare } from "~/services/types";

const props = defineProps<{
  open: boolean;
  /** Mismatch fields first, then the skipped/compared rest (order kept). */
  fields: LabelFieldCompare[];
  /** Optional plain reason line (label_unparsable carries one). */
  message?: string | null;
}>();

const emit = defineEmits<{ (e: "close"): void }>();

const rows = computed(() =>
  props.fields.map((f) => ({ ...f, bad: f.status === "mismatch" || f.expected === null }))
);

const FIELD_I18N: Record<string, string> = {
  part_no: "partNo",
  wcl_item_no: "wclItemNo",
  cus_item_no: "cusItemNo",
  date_code: "dateCode",
  lot_code: "lotCode",
  coo: "coo",
  cow: "cow",
  qty: "qty",
};

function fieldLabel(field: string): string {
  const { t } = useI18n();
  // Rule field keys are snake_case; pack.labelFields entries are camelCase.
  const key = `pack.labelFields.${FIELD_I18N[field] ?? field}`;
  // Unknown custom keys render the raw field key (i18n missing-key fallback
  // would print the whole path otherwise).
  return t(key) === key ? field : t(key);
}

function close() {
  emit("close");
}
</script>

<style scoped>
.verify-diff {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 60;
  padding: 1rem;
}
.verify-diff__card {
  background: var(--surface, #fff);
  border-radius: var(--radius, 0.5rem);
  padding: 1rem;
  max-width: 28rem;
  width: 100%;
  max-height: 80vh;
  overflow: auto;
}
.verify-diff__title {
  font-weight: 700;
  margin: 0 0 0.5rem;
}
.verify-diff__message {
  font-size: 0.8125rem;
  color: var(--danger, #b3261e);
  margin: 0 0 0.5rem;
}
.verify-diff__table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.8125rem;
}
.verify-diff__table th,
.verify-diff__table td {
  border: 1px solid var(--border, #dde3e9);
  padding: 0.25rem 0.5rem;
  text-align: left;
  word-break: break-all;
}
.verify-diff__row--bad td {
  background: rgba(179, 38, 30, 0.08);
}
.verify-diff__ok {
  margin-top: 0.75rem;
  width: 100%;
}
</style>
