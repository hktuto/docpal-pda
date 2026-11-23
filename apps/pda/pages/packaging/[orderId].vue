<template>
  <div class="packaging-detail-page">
    <EmptyState v-if="pending">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else-if="order">
      <div class="card">
        <div class="order-header__title-row">
          <h2 class="order-header__title">{{ order.orderNo }}</h2>
        </div>
        <DetailRow :label="$t('picking.detail.customer')" :value="order.customerCode" />
        <DetailRow :label="$t('packaging.shipTo')" :value="order.shipTo" />
      </div>

      <!-- Box summary: the scanned box/package counts only (no per-box rows). -->
      <div class="card">
        <DetailRow :label="$t('packaging.boxes')" :value="order.boxCount" />
        <DetailRow :label="$t('packaging.packages')" :value="order.packageCount" />
      </div>

      <!-- Packaged: read back the recorded numbers (no re-confirm). -->
      <div v-if="order.packagedAt" class="card">
        <h3 class="section-title">{{ $t('packaging.packagedTitle') }}</h3>
        <DetailRow :label="$t('packaging.weight')" :value="kg(order.packedWeight)" />
        <DetailRow
          v-if="order.packedInputBoxCount !== null"
          :label="$t('packaging.inputBoxCount')"
          :value="$t('packaging.boxesValue', { count: order.packedInputBoxCount })"
        />
        <DetailRow :label="$t('packaging.autoBoxCount')" :value="$t('packaging.boxesValue', { count: order.packedBoxCount })" />
        <template v-if="order.packedCarts && order.packedCarts.length">
          <div class="cart-list">
            <div v-for="(cart, i) in order.packedCarts" :key="i" class="cart-row">
              <span class="cart-row__label">{{ $t('packaging.cartNo', { no: i + 1 }) }}</span>
              <span class="cart-row__value">
                {{ $t('packaging.boxesValue', { count: cart.boxCount }) }} · {{ kg(cart.weight) }}
              </span>
            </div>
          </div>
        </template>
      </div>

      <!-- Pending: 按箱 / 按卡板 two-mode form, one confirm. -->
      <div v-else class="card">
        <h3 class="section-title">{{ $t('packaging.formTitle') }}</h3>
        <div class="mode-row">
          <button class="btn" :class="{ 'btn-primary': mode === 'box' }" @click="mode = 'box'">
            {{ $t('packaging.modeByBox') }}
          </button>
          <button class="btn" :class="{ 'btn-primary': mode === 'pallet' }" @click="mode = 'pallet'">
            {{ $t('packaging.modeByCart') }}
          </button>
          <button
            v-if="perBoxEnabled"
            class="btn"
            :class="{ 'btn-primary': mode === 'perBox' }"
            @click="enterPerBox"
          >
            {{ $t('packaging.modePerBox') }}
          </button>
        </div>

        <!-- 按箱: 打包記錄 box count + total weight (auto scan count as reference). -->
        <template v-if="mode === 'box'">
          <p class="hint">{{ $t('packaging.scannedHint', { count: order.boxCount }) }}</p>
          <label class="field">
            <span class="field__label">{{ $t('packaging.inputBoxCount') }}</span>
            <input v-model="boxCountText" class="field__input" type="number" min="1" step="1" inputmode="numeric" />
          </label>
          <label class="field">
            <span class="field__label">{{ $t('packaging.weight') }}</span>
            <input v-model="weightText" class="field__input" type="number" min="0" step="0.001" inputmode="decimal" />
          </label>
        </template>

        <!-- 按卡板: one row per cart (auto-numbered), each box count + weight. -->
        <template v-else-if="mode === 'pallet'">
          <div v-for="(cart, i) in carts" :key="i" class="cart-edit">
            <div class="cart-edit__head">
              <span class="cart-edit__label">{{ $t('packaging.cartNo', { no: i + 1 }) }}</span>
              <button
                v-if="carts.length > 1"
                class="btn cart-edit__remove"
                :aria-label="$t('packaging.removeCart')"
                @click="removeCart(i)"
              >✕</button>
            </div>
            <div class="cart-edit__fields">
              <label class="cart-edit__field">
                <span class="field__label">{{ $t('packaging.cartBoxCount') }}</span>
                <input v-model="cart.boxCountText" class="field__input" type="number" min="1" step="1" inputmode="numeric" />
              </label>
              <label class="cart-edit__field">
                <span class="field__label">{{ $t('packaging.cartWeight') }}</span>
                <input v-model="cart.weightText" class="field__input" type="number" min="0" step="0.001" inputmode="decimal" />
              </label>
            </div>
          </div>
          <button class="btn cart-add" @click="addCart">{{ $t('packaging.addCart') }}</button>
          <p class="hint">{{ $t('packaging.cartTotals', { carts: carts.length, boxes: cartTotalBoxes, weight: cartTotalWeight }) }}</p>
        </template>

        <!-- 每箱: one entry per physical box (spec 2026-11-23) — size
             (box_size_list options + 自訂 free text), net weight (formula
             suggestion, editable), gross weight, COO (pre-filled, editable). -->
        <template v-else>
          <div v-for="(b, i) in perBoxDrafts" :key="b.boxId" class="cart-edit">
            <div class="cart-edit__head">
              <span class="cart-edit__label">#{{ i + 1 }} · {{ b.boxId }}</span>
              <span class="cart-edit__label">{{ $t('packaging.boxesValue', { count: b.packageCount }) }}</span>
            </div>
            <div class="cart-edit__fields">
              <label class="cart-edit__field">
                <span class="field__label">{{ $t('packaging.boxSize') }}</span>
                <select v-model="b.sizeMode" class="field__input">
                  <option v-for="opt in boxSizes" :key="opt.id" :value="opt.code">{{ opt.code }}</option>
                  <option value="__custom">{{ $t('packaging.boxSizeCustom') }}</option>
                </select>
              </label>
              <label class="cart-edit__field">
                <span class="field__label">{{ $t('packaging.coo') }}</span>
                <input v-model="b.cooText" class="field__input" type="text" autocomplete="off" />
              </label>
            </div>
            <input
              v-if="b.sizeMode === '__custom'"
              v-model="b.customSizeText"
              class="field__input cart-edit__custom"
              type="text"
              :placeholder="$t('packaging.boxSizeCustomHint')"
              autocomplete="off"
            />
            <div class="cart-edit__fields">
              <label class="cart-edit__field">
                <span class="field__label">{{ $t('packaging.netWeight') }}</span>
                <input v-model="b.netWeightText" class="field__input" type="number" min="0" step="0.001" inputmode="decimal" />
              </label>
              <label class="cart-edit__field">
                <span class="field__label">{{ $t('packaging.grossWeight') }}</span>
                <input v-model="b.grossWeightText" class="field__input" type="number" min="0" step="0.001" inputmode="decimal" />
              </label>
            </div>
          </div>
          <p class="hint">
            {{ $t('packaging.perBoxTotals', { boxes: perBoxDrafts.length, net: perBoxNet, gross: perBoxGross }) }}
          </p>
        </template>
      </div>

      <footer v-if="!order.packagedAt" class="packaging-footer">
        <button class="btn btn-primary packaging-footer__confirm" :disabled="confirming" @click="confirm">
          <template v-if="confirming"><InlineSpinner /> {{ $t('packaging.confirming') }}</template>
          <template v-else>{{ $t('packaging.confirm') }}</template>
        </button>
      </footer>
    </template>
  </div>
