<template>
  <div>
    <EmptyState v-if="pending">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else-if="order">
      <!-- NCC drawno fallback (owner 2026-12-14, ad-hoc put-away / picking
           unified parity): after a drawno_not_found 409 the operator is
           prompted to scan the reel's parts-name barcode; on success the
           ORIGINAL label replays through the normal scan flow. -->
      <section v-if="receivingScan.drawnoFallback.active.value" class="section">
        <div class="shelf-banner drawno-fallback-banner">
          <span class="shelf-banner__label">
            {{ $t('picking.scanSession.drawnoFallbackBanner', { drawingNo: receivingScan.drawnoFallback.fallback.value?.drawingNo ?? '' }) }}
          </span>
          <button
            type="button"
            class="shelf-banner__clear"
            :aria-label="$t('picking.scanSession.drawnoFallbackCancel')"
            @click="receivingScan.cancelFallback()"
          >
            ✕
          </button>
        </div>
      </section>

      <ScanFab
        v-if="order.status === 'provisional_received'"
        :loading="scanning"
        @click="openScan()"
      />

      <div class="view-tabs">
        <button
          v-for="opt in views"
          :key="opt.value"
          class="filter-chip"
          :class="{ 'filter-chip--active': view === opt.value }"
          @click="setView(opt.value)"
        >
          {{ $t(opt.labelKey) }}
          <span v-if="opt.value === 'picking'" class="tab-badge">({{ pickingOrders.length }})</span>
        </button>
      </div>

      <ReceivingItemsTab
        v-if="view === 'receiving'"
        :order="order"
        :saving="saving"
        @report-issue="openReportIssue"
        @confirm-mismatch="confirmMismatch"
        @cancel-mismatch="cancelMismatch"
      />

      <ReceivingPickingTab
        v-else
        :picking-orders="filteredPickingOrders"
        v-model:search-query="searchQuery"
      />

      <ReceivingScanReviewModal
        v-if="review"
        v-model="reviewOpen"
        :message="review.message"
        :candidates="review.candidates"
        :initial-qty="review.initialQty"
        :applying="applying"
        @pick="onPickCandidate"
      />

      <ReceivingScanMultiItemModal
        v-if="multiReview"
        :model-value="multiOpen"
        :rows="multiReview.rows"
        :candidates="multiReview.candidates"
        :applying="applying"
        :results="multiResults"
        @update:model-value="onMultiModalModelValueUpdate"
        @apply="onApplyMulti"
      />

      <ReportIssueModal
        :model-value="reportModalOpen"
        :item="reportModalItem"
        :saving="saving[reportModalItem?.id ?? ''] ?? false"
        @update:model-value="onReportModalModelValueUpdate"
        @confirm="onConfirmIssue"
      />

      <ManualEntryModal
        v-model="manualEntryOpen"
        :items="manualEntryItems"
        :commit="commitManualEntry"
        @committed="onManualEntryCommitted"
      />

      <!-- NCC drawno fallback prompt: the same ScanBlockDialog look, but it
           does NOT pause hardware intake — the next scan dismisses it and
           runs the parts-name learning (owner 2026-12-16 rule). -->
      <ScanBlockDialog
        :open="!!receivingScan.drawnoPrompt.value"
        :raw="receivingScan.drawnoPrompt.value?.raw ?? ''"
        :reason="receivingScan.drawnoPrompt.value?.reason ?? ''"
        @confirm="receivingScan.drawnoPrompt.value = null"
      />

      <!-- Required batch fields supplement (spec 2026-12-17-brand-required-
           fields): the 409 missing_required_fields from the scan lands here;
           confirm re-submits the SAME scan plus the filled values. -->
      <RequiredFieldsDialog
        v-if="missingFields"
        :missing="missingFields"
        :prefill="missingPrefill"
        :applying="receivingScan.applying.value"
        @confirm="onMissingFieldsConfirm"
        @cancel="missingFields = null"
      />
    </template>

  </div>
</template>

