<script setup lang="ts">
import { formatCompactQtyUpper } from "~/utils/formatNumber";
import { captureLabel, captureRawLabelValue } from "~/composables/useLabelScan";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { typedDateCodeStatus } from "~/utils/dateCode";
import type {
  ManualReceivingSessionItem,
  ManualReceivingSessionItemInput,
  ManualReceivingSessionOrder,
  ManualReceivingSessionState,
} from "~/services/types";
import ManualEntryModal from "~/components/ManualEntryModal.vue";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import { useDrawnoFallback } from "~/composables/useDrawnoFallback";

// 手動收貨 — SHARED session (owner 2026-12-08): the task lives on the server
// (manual_receiving_sessions) so several operators scan into the SAME task at
// once — CN receiving scan's shared-PDA pattern: every mutation carries the
// session scan_revision (stale → 409 scan_state_changed → reload), the server
// locks the session row, and an SSE event refreshes the other devices.
// One OPEN session at a time: opening the page joins it; 完成/取消 closes it
// for everyone. Completion delegates to the unchanged CN manual receipt.

definePageMeta({ title: "meta.manualReceiving" });

const { t } = useI18n();
const { showToast } = useToast();
const warehouse = useWarehouse();
const { parseRawValue } = useLabelScan();
const errorMessage = useErrorMessage();

const session = ref<ManualReceivingSessionState | null>(null);
const loading = ref(true);
// Flow's label date-code format (GET /config dateCodeFormat): the item-edit
// dialog's YYYYMMDD quick entry converts to this shape — matching the value a
// scanned/decoded label carries.
const { dateCodeFormat } = useFlowSteps();

async function load(): Promise<void> {
  try {
    const res = await warehouse.getCurrentManualSession();
    session.value = res.session;
  } catch (e) {
    showToast(e instanceof Error ? errorMessage(e) : String(e));
  } finally {
    loading.value = false;
  }
}

// Another device mutated the session → refresh (SSE topic /manual-receiving).
useVisibleReload(async () => { await load(); }, ["/manual-receiving"]);

onMounted(load);

/** The single mutation wrapper: sends the current revision, applies the
 *  returned state, and maps the shared-session errors. Returns null on
 *  failure (state already refreshed where needed). */
async function mutate(
  fn: (sessionId: string, revision: number) => Promise<{ session: ManualReceivingSessionState }>
): Promise<ManualReceivingSessionState | null> {
  const s = session.value;
  if (!s) return null;
  try {
    const res = await fn(s.id, s.scanRevision);
    session.value = res.session;
    return res.session;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("scan_state_changed") || msg.includes("manual_session_closed")) {
      await load();
      showToast(t("manualReceiving.sessionUpdated"));
    } else if (msg.includes("label_already_scanned")) {
      showToast(t("manualReceiving.duplicateLabel"));
    } else if (msg.includes("manual_mixed_brand")) {
      showToast(t("manualReceiving.mixedBrand", { brand: session.value?.brand ?? "" }));
    } else if (msg.includes("manual_order_no_exists")) {
      showToast(t("manualReceiving.duplicateOrderNo"));
    } else if (msg.includes("manual_order_has_items")) {
      showToast(t("manualReceiving.orderHasItems"));
    } else {
      showToast(e instanceof Error ? errorMessage(e) : String(e));
    }
    return null;
  }
}

const orders = computed<ManualReceivingSessionOrder[]>(() => session.value?.orders ?? []);
const taskBrand = computed(() => session.value?.brand ?? null);

// NCC drawno fallback (owner 2026-12-14, ad-hoc put-away / picking unified
// parity): a drawing-code label hard-fails decode with drawno_not_found —
// the fallback prompts for the reel's parts-name barcode, learns it via
// POST /scan/drawno-learn, then the ORIGINAL label replays through the
// normal flow. No order targets on a manual session — empty targets let the
// server resolve a unique parts master.
const drawnoFallback = useDrawnoFallback(warehouse, () => []);
const drawnoPrompt = ref<{ raw: string; reason: string } | null>(null);

// The session's supplier profile restricts the hardware decoder to its
// barcode types (same scope as the old local lock). Widened to no
// restriction while the NCC drawno fallback is active — the parts-name
// barcode's symbology (usually Code128) is outside the whitelist.
useSupplierSymbologyScope(
  computed(() =>
    drawnoFallback.active.value ? undefined : session.value?.supplierCode ?? undefined
  )
);

