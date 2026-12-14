<template>
  <div class="pack-page">
    <EmptyState v-if="pending">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else-if="detail">
      <div v-if="heldByOther" class="work-lock-banner">
        {{ $t('pack.heldBy', { name: heldByOther }) }}
      </div>

      <!-- NCC drawno fallback (owner 2026-12-14, ad-hoc put-away / picking
           unified parity): after a drawno_not_found decode error the
           operator is prompted to scan the reel's parts-name barcode; on
           success the ORIGINAL label replays through the normal flow. -->
      <div v-if="drawnoFallback.active.value" class="work-lock-banner drawno-fallback-banner">
        <span class="drawno-fallback-banner__label">
          {{ $t('picking.scanSession.drawnoFallbackBanner', { drawingNo: drawnoFallback.fallback.value?.drawingNo ?? '' }) }}
        </span>
        <button
          type="button"
          class="drawno-fallback-banner__clear"
          :aria-label="$t('picking.scanSession.drawnoFallbackCancel')"
          @click="cancelFallback"
        >
          ✕
        </button>
      </div>

      <div v-if="complete && !detail.order.packConfirmedAt" class="complete-banner">
        <p class="complete-banner__title">{{ $t('pack.readyToConfirm') }}</p>
        <p class="complete-banner__hint">{{ $t('pack.readyHint') }}</p>
        <button type="button" class="btn complete-banner__confirm" :disabled="confirming" @click="confirmComplete">
          <template v-if="confirming"><InlineSpinner /> {{ $t('pack.confirming') }}</template>
          <template v-else>{{ $t('pack.confirmComplete') }}</template>
        </button>
      </div>
      <div v-else-if="detail.order.packConfirmedAt" class="complete-banner complete-banner--done">
        <p class="complete-banner__title">{{ $t('pack.complete') }}</p>
        <p class="complete-banner__hint">{{ $t('pack.completeHint') }}</p>
      </div>

      <div class="progress-header">
        <span class="progress-header__title">{{ $t('pack.progress', { packed: detail.totals.rescannedQty, total: detail.totals.totalQty }) }}</span>
        <span class="badge" :class="complete ? 'badge--clear' : 'badge--pending'">
          {{ $t('pack.remaining', { count: detail.totals.remainingCount }) }}
        </span>
        <span v-if="detail.order.labelMode" class="badge badge--warning">{{ $t('pack.labelModeChip') }}</span>
      </div>

      <!-- Pick-truth groups per part + batch anchor. -->
      <h2 class="section-title">{{ $t('pack.groupsTitle') }}</h2>
      <div class="list-panel">
        <div
          v-for="group in detail.groups"
          :key="groupKey(group)"
          class="list-row list-row--expandable"
          :class="{ 'list-row--done': group.rescannedQty >= group.qty }"
        >
          <button type="button" class="list-row__main list-row__toggle" @click="toggleGroup(groupKey(group))">
            <div class="list-row__line1">
              <span class="list-row__title">{{ group.wclItemNo ?? group.partNo }}</span>
              <span class="badge" :class="group.rescannedQty >= group.qty ? 'badge--clear' : 'badge--pending'">
                {{ group.rescannedQty }}/{{ group.qty }}
              </span>
            </div>
            <div class="list-row__meta">{{ groupMeta(group) }}</div>
          </button>
          <svg
            class="list-row__chevron"
            :class="{ 'list-row__chevron--open': expandedGroups.has(groupKey(group)) }"
            viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
          ><path d="m9 18 6-6-6-6"/></svg>

          <div v-if="expandedGroups.has(groupKey(group))" class="list-row__detail">
            <div
              v-for="pkg in group.packages"
              :key="pkg.id"
              class="lot package-row"
              :class="{ 'package-row--done': pkg.rescannedQty >= pkg.qty && pkg.shippingBoxId }"
            >
              <span class="package-info">
                {{ pkg.qty }} {{ $t('common.pcs') }}
                <template v-if="pkg.rescannedQty > 0"> · {{ $t('pack.packedQty', { qty: pkg.rescannedQty }) }}</template>
                <template v-if="pkg.shippingBoxId"> · {{ $t('common.inBox', { id: pkg.shippingBoxId }) }}</template>
                <template v-if="pkg.labelVerified"> · {{ $t('pack.labelVerifiedChip') }}</template>
              </span>
              <div class="package-actions">
                <span
                  v-if="pkg.rescannedQty < pkg.qty"
                  class="package-remaining"
                >{{ $t('pack.packageRemaining', { qty: pkg.qty - pkg.rescannedQty }) }}</span>
                <button
                  type="button"
                  class="btn btn--small btn--secondary"
                  :disabled="movingPackageId === pkg.id"
                  @click="openMove(pkg, group)"
                >
                  {{ $t('pack.move') }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- The order's boxes. Two ways in: New box, or Import a box from
           another order (cross-order packing — spec decision 2). Tap a box to
           make it current (highlighted); scans land there. -->
      <h2 class="section-title">{{ $t('pack.boxesTitle') }}</h2>
      <!-- Box-per-item selection bar (operator request): tick scans, then
           one new box per scan in one transaction. -->
      <div v-if="detail.scans.length > 0" class="box-select-bar">
        <label class="box-select-bar__all">
          <input
            type="checkbox"
            :checked="allScansSelected"
            @change="toggleSelectAll"
          />
          {{ $t('pack.boxPerItemSelectAll') }}
        </label>
        <span v-if="selectedScanIds.size > 0" class="box-select-bar__count">
          {{ $t('pack.boxPerItemSelected', { n: selectedScanIds.size }) }}
        </span>
        <span class="box-select-bar__spacer"></span>
        <button
          v-if="selectedScanIds.size > 0"
          type="button"
          class="btn btn--small btn--secondary"
          :disabled="applyingBoxPerItem"
          @click="clearScanSelection"
        >
          {{ $t('pack.boxPerItemClear') }}
        </button>
        <button
          type="button"
          class="btn btn--small"
          :disabled="selectedScanIds.size === 0 || applyingBoxPerItem"
          @click="applyBoxPerItem"
        >
          <template v-if="applyingBoxPerItem"><InlineSpinner /> {{ $t('pack.applying') }}</template>
          <template v-else>{{ $t('pack.boxPerItemApply') }}</template>
        </button>
      </div>
      <div class="box-actions">
        <button type="button" class="btn" :disabled="creatingBox" @click="createBox">
          <template v-if="creatingBox"><InlineSpinner /> {{ $t('pack.creatingBox') }}</template>
          <template v-else>{{ $t('pack.newBox') }}</template>
        </button>
        <button type="button" class="btn btn--secondary" @click="openImportBox">
          {{ $t('pack.importBox') }}
        </button>
      </div>
      <!-- Box-per-item mode: when on, EVERY scan creates its own fresh box
           server-side (one scan, one box) — no need to pick a box first. -->
      <label class="box-per-item-mode" :class="{ 'box-per-item-mode--on': boxPerItemMode }">
        <input v-model="boxPerItemMode" type="checkbox" />
        <span class="box-per-item-mode__label">{{ $t('pack.boxPerItemMode') }}</span>
        <span v-if="boxPerItemMode" class="box-per-item-mode__hint">{{ $t('pack.boxPerItemModeHint') }}</span>
      </label>
      <EmptyState v-if="orderBoxes.length === 0">{{ $t('pack.noBoxesYet') }}</EmptyState>
      <div v-else class="list-panel">
        <div
          v-for="box in orderBoxes"
          :key="box.id"
          class="box-card"
          :class="{ 'box-card--current': box.id === currentBoxId }"
        >
          <div class="box-card__header">
            <button type="button" class="box-card__select" @click="selectBox(box.id)">
              <span class="box-card__id">{{ box.id }}</span>
              <span v-if="box.id === currentBoxId" class="badge badge--current">{{ $t('pack.currentBadge') }}</span>
              <span class="box-card__meta">
                {{ $t('pack.boxStats', { count: box.packageCount, coos: box.coos.length ? box.coos.join(' / ') : $t('common.noData') }) }}
                <template v-if="box.creatorOrderNo"> · {{ $t('pack.creatorOrder', { order: box.creatorOrderNo }) }}</template>
              </span>
            </button>
            <button
              v-if="canPrintCarton(box)"
              type="button"
              class="btn btn--small"
              @click="openPrint(box)"
            >
              {{ $t('pack.printOuterLabel') }}
            </button>
          </div>
          <div class="box-card__contents">
            <EmptyState v-if="scanGroups(box.id).length === 0">{{ $t('pack.emptyBox') }}</EmptyState>
            <div v-for="g in scanGroups(box.id)" :key="g.key" v-else class="box-group">
              <button
                type="button"
                class="box-group__summary"
                :title="$t('pack.boxGroupBadgeTitle')"
                @click="toggleGroup(boxGroupExpandKey(box.id, g.key))"
              >
                <div class="box-group__line1">
                  <span class="box-group__title">{{ g.partLabel }}</span>
                  <span class="badge" :class="g.scans.length > 0 ? 'badge--clear' : 'badge--pending'">{{ g.totalQty }}/{{ g.scans.length }}</span>
                </div>
                <div class="box-group__line2">{{ g.meta }}</div>
              </button>
              <!-- One row per pack scan — the movable/removable unit. -->
              <div v-if="expandedGroups.has(boxGroupExpandKey(box.id, g.key))" class="box-group__detail">
                <div
                  v-for="scan in g.scans"
                  :key="scan.id"
                  class="lot package-row"
                >
                  <label class="scan-check">
                    <input
                      type="checkbox"
                      :checked="selectedScanIds.has(scan.id)"
                      @change="toggleScanSelection(scan.id)"
                    />
                  </label>
                  <span class="package-info">{{ scan.qty }} {{ $t('common.pcs') }}</span>
                  <div class="package-actions">
                    <button
                      type="button"
                      class="btn btn--small btn--secondary"
                      :disabled="actingScanId === scan.id"
                      @click="openScanMove(scan)"
                    >
                      {{ $t('pack.move') }}
                    </button>
                    <button
                      type="button"
                      class="btn btn--small btn--danger"
                      :disabled="actingScanId === scan.id"
                      @click="removeScan(scan)"
                    >
                      {{ $t('pack.removeScan') }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Import box dialog: unshipped boxes from other orders (list, no QR).
           Importing adds the box to this order's list and selects it. -->
      <div
        v-if="switchOpen"
        class="modal-overlay"
        role="dialog"
        aria-modal="true"
        @click.self="switchOpen = false"
        @keydown.esc="switchOpen = false"
      >
        <div class="modal">
          <div class="modal__header">
            <h3>{{ $t('pack.importBoxDialogTitle') }}</h3>
            <button type="button" class="modal__close" :aria-label="$t('actions.cancel')" @click="switchOpen = false">×</button>
          </div>
          <div class="modal__body">
            <EmptyState v-if="importCandidates.length === 0">{{ $t('pack.noImportBoxes') }}</EmptyState>
            <div v-else class="switch-box-list">
              <button
                v-for="box in importCandidates"
                :key="box.id"
                type="button"
                class="switch-box-row"
                @click="importBox(box)"
              >
                <span class="switch-box-row__id">{{ box.id }}</span>
                <span class="switch-box-row__meta">
                  {{ $t('pack.boxStats', { count: box.packageCount, coos: box.coos.length ? box.coos.join(' / ') : $t('common.noData') }) }}
                  <template v-if="box.creatorOrderNo"> · {{ box.creatorOrderNo }}</template>
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Move package dialog: to another box or out of a box. -->
      <div
        v-if="moveTarget"
        class="modal-overlay"
        role="dialog"
        aria-modal="true"
        @click.self="moveTarget = null"
        @keydown.esc="moveTarget = null"
      >
        <div class="modal">
          <div class="modal__header">
            <h3>{{ $t('pack.moveDialogTitle', { box: moveTarget.currentBoxId ?? $t('pack.notBoxed') }) }}</h3>
            <button type="button" class="modal__close" :aria-label="$t('actions.cancel')" @click="moveTarget = null">×</button>
          </div>
          <div class="modal__body">
            <button
              type="button"
              class="switch-box-row"
              :disabled="moveTarget.currentBoxId === null || movingPackageId === moveTarget.package.id"
              @click="submitMove(null)"
            >
              <span class="switch-box-row__id">{{ $t('pack.moveOut') }}</span>
            </button>
            <div class="switch-box-list">
              <button
                v-for="box in orderBoxes.filter((b) => b.id !== moveTarget?.currentBoxId)"
                :key="box.id"
                type="button"
                class="switch-box-row"
                :disabled="movingPackageId === moveTarget.package.id"
                @click="submitMove(box.id)"
              >
                <span class="switch-box-row__id">{{ box.id }}</span>
                <span class="switch-box-row__meta">
                  {{ $t('pack.boxStats', { count: box.packageCount, coos: box.coos.length ? box.coos.join(' / ') : $t('common.noData') }) }}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Move pack scan dialog: to another of this order's boxes. -->
      <div
        v-if="scanMoveTarget"
        class="modal-overlay"
        role="dialog"
        aria-modal="true"
        @click.self="scanMoveTarget = null"
        @keydown.esc="scanMoveTarget = null"
      >
        <div class="modal">
          <div class="modal__header">
            <h3>{{ $t('pack.moveScanDialogTitle', { qty: scanMoveTarget.qty }) }}</h3>
            <button type="button" class="modal__close" :aria-label="$t('actions.cancel')" @click="scanMoveTarget = null">×</button>
          </div>
          <div class="modal__body">
            <EmptyState v-if="orderBoxes.filter((b) => b.id !== scanMoveTarget?.boxId).length === 0">
              {{ $t('pack.noMoveTargets') }}
            </EmptyState>
            <div v-else class="switch-box-list">
              <button
                v-for="box in orderBoxes.filter((b) => b.id !== scanMoveTarget?.boxId)"
                :key="box.id"
                type="button"
                class="switch-box-row"
                :disabled="actingScanId === scanMoveTarget.id"
                @click="submitScanMove(box.id)"
              >
                <span class="switch-box-row__id">{{ box.id }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Outer (carton) label print dialog: the creator order's carton rules. -->
      <div
        v-if="printBox"
        class="modal-overlay"
        role="dialog"
        aria-modal="true"
        @click.self="printBox = null"
        @keydown.esc="printBox = null"
      >
        <div class="modal">
          <div class="modal__header">
            <h3>{{ $t('pack.printDialogTitle', { box: printBox.id }) }}</h3>
            <button type="button" class="modal__close" :aria-label="$t('actions.cancel')" @click="printBox = null">×</button>
          </div>
          <div class="modal__body">
            <div class="printer-row">
              <label class="printer-row__label" for="pack-printer">{{ $t('picking.printLabels.printer') }}</label>
              <select id="pack-printer" v-model="printerName" class="printer-row__select">
                <option value="">{{ $t('picking.printLabels.printerDefault') }}</option>
                <option v-for="p in printers" :key="printerKey(p)" :value="printerKey(p)">
                  {{ p.alias || p.name || p.deviceKey }}
                </option>
              </select>
            </div>
            <EmptyState v-if="cartonRules.length === 0">{{ $t('pack.noCartonRules') }}</EmptyState>
            <ul v-else class="rule-list">
              <li v-for="rule in cartonRules" :key="rule.ruleId" class="rule-row">
                <div class="rule-info">
                  <span class="rule-name">{{ rule.name }}</span>
                </div>
                <button
                  type="button"
                  class="btn btn--small"
                  :disabled="!!printingRuleId[rule.ruleId]"
                  @click="printCarton(rule.ruleId)"
                >
                  <template v-if="printingRuleId[rule.ruleId]">
                    <InlineSpinner /> {{ $t('picking.printLabels.printing') }}
                  </template>
                  <template v-else>{{ $t('picking.printLabels.print') }}</template>
                </button>
              </li>
            </ul>
          </div>
        </div>
      </div>

      <ScanFab
        v-if="!heldByOther && !complete"
        :loading="scanning"
        :aria-label="$t('pack.scan')"
        @click="captureScan"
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
    </template>
  </div>
</template>

<script setup lang="ts">
// Pack order page (裝箱, spec docs/superpowers/specs/2026-11-20-pack-at-verify-
// design.md §"Target flow" step 4): one scan stream credits rescanned_qty AND
// writes shipping_box_id server-side — the client only decodes the label
// (POST /scan/decode authority, utils/labelDecode) and posts raw + identity +
// current box. Matching (aggregate per part + batch anchor, FIFO partial
// credits, label-mode dedupe, one-COO-per-box, cross-order) is 100%
// server-side — a decode failure / unmatched scan is just the server's error
// toast. The page holds the order work-lock for the session; the completing
// scan releases it server-side.
import { useFlowSteps } from "~/composables/useFlowSteps";
import { useToast } from "~/composables/useToast";
import { useErrorMessage } from "~/composables/errorMessage";
import { useWarehouse } from "~/composables/useWarehouse";
import { usePackWorkLock } from "~/composables/usePackWorkLock";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { captureLabel } from "~/composables/useLabelScan";
import { decodeLabel } from "~/utils/labelDecode";
import { formatDateOnly } from "~/utils/formatDateOnly";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import {
  listPrinters,
  parsePrinterKey,
  printerKey,
  waitForPrintJob,
  type PrinterInfo,
} from "~/utils/print";
import { ApiError } from "~/services/apiClient";
import { I18nError } from "~/composables/i18nError";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import { useDrawnoFallback } from "~/composables/useDrawnoFallback";
import EmptyState from "~/components/EmptyState.vue";
import InlineSpinner from "~/components/InlineSpinner.vue";
import ScanFab from "~/components/ScanFab.vue";
import type {
  PackBoxRow,
  PackGroupRow,
  PackOrderDetail,
  PackPackageRow,
  PackScanRow,
  ShippingBoxListRow,
} from "~/services/types";

definePageMeta({ title: "meta.pack" });

const route = useRoute();
const orderId = route.params.id as string;
const warehouse = useWarehouse();
const { heldByOther } = usePackWorkLock(orderId);
const { t } = useI18n();
const errorMessage = useErrorMessage();
const { showToast } = useToast();

useHead({ title: t("pack.title") });

const pending = ref(true);
const error = ref<string | null>(null);
const detail = ref<PackOrderDetail | null>(null);

// The box switcher list (unshipped boxes with ≥1 package, any order).
const boxes = ref<ShippingBoxListRow[]>([]);
const currentBoxId = ref<string | null>(null);
const switchOpen = ref(false);
const creatingBox = ref(false);

// Dialog state.
const moveTarget = ref<{ package: PackPackageRow; currentBoxId: string | null } | null>(null);
const movingPackageId = ref<string | null>(null);
const printBox = ref<PackBoxRow | null>(null);
const printingRuleId = ref<Record<string, boolean>>({});

// The order's carton label rule — discovered server-side on the pack detail
// (`order.cartonRule`; carton rules are filtered OUT of the picking-finish
// print-rules endpoint, so the backend resolves the live match for us). It
// drives the per-box print action visibility.
const cartonRules = computed(() =>
  detail.value?.order.cartonRule ? [detail.value.order.cartonRule] : []
);

// Printer picker (same "label_printer" localStorage key as the other print
// dialogs; empty = the template's default printer).
const printerName = ref(import.meta.client ? (localStorage.getItem("label_printer") ?? "") : "");
const printers = ref<PrinterInfo[]>([]);

watch(printerName, (value) => {
  if (import.meta.client) localStorage.setItem("label_printer", value.trim());
});

const complete = computed(() => (detail.value?.totals.remainingCount ?? 1) === 0);

/** Boxes brought into this order's list this session that the server does
 *  not return yet (created-but-empty boxes are list-excluded; imported boxes
 *  gain their first package of THIS order only after a scan) — boxId →
 *  creator info. Keeps selection + the print action working immediately. */
const localBoxes = ref<Record<string, { creatorOrderId: string | null; creatorOrderNo: string | null }>>({});

/** This order's boxes: the ones holding its packages (server) plus the
 *  session's created/imported boxes not seen by the server yet. The page
 *  works with THIS list — foreign boxes enter via Import (operator feedback
 *  2026-11-21). */
const orderBoxes = computed<(PackBoxRow | ShippingBoxListRow)[]>(() => {
  const server = detail.value?.boxes ?? [];
  const serverIds = new Set(server.map((b) => b.id));
  const local: ShippingBoxListRow[] = Object.entries(localBoxes.value)
    .filter(([id]) => !serverIds.has(id))
    .map(([id, meta]) => ({
      id,
      creatorOrderId: meta.creatorOrderId,
      creatorOrderNo: meta.creatorOrderNo,
      packageCount: 0,
      coos: [],
      lastActivityAt: null,
    }));
  return [...server, ...local];
});

/** Boxes importable from other orders: unshipped boxes with ≥1 package that
 *  are not already this order's. */
const importCandidates = computed(() =>
  boxes.value.filter((b) => !orderBoxes.value.some((o) => o.id === b.id))
);

/** Box id → creator order id (server switcher list, else this session's
 *  local boxes; a box created for this order may hold other orders'
 *  packages — the outer label prints only when the creator order is THIS
 *  order, spec §10). */
function creatorOrderIdOf(boxId: string): string | null {
  return boxes.value.find((b) => b.id === boxId)?.creatorOrderId ?? localBoxes.value[boxId]?.creatorOrderId ?? null;
}

function canPrintCarton(box: PackBoxRow): boolean {
  return creatorOrderIdOf(box.id) === orderId && cartonRules.value.length > 0;
}

// ------------------------------------------------------------------
// Load
// ------------------------------------------------------------------

async function load() {
  error.value = null;
  try {
    const [d] = await Promise.all([warehouse.getPackOrder(orderId), loadBoxes()]);
    detail.value = d;
    // Drop selections whose scan row no longer exists (SSE/other-session changes).
    const ids = new Set(d.scans.map((s) => s.id));
    const kept = [...selectedScanIds.value].filter((id) => ids.has(id));
    if (kept.length !== selectedScanIds.value.size) selectedScanIds.value = new Set(kept);
    reconcileCurrentBox();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    pending.value = false;
  }
}

async function loadBoxes() {
  try {
    boxes.value = await warehouse.listShippingBoxes();
    reconcileCurrentBox();
  } catch (e) {
    showToast(errorMessage(e));
  }
}

/** Keep the selection when the box is still this order's; auto-select the
 *  only box so a single-box order scans without an extra tap. */
function reconcileCurrentBox() {
  const known = new Set(orderBoxes.value.map((b) => b.id));
  if (currentBoxId.value && !known.has(currentBoxId.value)) currentBoxId.value = null;
  if (!currentBoxId.value && orderBoxes.value.length === 1) currentBoxId.value = orderBoxes.value[0].id;
}


useVisibleReload(load, ["/pack-orders", "/shipping-orders"]);

onMounted(async () => {
  try {
    printers.value = await listPrinters();
  } catch {
    printers.value = [];
  }
});

// ------------------------------------------------------------------
// Display helpers
// ------------------------------------------------------------------

const expandedGroups = ref(new Set<string>());

function groupKey(group: PackGroupRow): string {
  return [group.partNo, group.wclItemNo ?? "", group.dateCode ?? "", group.lotCode ?? "", group.coo ?? "", group.cow ?? ""].join("|");
}

function toggleGroup(key: string) {
  const next = new Set(expandedGroups.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expandedGroups.value = next;
}

function groupMeta(group: PackGroupRow): string {
  const parts: string[] = [];
  if (group.wclItemNo) parts.push(group.partNo);
  if (group.dateCode) parts.push(`${t("pack.fields.dateCode")}: ${group.dateCode}`);
  if (group.lotCode) parts.push(`${t("pack.fields.lotCode")}: ${group.lotCode}`);
  if (group.coo) parts.push(`${t("pack.fields.coo")}: ${group.coo}`);
  if (group.cow) parts.push(`${t("pack.fields.cow")}: ${group.cow}`);
  return parts.join(" · ");
}

interface BoxScanGroup {
  key: string;
  partLabel: string;
  /** Batch line as SCANNED (pack-time batch may differ from pick truth). */
  meta: string;
  /** Total pcs of this order in the box for the group. */
  totalQty: number;
  /** The scan rows of the group — the movable/removable units. */
  scans: PackScanRow[];
}

/** This order's pack scans in one box, grouped by the SCANNED part + batch.
 *  First line = part + total pcs / scan count; one row per scan below. */
function scanGroups(boxId: string): BoxScanGroup[] {
  const map = new Map<string, BoxScanGroup>();
  for (const scan of detail.value?.scans ?? []) {
    if (scan.boxId !== boxId) continue;
    const key = [scan.partNo, scan.wclItemNo ?? "", scan.dateCode ?? "", scan.lotCode ?? "", scan.coo ?? "", scan.cow ?? ""].join("|");
    let g = map.get(key);
    if (!g) {
      const batch = [scan.dateCode, scan.lotCode, scan.coo, scan.cow].filter((v): v is string => !!v);
      g = {
        key,
        partLabel: scan.wclItemNo ?? scan.partNo,
        meta: batch.length ? batch.join(" / ") : t("common.noData"),
        totalQty: 0,
        scans: [],
      };
      map.set(key, g);
    }
    g.totalQty += scan.qty;
    g.scans.push(scan);
  }
  return [...map.values()];
}

function boxGroupExpandKey(boxId: string, key: string): string {
  return `box:${boxId}|${key}`;
}

// ------------------------------------------------------------------
// Boxes
// ------------------------------------------------------------------

function openImportBox() {
  switchOpen.value = true;
  void loadBoxes();
}

function selectBox(boxId: string) {
  currentBoxId.value = boxId;
}

/** Bring a box from another order into this order's list and select it. */
function importBox(box: ShippingBoxListRow) {
  localBoxes.value = {
    ...localBoxes.value,
    [box.id]: { creatorOrderId: box.creatorOrderId, creatorOrderNo: box.creatorOrderNo },
  };
  currentBoxId.value = box.id;
  switchOpen.value = false;
}

async function createBox() {
  if (creatingBox.value) return;
  creatingBox.value = true;
  try {
    const box = await warehouse.createShippingBox(orderId);
    // Creating IS selecting (operator feedback 2026-11-21). Track it locally
    // until its first package puts it in the server list (empty boxes are
    // list-excluded).
    localBoxes.value = {
      ...localBoxes.value,
      [box.id]: { creatorOrderId: orderId, creatorOrderNo: detail.value?.order.orderNo ?? null },
    };
    currentBoxId.value = box.id;
    showToast(t("pack.boxCreated", { box: box.id }));
    await loadBoxes();
  } catch (e) {
    showToast(packErrorMessage(e));
  } finally {
    creatingBox.value = false;
  }
}

function openMove(pkg: PackPackageRow, _group: PackGroupRow) {
  moveTarget.value = { package: pkg, currentBoxId: pkg.shippingBoxId };
}

// Scan-row corrections (operator feedback 2026-11-21): the pack scan is the
// movable/removable unit.
const scanMoveTarget = ref<PackScanRow | null>(null);
const actingScanId = ref<string | null>(null);

function openScanMove(scan: PackScanRow) {
  scanMoveTarget.value = scan;
}

async function submitScanMove(boxId: string) {
  const target = scanMoveTarget.value;
  if (!target || actingScanId.value) return;
  actingScanId.value = target.id;
  try {
    await warehouse.movePackScan(target.id, boxId);
    showToast(t("pack.movedTo", { box: boxId }));
    scanMoveTarget.value = null;
    await load();
  } catch (e) {
    showToast(packErrorMessage(e));
  } finally {
    actingScanId.value = null;
  }
}

// ------------------------------------------------------------------
// Box per item (operator request 2026-12): a MODE — when on, every scan
// creates its own fresh box server-side (scanPack newBox:true). Persisted
// so it survives page navigation. The selection bar below still splits
// already-scanned rows.
// ------------------------------------------------------------------

const boxPerItemMode = ref(import.meta.client ? localStorage.getItem("pack_box_per_item") === "1" : false);
watch(boxPerItemMode, (v) => {
  if (import.meta.client) localStorage.setItem("pack_box_per_item", v ? "1" : "0");
});

const selectedScanIds = ref(new Set<string>());
const applyingBoxPerItem = ref(false);

const allScansSelected = computed(
  () => (detail.value?.scans.length ?? 0) > 0 && selectedScanIds.value.size === detail.value!.scans.length
);

function toggleScanSelection(scanId: string) {
  const next = new Set(selectedScanIds.value);
  if (next.has(scanId)) next.delete(scanId);
  else next.add(scanId);
  selectedScanIds.value = next;
}

function toggleSelectAll() {
  selectedScanIds.value = allScansSelected.value
    ? new Set()
    : new Set((detail.value?.scans ?? []).map((s) => s.id));
}

function clearScanSelection() {
  selectedScanIds.value = new Set();
}

async function applyBoxPerItem() {
  const scanIds = [...selectedScanIds.value];
  if (scanIds.length === 0 || applyingBoxPerItem.value) return;
  applyingBoxPerItem.value = true;
  try {
    const result = await warehouse.boxPerItem(orderId, scanIds);
    showToast(t("pack.boxPerItemDone", { count: result.items.length }));
    clearScanSelection();
    await Promise.all([load(), loadBoxes()]);
  } catch (e) {
    showToast(packErrorMessage(e));
  } finally {
    applyingBoxPerItem.value = false;
  }
}

// Operator-confirmed completion (feedback 2026-11-21): all packed is only
// READY until the user confirms.
const confirming = ref(false);

async function confirmComplete() {
  if (confirming.value) return;
  confirming.value = true;
  try {
    await warehouse.confirmPackComplete(orderId);
    showToast(t("pack.confirmed"));
    await load();
  } catch (e) {
    showToast(packErrorMessage(e));
  } finally {
    confirming.value = false;
  }
}

async function removeScan(scan: PackScanRow) {
  if (actingScanId.value) return;
  if (!window.confirm(t("pack.removeScanConfirm", { qty: scan.qty }))) return;
  actingScanId.value = scan.id;
  try {
    await warehouse.removePackScan(scan.id);
    showToast(t("pack.scanRemoved", { qty: scan.qty }));
    await load();
  } catch (e) {
    showToast(packErrorMessage(e));
  } finally {
    actingScanId.value = null;
  }
}

async function submitMove(boxId: string | null) {
  const target = moveTarget.value;
  if (!target || movingPackageId.value) return;
  movingPackageId.value = target.package.id;
  try {
    await warehouse.movePackage(target.package.id, boxId);
    showToast(boxId ? t("pack.movedTo", { box: boxId }) : t("pack.movedOut"));
    moveTarget.value = null;
    await load();
  } catch (e) {
    showToast(packErrorMessage(e));
  } finally {
    movingPackageId.value = null;
  }
}

// ------------------------------------------------------------------
// Outer (carton) label
// ------------------------------------------------------------------

function openPrint(box: PackBoxRow) {
  printBox.value = box;
}

async function printCarton(ruleId: string) {
  const box = printBox.value;
  if (!box || printingRuleId.value[ruleId]) return;
  printingRuleId.value = { ...printingRuleId.value, [ruleId]: true };
  try {
    const printer = parsePrinterKey(printerName.value.trim()) ?? undefined;
    const result = await warehouse.printCartonLabel(box.id, {
      ruleId,
      ...(printer ? { serviceId: printer.serviceId, deviceKey: printer.deviceKey } : {}),
    });
    for (const job of result.jobs) {
      await waitForPrintJob(job.jobId);
    }
    showToast(t("pack.printDone", { count: result.labelCount, box: box.id }));
  } catch (e) {
    showToast(packErrorMessage(e));
  } finally {
    const next = { ...printingRuleId.value };
    delete next[ruleId];
    printingRuleId.value = next;
  }
}

// ------------------------------------------------------------------
// Scan stream (hardware + camera/manual)
// ------------------------------------------------------------------

const scanning = ref(false);

// NCC drawno fallback (owner 2026-12-14, ad-hoc put-away / picking unified
// parity): a drawing-code label hard-fails decode with drawno_not_found —
// the fallback prompts for the reel's parts-name barcode, learns it via
// POST /scan/drawno-learn (targets scope the learning to this order's
// parts), then the ORIGINAL label replays through the normal flow.
const drawnoFallback = useDrawnoFallback(warehouse, () =>
  (detail.value?.groups ?? []).flatMap((g) =>
    [g.partNo, g.wclItemNo].filter((v): v is string => !!v)
  )
);
// Separate state from the other dialogs (owner 2026-12-16 rule): the prompt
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
    return await handleScan(outcome.replay);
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

/**
 * Server pack-scan errors → operator toasts. The backend reports domain
 * errors as plain-text snake_case (I18nError) or a structured 409 body
 * (lock_held, label_item_mismatch with a `fields` array).
 */
function packErrorMessage(e: unknown): string {
  if (e instanceof ApiError && e.body && typeof e.body === "object") {
    if (e.body.error === "labeling_pending") {
      // 貼標 gate (spec 2026-11-28-labeling-apply-verify): finish the labeling
      // apply first — the operator leaves the pack page for the labeling one.
      // Standalone label-check (檢查, spec 2026-12-01): with that step on the
      // pairing runs in the label-check queue, so the toast points there.
      if (useFlowSteps().flowSteps.value["label-check"]) {
        return t("pack.errors.label_check_pending", {
          n: typeof e.body.unapplied === "number" ? e.body.unapplied : 0,
        });
      }
      return t("pack.errors.labeling_pending", {
        n: typeof e.body.unapplied === "number" ? e.body.unapplied : 0,
      });
    }
    if (e.body.error === "labels_not_printed") {
      return t("pack.errors.labels_not_printed");
    }
    if (e.body.error === "label_item_mismatch" && Array.isArray(e.body.fields)) {
      const fields = (e.body.fields as unknown[])
        .map((f) => t(`pack.labelFields.${String(f)}`))
        .join(", ");
      return t("pack.errors.label_item_mismatch", { fields });
    }
    if (e.body.error === "product_scan_scan_label") {
      const moq = typeof e.body.moq === "number" ? e.body.moq : 0;
      const qty = typeof e.body.qty === "number" ? e.body.qty : 0;
      const base = t("pack.errors.product_scan_scan_label", { moq });
      if (e.body.moqWarning) {
        return `${base}\n${t("pack.errors.product_scan_moq_warning", { qty, moq })}`;
      }
      return base;
    }
    if (e.body.error === "lock_held") {
      const name = typeof e.body.holderName === "string" ? e.body.holderName : "—";
      return t("pack.errors.lock_held", { name });
    }
  }
  if (e instanceof I18nError) {
    const key = `pack.errors.${e.code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return errorMessage(e);
}

async function handleScan(rawValue: string): Promise<boolean> {
  const raw = rawValue.trim();
  if (!raw || scanning.value) return false;
  if (heldByOther.value) return false;
  // NCC drawno fallback active: the scan is the reel's parts-name barcode —
  // learn it, then replay the original label (the page has no symbology
  // restriction, so the usually-Code128 name barcode decodes).
  if (drawnoFallback.active.value) return await handleFallbackScan(raw);
  const modeOn = boxPerItemMode.value;
  if (!modeOn && !currentBoxId.value) {
    showToast(t("pack.noBoxSelected"));
    openImportBox();
    return false;
  }
  scanning.value = true;
  try {
    const decoded = await decodeLabel(warehouse, raw, {});
    const result = await warehouse.scanPack(
      orderId,
      modeOn
        ? { raw, newBox: true, identity: { parsed: decoded.parsed } }
        : { raw, boxId: currentBoxId.value!, identity: { parsed: decoded.parsed } }
    );
    const qty = result.credited.reduce((sum, c) => sum + c.qty, 0);
    showToast(t("pack.credited", { qty, box: result.boxId }));
    // Box-per-item scan: keep the fresh box current — a mode toggle-off
    // continues from it.
    if (modeOn) currentBoxId.value = result.boxId;
    await load();
    return true;
  } catch (e) {
    // NCC drawno fallback: the drawno_not_found hard error becomes the
    // actionable parts-name prompt — the scan is handled (no error beep);
    // other errors keep the generic pack error message.
    if (activateDrawnoFallback(e, raw)) return true;
    showToast(packErrorMessage(e));
    return false;
  } finally {
    scanning.value = false;
  }
}

useHardwareScanner({
  enabled: () =>
    !!detail.value &&
    !complete.value &&
    !heldByOther.value &&
    !scanning.value &&
    !switchOpen.value &&
    !moveTarget.value &&
    !printBox.value,
  onScan: async (rawValue) => await handleScan(rawValue),
});

// Camera / manual entry: QR-only captures deliver the barcode value; real
// camera captures deliver the OCR text (the decode authority handles both).
async function captureScan() {
  let capture;
  try {
    capture = await captureLabel();
  } catch (e) {
    playScanError();
    showToast(errorMessage(e));
    return;
  }
  if (!capture) return;
  let barcodes: { value: string; format: string }[] = [];
  try {
    const parsed = JSON.parse(capture.barcodes);
    if (Array.isArray(parsed)) barcodes = parsed;
  } catch { /* ignore malformed barcode JSON */ }
  const isQrOnly = barcodes.length === 1 && barcodes[0].format === "4" && !capture.imagePath;
  const raw = isQrOnly ? barcodes[0].value : capture.text.trim();
  if (!raw) {
    playScanError();
    showToast(t("pack.scanFailed"));
    return;
  }
  const ok = await handleScan(raw);
  if (ok) playScanSuccess();
  else playScanError();
}

// Title + info rows render in the AppHeader.
usePageHeader({
  title: () => detail.value?.order.orderNo,
  info: () => {
    const o = detail.value?.order;
    if (!o) return [];
    const rows = [
      { label: t("pack.headerCustomer"), value: o.customerCode || t("common.noData") },
      { label: t("pack.headerShipTo"), value: o.shipTo || t("common.noData") },
    ];
    if (o.deliveryDate) {
      rows.push({ label: t("pack.headerDeliveryDate"), value: formatDateOnly(o.deliveryDate) });
    }
    if (o.workingByName) rows.push({ label: t("picking.detail.lockedBy"), value: o.workingByName });
    return rows;
  },
});
</script>

<style scoped>
.pack-page {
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

/* NCC drawno fallback: amber — an actionable mode, not an error state
   (ad-hoc put-away / picking unified parity). */
.drawno-fallback-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.drawno-fallback-banner__label {
  font-weight: 600;
}

.drawno-fallback-banner__clear {
  background: transparent;
  border: none;
  color: #92400e;
  font-size: 1rem;
  cursor: pointer;
  padding: 0 0.25rem;
}

.complete-banner {
  background: #ecfdf5;
  border: 1px solid #10b981;
  border-radius: 0.375rem;
  color: #065f46;
  padding: 0.75rem 1rem;
  margin-bottom: 1rem;
}

.complete-banner__title {
  margin: 0;
  font-weight: 700;
}

.complete-banner__hint {
  margin: 0.25rem 0 0;
  font-size: 0.8125rem;
}

.progress-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-bottom: 0.75rem;
}

.progress-header__title {
  font-weight: 700;
}

.current-box-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  background: #dbeafe;
  border: 1px solid #3b82f6;
  border-radius: 0.375rem;
  color: #1e40af;
  padding: 0.75rem 1rem;
  margin-bottom: 1rem;
}

.current-box-banner__info {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.current-box-banner__id {
  font-weight: 700;
}

.current-box-banner__meta {
  font-size: 0.8125rem;
}

.section-title {
  margin: 1rem 0 0.5rem;
  font-size: 1rem;
}

.package-row {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
}

.package-row--done .package-info {
  color: var(--muted);
}

.package-info {
  font-size: 0.875rem;
}

.package-actions {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  flex-wrap: wrap;
}

.package-remaining {
  font-size: 0.8125rem;
  color: #92400e;
  background: #fef3c7;
  border-radius: 9999px;
  padding: 0.15rem 0.6rem;
}

.box-actions {
  display: flex;
  gap: 8px;
  margin: 0 0 10px;
}
.box-actions .btn {
  flex: 1;
}

/* Box-per-item selection bar (operator request). */
.box-select-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  border: 1px solid var(--accent, #0d9488);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 0.5rem 0.75rem;
  margin: 0 0 10px;
}
.box-select-bar__all {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.875rem;
  cursor: pointer;
}
.box-select-bar__count {
  font-size: 0.8125rem;
  font-weight: 700;
}
.box-select-bar__spacer {
  flex: 1;
}
.scan-check {
  display: flex;
  align-items: center;
  cursor: pointer;
}

/* Box-per-item mode toggle (Chrome 101 — no :has, bind the class). */
.box-per-item-mode {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  border: 1px dashed var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 0.5rem 0.75rem;
  margin: 0 0 10px;
  cursor: pointer;
}
.box-per-item-mode--on {
  border: 1px solid var(--accent, #0d9488);
  background: var(--primary-soft, #ecfdf5);
}
.box-per-item-mode__label {
  font-weight: 600;
}
.box-per-item-mode__hint {
  font-size: 0.8125rem;
  color: var(--muted);
}
.box-card--current {
  border-color: var(--accent, #0d9488);
  box-shadow: 0 0 0 1px var(--accent, #0d9488);
}
.box-card__select {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  background: none;
  border: none;
  padding: 0;
  text-align: left;
  cursor: pointer;
  font: inherit;
  color: inherit;
}
.badge--current {
  background: var(--accent, #0d9488);
  color: #fff;
}
.box-group {
  border-top: 1px solid var(--border, #e2e8f0);
}
.box-group:first-child {
  border-top: none;
}
.box-group__summary {
  display: block;
  width: 100%;
  background: none;
  border: none;
  padding: 10px 4px;
  text-align: left;
  cursor: pointer;
  font: inherit;
  color: inherit;
}
.box-group__line1 {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.box-group__title {
  font-weight: 600;
}
.box-group__line2 {
  color: var(--muted, #64748b);
  font-size: 13px;
  margin-top: 2px;
}
.box-group__detail {
  padding: 0 4px 8px;
}

.box-card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 0.75rem;
  margin-bottom: 0.75rem;
}

.box-card__header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  justify-content: space-between;
}

.box-card__id {
  font-weight: 700;
}

.box-card__meta {
  font-size: 0.8125rem;
  color: var(--muted);
  flex: 1;
  min-width: 0;
}

.box-card__contents {
  margin-top: 0.5rem;
}

/* Dialogs (same conventions as SelectShelfDialog). */
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  z-index: 100;
}

.modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  width: 100%;
  max-width: 22.5rem;
  max-height: 80vh;
  overflow-y: auto;
}

.modal__header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 1rem;
  border-bottom: 1px solid var(--border);
}

.modal__header h3 {
  margin: 0;
  font-size: 1.0625rem;
}

.modal__close {
  background: transparent;
  border: none;
  font-size: 1.5rem;
  line-height: 1;
  color: var(--muted);
  cursor: pointer;
}

.modal__body {
  padding: 1rem;
}

.new-box-btn {
  width: 100%;
  margin-bottom: 0.75rem;
}

.switch-box-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.switch-box-row {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.15rem;
  width: 100%;
  padding: 0.625rem 0.875rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  margin-bottom: 0.5rem;
}

.switch-box-row--active {
  border-color: var(--primary);
  background: var(--primary-soft);
}

.switch-box-row:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.switch-box-row__id {
  font-weight: 700;
}

.switch-box-row__meta {
  font-size: 0.8125rem;
  color: var(--muted);
}

.printer-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.printer-row__label {
  color: var(--muted);
  font-size: 0.8125rem;
  white-space: nowrap;
}

.printer-row__select {
  flex: 1;
  min-width: 0;
  padding: 0.375rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}

.rule-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.rule-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem;
}

.rule-info {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  min-width: 0;
}

.rule-name {
  font-weight: 600;
}

.rule-meta {
  color: var(--muted);
  font-size: 0.8125rem;
}
</style>
