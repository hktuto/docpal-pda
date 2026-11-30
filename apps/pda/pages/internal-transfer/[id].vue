<template>
  <div class="transfer-page" :class="{ 'has-batch': batchEntries.length > 0 }">
    <p v-if="pending" class="empty">{{ $t('common.loading') }}</p>
    <p v-else-if="loadError && !detail" class="empty error-text">{{ $t('common.errorPrefix', { message: loadError }) }}</p>

    <template v-else-if="detail">
      <div class="card order-card">
        <DetailRow :label="$t('internalTransfer.colFrom')" :value="fmtLoc(order.fromOrgId, order.fromSubInventoryCode)" />
        <DetailRow :label="$t('internalTransfer.colTo')" :value="fmtLoc(order.toOrgId, order.toSubInventoryCode)" />
        <DetailRow :label="$t('internalTransfer.colStatus')" :value="$t(`internalTransfer.status.${order.status}`)" />
        <DetailRow :label="$t('internalTransfer.colAllocation')" :value="$t(`status.allocation.${order.allocationStatus}`)" />
        <DetailRow v-if="order.pickingOrderId" :label="$t('internalTransfer.assignTitle')">
          <NuxtLink :to="`/picking/${order.pickingOrderId}`">{{ $t('internalTransfer.pda.openDelegated') }}</NuxtLink>
        </DetailRow>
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

      <details class="advanced card" @toggle="onAdvancedToggle">
        <summary>{{ $t('internalTransfer.batch.advanced') }}</summary>
        <p class="page-hint">{{ $t('internalTransfer.batch.advancedHint') }}</p>
        <template v-if="isActive">
          <div v-if="pickingShelfScan !== 'off'" class="card source-card">
            <div>
              <span class="source-label">{{ $t('internalTransfer.batch.sourceShelf') }}</span>
              <strong>{{ sourceShelf || $t('internalTransfer.batch.sourceOptional') }}</strong>
            </div>
            <div class="source-actions">
              <button type="button" class="btn btn-small" :disabled="batchDisabled" @click="sourceScanArmed = true">
                {{ sourceScanArmed ? $t('internalTransfer.batch.scanSourceNow') : $t('internalTransfer.batch.setSource') }}
              </button>
              <button v-if="sourceShelf" type="button" class="btn btn-small" :disabled="batchDisabled" @click="sourceShelf = null">×</button>
            </div>
          </div>
          <div v-for="item in detail.items" :key="item.id" class="advanced-item">
            <DetailRow :label="$t('internalTransfer.colPartNo')" :value="item.wclItemNo ?? item.partNo" />
            <DetailRow :label="$t('internalTransfer.colQty')" :value="`${item.pickedQty} / ${item.qty}`" />
            <div v-for="allocation in item.allocations" :key="allocation.id" class="guide-row">
              <span>{{ allocSource(allocation) }} × {{ allocation.qty }}</span>
              <button class="btn btn-small" :disabled="busy || heldByOther !== null" @click="pick(item, allocation)">
                {{ $t('internalTransfer.pda.pick') }}
              </button>
            </div>
          </div>
        </template>

        <h3 class="section-subtitle">{{ $t('internalTransfer.pda.packages') }}</h3>
        <p v-if="detail.packages.length === 0" class="empty">{{ $t('internalTransfer.pda.noPackages') }}</p>
        <div v-for="pkg in detail.packages" :key="pkg.id" class="advanced-item">
          <DetailRow :label="$t('internalTransfer.colPartNo')" :value="pkg.partNo" />
          <DetailRow :label="$t('internalTransfer.colQty')" :value="String(pkg.qty)" />
          <DetailRow :label="$t('internalTransfer.pda.batch')" :value="packageBatch(pkg)" />
          <DetailRow v-if="pkg.shelfCode" :label="$t('internalTransfer.batch.destinationShelf')" :value="pkg.shelfCode" />
          <button
            v-if="isActive && !pkg.shelfCode && !pkg.pickingPackageId"
            class="btn btn-small btn-danger"
            :disabled="busy"
            @click="removePackage(pkg)"
          >
            {{ $t('internalTransfer.pda.removePackage') }}
          </button>
        </div>

        <template v-if="isActive">
          <div v-if="!issueOpen" class="actions-card">
            <button class="btn" :disabled="busy || finishing" @click="issueOpen = true">
              {{ $t('internalTransfer.pda.reportIssue') }}
            </button>
            <button class="btn btn-primary" :disabled="busy || finishing || heldByOther !== null" @click="finish">
              {{ finishing ? $t('internalTransfer.pda.finishing') : $t('internalTransfer.pda.finish') }}
            </button>
          </div>
          <div v-else class="issue-form">
            <select v-model="issueReason" class="issue-input">
              <option value="insufficient_stock">{{ $t('internalTransfer.pda.issueReason.insufficient_stock') }}</option>
              <option value="cannot_divide">{{ $t('internalTransfer.pda.issueReason.cannot_divide') }}</option>
              <option value="other">{{ $t('internalTransfer.pda.issueReason.other') }}</option>
            </select>
            <input v-if="issueReason === 'insufficient_stock'" v-model="issueQty" class="issue-input" type="number" min="0" :placeholder="$t('internalTransfer.pda.issueQty')" />
            <input v-model="issueNote" class="issue-input" type="text" :placeholder="$t('internalTransfer.pda.issueNote')" />
            <div class="actions-card">
              <button class="btn" :disabled="busy" @click="issueOpen = false">{{ $t('actions.cancel') }}</button>
              <button class="btn btn-primary" :disabled="busy" @click="submitIssue">{{ $t('internalTransfer.pda.reportIssue') }}</button>
            </div>
          </div>
        </template>
      </details>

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
import { badgeClass } from "~/composables/useStatusBadge";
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
  InternalTransferPackageRow,
  InternalTransferPickingAllocation,
  InternalTransferPickingDetail,
  InternalTransferPickingItem,
} from "~/services/types";

