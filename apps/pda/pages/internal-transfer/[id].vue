<template>
  <div class="transfer-page" :class="{ 'has-batch': batchEntries.length > 0 }">
    <p v-if="pending" class="empty">{{ $t('common.loading') }}</p>
    <p v-else-if="loadError && !detail" class="empty error-text">{{ $t('common.errorPrefix', { message: loadError }) }}</p>

    <template v-else-if="detail">
      <div class="card order-card">
        <DetailRow :label="$t('internalTransfer.colFrom')" :value="fmtLoc(order.fromOrgId, order.fromSubInventoryCode)" />
        <DetailRow :label="$t('internalTransfer.colTo')" :value="fmtLoc(order.toOrgId, order.toSubInventoryCode)" />
      </div>

      <p v-if="heldByOther" class="banner banner--warn">{{ $t('internalTransfer.pda.lockHeld', { name: heldByOther }) }}</p>
      <p v-if="order.issueReason" class="banner banner--warn">
        {{ $t('internalTransfer.pda.issueBanner', { reason: $t(`internalTransfer.pda.issueReason.${order.issueReason}`), qty: order.issueQty ?? '—', note: order.issueNote ?? '' }) }}
      </p>
      <p v-if="actionError" class="banner banner--warn">{{ actionError }}</p>

      <div class="toolbar">
        <input v-model="search" class="search-input" type="search" :placeholder="$t('internalTransfer.batch.searchPlaceholder')" />
        <label class="hide-done"><input v-model="hideCompleted" type="checkbox" />{{ $t('internalTransfer.batch.hideCompleted') }}</label>
      </div>

      <p class="page-hint">{{ $t('internalTransfer.batch.hint') }}</p>
      <TransferGroupList
        :groups="visibleGroups"
        :packages="detail.packages"
        :entries="batchEntries"
        :stale-ids="staleIds"
        :disabled="batchDisabled"
        @toggle="toggleGroup"
        @edit="editEntry"
        @remove="removeEntry"
        @manual="openManual"
      />
      <EmptyState v-if="visibleGroups.length === 0">{{ $t('internalTransfer.batch.empty') }}</EmptyState>
      <p v-if="order.status === 'finished' && unshelvedPackages.length === 0" class="banner banner--ok">
        {{ $t('internalTransfer.pda.finishedNothing') }}
      </p>

      <ScanFab :loading="cameraScanning || previewing || committing" @click="scanByCamera" />
    </template>

    <p v-else class="empty">{{ $t('internalTransfer.pda.notFound') }}</p>

    <div v-if="batchEntries.length" class="batch-summary">
      <div>
        <strong>{{ $t('internalTransfer.batch.summary', { parts: batchGroupCount, qty: batchTotal }) }}</strong>
        <span>{{ $t('internalTransfer.batch.scanDestination') }}</span>
      </div>
    </div>

    <TransferEntryDialog
      v-model="entryDialogOpen"
      :groups="groups"
      :entries="batchEntries"
      :draft="entryDraft"
      :lock-group="entryDialogLockGroup"
      :lock-date="entryDialogLockDate"
      :date-display="entryDialogDateDisplay"
      @save="saveEntry"
    />
    <TransferBatchConfirmModal
      :review="batchReview"
      :groups="groups"
      :committing="committing"
      :error="reviewError"
      @confirm="confirmBatch"
      @cancel="cancelReview"
    />
  </div>
</template>