</template>

<script setup lang="ts">
// Packaging detail (打包, spec 2026-11-16-packaging-box-cart-modes-design.md):
// two confirm input modes — 按箱 (打包記錄 box count + total weight; the
// scanned box count is reference only and is never overridden) and 按卡板
// (one row per cart, each with its box count + weight). No scanning —
// manual figures.
import EmptyState from "~/components/EmptyState.vue";
import DetailRow from "~/components/DetailRow.vue";
import InlineSpinner from "~/components/InlineSpinner.vue";
import { isPackagingNotReady } from "~/utils/packaging";
import type { ConfirmPackagingPayload, PackagingOrderDetail } from "~/services/types";

const route = useRoute();
const orderId = route.params.orderId as string;
const { t } = useI18n();
useHead({ title: t("packaging.title") });

const warehouse = useWarehouse();
const errorMessage = useErrorMessage();
const { showToast } = useToast();
const perBoxEnabled = useFlowSteps().packagingBoxEntries;

const pending = ref(true);
const error = ref<string | null>(null);
const order = ref<PackagingOrderDetail | null>(null);
const mode = ref<"box" | "pallet" | "perBox">("box");
const weightText = ref("");
const boxCountText = ref("");
const confirming = ref(false);

// --- per-box mode (spec 2026-11-23-packaging-per-box-entries) -------------

