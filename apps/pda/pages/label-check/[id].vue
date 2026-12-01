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
          :value="$t('labelCheck.progress', { done: appliedCount, total: labels.length })"
        />
      </div>

      <p class="hint-line">{{ $t('labelCheck.hint') }}</p>

      <!-- Pairing check (spec 2026-12-01-label-check-step-design): the 貼標
           apply UI reused — scan the product reel (sticky), then one printed
           label QR per check (one scan = one label = one MOQ). Completion is
           automatic server-side: the last check clears the task to pack. -->
      <div v-if="labels.length > 0" class="apply-section">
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
      </div>
      <p v-else class="hint-line">{{ $t('labelCheck.nothingToCheck') }}</p>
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
import { badgeClass } from "~/composables/useStatusBadge";
import { computed, ref } from "vue";
import type { LabelingApplyEntry, PickingOrderDetail } from "~/services/types";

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
const pendingProduct = ref<string | null>(null);
const checking = ref(false);

const appliedCount = computed(() => labels.value.filter((l) => l.applied).length);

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
    labels.value = (await warehouse.getLabelingApplyList(orderId)).labels;
  } catch {
    labels.value = [];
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
    showToast(errorMessage(e));
  } finally {
    checking.value = false;
  }
}

useHardwareScanner({
  enabled: () => !checking.value,
  onScan: async (raw) => {
    // The printed-label QRs are exact keys — a match checks it; anything
    // else is the product reel (sticks as the pairing context).
    const l = labels.value.find((x) => x.raw === raw.trim() && !x.applied);
    if (l) {
      await checkLabel(l);
      return;
    }
    pendingProduct.value = raw.trim();
    showToast(t("labeling.apply.product", { raw: raw.trim() }));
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
