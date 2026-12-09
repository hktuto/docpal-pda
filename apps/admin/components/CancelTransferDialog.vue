<script setup lang="ts">
import type { CancelRecordRow, CancelTransferableLine, CancelTransferableResult } from "~/utils/flowApi";

// Cancel line transfer dialog (spec 2026-12-09-cancel-line-transfer-design.md):
// pick the replacement order (pre-filled with the recorded replacement
// invoice), the backend annotates every cancelled line with the target match,
// and a line transfers whole — all its not-yet-put-back packages move onto
// the target order's matching line in one shot. A target without the part
// blocks the line (owner decision — no auto line creation).
const props = defineProps<{
  modelValue: boolean;
  record: CancelRecordRow | null;
}>();
const emit = defineEmits<{ "update:modelValue": [boolean]; changed: [] }>();

const flow = useFlowApi();
const { t } = useI18n();

const loading = ref(false);
const error = ref("");
const result = ref<CancelTransferableResult | null>(null);
const targetOrderNo = ref("");
const busyLine = ref<Record<string, boolean>>({});
const notice = ref("");

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    targetOrderNo.value = props.record?.replacementOrderNo ?? "";
    notice.value = "";
    error.value = "";
    load();
  }
);

async function load() {
  if (!props.record) return;
  loading.value = true;
  error.value = "";
  try {
    result.value = await flow.listCancelTransferable(props.record.id, targetOrderNo.value || undefined);
  } catch (e: any) {
    error.value = e?.message ?? String(e);
    result.value = null;
  } finally {
    loading.value = false;
  }
}

/** Target picked / edited — re-run the server-side pre-check. */
function onTargetCommit() {
  load();
}

function lineBlocked(line: CancelTransferableLine): string | null {
  if (!targetOrderNo.value.trim()) return t("cancelRecords.transferDialog.targetRequired");
  if (result.value?.targetError) return t(`cancelRecords.transferDialog.${result.value.targetError}`);
  if (result.value?.targetOrder && !result.value.targetOrder.open) return t("cancelRecords.transferDialog.target_order_not_open");
  if (!line.targetItemId) return t("cancelRecords.transferDialog.noPartOnTarget");
  // Un-picked path: a fully-picked target line has nothing to allocate.
  if (
    line.path === "allocate" &&
    line.targetItemQty !== null &&
    line.targetItemPickedQty !== null &&
    line.targetItemPickedQty >= line.targetItemQty
  ) {
    return t("cancelRecords.transferDialog.target_item_fulfilled");
  }
  return null;
}

function canTransfer(line: CancelTransferableLine): boolean {
  return !busyLine.value[line.pickingItemId] && !lineBlocked(line);
}

async function transfer(line: CancelTransferableLine) {
  if (!props.record) return;
  busyLine.value[line.pickingItemId] = true;
  error.value = "";
  notice.value = "";
  try {
    const res = await flow.transferCancelLine(props.record.id, {
      pickingItemId: line.pickingItemId,
      targetOrderNo: targetOrderNo.value.trim(),
    });
    notice.value =
      res.path === "allocate"
        ? t("cancelRecords.transferDialog.successAllocate", { qty: res.qty, order: res.targetOrderNo })
        : t("cancelRecords.transferDialog.success", {
            qty: res.qty,
            packages: res.packages,
            order: res.targetOrderNo,
          });
    await load();
    emit("changed");
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busyLine.value[line.pickingItemId] = false;
  }
}

function close() {
  emit("update:modelValue", false);
}
</script>