<script setup lang="ts">
import ReceivingItemsTab from "~/components/receiving/ReceivingItemsTab.vue";
import ReceivingPickingTab from "~/components/receiving/ReceivingPickingTab.vue";
import ReceivingScanReviewModal from "~/components/receiving/ReceivingScanReviewModal.vue";
import ReceivingScanMultiItemModal from "~/components/receiving/ReceivingScanMultiItemModal.vue";
import { useVisibleReload } from "~/composables/useVisibleReload";
import { badgeClass } from "~/composables/useStatusBadge";
import { useReceivingScan } from "~/composables/useReceivingScan";
import type {
  MultiApplyResult,
  MultiScanRow,
} from "~/composables/useReceivingScan";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { useWarehouse } from "~/composables/useWarehouse";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { useToast } from "~/composables/useToast";
import ReportIssueModal from "~/components/ReportIssueModal.vue";
import ManualEntryModal from "~/components/ManualEntryModal.vue";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import RequiredFieldsDialog from "~/components/RequiredFieldsDialog.vue";
import { captureLabel, captureRawLabelValue } from "~/composables/useLabelScan";
import type { PageHeaderAction } from "~/composables/usePageHeader";
import { DisplayReceivingItem, DisplayReceivingOrder } from "~/components/receiving/types";
import type {
  MismatchReason,
  ReceivingPickingOrder,
  ReceivingScanCandidate,
} from "~/services/types";

definePageMeta({ title: "meta.receivingDetail" });

const { t } = useI18n();
const errorMessage = useErrorMessage();
const warehouse = useWarehouse();
const { pickingAllocation, loadFlowSteps } = useFlowSteps();
const { showToast } = useToast();

useHead({ title: t("receiving.detail.title") });

const route = useRoute();
const router = useRouter();
const orderId = route.params.id as string;

const pending = ref(true);
const error = ref<string | null>(null);

const order = ref<DisplayReceivingOrder | null>(null);
const pickingOrders = ref<ReceivingPickingOrder[]>([]);
const saving = ref<Record<string, boolean>>({});
const confirming = ref(false);
const receivingScan = useReceivingScan({
  onApplied: async () => {
    await load();
    showToast(t("common.scanSuccess"));
  },
  scanItems: () =>
    (order.value?.invoices ?? []).flatMap((invoice) =>
      invoice.items.map((item) => ({
        id: item.id,
        partNo: item.partNo,
        wclItemNo: item.wclItemNo,
        lineQty: item.lineQty,
        receivedQty: item.receivedQty,
      }))
    ),
});
const {
  scan,
  submitRaw,
  pickCandidate,
  applyRows,
  closeMulti,
  scanning,
  applying,
  review,
  reviewOpen,
  multiReview,
  multiOpen,
} = receivingScan;

const multiResults = ref<MultiApplyResult[] | null>(null);

// Required batch fields supplement (spec 2026-12-17-brand-required-fields):
// the composable returns {status:"missing"} for the structured 409 — the
// dialog collects the values and re-submits the same scan.
const missingFields = ref<string[] | null>(null);
const missingPrefill = ref<Record<string, string | null>>({});

function openMissingDialog(result: { missing: string[]; parsed: Record<string, string | null> }) {
  missingFields.value = result.missing;
  missingPrefill.value = result.parsed;
}

async function onMissingFieldsConfirm(values: { dateCode: string; coo: string; cow: string; lotCode: string }) {
  const result = await receivingScan.resubmitWithFields(values);
  if (result.status === "missing") {
    openMissingDialog(result); // still short — update the prompt
  } else {
    missingFields.value = null;
    if (result.status === "error") showToast(result.message);
    // applied → onApplied reloaded + toasted; review → its modal opened.
  }
}

// Restrict the hardware decoder to the supplier's barcode-type whitelist
// while this order is open (no-op when the profile has none). Widened to no
// restriction while the NCC drawno fallback is active — the parts-name
// barcode's symbology (usually Code128) is outside the whitelist
// (ad-hoc put-away / picking unified parity).
useSupplierSymbologyScope(
  computed(() =>
    receivingScan.drawnoFallback.active.value
      ? undefined
      : order.value?.supplier?.code ?? undefined
  )
);

