<template>
  <div>
    <EmptyState v-if="pending">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else-if="order">
      <!-- Detail search bar: display-only filter over the part groups —
           scan matching stays unfiltered (owner 2026-12-09). The hide-done
           toggle (owner 2026-12-15) drops fully put-away groups from the
           same display chain — scans still match the whole order. -->
      <div v-if="items.length > 0" class="detail-search">
        <input
          v-model="searchText"
          type="text"
          class="detail-search__input"
          :placeholder="$t('putAway.detail.searchPlaceholder')"
        />
        <label class="detail-search__toggle">
          <input v-model="hideDoneGroups" type="checkbox" />
          <span>{{ $t('putAway.detail.hideDone') }}</span>
        </label>
      </div>

      <!-- CN put-away: manual box picker (spec 2026-12-04) — cartons without
           a printed QR are selected here by tapping (or by scanning their
           carton barcode while the picker is open). -->
      <div v-if="cnMode && cnBoxEntries.length > 0" class="cn-toolbar">
        <button
          type="button"
          class="btn btn--small"
          :class="{ 'btn--primary': boxPickerOpen }"
          @click="boxPickerOpen ? closeBoxPicker() : openBoxPicker()"
        >
          {{ $t('putAway.cn.boxPicker.title') }} ({{ cnBoxEntries.length }})
        </button>
      </div>

      <div v-if="selectedShelf" class="shelf-banner">
        <span>{{ $t("putAway.shelfBanner", { shelf: selectedShelf }) }}</span>
        <button type="button" class="shelf-banner__clear" :aria-label="$t('putAway.shelfBannerClear')" @click="selectedShelf = null">×</button>
      </div>

      <!-- NCC drawno fallback (owner 2026-12-14, ad-hoc put-away / picking
           unified parity): after a drawno_not_found decode error the
           operator is prompted to scan the reel's parts-name barcode; on
           success the ORIGINAL label replays through the normal flow. -->
      <div v-if="drawnoFallback.active.value" class="shelf-banner drawno-fallback-banner">
        <span>{{ $t('picking.scanSession.drawnoFallbackBanner', { drawingNo: drawnoFallback.fallback.value?.drawingNo ?? '' }) }}</span>
        <button type="button" class="shelf-banner__clear" :aria-label="$t('picking.scanSession.drawnoFallbackCancel')" @click="cancelFallback">✕</button>
      </div>

      <PutAwayLotsPanel
        v-model:expanded-items="expandedItems"
        :groups="searchGroups"
        :empty-text="allDoneEmptyText"
        :scans="scans"
        :shelf-code="selectedShelf"
        :scanning="scanning"
        :adding-scan="addingScan"
        :removing-scan="removingScan"
        :armed-item-id="armedItemId"
        :skip-scan="skipScanEnabled"
        :selected-keys="selectedKeys"
        @scan="openScan"
        @arm-scan="toggleArmScan"
        @add-to-shelf="addPendingToShelf"
        @remove-scan="removeScanHandler"
        @remove-from-shelf="removeScanFromShelfHandler"
        @toggle-select="toggleSelect"
      />

      <!-- CN put-away: the CN world has no per-scan staging endpoint, so the
           scanned pieces live locally and post in one batch on confirm. -->
      <div v-if="cnMode && scans.length" class="cn-commit">
        <button
          type="button"
          class="btn btn--primary"
          :disabled="committingAll"
          @click="commitCn"
        >
          {{ $t('putAway.cn.commit', { count: cnPendingQty }) }}
        </button>
      </div>
    </template>

      <ScanMultiItemModal
        v-if="multiReview"
        :model-value="multiOpen"
        :rows="multiReview.rows"
        :part-nos="visiblePartNos"
        :results="multiResults"
        @update:model-value="onMultiClosed"
        @apply="onApplyMulti"
        @remove="onMultiRowRemoved"
      />

      <LabelScanReviewModal
      v-if="review?.status === 'review'"
      v-model="reviewOpen"
      :image-path="review.capture.imagePath"
      :text="review.capture.text"
      :barcodes="review.capture.barcodes"
      :parsed="review.parsed"
      :options="review.options"
      :match-result="review.matchResult"
      :mode="review.capture.imagePath ? 'review' : 'manual'"
      :context="{ task: 'put-away', receivingOrderId: orderId, receivingItem: scanItem ?? undefined, putAwayItems: visibleItems, shelfCode: selectedShelf }"
      @applied="onApplied"
      @retake="onRetake"
    />

      <!-- CN carton-QR box dialog: scan a box label to work that physical
           carton batch-wise — item scans ACCUMULATE pending entries and one
           shelf scan stages them all onto that shelf (spec
           2026-12-10-cn-putaway-box-batch-review-manual-design.md). -->
      <CnBoxDialog
        v-model="boxDialogOpen"
        :box="boxDialog"
        :lines="boxDialogLines"
        :pending-entries="boxPendingDisplay"
        :pending-by-item="boxPendingByItem"
        :ocr-busy="scanning"
        @camera="onBoxCameraScan"
        @remove-pending="removeBoxPending"
        @manual="onBoxManualEntry"
      />

      <!-- Camera-capture review (box dialog): the parsed result opens an
           editable review table before anything is applied (multi-item
           label review pattern). -->
      <CnBoxScanReviewModal
        v-if="boxReview"
        v-model="boxReviewOpen"
        :row="boxReview"
        :options="boxReviewOptions"
        @apply="onBoxReviewApply"
      />

      <!-- Manual box picker: the task's box list doubles as the scan target
           (picking CartonPickerDialog pattern) — rows are tappable for
           cartons without a barcode. -->
      <CnBoxPickerDialog
        v-if="boxPickerOpen"
        :entries="cnBoxEntries"
        :multi-invoice="cnBoxMultiInvoice"
        @select="onBoxPickerSelect"
        @close="closeBoxPicker"
      />

      <!-- Scan-products-first pending dialog: everything scanned but not
           yet shelved — the next shelf scan claims it all (spec
           2026-12-04-cn-putaway-pending-scan-dialog-design.md). -->
      <CnPendingScanDialog
        v-if="cnMode && pendingScanDialogOpen"
        :scans="cnPendingScans"
        :required-by-part="cnRequiredByPart"
        :suggested-by-part="cnSuggestedByPart"
        @remove="removeCnPendingScan"
        @close="pendingScanDialogOpen = false"
      />

    <!-- NCC drawno fallback prompt: the same ScanBlockDialog look, but it
         does NOT pause hardware intake — the next scan dismisses it and
         runs the parts-name learning (owner 2026-12-16 rule). -->
    <ScanBlockDialog
      :open="!!drawnoPrompt"
      :raw="drawnoPrompt?.raw ?? ''"
      :reason="drawnoPrompt?.reason ?? ''"
      @confirm="drawnoPrompt = null"
    />

    <!-- Required batch fields supplement (spec 2026-12-17-brand-required-
         fields): the standard-mode scan commit 409s missing_required_fields
         here; confirm re-posts every portion with the filled values. -->
    <RequiredFieldsDialog
      v-if="missingFields"
      :missing="missingFields"
      :prefill="missingPrefill"
      :applying="scanning"
      @confirm="onMissingFieldsConfirm"
      @cancel="missingFields = null; missingRetry = null"
    />

    <!-- CN batch-commit variant: the staged pieces lack a brand-required
         field (server 409) — stamp the values onto the staged pieces and
         re-commit. -->
    <RequiredFieldsDialog
      v-if="cnMissingFields"
      :missing="cnMissingFields"
      :applying="committingAll"
      @confirm="onCnMissingFieldsConfirm"
      @cancel="cnMissingFields = null"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick } from "vue";
import { useVisibleReload } from "~/composables/useVisibleReload";
import { badgeClass } from "~/composables/useStatusBadge";
import { useStatusLabel } from "~/composables/useStatusLabel";
import { useErrorMessage } from "~/composables/errorMessage";
import { I18nError } from "~/composables/i18nError";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import {
  captureLabel,
  captureRawLabelValue,
  ocrResultToInput,
  useLabelScan,
  type LabelScanResult,
} from "~/composables/useLabelScan";
import { useWarehouse } from "~/composables/useWarehouse";
import { useToast } from "~/composables/useToast";
import { scrollToItem } from "~/utils/scroll";
import { rawCode, normalizePartNo } from "~/utils/text";
import { decodeLabel } from "~/utils/labelDecode";
import { listCnBoxes, parseCnBoxQr, resolveCnBox, type CnBoxEntry, type CnBoxQr } from "~/utils/cnBoxQr";
import { planCnPendingRelease } from "~/utils/cnPendingRescan";
import { cnSerialGuardKey } from "~/utils/cnSerialGuard";
import { findCnPutAwayTargets, findPutAwayTargets, matchPutAwayCarton } from "~/utils/putAwayScan";
import { settleStickyShelf } from "~/utils/putAwayStickyShelf";
import {
  groupPutAwayItems,
  hidePutAwayDoneGroups,
  putAwayGroupDone,
  skipScanLines,
  type PutAwayItemGroup,
} from "~/utils/putAwayGroups";
import {
  extractMultiItemRows,
  parseAndIdentify,
  type ScanMultiRow,
  type ScanMultiRowResult,
} from "~/utils/parseOcrScan";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import LabelScanReviewModal from "~/components/LabelScanReviewModal.vue";
import ScanMultiItemModal from "~/components/ScanMultiItemModal.vue";
import PutAwayLotsPanel from "~/components/put-away/PutAwayLotsPanel.vue";
import CnBoxDialog from "~/components/put-away/CnBoxDialog.vue";
import CnBoxScanReviewModal, { type CnBoxReviewRow } from "~/components/put-away/CnBoxScanReviewModal.vue";
import CnBoxPickerDialog, { type CnBoxPickerEntry } from "~/components/put-away/CnBoxPickerDialog.vue";
import CnPendingScanDialog from "~/components/put-away/CnPendingScanDialog.vue";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import RequiredFieldsDialog from "~/components/RequiredFieldsDialog.vue";
import { useDrawnoFallback } from "~/composables/useDrawnoFallback";
import { viewListRow } from "~/utils/viewConfig";
import type {
  CnPutAwayCompleteItem,
  PutAwayExpectedItem,
  PutAwayScan,
  PutAwayTaskDetail,
  Shelf,
  ReceivingOrderDetail,
} from "~/services/types";

definePageMeta({ title: "meta.putAwayDetail" });

const { t } = useI18n();
const errorMessage = useErrorMessage();
const { showToast } = useToast();

useHead({ title: t("putAway.detail.title") });

const route = useRoute();
const orderId = route.params.id as string;
// Arriving from the task queue (?task=<id>): read the task detail instead of
// the plain receiving-order aggregate — same data plus per-item shelf hints.
const taskId = (route.query.task as string) || null;

const expandedItems = ref<Set<string>>(new Set());
// Sticky shelf context (spec 2026-10-06 shelf-direct flow): while set, every
// scan commits straight onto this shelf; clear (×) to scan into the pending
// list instead.
const selectedShelf = ref<string | null>(null);

const statusLabel = useStatusLabel();
const headerStatus = computed(() =>
  order.value ? statusLabel.receiving(order.value.status) : ""
);

// Unresolved outdated-scan warnings on the order (spec 2026-10-07) — from the
// put-away aggregate (task detail embeds the same aggregate).
const outdatedWarningCount = ref(0);

// CN task detail extras for the header title template — the CN detail's
// order aggregate carries no invoices array, so the list-row invoiceNos come
// from the task detail payload instead.
const cnInvoiceNos = ref<string | null>(null);