<template>
  <div v-if="modelValue" class="overlay" @click.self="close">
    <div class="dialog" role="dialog" aria-modal="true" :aria-label="$t('cancelRecords.transferDialog.title')">
      <button type="button" class="dialog-close" :aria-label="$t('cancelRecords.transferDialog.close')" @click="close">×</button>
      <h2>{{ $t("cancelRecords.transferDialog.title") }}</h2>
      <p class="muted explainer">{{ $t("cancelRecords.transferDialog.explainer") }}</p>

      <div class="field">
        <label>{{ $t("cancelRecords.transferDialog.targetLabel") }}</label>
        <PickingOrderSearchInput
          v-model="targetOrderNo"
          :exclude-id="record?.pickingOrderId ?? undefined"
          :aria-label="$t('cancelRecords.transferDialog.targetLabel')"
          :placeholder="$t('cancelRecords.replacementPlaceholder')"
          @commit="onTargetCommit"
        />
        <p v-if="result?.targetOrder" class="muted target-status">
          {{ result.targetOrder.orderNo }} · {{ result.targetOrder.status }}
        </p>
      </div>

      <div v-if="error" class="error-banner">{{ error }}</div>
      <div v-if="notice" class="notice-banner">{{ notice }}</div>
      <div v-if="loading" class="loading">{{ $t("admin.common.loading") }}</div>

      <table v-if="result" class="data">
        <thead>
          <tr>
            <th>{{ $t("cancelRecords.transferDialog.colPart") }}</th>
            <th>{{ $t("cancelRecords.transferDialog.colOrder") }}</th>
            <th>{{ $t("cancelRecords.transferDialog.colPending") }}</th>
            <th>{{ $t("cancelRecords.transferDialog.colTransferred") }}</th>
            <th>{{ $t("cancelRecords.transferDialog.colPutBack") }}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="line in result.lines" :key="line.pickingItemId">
            <td>
              <div>{{ line.wclItemNo ?? line.partNo }}</div>
              <div class="muted">{{ [line.brand, `${$t("cancelRecords.transferDialog.colItemQty")} ${line.itemQty}`].filter(Boolean).join(" · ") }}</div>
              <div v-if="line.path === 'allocate'" class="muted path-hint">{{ $t("cancelRecords.transferDialog.allocateHint") }}</div>
            </td>
            <td>{{ line.orderNo }}</td>
            <td>{{ line.pendingPackages > 0 ? $t("cancelRecords.transferDialog.qtyPackages", { qty: line.pendingQty, n: line.pendingPackages }) : "—" }}</td>
            <td>
              <span v-if="line.transferredPackages > 0" class="transferred-chip">
                {{ $t("cancelRecords.transferDialog.qtyPackages", { qty: line.transferredQty, n: line.transferredPackages }) }}
              </span>
              <span v-else>—</span>
            </td>
            <td>{{ line.putBackPackages > 0 ? $t("cancelRecords.transferDialog.qtyPackages", { qty: line.putBackQty, n: line.putBackPackages }) : "—" }}</td>
            <td class="action-cell">
              <button class="btn btn--sm" :disabled="!canTransfer(line)" @click="transfer(line)">
                {{ busyLine[line.pickingItemId] ? $t("cancelRecords.transferDialog.transferring") : $t("cancelRecords.transferDialog.transfer") }}
              </button>
              <div v-if="line.pendingPackages > 0 && lineBlocked(line)" class="muted block-reason">{{ lineBlocked(line) }}</div>
            </td>
          </tr>
          <tr v-if="result.lines.length === 0">
            <td colspan="6" class="muted">{{ $t("cancelRecords.transferDialog.none") }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.dialog {
  max-width: 56rem;
  width: min(56rem, 96vw);
}

.explainer {
  margin: 0 0 1rem;
}

.field {
  margin-bottom: 1rem;
  max-width: 24rem;
}

.target-status {
  margin: 0.25rem 0 0;
  font-size: 0.85rem;
}

.transferred-chip {
  color: var(--success, #15803d);
  font-weight: 600;
  white-space: nowrap;
}

.action-cell {
  min-width: 10rem;
}

.block-reason {
  font-size: 0.8rem;
  margin-top: 0.25rem;
}

.path-hint {
  font-size: 0.8rem;
}

.btn--sm {
  padding: 0.15rem 0.5rem;
  font-size: 0.85rem;
}
</style>
