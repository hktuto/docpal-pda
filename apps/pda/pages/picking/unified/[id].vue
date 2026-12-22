<template>
  <div class="unified-page">
    <EmptyState v-if="pending">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else-if="order">
      <PickingIssueBanner v-if="order.status === 'issue'" :order="order" />

      <div v-if="heldByOther" class="work-lock-banner">
        {{ $t('picking.detail.heldBy', { name: heldByOther }) }}
      </div>

      <!-- NCC drawno fallback (owner 2026-12-11): after a drawno_not_found
           hard error the operator is prompted to scan the reel's SECOND
           barcode (parts name); scanning it records the drawing-code
           association and replays the original label. Stays until resolved
           or cancelled — never silent. -->
      <div v-if="drawnoFallback.active.value" class="shelf-banner drawno-fallback-banner">
        <span>
          {{ $t('picking.scanSession.drawnoFallbackBanner', { drawingNo: drawnoFallback.fallback.value?.drawingNo ?? '' }) }}
        </span>
        <button class="btn btn--small btn--secondary" @click="cancelFallback">
          {{ $t('common.cancel') }}
        </button>
      </div>

      <div
        v-if="requireShelfScan && !guidedMode && !completed && (pendingShelf || shelfWorkRemaining)"
        class="shelf-banner"
        :class="{ 'shelf-banner--empty': !pendingShelf }"
      >
        <template v-if="pendingShelf">
          <span class="shelf-banner-label">
            {{ $t('picking.scanSession.shelfContext', { shelf: pendingShelf.label }) }}
          </span>
          <button class="btn btn--small btn--secondary" @click="session.clearPendingShelf">
            {{ $t('picking.scanSession.shelfClear') }}
          </button>
        </template>
        <span v-else>{{ $t('picking.scanSession.scanShelfFirst') }}</span>
      </div>

      <PickingUnifiedItems
        v-if="!guidedMode"
        :items="displayItems"
        :aggregate="aggregateScan"
        :queue-rows="rows"
        :actionable="actionable"
        :removing-scans="removingScans"
        :collapsed-style="collapsedStyle"
        :merge-by-part="mergeByPart"
        @remove-queue="session.removeGroup"
        @remove-scan="removeScan"
      />
      <GuidedPickView
        v-else
        :steps="guided.steps.value"
        :current="guided.currentStep.value"
        :pending-shelf="pendingShelf"
        :transfer-pending-parts="guided.transferPendingParts.value"
        :no-allocations="guidedNoAllocations"
      />

      <footer v-if="actionable" class="unified-footer">
        <button
          v-if="!allItemsPicked"
          type="button"
          class="btn btn--small"
          :class="guidedMode ? 'btn--primary' : 'btn--ghost'"
          :aria-pressed="guidedMode"
          @click="toggleGuided"
        >
          {{ guidedMode ? $t('picking.guided.exit') : $t('picking.guided.start') }}
        </button>
        <!-- Merge-by-part display toggle (spec 2026-12-15): only shown when a
             part spans >1 order line — otherwise both views are identical. -->
        <button
          v-if="hasDuplicatePartLines && !guidedMode"
          type="button"
          class="btn btn--small"
          :class="mergeByPart ? 'btn--ghost' : 'btn--primary'"
          :aria-pressed="mergeByPart"
          @click="toggleMergeByPart"
        >
          {{ $t('picking.itemsSection.mergePartNo') }}
        </button>
        <!-- Carton picker (spec 2026-11-28): hidden for orders with no carton
             allocations (shelf-lot orders) — the dialog lists the order's
             boxes and its open state widens the scanner symbology. Also
             hidden once every item is picked — nothing left to queue. -->
        <button
          type="button"
          v-if="cartonList.length > 0 && !allItemsPicked"
          class="btn btn--small"
          :class="{ 'btn--primary': cartonPickerOpen }"
          @click="cartonPickerOpen ? closeCartonPicker() : openCartonPicker()"
        >
          {{ $t('picking.cartonPicker.title') }} ({{ cartonList.length }})
        </button>
        <button
          type="button"
          v-if="aggregateScan && !allItemsPicked"
          class="btn btn--small"
          @click="manualEntryOpen = true"
        >
          {{ $t('manualEntry.title') }}
        </button>
        <button v-if="!allItemsPicked" class="btn btn--small" :disabled="applying || ocrCapturing || !!heldByOther || (!!scanBlock && !drawnoPrompt)" @click="captureOcr">
          <template v-if="ocrCapturing"><InlineSpinner /> {{ $t('picking.scanSession.ocrCapture') }}</template>
          <template v-else>{{ $t('picking.scanSession.ocrCapture') }}</template>
        </button>
        <!-- Complete Picking: prominent bottom confirmation (2026-10-20) —
             appears the moment every item is picked (boxing moved to the
             pack stage — spec 2026-11-20-pack-at-verify). -->
        <button
          v-if="allItemsPicked"
          class="btn unified-footer__finish"
          :disabled="finishing"
          @click="finish"
        >
          <template v-if="finishing"><InlineSpinner /> {{ $t('actions.finishing') }}</template>
          <template v-else>{{ $t('picking.detail.finishPicking') }}</template>
        </button>
      </footer>

      <PickingScanReviewModal
        v-if="review"
        :model-value="reviewOpen"
        :rows="review.rows"
        :part-nos="orderPartNos"
        :results="reviewResults"
        :applying="reviewApplying"
        @update:model-value="onReviewClosed"
        @apply="onApplyReview"
        @remove="onReviewRowRemoved"
        @retake="onReviewRetake"
      />

      <PickFromBoxDialog
        v-if="boxPickId"
        :box-id="boxPickId"
        :entries="boxPickEntries"
        @close="session.closeBoxPick"
      />

      <!-- Carton picker (spec 2026-11-28): the carton list doubles as the
           scan target — while open, any scanned barcode selects a box;
           rows are tappable for cartons without a barcode. -->
      <CartonPickerDialog
        v-if="cartonPickerOpen"
        :cartons="cartonList"
        @select="onCartonSelect"
        @close="closeCartonPicker"
      />

      <!-- NCC drawno fallback prompt (owner 2026-12-16 fix): same dialog
           look, but it does NOT pause hardware intake — the next scan
           dismisses it and is routed straight to the parts-name learning
           (deliverScan's fallback branch). -->
      <ScanBlockDialog
        :open="!!drawnoPrompt"
        :raw="drawnoPrompt?.raw ?? ''"
        :reason="drawnoPrompt?.reason ?? ''"
        @confirm="drawnoPrompt = null"
      />

      <LabelPrintPrompt
        v-if="order"
        v-model:open="printPromptOpen"
        :order="order"
        :matches="printPromptMatches"
      />

      <!-- Manual entry (spec 2026-11-25-manual-entry-receiving-design): the
           same modal as receiving — aggregate reel mode only, committed
           through POST /picking-orders/:id/scan-reel with explicit fields. -->
      <ManualEntryModal
        v-model="manualEntryOpen"
        :items="manualEntryItems"
        :commit="commitManualEntry"
      />

      <!-- Required batch fields supplement (spec 2026-12-17-brand-required-
           fields): the queue pre-gate pauses here; confirm re-queues the
           failed scan with the filled values. -->
      <RequiredFieldsDialog
        v-if="missingFields"
        :missing="missingFields"
        :applying="session.applying.value"
        @confirm="onMissingFieldsConfirm"
        @cancel="missingFields = null; session.forgetMissingRetry()"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { useToast } from "~/composables/useToast";
import { useVisibleReload } from "~/composables/useVisibleReload";
import { useErrorMessage } from "~/composables/errorMessage";
import { useWarehouse } from "~/composables/useWarehouse";
import { translateScanIdentity } from "~/composables/useScanPartExceptions";
import { usePickingWorkLock } from "~/composables/usePickingWorkLock";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { useBrandSymbologyScope } from "~/composables/useScannerConfig";
import { usePickingScanSession } from "~/composables/usePickingScanSession";
import { useViewConfig } from "~/composables/useViewConfig";
import { formatDateOnly } from "~/utils/formatDateOnly";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { captureLabel, ocrResultToInput, getCachedSupplierQrTemplates } from "~/composables/useLabelScan";
import { badgeClass } from "~/composables/useStatusBadge";
import {
  extractPickingScanDrafts,
  type CandidateOptions,
  type OcrBarcode,
  type ScanMultiRowResult,
} from "~/utils/parseOcrScan";
import { playScanComplete, playScanError, playScanSuccess } from "~/utils/scanBeep";
import { resolvePickingFinishRoute } from "~/utils/labeling";
import { ApiError } from "~/services/apiClient";
import EmptyState from "~/components/EmptyState.vue";
import InlineSpinner from "~/components/InlineSpinner.vue";
import PickingIssueBanner from "~/components/picking/PickingIssueBanner.vue";
import PickingScanReviewModal from "~/components/picking/PickingScanReviewModal.vue";
import PickFromBoxDialog from "~/components/picking/PickFromBoxDialog.vue";
import CartonPickerDialog from "~/components/picking/CartonPickerDialog.vue";
import { resolveOrderScanRoute } from "~/utils/orderScanRoute";
import PickingUnifiedItems from "~/components/picking/PickingUnifiedItems.vue";
import GuidedPickView from "~/components/picking/GuidedPickView.vue";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import { useGuidedPicking, partProgress } from "~/composables/useGuidedPicking";
import { useDrawnoFallback } from "~/composables/useDrawnoFallback";
import { attachOrderScanRecords } from "~/utils/pickingUnifiedItems";
import { normalizePartNo, reelRecordPartKeys } from "~/utils/text";
import LabelPrintPrompt from "~/components/picking/LabelPrintPrompt.vue";
import ManualEntryModal from "~/components/ManualEntryModal.vue";
import RequiredFieldsDialog from "~/components/RequiredFieldsDialog.vue";
import { requiredFieldsForBrands } from "~/utils/requiredFields";
import type { OcrInput } from "~/utils/ocrNormalize";
import type { LabelPrintRuleMatch, PickingOrderDetail } from "~/services/types";
import type { ScanSessionResult } from "~/composables/usePickingScanSession";

// key = full path: navigating from one picking order to another (param
// change) re-creates the page — all scan-session/order state is rebuilt
// fresh, never carrying the previous order's completion status.
definePageMeta({
  title: "meta.pickingDetail",
  key: (route) => route.fullPath,
});

const route = useRoute();
const orderId = route.params.id as string;
const warehouse = useWarehouse();
const { heldByOther } = usePickingWorkLock(orderId);
const { t } = useI18n();
const statusLabel = useStatusLabel();
const errorMessage = useErrorMessage();
const router = useRouter();

/** Carton-picker dialog row tap — the fallback for cartons without a
 *  barcode: queue that carton with the same toast as a direct scan. */
async function onCartonSelect(ctn: string) {
  const result = queueCartonByRow(ctn);
  if (result.ok) {
    showToast(
      t("picking.scanSession.cartonQueued", {
        carton: ctn,
        count: result.count ?? 0,
        qty: result.qty ?? 0,
      })
    );
  } else {
    scanBlock.value = {
      raw: ctn,
      reason: t(`picking.scanSession.${result.message}`, result.params ?? undefined),
    };
    playScanError();
  }
}
const { showToast } = useToast();
const { flowSteps, pickingShelfScan: shelfScanMode, dateCodeFormat, pickingScanRecord } = useFlowSteps();
// Guided picking mode (spec 2026-12-01-picking-guided-scan-mode): the
//傻瓜式 step-by-step walk screen. NOT persisted — every page entry starts
// in list mode; the operator taps 開始揀貨 to enter guided mode (user
// decision 2026-12).
const guidedMode = ref(false);
// Blocking scan-failure dialog: every failed scan requires a manual OK
// before scanning resumes (hardware intake pauses while open).
const scanBlock = ref<{ raw: string; reason: string } | null>(null);
// NCC drawno fallback prompt (owner 2026-12-16 fix): separate state from
// scanBlock — while it is open the hardware scanner STAYS enabled and the
// next scan dismisses the prompt and is routed to the parts-name learning.
const drawnoPrompt = ref<{ raw: string; reason: string } | null>(null);
// Aggregate scan-record mode (flow config pickingScanRecord=aggregate): label
// scans queue against the ORDER and confirm posts to scan-reel — one package
// row per scan, per-part room checks (2026-11-19 spec).
const aggregateScan = computed(() => pickingScanRecord.value === "aggregate");
const { viewConfig } = useViewConfig();

// Merge-by-part row grouping (spec 2026-12-03-sz-picking-per-line-and-
// picking-list-options-design.md): the default follows the flow config
// (pdaViewConfig.pickingDetail.mergeByPart); the footer toggle switches per
// session. null = follow the config (the /config load may land late).
const mergeByPartOverride = ref<boolean | null>(null);
const mergeByPart = computed(
  () => mergeByPartOverride.value ?? viewConfig.value.pickingDetail.mergeByPart !== false
);
function toggleMergeByPart() {
  mergeByPartOverride.value = !mergeByPart.value;
}
/** The toggle only changes something when a part spans >1 order line. */
const hasDuplicatePartLines = computed(() => {
  const seen = new Set<string>();
  for (const i of orderItems.value) {
    const key = normalizePartNo(i.partNo);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
});

useHead({ title: t("picking.detail.title") });

const pending = ref(true);
const error = ref<string | null>(null);
const order = ref<PickingOrderDetail | null>(null);

// Cancelled lines (cancel-invoice cron) never reach the PDA — withdrawn work
// is not work; the put-back queue handles returning their stock. Filtering at
// fetch keeps the item list, scan queue and the finish gate consistent.
function withVisibleItems(data: PickingOrderDetail): PickingOrderDetail {
  return { ...data, items: (data.items ?? []).filter((i) => i.status !== "cancelled") };
}
const removingScans = ref<Record<string, boolean>>({});
const finishing = ref(false);
const ocrCapturing = ref(false);

const review = ref<{
  rows: { parsed: OcrInput; options: CandidateOptions }[];
  raw: string;
} | null>(null);
const reviewOpen = ref(false);
const reviewResults = ref<ScanMultiRowResult[] | null>(null);
const reviewApplying = ref(false);

// Post-finish label-print prompt (spec 2026-10-27): after a successful finish
// the matching label print rules open in a prompt; the post-finish route
// (labeling detail when the order entered the labeling stage, else the
// /pack jump — spec 2026-11-20-pack-at-verify) waits until the
// prompt closes.
const printPromptOpen = ref(false);
const printPromptMatches = ref<LabelPrintRuleMatch[]>([]);
const routeAfterPrintPrompt = ref<string | null>(null);

watch(printPromptOpen, (open) => {
  if (!open && routeAfterPrintPrompt.value) {
    const target = routeAfterPrintPrompt.value;
    routeAfterPrintPrompt.value = null;
    void navigateTo(target);
  }
});

// The scan session (queue as a transient in-flight buffer, sticky shelf
// context, pick-from-box dialog, carton auto-queue) — spec
// docs/superpowers/specs/2026-10-12-picking-unified-detail-scan-design.md,
// auto-apply amendment
// docs/superpowers/specs/2026-10-14-picking-unified-scan-auto-apply-design.md:
// every queued scan is applied immediately (the queuedCount watch below), so
// there is no Confirm button; a mis-scan is undone via Remove scan.
// NCC drawno fallback state (owner 2026-12-11) — activated when a label
// scan hard-fails with drawno_not_found; targets scope the learned part to
// this order.
const drawnoFallback = useDrawnoFallback(warehouse, () => session.orderTargets.value);

// Banner cancel exit: cancel the fallback mode AND close the prompt dialog
// if it is still up (otherwise the dialog would linger with no banner).
function cancelFallback() {
  drawnoFallback.cancel();
  drawnoPrompt.value = null;
}

const session = usePickingScanSession({
  orderItems: computed(() => order.value?.items ?? []),
  scope: computed(() => ({
    orgId: order.value?.orgId ?? undefined,
    subInventoryCode: order.value?.subInventoryCode ?? undefined,
    orderId: order.value?.id ?? undefined,
  })),
  shelfMode: shelfScanMode,
  dateCodeFormat,
  shelfStockFn: async (q) => (await warehouse.getPickingShelfStock(q)).qty,
  // Brand required-fields pre-gate (spec 2026-12-17-brand-required-fields):
  // per-brand required batch fields from the /scan-templates cache.
  requiredFieldsFn: async (brands) =>
    requiredFieldsForBrands(await getCachedSupplierQrTemplates(warehouse), brands),
  aggregate: aggregateScan,
  order: computed(() => order.value ?? null),
  // Scan part exceptions (owner 2026-12-22): translate a scanned part key
  // that matches no parts-master row to its mapped target wcl key before
  // the allocation compare (cache-backed, GET /scan-part-exceptions).
  translateMatch: (scanned) => translateScanIdentity(warehouse, scanned),
});

// Required batch fields supplement (spec 2026-12-17-brand-required-fields):
// the queue pre-gate parks the failed scan in the session; confirm re-queues
// it with the filled values.
const missingFields = ref<string[] | null>(null);

async function onMissingFieldsConfirm(values: { dateCode: string; coo: string; cow: string; lotCode: string }) {
  const result = await session.resubmitWithFields(values);
  if (result.ok) {
    missingFields.value = null;
    showToast(t("common.scanSuccess"));
  } else if (result.message === "missingRequiredFields" && result.missing?.length) {
    missingFields.value = result.missing; // still short — update the prompt
  } else {
    missingFields.value = null;
    if (result.message) scanBlock.value = { raw: "", reason: t(`picking.scanSession.${result.message}`, result.params ?? undefined) };
  }
}
const {
  rows,
  queuedCount,
  pendingShelf,
  boxPickId,
  boxPickEntries,
  cartonList,
  cartonPickerOpen,
  openCartonPicker,
  closeCartonPicker,
  handleCartonPickerScan,
  queueCartonByRow,
  completed,
  requireShelfScan,
  shelfWorkRemaining,
  applying,
} = session;

// Guided walk order (shelf: shelfCode name asc — temporary rule; dock:
// receiving batchNo → carton no). Presentation-only: all scan handling
// stays in deliverScan / the session.
const guided = useGuidedPicking({
  order: computed(() => order.value),
  queuedQtyByItem: session.queuedQtyByItem,
});

// True when the order has no usable allocations yet (never re-allocated):
// an empty steps list is then "waiting", not "done".
const guidedNoAllocations = computed(() => {
  const data = order.value;
  if (!data) return false;
  if ((data.items ?? []).some((i) => (i.allocations ?? []).some((a) => a.qty > 0 && !a.transfer))) return false;
  // No live allocations: show the waiting card only when demand remains
  // unscanned — a fully scanned order (diverted transfer promises included,
  // whose allocation rows sit at qty 0) is DONE, not waiting.
  const parts = new Set((data.items ?? []).filter((i) => i.status !== "cancelled").map((i) => normalizePartNo(i.partNo)));
  return [...parts].some((k) => partProgress(data, session.queuedQtyByItem.value, k).outstanding > 0);
});

// Guided mode: when the scanned shelf's step completes (no remaining step
// carries its shelfCode), clear the sticky shelf so the next-location card
// takes over at once — 掃完一個架即刻叫用戶掃下一個.
watch(guided.steps, (steps) => {
  if (!guidedMode.value) return;
  const shelf = pendingShelf.value?.shelfCode;
  if (shelf && !steps.some((s) => s.kind === "shelf" && s.shelfCode === shelf)) {
    session.clearPendingShelf();
  }
});

function toggleGuided() {
  guidedMode.value = !guidedMode.value;
}

const orderItems = computed(() => order.value?.items ?? []);
/** Display-only items: aggregate order-level reel scans (unbound packages)
 *  are attached to the order lines so the unified page renders them (qty
 *  counters, unboxed list, remove-scan actions) — see
 *  `attachOrderScanRecords` in utils/pickingUnifiedItems.ts (merged view:
 *  once per part on the first line; unmerged view: water-fill across the
 *  part's lines). The underlying order data (completion math in
 *  usePickingScanSession) stays untouched. */
const displayItems = computed(() =>
  attachOrderScanRecords(
    order.value?.items ?? [],
    order.value?.orderScanRecord ?? [],
    mergeByPart.value
  )
);
const orderPartNos = computed(() => orderItems.value.map((i) => i.partNo));

// Symbology scope: the order brands' whitelist while picking; WIDENED to no
// restriction while the carton-picker dialog is open (a carton's barcode type
// is usually outside the item-label whitelist — e.g. KOA carton Code128 vs
// PDF417 labels). Restores on close/unmount via useBrandSymbologyScope.
// Replaces the removed "All barcode types" footer toggle.
const symbologyScopeBrands = computed(() =>
  drawnoFallback.active.value || cartonPickerOpen.value ? [] : session.orderBrands.value
);

// Restrict the hardware decoder to the order brands' barcode-type whitelist
// (e.g. KOA → PDF417) while this page is open; restored on leave. Shelf/box
// QR labels stay decodable — every scan path on this page matches them.
// WIDENED while the NCC drawno fallback is active: the parts-name barcode's
// symbology (usually Code128) is outside the label whitelist.
useBrandSymbologyScope(symbologyScopeBrands, { withShelfCodes: true });

// Collapsed-row format (spec §5): the new allocations chips by default, the
// old itemFields-driven meta line when the admin configured "fields".
const collapsedStyle = computed(() => viewConfig.value.pickingDetail.collapsedStyle ?? "allocations");

// The scan router: the pick-from-box dialog, then the scan-session routing
// (label → carton → shelf/box). Success kinds map to toasts here; the
// composable owns logic.
async function deliverScan(rawValue: string): Promise<boolean> {
  if (!order.value) return false;
  // The fallback prompt dialog (if open) is dismissed by this scan —
  // whatever the scanned value, it is the parts-name attempt (gun +
  // camera paths share deliverScan).
  drawnoPrompt.value = null;
  // NCC drawno fallback (owner 2026-12-11): while active, the next scan is
  // the reel's parts-name barcode — learn the drawing-code association, then
  // replay the ORIGINAL failed label through the normal flow (targets gate
  // included, now that the drawing code resolves).
  if (drawnoFallback.active.value) {
    const drawingNo = drawnoFallback.fallback.value?.drawingNo ?? "";
    try {
      const outcome = await drawnoFallback.scanPartName(rawValue);
      if (!outcome.ok || !outcome.replay) {
        scanBlock.value = {
          raw: rawValue.trim(),
          reason: t(`errors.${outcome.message ?? "part_not_found"}`),
        };
        playScanError();
        return false;
      }
      showToast(t("picking.scanSession.drawnoLearned", { drawingNo }));
      return await deliverScan(outcome.replay);
    } catch (e) {
      // Network/request failure: the fallback stays active, report like any
      // other failed request.
      scanBlock.value = { raw: rawValue.trim(), reason: errorMessage(e) };
      playScanError();
      return false;
    }
  }
  // Carton-picker dialog (spec 2026-11-28): it owns the scan while open —
  // order-link QRs still navigate (useful to hop orders), cartons queue +
  // close, everything else is a no_match toast with the dialog kept open.
  if (cartonPickerOpen.value) {
    const link = resolveOrderScanRoute(rawValue);
    if (link) {
      closeCartonPicker();
      await router.push(link).catch(() => {});
      return true;
    }
    try {
      const result = await handleCartonPickerScan(rawValue);
      if (!result.ok) {
        scanBlock.value = {
          raw: rawValue.trim(),
          reason: t(`picking.scanSession.${result.message}`, result.params ?? undefined),
        };
        playScanError();
        return false;
      }
      showToast(
        t("picking.scanSession.cartonQueued", {
          carton: rawValue.trim(),
          count: result.count ?? 0,
          qty: result.qty ?? 0,
        })
      );
      return true;
    } catch (e) {
      scanBlock.value = { raw: "", reason: errorMessage(e) };
      playScanError();
      return false;
    }
  }
  try {
    const result: ScanSessionResult = boxPickId.value
      ? await session.handleBoxPickScan(rawValue)
      : await session.handleQrOrBoxScan(rawValue);
    if (!result.ok) {
      // Brand required-fields pre-gate (spec 2026-12-17-brand-required-
      // fields): the supplement dialog replaces the blocking failure —
      // confirm re-queues the failed scan with the filled values.
      if (result.message === "missingRequiredFields" && result.missing?.length) {
        missingFields.value = result.missing;
        return false;
      }
      // Blocking failure dialog (spec 2026-12-01-picking-guided-scan-mode):
      // a toast vanishes mid burst-scan — the operator must acknowledge
      // every failed scan manually before scanning resumes.
      scanBlock.value = {
        raw: rawValue.trim(),
        reason: t(`picking.scanSession.${result.message}`, result.params ?? undefined),
      };
      playScanError();
      return false;
    }
    if (result.kind === "queued") {
      showToast(t("common.scanSuccess"));
    } else if (result.kind === "carton") {
      showToast(
        t("picking.scanSession.cartonQueued", {
          carton: rawValue.trim(),
          count: result.count ?? 0,
          qty: result.qty ?? 0,
        })
      );
    } else if (result.kind === "shelf") {
      // Guided mode: the screen names ONE shelf — scanning any other shelf
      // fails with the blocking dialog and the sticky shelf is not set.
      const cur = guided.currentStep.value;
      const expected = cur?.kind === "shelf" ? cur.shelfCode : null;
      const scanned = pendingShelf.value?.shelfCode ?? null;
      if (guidedMode.value && (!expected || !scanned || scanned !== expected)) {
        session.clearPendingShelf();
        scanBlock.value = {
          raw: rawValue.trim(),
          reason: t("picking.guided.wrongLocation", { shelf: expected ?? "" }),
        };
        playScanError();
        return false;
      }
      showToast(t("picking.scanSession.shelfContext", { shelf: rawValue.trim() }));
    }
    return true;
  } catch (e) {
    // NCC drawno fallback (owner 2026-12-11): the drawno_not_found hard
    // error becomes the actionable parts-name prompt instead of a dead end.
    if (drawnoFallback.start(e, rawValue)) {
      // Prompt dialog instead of the blocking scanBlock (owner 2026-12-16
      // fix): the prompt must not pause hardware intake — the next scan
      // dismisses it and runs the parts-name learning directly.
      drawnoPrompt.value = {
        raw: rawValue.trim(),
        reason: t("picking.scanSession.drawnoFallbackPrompt", {
          drawingNo: drawnoFallback.fallback.value?.drawingNo ?? "",
        }),
      };
      playScanError();
      return false;
    }
    scanBlock.value = { raw: "", reason: errorMessage(e) };
    playScanError();
    return false;
  }
}

useHardwareScanner({
  // No `!applying` gate: scans arriving while a drain is running still queue
  // (the drain loop picks them up) — dropping them would lose operator scans.
  // The drawno fallback prompt does NOT pause intake: the next scan dismisses
  // it and runs the parts-name learning (owner 2026-12-16).
  enabled: () =>
    !ocrCapturing.value &&
    !completed.value &&
    !reviewOpen.value &&
    (!scanBlock.value || !!drawnoPrompt.value) &&
    !heldByOther.value &&
    !manualEntryOpen.value &&
    !!order.value,
  onScan: async (rawValue: string) => await deliverScan(rawValue),
});

// ---- manual entry (spec 2026-11-25-manual-entry-receiving-design) —
// aggregate reel mode only: POST /picking-orders/:id/scan-reel with explicit
// fields consumes the part's allocations FIFO + per-part room checks
// server-side (allocationId intentionally empty, same as label scans).
const manualEntryOpen = ref(false);
const manualEntryItems = computed(() => {
  const seen = new Map<string, string>();
  for (const item of orderItems.value) {
    if (item.status === "cancelled") continue;
    if (!seen.has(item.partNo)) seen.set(item.partNo, item.wclItemNo || item.partNo);
  }
  return [...seen.entries()].map(([value, label]) => {
    const brand = orderItems.value.find((i) => i.partNo === value)?.brand ?? undefined;
    return { value, label, brand };
  });
});

async function commitManualEntry(payload: {
  partNo: string;
  qty: number;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
}) {
  // The shelf/box scan is required ONLY when the part's outstanding
  // allocations include a lot-sourced one (the backend's shelf_scan_required
  // fires inside the inventory-lot branch only) — receiving-order/dock
  // allocations have no shelf to scan, so a manually typed entry for them
  // commits without scanning a shelf or carton first (mirrors handleParsed's
  // needsShelf logic).
  const partKey = normalizePartNo(payload.partNo);
  const needsShelf =
    requireShelfScan.value &&
    orderItems.value.some(
      (i) =>
        i.status !== "cancelled" &&
        (normalizePartNo(i.partNo) === partKey || (i.wclItemNo != null && normalizePartNo(i.wclItemNo) === partKey)) &&
        (i.allocations ?? []).some((a) => (a.lot != null || !!a.transfer?.shelfCodes?.length) && a.qty > 0)
    );
  if (needsShelf && !pendingShelf.value) {
    throw new Error(t("picking.scanSession.scanShelfFirst"));
  }
  await warehouse.scanPickingOrderReel(orderId, {
    qty: payload.qty,
    partNo: payload.partNo,
    wclItemNo: orderItems.value.find((i) => i.partNo === payload.partNo)?.wclItemNo ?? undefined,
    dateCode: payload.dateCode || undefined,
    lotCode: payload.lotCode || undefined,
    coo: payload.coo || undefined,
    cow: payload.cow || undefined,
    // Manual entry has no scanned label — the typed fields are the scan truth
    // on both channels (mirrors the label path's coo + scannedCoo pairing).
    scannedDateCode: payload.dateCode || undefined,
    scannedLotCode: payload.lotCode || undefined,
    scannedCoo: payload.coo || undefined,
    scannedCow: payload.cow || undefined,
    shelfCode: needsShelf ? pendingShelf.value?.shelfCode ?? undefined : undefined,
    boxId: needsShelf ? pendingShelf.value?.boxId ?? undefined : undefined,
  });
  // The backend rebuilds allocation rows after every applied scan — refetch
  // so the counters and the finish gate reflect the manual entry.
  order.value = withVisibleItems(await warehouse.getPickingOrder(orderId));
}

async function captureOcr() {
  // The shelf gate is per-scan (handleParsed checks the matched sources) — a
  // dock/receiving-carton label needs no shelf scan, so capture is never
  // pre-blocked; a lot-sourced match is rejected after the review confirm.
  ocrCapturing.value = true;
  try {
    const capture = await captureLabel();
    if (!capture) return;
    let barcodes: OcrBarcode[] = [];
    try {
      const parsed = JSON.parse(capture.barcodes);
      if (Array.isArray(parsed)) barcodes = parsed;
    } catch { /* ignore malformed barcode JSON */ }
    // Mirror useLabelScan.processCapture: QR-only captures (e.g. the browser
    // prompt fallback) go through the supplier-template QR parser; real
    // camera captures go through OCR text parsing.
    if (!capture.imagePath && barcodes.length === 1 && barcodes[0].format === "4") {
      // The hardware path beeps via useHardwareScanner; this manual path owns
      // its own beep from the result.
      const ok = await deliverScan(barcodes[0].value);
      if (ok) playScanSuccess();
      else playScanError();
      return;
    }
    const drafts = extractPickingScanDrafts(
      { text: capture.text, barcodes },
      orderPartNos.value
    );
    review.value = {
      rows: drafts.map((draft) => ({
        parsed: ocrResultToInput(draft.parsed),
        options: draft.options,
      })),
      raw: capture.text,
    };
    reviewResults.value = null;
    reviewOpen.value = true;
    playScanSuccess();
  } catch (e) {
    scanBlock.value = { raw: "", reason: errorMessage(e) };
    playScanError();
    showToast(errorMessage(e));
  } finally {
    ocrCapturing.value = false;
  }
}

async function onApplyReview(entries: { row: OcrInput; index: number; rowId: number }[]) {
  if (!review.value || reviewApplying.value) return;
  reviewApplying.value = true;
  const raw = review.value.raw;
  const results: ScanMultiRowResult[] = [];
  try {
    for (const { row, index, rowId } of entries) {
      const result = await session.handleParsed(
        row,
        `${raw} [row ${rowId}]`,
        "ocr"
      );
      results.push({
        index,
        ok: result.ok,
        message: result.ok ? undefined : t(`picking.scanSession.${result.message}`),
      });
    }
    const merged = new Map<number, ScanMultiRowResult>();
    for (const result of reviewResults.value ?? []) merged.set(result.index, result);
    for (const result of results) merged.set(result.index, result);
    reviewResults.value = [...merged.values()];
    if (reviewResults.value.every((result) => result.ok)) {
      reviewOpen.value = false;
      review.value = null;
      reviewResults.value = null;
      showToast(t("common.scanSuccess"));
    }
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    reviewApplying.value = false;
  }
}

function onReviewRetake() {
  reviewOpen.value = false;
  review.value = null;
  reviewResults.value = null;
  captureOcr();
}

function onReviewClosed(v: boolean) {
  reviewOpen.value = v;
  if (!v) {
    review.value = null;
    reviewResults.value = null;
  }
}

function onReviewRowRemoved(index: number) {
  reviewResults.value = (reviewResults.value ?? [])
    .filter((result) => result.index !== index)
    .map((result) => (result.index > index ? { ...result, index: result.index - 1 } : result));
}

// Auto-apply: every queued scan is sent right away (no Confirm button).
// session.confirm no-ops while a drain is running, and the drain loop picks
// up rows queued mid-drain — so rapid successive scans all apply exactly once.
watch(queuedCount, (count) => {
  if (count > 0) void confirm();
});

// Completion cue: the queue has drained and every item's packages cover its
// required qty (spec 2026-10-03 progress-based completion). One cue per
// transition; finishing stays manual — the bottom-bar Complete Picking
// button once every item is boxed.
watch(completed, (done) => {
  if (done) playScanComplete();
});

async function confirm() {
  const failed = await session.confirm(
    async (row) => {
      if (aggregateScan.value) {
        // Aggregate reel scan: one order-level row per scan; the backend
        // validates the part identity + per-part room and consumes the
        // part's allocations FIFO (allocationId is intentionally empty).
        await warehouse.scanPickingOrderReel(orderId, {
          qty: row.qty,
          ctnNo: row.ctnNo ?? undefined,
          partNo: row.partNo,
          wclItemNo: row.scannedWclItemNo ?? undefined,
          drawingNo: row.scannedDrawingNo ?? undefined,
          dateCode: row.dateCode ?? undefined,
          lotCode: row.lotCode ?? undefined,
          coo: row.coo ?? undefined,
          cow: row.cow ?? undefined,
          serialNo: row.serialNo ?? undefined,
          barcode: row.source === "qr" ? row.raw : undefined,
          scannedPartNo: row.scannedPartNo ?? undefined,
          scannedWclItemNo: row.scannedWclItemNo ?? undefined,
          scannedDateCode: row.scannedDateCode ?? undefined,
          scannedLotCode: row.scannedLotCode ?? undefined,
          scannedCoo: row.scannedCoo ?? undefined,
          scannedCow: row.scannedCow ?? undefined,
          scannedDrawingNo: row.scannedDrawingNo ?? undefined,
          shelfCode: requireShelfScan.value ? pendingShelf.value?.shelfCode ?? undefined : undefined,
          boxId: requireShelfScan.value ? pendingShelf.value?.boxId ?? undefined : undefined,
        });
        return;
      }
      await warehouse.scanPickingItem(row.itemId, {
        allocationId: row.allocationId,
        qty: row.qty,
        dateCode: row.dateCode,
        lotCode: row.lotCode,
        coo: row.coo,
        cow: row.cow,
        // Hardware-scan rows carry the raw label string so the backend can
        // record it on every portion; OCR rows have no scan string.
        barcode: row.source === "qr" ? row.raw : undefined,
        // The label's part keys as scanned — the backend stores them on the
        // package so pack shows + matches the scanned part, not
        // the allocated item's part.
        scannedPartNo: row.scannedPartNo,
        scannedWclItemNo: row.scannedWclItemNo ?? undefined,
        // The label's batch fields as scanned (2026-11-19 scan-truth fix):
        // these were decoded but never posted — the record kept the stock
        // lot's snapshot instead of the label's own values. The drawing code
        // rides along too (NCC's itemId is the numeric drawing code).
        scannedDateCode: row.scannedDateCode ?? undefined,
        scannedLotCode: row.scannedLotCode ?? undefined,
        scannedCoo: row.scannedCoo ?? undefined,
        scannedCow: row.scannedCow ?? undefined,
        scannedDrawingNo: row.scannedDrawingNo ?? undefined,
        // Sticky shelf-scan context (require-* modes): every scan POST
        // carries the shelf/box the operator last scanned.
        shelfCode: requireShelfScan.value ? pendingShelf.value?.shelfCode ?? undefined : undefined,
        boxId: requireShelfScan.value ? pendingShelf.value?.boxId ?? undefined : undefined,
      });
    },
    errorMessage,
    async () => {
      // The backend rebuilds allocation rows (new ids) after every applied
      // scan — refetch and re-resolve the remaining queued rows.
      order.value = withVisibleItems(await warehouse.getPickingOrder(orderId));
      session.reresolveQueued();
    }
  );
  for (const row of rows.value) {
    if (row.error === "allocation_changed") {
      row.error = t("picking.scanSession.allocationChanged");
    }
  }
  if (failed > 0) {
    showToast(t("picking.scanSession.partialFail", { count: failed }));
  }
}

// Finish button gate: aggregate mode checks per-part totals (bound +
// order-level scan record ≥ demand); item mode keeps the per-item
// picked_qty check. Boxing is NOT part of picking (pack-at-verify).
const allItemsPicked = computed(() => {
  const detail = order.value;
  if (!detail) return false;
  const items = detail.items ?? [];
  if (items.length === 0) return false;
  if (!aggregateScan.value) return items.every((i) => i.pickedQty >= i.qty);
  const totals = new Map<string, number>();
  const bump = (part: string | null | undefined, qty: number) => {
    if (!part) return;
    totals.set(part, (totals.get(part) ?? 0) + qty);
  };
  for (const item of items) {
    for (const p of item.packages ?? []) bump(item.partNo, p.qty);
  }
  for (const p of detail.orderScanRecord ?? []) {
    // Map by ANY decoded identity — the wcl no (KOA*…) can normalize
    // differently from the part no.
    for (const key of reelRecordPartKeys(p)) {
      const item = items.find((i) => normalizePartNo(i.partNo) === key);
      bump(item?.partNo ?? key, p.qty);
    }
  }
  const demand = new Map<string, number>();
  for (const item of items) demand.set(item.partNo, (demand.get(item.partNo) ?? 0) + item.qty);
  for (const [part, qty] of demand) {
    if ((totals.get(part) ?? 0) < qty) return false;
  }
  return true;
});
const headerBadgeClass = computed(() => badgeClass(order.value?.status));
const headerStatus = computed(() => statusLabel.picking(order.value?.status ?? ""));

const actionable = computed(
  () =>
    order.value?.status !== "picking_finished" &&
    order.value?.status !== "issue" &&
    !heldByOther.value
);

// Title, status badge, header info rows and actions render in the AppHeader.
usePageHeader({
  title: () => order.value?.orderNo,
  badgeText: () => (order.value ? headerStatus.value : undefined),
  badgeClass: () => headerBadgeClass.value,
  warningText: () =>
    order.value && order.value.outdatedWarningCount > 0
      ? t("outdatedWarning.chip", { count: order.value.outdatedWarningCount })
      : undefined,
  info: () => {
    const o = order.value;
    if (!o) return [];
    const rows = [
      { label: t("picking.detail.customer"), value: o.customerCode || t("common.noData") },
      {
        label: t("picking.detail.deliveryDate"),
        value: formatDateOnly(o.deliveryDate) || t("common.noData"),
      },
      { label: t("picking.detail.poNo"), value: o.poNo || t("common.noData") },
      { label: t("picking.detail.shipTo"), value: o.shipTo || t("common.noData") },
    ];
    if (o.orgId != null) rows.push({ label: t("picking.detail.org"), value: `Org ${o.orgId}` });
    if (o.subInventoryCode) rows.push({ label: t("picking.detail.subInventory"), value: o.subInventoryCode });
    if (o.workingByName) rows.push({ label: t("picking.detail.lockedBy"), value: o.workingByName });
    return rows;
  },
});

async function load() {
  error.value = null;
  try {
    order.value = withVisibleItems(await warehouse.getPickingOrder(orderId));
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    pending.value = false;
  }
}

/** Find a package across the item-bound views and the order-level scan
 *  record (aggregate reel scans live only in orderScanRecord). */
function findPackage(packageId: string) {
  return order.value?.items
    .flatMap((i) => i.packages ?? [])
    .find((p) => p.id === packageId)
    ?? (order.value?.orderScanRecord ?? []).find((p) => p.id === packageId);
}

/** Undo a confirmed scan (mis-scan correction): the backend reverses the
 *  PICK ledger + returns the stock + reopens the allocation — so confirm
 *  first, like put-away's committed-scan removal. 409 package_already_in_box
 *  / package_already_verified keep boxed/verified packages safe. */
async function removeScan(packageId: string) {
  const pkg = findPackage(packageId);
  if (!pkg || pkg.shippingBoxId) return;
  if (!window.confirm(t("picking.itemsSection.removeScanConfirm", { qty: pkg.qty }))) return;
  removingScans.value[packageId] = true;
  try {
    await warehouse.removeScannedPackage(packageId);
    // Let the operator re-scan the same label: the queue's duplicate guard
    // remembers applied raws AND reel identities (2026-12), so undoing a
    // scan must forget both — the re-scan may produce a different raw
    // (other symbology) and would otherwise stay blocked by identity.
    if (pkg.labelBarcode || pkg.reelIdentity) {
      session.forgetAppliedRaw(pkg.labelBarcode ?? "", pkg.reelIdentity);
    }
    await load();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    removingScans.value[packageId] = false;
  }
}

async function finish() {
  finishing.value = true;
  try {
    // Finish only flips the order — pack (boxing) follows at the pack bench,
    // not here (spec 2026-11-20-pack-at-verify).
    // labelPrintingPending (spec 2026-11-02) wins over labelingPending: the
    // order waits in the label-printing queue first — route to its
    // label-printing detail instead (the pack chain is held backend-side
    // until both label stages are done).
    const result = await warehouse.finishPickingOrder(orderId);
    await load();
    const postFinishRoute = resolvePickingFinishRoute({
      labelPrintingPending: result.labelPrintingPending === true,
      labelingPending: result.labelingPending === true,
      verifyEnabled: flowSteps.value.verify,
      orderId,
    });
    // Best-effort label-print prompt — a rules-fetch failure never blocks
    // finishing (spec 2026-10-27).
    let matches: LabelPrintRuleMatch[] = [];
    try {
      matches = await warehouse.getPickingLabelPrintRules(orderId);
    } catch (e) {
      showToast(errorMessage(e));
    }
    if (matches.length > 0) {
      printPromptMatches.value = matches;
      routeAfterPrintPrompt.value = postFinishRoute;
      printPromptOpen.value = true;
      return;
    }
    if (postFinishRoute) {
      await navigateTo(postFinishRoute);
      return;
    }
  } catch (e) {
    // 409 unresolved_outdated_warnings (spec 2026-10-07): the order stays
    // open — toast the count and reload so the header warning chip shows.
    if (
      e instanceof ApiError &&
      e.status === 409 &&
      e.body?.error === "unresolved_outdated_warnings"
    ) {
      const count = typeof e.body.count === "number" ? e.body.count : 0;
      showToast(t("errors.unresolved_outdated_warnings", { count }));
      await load();
    } else {
      error.value = errorMessage(e);
    }
  } finally {
    finishing.value = false;
  }
}

useVisibleReload(load);

// Scans queue and auto-apply in a drain — leaving mid-drain abandons the
// not-yet-sent rows, so warn whenever anything is still queued (in-flight
// applies included).
onBeforeRouteLeave(() => {
  if (queuedCount.value > 0) {
    return window.confirm(t("picking.scanSession.leaveWarning"));
  }
});

function beforeUnload(e: BeforeUnloadEvent) {
  if (queuedCount.value > 0) e.preventDefault();
}

onMounted(() => {
  window.addEventListener("beforeunload", beforeUnload);
  // Dev-only scan-guard diagnostic: DevScanSimulator "No active scanner" can
  // mean either no mounted scanner or a false enabled() guard — expose the
  // live guard values so the console can say which one blocks the page.
  if (import.meta.dev) {
    (window as unknown as Record<string, unknown>).__scanGuards = () => ({
      ocrCapturing: ocrCapturing.value,
      completed: completed.value,
      reviewOpen: reviewOpen.value,
      scanBlock: scanBlock.value,
      heldByOther: heldByOther.value,
      manualEntryOpen: manualEntryOpen.value,
      hasOrder: !!order.value,
      guidedMode: guidedMode.value,
      guidedSteps: guided.steps.value.map((s) => s.key),
    });
  }
});
onUnmounted(() => window.removeEventListener("beforeunload", beforeUnload));
</script>

<style scoped>
/* Clearance so the fixed footer never covers the last list row. */
.unified-page {
  padding-bottom: 4.5rem;
}

.work-lock-banner {
  background: #fef3c7;
  border: 1px solid #f59e0b;
  border-radius: 0.375rem;
  color: #92400e;
  font-size: 0.875rem;
  padding: 0.6rem 1rem;
  margin-bottom: 1rem;
}

.shelf-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  background: #dbeafe;
  border: 1px solid #3b82f6;
  border-radius: 0.375rem;
  color: #1e40af;
  font-size: 1rem;
  padding: 0.75rem 1rem;
  margin-bottom: 1rem;
}

/* NCC drawno fallback: amber — an actionable mode, not an error state. */
.drawno-fallback-banner {
  background: #fef3c7;
  border-color: #f59e0b;
  color: #92400e;
}

.shelf-banner--empty {
  justify-content: center;
  background: #fef3c7;
  border-color: #f59e0b;
  color: #92400e;
}

.shelf-banner-label {
  font-weight: 700;
}

.unified-footer {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  display: flex;
  justify-content: flex-end;
  gap: 0.75rem;
  padding: 0.75rem 1rem;
  background: var(--bg, #f3f4f6);
  border-top: 1px solid var(--muted-light, #e5e7eb);
  z-index: 50;
}

.unified-footer__finish {
  min-width: 10rem;
}
</style>
