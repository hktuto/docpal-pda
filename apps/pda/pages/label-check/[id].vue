<template>
  <div class="label-check-detail-page">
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
          :label="$t('labelCheck.progressLabel')"
          :value="progressText"
        />
      </div>

      <p class="hint-line">{{ $t('labelCheck.hint') }}</p>

      <!-- Pairing check (spec 2026-12-01-label-check-step-design): the 貼標
           apply UI reused — scan the product reel (sticky), then one printed
           label QR per check (one scan = one label = one MOQ). Completion is
           manual since owner 2026-12-21: the last pairing no longer clears
           the task — 完成檢查 below does. -->
      <div v-if="labels.length > 0 || externalTargets.length > 0" class="apply-section">
        <!-- codeType is free-form admin text (2026-12) — "qr" (any case) gets
             the QR prompt, everything else falls back to the generic one. -->
        <p v-if="codeType" class="apply-section__hint">{{ $t(codeType.toLowerCase() === 'qr' ? 'labeling.apply.scanQr' : 'labeling.apply.scanBarcode') }}</p>
        <p v-if="pendingProduct" class="apply-section__product">
          <template v-if="pendingPart">{{ $t('labeling.apply.productPending', { part: pendingPart }) }} · {{ pendingProduct }}</template>
          <template v-else>{{ $t('labeling.apply.product', { raw: pendingProduct }) }}</template>
          <button class="btn btn--small btn--secondary" @click="clearPendingProduct">
            {{ $t('labeling.apply.productClear') }}
          </button>
        </p>
        <p v-else class="apply-section__hint">{{ $t('labeling.apply.scanProductFirst') }}</p>
        <ul class="apply-list">
          <li v-for="g in groups" :key="g.packageId" :class="{ 'apply-list__row--done': g.done }">
            <button class="apply-list__row" :disabled="g.done" @click="nextOfGroup(g)">
              <span class="apply-list__raw">{{ g.partNo }}</span>
              <span class="apply-list__meta">
                {{ $t('labeling.apply.groupMeta', { qty: g.totalQty, done: g.applied, total: g.total }) }}
              </span>
              <span v-if="g.done" class="apply-list__done">✓</span>
            </button>
          </li>
        </ul>
        <!-- External verify targets (owner 2026-12-11 pair flow): customer
             labels pair against the held product reel — progress shown per
             PART (已配對 qty / 需要量, summed over the part's packages). -->
        <template v-if="externalGroups.length > 0">
          <p class="apply-section__hint">{{ $t('labeling.apply.externalPairHint') }}</p>
          <ul class="apply-list">
            <li
              v-for="g in externalGroups"
              :key="g.key"
              :class="{ 'apply-list__row--done': g.done, 'apply-list__row--pending': g.pending }"
            >
              <span class="apply-list__row apply-list__row--static">
                <span class="apply-list__raw">{{ g.label }}</span>
                <span v-if="g.pending" class="apply-list__badge">{{ $t('labeling.apply.pendingBadge') }}</span>
                <span class="apply-list__meta">
                  {{ $t('labeling.apply.externalPartMeta', { done: g.appliedQty, total: g.qty }) }}
                </span>
                <span v-if="g.done" class="apply-list__done">✓</span>
              </span>
            </li>
          </ul>
        </template>
      </div>
      <p v-else class="hint-line">{{ $t('labelCheck.nothingToCheck') }}</p>

      <!-- Manual finish (owner 2026-12-21): pairing no longer auto-clears
           the task — the operator presses 完成檢查 once every pairing is
           done; until then the order stays in the label-check queue and the
           button shows the remaining count. -->
      <div class="finish-section">
        <button
          class="btn btn--primary finish-section__btn"
          :disabled="!allPaired || finishing"
          @click="finishCheck"
        >
          {{ allPaired ? $t('labelCheck.finishBtn') : $t('labelCheck.finishRemaining', { n: finishRemaining }) }}
        </button>
      </div>

      <VerifyDiffDialog :open="diffOpen" :fields="diffFields" :message="diffMessage" @close="diffOpen = false" />
    </template>
  </div>
</template>

<script setup lang="ts">
// Label-check detail (檢查, spec 2026-12-01-label-check-step-design.md):
// standalone pairing verify for orders with printed inner labels — the
// labeling apply section's scans moved into their own queue (貼標 stays
// confirm-only when the label-check step is on). Manual finish (owner
// 2026-12-21): pairing no longer clears the task automatically — the
// 完成檢查 button (enabled once every pairing is done) calls
// /label-check-finish; a fully-paired order stays in the queue until then.
import EmptyState from "~/components/EmptyState.vue";
import DetailRow from "~/components/DetailRow.vue";
import VerifyDiffDialog from "~/components/labeling/VerifyDiffDialog.vue";
import { badgeClass } from "~/composables/useStatusBadge";
import { useBrandSymbologyScope } from "~/composables/useScannerConfig";
import { labelCheckSymbologyBrands, labelCheckFinishState } from "~/utils/labelCheck";
import { computed, ref } from "vue";
import { extractVerifyDiff } from "~/utils/labelVerifyDiff";
import { decodeLabel } from "~/utils/labelDecode";
import { normalizePartNo } from "~/utils/text";
import type {
  ExternalVerifyTarget,
  LabelFieldCompare,
  LabelingApplyEntry,
  LabelingApplyList,
  PickingOrderDetail,
} from "~/services/types";

definePageMeta({ title: "meta.labelCheckDetail" });

const route = useRoute();
const orderId = route.params.id as string;
const { t } = useI18n();
const statusLabel = useStatusLabel();
const errorMessage = useErrorMessage();
const { showToast } = useToast();
const warehouse = useWarehouse();

useHead({ title: t("labelCheck.title") });

const pending = ref(true);
const error = ref<string | null>(null);
const order = ref<PickingOrderDetail | null>(null);
const labels = ref<LabelingApplyEntry[]>([]);
const externalTargets = ref<ExternalVerifyTarget[]>([]);
const codeType = ref<string | null>(null);
const verifyMode = ref<LabelingApplyList["verifyMode"]>("raw");
const checking = ref(false);
/** Un-applied pairing work (printed labels + external qty budgets) — the
 *  finish button's gate; 0 = 完成檢查 enabled. */
const unappliedCount = ref(0);
const finishing = ref(false);

// External (customer label) pairing state machine — owner 2026-12-11: the
// external check pairs like the internal one (product reel first, then the
// label; both sides must decode to the same part). The engine enforces the
// pair server-side; this drives the scan order + the 待配對 marker.
const {
  pendingProduct,
  pendingPart,
  scanning: pairScanning,
  onScan: externalScan,
  clearPending: clearPendingProduct,
} = useExternalPairScan({
  targets: () => externalTargets.value,
  verify: async (raw, productRaw) => {
    const r = await warehouse.verifyLabelingLabel(orderId, raw, productRaw);
    if (r.moqWarning) showToast(t("labeling.apply.moqWarning", { qty: r.reelQty, moq: r.moq }));
    return r;
  },
  decode: async (raw, targets) => {
    try {
      const r = await decodeLabel(warehouse, raw, { targets });
      const partKey = normalizePartNo(r.parsed.wclItemNo ?? r.parsed.itemId ?? "");
      return { matched: r.matched, partKey: partKey || null };
    } catch {
      // Decode hard errors (network / actionable rejections) → no product
      // identity; the composable toasts the unknown-scan hint.
      return { matched: false, partKey: null };
    }
  },
  reload: loadLabels,
  toast: (kind, part) => {
    const keys = {
      productSet: ["labeling.apply.productSet", { part: part ?? "" }],
      partMismatch: ["labeling.apply.partMismatch", {}],
      productUnknown: ["labeling.apply.productUnknown", {}],
      productAlreadyPaired: ["labeling.apply.productAlreadyPaired", {}],
      checkedOne: ["labelCheck.checkedOne", {}],
      packageDone: ["labeling.apply.packageDone", {}],
    } as const;
    const [key, params] = keys[kind];
    showToast(t(key, params));
  },
  diff: showVerifyDiff,
  error: (e) => showToast(errorMessage(e)),
});

// External-template mode: no printed labels — the customer labels pair
// against the qty budgets, driven by the product-first scan machine.
const externalActive = computed(
  () => verifyMode.value === "external-template" && externalTargets.value.length > 0
);

// Symbology gate (owner 2026-12-21, BUG-072 reactive pattern): while the
// external pair flow expects a PRODUCT reel scan (nothing held yet), the
// hardware decoder is restricted to the order brands' barcode-type union —
// wrong-symbology scans never decode. When a reel is held (the customer
// LABEL is expected) the restriction lifts — customer label scans are never
// gated. Internal-rule orders have no product-reel stage → no gate. Pure
// keyboard wedges report no symbology: they stay unrestricted (known
// limitation); the camera path doesn't exist on this page, so no ML Kit
// software gate is needed.
const orderBrands = computed(() =>
  (order.value?.items ?? []).map((i) => i.brand)
);
const symbologyBrands = computed(() =>
  labelCheckSymbologyBrands(orderBrands.value, externalActive.value, !!pendingProduct.value)
);
useBrandSymbologyScope(symbologyBrands);

// Per-part progress (owner 2026-12-11: 追蹤每個產品的總量) — the per-package
// budgets summed over the packages of the same part: 已配對 qty / 需要量.
const externalGroups = computed(() => {
  const byPart = new Map<string, { key: string; label: string; qty: number; appliedQty: number }>();
  for (const t of externalTargets.value) {
    const key = normalizePartNo(t.wclItemNo || t.partNo || "");
    const g = byPart.get(key) ?? { key, label: t.wclItemNo || t.partNo || key, qty: 0, appliedQty: 0 };
    g.qty += t.qty;
    g.appliedQty += t.appliedQty;
    byPart.set(key, g);
  }
  return [...byPart.values()].map((g) => ({
    ...g,
    done: g.qty > 0 && g.appliedQty >= g.qty,
    pending: pendingPart.value === g.key,
  }));
});

// Verify-diff overlay (spec 2026-12-04): label_verify_mismatch bodies render
// label-vs-expected per field; label_unparsable toasts the parse key.
const diffOpen = ref(false);
const diffFields = ref<LabelFieldCompare[]>([]);
const diffMessage = ref<string | null>(null);

const appliedCount = computed(() => labels.value.filter((l) => l.applied).length);

// Header progress: printed-label counts stay label-based; external-template
// orders have no printed labels — show the qty-budget totals instead of a
// misleading 0/0 (2026-12-11 SZ 中車 label-check report).
const progressText = computed(() => {
  if (labels.value.length > 0) {
    return t("labelCheck.progress", { done: appliedCount.value, total: labels.value.length });
  }
  if (externalTargets.value.length > 0) {
    const done = externalTargets.value.reduce((s, x) => s + x.appliedQty, 0);
    const total = externalTargets.value.reduce((s, x) => s + x.qty, 0);
    return t("labeling.apply.externalMeta", { done, total });
  }
  return t("labelCheck.progress", { done: 0, total: 0 });
});

// Grouped view (one row per product reel): part, printed qty, checked/total
// labels. Each check is still one scan per label — a group tap checks its
// next un-checked label (manual fallback for unscannable QRs).
const groups = computed(() => {
  const byPkg = new Map<string, {
    packageId: string; partNo: string; totalQty: number; total: number; applied: number;
  }>();
  for (const l of labels.value) {
    const g = byPkg.get(l.packageId) ?? {
      packageId: l.packageId, partNo: l.wclItemNo || l.partNo || "",
      totalQty: 0, total: 0, applied: 0,
    };
    g.totalQty += l.qtyPerLabel;
    g.total += 1;
    if (l.applied) g.applied += 1;
    byPkg.set(l.packageId, g);
  }
  return [...byPkg.values()].map((g) => ({ ...g, done: g.applied >= g.total }));
});

async function loadLabels() {
  try {
    const list: LabelingApplyList = await warehouse.getLabelingApplyList(orderId);
    labels.value = list.labels;
    externalTargets.value = list.externalTargets ?? [];
    codeType.value = list.codeType ?? null;
    verifyMode.value = list.verifyMode;
    unappliedCount.value = list.unapplied ?? 0;
  } catch {
    // Keep the last known unapplied count — a failed reload must not
    // enable the finish button on unknown state.
    labels.value = [];
    externalTargets.value = [];
    codeType.value = null;
    verifyMode.value = "raw";
  }
}

const allPaired = computed(() => labelCheckFinishState(unappliedCount.value).canFinish);
const finishRemaining = computed(() => labelCheckFinishState(unappliedCount.value).remaining);

/** 完成檢查 (owner 2026-12-21): manually clear the check task once every
 *  pairing is done. 409 label_check_incomplete carries the remaining count;
 *  label_check_not_pending = another operator finished first. */
async function finishCheck() {
  if (finishing.value || !allPaired.value) return;
  finishing.value = true;
  try {
    await warehouse.finishLabelCheck(orderId);
    showToast(t("labelCheck.finished"));
    await navigateTo("/label-check");
  } catch (e) {
    const body = (e as { body?: { error?: unknown; remaining?: unknown } } | null)?.body;
    if (body?.error === "label_check_incomplete") {
      showToast(t("labelCheck.finishIncomplete", { n: Number(body.remaining) || 0 }));
    } else if (body?.error === "label_check_not_pending") {
      showToast(t("labelCheck.alreadyDone"));
      await navigateTo("/label-check");
    } else {
      showToast(errorMessage(e));
    }
  } finally {
    finishing.value = false;
  }
}

async function nextOfGroup(g: { packageId: string }) {
  const next = labels.value.find((x) => x.packageId === g.packageId && !x.applied);
  if (next) await checkLabel(next);
}

async function checkLabel(l: LabelingApplyEntry) {
  if (checking.value || l.applied) return;
  checking.value = true;
  try {
    const r = await warehouse.verifyLabelingLabel(orderId, l.raw, pendingProduct.value);
    if (r.moqWarning) showToast(t("labeling.apply.moqWarning", { qty: r.reelQty, moq: r.moq }));
    showToast(t(r.packageVerified ? "labeling.apply.packageDone" : "labelCheck.checkedOne"));
    pendingProduct.value = null;
    await loadLabels();
  } catch (e) {
    if (!showVerifyDiff(e)) showToast(errorMessage(e));
  } finally {
    checking.value = false;
  }
}

/** Structured verify 409s: a per-field mismatch opens the diff overlay;
 *  a parse failure toasts the unparsable key. Returns false for others. */
function showVerifyDiff(e: unknown): boolean {
  const diff = extractVerifyDiff(e);
  if (!diff) return false;
  if (diff.kind === "unparsable") {
    showToast(t("labeling.apply.unparsable"));
    return true;
  }
  diffFields.value = diff.fields;
  diffMessage.value = diff.message;
  diffOpen.value = true;
  return true;
}

async function scanRawLabel(raw: string) {
  checking.value = true;
  try {
    const r = await warehouse.verifyLabelingLabel(orderId, raw, pendingProduct.value);
    if (r.moqWarning) showToast(t("labeling.apply.moqWarning", { qty: r.reelQty, moq: r.moq }));
    showToast(t(r.packageVerified ? "labeling.apply.packageDone" : "labelCheck.checkedOne"));
    pendingProduct.value = null;
    await loadLabels();
  } catch (e) {
    if (!showVerifyDiff(e)) showToast(errorMessage(e));
  } finally {
    checking.value = false;
  }
}

useHardwareScanner({
  enabled: () => !checking.value && !pairScanning.value && !diffOpen.value,
  onScan: async (raw) => {
    const trimmed = raw.trim();
    // External customer labels (owner 2026-12-11): the product-first pair
    // state machine owns every scan — reel QR is held 待配對, the label QR
    // pairs against it.
    if (externalActive.value) {
      await externalScan(trimmed);
      return;
    }
    // The printed-label QRs are exact keys — a match checks it. Template
    // mode (spec 2026-12-04): other scans are label attempts parsed by the
    // rule template; only raw mode falls back to the product-reel context.
    const l = labels.value.find((x) => x.raw === trimmed && !x.applied);
    if (l) {
      await checkLabel(l);
      return;
    }
    if (codeType.value || externalTargets.value.length > 0) {
      await scanRawLabel(trimmed);
      return;
    }
    pendingProduct.value = trimmed;
    showToast(t("labeling.apply.product", { raw: trimmed }));
  },
});

async function load() {
  pending.value = true;
  error.value = null;
  try {
    const detail = await warehouse.getPickingOrder(orderId);
    // Another operator's last pairing (or an admin override) cleared the
    // check task: the order is gone from the queue — bounce to the list.
    // Old backends omit the field (undefined) and stay.
    if (detail.labelCheckPending === false) {
      showToast(t("labelCheck.alreadyDone"));
      await navigateTo("/label-check");
      return;
    }
    order.value = detail;
    await loadLabels();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    pending.value = false;
  }
}

useVisibleReload(load, ["/label-check-orders", "/picking-orders"]);
</script>

<style scoped>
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

.hint-line {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  color: var(--muted);
  font-size: 0.875rem;
  padding: 0.75rem 1rem;
  margin-bottom: 1rem;
}

.apply-section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem;
  margin-bottom: 1rem;
}
.apply-section__hint,
.apply-section__product {
  font-size: 0.8125rem;
  color: var(--muted);
  margin: 0 0 0.5rem;
  overflow-wrap: anywhere;
}
.apply-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}
.apply-list__row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  text-align: left;
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--bg, #fff);
  font: inherit;
}
.apply-list__row--static {
  cursor: default;
}
.apply-list__row:disabled {
  opacity: 0.55;
}
.apply-list__row--done .apply-list__raw {
  text-decoration: line-through;
}
.apply-list__raw {
  flex: 1;
  font-weight: 600;
  word-break: break-all;
}
.apply-list__meta {
  font-size: 0.75rem;
  color: var(--muted);
}
.apply-list__row--pending {
  border-color: var(--warning, #f59e0b);
}
.apply-list__badge {
  flex: none;
  font-size: 0.6875rem;
  font-weight: 700;
  color: var(--warning, #b45309);
  border: 1px solid currentColor;
  border-radius: 999px;
  padding: 0.0625rem 0.5rem;
}
.apply-list__done {
  color: var(--success, #12b76a);
  font-weight: 700;
}

.finish-section {
  margin-bottom: 1rem;
}
.finish-section__btn {
  width: 100%;
  padding: 0.75rem;
  font-size: 1rem;
}
.finish-section__btn:disabled {
  opacity: 0.55;
}
</style>