// Title, status badge and header info rows render in the AppHeader. The
// title follows the put-away list's pdaViewConfig title template (same as
// the list rows — [batch_no] by default, [name] = the backend displayName).
usePageHeader({
  title: () => {
    const o = order.value;
    if (!o) return undefined;
    const row = {
      displayName: o.displayName,
      batchNo: o.batchNo,
      status: o.status,
      deliveryDate: o.deliveryDate,
      dateCode: o.dateCode,
      orgId: o.orgId,
      supplierCode: o.supplier?.code ?? null,
      supplierName: o.supplier?.name ?? null,
      invoiceNos:
        o.invoices.length > 0 ? o.invoices.map((i) => i.invoiceNo).join(",") : (cnInvoiceNos.value ?? ""),
    };
    return viewListRow("put-away", row, viewConfig.value).title || o.displayName || o.batchNo;
  },
  badgeText: () => headerStatus.value || undefined,
  badgeClass: () => badgeClass(order.value?.status),
  warningText: () =>
    outdatedWarningCount.value > 0
      ? t("outdatedWarning.chip", { count: outdatedWarningCount.value })
      : undefined,
  info: () => {
    const o = order.value;
    if (!o) return [];
    const title = viewListRow("put-away", o, viewConfig.value).title
    return [
      {
        label: "", value: title
      },
      { label: t("putAway.detail.supplier"), value: o.supplier?.name || t("common.noData") },
      {
        label: t("putAway.detail.deliveryDate"),
        value: o.deliveryDate ? new Date(o.deliveryDate).toLocaleDateString() : t("common.noData"),
      },
    ];
  },
});

const warehouse = useWarehouse();
const { viewConfig } = useViewConfig();
const { cnReceiving, putAwayConfig, loadFlowSteps } = useFlowSteps();

// CN customer-receiving mode: the detail reads the CN task aggregate
// (/put-away-cn/tasks/:id, normalized onto the standard types) and scanned
// pieces accumulate LOCALLY — the CN world has no per-scan staging
// endpoint; they post in one batch on confirm (same pattern as ad-hoc
// put-away).
const cnMode = computed(() => cnReceiving.value);

const pending = ref(true);
const error = ref<string | null>(null);
const order = ref<ReceivingOrderDetail | null>(null);
const items = ref<PutAwayExpectedItem[]>([]);
const shelves = ref<Shelf[]>([]);
// scans[] are the order's recorded pieces — BOTH pending (shelfCode null)
// and already-shelved ones; consumers wanting "pending" must filter on
// shelfCode (see stagedQtyByItem / selectShelf). CN mode: the locally staged
// pieces awaiting the batch confirm (kept across reloads; cleared on commit).
const scans = ref<PutAwayScan[]>([]);
// CN duplicate-serial guard (the standard path's check is backend-side).
// Serial keys are part+lot scoped (cnSerialGuardKey — owner 2026-12-18:
// KOA reel serials repeat across parts AND lots of one delivery, so a
// serial only duplicates within the same part + lot); cnSeenRaws is the
// same guard for the verbatim label string. Both seed from the backend's
// committed put_away_cn_scan_events on load (spec
// 2026-12-17-cn-putaway-scan-dedup-design.md) so already-committed labels
// are rejected even after the operator leaves the page and returns.
const cnSeenSerialKeys = ref<Set<string>>(new Set());
const cnSeenRaws = ref<Set<string>>(new Set());
let cnLocalSeq = 0;
// Session guard against re-scanning the same supplier carton: the standard
// fan-out carries the carton raw on the first line only (the backend dedups
// raw per order), so a repeat carton scan would otherwise post again.
const cartonScannedRaws = new Set<string>();

const scanItem = ref<PutAwayExpectedItem | null>(null);
// The group card the OCR review was opened from — its member lines ride in
// the review context so one label's qty can span them (spec 2026-10-05).
const scanGroup = ref<PutAwayItemGroup | null>(null);
const scrollTargetGroupKey = ref<string | null>(null);
// Item-first hardware scan mode: while set, the next gun scan is validated
// strictly against this part group's lines instead of free-matching across
// all visible items. Holds the group key (normalized part no).
const armedItemId = ref<string | null>(null);
// Skip-scan selection (spec 2026-11-04, flow config steps.put-away.skipScan):
// checked part-group keys. The next shelf scan shelves every checked group's
// remaining qty straight onto that shelf — no label scans.
const selectedKeys = ref<Set<string>>(new Set());
const addingScan = ref<Record<string, boolean>>({});
const removingScan = ref<Record<string, boolean>>({});
const committingAll = ref(false);

// NCC drawno fallback (owner 2026-12-14, ad-hoc put-away / picking unified
// parity): a drawing-code label hard-fails decode with drawno_not_found —
// the fallback prompts for the reel's parts-name barcode, learns it via
// POST /scan/drawno-learn (targets scope the learning to this order's
// parts), then the ORIGINAL label replays through the normal flow.
const drawnoFallback = useDrawnoFallback(warehouse, () =>
  matchItems.value.flatMap((i) => [i.partNo, i.wclItemNo].filter((v): v is string => !!v))
);
// Separate state from scanBlock (owner 2026-12-16 rule): the prompt dialog
// never pauses hardware intake — the next scan dismisses it and runs the
// parts-name learning.
const drawnoPrompt = ref<{ raw: string; reason: string } | null>(null);

/** Activate the fallback on a drawno_not_found decode error (returns false
 *  for any other error — the caller keeps its normal handling). */
function activateDrawnoFallback(e: unknown, raw: string): boolean {
  if (!drawnoFallback.start(e, raw)) return false;
  drawnoPrompt.value = {
    raw: raw.trim(),
    reason: t("picking.scanSession.drawnoFallbackPrompt", {
      drawingNo: drawnoFallback.fallback.value?.drawingNo ?? "",
    }),
  };
  return true;
}

/** Parts-name scan while the fallback is active (gun + camera share it):
 *  learn the drawing-code association; on success replay the ORIGINAL
 *  label through the normal flow; on failure keep the fallback active and
 *  surface the server reason in the prompt. */
async function handleFallbackScan(rawValue: string): Promise<boolean> {
  drawnoPrompt.value = null;
  const drawingNo = drawnoFallback.fallback.value?.drawingNo ?? "";
  try {
    const outcome = await drawnoFallback.scanPartName(rawValue);
    if (!outcome.ok || !outcome.replay) {
      drawnoPrompt.value = {
        raw: rawValue.trim(),
        reason: t(`errors.${outcome.message ?? "part_not_found"}`),
      };
      return false;
    }
    showToast(t("picking.scanSession.drawnoLearned", { drawingNo }));
    return (await handleHardwareScan(outcome.replay)) === true;
  } catch (e) {
    // Network / request failure: the fallback stays active, report like
    // any other failed request.
    drawnoPrompt.value = { raw: rawValue.trim(), reason: errorMessage(e) };
    return false;
  }
}

// Banner ✕ exit: cancel the fallback mode AND close the prompt dialog if
// it is still up (otherwise the dialog would linger with no banner).
function cancelFallback() {
  drawnoFallback.cancel();
  drawnoPrompt.value = null;
}

// Restrict the hardware decoder to the supplier's barcode-type whitelist
// while this order is open (no-op when the profile has none). Shelf/box QR
// labels stay decodable — put-away requires shelf scans. Widened to no
// restriction while the NCC drawno fallback is active — the parts-name
// barcode's symbology (usually Code128) is outside the whitelist
// (ad-hoc put-away / picking unified parity).
useSupplierSymbologyScope(
  computed(() =>
    drawnoFallback.active.value ? undefined : order.value?.supplier?.code ?? undefined
  ),
  { withShelfCodes: true }
);

const stagedQtyByItem = computed(() => {
  const map: Record<string, number> = {};
  for (const scan of scans.value) {
    if (!scan.receivingInvoiceItemId) continue;
    // CN pieces always carry a shelf (shelf-first flow) but still count as
    // staged until the batch confirm posts them.
    if (!cnMode.value && scan.shelfCode) continue;
    map[scan.receivingInvoiceItemId] =
      (map[scan.receivingInvoiceItemId] ?? 0) + scan.qty;
  }
  return map;
});

// CN items' server remainingQty is net of nothing local — subtract the
// locally staged pieces so the display and the scan matcher see the truth
// (the standard path gets the same netted value server-side).
const matchItems = computed<PutAwayExpectedItem[]>(() => {
  if (!cnMode.value) return items.value;
  const staged = stagedQtyByItem.value;
  return items.value.map((it) => {
    const s = staged[it.id] ?? 0;
    return s > 0 ? { ...it, remainingQty: Math.max(0, it.remainingQty - s) } : it;
  });
});

// Scan-match pool: items with anything left to put away, or with scans still
// pending. Order comes straight from the backend (DB-level part_no sort, the
// picking-detail pattern) — no client-side re-sort. The DISPLAYED list
// (displayItems → groups) is broader: fully put-away items stay visible,
// dimmed with a done chip.
const visibleItems = computed(() => {
  return matchItems.value.filter(
    (item) =>
      item.remainingQty > 0 || (stagedQtyByItem.value[item.id] ?? 0) > 0
  );
});

// Display list: every item on the order, in the backend's DB part_no order
// (same as the picking order detail). Done groups (nothing remaining, nothing
// staged) render dimmed instead of disappearing.
const displayItems = computed(() => matchItems.value);

// Display grouping: one card per part, summed qty (spec 2026-10-05). Writes
// stay per receiving line — scans are split FIFO across the group's lines.
const groups = computed(() =>
  groupPutAwayItems(displayItems.value, stagedQtyByItem.value)
);

// Detail search bar (owner 2026-12-09): display-only substring filter over
// the groups — part no / wcl item no / ctn no / po no (the fields the rows
// render). Scan matching (matchItems / visibleItems / armedGroupItems) is
// deliberately NOT filtered — a scan must always match the whole order.
const searchText = ref("");
// "隱藏已上架項目" toggle (owner 2026-12-15): per-visit local state, default
// off. When on, the fully done groups (the same dimmed + done-chip cards)
// drop out of the display chain BEFORE the search filter — scans keep
// matching the whole order (matchItems / visibleItems stay unfiltered).
const hideDoneGroups = ref(false);
const searchGroups = computed(() => {
  const base = hideDoneGroups.value
    ? hidePutAwayDoneGroups(groups.value)
    : groups.value;
  const q = searchText.value.trim().toLowerCase();
  if (!q) return base;
  const hit = (v: string | null | undefined) => !!v && v.toLowerCase().includes(q);
  return base.filter(
    (g) =>
      hit(g.partNo) ||
      hit(g.wclItemNo) ||
      g.items.some((it) => hit(it.ctnNo) || hit(it.poNo))
  );
});
// When the toggle emptied the list because EVERY group is done, the panel's
// generic no-lots message is misleading — swap in an "all put away" note.
const allDoneEmptyText = computed(() =>
  hideDoneGroups.value &&
  groups.value.length > 0 &&
  groups.value.every(putAwayGroupDone)
    ? t("putAway.detail.allDone")
    : undefined
);

// Skip-scan (spec 2026-11-04): the shelve-without-scanning checkboxes render
// only when the flow config opts the warehouse in.
const skipScanEnabled = computed(() => putAwayConfig.value.skipScan);

function toggleSelect(group: PutAwayItemGroup) {
  const next = new Set(selectedKeys.value);
  if (next.has(group.key)) next.delete(group.key);
  else next.add(group.key);
  selectedKeys.value = next;
}

const armedGroupItems = computed(() => {
  if (!armedItemId.value) return visibleItems.value;
  return (
    groups.value.find((g) => g.key === armedItemId.value)?.items ??
    visibleItems.value
  );
});

const { processCapture, parseRawValue } = useLabelScan();
const scanning = ref(false);

// Required batch fields supplement (spec 2026-12-17-brand-required-fields):
// recordPutAwayScan's structured 409 opens the dialog; confirm re-posts the
// SAME portion list with the filled values (batch fields replaced by the
// dialog's, everything else — shelf/serial/raw/shelfCode — preserved).
const missingFields = ref<string[] | null>(null);
const missingPrefill = ref<Record<string, string | null>>({});
const missingRetry = ref<{
  portions: { item: { id: string }; qty: number }[];
  serial: string | null;
  raw: string | null;
  values: { dateCode: string; coo: string; cow: string; lotCode: string };
} | null>(null);

