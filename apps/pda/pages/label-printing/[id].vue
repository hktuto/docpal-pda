<template>
  <div class="label-printing-detail-page">
    <EmptyState v-if="pending">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else-if="order">
      <div class="order-header">
        <div class="order-header__title-row">
          <h2 class="order-header__title">{{ order.orderNo }}</h2>
          <span class="badge" :class="badgeClass(order.status)">
            {{ statusLabel.picking(order.status) }}
          </span>
        </div>
        <DetailRow :label="$t('picking.detail.customer')" :value="order.customerCode" />
        <DetailRow
          :label="$t('labelPrinting.totals')"
          :value="$t('labelPrinting.boxesItems', { boxes: order.boxes.length, items: order.items.length })"
        />
      </div>

      <!-- Inline apply mode (spec 2026-11-28-labeling-apply-verify; owner
           decision 2026-12-17 — explicit four-step loop: scan the product
           reel → print ONE label → paste it → scan the pasted label to
           verify; printing never auto-verifies). -->
      <div v-if="inlineMode && matches.length > 0" class="inline-section">
        <p class="info-line">{{ $t('labelPrinting.inline.hint') }}</p>
        <ul class="inline-list">
          <li
            v-for="pkg in inlinePackages"
            :key="pkg.packageId"
            :class="{
              'inline-list__row--done': inlineRowState(pkg) === 'done',
              'inline-list__row--unverified': inlineRowState(pkg) === 'unverified',
            }"
          >
            <span class="inline-list__part">{{ pkg.partNo }}</span>
            <span class="inline-list__meta">
              <template v-if="inlineRowState(pkg) === 'unverified'">{{ $t('labelPrinting.inline.awaitVerify') }}</template>
              <template v-else>{{ $t('labelPrinting.inline.progressVerified', { done: pkg.verified, total: pkg.total, qty: pkg.qtyPerLabel }) }}</template>
            </span>
            <button
              type="button"
              class="btn btn--small"
              :disabled="inlineRowState(pkg) === 'done' || inlineRowState(pkg) === 'unverified' || printing"
              @click="printInline(pkg.packageId)"
            >
              {{ $t('labelPrinting.inline.printOne') }}
            </button>
          </li>
        </ul>
        <p v-if="allInlineVerified" class="info-line">{{ $t('labelPrinting.inline.done') }}</p>
      </div>
      <template v-else>
        <p v-if="matches.length === 0" class="info-line">{{ $t('labelPrinting.noLongerMatch') }}</p>
        <template v-else>
          <LabelPrintRulesPanel ref="panel" :order="order" :matches="matches" />
          <div class="print-all-row">
            <button class="btn" :disabled="panel?.printingAll || panel?.allPrinted" @click="panel?.printAll()">
              <template v-if="panel?.printingAll"><InlineSpinner /> {{ $t('picking.printLabels.printing') }}</template>
              <template v-else>{{ $t('picking.printLabels.printAll') }}</template>
            </button>
          </div>
        </template>
      </template>

      <footer class="label-printing-footer">
        <button class="btn label-printing-footer__finish" :disabled="finishing" @click="finish">
          <template v-if="finishing"><InlineSpinner /> {{ $t('actions.finishing') }}</template>
          <template v-else>{{ $t('labelPrinting.finish') }}</template>
        </button>
      </footer>
    </template>
  </div>
</template>

<script setup lang="ts">
// Label-printing detail (spec 2026-11-02): the order's live label-print-rule
// matches with the shared print panel, plus the explicit Finish printing
// action that moves the order on to the labeling stage.
import EmptyState from "~/components/EmptyState.vue";
import DetailRow from "~/components/DetailRow.vue";
import InlineSpinner from "~/components/InlineSpinner.vue";
import LabelPrintRulesPanel from "~/components/picking/LabelPrintRulesPanel.vue";
import { badgeClass } from "~/composables/useStatusBadge";
import { finishLabelPrintingOrAlreadyDone, buildInlinePackages, pickInlineScanTarget, inlineRowState, isInlineVerifyNotALabel, isInlineVerifyAlreadyApplied } from "~/utils/labeling";
import { decodeLabel } from "~/utils/labelDecode";
import { normalizePartNo } from "~/utils/text";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import type { LabelPrintRuleMatch, LabelingApplyEntry, PickingOrderDetail } from "~/services/types";

