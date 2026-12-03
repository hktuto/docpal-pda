<template>
  <Teleport to="body">
    <div
      v-if="open && items.length"
      class="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shelf-exchange-confirm-title"
    >
      <div class="modal">
        <div class="modal__header">
          <h3 id="shelf-exchange-confirm-title">{{ $t("shelfExchange.confirm.title") }}</h3>
        </div>
        <div class="modal__body">
          <p class="shelf-exchange__route">{{ sourceShelfCode }} → {{ targetShelfCode }}</p>
          <div
            v-for="(item, index) in items"
            :key="item.lotId"
            class="shelf-exchange__item"
          >
            <p class="shelf-exchange__item-no">
              {{ index + 1 }}. {{ item.partNo }}
            </p>
            <dl class="shelf-exchange__fields">
              <div v-if="item.wclItemNo" class="shelf-exchange__field">
                <dt>{{ $t("shelfExchange.confirm.wclItemNo") }}</dt>
                <dd>{{ item.wclItemNo }}</dd>
              </div>
              <div v-if="item.dateCode" class="shelf-exchange__field">
                <dt>{{ $t("shelfExchange.confirm.dateCode") }}</dt>
                <dd>{{ labelDateCode(item.dateCode, item.brand) }}</dd>
              </div>
              <div v-if="item.lotCode" class="shelf-exchange__field">
                <dt>{{ $t("shelfExchange.confirm.lotCode") }}</dt>
                <dd>{{ item.lotCode }}</dd>
              </div>
              <div v-if="item.coo" class="shelf-exchange__field">
                <dt>{{ $t("shelfExchange.confirm.coo") }}</dt>
                <dd>{{ item.coo }}</dd>
              </div>
              <div v-if="item.cow" class="shelf-exchange__field">
                <dt>{{ $t("shelfExchange.confirm.cow") }}</dt>
                <dd>{{ item.cow }}</dd>
              </div>
              <div class="shelf-exchange__field">
                <dt>{{ $t("shelfExchange.confirm.qty") }}</dt>
                <dd>{{ item.qty }}</dd>
              </div>
            </dl>
          </div>
          <div class="shelf-exchange__total">
            <span>{{ $t("shelfExchange.confirm.totalQty") }}</span>
            <strong>{{ totalQty }}</strong>
          </div>
          <div class="actions">
            <button type="button" class="btn" :disabled="committing" @click="emit('cancel')">
              {{ $t("actions.cancel") }}
            </button>
            <button
              type="button"
              class="btn btn--primary"
              :disabled="committing"
              autofocus
              @click="emit('confirm')"
            >
              {{
                committing
                  ? $t("shelfExchange.confirm.committing")
                  : $t("shelfExchange.confirm.confirm")
              }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { ShelfExchangePreview } from "~/services/types";
import { toBrandDateCode } from "~/utils/dateCode";

// Confirm dialog for a batch shelf exchange (spec
// 2026-12-03-shelf-exchange-batch-design.md): shows every queued lot + qty
// and the source → target route before the whole list moves atomically. The
// page owns the commit; this component only renders + emits.
const props = defineProps<{
  open: boolean;
  items: ShelfExchangePreview[];
  sourceShelfCode: string;
  targetShelfCode: string;
  committing: boolean;
}>();

const emit = defineEmits<{
  confirm: [];
  cancel: [];
}>();

const totalQty = computed(() => props.items.reduce((sum, i) => sum + i.qty, 0));

const { dateCodeFormatFor, dateCodeRender } = useFlowSteps();

// The preview's date code is the canonical YYWW lot value from the backend —
// render it in the label format, or the per-brand override when configured
// (NCC reels print YYMM; spec 2026-11-24).
function labelDateCode(code: string | null, brand?: string | null): string {
  return toBrandDateCode(code, dateCodeFormatFor(brand), dateCodeRender()) ?? "";
}
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  /* Above the toast host (z-index 1000). */
  z-index: 1100;
}

.modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  width: 100%;
  max-width: calc(100vw - 2rem);
  max-height: 90vh;
  overflow-y: auto;
}

.modal__header {
  padding: 1rem;
  border-bottom: 1px solid var(--border);
}

.modal__header h3 {
  margin: 0;
  font-size: 1rem;
}

.modal__body {
  padding: 1rem;
}

.shelf-exchange__route {
  margin: 0 0 0.75rem;
  font-size: 1.05rem;
  font-weight: 600;
}

.shelf-exchange__item {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.5rem 0.75rem;
  margin-bottom: 0.5rem;
}

.shelf-exchange__item-no {
  margin: 0 0 0.35rem;
  font-weight: 700;
}

.shelf-exchange__fields {
  margin: 0;
  display: grid;
  gap: 0.25rem;
}

.shelf-exchange__field {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
}

.shelf-exchange__field dt {
  color: var(--text-muted);
}

.shelf-exchange__field dd {
  margin: 0;
  font-weight: 600;
}

.shelf-exchange__total {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.5rem 0.75rem;
  border-top: 1px solid var(--border);
  margin-top: 0.25rem;
}

.shelf-exchange__total span {
  color: var(--text-muted);
}

.shelf-exchange__total strong {
  font-size: 1.05rem;
}

.actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 1rem;
}

.actions .btn {
  flex: 1;
}
</style>