function missingFieldList(e: unknown): string[] {
  const fields = (e as { body?: { requiredFields?: unknown } }).body?.requiredFields;
  return Array.isArray(fields) ? (fields as string[]) : [];
}

/** Post every portion in one loop; on the structured 409 open the supplement
 *  dialog instead (returns false = not committed, dialog owns the retry). */
async function commitPutAwayPortions(
  portions: { item: { id: string }; qty: number }[],
  batch: string[],
  serial: string | null,
  raw: string | null
): Promise<boolean> {
  try {
    for (const [portionIdx, portion] of portions.entries()) {
      await warehouse.recordPutAwayScan(
        orderId,
        portion.item.id,
        portion.qty,
        batch[0],
        batch[1],
        batch[2],
        batch[3],
        selectedShelf.value,
        // The label's serial rides on the first split portion only — one
        // physical label split across lines must not trip its own dedup.
        portionIdx === 0 ? serial : null,
        portionIdx === 0 ? raw : null
      );
    }
    // Owner 2026-12-23: the sticky shelf's job ended with this commit —
    // clear it (label scan AND missing-fields retry both land here; the
    // 409 branch below returns false and keeps the shelf for the retry).
    settleStickyShelf(selectedShelf, true);
    return true;
  } catch (e) {
    const code = (e as { body?: { message?: string } }).body?.message;
    if (code === "missing_required_fields") {
      missingFields.value = missingFieldList(e);
      missingPrefill.value = {
        dateCode: batch[0] ?? "",
        coo: batch[2] ?? "",
        cow: batch[3] ?? "",
        lotCode: batch[1] ?? "",
      };
      missingRetry.value = { portions, serial, raw, values: { dateCode: batch[0] ?? "", coo: batch[2] ?? "", cow: batch[3] ?? "", lotCode: batch[1] ?? "" } };
      return false;
    }
    throw e;
  }
}

async function onMissingFieldsConfirm(values: { dateCode: string; coo: string; cow: string; lotCode: string }) {
  const retry = missingRetry.value;
  if (!retry) {
    missingFields.value = null;
    return;
  }
  missingRetry.value = null;
  const batch = [values.dateCode, values.lotCode, values.coo, values.cow];
  const committed = await commitPutAwayPortions(retry.portions, batch, retry.serial, retry.raw);
  if (!committed) return; // dialog re-opened with the remaining gap
  missingFields.value = null;
  showToast(t("common.scanSuccess"));
  const hitGroup = groups.value.find((g) =>
    g.items.some((i) => i.id === retry.portions[0]!.item.id)
  );
  scrollTargetGroupKey.value = hitGroup?.key ?? null;
  await load();
}

/** Check scanned COO/COW against the target's. When the target has a value,
 *  the scan must match (case-insensitive). Returns an error key or null. */
function checkBatchAttr(
  kind: "coo" | "cow",
  targetValue: string | null | undefined,
  scannedValue: string | null | undefined
): string | null {
  const target = (targetValue ?? "").trim();
  const scanned = (scannedValue ?? "").trim();
  if (!target || !scanned) return null;
  if (target.toUpperCase() === scanned.toUpperCase()) return null;
  return `errors.${kind}_mismatch`;
}
const review = ref<LabelScanResult | null>(null);
const reviewOpen = ref(false);

// Multi-item label review (table UI): rows parsed from one OCR capture.
const multiReview = ref<{ rows: ScanMultiRow[] } | null>(null);
const multiOpen = ref(false);
const multiResults = ref<ScanMultiRowResult[] | null>(null);
const multiApplying = ref(false);

const visiblePartNos = computed(() => visibleItems.value.map((i) => i.partNo));

async function onApplied() {
  // Camera-path apply (review modal) committed onto the sticky shelf —
  // clear it after the success (owner 2026-12-23).
  settleStickyShelf(selectedShelf, true);
  reviewOpen.value = false;
  review.value = null;
  await load();
}

// Hardware / wedge QR scans (spec 2026-10-06 shelf-direct flow): a shelf QR
// selects the shelf (and offers to commit the pending list); a BOX-* id is
// not used in this flow; anything else is a supplier item label — parse,
// match, and record (committed to the selected shelf, or pending when none).
useHardwareScanner({
  enabled: () =>
    !!order.value &&
    order.value.status !== "clear" &&
    !scanning.value &&
    !reviewOpen.value &&
    !boxReviewOpen.value &&
    !multiOpen.value,
  onScan: handleHardwareScan,
});

// Hardware scan handler. While the NCC drawno fallback is active, the scan
// is the reel's parts-name barcode — learn it, then replay the original
// label (takes priority over shelf mode and the box dialogs, ad-hoc
// put-away parity; the symbology scope is widened while the mode is on).
async function handleHardwareScan(rawValue: string): Promise<boolean | void> {
    if (drawnoFallback.active.value) return await handleFallbackScan(rawValue.trim());
    return await onHardwareScan(rawValue);
}

async function onHardwareScan(rawValue: string): Promise<boolean | void> {
    if (!order.value) return false;
    const value = rawValue.trim();

    // Carton-QR box dialog (CN mode): a shelf scan stages the selected item
    // onto that shelf; an item label selects within the box; another carton
    // QR switches boxes. Routed before the standard shelf branch so the
    // dialog's shelf scan never falls through to the sticky-shelf logic.
    if (boxDialog.value) {
      const dialogShelf = shelves.value.find(
        (s) => s.code.toUpperCase() === value.toUpperCase()
      );
      if (dialogShelf) {
        if (boxSelection.value.length === 0) {
          showToast(t("putAway.cn.box.selectFirst"));
          return false;
        }
        return stageBoxSelection(dialogShelf.code);
      }
      const switchQr = parseCnBoxQr(value);
      if (switchQr) return openBoxDialog(switchQr);
      return scanBoxItem(value);
    }

    // Manual box picker open: it owns the scan (picking carton-picker
    // pattern). A carton QR or a carton barcode whose ctn matches exactly
    // one listed box opens that box; everything else keeps the picker up.
    if (boxPickerOpen.value) {
      const qr = parseCnBoxQr(value);
      if (qr) {
        const opened = openBoxDialog(qr);
        if (opened) closeBoxPicker();
        return opened;
      }
      const cartonItems = matchPutAwayCarton(matchItems.value, value);
      const ctns = new Set(
        cartonItems.map((it) => (it.ctnNo ?? "").trim()).filter(Boolean)
      );
      if (ctns.size === 1) {
        const ctn = [...ctns][0];
        const raw = cnBoxRawEntries.value.find((e) => e.ctnNo === ctn);
        if (raw) {
          closeBoxPicker();
          openBoxDialogManual(raw);
          return true;
        }
      }
      showToast(t("putAway.cn.boxPicker.notABox"));
      return false;
    }

    const shelf = shelves.value.find((s) => s.code.toUpperCase() === value.toUpperCase());
    if (shelf) {
      // Skip-scan: a shelf scan with checked groups shelves the selection
      // straight onto it — the sticky-shelf / pending-commit path only runs
      // when nothing is checked.
      if (skipScanEnabled.value && selectedKeys.value.size > 0) {
        await shelveSelected(shelf.code);
      } else {
        await selectShelf(shelf.code);
      }
      // Scan-products-first: the shelf scan claimed every shelf-less piece
      // (CN selectShelf assigns them) — the pending dialog's job is done.
      if (cnMode.value) pendingScanDialogOpen.value = false;
      return true;
    }
    if (/^box-/i.test(value)) {
      showToast(t("putAway.boxScanIgnored"));
      return false;
    }
    // CN carton QR (0;INVOICE;boxSeq;totalBoxes;count;…): open the box dialog.
    // In standard mode it is not a usable identity — same ignore toast.
    const boxQr = parseCnBoxQr(value);
    if (boxQr) {
      if (!cnMode.value) {
        showToast(t("putAway.boxScanIgnored"));
        return false;
      }
      // The box dialog takes over; staged pieces stay shelf-less and are
      // claimed by the next shelf scan.
      pendingScanDialogOpen.value = false;
      return openBoxDialog(boxQr);
    }
    scanning.value = true;
    try {
      const parsedResult = await parseRawValue(
        value,
        order.value.supplier?.code ?? undefined
      );
      const parsed = ocrResultToInput(parsedResult.parsed);
      const qty = typeof parsed.qty === "number" ? parsed.qty : Number(parsed.qty);
      // CN mode: stage the piece locally (shelf-first, no server write until
      // the batch confirm). Matching mirrors the standard flow but also
      // accepts the CN item's carton number as the scanned identity.
      console.log("parsed", parsed, parsedResult)
      if (cnMode.value) {
        return handleCnItemScan(parsed.partNo, parsed.wclItemNo, qty, {
          dateCode: parsed.dateCode,
          lotCode: parsed.lotCode,
          coo: parsed.coo,
          cow: parsed.cow,
          drawingNo: parsed.drawingNo,
          serialNo: parsed.serialNo,
        }, value);
      }
      // Item-first (armed) mode: match strictly against the armed part
      // group's lines. One label's qty may span several same-part lines —
      // the scan is split FIFO into one write per line.
      const portions = findPutAwayTargets(
        armedGroupItems.value,
        parsed.partNo,
        qty,
        parsed.wclItemNo
      );
      if (!portions) {
        // Whole-carton fallback (supplier carton barcode, e.g. KOA TCX273 →
        // ctn_no X273): a real label that matched an item always wins; only
        // an unmatched raw is tried against the lines' carton numbers.
        const cartonItems = matchPutAwayCarton(matchItems.value, value);
        if (cartonItems.length > 0) return await handleCartonScan(value, cartonItems);
        showToast(t("errors.scanned_part_does_not_match_item"));
        return false;
      }
      // COO/COW check: when the receiving item has a value, the scan must match.
      for (const portion of portions) {
        const cooErr = checkBatchAttr("coo", portion.item.coo, parsed.coo);
        if (cooErr) {
          showToast(t(cooErr, { scanned: parsed.coo, expected: portion.item.coo }));
          return false;
        }
        const cowErr = checkBatchAttr("cow", portion.item.cow, parsed.cow);
        if (cowErr) {
          showToast(t(cowErr, { scanned: parsed.cow, expected: portion.item.cow }));
          return false;
        }
      }
      const batch = [
        rawCode(parsed.dateCode),
        rawCode(parsed.lotCode),
        rawCode(parsed.coo),
        rawCode(parsed.cow),
      ];
      const committed = await commitPutAwayPortions(portions, batch, rawCode(parsed.serialNo), value);
      if (!committed) return false; // missing-fields dialog opened
      showToast(t("common.scanSuccess"));
      const hitGroup = groups.value.find((g) =>
        g.items.some((i) => i.id === portions[0].item.id)
      );
      scrollTargetGroupKey.value = hitGroup?.key ?? null;
      await load();
      return true;
    } catch (e) {
      // NCC drawno fallback: the drawno_not_found hard error becomes the
      // actionable parts-name prompt — the scan is handled (no error
      // beep); other errors keep the generic toast.
      if (activateDrawnoFallback(e, value)) return false;
      showToast(errorMessage(e));
      return false;
    } finally {
      scanning.value = false;
    }
}