useHardwareScanner({
  enabled: () => !reviewOpen.value && !multiOpen.value && !manualEntryOpen.value,
  onScan: async (rawValue: string) => {
    // NCC drawno fallback active: the scan is the reel's parts-name barcode —
    // learn it, then replay the original label (takes priority over the
    // normal submit; the symbology scope above is widened while active).
    if (receivingScan.drawnoFallback.active.value) {
      return await receivingScan.submitFallbackScan(orderId, rawValue);
    }
    const result = await submitRaw(orderId, rawValue, order.value?.supplier?.code ?? undefined);
    if (result.status === "missing") {
      openMissingDialog(result);
      return false;
    }
    if (result.status === "error") {
      showToast(result.message);
      return false;
    }
    // applied → onApplied reloaded + toasted; review → modal opened;
    // fallback → prompt dialog up (drawnoFallback activated).
  },
});

async function onPickCandidate(payload: { candidate: ReceivingScanCandidate; qty: number }) {
  const result = await pickCandidate(payload.candidate, payload.qty);
  if (result.status === "missing") {
    openMissingDialog(result);
  } else if (result.status === "error") {
    showToast(result.message);
  }
}

async function onApplyMulti(rows: MultiScanRow[]) {
  const results = await applyRows(rows);
  // Merge with earlier results (replacing by partNo) so locked rows stay marked.
  const merged = new Map<string, MultiApplyResult>();
  for (const r of multiResults.value ?? []) merged.set(r.partNo, r);
  for (const r of results) merged.set(r.partNo, r);
  multiResults.value = [...merged.values()];
  if (multiResults.value.every((r) => r.ok)) {
    closeMulti();
    multiResults.value = null;
  }
}

function onMultiModalModelValueUpdate(v: boolean) {
  if (!v) {
    closeMulti();
    multiResults.value = null;
  }
}

const view = ref<"receiving" | "picking">(
  route.query.tab === "picking" ? "picking" : "receiving"
);

function setView(next: "receiving" | "picking") {
  view.value = next;
  router.replace({ query: { ...route.query, tab: next } });
}
const searchQuery = ref("");
const reportModalOpen = ref(false);
const reportModalItem = ref<DisplayReceivingItem | null>(null);

const views = computed(() => {
  const all = [
    { labelKey: "receiving.detail.tabReceiving", value: "receiving" as const },
    { labelKey: "receiving.detail.tabPicking", value: "picking" as const },
  ];
  // allowDockStock=false decouples receiving from picking (put-away is a hard
  // gate) — the picking tab is noise on the receiving detail then.
  return pickingAllocation.value.allowDockStock
    ? all
    : all.filter((v) => v.value === "receiving");
});

// A ?tab=picking deep link (or a live config change) can leave the view on a
// hidden tab — fall back to receiving.
watch(
  views,
  (v) => {
    if (!v.some((opt) => opt.value === view.value)) view.value = "receiving";
  },
  { immediate: true }
);

const filteredPickingOrders = computed<ReceivingPickingOrder[]>(() => {
  const query = searchQuery.value.trim().toLowerCase();
  if (!query) return pickingOrders.value;
  return pickingOrders.value.filter((po) => {
    const orderMatch = po.orderNo.toLowerCase().includes(query);
    const itemMatch = po.items.some(
      (pi) =>
        pi.partNo.toLowerCase().includes(query) ||
        (pi.wclItemNo?.toLowerCase().includes(query) ?? false) ||
        pi.allocations.some(
          (a) =>
            (a.lot?.dateCode ?? "").toLowerCase().includes(query) ||
            (a.lot?.lotCode ?? "").toLowerCase().includes(query)
        )
    );
    return orderMatch || itemMatch;
  });
});

const remainingItems = computed(() => {
  if (!order.value) return 0;
  return order.value.invoices
    .flatMap((invoice) => invoice.items)
    // lineQty null = expected qty unknown upstream — treat as not fully put away.
    .filter((item) => item.lineQty === null || item.putAwayQty < item.lineQty).length;
});