<script setup lang="ts">
import { useErrorMessage } from "~/composables/errorMessage";
import { useToast } from "~/composables/useToast";
import { useWarehouse } from "~/composables/useWarehouse";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { useBrandSymbologyScope } from "~/composables/useScannerConfig";
import { captureLabel, captureRawLabelValue, ocrResultToInput, useLabelScan } from "~/composables/useLabelScan";
import { I18nError } from "~/composables/i18nError";
import { ApiError } from "~/services/apiClient";
import { toBrandDateCode, toLabelDateCode } from "~/utils/dateCode";
import { filterScannedPartMatches } from "~/utils/text";
import {
  filterInternalTransferGroups,
  groupInternalTransferItems,
  internalTransferBatchTotal,
  internalTransferEntryCapacity,
  removeInternalTransferEntry,
  rebalanceInternalTransferAllSelections,
  setInternalTransferAllSelection,
  staleInternalTransferEntryIds,
  upsertInternalTransferEntry,
  type InternalTransferDateRow,
  type InternalTransferItemGroup,
} from "~/utils/internalTransferBatch";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import TransferGroupList from "~/components/internal-transfer/TransferGroupList.vue";
import TransferEntryDialog from "~/components/internal-transfer/TransferEntryDialog.vue";
import TransferBatchConfirmModal, {
  type InternalTransferBatchReview,
} from "~/components/internal-transfer/TransferBatchConfirmModal.vue";
import type {
  InternalTransferBatchEntryInput,
  InternalTransferBatchRequest,
  InternalTransferPickingDetail,
} from "~/services/types";

const { t } = useI18n();
const { dateCodeFormat, dateCodeFormatFor, dateCodeRender } = useFlowSteps();

definePageMeta({ title: "meta.internalTransferDetail" });
useHead({ title: t("internalTransfer.pda.detailTitle") });

const route = useRoute();
const orderId = route.params.id as string;
const warehouse = useWarehouse();
const errorMessage = useErrorMessage();
const { showToast } = useToast();

const detail = ref<InternalTransferPickingDetail | null>(null);
const pending = ref(true);
const loadError = ref<string | null>(null);
const actionError = ref<string | null>(null);
const heldByOther = ref<string | null>(null);

const search = ref("");
const hideCompleted = ref(false);
const shelves = ref<{ code: string }[]>([]);

const batchEntries = ref<InternalTransferBatchEntryInput[]>([]);
const batchId = ref<string | null>(null);
const entryDialogOpen = ref(false);
const entryDialogLockGroup = ref(false);
const entryDialogLockDate = ref(false);
const entryDialogDateDisplay = ref("");
const entryDraft = ref<InternalTransferBatchEntryInput | null>(null);
const previewing = ref(false);
const committing = ref(false);
const batchReview = ref<InternalTransferBatchReview | null>(null);
const reviewError = ref<string | null>(null);
const cameraScanning = ref(false);

const order = computed(() => detail.value!.order);
const isActive = computed(() => ["allocated", "picking", "issue"].includes(order.value.status));
const unshelvedPackages = computed(() =>
  detail.value?.packages.filter((pkg) => pkg.shelfCode === null && pkg.pickingPackageId === null) ?? []
);
const groups = computed(() => groupInternalTransferItems(detail.value?.items ?? []));
const visibleGroups = computed(() =>
  filterInternalTransferGroups(groups.value, search.value, hideCompleted.value, batchEntries.value)
);
const staleIds = computed(() => staleInternalTransferEntryIds(groups.value, batchEntries.value));
const batchTotal = computed(() => internalTransferBatchTotal(batchEntries.value));
const batchGroupCount = computed(() => new Set(batchEntries.value.map((entry) => entry.groupKey)).size);
const batchDisabled = computed(
  () => previewing.value || committing.value || !!batchReview.value || entryDialogOpen.value || heldByOther.value !== null
);
const scanTargets = computed(() =>
  [...new Set((detail.value?.items ?? []).flatMap((item) => [item.partNo, item.wclItemNo]).filter((value): value is string => Boolean(value)))]
);
const scanBrands = computed(() => [
  ...new Set(
    [
      ...(detail.value?.items.flatMap((item) => item.allocations.map((allocation) => allocation.brand)) ?? []),
      ...(detail.value?.packages.map((pkg) => pkg.brand) ?? []),
    ].filter((value): value is string => Boolean(value))
  ),
]);

usePageHeader({
  title: () => detail.value?.order.orderNo,
});

function fmtLoc(orgId: number | null, code: string | null): string {
  return orgId === null && !code ? "—" : `${orgId ?? "?"} / ${code ?? "?"}`;
}