// Shelf scan: select the shelf (banner), then — when pieces are pending —
// offer to commit them all onto it in one go. Only scans without a shelf
// count as pending: scans[] also carries the already-shelved pieces (for the
// panel display), and they must not inflate the count or re-commit.
async function selectShelf(code: string) {
  selectedShelf.value = code;
  showToast(t("putAway.shelfSelected", { shelf: code }));
  // CN: pieces carry the shelf they were scanned on and post via the batch
  // confirm button — no per-shelf commit prompt. A whole-carton scan may have
  // staged pieces before any shelf was scanned: they take the shelf just
  // scanned.
  if (cnMode.value) {
    for (const s of scans.value) {
      if (!s.shelfCode) s.shelfCode = code;
    }
    return;
  }
  const pendingScans = scans.value.filter((s) => !s.shelfCode);
  if (pendingScans.length === 0) return;
  const total = pendingScans.reduce((sum, s) => sum + s.qty, 0);
  const confirmed = window.confirm(
    t("putAway.pendingPanel.commitPrompt", { count: total, shelf: code })
  );
  if (!confirmed) return;
  // Pass the pending ids explicitly so pieces scanned between the prompt and
  // the confirm (or shelved leftovers) are not swept onto the new shelf.
  const ok = await commitPendingToShelf(code, pendingScans.map((s) => s.id));
  // The confirm ended this shelf's job: de-select so the next label scan
  // stages as pending again instead of silently committing to the sticky shelf.
  if (ok) selectedShelf.value = null;
}

// Skip-scan shelf commit (spec 2026-11-04): shelve every checked group's
// remaining qty onto the just-scanned shelf without label scans. Standard
// mode writes one recordPutAwayScan per member line (batch fields from the
// receiving declaration, serial null); CN stages the pieces locally for the
// batch confirm.
async function shelveSelected(code: string) {
  const lines = skipScanLines(groups.value, selectedKeys.value);
  if (lines.length === 0) {
    selectedKeys.value = new Set();
    return;
  }
  const totalQty = lines.reduce((sum, l) => sum + l.qty, 0);
  const confirmed = window.confirm(
    t("putAway.skipScan.confirmPrompt", { parts: selectedKeys.value.size, count: totalQty, shelf: code })
  );
  if (!confirmed) return;
  if (cnMode.value) {
    selectedShelf.value = code;
    for (const line of lines) {
      addCnPieces([{ item: line.item, qty: line.qty }], {
        dateCode: rawCode(line.item.dateCode),
        lotCode: rawCode(line.item.lotCode),
        coo: rawCode(line.item.coo),
        cow: rawCode(line.item.cow),
        serialNo: null,
      });
    }
    selectedKeys.value = new Set();
    showToast(t("putAway.skipScan.staged", { count: totalQty, shelf: code }));
    return;
  }
  if (committingAll.value) return;
  committingAll.value = true;
  error.value = null;
  try {
    for (const line of lines) {
      await warehouse.recordPutAwayScan(
        orderId,
        line.item.id,
        line.qty,
        rawCode(line.item.dateCode),
        rawCode(line.item.lotCode),
        rawCode(line.item.coo),
        rawCode(line.item.cow),
        code,
        null
      );
    }
    selectedKeys.value = new Set();
    // Skip-scan committed onto the just-scanned shelf, but a previously
    // selected sticky shelf would silently keep consuming later scans —
    // clear the leftover (owner 2026-12-23; CN staging returns above and
    // keeps its shelf for the batch confirm).
    settleStickyShelf(selectedShelf, true);
    showToast(t("putAway.pendingPanel.commitDone", { count: totalQty, shelf: code }));
    await load();
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    committingAll.value = false;
  }
}

// Whole-carton scan (standard mode): one supplier carton barcode records
// every order line of that carton at its full remaining qty — one
// recordPutAwayScan per line, batch fields from the receiving declaration
// (same source as skip-scan). With a sticky shelf the pieces commit straight
// onto it; without one they land pending and the next shelf scan commits them
// via selectShelf's prompt. The carton barcode rides as `raw` on the FIRST
// line only — the backend dedups raw per order (label_already_scanned).
async function handleCartonScan(raw: string, cartonItems: PutAwayExpectedItem[]): Promise<boolean> {
  if (cartonScannedRaws.has(raw)) {
    showToast(t("putAway.carton.duplicate", { carton: raw }));
    return false;
  }
  const totalQty = cartonItems.reduce((sum, i) => sum + (i.remainingQty ?? 0), 0);
  const confirmed = window.confirm(
    t("putAway.carton.confirmPrompt", { carton: raw, count: cartonItems.length, qty: totalQty })
  );
  if (!confirmed) return true;
  for (const [idx, item] of cartonItems.entries()) {
    await warehouse.recordPutAwayScan(
      orderId,
      item.id,
      item.remainingQty,
      rawCode(item.dateCode),
      rawCode(item.lotCode),
      rawCode(item.coo),
      rawCode(item.cow),
      selectedShelf.value,
      null,
      idx === 0 ? raw : null
    );
  }
  cartonScannedRaws.add(raw);
  // The carton committed onto the sticky shelf — clear it (owner 2026-12-23;
  // a mid-loop throw propagates and keeps the shelf, staging is untouched).
  settleStickyShelf(selectedShelf, true);
  showToast(t("putAway.carton.recorded", { carton: raw, count: cartonItems.length, qty: totalQty }));
  const hitGroup = groups.value.find((g) =>
    g.items.some((i) => i.id === cartonItems[0].id)
  );
  scrollTargetGroupKey.value = hitGroup?.key ?? null;
  await load();
  return true;
}

// --- CN put-away (cnReceiving flow) -----------------------------------------
// The CN world has no per-scan staging endpoint: scanned pieces accumulate in
// scans[] locally (shelf-first — a shelf must be sticky before item scans)
// and post in one batch via POST /put-away-cn/tasks/:id/complete.

// --- CN carton-QR box dialog (spec 2026-11-18-cn-putaway-box-qr-design.md) ----
// A scanned carton QR (0;INVOICE;boxSeq;totalBoxes;itemCount;…;Made In China;)
// opens a dialog scoped to that physical box: the invoice's items filtered to
// the resolved ctn_no (distinct numeric ctn_no values sorted numerically,
// 1-based index). The operator scans or taps an item, then scans a shelf —
// the piece stages locally with boxId = ctn_no; the batch commit is unchanged.

const boxDialog = ref<{
  invoiceNo: string;
  ctnNo: string;
  boxSeq: number;
  totalBoxes: number;
} | null>(null);
// Line ids, not a line snapshot: a reload after the batch commit refreshes
// quantities while the dialog stays on the same box.
const boxDialogLineIds = ref<string[]>([]);
// Batch accumulation (owner 2026-12-09): item scans APPEND entries instead
// of replacing a single selection — one entry per scanned/confirmed label,
// its own batch fields riding along. The next shelf scan stages ALL of them
// onto that shelf in one go (spec
// 2026-12-10-cn-putaway-box-batch-review-manual-design.md).
interface BoxSelectionEntry {
  portions: { item: PutAwayExpectedItem; qty: number }[];
  batch: {
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    drawingNo: string | null;
    serialNo: string | null;
    raw: string | null;
  };
}
const boxSelection = ref<BoxSelectionEntry[]>([]);

const boxDialogOpen = computed({
  get: () => boxDialog.value !== null,
  set: (open: boolean) => {
    if (!open) {
      // Flush the accumulated entries to the page-level pending list
      // (shelf-less, boxId = this box) so the operator's work survives the
      // close — the next shelf scan claims them via selectShelf.
      if (flushBoxPending() > 0) pendingScanDialogOpen.value = true;
      boxDialog.value = null;
    }
  },
});

/** Flush the dialog's accumulated entries onto the page-level pending list
 *  as shelf-less scans (boxId kept). Returns the flushed piece count. */
function flushBoxPending(): number {
  const dialog = boxDialog.value;
  if (!dialog || boxSelection.value.length === 0) return 0;
  const count = boxPendingQty.value;
  for (const entry of boxSelection.value) {
    addCnPieces(entry.portions, entry.batch, { shelfCode: null, boxId: dialog.ctnNo });
  }
  boxSelection.value = [];
  showToast(t("putAway.cn.box.flushedToPending", { count }));
  return count;
}

const boxPendingQty = computed(() =>
  boxSelection.value.reduce(
    (sum, entry) => sum + entry.portions.reduce((s, p) => s + p.qty, 0),
    0
  )
);

// --- Manual box picker (spec 2026-12-04-cn-putaway-box-picker-exact-qty-design.md)
// Picking's CartonPickerDialog pattern: a button lists the task's boxes
// (same numbering rule as resolveCnBox, via listCnBoxes) and the rows are
// tappable — covering cartons without a printed QR. While the picker is
// open it owns the scan: a carton QR or a carton barcode matching exactly
// one listed box opens that box; anything else is a toast, picker stays.
const boxPickerOpen = ref(false);

const cnBoxRawEntries = computed(() => listCnBoxes(items.value));

const cnBoxMultiInvoice = computed(
  () => new Set(cnBoxRawEntries.value.map((e) => e.invoiceNo)).size > 1
);

// Display entries: remaining pcs net of locally staged pieces (the server
// rows don't know them yet), distinct remaining part nos, and the box's
// declared total (lineQty, falling back to remaining+putAway when null).
const cnBoxEntries = computed<CnBoxPickerEntry[]>(() =>
  cnBoxRawEntries.value.map((entry) => {
    const staged = stagedQtyByItem.value;
    let remaining = 0;
    let total = 0;
    const parts = new Set<string>();
    for (const line of entry.lines) {
      total += line.lineQty ?? line.remainingQty + line.putAwayQty;
      const lineRemaining = Math.max(0, line.remainingQty - (staged[line.id] ?? 0));
      remaining += lineRemaining;
      if (lineRemaining > 0 && line.partNo) parts.add(line.partNo);
    }
    return {
      invoiceNo: entry.invoiceNo,
      ctnNo: entry.ctnNo,
      boxSeq: entry.boxSeq,
      totalBoxes: entry.totalBoxes,
      parts,
      remaining,
      total,
    };
  })
);

function openBoxPicker() {
  boxPickerOpen.value = true;
}

function closeBoxPicker() {
  boxPickerOpen.value = false;
}

/** Open the box dialog on a picker row / carton-barcode hit — same state a
 *  carton-QR scan would set (the entry's numbering comes from the same
 *  resolveCnBox rule). */
function openBoxDialogManual(raw: CnBoxEntry<PutAwayExpectedItem>) {
  // Switching boxes keeps the accumulated-but-unstaged work: flush it
  // (shelf-less, old box id) before the dialog re-targets.
  flushBoxPending();
  boxDialog.value = {
    invoiceNo: raw.invoiceNo,
    ctnNo: raw.ctnNo,
    boxSeq: raw.boxSeq,
    totalBoxes: raw.totalBoxes,
  };
  boxDialogLineIds.value = raw.lines.map((l) => l.id);
  boxSelection.value = [];
}

function onBoxPickerSelect(entry: CnBoxPickerEntry) {
  const raw = cnBoxRawEntries.value.find(
    (e) => e.invoiceNo === entry.invoiceNo && e.ctnNo === entry.ctnNo
  );
  if (!raw) return;
  closeBoxPicker();
  openBoxDialogManual(raw);
}

// --- Pending-scan dialog (spec 2026-12-04-cn-putaway-pending-scan-dialog-design.md)
// Scan-products-first: with no shelf scanned yet, a product label stages
// shelf-less and this dialog lists everything scanned but not yet shelved;
// the next shelf scan claims them all onto that shelf in one go (the
// existing selectShelf behavior). Closing keeps the pieces — the batch
// commit still requires a shelf per piece.
const pendingScanDialogOpen = ref(false);

const cnPendingScans = computed(() => scans.value.filter((s) => !s.shelfCode));

// An emptied list (last row removed, or the commit cleared everything)
// closes the dialog by itself.
watch(cnPendingScans, (list) => {
  if (pendingScanDialogOpen.value && list.length === 0) pendingScanDialogOpen.value = false;
});

