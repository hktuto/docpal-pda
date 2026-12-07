<template>
  <div class="picking-detail-page">
    <EmptyState v-if="pending">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else-if="order">
      <PickingIssueBanner v-if="order.status === 'issue'" :order="order" />

      <div v-if="heldByOther" class="work-lock-banner">
        {{ $t('picking.detail.heldBy', { name: heldByOther }) }}
      </div>

      <ScanFab
        v-if="actionable"
        :aria-label="$t('picking.detail.scan')"
        @click="goScan"
      />

      <footer v-if="allItemsPicked && actionable" class="finish-footer">
        <button class="btn finish-footer__btn" :disabled="finishing" @click="finish">
          <template v-if="finishing">
            <InlineSpinner /> {{ $t('actions.finishing') }}
          </template>
          <template v-else>
            {{ $t('picking.detail.finishPicking') }}
          </template>
        </button>
      </footer>

      <PickingItemsSection
        :items="order.items ?? []"
        :actionable="actionable"
      />

      <LabelPrintPrompt
        v-if="order"
        v-model:open="printPromptOpen"
        :order="order"
        :matches="printPromptMatches"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { useToast } from "~/composables/useToast";
import { useVisibleReload } from "~/composables/useVisibleReload";
import { badgeClass } from "~/composables/useStatusBadge";
import { useErrorMessage } from "~/composables/errorMessage";
import { useWarehouse } from "~/composables/useWarehouse";
import { usePickingWorkLock } from "~/composables/usePickingWorkLock";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { resolvePickingFinishRoute } from "~/utils/labeling";
import { formatDateOnly } from "~/utils/formatDateOnly";
import { ApiError } from "~/services/apiClient";
import PickingItemsSection from "~/components/picking/PickingItemsSection.vue";
import PickingIssueBanner from "~/components/picking/PickingIssueBanner.vue";
import LabelPrintPrompt from "~/components/picking/LabelPrintPrompt.vue";
import ScanFab from "~/components/ScanFab.vue";
import type { PageHeaderAction } from "~/composables/usePageHeader";
import type {
  LabelPrintRuleMatch,
  PickingOrderDetail,
} from "~/services/types";

definePageMeta({
  title: "meta.pickingDetail",
  key: (route) => route.fullPath,
});

const route = useRoute();
const orderId = route.params.id as string;
const warehouse = useWarehouse();
const { heldByOther } = usePickingWorkLock(orderId);
const { flowSteps } = useFlowSteps();
const { t } = useI18n();
const statusLabel = useStatusLabel();
const errorMessage = useErrorMessage();

useHead({ title: t("picking.detail.title") });

const pending = ref(true);
const error = ref<string | null>(null);
const order = ref<PickingOrderDetail | null>(null);
const finishing = ref(false);

const { showToast } = useToast();

// Post-finish label-print prompt (spec 2026-10-27): after a successful finish
// the matching label print rules open in a prompt; the post-finish route
// (labeling detail when the order entered the labeling stage, else the
// /pack jump — spec 2026-11-20-pack-at-verify) waits until the
// prompt closes. The same prompt is re-openable from the "Print labels"
// header action on a finished order.
const printPromptOpen = ref(false);
const printPromptMatches = ref<LabelPrintRuleMatch[]>([]);
const printPromptLoading = ref(false);
const routeAfterPrintPrompt = ref<string | null>(null);

watch(printPromptOpen, (open) => {
  if (!open && routeAfterPrintPrompt.value) {
    const target = routeAfterPrintPrompt.value;
    routeAfterPrintPrompt.value = null;
    void navigateTo(target);
  }
});

async function openPrintPrompt() {
  if (!order.value || printPromptLoading.value) return;
  printPromptLoading.value = true;
  try {
    const matches = await warehouse.getPickingLabelPrintRules(orderId);
    if (matches.length === 0) {
      showToast(t("picking.printLabels.noMatchingRules"));
      return;
    }
    printPromptMatches.value = matches;
    printPromptOpen.value = true;
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    printPromptLoading.value = false;
  }
}

useHardwareScanner({
  enabled: () => actionable.value,
  onScan: async () => {
    // No scan routing on the detail page — scans of products/shelves belong
    // to the scan page.
    showToast(t("picking.detail.itemQrUseScanMode"));
    return false;
  },
});

// Finish gate: every item's picked qty covers its required qty. Boxing is
// NOT part of picking anymore (pack-at-verify) — pack scans credit later.
const allItemsPicked = computed(
  () => order.value?.items?.every((i) => i.pickedQty >= i.qty) ?? false
);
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
    ];
    if (o.workingByName) rows.push({ label: t("picking.detail.lockedBy"), value: o.workingByName });
    return rows;
  },
  actions: () => {
    const o = order.value;
    if (!o) return [];
    const list: PageHeaderAction[] = [];
    if (["picking_finished", "shipped"].includes(o.status)) {
      list.push({
        key: "print-labels",
        label: t("picking.printLabels.title"),
        disabled: printPromptLoading.value,
        onClick: openPrintPrompt,
      });
    }
    return list;
  },
});

function goScan() {
  return navigateTo(`/picking/unified/${orderId}`);
}

async function load() {
  try {
    const data = await warehouse.getPickingOrder(orderId);
    // Cancelled lines (cancel-invoice cron) never reach the PDA — what is
    // withdrawn is not work; the put-back queue handles returning its stock.
    order.value = { ...data, items: (data.items ?? []).filter((i) => i.status !== "cancelled") };
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    pending.value = false;
  }
}

async function finish() {
  finishing.value = true;
  try {
    // Finish only flips the order — pack (boxing) follows at the pack bench,
    // not here (spec 2026-11-20-pack-at-verify).
    const result = await warehouse.finishPickingOrder(orderId);
    await load();
    // labelPrintingPending (spec 2026-11-02) wins over labelingPending: the
    // order waits in the label-printing queue first.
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
</script>

<style scoped>
/* Clearance so the fixed scan FAB never covers the last list item. */
.picking-detail-page {
  padding-bottom: 5rem;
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

/* Sticky Finish confirmation: the operator confirms here once every item
   is picked (boxing moved to the pack stage). */
.finish-footer {
  position: sticky;
  bottom: 0;
  display: flex;
  justify-content: center;
  padding: 0.75rem 0;
  background: var(--bg, #f3f4f6);
  margin-bottom: 1rem;
}

.finish-footer__btn {
  min-width: 12rem;
}

</style>