const view = ref<"task" | "scan">("task");
const scanOrderId = ref<string | null>(null);
const scanOrder = computed(() => orders.value.find((o) => o.id === scanOrderId.value) ?? null);

// ---- task view: order numbers ----

const newOrderNo = ref("");

async function addOrder() {
  const orderNo = newOrderNo.value.trim();
  if (!orderNo) return;
  if (!session.value) {
    // First order of a fresh task — join-or-create the shared session.
    try {
      const res = await warehouse.ensureManualSession();
      session.value = res.session;
    } catch (e) {
      showToast(e instanceof Error ? errorMessage(e) : String(e));
      return;
    }
  }
  if (orders.value.some((o) => o.orderNo.trim().toUpperCase() === orderNo.toUpperCase())) {
    showToast(t("manualReceiving.duplicateOrderNo"));
    return;
  }
  const updated = await mutate((id, rev) => warehouse.addManualSessionOrder(id, orderNo, rev));
  if (updated) newOrderNo.value = "";
}

// 修改 order no dialog
const editOrderOpen = ref(false);
const editOrderId = ref<string | null>(null);
const editOrderValue = ref("");

function openEditOrder(order: ManualReceivingSessionOrder) {
  editOrderId.value = order.id;
  editOrderValue.value = order.orderNo;
  editOrderOpen.value = true;
}

async function saveEditOrder() {
  const orderNo = editOrderValue.value.trim();
  const orderId = editOrderId.value;
  if (!orderNo || !orderId) return;
  const updated = await mutate((id, rev) => warehouse.renameManualSessionOrder(id, orderId, orderNo, rev));
  if (updated) editOrderOpen.value = false;
}

async function removeOrder(order: ManualReceivingSessionOrder) {
  await mutate((id, rev) => warehouse.removeManualSessionOrder(id, order.id, rev));
}

// ---- scan view ----

const scanning = ref(false);

function openScan(order: ManualReceivingSessionOrder) {
  scanOrderId.value = order.id;
  view.value = "scan";
}

function backToTask() {
  view.value = "task";
}

function finishScan() {
  if (!scanOrder.value || scanOrder.value.items.length === 0) {
    showToast(t("manualReceiving.noScannedItems"));
    return;
  }
  view.value = "task";
}

// ---- item edit / review dialog ----

const editItemOpen = ref(false);
const editItemIsNew = ref(false);
interface ItemDraft {
  id: string | null;
  partNo: string;
  wclItemNo: string;
  brand?: string;
  supplierCode?: string;
  qty: number;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
  raw: string;
  serialNo: string;
}
const editItemDraft = ref<ItemDraft | null>(null);
// Set when the operator typed a complete 8-digit "date" that is not a real
// calendar date (20261332) — the item is NOT saved in that state.
const editDateCodeError = ref(false);

// Date-code quick entry on the item-edit date-code field (same pattern as
// ManualEntryModal): a complete, real 8-digit date converts to the flow's
// label-format date code; an impossible date (e.g. 20261332) or a 4-digit
// week code that is not plausible under the flow's format reading (wwyy:
// week first) shows an explicit error. Other inputs pass through untouched.
function onEditDateCodeInput() {
  const draft = editItemDraft.value;
  if (!draft) return;
  const result = typedDateCodeStatus(draft.dateCode, dateCodeFormat.value);
  if (result.status === "converted") {
    draft.dateCode = result.code;
    editDateCodeError.value = false;
  } else {
    editDateCodeError.value = result.status === "invalid";
  }
}

function openEditItem(item: ManualReceivingSessionItem) {
  editItemDraft.value = {
    id: item.id,
    partNo: item.partNo,
    wclItemNo: item.wclItemNo ?? "",
    qty: item.qty,
    dateCode: item.dateCode ?? "",
    lotCode: item.lotCode ?? "",
    coo: item.coo ?? "",
    cow: item.cow ?? "",
    raw: item.raw ?? "",
    serialNo: item.serialNo ?? "",
  };
  editDateCodeError.value = false;
  editItemIsNew.value = false;
  editItemOpen.value = true;
}