function removeCnPendingScan(scanId: string) {
  const scan = scans.value.find((s) => s.id === scanId);
  if (!scan) return;
  scans.value = scans.value.filter((s) => s.id !== scanId);
  // Release the piece's label identity so the physical label can be
  // re-scanned — but only when no sibling piece of the same label remains
  // (the identity rides on every split portion).
  // Sibling rule rides the part+lot scoped key (cnSerialGuardKey): other
  // parts/lots legitimately share the same serial value.
  if (
    scan.serialNo &&
    !scans.value.some(
      (s) => cnSerialGuardKey(s, s.lotCode, s.serialNo) === cnSerialGuardKey(scan, scan.lotCode, scan.serialNo)
    )
  ) {
    cnSeenSerialKeys.value.delete(cnSerialGuardKey(scan, scan.lotCode, scan.serialNo));
  }
  if (scan.raw && !scans.value.some((s) => s.raw === scan.raw)) {
    cnSeenRaws.value.delete(scan.raw);
  }
}

/** Re-scan replace (owner 2026-12-15 demo): an uncommitted shelf-less local
 *  pending entry is not "already scanned" — re-scanning its label removes
 *  the stale pending piece(s) and lets the new scan rebuild (last-wins,
 *  same semantics as the pending-list remove). Server-committed identities
 *  (seeded guard, no local pending counterpart) and pieces already staged
 *  onto a shelf stay duplicate-blocked. Returns true when the stale pending
 *  entries were removed and the scan may proceed. */
function releaseCnPendingByIdentity(identity: {
  serial?: string | null;
  raw?: string | null;
  part?: { partNo?: string | null; wclItemNo?: string | null } | null;
  lot?: string | null;
}): boolean {
  const plan = planCnPendingRelease(scans.value, identity);
  if (!plan) return false;
  const removed = new Set(plan.removedIds);
  scans.value = scans.value.filter((s) => !removed.has(s.id));
  // Release the guard-set membership — addCnPieces re-adds it for the
  // rebuilt entry (mirrors removeCnPendingScan's sibling rule).
  if (plan.releaseSerial && identity.serial)
    cnSeenSerialKeys.value.delete(cnSerialGuardKey(identity.part ?? {}, identity.lot, identity.serial));
  if (plan.releaseRaw && identity.raw) cnSeenRaws.value.delete(identity.raw);
  return true;
}

const boxDialogItems = computed(() =>
  items.value.filter((it) => boxDialogLineIds.value.includes(it.id))
);

// Whole-order required qty per part_no — shared by the box dialog lines and
// the pending-scan dialog groups (owner 2026-12-08: show the target, not
// just the staged qty).
const cnRequiredByPart = computed<Record<string, number>>(() => {
  const out: Record<string, number> = {};
  for (const it of items.value) {
    const qty = it.lineQty ?? it.remainingQty + it.putAwayQty;
    out[it.partNo] = (out[it.partNo] ?? 0) + qty;
  }
  return out;
});

// Recommended shelf per part_no (owner 2026-12-11): the expected items each
// carry the backend's suggestedShelfCode; same part across several items
// normally agrees — the distinct " / " join mirrors putAwayGroupSuggestion.
const cnSuggestedByPart = computed<Record<string, string>>(() => {
  const out: Record<string, string> = {};
  for (const it of items.value) {
    if (!it.suggestedShelfCode?.trim()) continue;
    const shelves = (out[it.partNo] ?? "").split(" / ").filter(Boolean);
    if (!shelves.includes(it.suggestedShelfCode.trim())) shelves.push(it.suggestedShelfCode.trim());
    out[it.partNo] = shelves.join(" / ");
  }
  return out;
});

const boxDialogLines = computed(() => {
  // Whole-order required qty per part_no: the operator sees how much of the
  // scanned product the entire order needs, not just this box's line.
  const orderQtyByPart = new Map<string, number>(Object.entries(cnRequiredByPart.value));
  return boxDialogItems.value.map((item) => {
    const staged = scans.value
      .filter((s) => s.receivingInvoiceItemId === item.id)
      .reduce((sum, s) => sum + s.qty, 0);
    return {
      item,
      staged,
      remaining: Math.max(0, item.remainingQty - staged),
      orderQty: orderQtyByPart.get(item.partNo) ?? null,
      // Committed qty (server) — the staged counter resets on batch commit,
      // this keeps "how much was put away" visible (owner 2026-12-08).
      putAway: item.putAwayQty ?? 0,
    };
  });
});

// Pending (accumulated, not yet staged) qty per line item id — drives the
// dialog's per-line pending chip.
const boxPendingByItem = computed<Record<string, number>>(() => {
  const map: Record<string, number> = {};
  for (const entry of boxSelection.value) {
    for (const p of entry.portions) {
      map[p.item.id] = (map[p.item.id] ?? 0) + p.qty;
    }
  }
  return map;
});

// Dialog pending list display rows: one per accumulated label.
const boxPendingDisplay = computed(() =>
  boxSelection.value.map((entry) => {
    const first = entry.portions[0];
    return {
      itemKey: first ? first.item.wclItemNo || first.item.partNo : "",
      partNo: first?.item.partNo ?? "",
      qty: entry.portions.reduce((sum, p) => sum + p.qty, 0),
      dateCode: entry.batch.dateCode,
      lotCode: entry.batch.lotCode,
      coo: entry.batch.coo,
      cow: entry.batch.cow,
      drawingNo: entry.batch.drawingNo,
    };
  })
);

/** Carton QR scanned (page idle or dialog open — both may switch/switch boxes). */
function openBoxDialog(qr: CnBoxQr): boolean {
  // Switching boxes keeps the accumulated-but-unstaged work: flush it
  // (shelf-less, old box id) before the dialog re-targets.
  flushBoxPending();
  // items.value — the CN detail's expected-item rows (order.value is only
  // the header shape in CN mode, no items on it).
  const target = resolveCnBox(qr, items.value);
  if ("error" in target) {
    showToast(
      t(
        target.error === "wrong_order"
          ? "putAway.cn.box.wrongOrder"
          : "putAway.cn.box.notFound",
        target.error === "wrong_order"
          ? { invoiceNo: qr.invoiceNo }
          : { boxSeq: qr.boxSeq, totalBoxes: qr.totalBoxes }
      )
    );
    return false;
  }
  boxDialog.value = {
    invoiceNo: qr.invoiceNo,
    ctnNo: target.ctnNo,
    boxSeq: qr.boxSeq,
    totalBoxes: qr.totalBoxes,
  };
  boxDialogLineIds.value = target.lines.map((l) => l.id);
  boxSelection.value = [];
  return true;
}

/** Shelf scan while the dialog is open: stage EVERY accumulated entry onto
 *  that shelf in one go. The dialog stays open on the same box — the next
 *  item scans accumulate for the following shelf. */
function stageBoxSelection(shelfCode: string): boolean {
  const dialog = boxDialog.value;
  if (!dialog || boxSelection.value.length === 0) return false;
  for (const entry of boxSelection.value) {
    addCnPieces(entry.portions, entry.batch, {
      shelfCode,
      boxId: dialog.ctnNo,
    });
  }
  showToast(
    t("putAway.cn.box.stagedBatch", { count: boxPendingQty.value, shelf: shelfCode })
  );
  boxSelection.value = [];
  return true;
}

/** Remove one accumulated pending entry (dialog list ×). Guards are not
 *  involved — they only move into the seen-sets at stage time. */
function removeBoxPending(index: number) {
  boxSelection.value.splice(index, 1);
}

/** Warn-and-accept batch check (CN): the scanned physical label is the source
 *  of truth (spec 2026-11-22-cn-putaway-box-item-scan-design.md). When the
 *  declaration has a value and the scan differs, the scan still wins — the
 *  operator just gets a warning toast listing the mismatches. */
function warnCnBatchMismatch(
  item: PutAwayExpectedItem,
  batch: { dateCode?: string | null; coo?: string | null; cow?: string | null }
) {
  const diffs: string[] = [];
  const check = (field: string, expected: string | null | undefined, scanned: string | null | undefined) => {
    const e = (expected ?? "").trim();
    const s = (scanned ?? "").trim();
    if (e && s && e.toUpperCase() !== s.toUpperCase()) diffs.push(`${field}: ${e} → ${s}`);
  };
  check("Date code", item.dateCode, batch.dateCode);
  check("COO", item.coo, batch.coo);
  check("COW", item.cow, batch.cow);
  if (diffs.length > 0) showToast(t("putAway.cn.batchMismatchWarn", { details: diffs.join(", ") }));
}

/** Shared box-dialog selection: match the decoded label against the box's
 *  lines (declaration mismatches warn but the scanned values win), dedupe
 *  the serial, and select the line. Returns false on any failure. */
function applyBoxScan(
  parsed: { partNo: string; qty: string | number | undefined; wclItemNo?: string; dateCode?: string; lotCode?: string; coo?: string; cow?: string; drawingNo?: string; serialNo?: string },
  raw?: string
): boolean {
  const qty = typeof parsed.qty === "number" ? parsed.qty : Number(parsed.qty);
  // Set when a shelf-less pending piece of this label was replaced (the
  // "updated" toast below, owner 2026-12-15 demo).
  let replacedPending = false;
  // Net the box's lines against locally staged pieces (the server rows don't
  // know them yet) and match exact-qty-first: when one product sits on
  // several lines, a label whose qty equals one line's remaining goes wholly
  // to that line instead of being split FIFO across the lines (spec
  // 2026-12-04-cn-putaway-box-picker-exact-qty-design.md).
  const staged = stagedQtyByItem.value;
  const boxLines = boxDialogItems.value.map((it) => {
    const s = staged[it.id] ?? 0;
    return s > 0 ? { ...it, remainingQty: Math.max(0, it.remainingQty - s) } : it;
  });
  const portions = findCnPutAwayTargets(
    boxLines,
    parsed.partNo,
    qty,
    parsed.wclItemNo,
    { exactQtyFirst: true }
  );
  if (!portions) {
    showToast(t("errors.scanned_part_does_not_match_item"));
    return false;
  }
  for (const portion of portions) {
    warnCnBatchMismatch(portion.item, parsed);
  }
  const serial = rawCode(parsed.serialNo);
  // Serial guard is part+lot scoped (owner 2026-12-18): the key needs the
  // matched line's part and the label's lot, so it is built only after the
  // portions matched.
  const serialKey = serial ? cnSerialGuardKey(portions[0].item, rawCode(parsed.lotCode), serial) : null;
  // Re-scan replace: a shelf-less pending piece of this label was flushed
  // out of the dialog (close/switch) — rebuild it instead of rejecting
  // (owner 2026-12-15 demo). Server-committed / shelved hits stay rejected.
  if (serialKey && cnSeenSerialKeys.value.has(serialKey)) {
    if (!releaseCnPendingByIdentity({ serial, part: portions[0].item, lot: rawCode(parsed.lotCode) })) {
      showToast(t("adHocPutAway.duplicateSerial", { serialNo: serial }));
      return false;
    }
    replacedPending = true;
  }
  if (raw && cnSeenRaws.value.has(raw)) {
    if (!releaseCnPendingByIdentity({ raw })) {
      showToast(t("putAway.cn.duplicateLabel"));
      return false;
    }
    replacedPending = true;
  }
  boxSelection.value.push({
    portions,
    batch: {
      dateCode: rawCode(parsed.dateCode),
      lotCode: rawCode(parsed.lotCode),
      coo: rawCode(parsed.coo),
      cow: rawCode(parsed.cow),
      drawingNo: rawCode(parsed.drawingNo),
      serialNo: serial,
      raw: raw ?? null,
    },
  });
  if (replacedPending) showToast(t("putAway.cn.pendingUpdated"));
  return true;
}

/** Item-label scan while the dialog is open: decode and select within the
 *  box's lines. This is the ONLY way to select a line — the physical item's
 *  QR supplies the real date code / COO / COW / drawing no (declaration
 *  mismatches warn but the scanned values win). */
