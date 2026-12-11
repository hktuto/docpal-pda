<template>
  <div class="labeling-detail-page">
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
          :label="$t('labeling.totals')"
          :value="$t('labeling.boxesItems', { boxes: order.boxes.length, items: order.items.length })"
        />
      </div>

      <p v-if="matches.length === 0" class="info-line">{{ $t('labeling.noLongerMatch') }}</p>
      <template v-else>
        <LabelPrintRulesPanel ref="panel" :order="order" :matches="matches" />
        <div class="print-all-row">
          <button class="btn" :disabled="panel?.printingAll || panel?.allPrinted" @click="panel?.printAll()">
            <template v-if="panel?.printingAll"><InlineSpinner /> {{ $t('picking.printLabels.printing') }}</template>
            <template v-else>{{ $t('picking.printLabels.printAll') }}</template>
          </button>
        </div>
      </template>

      <!-- 貼標 apply+verify (spec 2026-11-28-labeling-apply-verify): scan the
           printed label QR (one MOQ per scan); product reel pairs first.
           With the standalone label-check step (檢查, spec
           2026-12-01-label-check-step-design.md) the pairing moves to its
           own queue — this page stays print + confirm only. -->
      <div v-if="applyVisible && (applyLabels.length > 0 || externalTargets.length > 0)" class="apply-section">
        <!-- codeType is free-form admin text (2026-12) — "qr" (any case) gets
             the QR prompt, everything else falls back to the generic one. -->
        <p v-if="codeType" class="apply-section__hint">{{ $t(codeType.toLowerCase() === 'qr' ? 'labeling.apply.scanQr' : 'labeling.apply.scanBarcode') }}</p>
        <h3 class="apply-section__title">{{ $t('labeling.apply.title') }}</h3>
        <p v-if="pendingProduct" class="apply-section__product">
          <template v-if="pendingPart">{{ $t('labeling.apply.productPending', { part: pendingPart }) }} · {{ pendingProduct }}</template>
          <template v-else>{{ $t('labeling.apply.product', { raw: pendingProduct }) }}</template>
          <button class="btn btn--small btn--secondary" @click="clearPendingProduct">
            {{ $t('labeling.apply.productClear') }}
          </button>
        </p>
        <p v-else class="apply-section__hint">{{ $t('labeling.apply.scanProductFirst') }}</p>
        <ul class="apply-list">
          <li v-for="g in applyGroups" :key="g.packageId" :class="{ 'apply-list__row--done': g.done }">
            <button class="apply-list__row" :disabled="g.done" @click="applyNextOfGroup(g)">
              <span class="apply-list__raw">{{ g.partNo || g.firstRaw }}</span>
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

      <VerifyDiffDialog :open="diffOpen" :fields="diffFields" :message="diffMessage" @close="diffOpen = false" />

      <footer class="labeling-footer">
        <button class="btn labeling-footer__finish" :disabled="finishing" @click="finish">
          <template v-if="finishing"><InlineSpinner /> {{ $t('actions.finishing') }}</template>
          <template v-else>{{ $t('labeling.finish') }}</template>
        </button>
      </footer>
    </template>
  </div>
</template>

<script setup lang="ts">
// Labeling detail (spec 2026-10-28): the order's live label-print-rule
// matches with the shared print panel, plus the explicit Finish labeling
// action that releases the order into the pack queue.
import EmptyState from "~/components/EmptyState.vue";
import DetailRow from "~/components/DetailRow.vue";
import InlineSpinner from "~/components/InlineSpinner.vue";
import LabelPrintRulesPanel from "~/components/picking/LabelPrintRulesPanel.vue";
import VerifyDiffDialog from "~/components/labeling/VerifyDiffDialog.vue";
import { badgeClass } from "~/composables/useStatusBadge";
import { computed, ref } from "vue";
import { finishLabelingOrAlreadyDone } from "~/utils/labeling";
import { extractVerifyDiff } from "~/utils/labelVerifyDiff";
import { decodeLabel } from "~/utils/labelDecode";
import { normalizePartNo } from "~/utils/text";
import type {
  ExternalVerifyTarget,
  LabelFieldCompare,
  LabelingApplyEntry,
  LabelingApplyList,
  LabelPrintRuleMatch,
  PickingOrderDetail,
} from "~/services/types";