function openNewItemDraft(draft: Omit<ItemDraft, "id">) {
  editItemDraft.value = { ...draft, id: null };
  editDateCodeError.value = false;
  editItemIsNew.value = true;
  editItemOpen.value = true;
}

async function saveEditItem() {
  const draft = editItemDraft.value;
  const order = scanOrder.value;
  if (!draft || !order) return;
  const partNo = draft.partNo.trim();
  const qty = Number(draft.qty);
  if (editDateCodeError.value) {
    showToast(t("manualEntry.dateCodeFormatInvalid"));
    return;
  }
  if (!partNo || !Number.isInteger(qty) || qty <= 0) {
    showToast(t("manualReceiving.invalidItem"));
    return;
  }
  if (editItemIsNew.value) {
    const updated = await mutate((id, rev) =>
      warehouse.addManualSessionItem(id, {
        orderId: order.id,
        partNo,
        wclItemNo: draft.wclItemNo.trim() || null,
        brand: draft.brand ?? null,
        supplierCode: draft.supplierCode ?? null,
        qty,
        dateCode: draft.dateCode.trim() || null,
        lotCode: draft.lotCode.trim() || null,
        coo: draft.coo.trim() || null,
        cow: draft.cow.trim() || null,
        raw: draft.raw.trim() || null,
        serialNo: draft.serialNo.trim() || null,
      }, rev)
    );
    if (updated) editItemOpen.value = false;
  } else if (draft.id) {
    const updated = await mutate((id, rev) =>
      warehouse.updateManualSessionItem(id, draft.id!, {
        partNo,
        wclItemNo: draft.wclItemNo.trim() || null,
        qty,
        dateCode: draft.dateCode.trim() || null,
        lotCode: draft.lotCode.trim() || null,
        coo: draft.coo.trim() || null,
        cow: draft.cow.trim() || null,
      }, rev)
    );
    if (updated) editItemOpen.value = false;
  }
}

async function deleteItem(item: ManualReceivingSessionItem) {
  await mutate((id, rev) => warehouse.removeManualSessionItem(id, item.id, rev));
}

// ---- scanning ----

async function handleRawScan(raw: string): Promise<boolean | void> {
  const order = scanOrder.value;
  if (!order) return false;
  const value = raw.trim();
  if (!value) return false;
  scanning.value = true;
  try {
    const result = await parseRawValue(value);
    const parsed = result.parsed;
    if (!parsed.itemId) {
      showToast(t("manualReceiving.noPartNo"));
      return false;
    }
    const scanBrand = result.supplier
      ? (result.supplier.brands?.length === 1 ? result.supplier.brands[0] : result.supplier.code)
      : undefined;
    if (scanBrand && taskBrand.value && taskBrand.value !== scanBrand) {
      showToast(t("manualReceiving.mixedBrand", { brand: taskBrand.value }));
      return false;
    }
    // Display the canonical master keys resolved from the parts table — the
    // client-side single-brand derivation (<brand>/<mpn>) is only a guess and
    // is wrong for e.g. TE (TE-AMP(<pn>)). Unknown parts keep the parsed
    // values; the commit re-resolves against the master regardless.
    let master: { partNo: string; wclItemNo: string } | null = null;
    try {
      master = await warehouse.lookupAdHocPutAwayPart(parsed.itemId);
    } catch {
      master = null;
    }
    const draft = {
      partNo: master?.partNo ?? parsed.itemId,
      wclItemNo: master?.wclItemNo ?? parsed.wclItemNo ?? "",
      brand: scanBrand ?? taskBrand.value ?? undefined,
      supplierCode: result.supplier?.code,
      qty: parsed.qty ?? 0,
      dateCode: parsed.dateCode ?? "",
      lotCode: parsed.lotCode ?? "",
      coo: parsed.coo ?? "",
      cow: parsed.cow ?? "",
      raw: value,
      serialNo: parsed.serialNo ?? "",
    };
    // The label gave no qty → the operator must confirm the row by hand.
    if (draft.qty > 0) {
      await mutate((id, rev) =>
        warehouse.addManualSessionItem(id, {
          orderId: order.id,
          partNo: draft.partNo,
          wclItemNo: draft.wclItemNo || null,
          brand: draft.brand ?? null,
          supplierCode: draft.supplierCode ?? null,
          qty: draft.qty,
          dateCode: draft.dateCode || null,
          lotCode: draft.lotCode || null,
          coo: draft.coo || null,
          cow: draft.cow || null,
          raw: draft.raw || null,
          serialNo: draft.serialNo || null,
        }, rev)
      );
    } else {
      openNewItemDraft(draft);
    }
    return true;
  } catch (e) {
    // NCC drawno fallback (owner 2026-12-14): the drawno_not_found hard
    // error becomes the actionable parts-name prompt — the scan is handled
    // (no scanner error-bubble/beep); other errors rethrow to the toast.
    if (drawnoFallback.start(e, value)) {
      drawnoPrompt.value = {
        raw: value,
        reason: t("picking.scanSession.drawnoFallbackPrompt", {
          drawingNo: drawnoFallback.fallback.value?.drawingNo ?? "",
        }),
      };
      return true;
    }
    showToast(e instanceof Error ? e.message : String(e));
    return false;
  } finally {
    scanning.value = false;
  }
}