async function scanBoxItem(raw: string): Promise<boolean> {
  if (!boxDialog.value) return false;
  scanning.value = true;
  try {
    const parsedResult = await parseRawValue(
      raw,
      order.value?.supplier?.code ?? undefined
    );
    return applyBoxScan(ocrResultToInput(parsedResult.parsed), raw);
  } catch (e) {
    // NCC drawno fallback: the drawno_not_found hard error becomes the
    // actionable parts-name prompt (owner 2026-12-14, secondary route);
    // other errors keep the generic toast.
    if (activateDrawnoFallback(e, raw)) return false;
    showToast(errorMessage(e));
    return false;
  } finally {
    scanning.value = false;
  }
}

// Camera-capture review state (box dialog): the parsed capture opens the
// editable review modal; confirm routes through applyBoxScan.
const boxReview = ref<CnBoxReviewRow | null>(null);
const boxReviewOpen = ref(false);
// The QR-only capture's verbatim raw rides to the dedup guard on confirm;
// an image OCR capture has none.
const boxReviewRaw = ref<string | null>(null);

/** Resolve the parsed label identity to a box line's scan identity
 *  (wclItemNo || partNo) for the review select's prefill: part/wcl keys
 *  first, then the CN carton-number fallback. Null = operator must pick. */
function resolveBoxReviewItemKey(input: {
  partNo?: string;
  wclItemNo?: string;
}): string | null {
  const keys = [input.partNo, input.wclItemNo]
    .filter((v): v is string => !!v)
    .map((v) => normalizePartNo(v));
  if (keys.length > 0) {
    for (const it of boxDialogItems.value) {
      const itemKeys = [it.partNo, it.wclItemNo]
        .filter((v): v is string => !!v)
        .map((v) => normalizePartNo(v));
      if (itemKeys.some((k) => keys.includes(k))) return it.wclItemNo || it.partNo;
    }
  }
  const raw = (input.partNo ?? "").trim().toUpperCase();
  if (raw) {
    const byCtn = boxDialogItems.value.find(
      (it) => (it.ctnNo ?? "").trim().toUpperCase() === raw
    );
    if (byCtn) return byCtn.wclItemNo || byCtn.partNo;
  }
  return null;
}

const boxReviewOptions = computed(() =>
  boxDialogItems.value
    .filter((it) => (it.remainingQty ?? 0) > 0)
    .map((it) => {
      const key = it.wclItemNo || it.partNo;
      return {
        value: key,
        label:
          it.wclItemNo && it.wclItemNo !== it.partNo ? `${key} (${it.partNo})` : key,
      };
    })
);

/** Camera (OCR) capture from inside the box dialog — same decode pipeline as
 *  the page-level CN camera scan (ad-hoc put-away pattern): a QR-only capture
 *  goes to the backend decode authority, an image capture through the local
 *  OCR heuristics; the parsed result opens the review modal and only the
 *  confirm applies it (owner 2026-12-09). */
async function onBoxCameraScan() {
  if (!boxDialog.value || scanning.value) return;
  // NCC drawno fallback active: the capture is the reel's parts-name
  // barcode — learn it, then replay through the hardware-scan flow.
  if (drawnoFallback.active.value) {
    try {
      const capture = await captureLabel();
      if (capture) await handleFallbackScan(captureRawLabelValue(capture));
    } finally {
      scanning.value = false;
    }
    return;
  }
  scanning.value = true;
  let capture: NonNullable<Awaited<ReturnType<typeof captureLabel>>> | null = null;
  try {
    capture = await captureLabel();
    if (!capture) return;
    const barcodes = JSON.parse(capture.barcodes || "[]");
    const isQrOnly =
      barcodes.length === 1 && barcodes[0]?.format === "4" && !capture.imagePath;
    // Match pool: only this box's part numbers.
    const targets = boxDialogItems.value.map((it) => it.partNo).filter(Boolean);
    const result = isQrOnly
      ? await decodeLabel(warehouse, barcodes[0].value, { targets })
      : parseAndIdentify({ text: capture.text, barcodes }, targets);
    if (!result.matched) {
      playScanError();
      showToast(t("adHocPutAway.scanError"));
      return;
    }
    const input = ocrResultToInput(result.parsed);
    const qty = typeof input.qty === "number" ? input.qty : Number(input.qty);
    boxReview.value = {
      itemKey: resolveBoxReviewItemKey(input) ?? "",
      qty: Number.isInteger(qty) && qty > 0 ? qty : null,
      dateCode: input.dateCode ?? "",
      lotCode: input.lotCode ?? "",
      coo: input.coo ?? null,
      cow: input.cow ?? null,
      drawingNo: input.drawingNo ?? null,
      serialNo: input.serialNo ?? null,
    };
    boxReviewRaw.value = isQrOnly ? barcodes[0].value : null;
    boxReviewOpen.value = true;
    playScanSuccess();
  } catch (e) {
    // NCC drawno fallback: the drawno_not_found hard error becomes the
    // actionable parts-name prompt (secondary route); other errors keep
    // the generic toast. The replay raw is the OCR capture's text.
    const raw = capture?.text.trim() || "";
    if (raw && activateDrawnoFallback(e, raw)) return;
    playScanError();
    showToast(errorMessage(e));
  } finally {
    scanning.value = false;
  }
}

/** Review confirm: apply the (possibly corrected) row into the pending
 *  accumulation. The select's value IS the scan identity — passed as BOTH
 *  partNo and wclItemNo so a stale parsed key can never match a wrong line. */
function onBoxReviewApply(row: CnBoxReviewRow) {
  if (!boxDialog.value) return;
  const ok = applyBoxScan(
    {
      partNo: row.itemKey,
      qty: row.qty as number,
      wclItemNo: row.itemKey,
      dateCode: row.dateCode || undefined,
      lotCode: row.lotCode || undefined,
      coo: row.coo ?? undefined,
      cow: row.cow ?? undefined,
      drawingNo: row.drawingNo ?? undefined,
      serialNo: row.serialNo ?? undefined,
    },
    boxReviewRaw.value ?? undefined
  );
  if (ok) {
    playScanSuccess();
    boxReview.value = null;
    boxReviewRaw.value = null;
    boxReviewOpen.value = false;
  } else {
    playScanError();
    // applyBoxScan already toasted the reason (no match / duplicate).
  }
}

/** Manual line entry from the box dialog: pick the line, typed qty (batch
 *  codes optional — no dedup, the operator's typed values are the source of
 *  truth, same fall-through as the scan path backend-side). */
function onBoxManualEntry(payload: { itemId: string; qty: number; dateCode: string; lotCode: string }) {
  const dialog = boxDialog.value;
  if (!dialog) return;
  const item = boxDialogItems.value.find((it) => it.id === payload.itemId);
  if (!item) return;
  if (!Number.isInteger(payload.qty) || payload.qty <= 0) {
    showToast(t("putAway.cn.box.manualQtyInvalid"));
    return;
  }
  const remaining = Math.max(
    0,
    item.remainingQty -
      (stagedQtyByItem.value[item.id] ?? 0) -
      (boxPendingByItem.value[item.id] ?? 0)
  );
  if (payload.qty > remaining) {
    showToast(t("putAway.cn.box.manualQtyTooHigh", { remaining }));
    return;
  }
  boxSelection.value.push({
    portions: [{ item, qty: payload.qty }],
    batch: {
      dateCode: rawCode(payload.dateCode),
      lotCode: rawCode(payload.lotCode),
      coo: null,
      cow: null,
      drawingNo: null,
      serialNo: null,
      raw: null,
    },
  });
  showToast(t("common.scanSuccess"));
}

/** Stage one scanned label's portions onto the locally pending list. */
function addCnPieces(
  portions: { item: PutAwayExpectedItem; qty: number }[],
  batch: { dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null; drawingNo?: string | null; serialNo: string | null; raw?: string | null },
  opts: { shelfCode?: string | null; boxId?: string | null } = {}
) {
  for (const portion of portions) {
    scans.value.push({
      id: `cn-${++cnLocalSeq}`,
      receivingInvoiceItemId: portion.item.id,
      partNo: portion.item.partNo,
      wclItemNo: portion.item.wclItemNo,
      qty: portion.qty,
      dateCode: batch.dateCode,
      lotCode: batch.lotCode,
      coo: batch.coo,
      cow: batch.cow,
      drawingNo: batch.drawingNo ?? null,
      // The label identity (raw / serial) rides on EVERY split portion with
      // identical values — the batch commit groups by equality and writes
      // one put_away_cn_scan_events row per label (the cross-session
      // duplicate guard; spec 2026-12-17-cn-putaway-scan-dedup-design.md).
      // Removing a piece releases the guard only when no sibling still
      // carries it (removeCnPendingScan).
      serialNo: batch.serialNo ?? null,
      raw: batch.raw ?? null,
      // Box-dialog pieces carry the resolved carton number so the created
      // lot's box_id matches the allocation view of the box.
      shelfCode: opts.shelfCode ?? selectedShelf.value,
      boxId: opts.boxId ?? null,
    });
    // Part+lot scoped serial key (owner 2026-12-18): portions of one label
    // share the part, so the key is identical across the loop's adds.
    if (batch.serialNo)
      cnSeenSerialKeys.value.add(cnSerialGuardKey(portion.item, batch.lotCode, batch.serialNo));
    // Owner rule (2026-12-13): raw dedup applies only to serial-bearing
    // labels — a serial-less raw is never added to the guard set.
    if (batch.raw && batch.serialNo) cnSeenRaws.value.add(batch.raw);
  }
}

/**
 * Hardware-scan entry point in CN mode: match the parsed label against the
 * (armed) visible items — part keys or the item's carton number — with the
 * standard COO/COW guard, then stage the piece locally. `raw` (the verbatim
 * scan) enables the whole-carton fallback: when the label match fails but the
 * raw is a carton barcode, every line of that carton is staged at its full
 * remaining qty — shelf-less when no shelf is sticky yet (the next shelf scan
 * claims them, see selectShelf).
 */
async function handleCnItemScan(
  partNo: string,
  wclItemNo: string | undefined,
  qty: number,
  batch: { dateCode: string; lotCode: string; coo: string; cow: string; drawingNo?: string | undefined; serialNo: string | undefined },
  raw?: string
): Promise<boolean> {
  const cartonItems = raw ? matchPutAwayCarton(matchItems.value, raw) : [];
  // Scan-products-first (spec 2026-12-04-cn-putaway-pending-scan-dialog-design.md):
  // no shelf-first gate anymore — with no sticky shelf the piece stages
  // shelf-less (addCnPieces reads selectedShelf) and the pending dialog
  // accumulates it; the next shelf scan claims everything at once.
  const portions = findCnPutAwayTargets(
    armedGroupItems.value,
    partNo,
    qty,
    wclItemNo
  );
  if (!portions) {
    if (cartonItems.length > 0) return handleCnCartonScan(raw!, cartonItems);
    showToast(t("errors.scanned_part_does_not_match_item"));
    return false;
  }
  // Batch mismatch: warn but accept — the scanned label is the source of truth.
  for (const portion of portions) {
    warnCnBatchMismatch(portion.item, batch);
  }
  const serial = rawCode(batch.serialNo);
  // Serial guard is part+lot scoped (owner 2026-12-18): the key needs the
  // matched line's part and the label's lot, so it is built only after the
  // portions matched. rawCode'd lot matches what addCnPieces stores.
  const serialKey = serial ? cnSerialGuardKey(portions[0].item, rawCode(batch.lotCode), serial) : null;
  // Re-scan replace (owner 2026-12-15 demo): a shelf-less pending piece of
  // this label rebuilds instead of rejecting; server-committed / shelved
  // hits stay rejected.
  let replacedPending = false;
  if (serialKey && cnSeenSerialKeys.value.has(serialKey)) {
    if (!releaseCnPendingByIdentity({ serial, part: portions[0].item, lot: rawCode(batch.lotCode) })) {
      showToast(t("adHocPutAway.duplicateSerial", { serialNo: serial }));
      return false;
    }
    replacedPending = true;
  }
  if (raw && cnSeenRaws.value.has(raw)) {
    if (!releaseCnPendingByIdentity({ raw })) {
      showToast(t("putAway.cn.duplicateLabel"));
      return false;
    }
    replacedPending = true;
  }
  addCnPieces(portions, {
    dateCode: rawCode(batch.dateCode),
    lotCode: rawCode(batch.lotCode),
    coo: rawCode(batch.coo),
    cow: rawCode(batch.cow),
    drawingNo: rawCode(batch.drawingNo),
    serialNo: serial,
    raw: raw ?? null,
  });
  showToast(t(replacedPending ? "putAway.cn.pendingUpdated" : "common.scanSuccess"));
  // Shelf-less piece (nothing scanned yet): keep the pending dialog up so
  // the operator sees the accumulation and knows a shelf scan finishes it.
  if (!selectedShelf.value) pendingScanDialogOpen.value = true;
  const hitGroup = groups.value.find((g) =>
    g.items.some((i) => i.id === portions[0].item.id)
  );
  // CN pieces stage locally (no reload), so scroll to the hit group here
  // instead of relying on load() to consume scrollTargetGroupKey.
  if (hitGroup) {
    expandedItems.value = new Set(expandedItems.value).add(hitGroup.key);
    await nextTick();
    scrollToItem({ itemId: hitGroup.key });
  }
  return true;
}