const LOCK_REFRESH_MS = 3 * 60 * 1000;
let lockTimer: ReturnType<typeof setInterval> | null = null;
// Set on unmount/pagehide: an in-flight load() must not re-acquire the lock
// after the release has been sent (bug: admin could not edit the allocation).
let lockDisposed = false;
let lockAcquired = false;

async function acquireLock(): Promise<void> {
  if (!detail.value || !isActive.value) {
    heldByOther.value = null;
    return;
  }
  if (lockDisposed) return;
  try {
    await warehouse.acquireInternalTransferWorkLock(orderId);
    lockAcquired = true;
    heldByOther.value = null;
  } catch (error: unknown) {
    const body = (error as { body?: { error?: string; holderName?: string } }).body;
    if (body?.error === "lock_held") heldByOther.value = body.holderName ?? "—";
  }
}

async function load() {
  try {
    detail.value = await warehouse.getInternalTransferPickingDetail(orderId);
    loadError.value = null;
    await acquireLock();
  } catch (error: unknown) {
    loadError.value = errorMessage(error);
  } finally {
    pending.value = false;
  }
}

useVisibleReload(load, ["/internal-transfer-orders"]);

function releaseLock(): void {
  lockDisposed = true;
  lockAcquired = false;
  // keepaliveDel: survives the page being killed by Android on back/leave.
  // Backend only clears the row when working_by matches this actor, so a
  // late release can never steal someone else's lock.
  warehouse.releaseInternalTransferWorkLock(orderId);
}

onMounted(() => {
  lockTimer = setInterval(acquireLock, LOCK_REFRESH_MS);
  window.addEventListener("pagehide", releaseLock);
  window.addEventListener("beforeunload", beforeUnload);
});

onUnmounted(() => {
  if (lockTimer) clearInterval(lockTimer);
  window.removeEventListener("pagehide", releaseLock);
  window.removeEventListener("beforeunload", beforeUnload);
  releaseLock();
});

function beforeUnload(event: BeforeUnloadEvent) {
  if (batchEntries.value.length > 0) event.preventDefault();
}

onBeforeRouteLeave(() => {
  if (batchEntries.value.length > 0) return window.confirm(t("internalTransfer.batch.leaveWarning"));
});

// --- local pending batch ----------------------------------------------------

function localId(): string {
  return crypto.randomUUID();
}

function setBatchEntries(next: InternalTransferBatchEntryInput[]) {
  batchEntries.value = rebalanceInternalTransferAllSelections(groups.value, next);
  if (next.length === 0) batchId.value = null;
  else if (!batchId.value) batchId.value = localId();
  actionError.value = null;
}

function toggleGroup(group: InternalTransferItemGroup, checked: boolean) {
  setBatchEntries(setInternalTransferAllSelection(batchEntries.value, group, checked, localId()));
}

function openManual(group: InternalTransferItemGroup, row: InternalTransferDateRow) {
  entryDraft.value = {
    entryId: localId(),
    groupKey: group.key,
    mode: "manual",
    qty: 0,
    // Detail dates are canonical; the batch boundary expects the warehouse's
    // label/manual format. Brand-specific month/day rendering is display-only.
    dateCode: toLabelDateCode(row.dateCode, dateCodeFormat.value),
  };
  entryDialogLockGroup.value = true;
  entryDialogLockDate.value = true;
  entryDialogDateDisplay.value = toBrandDateCode(row.dateCode, dateCodeFormatFor(row.brand), dateCodeRender()) ?? "";
  entryDialogOpen.value = true;
}

function editEntry(entry: InternalTransferBatchEntryInput) {
  entryDraft.value = { ...entry };
  entryDialogLockGroup.value = true;
  entryDialogLockDate.value = false;
  entryDialogDateDisplay.value = "";
  entryDialogOpen.value = true;
}

function saveEntry(entry: InternalTransferBatchEntryInput) {
  const group = groups.value.find((candidate) => candidate.key === entry.groupKey);
  if (!group) return;
  if (entry.qty > internalTransferEntryCapacity(group, batchEntries.value, entry.entryId)) {
    showToast(t("internalTransfer.batch.overQuantity", { qty: internalTransferEntryCapacity(group, batchEntries.value, entry.entryId) }));
    return;
  }
  setBatchEntries(upsertInternalTransferEntry(batchEntries.value, entry));
}