definePageMeta({ title: "meta.labelPrintingDetail" });

const route = useRoute();
const orderId = route.params.id as string;
const { t } = useI18n();
const statusLabel = useStatusLabel();
const errorMessage = useErrorMessage();
const { showToast } = useToast();
const warehouse = useWarehouse();

useHead({ title: t("labelPrinting.title") });

const pending = ref(true);
const error = ref<string | null>(null);
const order = ref<PickingOrderDetail | null>(null);
const matches = ref<LabelPrintRuleMatch[]>([]);
const finishing = ref(false);
const panel = ref<InstanceType<typeof LabelPrintRulesPanel> | null>(null);

// Inline apply mode (spec 2026-11-28-labeling-apply-verify): flow config
// labelingApplyMode = "inline" — per-reel loop; each print = ONE label +
// its apply record. Scanning a product reel triggers the next label print.
const { labelingApplyMode } = useFlowSteps();
const inlineMode = computed(() => labelingApplyMode.value === "inline");
const applyLabels = ref<LabelingApplyEntry[]>([]);
const printing = ref(false);
const verifying = ref(false);

// Unprinted packages seed one pending row each — label_prints is empty
// until the first print, so the apply-list alone would leave the page with
// no rows and the scan handler with no target (owner 2026-12-15 demo).
// Apply records win where they exist (utils/labeling.ts).
// Order-level packages (orderScanRecord — aggregate reel scans,
// picking_item_id NULL) never appear under items[], so they seed rows here
// too (owner 2026-12-15 demo follow-up); partNo = scanned identity, falling
// back to the row's resolved part.
const inlinePackages = computed(() => {
  const itemPackages = (order.value?.items ?? []).flatMap((i) =>
    (i.packages ?? []).map((p) => ({
      id: p.id, qty: p.qty, partNo: i.partNo,
      wclItemNo: i.wclItemNo,
      scannedPartNo: p.scannedPartNo, scannedWclItemNo: p.scannedWclItemNo,
    }))
  );
  const orderPackages = (order.value?.orderScanRecord ?? []).map((p) => ({
    id: p.id,
    qty: p.qty,
    partNo: p.scannedPartNo ?? p.partNo ?? "",
    scannedPartNo: p.scannedPartNo,
    scannedWclItemNo: p.scannedWclItemNo,
  }));
  return buildInlinePackages(itemPackages, applyLabels.value, orderPackages);
});
const allInlineVerified = computed(() => inlinePackages.value.length > 0 && inlinePackages.value.every((p) => inlineRowState(p) === "done"));

async function loadApplyList() {
  try {
    applyLabels.value = (await warehouse.getLabelingApplyList(orderId)).labels;
  } catch {
    applyLabels.value = [];
  }
}

async function printInline(packageId: string) {
  if (printing.value) return;
  printing.value = true;
  try {
    const itemRule = matches.value.find((m) => m.labelType === "item" && m.labelSource === "internal");
    if (!itemRule) return;
    const r = await warehouse.printPickingLabel(orderId, itemRule.ruleId, undefined, packageId);
    showToast(t("labelPrinting.inline.printed", { count: r.labelCount }));
    await loadApplyList();
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    printing.value = false;
  }
}