/** Stage every line of a scanned supplier carton locally (full remaining qty
 *  each, batch fields from the receiving declaration). Pieces may be
 *  shelf-less — the next shelf scan claims them (selectShelf); when
 *  shelf-less the pending-scan dialog opens so the accumulation is visible. */
function handleCnCartonScan(raw: string, cartonItems: PutAwayExpectedItem[]): boolean {
  // cnSeenRaws carries the SERVER-committed carton raws (seeded from
  // put_away_cn_scan_events on load) — cartonScannedRaws alone resets on
  // page exit, so a carton committed in an earlier session re-staged
  // silently (owner 2026-12-08: 出返 home 再入再掃冇 warning).
  if (cartonScannedRaws.has(raw) || cnSeenRaws.value.has(raw)) {
    // Re-scan replace (owner 2026-12-15 demo): flushed shelf-less carton
    // pieces rebuild instead of rejecting; a carton with no shelf-less
    // pending pieces left is committed/shelved → stays rejected.
    if (!releaseCnPendingByIdentity({ raw })) {
      showToast(t("putAway.carton.duplicate", { carton: raw }));
      return false;
    }
    cartonScannedRaws.delete(raw);
  }
  let qty = 0;
  for (const item of cartonItems) {
    addCnPieces([{ item, qty: item.remainingQty ?? 0 }], {
      dateCode: rawCode(item.dateCode),
      lotCode: rawCode(item.lotCode),
      coo: rawCode(item.coo),
      cow: rawCode(item.cow),
      serialNo: null,
      raw,
    });
    qty += item.remainingQty ?? 0;
  }
  cartonScannedRaws.add(raw);
  showToast(t("putAway.carton.recorded", { carton: raw, count: cartonItems.length, qty }));
  if (!selectedShelf.value) pendingScanDialogOpen.value = true;
  const hitGroup = groups.value.find((g) =>
    g.items.some((i) => i.id === cartonItems[0].id)
  );
  if (hitGroup) {
    expandedItems.value = new Set(expandedItems.value).add(hitGroup.key);
    nextTick().then(() => scrollToItem({ itemId: hitGroup.key }));
  }
  return true;
}

const cnPendingQty = computed(() =>
  scans.value.reduce((sum, s) => sum + s.qty, 0)
);

// Batch-confirm the locally staged CN pieces: one backend tx (per-item
// put_away_qty updates + on-hand lot upserts + PUT_AWAY ledger rows); the
// task completes when every item is fully put away.
async function commitCn() {
  if (!cnMode.value || !taskId || committingAll.value || scans.value.length === 0) return;
  // Carton-staged pieces may still lack a shelf — scan one first (selectShelf
  // claims them); the backend requires a shelf per piece.
  if (scans.value.some((s) => !s.shelfCode)) {
    showToast(t("putAway.cn.shelfRequired"));
    return;
  }
  const confirmed = window.confirm(
    t("putAway.cn.commitPrompt", { count: cnPendingQty.value })
  );
  if (!confirmed) return;
  committingAll.value = true;
  error.value = null;
  try {
    // The staged batch fields ride along — the scanned physical label is the
    // lot's source of truth backend-side (declaration fallback when absent).
    // raw/serialNo are the label identity: the commit writes one
    // put_away_cn_scan_events row per label and rejects a repeat with 409
    // label_already_scanned (spec 2026-12-17-cn-putaway-scan-dedup-design.md).
    const itemsPayload: CnPutAwayCompleteItem[] = scans.value.map((s) => ({
      itemId: s.receivingInvoiceItemId!,
      qty: s.qty,
      shelfCode: s.shelfCode!,
      boxId: s.boxId,
      dateCode: s.dateCode,
      lotCode: s.lotCode,
      coo: s.coo,
      cow: s.cow,
      drawingNo: s.drawingNo ?? null,
      raw: s.raw ?? null,
      serialNo: s.serialNo ?? null,
    }));
    const result = await warehouse.completeCnPutAwayTask(taskId, itemsPayload);
    showToast(
      result.taskCompleted
        ? t("putAway.cn.taskDone")
        : t("putAway.cn.commitDone", { count: cnPendingQty.value })
    );
    // The committed identities now live server-side — keep the session sets
    // (load() reseeds them from scannedLabels anyway) so a re-scan of a
    // just-committed label is rejected at scan time.
    scans.value = [];
    // The batch confirm consumed the staged pieces' shelves — the sticky
    // shelf's job is done too (owner 2026-12-23); the next scan re-selects.
    settleStickyShelf(selectedShelf, true);
    await load();
  } catch (e) {
    // Brand required_fields (spec 2026-12-17-brand-required-fields): the
    // commit's structured 409 opens the supplement dialog — the failed tx
    // wrote nothing, so re-committing the same staged batch with the filled
    // values is safe. The dialog overrides EVERY staged piece's batch
    // fields (the missing set is brand-wide).
    const body = (e as { body?: { message?: string; requiredFields?: unknown } }).body;
    if (body?.message === "missing_required_fields" && Array.isArray(body.requiredFields)) {
      cnMissingFields.value = body.requiredFields as string[];
      return;
    }
    showToast(errorMessage(e));
  } finally {
    committingAll.value = false;
  }
}

const cnMissingFields = ref<string[] | null>(null);

async function onCnMissingFieldsConfirm(values: { dateCode: string; coo: string; cow: string; lotCode: string }) {
  cnMissingFields.value = null;
  // Stamp the values onto every staged piece that lacks them, then retry.
  for (const s of scans.value) {
    if (!s.dateCode && values.dateCode) s.dateCode = values.dateCode;
    if (!s.lotCode && values.lotCode) s.lotCode = values.lotCode;
    if (!s.coo && values.coo) s.coo = values.coo;
    if (!s.cow && values.cow) s.cow = values.cow;
  }
  await commitCn();
}

// Commit pending scans onto a shelf (all of them, or the given scanIds for
// the pending list's per-row "Add to shelf") — one tx backend-side.
async function commitPendingToShelf(code: string, scanIds?: string[]): Promise<boolean> {
  if (committingAll.value) return false;
  committingAll.value = true;
  error.value = null;
  try {
    const result = await warehouse.commitPutAwayToShelf(orderId, code, scanIds);
    if (result.count === 0) {
      showToast(t("putAway.pendingPanel.commitEmpty"));
    } else {
      showToast(t("putAway.pendingPanel.commitDone", { count: result.qty, shelf: code }));
    }
    await load();
    return true;
  } catch (e) {
    showToast(errorMessage(e));
    return false;
  } finally {
    committingAll.value = false;
  }
}

async function addPendingToShelf(scanId: string) {
  if (!selectedShelf.value) return;
  addingScan.value[scanId] = true;
  error.value = null;
  try {
    await warehouse.commitPutAwayToShelf(orderId, selectedShelf.value, [scanId]);
    // The pending piece committed onto the sticky shelf — clear it
    // (owner 2026-12-23).
    settleStickyShelf(selectedShelf, true);
    showToast(t("common.scanSuccess"));
    await load();
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    addingScan.value[scanId] = false;
  }
}

// Tapping the armed group's button disarms; tapping another group re-arms.
function toggleArmScan(group: PutAwayItemGroup) {
  armedItemId.value = armedItemId.value === group.key ? null : group.key;
}

// Hard-delete a pending scan (mis-scan correction).
async function removeScanHandler(scanId: string) {
  // CN: the piece is local-only — dropping it needs no server round-trip.
  if (cnMode.value) {
    scans.value = scans.value.filter((s) => s.id !== scanId);
    return;
  }
  removingScan.value[scanId] = true;
  error.value = null;
  try {
    await warehouse.removePutAwayScannedPiece(scanId);
    await load();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    removingScan.value[scanId] = false;
  }
}

// Reverse a committed scan — the stock leaves the shelf (lot + ledger
// reversal backend-side). Confirmed because it moves real stock; the backend
// rejects with 409 lot_has_pick_allocations when the lot feeds pick
// allocations.
async function removeScanFromShelfHandler(scan: PutAwayScan) {
  // CN: the piece has not been posted yet — just drop it from the local list.
  if (cnMode.value) {
    scans.value = scans.value.filter((s) => s.id !== scan.id);
    return;
  }
  if (!scan.boxId) return;
  const confirmed = window.confirm(
    t("putAway.lotsPanel.removeFromShelfConfirm", {
      qty: scan.qty,
      shelf: scan.shelfCode ?? "",
    })
  );
  if (!confirmed) return;
  removingScan.value[scan.id] = true;
  error.value = null;
  try {
    await warehouse.removePutAwayScanFromShelf(scan.id, scan.boxId);
    showToast(
      t("putAway.lotsPanel.removedFromShelf", {
        qty: scan.qty,
        shelf: scan.shelfCode ?? "",
      })
    );
    await load();
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    removingScan.value[scan.id] = false;
  }
}

useVisibleReload(load);

// CN task detail → the ReceivingOrderDetail-shaped header aggregate the page
// renders from (CN orders have no supplier/invoices/arrival stamps).
function cnOrderFromTaskDetail(detail: PutAwayTaskDetail): ReceivingOrderDetail {
  return {
    id: detail.order.id,
    batchNo: detail.order.batchNo,
    status: detail.order.status,
    deliveryDate: detail.taskOrderDeliveryDate ?? null,
    dateCode: detail.taskOrderDateCode ?? null,
    orgId: 0,
    arrivedAt: null,
    arrivedBy: null,
    createdDate: detail.task.createdDate,
    lastUpdateDate: detail.task.createdDate,
    supplier: null,
    invoices: [],
  };
}