function removeEntry(entryId: string) {
  setBatchEntries(removeInternalTransferEntry(batchEntries.value, entryId));
}

async function stageItemScan(raw: string): Promise<boolean> {
  try {
    const parsedResult = await labelScan.parseRawValue(raw, undefined, scanBrands.value, scanTargets.value);
    const parsed = ocrResultToInput(parsedResult.parsed);
    const matches = filterScannedPartMatches(
      detail.value?.items ?? [],
      (item) => [item.partNo, item.wclItemNo],
      { partNo: parsed.partNo, wclItemNo: parsed.wclItemNo }
    );
    const groupKeys = [...new Set(matches.map((item) => item.groupKey))];
    if (groupKeys.length !== 1) {
      showToast(t(groupKeys.length > 1 ? "internalTransfer.batch.ambiguousItem" : "internalTransfer.pda.noMatch"));
      return false;
    }
    const group = groups.value.find((candidate) => candidate.key === groupKeys[0]);
    if (!group || group.shelfableQty <= 0) {
      showToast(t("internalTransfer.batch.notShelfable"));
      return false;
    }
    const parsedQty = Number(parsed.qty);
    const validQty = parsed.qty !== "" && Number.isInteger(parsedQty) && parsedQty > 0;
    const entry: InternalTransferBatchEntryInput = {
      entryId: localId(),
      groupKey: group.key,
      mode: "qr",
      qty: validQty ? parsedQty : 0,
      partNo: parsed.partNo || null,
      wclItemNo: parsed.wclItemNo || null,
      dateCode: parsed.dateCode || null,
      lotCode: parsed.lotCode || null,
      coo: parsed.coo || null,
      cow: parsed.cow || null,
    };
    if (!validQty) {
      entryDraft.value = entry;
      entryDialogLockGroup.value = true;
      entryDialogLockDate.value = false;
      entryDialogDateDisplay.value = "";
      entryDialogOpen.value = true;
      return true;
    }
    const capacity = internalTransferEntryCapacity(group, batchEntries.value);
    if (parsedQty > capacity) {
      showToast(t("internalTransfer.batch.overQuantity", { qty: capacity }));
      return false;
    }
    setBatchEntries(upsertInternalTransferEntry(batchEntries.value, entry));
    showToast(t("internalTransfer.batch.staged", { part: group.wclItemNo ?? group.partNo, qty: parsedQty }));
    return true;
  } catch (error: unknown) {
    actionError.value = errorMessage(error);
    return false;
  }
}

async function handleRawScan(raw: string): Promise<boolean> {
  const value = raw.trim().toUpperCase();
  if (!value) return false;
  try {
    if (shelves.value.length === 0) shelves.value = await warehouse.getShelves();
  } catch {
    showToast(t("internalTransfer.pda.shelfListUnavailable"));
    return false;
  }
  const shelf = shelves.value.find((candidate) => candidate.code.toUpperCase() === value);
  if (shelf) {
    if (batchEntries.value.length > 0) return previewBatch(shelf.code);
    showToast(t("internalTransfer.batch.selectFirst"));
    return false;
  }
  return stageItemScan(raw);
}

async function scanByCamera() {
  if (cameraScanning.value || batchDisabled.value) return;
  cameraScanning.value = true;
  try {
    const capture = await captureLabel();
    if (!capture) return;
    const ok = await handleRawScan(captureRawLabelValue(capture));
    if (ok) playScanSuccess();
    else playScanError();
  } catch (error: unknown) {
    playScanError();
    actionError.value = errorMessage(error);
  } finally {
    cameraScanning.value = false;
  }
}

const labelScan = useLabelScan();
useHardwareScanner({
  enabled: () => !!detail.value && !cameraScanning.value && !batchDisabled.value,
  onScan: handleRawScan,
});
useBrandSymbologyScope(scanBrands, { withShelfCodes: true });

// --- preview + atomic commit ------------------------------------------------