interface PerBoxDraft {
  boxId: string;
  packageCount: number;
  /** Dropdown selection — a box_size_list code, or "__custom" for free text. */
  sizeMode: string;
  customSizeText: string;
  netWeightText: string | number;
  grossWeightText: string | number;
  cooText: string;
}
const boxSizes = ref<{ id: string; code: string; description: string | null }[]>([]);
const perBoxDrafts = ref<PerBoxDraft[]>([]);

/** Build one draft per box: net weight pre-filled from the formula
 *  suggestion, COO pre-filled from the box's packages; size defaults to the
 *  first master option (falls back to 自訂). */
async function enterPerBox(): Promise<void> {
  mode.value = "perBox";
  if (perBoxDrafts.value.length || !order.value) return;
  try {
    boxSizes.value = await warehouse.getBoxSizes();
  } catch {
    boxSizes.value = []; // 自訂 input still available
  }
  perBoxDrafts.value = order.value.boxes.map((b) => ({
    boxId: b.id,
    packageCount: b.packageCount,
    sizeMode: boxSizes.value[0]?.code ?? "__custom",
    customSizeText: "",
    netWeightText: b.suggestedNetWeight ?? "",
    grossWeightText: "",
    cooText: b.defaultCoo ?? "",
  }));
}

const perBoxNet = computed(() =>
  Math.round(perBoxDrafts.value.reduce((s, b) => s + (Number.isFinite(num(b.netWeightText)) ? num(b.netWeightText) : 0), 0) * 1000) / 1000
);
const perBoxGross = computed(() =>
  Math.round(perBoxDrafts.value.reduce((s, b) => s + (Number.isFinite(num(b.grossWeightText)) ? num(b.grossWeightText) : 0), 0) * 1000) / 1000
);

interface CartDraft {
  boxCountText: string | number;
  weightText: string | number;
}
const carts = ref<CartDraft[]>([{ boxCountText: "", weightText: "" }]);

function addCart() {
  carts.value.push({ boxCountText: "", weightText: "" });
}
function removeCart(i: number) {
  carts.value.splice(i, 1);
}
const num = (v: string | number): number => {
  // <input type="number"> v-model yields a number when filled, "" when empty.
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  const s = v.trim();
  return s === "" ? NaN : Number(s);
};
const cartTotalBoxes = computed(() =>
  carts.value.reduce((s, c) => s + (Number.isFinite(num(c.boxCountText)) ? num(c.boxCountText) : 0), 0)
);
const cartTotalWeight = computed(() =>
  Math.round(carts.value.reduce((s, c) => s + (Number.isFinite(num(c.weightText)) ? num(c.weightText) : 0), 0) * 1000) / 1000
);

async function load() {
  pending.value = true;
  error.value = null;
  try {
    order.value = await warehouse.getPackagingOrder(orderId);
  } catch (e) {
    error.value = errorMessage(e);
    order.value = null;
  } finally {
    pending.value = false;
  }
}

const kg = (v: number | null) => (v === null ? null : t("packaging.kgValue", { weight: v }));