// Title, status badge, header info rows and actions render in the AppHeader.
usePageHeader({
  title: () => (order.value ? order.value.displayName || order.value.batchNo : undefined),
  badgeText: () => order.value?.status,
  badgeClass: () => badgeClass(order.value?.status),
  info: () => {
    const o = order.value;
    if (!o) return [];
    const rows = [
      { label: t("receiving.detail.supplier"), value: o.supplier?.name || t("common.noData") },
      { label: t("goodsVerify.detail.dateCode"), value: o.dateCode || t("common.noData") },
      {
        label: t("receiving.detail.deliveryDate"),
        value: o.deliveryDate ? new Date(o.deliveryDate).toLocaleDateString() : t("common.noData"),
      },
    ];
    if (o.status !== "clear" && remainingItems.value > 0) {
      rows.push({
        label: t("receiving.detail.remainingItems"),
        value: `${remainingItems.value} ${remainingItems.value === 1 ? t("common.item") : t("common.items")}`,
      });
    }
    return rows;
  },
  actions: () => {
    const o = order.value;
    if (!o) return [];
    const list: PageHeaderAction[] = [];
    if (o.status === "pending" || o.status === "provisional_received") {
      list.push({
        key: "manual-entry",
        label: t("manualEntry.title"),
        onClick: () => {
          manualEntryOpen.value = true;
        },
      });
      list.push({
        key: "confirm-arrival",
        label: confirming.value ? t("actions.confirming") : t("receiving.detail.confirmArrived"),
        disabled: confirming.value,
        onClick: confirmArrival,
      });
    }
    if ((o.status === "in_hand" || o.status === "provisional_received") && remainingItems.value > 0) {
      list.push({
        key: "put-away-remaining",
        label: t("actions.putAwayRemaining"),
        to: `/put-away/${o.id}`,
      });
    }
    return list;
  },
});

async function load() {
  try {
    // Resolve the flow config first — allowDockStock=false hides the picking
    // tab, so the picking fetch is skipped too.
    await loadFlowSteps();
    const [detail, picking] = await Promise.all([
      warehouse.getReceivingOrder(orderId),
      pickingAllocation.value.allowDockStock
        ? warehouse.getPickingOrdersByReceivingOrder(orderId)
        : Promise.resolve({ pickingOrders: [] }),
    ]);
    order.value = detail;
    pickingOrders.value = picking.pickingOrders;
  } catch (e: any) {
    error.value = errorMessage(e);
  } finally {
    pending.value = false;
  }
}

async function openScan() {
  // NCC drawno fallback active: the capture is the reel's parts-name
  // barcode — learn it, then replay the original label.
  if (receivingScan.drawnoFallback.active.value) {
    const capture = await captureLabel();
    if (!capture) return;
    // submitFallbackScan surfaces failures in the prompt dialog itself
    // (it stays up for the next scan).
    await receivingScan.submitFallbackScan(orderId, captureRawLabelValue(capture));
    return;
  }
  const result = await scan(orderId, order.value?.supplier?.code ?? undefined);
  if (result.status === "missing") {
    openMissingDialog(result);
  } else if (result.status === "error") {
    showToast(result.message);
  }
  // applied → onApplied reloaded + toasted; review/cancelled need nothing.
}

// ---- manual entry (手動輸入收貨, spec 2026-11-25-manual-entry-receiving-design):
// products without a QR code — key the label fields in, commit through the
// same scan endpoint with explicit fields (no raw → no label dedup).
const manualEntryOpen = ref(false);
const manualEntryItems = computed(() => {
  const seen = new Map<string, string>();
  for (const invoice of order.value?.invoices ?? []) {
    for (const item of invoice.items) {
      if (!seen.has(item.partNo)) seen.set(item.partNo, item.wclItemNo || item.partNo);
    }
  }
  return [...seen.entries()].map(([value, label]) => ({ value, label }));
});