// Standalone label-check (檢查): when the label-check step is on, the
// pairing verify happens in its own queue — no apply section here.
const { flowSteps } = useFlowSteps();
const applyVisible = computed(() => !flowSteps.value["label-check"]);

definePageMeta({ title: "meta.labelingDetail" });

const route = useRoute();
const orderId = route.params.id as string;
const { t } = useI18n();
const statusLabel = useStatusLabel();
const errorMessage = useErrorMessage();
const { showToast } = useToast();
const warehouse = useWarehouse();

useHead({ title: t("labeling.title") });

const pending = ref(true);
const error = ref<string | null>(null);
const order = ref<PickingOrderDetail | null>(null);
const matches = ref<LabelPrintRuleMatch[]>([]);
const finishing = ref(false);
const panel = ref<InstanceType<typeof LabelPrintRulesPanel> | null>(null);

// 貼標 apply+verify (spec 2026-11-28-labeling-apply-verify): sticky product
// reel scan, then one printed-label QR per apply (one scan = one MOQ).
const applyLabels = ref<LabelingApplyEntry[]>([]);
const externalTargets = ref<ExternalVerifyTarget[]>([]);
const codeType = ref<string | null>(null);
const verifyMode = ref<LabelingApplyList["verifyMode"]>("raw");

// External (customer label) pairing state machine — owner 2026-12-11: the
// external flow pairs like the internal one (product reel first, then the
// label; both sides must decode to the same part). Same machine as the
// label-check page.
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
  reload: loadApplyList,
  toast: (kind, part) => {
    const keys = {
      productSet: ["labeling.apply.productSet", { part: part ?? "" }],
      partMismatch: ["labeling.apply.partMismatch", {}],
      productUnknown: ["labeling.apply.productUnknown", {}],
      checkedOne: ["common.scanSuccess", {}],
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
// label-vs-expected per field; label_unparsable shows the parse reason.
const diffOpen = ref(false);
const diffFields = ref<LabelFieldCompare[]>([]);
const diffMessage = ref<string | null>(null);

const applyScanning = ref(false);
async function loadApplyList() {
  try {
    const list: LabelingApplyList = await warehouse.getLabelingApplyList(orderId);
    applyLabels.value = list.labels;
    externalTargets.value = list.externalTargets ?? [];
    codeType.value = list.codeType ?? null;
    verifyMode.value = list.verifyMode;
  } catch {
    applyLabels.value = [];
    externalTargets.value = [];
    codeType.value = null;
    verifyMode.value = "raw";
  }
}

// Grouped view (one row per product reel): part, printed qty, applied/total
// labels. Verification is still one scan per label — a group tap applies its
// next un-applied label (manual fallback for unscannable QRs).
const applyGroups = computed(() => {
  const byPkg = new Map<string, {
    packageId: string; partNo: string; firstRaw: string; totalQty: number; total: number; applied: number;
  }>();
  for (const l of applyLabels.value) {
    const g = byPkg.get(l.packageId) ?? {
      packageId: l.packageId, partNo: (l as LabelingApplyEntry).wclItemNo || (l as LabelingApplyEntry).partNo || "", firstRaw: l.raw,
      totalQty: 0, total: 0, applied: 0,
    };
    g.totalQty += l.qtyPerLabel;
    g.total += 1;
    if (l.applied) g.applied += 1;
    byPkg.set(l.packageId, g);
  }
  return [...byPkg.values()].map((g) => ({ ...g, done: g.applied >= g.total }));
});

async function applyNextOfGroup(g: { packageId: string }) {
  const next = applyLabels.value.find((x) => x.packageId === g.packageId && !x.applied);
  if (next) await applyLabel(next);
}

async function applyLabel(l: LabelingApplyEntry) {
  if (applyScanning.value || l.applied) return;
  applyScanning.value = true;
  try {
    const r = await warehouse.verifyLabelingLabel(orderId, l.raw, pendingProduct.value);
    if (r.moqWarning) showToast(t("labeling.apply.moqWarning", { qty: r.reelQty, moq: r.moq }));
    showToast(t(r.packageVerified ? "labeling.apply.packageDone" : "common.scanSuccess"));
    pendingProduct.value = null;
    await loadApplyList();
  } catch (e) {
    if (!showVerifyDiff(e)) showToast(errorMessage(e));
  } finally {
    applyScanning.value = false;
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
  applyScanning.value = true;
  try {
    const r = await warehouse.verifyLabelingLabel(orderId, raw, pendingProduct.value);
    if (r.moqWarning) showToast(t("labeling.apply.moqWarning", { qty: r.reelQty, moq: r.moq }));
    showToast(t(r.packageVerified ? "labeling.apply.packageDone" : "common.scanSuccess"));
    pendingProduct.value = null;
    await loadApplyList();
  } catch (e) {
    if (!showVerifyDiff(e)) showToast(errorMessage(e));
  } finally {
    applyScanning.value = false;
  }
}

useHardwareScanner({
  enabled: () => !finishing.value && !applyScanning.value && !pairScanning.value && !diffOpen.value,
  onScan: async (raw) => {
    const trimmed = raw.trim();
    // External customer labels (owner 2026-12-11): the product-first pair
    // state machine owns every scan — reel QR is held 待配對, the label QR
    // pairs against it.
    if (externalActive.value) {
      await externalScan(trimmed);
      return;
    }
    // Template mode (spec 2026-12-04): in template/external-template mode the
    // scanned label is parsed by the rule template — raw keys no longer
    // preselect the row. Anything that is not a printed-label raw key stays
    // the product reel (sticky pairing context).
    const l = applyLabels.value.find((x) => x.raw === trimmed && !x.applied);
    if (l) {
      await applyLabel(l);
      return;
    }
    // External customer labels: no registered raw keys — every scan is a
    // label attempt; only an exact printed-label key misses fall back to the
    // product context when the verify mode is raw.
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
    // Another operator already cleared the stage (or an admin override did):
    // the order is gone from the queue — bounce back to the list. Old
    // backends omit the field (undefined) and stay.
    if (detail.labelingPending === false) {
      showToast(t("labeling.alreadyDone"));
      await navigateTo("/labeling");
      return;
    }
    order.value = detail;
    void loadApplyList();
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
  if (!window.confirm(t("labeling.confirmFinish", { orderNo: order.value?.orderNo ?? "" }))) return;
  finishing.value = true;
  try {
    const result = await finishLabelingOrAlreadyDone(warehouse, orderId);
    // 409 labeling_not_pending → already done elsewhere; treat as done.
    showToast(t(result.outcome === "finished" ? "labeling.finished" : "labeling.alreadyDone"));
    // Standalone label-check (檢查): the order moved into the check queue —
    // take the operator straight there.
    await navigateTo(result.outcome === "finished" && result.labelCheckPending
      ? `/label-check/${orderId}`
      : "/labeling");
  } catch (e) {
    showToast(errorMessage(e));
  } finally {
    finishing.value = false;
  }
}

useVisibleReload(load, ["/labeling-orders", "/picking-orders"]);
</script>

<style scoped>
/* Clearance so the fixed footer never covers the print list. */
.labeling-detail-page {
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

.labeling-footer {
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

.labeling-footer__finish {
  min-width: 10rem;
}

.apply-section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem;
  margin-bottom: 1rem;
}
.apply-section__title {
  margin: 0 0 0.5rem;
  font-size: 1rem;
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
.apply-list__meta {
  font-size: 0.75rem;
  color: var(--muted);
}
.apply-list__done {
  color: var(--success, #12b76a);
  font-weight: 700;
}
.apply-list__num {
  font-size: 0.75rem;
  color: var(--muted);
}
</style>