async function confirm() {
  if (confirming.value || !order.value) return;
  let payload: ConfirmPackagingPayload;
  if (mode.value === "box") {
    const weight = num(weightText.value);
    const boxCount = num(boxCountText.value);
    if (!Number.isFinite(boxCount) || !Number.isInteger(boxCount) || boxCount < 1) {
      showToast(t("packaging.boxCountRequired"));
      return;
    }
    if (!Number.isFinite(weight) || weight <= 0) {
      showToast(t("packaging.weightRequired"));
      return;
    }
    payload = { mode: "box", weight, boxCount };
  } else if (mode.value === "pallet") {
    const pallets = carts.value.map((c) => ({ boxCount: num(c.boxCountText), weight: num(c.weightText) }));
    if (pallets.some((p) => !Number.isInteger(p.boxCount) || p.boxCount < 1 || !Number.isFinite(p.weight) || p.weight <= 0)) {
      showToast(t("packaging.cartRowsRequired"));
      return;
    }
    payload = { mode: "pallet", pallets };
  } else {
    // Per-box mode: every box needs a size (dropdown or 自訂 text), net > 0
    // and gross > 0; COO optional.
    const entries = perBoxDrafts.value.map((b) => ({
      boxId: b.boxId,
      boxSize: b.sizeMode === "__custom" ? b.customSizeText.trim() : b.sizeMode,
      netWeight: num(b.netWeightText),
      grossWeight: num(b.grossWeightText),
      coo: b.cooText.trim() || null,
    }));
    if (
      entries.some((e) => !e.boxSize || !Number.isFinite(e.netWeight) || e.netWeight <= 0 || !Number.isFinite(e.grossWeight) || e.grossWeight <= 0)
    ) {
      showToast(t("packaging.perBoxRequired"));
      return;
    }
    payload = { mode: "per-box", boxes: entries };
  }
  if (!window.confirm(t("packaging.confirmQuestion", { orderNo: order.value.orderNo }))) return;
  confirming.value = true;
  try {
    await warehouse.confirmPackaging(orderId, payload);
    showToast(t("packaging.done"));
    await navigateTo("/packaging");
  } catch (e) {
    // 409 packaging_not_ready: someone else confirmed (or the order left the
    // queue) — bounce back to the list.
    if (isPackagingNotReady(e)) {
      showToast(t("packaging.alreadyDone"));
      await navigateTo("/packaging");
    } else {
      showToast(errorMessage(e));
    }
  } finally {
    confirming.value = false;
  }
}

useVisibleReload(load, ["/packaging-orders", "/picking-orders"]);
</script>

<style scoped>
/* Clearance so the fixed footer never covers the form. */
.packaging-detail-page {
  padding-bottom: 4.5rem;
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

.section-title {
  margin: 0 0 0.5rem;
  font-size: 1rem;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin-bottom: 0.75rem;
}

.field__label {
  color: var(--muted);
  font-size: 0.875rem;
}

.field__input {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.6rem 0.75rem;
  font-size: 1.125rem;
  background: var(--surface, #fff);
  color: var(--text);
}

.hint {
  color: var(--muted);
  font-size: 0.8125rem;
  margin: -0.25rem 0 0.75rem;
}

.mode-row {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.cart-list {
  margin-top: 0.5rem;
}

.cart-row {
  display: flex;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.375rem 0;
  border-bottom: 1px solid var(--muted-light, #e5e7eb);
}

.cart-row__label {
  color: var(--muted);
  font-size: 0.875rem;
}

.cart-row__value {
  font-size: 0.875rem;
}

.cart-edit {
  border: 1px solid var(--muted-light, #e5e7eb);
  border-radius: var(--radius);
  padding: 0.5rem 0.625rem;
  margin-bottom: 0.625rem;
}

.cart-edit__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.375rem;
}

.cart-edit__label {
  color: var(--muted);
  font-size: 0.8125rem;
  font-weight: 600;
}

.cart-edit__remove {
  padding: 0.25rem 0.625rem;
  font-size: 0.875rem;
}

.cart-edit__fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.5rem;
}

.cart-edit__field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  min-width: 0;
}

.cart-add {
  width: 100%;
  margin-bottom: 0.75rem;
}

.cart-edit__custom {
  margin: 0.5rem 0;
}

.packaging-footer {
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

.packaging-footer__confirm {
  min-width: 10rem;
}
</style>