// Parts-name scan while the NCC drawno fallback is active (gun + camera
// share it): learn the drawing-code association; on success replay the
// ORIGINAL label through the normal flow; on failure keep the fallback
// active and surface the server reason in the prompt.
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
    return (await handleRawScan(outcome.replay)) === true;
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

// Hardware scan handler: while the NCC drawno fallback is active, the scan
// is the reel's parts-name barcode — learn it, then replay the original
// label (the symbology scope is widened while the mode is on).
async function handleHardwareScan(rawValue: string): Promise<boolean | void> {
  if (drawnoFallback.active.value) return await handleFallbackScan(rawValue);
  return handleRawScan(rawValue);
}

useHardwareScanner({
  enabled: () => view.value === "scan" && !editItemOpen.value && !scanning.value && !manualEntryOpen.value,
  onScan: handleHardwareScan,
});

// ---- manual entry (products without a QR code) ----

const manualEntryOpen = ref(false);

async function commitManualEntry(payload: {
  partNo: string;
  qty: number;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
}) {
  const order = scanOrder.value;
  if (!order) return;
  let wclItemNo = payload.partNo;
  let brand = taskBrand.value ?? undefined;
  try {
    const master = await warehouse.lookupAdHocPutAwayPart(payload.partNo);
    if (master) {
      wclItemNo = master.wclItemNo || wclItemNo;
      brand = brand ?? master.brand;
    }
  } catch { /* unknown part — the commit re-resolves server-side */ }
  await mutate((id, rev) =>
    warehouse.addManualSessionItem(id, {
      orderId: order.id,
      partNo: payload.partNo,
      wclItemNo,
      brand: brand ?? null,
      qty: payload.qty,
      dateCode: payload.dateCode || null,
      lotCode: payload.lotCode || null,
      coo: payload.coo || null,
      cow: payload.cow || null,
      raw: null,
    }, rev)
  );
}

async function onCameraScan() {
  const capture = await captureLabel();
  if (!capture) return;
  await handleHardwareScan(captureRawLabelValue(capture));
}

// ---- task footer: cancel / finish ----

const submitting = ref(false);
const confirmDiscardOpen = ref(false);
const confirmFinishOpen = ref(false);

const canFinish = computed(
  () => orders.value.length > 0 && orders.value.every((o) => o.items.length > 0) && !!taskBrand.value
);

function cancelTask() {
  if (!session.value || orders.value.length === 0) {
    navigateTo("/");
    return;
  }
  confirmDiscardOpen.value = true;
}

async function discardTask() {
  confirmDiscardOpen.value = false;
  if (session.value) {
    await mutate((id, rev) => warehouse.cancelManualSession(id, rev));
  }
  await navigateTo("/");
}

async function submit() {
  const s = session.value;
  if (!canFinish.value || submitting.value || !s) return;
  submitting.value = true;
  try {
    await warehouse.completeManualSession(s.id, s.scanRevision);
    session.value = null;
    showToast(t("manualReceiving.submitted"));
    await navigateTo("/put-away");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("scan_state_changed") || msg.includes("manual_session_closed")) {
      await load();
      showToast(t("manualReceiving.sessionUpdated"));
    } else if (msg.includes("manual_brand_required")) {
      showToast(t("manualReceiving.brandRequired"));
    } else {
      showToast(e instanceof Error ? errorMessage(e) : String(e));
    }
  } finally {
    submitting.value = false;
    confirmFinishOpen.value = false;
  }
}