async function previewBatch(destinationShelfCode: string): Promise<boolean> {
  if (previewing.value || committing.value || batchEntries.value.length === 0) return false;
  if (!batchId.value) batchId.value = localId();
  const request: InternalTransferBatchRequest = {
    batchId: batchId.value,
    destinationShelfCode,
    entries: batchEntries.value.map((entry) => ({ ...entry })),
  };
  previewing.value = true;
  actionError.value = null;
  reviewError.value = null;
  try {
    const preview = await warehouse.previewInternalTransferBatch(orderId, request);
    batchReview.value = { request, preview, outcomeUnknown: false };
    return true;
  } catch (error: unknown) {
    actionError.value = errorMessage(error);
    return false;
  } finally {
    previewing.value = false;
  }
}

function isUnknownCommitOutcome(error: unknown): boolean {
  return (
    (error instanceof I18nError && error.code === "network_error") ||
    (error instanceof ApiError && error.status >= 200 && error.status < 300)
  );
}

async function confirmBatch() {
  const review = batchReview.value;
  if (!review || committing.value) return;
  committing.value = true;
  reviewError.value = null;
  try {
    const result = await warehouse.commitInternalTransferBatch(orderId, {
      ...review.request,
      entries: review.request.entries.map((entry) => ({ ...entry })),
      planHash: review.preview.planHash,
    });
    setBatchEntries([]);
    batchReview.value = null;
    showToast(
      t(result.autoFinished ? "internalTransfer.batch.committedFinished" : "internalTransfer.batch.committed", {
        qty: result.totalQty,
        shelf: result.destinationShelfCode,
      })
    );
    await load();
  } catch (error: unknown) {
    const message = errorMessage(error);
    if (isUnknownCommitOutcome(error)) {
      // Keep the exact request/hash frozen. Retry uses the durable batch receipt
      // if the original stock transaction actually committed.
      review.outcomeUnknown = true;
      reviewError.value = t("internalTransfer.batch.outcomeUnknown");
    } else {
      batchReview.value = null;
      actionError.value = message;
      await load();
    }
  } finally {
    committing.value = false;
  }
}

function cancelReview() {
  if (batchReview.value?.outcomeUnknown) {
    reviewError.value = t("internalTransfer.batch.retryRequired");
    return;
  }
  batchReview.value = null;
  reviewError.value = null;
}
</script>

<style scoped>
.transfer-page {
  padding-bottom: 1rem;
}
.transfer-page.has-batch {
  padding-bottom: 6rem;
}
.order-card {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
  margin-bottom: 1rem;
  overflow-wrap: anywhere;
}
.order-card :deep(.detail-row) {
  padding: 0;
  border-bottom: 0;
}
.page-hint {
  color: var(--muted);
  font-size: 0.8125rem;
}
.toolbar {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 0.625rem;
  align-items: center;
  margin-bottom: 0.75rem;
}
.search-input {
  min-width: 0;
  padding: 0.65rem;
  font: inherit;
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.hide-done {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.8125rem;
}
.page-hint {
  line-height: 1.45;
}
.banner {
  margin: 0 0 1rem;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius);
  font-size: 0.875rem;
}
.banner--warn {
  background: rgba(240, 220, 160, 0.18);
  border: 1px solid rgba(240, 220, 160, 0.45);
  color: var(--warning, #b08d2a);
}
.banner--ok {
  background: rgba(22, 163, 74, 0.12);
  border: 1px solid rgba(22, 163, 74, 0.35);
  color: var(--success);
}
.error-text {
  color: var(--danger);
}
.batch-summary {
  position: fixed;
  z-index: 50;
  right: 0;
  bottom: 0;
  left: 0;
  padding: 0.75rem 5rem 0.75rem 1rem;
  background: var(--surface);
  border-top: 1px solid var(--border);
  box-shadow: var(--shadow);
}
.batch-summary > div {
  display: grid;
  gap: 0.2rem;
  max-width: 42rem;
  margin: 0 auto;
}
.batch-summary span {
  color: var(--muted);
  font-size: 0.8125rem;
}
.has-batch :deep(.scan-fab) {
  bottom: 5rem;
}
</style>