async function commitManualEntry(payload: {
  partNo: string;
  qty: number;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
}) {
  try {
    await warehouse.scanReceiving(orderId, {
      partNo: payload.partNo,
      qty: payload.qty,
      ...(payload.dateCode ? { dateCode: payload.dateCode } : {}),
      ...(payload.lotCode ? { lotCode: payload.lotCode } : {}),
      ...(payload.coo ? { coo: payload.coo } : {}),
      ...(payload.cow ? { cow: payload.cow } : {}),
    });
  } catch (e) {
    // Brand required_fields (spec 2026-12-17-brand-required-fields): the
    // manual entry is a plain scan commit — route the structured 409 into
    // the shared supplement dialog (the modal closes itself on throw).
    const body = (e as { body?: { message?: string; requiredFields?: unknown; parsed?: unknown } }).body;
    if (body?.message === "missing_required_fields" && Array.isArray(body.requiredFields)) {
      receivingScan.setMissingContext({
        partNo: payload.partNo,
        qty: payload.qty,
        ...(payload.dateCode ? { dateCode: payload.dateCode } : {}),
        ...(payload.lotCode ? { lotCode: payload.lotCode } : {}),
        ...(payload.coo ? { coo: payload.coo } : {}),
        ...(payload.cow ? { cow: payload.cow } : {}),
      });
      openMissingDialog({
        missing: body.requiredFields as string[],
        parsed: (body.parsed ?? {}) as Record<string, string | null>,
      });
    }
    throw e; // the modal surfaces the error text and stays consistent
  }
}

async function onManualEntryCommitted() {
  await load();
  showToast(t("common.scanSuccess"));
}

function openReportIssue(item: DisplayReceivingItem) {
  reportModalItem.value = item;
  reportModalOpen.value = true;
}

function onReportModalModelValueUpdate(v: boolean) {
  reportModalOpen.value = v;
  if (!v) reportModalItem.value = null;
}

async function onConfirmIssue(payload: {
  reason: MismatchReason;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchText: string | null;
  note: string;
  isEdit: boolean;
}) {
  if (!reportModalItem.value) return;
  saving.value[reportModalItem.value.id] = true;
  error.value = null;
  try {
    const item = reportModalItem.value;
    if (payload.isEdit) {
      await warehouse.editMismatch(item.id, {
        reason: payload.reason,
        mismatchQty: payload.mismatchQty,
        wrongPartNo: payload.wrongPartNo,
        mismatchText: payload.mismatchText,
        note: payload.note,
      });
    } else {
      await warehouse.reportMismatch(item.id, {
        reason: payload.reason,
        mismatchQty: payload.mismatchQty,
        wrongPartNo: payload.wrongPartNo,
        mismatchText: payload.mismatchText,
        note: payload.note,
      });
    }
    reportModalOpen.value = false;
    await load();
  } catch (e: any) {
    error.value = errorMessage(e);
  } finally {
    saving.value[reportModalItem.value.id] = false;
  }
}

async function confirmMismatch(itemId: string) {
  saving.value[itemId] = true;
  error.value = null;
  try {
    await warehouse.confirmMismatch(itemId);
    await load();
  } catch (e: any) {
    error.value = errorMessage(e);
  } finally {
    saving.value[itemId] = false;
  }
}

async function cancelMismatch(itemId: string) {
  saving.value[itemId] = true;
  error.value = null;
  try {
    await warehouse.cancelMismatch(itemId);
    await load();
  } catch (e: any) {
    error.value = errorMessage(e);
  } finally {
    saving.value[itemId] = false;
  }
}

async function confirmArrival() {
  confirming.value = true;
  try {
    await warehouse.confirmReceivingOrderArrived(orderId);
    await load();
  } catch (e: any) {
    error.value = errorMessage(e);
  } finally {
    confirming.value = false;
  }
}

useVisibleReload(load);
</script>

<style scoped>
.view-tabs {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 1rem;
  overflow-x: auto;
  padding-bottom: 0.25rem;
}

/* NCC drawno fallback banner (ad-hoc put-away / picking unified parity) */
.section {
  margin-bottom: 1rem;
}

.shelf-banner {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  background: var(--primary);
  color: white;
  border-radius: var(--radius);
  font-size: 0.9375rem;
}

.shelf-banner__label {
  font-weight: 600;
  opacity: 0.9;
}

.shelf-banner__clear {
  background: rgba(255, 255, 255, 0.2);
  border: none;
  color: white;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 50%;
  font-size: 0.875rem;
  cursor: pointer;
}

.drawno-fallback-banner {
  background: #fef3c7;
  color: #92400e;
}

.tab-badge {
  font-size: 0.75rem;
  opacity: 0.8;
  margin-left: 0.25rem;
}
</style>
