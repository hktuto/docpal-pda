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
           automatic server-side: the last check clears the task to pack. -->
      <div v-if="labels.length > 0 || externalTargets.length > 0" class="apply-section">
        <!-- codeType is free-form admin text (2026-12) — "qr" (any case) gets
             the QR prompt, everything else falls back to the generic one. -->
        <p v-if="codeType" class="apply-section__hint">{{ $t(codeType.toLowerCase() === 'qr' ? 'labeling.apply.scanQr' : 'labeling.apply.scanBarcode') }}</p>
        <p v-if="pendingProduct" class="apply-section__product">
          {{ $t('labeling.apply.product', { raw: pendingProduct }) }}
          <button class="btn btn--small btn--secondary" @click="pendingProduct = null">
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
        <!-- External verify targets (spec 2026-12-04): customer labels pair
             per package against a qty budget — scan-driven only. -->
        <template v-if="externalTargets.length > 0">
          <p class="apply-section__hint">{{ $t('labeling.apply.externalHint') }}</p>
          <ul class="apply-list">
            <li
              v-for="t in externalTargets"
              :key="t.packageId"
              :class="{ 'apply-list__row--done': t.remaining === 0 }"
            >
              <span class="apply-list__row apply-list__row--static">
                <span class="apply-list__raw">{{ t.wclItemNo || t.partNo }}</span>
                <span class="apply-list__meta">
                  {{ $t('labeling.apply.externalMeta', { done: t.appliedQty, total: t.qty }) }}
                </span>
                <span v-if="t.remaining === 0" class="apply-list__done">✓</span>
              </span>
            </li>
          </ul>
        </template>
      </div>
      <p v-else class="hint-line">{{ $t('labelCheck.nothingToCheck') }}</p>

      <VerifyDiffDialog :open="diffOpen" :fields="diffFields" :message="diffMessage" @close="diffOpen = false" />
    </template>
  </div>
</template>

<script setup lang="ts">
// Label-check detail (檢查, spec 2026-12-01-label-check-step-design.md):
// standalone pairing verify for orders with printed inner labels — the
// labeling apply section's scans moved into their own queue (貼標 stays
// confirm-only when the label-check step is on). No finish button: the
// server clears the check task when the last label is paired, the order
// surfaces in the pack queue via SSE.
import EmptyState from "~/components/EmptyState.vue";
import DetailRow from "~/components/DetailRow.vue";
import VerifyDiffDialog from "~/components/labeling/VerifyDiffDialog.vue";
import { badgeClass } from "~/composables/useStatusBadge";
import { computed, ref } from "vue";
import { extractVerifyDiff } from "~/utils/labelVerifyDiff";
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
const pendingProduct = ref<string | null>(null);
const checking = ref(false);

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
  } catch {
    labels.value = [];
    externalTargets.value = [];
    codeType.value = null;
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
  enabled: () => !checking.value && !diffOpen.value,
  onScan: async (raw) => {
    const trimmed = raw.trim();
    // The printed-label QRs are exact keys — a match checks it. Template
    // mode (spec 2026-12-04): other scans are label attempts parsed by the
    // rule template; only raw mode falls back to the product-reel context.
    const l = labels.value.find((x) => x.raw === trimmed && !x.applied);
    if (l) {
      await checkLabel(l);
      return;
    }
    if (externalTargets.value.length > 0 || codeType.value) {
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
.apply-list__done {
  color: var(--success, #12b76a);
  font-weight: 700;
}
</style>