// Scan discrimination (owner decision 2026-12-17 — explicit verify step):
// the raw is FIRST tried as a printed-label verify (the printed QR must be
// scanned back after pasting; the backend's exact raw match is cheap and
// rejects product reel raws with 409 label_not_printed). A hit marks the
// label verified (package granularity); anything else falls through to the
// product path: decode part identity → print the matching pending package
// (owner 2026-12-16 scan-to-part matching).
useHardwareScanner({
  enabled: () => inlineMode.value && !finishing.value && !printing.value && !verifying.value,
  onScan: async (raw) => {
    // 1. Label-verify attempt (printed labels verify before anything else).
    try {
      verifying.value = true;
      const r = await warehouse.verifyLabelingLabel(orderId, raw);
      showToast(t(r.packageVerified ? "labeling.apply.packageDone" : "labelPrinting.inline.verifiedOne"));
      await loadApplyList();
      return;
    } catch (e) {
      if (isInlineVerifyAlreadyApplied(e)) {
        showToast(t("labelPrinting.inline.alreadyVerified"));
        return;
      }
      if (!isInlineVerifyNotALabel(e)) {
        // A real verify failure (mismatch / network) — never print on top of it.
        showToast(errorMessage(e));
        return;
      }
      // Not a printed label → product identity path below.
    } finally {
      verifying.value = false;
    }
    const pendingRows = inlinePackages.value.filter((p) => p.printed < p.total);
    if (!pendingRows.length) return;
    let scannedKey: string | null = null;
    try {
      const r = await decodeLabel(warehouse, raw, {
        targets: pendingRows.map((p) => p.partNo).filter(Boolean),
      });
      scannedKey = normalizePartNo(r.parsed.wclItemNo ?? r.parsed.itemId ?? "") || null;
    } catch {
      // Decode hard errors (network / actionable rejections) → no part
      // identity → legacy FIFO fallback below.
      scannedKey = null;
    }
    if (scannedKey) {
      const { target, reason } = pickInlineScanTarget(pendingRows, scannedKey);
      if (reason === "no-match" || !target) {
        showToast(t("labelPrinting.inline.scanNotPending"));
        return;
      }
      await printInline(target.packageId);
      return;
    }
    showToast(t("labelPrinting.inline.scanUndecoded"));
    await printInline(pendingRows[0].packageId);
  },
});

async function load() {
  pending.value = true;
  error.value = null;
  try {
    const detail = await warehouse.getPickingOrder(orderId);
    // Another operator already cleared the stage (or an admin override did):
    // the order is gone from the queue — bounce back to the list. Old
    // backends omit the field (undefined) and stay.
    if (detail.labelPrintingPending === false) {
      showToast(t("labelPrinting.alreadyDone"));
      await navigateTo("/label-printing");
      return;
    }
    order.value = detail;
    // Live rule re-evaluation (rules may have been edited since finish);
    // a fetch failure leaves the print list empty — the finish action stays.
    try {
      matches.value = await warehouse.getPickingLabelPrintRules(orderId);
    } catch (e) {
      matches.value = [];
      showToast(errorMessage(e));
    }
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    pending.value = false;
  }
}

async function finish() {
  if (finishing.value) return;
  // Inline verify gate (owner decision 2026-12-17): printed-but-unverified
  // labels must be scanned first — the backend 409s inline_verify_incomplete
  // too, this preempts the round trip.
  const unverified = inlinePackages.value.filter((p) => p.verified < p.printed).length;
  if (inlineMode.value && unverified > 0) {
    showToast(t("labelPrinting.inline.verifyIncomplete", { count: unverified }));
    return;
  }
  if (!window.confirm(t("labelPrinting.confirmFinish", { orderNo: order.value?.orderNo ?? "" }))) return;
  finishing.value = true;
  try {
    const { outcome, result } = await finishLabelPrintingOrAlreadyDone(warehouse, orderId);
    // 409 label_printing_not_pending → already done elsewhere; treat as done.
    showToast(t(outcome === "finished" ? "labelPrinting.finished" : "labelPrinting.alreadyDone"));
    // The order moves on to the labeling queue when the labeling step is on.
    await navigateTo(result?.labelingPending ? `/labeling/${orderId}` : "/label-printing");
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    finishing.value = false;
  }
}

useVisibleReload(load, ["/label-printing-orders", "/picking-orders"]);
</script>

<style scoped>
/* Clearance so the fixed footer never covers the print list. */
.label-printing-detail-page {
  padding-bottom: 4.5rem;
}

.order-header {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem;
  margin-bottom: 1rem;
}

.order-header__title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.5rem;
}

.order-header__title {
  margin: 0;
  font-size: 1.125rem;
  min-width: 0;
  overflow-wrap: anywhere;
}

.info-line {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  color: var(--muted);
  font-size: 0.875rem;
  padding: 0.75rem 1rem;
}

.print-all-row {
  display: flex;
  justify-content: flex-end;
  margin-top: 0.75rem;
}

.label-printing-footer {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  display: flex;
  justify-content: flex-end;
  padding: 0.75rem 1rem;
  background: var(--bg, #f3f4f6);
  border-top: 1px solid var(--muted-light, #e5e7eb);
  z-index: 50;
}

.label-printing-footer__finish {
  min-width: 10rem;
}

.inline-list__row--unverified .inline-list__meta {
  color: var(--warning, #b45309);
  font-weight: 600;
}
</style>