const { t } = useI18n();
const { dateCodeFormat, dateCodeFormatFor, pickingShelfScan } = useFlowSteps();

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
const busy = ref(false);
const finishing = ref(false);
const heldByOther = ref<string | null>(null);
const issueOpen = ref(false);
const issueReason = ref("insufficient_stock");
const issueQty = ref("");
const issueNote = ref("");

const search = ref("");
const hideCompleted = ref(false);
const sourceShelf = ref<string | null>(null);
const sourceScanArmed = ref(false);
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
  () => busy.value || previewing.value || committing.value || !!batchReview.value || entryDialogOpen.value || heldByOther.value !== null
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
  badgeText: () => (detail.value ? t(`internalTransfer.status.${detail.value.order.status}`) : undefined),
  badgeClass: () => badgeClass(detail.value?.order.status),
});

function fmtLoc(orgId: number | null, code: string | null): string {
  return orgId === null && !code ? "—" : `${orgId ?? "?"} / ${code ?? "?"}`;
}

function brandDateCode(code: string | null, brand?: string | null): string | null {
  return toBrandDateCode(code, dateCodeFormatFor(brand));
}

function allocSource(allocation: InternalTransferPickingAllocation): string {
  if (allocation.sourceType === "lot") {
    return [allocation.shelfCode, allocation.boxId, brandDateCode(allocation.dateCode, allocation.brand), allocation.lotCode]
      .filter(Boolean)
      .join(" · ") || "—";
  }
  return [allocation.receivingBatchNo, allocation.ctnNo, allocation.dateCode].filter(Boolean).join(" · ") || "—";
}

function packageBatch(pkg: InternalTransferPackageRow): string {
  return [brandDateCode(pkg.dateCode, pkg.brand), pkg.lotCode, pkg.coo, pkg.cow].filter(Boolean).join(" · ") || "—";
}

const LOCK_REFRESH_MS = 3 * 60 * 1000;
let lockTimer: ReturnType<typeof setInterval> | null = null;

