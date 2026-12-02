<template>
  <Teleport to="body">
    <div v-if="review" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="transfer-review-title">
      <div class="modal">
        <div class="modal__header">
          <h3 id="transfer-review-title">{{ $t('internalTransfer.batch.reviewTitle') }}</h3>
          <p>{{ $t('internalTransfer.batch.destination', { shelf: review.preview.destinationShelfCode }) }}</p>
        </div>
        <div class="modal__body">
          <p class="total">{{ $t('internalTransfer.batch.reviewTotal', { parts: review.request.entries.length, qty: review.preview.totalQty }) }}</p>
          <p v-if="review.preview.willAutoFinish" class="finish-note">{{ $t('internalTransfer.batch.willAutoFinish') }}</p>
          <p v-if="review.outcomeUnknown" class="warning">{{ $t('internalTransfer.batch.outcomeUnknown') }}</p>

          <section v-for="entry in entryReviews" :key="entry.entry.entryId" class="review-entry">
            <div class="review-entry__heading">
              <strong>{{ groupTitle(entry.entry.groupKey) }}</strong>
              <span>{{ $t(`internalTransfer.batch.mode.${entry.entry.mode}`) }} · {{ entry.entry.qty.toLocaleString() }}</span>
            </div>
            <div v-for="(split, index) in entry.splits" :key="`${split.transferItemId}-${index}`" class="split">
              <span>{{ splitLabel(split) }}</span>
              <strong>× {{ split.qty.toLocaleString() }}</strong>
            </div>
          </section>

          <p v-if="error" class="form-error">{{ error }}</p>
          <div class="actions">
            <button type="button" class="btn" :disabled="committing" @click="emit('cancel')">
              {{ $t('actions.cancel') }}
            </button>
            <button type="button" class="btn btn-primary" :disabled="committing" autofocus @click="emit('confirm')">
              {{ confirmingLabel }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import type {
  InternalTransferBatchPreview,
  InternalTransferBatchRequest,
  InternalTransferBatchSplit,
} from "~/services/types";
import { toBrandDateCode } from "~/utils/dateCode";
import type { InternalTransferItemGroup } from "~/utils/internalTransferBatch";

export interface InternalTransferBatchReview {
  request: InternalTransferBatchRequest;
  preview: InternalTransferBatchPreview;
  outcomeUnknown: boolean;
}

const props = defineProps<{
  review: InternalTransferBatchReview | null;
  groups: InternalTransferItemGroup[];
  committing: boolean;
  error: string | null;
}>();

const emit = defineEmits<{
  confirm: [];
  cancel: [];
}>();

const { dateCodeFormatFor, dateCodeRender } = useFlowSteps();
const { t } = useI18n();

const entryReviews = computed(() => {
  if (!props.review) return [];
  return props.review.request.entries.map((entry) => ({
    entry,
    splits: props.review!.preview.splits.filter((split) => split.entryId === entry.entryId),
  }));
});

const confirmingLabel = computed(() => {
  if (props.committing) return t("internalTransfer.batch.committing");
  return t(props.review?.outcomeUnknown ? "internalTransfer.batch.retry" : "internalTransfer.batch.confirm");
});

function groupTitle(groupKey: string): string {
  const group = props.groups.find((candidate) => candidate.key === groupKey);
  return group?.wclItemNo ?? group?.partNo ?? groupKey;
}

function splitLabel(split: InternalTransferBatchSplit): string {
  const date = toBrandDateCode(split.dateCode, dateCodeFormatFor(split.brand), dateCodeRender());
  const source = split.sourceShelfCode ?? split.sourceBoxId ?? split.sourceType;
  return [`#${split.lineNumber ?? "—"}`, date, split.lotCode, source].filter(Boolean).join(" · ");
}
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(0, 0, 0, 0.5);
}
.modal {
  width: 100%;
  max-width: 36rem;
  max-height: 90vh;
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.modal__header,
.modal__body {
  padding: 1rem;
}
.modal__header {
  border-bottom: 1px solid var(--border);
}
.modal__header h3,
.modal__header p {
  margin: 0;
}
.modal__header p {
  margin-top: 0.25rem;
  color: var(--muted);
}
.total {
  font-size: 1.05rem;
  font-weight: 600;
}
.finish-note {
  color: var(--success);
}
.warning,
.form-error {
  color: var(--warning, var(--danger));
}
.review-entry {
  padding: 0.75rem 0;
  border-top: 1px solid var(--border);
}
.review-entry__heading,
.split {
  display: flex;
  justify-content: space-between;
  gap: 0.75rem;
}
.review-entry__heading span {
  color: var(--muted);
  font-size: 0.8125rem;
}
.split {
  margin-top: 0.4rem;
  color: var(--muted);
  font-size: 0.8125rem;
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