async function load() {
  // Never flip pending back to true on a reload: that unmounts the panel and
  // throws the operator's scroll position away after a scan removal.
  error.value = null;
  try {
    // Resolve the config before picking the source — direct navigation
    // (QR scan-to-open, refresh) can outrun the layout's config fetch, and
    // reading in CN mode with the flag still false hits the standard API.
    await loadFlowSteps();
    if (cnMode.value) {
      // CN put-away is task-scoped — arriving without ?task= has no detail
      // to read (the list rows always carry it).
      if (!taskId) {
        error.value = t("putAway.cn.noTask");
        return;
      }
      const [detail, shelvesData] = await Promise.all([
        warehouse.getCnPutAwayTaskDetail(taskId),
        warehouse.getShelves(),
      ]);
      order.value = cnOrderFromTaskDetail(detail);
      cnInvoiceNos.value = detail.taskOrderInvoiceNos ?? null;
      items.value = detail.items;
      shelves.value = shelvesData;
      // CN: the locally staged pieces stay in scans[] — never overwritten
      // by the server read (the CN aggregate has no scans section).
      // Seed the duplicate-scan sets from the committed label identities
      // (spec 2026-12-17-cn-putaway-scan-dedup-design.md) so a label put
      // away in an earlier session is rejected at scan time. Union with the
      // existing sets — pieces staged but not yet committed keep their
      // guard across reloads.
      for (const l of detail.cnScannedLabels ?? []) {
        // Part+lot scoped key — the seeded label carries part_no + lot_code
        // (owner 2026-12-18): same serial on a different part/lot stays
        // scannable.
        if (l.serialNo) cnSeenSerialKeys.value.add(cnSerialGuardKey(l, l.lotCode, l.serialNo));
        // Owner rule (2026-12-13): only serial-bearing committed raws seed
        // the guard — serial-less raws (OKAYA / carton labels) are exempt.
        if (l.raw && l.serialNo) cnSeenRaws.value.add(l.raw);
      }
    } else {
      const [orderData, detail, shelvesData] = await Promise.all([
        warehouse.getReceivingOrder(orderId),
        taskId
          ? warehouse.getPutAwayTaskDetail(taskId)
          : warehouse.getPutAwayDetail(orderId),
        warehouse.getShelves(),
      ]);
      order.value = orderData;
      items.value = detail.items;
      shelves.value = shelvesData;
      scans.value = detail.scans;
      outdatedWarningCount.value = detail.outdatedWarningCount;
    }

    // Auto-disarm when the armed group is fully put away (nothing remaining,
    // nothing staged) — done groups no longer accept scans.
    const armedGroup = groups.value.find((g) => g.key === armedItemId.value);
    if (
      armedItemId.value &&
      (!armedGroup ||
        (armedGroup.remainingQty <= 0 && armedGroup.stagedQty === 0))
    ) {
      armedItemId.value = null;
    }
    // Prune the skip-scan selection the same way: drop checked groups that
    // disappeared or are now done.
    if (selectedKeys.value.size > 0) {
      const pruned = new Set(
        [...selectedKeys.value].filter((key) => {
          const g = groups.value.find((gr) => gr.key === key);
          return g && !(g.remainingQty <= 0 && g.stagedQty === 0);
        })
      );
      if (pruned.size !== selectedKeys.value.size) selectedKeys.value = pruned;
    }
  } catch (e) {
    error.value = errorMessage(e);
    scrollTargetGroupKey.value = null;
  } finally {
    pending.value = false;
  }

  // Scroll to the just-scanned group after the reload (scrollTargetGroupKey
  // is only set by the scan paths; removals leave it null and keep the
  // operator's current scroll position).
  if (scrollTargetGroupKey.value) {
    const targetKey = scrollTargetGroupKey.value;
    scrollTargetGroupKey.value = null;
    // Expand the group so the just-recorded scan row is visible at the
    // scroll target (it renders inside the card's expanded block).
    expandedItems.value = new Set(expandedItems.value).add(targetKey);
    await nextTick();
    scrollToItem({ itemId: targetKey });
  }
}

async function openScan(group: PutAwayItemGroup) {
  // NCC drawno fallback active: the capture is the reel's parts-name
  // barcode — learn it, then replay the original label through the normal
  // hardware-scan flow (gun-path parity).
  if (drawnoFallback.active.value) {
    try {
      const capture = await captureLabel();
      if (capture) await handleFallbackScan(captureRawLabelValue(capture));
    } finally {
      scanning.value = false;
    }
    return;
  }
  error.value = null;
  scrollTargetGroupKey.value = group.key;
  scanItem.value = group.items[0];
  scanGroup.value = group;
  scanning.value = true;
  // The scanned raw (QR value / OCR text) — the NCC drawno fallback catch
  // keeps it as the replay raw when the decode hard-fails drawno_not_found.
  let captureRaw = "";
  // CN: no per-scan server write and no OCR review modal — parse the label,
  // match it (part keys or carton number), and stage the piece locally,
  // exactly like a CN hardware scan (ad-hoc put-away camera pattern).
  if (cnMode.value) {
    try {
      if (!selectedShelf.value) {
        showToast(t("putAway.cn.shelfRequired"));
        scrollTargetGroupKey.value = null;
        return;
      }
      const capture = await captureLabel();
      if (!capture) {
        scrollTargetGroupKey.value = null;
        return;
      }
      const barcodes = JSON.parse(capture.barcodes || "[]");
      const isQrOnly =
        barcodes.length === 1 && barcodes[0]?.format === "4" && !capture.imagePath;
      captureRaw = isQrOnly ? barcodes[0].value : capture.text.trim();
      const result = isQrOnly
        ? await decodeLabel(warehouse, barcodes[0].value, { targets: [group.partNo] })
        : parseAndIdentify({ text: capture.text, barcodes }, [group.partNo]);
      if (!result.matched) {
        playScanError();
        showToast(t("adHocPutAway.scanError"));
        scrollTargetGroupKey.value = null;
        return;
      }
      const qty = result.parsed.qty ?? 1;
      // QR-only capture: the barcode value is the verbatim raw; an image OCR
      // capture has no raw (serial fallback still applies).
      const scanRaw = isQrOnly ? barcodes[0].value : undefined;
      const ok = await handleCnItemScan(
        result.parsed.itemId ?? "",
        result.parsed.wclItemNo,
        qty,
        {
          dateCode: result.parsed.dateCode ?? "",
          lotCode: result.parsed.lotCode ?? "",
          coo: result.parsed.coo ?? "",
          cow: result.parsed.cow ?? "",
          drawingNo: result.parsed.drawingNo,
          serialNo: result.parsed.serialNo,
        },
        scanRaw
      );
      if (!ok) {
        playScanError();
        scrollTargetGroupKey.value = null;
        return;
      }
      playScanSuccess();
    } catch (e) {
      scrollTargetGroupKey.value = null;
      // NCC drawno fallback: the drawno_not_found hard error becomes the
      // actionable parts-name prompt (secondary route); other errors keep
      // the generic toast.
      if (captureRaw && activateDrawnoFallback(e, captureRaw)) return;
      playScanError();
      showToast(errorMessage(e));
    } finally {
      scanning.value = false;
    }
    return;
  }
  try {
    const capture = await captureLabel();
    if (!capture) {
      scrollTargetGroupKey.value = null;
      return;
    }
    captureRaw = capture.text.trim();
    // A label whose items table lists several parts parses into 2+ rows
    // (matched against all visible items — carton labels mix parts): open the
    // multi-item table so the operator can edit every row.
    const multiRows = extractMultiItemRows(capture.text, visiblePartNos.value);
    if (multiRows.length >= 2) {
      multiReview.value = {
        rows: multiRows.map((r) => ({ partNo: r.partNo, qty: r.qty ?? null })),
      };
      multiResults.value = null;
      multiOpen.value = true;
      playScanSuccess();
      return;
    }
    // Single record: always pop the confirm form (confirmSingleMatch). The
    // match pool is all visible items so the operator can correct a misread
    // part number to any line on the order in the review form.
    const result = await processCapture(capture, {
      task: "put-away",
      receivingOrderId: orderId,
      receivingItem: group.items[0],
      putAwayItems: visibleItems.value,
      targets: group.partNo ? [group.partNo] : [],
      confirmSingleMatch: true,
      shelfCode: selectedShelf.value,
    });
    if (result.status === "review") {
      playScanSuccess();
      review.value = result;
      reviewOpen.value = true;
    } else {
      scrollTargetGroupKey.value = null;
      if (result.status === "error") {
        playScanError();
        showToast(result.message);
      } else {
        playScanSuccess();
      }
    }
  } catch (e) {
    scrollTargetGroupKey.value = null;
    // NCC drawno fallback: the drawno_not_found hard error becomes the
    // actionable parts-name prompt (secondary route); other errors keep
    // the generic toast.
    if (captureRaw && activateDrawnoFallback(e, captureRaw)) return;
    playScanError();
    showToast(errorMessage(e));
  } finally {
    scanning.value = false;
  }
}

/**
 * Multi-item apply: record one put-away scan per row, sequentially so the
 * per-row guards report cleanly. Rows that already succeeded stay locked;
 * the modal closes when every row is applied.
 */
async function onApplyMulti(entries: { row: ScanMultiRow; index: number }[]) {
  if (multiApplying.value) return;
  multiApplying.value = true;
  try {
    const results: ScanMultiRowResult[] = [];
    let anyOk = false;
    for (const { row, index } of entries) {
      const qty = row.qty ?? 0;
      const portions = findPutAwayTargets(visibleItems.value, row.partNo, qty);
      if (!portions) {
        results.push({
          index,
          ok: false,
          message: t("errors.scanned_part_does_not_match_item"),
        });
        continue;
      }
      try {
        for (const portion of portions) {
          await warehouse.recordPutAwayScan(orderId, portion.item.id, portion.qty, null, null, null, null, selectedShelf.value);
        }
        results.push({ index, ok: true });
        anyOk = true;
      } catch (e) {
        results.push({ index, ok: false, message: errorMessage(e) });
      }
    }
    // Merge with earlier results (replacing by index) so locked rows stay marked.
    const merged = new Map<number, ScanMultiRowResult>();
    for (const r of multiResults.value ?? []) merged.set(r.index, r);
    for (const r of results) merged.set(r.index, r);
    multiResults.value = [...merged.values()];
    if (anyOk) await load();
    if (multiResults.value.every((r) => r.ok)) {
      multiOpen.value = false;
      multiReview.value = null;
      multiResults.value = null;
      // Every row committed onto the sticky shelf — clear it
      // (owner 2026-12-23); a partial run keeps it for the failed rows' retry.
      settleStickyShelf(selectedShelf, true);
      showToast(t("common.scanSuccess"));
    }
  } finally {
    multiApplying.value = false;
  }
}

function onMultiClosed(v: boolean) {
  multiOpen.value = v;
  if (!v) {
    multiReview.value = null;
    multiResults.value = null;
  }
}

/** A removed row shifts later row indices — keep stored results aligned. */
function onMultiRowRemoved(index: number) {
  multiResults.value = (multiResults.value ?? [])
    .filter((r) => r.index !== index)
    .map((r) => (r.index > index ? { ...r, index: r.index - 1 } : r));
}

async function onRetake() {
  reviewOpen.value = false;
  const group = scanGroup.value;
  if (!group) {
    error.value = errorMessage(new I18nError("no_scan_item_to_retake"));
    return;
  }
  await openScan(group);
}
</script>

<style scoped>
.detail-search {
  margin-bottom: 0.5rem;
}

.detail-search__input {
  width: 100%;
  box-sizing: border-box;
  padding: 0.5rem 0.75rem;
  font-size: 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
}

.detail-search__toggle {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin-top: 0.4rem;
  font-size: 0.85rem;
  color: var(--text-secondary, var(--text));
  cursor: pointer;
  user-select: none;
}

.shelf-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--primary);
  border-radius: var(--radius);
  background: var(--surface);
  font-weight: 600;
}

.shelf-banner__clear {
  background: transparent;
  border: none;
  font-size: 1.25rem;
  line-height: 1;
  color: var(--muted);
  cursor: pointer;
}

/* NCC drawno fallback: amber — an actionable mode, not an error state
   (ad-hoc put-away / picking unified parity). */
.drawno-fallback-banner {
  background: #fef3c7;
  border-color: #fcd34d;
  color: #92400e;
}

.cn-toolbar {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 0.5rem;
}

.cn-commit {
  position: sticky;
  bottom: 0;
  margin-top: 1rem;
  padding: 0.75rem 0;
  background: var(--bg);
}

.cn-commit .btn {
  width: 100%;
  padding: 0.75rem;
  font-size: 1rem;
  font-weight: 600;
}

.cn-commit .btn--primary {
  background: var(--primary);
  color: #fff;
  border: none;
  border-radius: var(--radius);
}

.cn-commit .btn:disabled {
  opacity: 0.5;
}
</style>