async function acquireLock(): Promise<void> {
  if (!detail.value || !isActive.value) {
    heldByOther.value = null;
    return;
  }
  try {
    await warehouse.acquireInternalTransferWorkLock(orderId);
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

onMounted(() => {
  lockTimer = setInterval(acquireLock, LOCK_REFRESH_MS);
  window.addEventListener("beforeunload", beforeUnload);
});

onUnmounted(() => {
  if (lockTimer) clearInterval(lockTimer);
  warehouse.releaseInternalTransferWorkLock(orderId).catch(() => {});
  window.removeEventListener("beforeunload", beforeUnload);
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
  entryDialogDateDisplay.value = toBrandDateCode(row.dateCode, dateCodeFormatFor(row.brand)) ?? "";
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
  if (sourceScanArmed.value) {
    if (!shelf) {
      showToast(t("internalTransfer.pda.noShelfMatch"));
      return false;
    }
    sourceShelf.value = shelf.code;
    sourceScanArmed.value = false;
    showToast(t("internalTransfer.pda.shelfSet", { shelf: shelf.code }));
    return true;
  }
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

// --- advanced legacy actions -------------------------------------------------

function onAdvancedToggle(event: Event) {
  if (!(event.target as HTMLDetailsElement).open) sourceScanArmed.value = false;
}

async function pick(item: InternalTransferPickingItem, allocation: InternalTransferPickingAllocation) {
  const remaining = item.qty - item.pickedQty;
  const qty = Math.min(allocation.qty, remaining);
  if (qty <= 0) return;
  busy.value = true;
  actionError.value = null;
  try {
    await warehouse.scanInternalTransferItem(item.id, {
      allocationId: allocation.id,
      qty,
      shelfCode: sourceShelf.value,
    });
    await load();
  } catch (error: unknown) {
    actionError.value = errorMessage(error);
  } finally {
    busy.value = false;
  }
}

async function removePackage(pkg: InternalTransferPackageRow) {
  if (!window.confirm(t("internalTransfer.pda.removePackageConfirm", { qty: pkg.qty }))) return;
  busy.value = true;
  actionError.value = null;
  try {
    await warehouse.removeInternalTransferPackage(pkg.id);
    await load();
  } catch (error: unknown) {
    actionError.value = errorMessage(error);
  } finally {
    busy.value = false;
  }
}

async function submitIssue() {
  busy.value = true;
  actionError.value = null;
  try {
    await warehouse.reportInternalTransferIssue(orderId, {
      reason: issueReason.value,
      qty: issueReason.value === "insufficient_stock" && issueQty.value.trim() !== "" ? Number(issueQty.value) : undefined,
      note: issueNote.value || null,
    });
    issueOpen.value = false;
    await load();
  } catch (error: unknown) {
    actionError.value = errorMessage(error);
  } finally {
    busy.value = false;
  }
}

async function finish() {
  if (!window.confirm(t("internalTransfer.pda.finishConfirm"))) return;
  finishing.value = true;
  actionError.value = null;
  try {
    const result = await warehouse.finishInternalTransferOrder(orderId);
    const notified = Object.keys(result.allocations).length;
    showToast(t(notified > 0 ? "internalTransfer.pda.finishPromised" : "internalTransfer.pda.finishDone", { count: notified }));
    await load();
  } catch (error: unknown) {
    actionError.value = errorMessage(error);
  } finally {
    finishing.value = false;
  }
}
</script>

<style scoped>
.transfer-page {
  padding-bottom: 1rem;
}
.transfer-page.has-batch {
  padding-bottom: 6rem;
}
.order-card,
.source-card,
.advanced {
  margin-bottom: 1rem;
}
.source-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.source-card > div:first-child {
  display: grid;
  gap: 0.2rem;
}
.source-label,
.page-hint {
  color: var(--muted);
  font-size: 0.8125rem;
}
.source-actions {
  display: flex;
  gap: 0.375rem;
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
.toolbar .btn {
  grid-column: 1 / -1;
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
.error-text,
.btn-danger {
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
.advanced summary {
  cursor: pointer;
  font-weight: 600;
}
.advanced-item {
  padding: 0.75rem 0;
  border-top: 1px solid var(--border);
}
.section-subtitle {
  margin-top: 1rem;
  font-size: 0.9rem;
}
.guide-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.25rem 0;
  font-size: 0.875rem;
}
.actions-card {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-top: 1rem;
}
.issue-form {
  display: grid;
  gap: 0.5rem;
}
.issue-input {
  width: 100%;
  padding: 0.55rem;
  font: inherit;
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
</style>