function orderTotal(order: ManualReceivingSessionOrder): number {
  return order.items.reduce((sum, i) => sum + i.qty, 0);
}
</script>

<template>
  <div class="manual-receiving">
    <!-- Task view -->
    <template v-if="view === 'task'">
      <p class="shared-hint">{{ $t("manualReceiving.sharedHint") }}</p>

      <div class="add-order">
        <label class="add-order__label" for="mr-order-no">{{ $t("manualReceiving.addOrderNo") }}</label>
        <div class="add-order__row">
          <input
            id="mr-order-no"
            v-model="newOrderNo"
            class="add-order__input"
            type="text"
            :placeholder="$t('manualReceiving.addOrderNoPlaceholder')"
            @keydown.enter.prevent="addOrder"
          />
          <button class="btn" :disabled="!newOrderNo.trim()" @click="addOrder">
            {{ $t("manualReceiving.confirm") }}
          </button>
        </div>
      </div>

      <EmptyState v-if="!loading && orders.length === 0" :message="$t('manualReceiving.noOrders')" />

      <div v-for="order in orders" :key="order.id" class="order-card">
        <div class="order-card__head">
          <span class="order-card__no">
            {{ order.orderNo }}
            <span v-if="order.items.length" class="order-card__progress">
              ({{ order.items.length }}{{ $t("manualReceiving.boxUnit") }}/{{ formatCompactQtyUpper(orderTotal(order)) }})
            </span>
          </span>
          <span class="order-card__actions">
            <button class="btn btn--ghost btn--small" @click="openEditOrder(order)">
              {{ $t("manualReceiving.edit") }}
            </button>
            <button class="btn btn--ghost btn--small" @click="removeOrder(order)">
              {{ $t("manualReceiving.delete") }}
            </button>
            <button class="btn btn--small" @click="openScan(order)">
              {{ $t("actions.scan") }}
            </button>
          </span>
        </div>
        <ul v-if="order.items.length" class="order-card__items">
          <li v-for="item in order.items" :key="item.id" class="order-card__item">
            <span class="item-part">{{ item.wclItemNo || item.partNo }}</span>
            <span class="item-meta">
              {{ item.dateCode || "—" }} · {{ formatCompactQtyUpper(item.qty) }}
              <template v-if="item.scannedByName"> · {{ item.scannedByName }}</template>
            </span>
          </li>
        </ul>
      </div>

      <div class="footer">
        <button class="btn btn--ghost" @click="cancelTask">{{ $t("actions.cancel") }}</button>
        <button
          class="btn"
          :disabled="!canFinish || submitting"
          @click="confirmFinishOpen = true"
        >
          {{ submitting ? $t("actions.confirming") : $t("manualReceiving.finish") }}
        </button>
      </div>
    </template>

    <!-- Scan view -->
    <template v-else>
      <p class="scan-banner">{{ $t("manualReceiving.scannedTo", { orderNo: scanOrder?.orderNo }) }}</p>

      <!-- NCC drawno fallback (ad-hoc put-away / picking unified parity):
           after a drawno_not_found decode error the operator is prompted to
           scan the reel's parts-name barcode; on success the ORIGINAL label
           replays through the normal flow automatically. -->
      <div v-if="drawnoFallback.active.value" class="shelf-banner drawno-fallback-banner">
        <span class="shelf-banner__label">
          {{ $t('picking.scanSession.drawnoFallbackBanner', { drawingNo: drawnoFallback.fallback.value?.drawingNo ?? '' }) }}
        </span>
        <button
          type="button"
          class="shelf-banner__clear"
          :aria-label="$t('picking.scanSession.drawnoFallbackCancel')"
          @click="cancelFallback"
        >
          ✕
        </button>
      </div>

      <EmptyState v-if="!scanOrder || scanOrder.items.length === 0" :message="$t('manualReceiving.noScannedItems')" />

      <ul v-else class="scan-items">
        <li v-for="item in scanOrder.items" :key="item.id" class="scan-item">
          <div class="scan-item__main">
            <span class="item-part">{{ item.wclItemNo || item.partNo }}</span>
            <span class="item-meta">
              {{ item.dateCode || "—" }} · {{ formatCompactQtyUpper(item.qty) }}
              <template v-if="item.scannedByName"> · {{ item.scannedByName }}</template>
            </span>
          </div>
          <span class="scan-item__actions">
            <button class="btn btn--ghost btn--small" @click="openEditItem(item)">
              {{ $t("manualReceiving.edit") }}
            </button>
            <button class="btn btn--danger btn--small" @click="deleteItem(item)">
              {{ $t("manualReceiving.delete") }}
            </button>
          </span>
        </li>
      </ul>

      <ScanFab :loading="scanning" @click="onCameraScan" />

      <div class="footer">
        <button class="btn btn--ghost" @click="manualEntryOpen = true">{{ $t("manualEntry.title") }}</button>
        <button class="btn btn--ghost" @click="backToTask">{{ $t("actions.back") }}</button>
        <button class="btn" :disabled="!scanOrder || scanOrder.items.length === 0" @click="finishScan">
          {{ $t("manualReceiving.finishScan") }}
        </button>
      </div>
    </template>

    <!-- Manual entry: key one item by hand — posted straight to the shared
         session. -->
    <ManualEntryModal
      v-model="manualEntryOpen"
      :items="[]"
      :commit="commitManualEntry"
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

    <!-- Edit order no dialog -->
    <div v-if="editOrderOpen" class="modal-backdrop" @click.self="editOrderOpen = false">
      <div class="modal">
        <h3 class="modal__title">{{ $t("manualReceiving.editOrderNo") }}</h3>
        <input v-model="editOrderValue" class="modal__input" type="text" @keydown.enter.prevent="saveEditOrder" />
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="editOrderOpen = false">{{ $t("actions.cancel") }}</button>
          <button class="btn" :disabled="!editOrderValue.trim()" @click="saveEditOrder">
            {{ $t("manualReceiving.confirm") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Edit / review item dialog -->
    <div v-if="editItemOpen && editItemDraft" class="modal-backdrop" @click.self="editItemOpen = false">
      <div class="modal">
        <h3 class="modal__title">{{ $t("manualReceiving.editItem") }}</h3>
        <label class="modal__field">
          <span>{{ $t("manualReceiving.fields.partNo") }}</span>
          <input v-model="editItemDraft.partNo" class="modal__input" type="text" />
        </label>
        <label class="modal__field">
          <span>{{ $t("manualReceiving.fields.wclItemNo") }}</span>
          <input v-model="editItemDraft.wclItemNo" class="modal__input" type="text" />
        </label>
        <label class="modal__field">
          <span>{{ $t("manualReceiving.fields.qty") }}</span>
          <input v-model.number="editItemDraft.qty" class="modal__input" type="number" inputmode="numeric" min="1" step="1" />
        </label>
        <label class="modal__field">
          <span>{{ $t("manualReceiving.fields.dateCode") }}</span>
          <input
            v-model="editItemDraft.dateCode"
            class="modal__input"
            type="text"
            inputmode="numeric"
            pattern="[0-9]*"
            :class="{ 'modal__input--error': editDateCodeError }"
            @input="onEditDateCodeInput"
          />
          <span v-if="editDateCodeError" class="modal__error">{{ /^\d{4}$/.test(editItemDraft.dateCode.trim()) ? $t("manualEntry.dateCodeFormatInvalid") : $t("manualEntry.dateCodeInvalid") }}</span>
        </label>
        <label class="modal__field">
          <span>{{ $t("manualReceiving.fields.lotCode") }}</span>
          <input v-model="editItemDraft.lotCode" class="modal__input" type="text" />
        </label>
        <label class="modal__field">
          <span>{{ $t("manualReceiving.fields.coo") }}</span>
          <input v-model="editItemDraft.coo" class="modal__input" type="text" />
        </label>
        <label class="modal__field">
          <span>{{ $t("manualReceiving.fields.cow") }}</span>
          <input v-model="editItemDraft.cow" class="modal__input" type="text" />
        </label>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="editItemOpen = false">{{ $t("actions.cancel") }}</button>
          <button class="btn" @click="saveEditItem">{{ $t("manualReceiving.confirm") }}</button>
        </div>
      </div>
    </div>

    <!-- Discard confirm (shared: closes the task for EVERYONE) -->
    <div v-if="confirmDiscardOpen" class="modal-backdrop" @click.self="confirmDiscardOpen = false">
      <div class="modal">
        <p>{{ $t("manualReceiving.confirmDiscardShared") }}</p>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="confirmDiscardOpen = false">{{ $t("actions.cancel") }}</button>
          <button class="btn btn--danger" @click="discardTask">{{ $t("manualReceiving.confirm") }}</button>
        </div>
      </div>
    </div>

    <!-- Finish confirm -->
    <div v-if="confirmFinishOpen" class="modal-backdrop" @click.self="confirmFinishOpen = false">
      <div class="modal">
        <p>{{ $t("manualReceiving.confirmFinish") }}</p>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="confirmFinishOpen = false">{{ $t("actions.cancel") }}</button>
          <button class="btn" :disabled="submitting" @click="submit">
            {{ submitting ? $t("actions.confirming") : $t("manualReceiving.confirm") }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.manual-receiving {
  padding-bottom: 4.5rem;
}
/* NCC drawno fallback banner (ad-hoc put-away / picking unified parity) */
.shelf-banner {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  background: var(--primary);
  color: white;
  border-radius: var(--radius);
  font-size: 0.9375rem;
  margin-bottom: 0.75rem;
}
.shelf-banner__label {
  font-weight: 600;
  opacity: 0.9;
}
.shelf-banner__clear {
  background: rgba(255, 255, 255, 0.2);
  border: none;
  color: white;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 50%;
  font-size: 0.875rem;
  cursor: pointer;
}
.drawno-fallback-banner {
  background: #fef3c7;
  color: #92400e;
}
.shared-hint {
  margin: 0 0 0.75rem;
  font-size: 0.8125rem;
  color: var(--muted);
}
.add-order__label {
  display: block;
  font-size: 0.85rem;
  color: var(--muted);
  margin-bottom: 0.25rem;
}
.add-order__row {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 1rem;
}
.add-order__input {
  flex: 1;
  min-width: 0;
  padding: 0.625rem 0.875rem;
  font-size: 1rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--surface);
}
.order-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 0.75rem;
  margin-bottom: 0.75rem;
}
.order-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.order-card__no {
  font-weight: 700;
}
.order-card__progress {
  color: var(--muted);
  font-weight: 400;
  font-size: 0.85rem;
}
.order-card__actions {
  display: flex;
  gap: 0.375rem;
}
.order-card__items {
  list-style: none;
  margin: 0.5rem 0 0;
  padding: 0.5rem 0 0;
  border-top: 1px solid var(--border);
  display: grid;
  gap: 0.25rem;
}
.order-card__item {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.875rem;
}
.item-part {
  font-weight: 600;
  word-break: break-all;
}
.item-meta {
  color: var(--muted);
  min-width: 0;
  overflow-wrap: anywhere;
}
.scan-banner {
  font-weight: 600;
  margin: 0 0 0.75rem;
}
.scan-items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.5rem;
}
.scan-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 0.625rem 0.75rem;
}
.scan-item__main {
  display: grid;
  gap: 0.125rem;
  min-width: 0;
}
.scan-item__actions {
  display: flex;
  gap: 0.375rem;
  flex-shrink: 0;
}
.footer {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding: 0.75rem 1rem;
  background: var(--surface);
  border-top: 1px solid var(--border);
}
/* Lift the camera FAB clear of the fixed confirm footer (footer ≈ 4rem tall). */
:deep(.scan-fab) {
  bottom: 4.75rem;
}
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.modal {
  background: var(--surface);
  border-radius: 1rem;
  padding: 1rem;
  width: 100%;
  max-width: 22rem;
  display: grid;
  gap: 0.75rem;
}
.modal__title {
  margin: 0;
  font-size: 1rem;
}
.modal__field {
  display: grid;
  gap: 0.25rem;
  font-size: 0.85rem;
  color: var(--muted);
}
.modal__input {
  padding: 0.5rem 0.75rem;
  font-size: 1rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  width: 100%;
  box-sizing: border-box;
}
.modal__input--error {
  border-color: var(--danger, #dc2626);
}
.modal__error {
  font-size: 0.8rem;
  color: var(--danger, #dc2626);
}
.modal__actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}
</style>
