<script setup lang="ts">
import CountrySelect from "~/components/CountrySelect.vue";
import SearchableSelect from "~/components/SearchableSelect.vue";
import { captureLabel, captureRawLabelValue } from "~/composables/useLabelScan";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import type { ParsedFields } from "~/utils/parseOcrScan";
import { typedDateCodeStatus } from "~/utils/dateCode";
import { normalizePartNo } from "~/utils/text";
import { newClientRequestId } from "~/utils/clientRequestId";
import { isUnknownCommitOutcome } from "~/utils/commitOutcome";

// Manual label entry (手動輸入收貨, spec
// docs/superpowers/specs/2026-11-25-manual-entry-receiving-design.md): for
// products without a QR code the operator keys the label fields in and the
// parent commits them through the flow's own scan endpoint — the modal only
// owns the fields and the two modes.
//
// Part No: searchable dropdown (SearchableSelect, like ad-hoc-put-away) over
// the parent's candidate list; free text when no candidates (manual-receiving,
// where the parts-master search needs the typed input). A product QR scan
// (hardware or camera) fills the part and the label's batch fields via
// /scan/decode — a different part resets the previous label's date/lot/qty
// (they belong to the old label), the same part refreshes only the fields
// the label carries —
// in scan mode it also credits one box (parsed qty, else QTY/盒); an
// unresolved scan credits one box of the selected part.
//
// Two modes:
// - boxes: 箱數 × QTY/盒 committed once on 完成.
// - scan: every box scan commits immediately (the parent's commit is the API
//   call); records + running total shown, 完成 just closes. Raw scan values
//   are never sent — the fields typed/scanned here are the source of truth.
// simpleQty replaces both with a single 數量 field committed on 完成
// (shelf-exchange: one qty, no box math).
// boxesOnly keeps the boxes fields but hides the mode tabs (ad-hoc
// put-away: the page has its own scan intake — a per-scan commit tab
// inside the modal would double-track the batch; scans in the modal fill
// the fields only).
type ManualEntryPayload = { partNo: string; qty: number; dateCode: string; lotCode: string; coo: string; cow: string };
type IdempotentManualPayload = ManualEntryPayload & { clientScanId: string };
interface PendingManualRequest {
  clientScanId: string;
  payload: IdempotentManualPayload;
  mode: "boxes" | "scan";
  part: string;
  qty: number;
}

const props = defineProps<{
  modelValue: boolean;
  /** Part candidates: {value: partNo, label: display, brand?}. Empty = free entry. */
  items: { value: string; label: string; brand?: string }[];
  /** Commit one entry (qty = total units). Throws on failure. */
  commit: (payload: ManualEntryPayload & { clientScanId?: string }) => Promise<void>;
  /** Single 數量 field instead of the box-count / per-box-scan modes. */
  simpleQty?: boolean;
  /** Boxes fields without the mode tabs — no scan mode, so a scan only
   *  fills the fields (never credits a box). */
  boxesOnly?: boolean;
  /** Brand pre-selected on open (e.g. the parent page's current brand).
   *  Read once per open; the operator can still change it in the modal. */
  initialBrand?: string;
  /** CN scan only: freeze request IDs and enable uncertain-outcome retry. */
  idempotent?: boolean;
  reconcileRequest?: (clientScanId: string) => Promise<boolean>;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "committed"): void;
}>();

const { t } = useI18n();
const { showToast } = useToast();
const { parseRawValue } = useLabelScan();
const warehouse = useWarehouse();
// Flow's label date-code format (GET /config dateCodeFormat): YYYYMMDD quick
// entries convert to this shape — the same format the backend's manual-entry
// commit boundary expects (toCanonicalDateCode server-side).
const { dateCodeFormat } = useFlowSteps();

// Free-entry mode (no candidates, e.g. manual-receiving): suggestions come
// from the parts master — debounced GET /parts?search= (server-side ILIKE,
// capped at 50 rows). Declared below partNo.
const remoteParts = ref<{ value: string; label: string; brand?: string }[]>([]);
let searchTimer: ReturnType<typeof setTimeout> | undefined;

const mode = ref<"boxes" | "scan">("boxes");
const brand = ref("");
const brandOptions = ref<string[]>([]);
/** partNos covered by the selected brand (parts master) — narrows the part
 *  candidates in flows whose order items carry no brand (receiving/CN). */
const brandPartSet = ref<Set<string> | null>(null);
const partNo = ref("");
const partTouched = ref(false);
const dateCode = ref("");
// Set when the operator typed a complete 8-digit "date" that is not a real
// calendar date (20261332) — the value is NOT auto-committed in that state.
const dateCodeError = ref(false);
const lotCode = ref("");
const coo = ref("");
const cow = ref("");
const qtyPerBox = ref<number | null>(null);
const boxCount = ref<number | null>(null);
const committing = ref(false);
const scanning = ref(false);
const checking = ref(false);
const pendingRequest = ref<PendingManualRequest | null>(null);
// Committed records in scan mode (local echo only — the server credited them).
const records = ref<{ uid: number; part: string; qty: number }[]>([]);
let nextUid = 1;

// Free-entry mode: re-search the parts master as the operator types (the
// selected brand narrows the search server-side). Every partNo change also
// reverse-fills the brand dropdown — locally from candidate items that carry
// a brand, else from the parts master (normalized compare: the order item's
// part_no can normalize differently from the master's, e.g. AMP(...) vs
// TE-AMP(...)).
function queuePartSearch(q: string) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void searchParts(q), 300);
}

async function searchParts(q: string) {
  try {
    const parts = await warehouse.getParts({ search: q, brand: brand.value || undefined });
    remoteParts.value = parts.map((p) => ({
      // The field is WCL Part No: the picked value IS the wcl item no
      // (fallback partNo when the master row has none) — the flows'
      // servers match part_no/wcl_item_no interchangeably and the
      // manual-receipt commit re-resolves the canonical partNo.
      value: p.wclItemNo || p.partNo,
      // Label = the wcl item no only (no description) — the dropdown shows
      // exactly what the field stores.
      label: p.wclItemNo || p.partNo,
      brand: p.brand ?? "",
    }));
    // Reverse-fill: picking a part sets the brand dropdown (the reverse
    // direction of brand → part filtering).
    const normQ = normalizePartNo(q);
    const exact = parts.find(
      (p) =>
        normalizePartNo(p.wclItemNo || p.partNo) === normQ ||
        normalizePartNo(p.partNo) === normQ
    );
    if (exact?.brand && brand.value !== exact.brand) brand.value = exact.brand;
  } catch {
    remoteParts.value = [];
  }
}

/** Free-entry mode: the select's search box drives the debounced server-side
 *  search while typing (the old typed input's behavior, fed via @query). */
function onPartQuery(q: string) {
  const trimmed = q.trim();
  if (trimmed.length < 2) return; // short queries stay local-filtered
  queuePartSearch(trimmed);
}

watch(
  [() => partNo.value, () => brand.value],
  ([value], [prevValue]) => {
    if (value === prevValue) return; // brand changed → candidate filter handles it
    const q = value.trim();
    if (q.length < 2) {
      remoteParts.value = [];
      return;
    }
    const normQ = normalizePartNo(q);
    // Immediate local reverse-fill from candidate items carrying a brand.
    const local = props.items.find(
      (i) => i.brand && (normalizePartNo(i.value) === normQ || normalizePartNo(i.label) === normQ)
    );
    if (local?.brand && brand.value !== local.brand) brand.value = local.brand;
    queuePartSearch(q);
  }
);

// Brand → part narrowing: candidates mode intersects the order items with the
// brand's parts master rows; free mode just passes the brand to the search.
watch(
  () => brand.value,
  async (b) => {
    brandPartSet.value = null;
    if (!b || !props.items.length) return;
    try {
      const parts = await warehouse.getParts({ brand: b });
      brandPartSet.value = new Set(parts.map((p) => p.partNo));
    } catch {
      brandPartSet.value = null;
    }
  }
);

// Brand dropdown list: distinct brands from the parts master (cached service).
watch(
  () => props.modelValue,
  async (open) => {
    if (!open || brandOptions.value.length) return;
    try {
      brandOptions.value = await warehouse.getAdHocPutAwayBrands();
    } catch {
      brandOptions.value = [];
    }
  },
  { immediate: true }
);

/** Part options narrowed by the selected brand when one is set. */
const visibleItems = computed(() => {
  if (!brand.value || !brandPartSet.value) return props.items;
  const narrowed = props.items.filter((i) => brandPartSet.value!.has(i.value));
  return narrowed.length ? narrowed : props.items;
});

const partLabel = computed(() => {
  const hit = props.items.find((i) => i.value === partNo.value);
  return hit?.label ?? partNo.value;
});
const scanTotal = computed(() => records.value.reduce((sum, r) => sum + r.qty, 0));
const groupedRecords = computed(() => {
  const map = new Map<string, { part: string; count: number; qty: number }>();
  for (const r of records.value) {
    const row = map.get(r.part) ?? { part: r.part, count: 0, qty: 0 };
    row.count += 1;
    row.qty += r.qty;
    map.set(r.part, row);
  }
  return [...map.values()];
});
const boxesTotal = computed(() => {
  const perBox = Number(qtyPerBox.value);
  const boxes = Number(boxCount.value);
  if (!Number.isInteger(perBox) || perBox <= 0 || !Number.isInteger(boxes) || boxes <= 0) return null;
  return perBox * boxes;
});

const partFilled = computed(() =>
  props.items.length === 0 ? partNo.value.trim() !== "" : partNo.value !== ""
);
const fieldsValid = computed(() => {
  const perBox = Number(qtyPerBox.value);
  return partFilled.value && Number.isInteger(perBox) && perBox > 0;
});

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      mode.value = "boxes";
      brand.value = props.initialBrand ?? "";
      brandPartSet.value = null;
      partTouched.value = false;
      partNo.value = props.items.length === 1 ? props.items[0].value : "";
      dateCode.value = "";
      dateCodeError.value = false;
      lotCode.value = "";
      coo.value = "";
      cow.value = "";
      qtyPerBox.value = null;
      boxCount.value = null;
      records.value = [];
      remoteParts.value = [];
      clearTimeout(searchTimer);
      committing.value = false;
      checking.value = false;
      pendingRequest.value = null;
    }
  }
);

function close() {
  if (pendingRequest.value) {
    showToast(t("manualEntry.retryRequired"));
    return;
  }
  emit("update:modelValue", false);
}

// Date-code quick entry on the date-code field (same pattern as the
// ad-hoc put-away batch / item inline date-code inputs): a complete, real
// 8-digit date immediately converts to the flow's label-format date code;
// an impossible date (e.g. 20261332) or a 4-digit week code that is not
// plausible under the flow's format reading (wwyy: week first — e.g.
// 5026 = week 50 of 2026) shows an explicit error instead of silently
// committing. Other inputs pass through untouched. Scan fills bypass this
// handler (no input event), so scanned label codes are never rewritten.
function onDateCodeInput() {
  const result = typedDateCodeStatus(dateCode.value, dateCodeFormat.value);
  if (result.status === "converted") {
    dateCode.value = result.code;
    dateCodeError.value = false;
  } else {
    dateCodeError.value = result.status === "invalid";
  }
}

function payload(qty: number) {
  return { partNo: partNo.value.trim(), qty, dateCode: dateCode.value.trim(), lotCode: lotCode.value.trim(), coo: coo.value, cow: cow.value };
}

function createPendingRequest(qty: number): PendingManualRequest {
  const clientScanId = newClientRequestId();
  return {
    clientScanId,
    payload: { ...payload(qty), clientScanId },
    mode: mode.value,
    part: partLabel.value,
    qty,
  };
}

function completePendingRequest(request: PendingManualRequest): void {
  if (pendingRequest.value?.clientScanId !== request.clientScanId) return;
  pendingRequest.value = null;
  if (request.mode === "scan") {
    records.value.push({ uid: nextUid++, part: request.part, qty: request.qty });
    emit("committed");
  } else {
    emit("committed");
    close();
  }
}

function handleCommitFailure(error: unknown, request: PendingManualRequest | null): void {
  if (request && isUnknownCommitOutcome(error)) {
    pendingRequest.value = request;
    showToast(t("manualEntry.outcomeUnknown"));
    return;
  }
  pendingRequest.value = null;
  showToast(error instanceof Error ? error.message : String(error));
}

async function commitBoxes() {
  partTouched.value = true;
  const total = props.simpleQty ? Number(qtyPerBox.value) : boxesTotal.value;
  if (dateCodeError.value) return;
  if (!fieldsValid.value || !Number.isInteger(total) || (total as number) <= 0 || committing.value || pendingRequest.value) return;
  const request = props.idempotent ? createPendingRequest(total as number) : null;
  pendingRequest.value = request;
  committing.value = true;
  try {
    await props.commit(request?.payload ?? payload(total as number));
    if (request) completePendingRequest(request);
    else {
      emit("committed");
      close();
    }
  } catch (e) {
    handleCommitFailure(e, request);
  } finally {
    committing.value = false;
  }
}

/** Commit one box for the currently selected part (qty defaults to QTY/盒). */
async function commitOneBox(qty?: number): Promise<boolean> {
  const perBox = Number(qtyPerBox.value);
  const boxQty = qty ?? perBox;
  if (dateCodeError.value) return false;
  if (!partFilled.value || !Number.isInteger(boxQty) || boxQty <= 0 || committing.value || scanning.value || pendingRequest.value) {
    return false;
  }
  const request = props.idempotent ? createPendingRequest(boxQty) : null;
  pendingRequest.value = request;
  scanning.value = true;
  try {
    await props.commit(request?.payload ?? payload(boxQty));
    if (request) completePendingRequest(request);
    else {
      records.value.push({ uid: nextUid++, part: partLabel.value, qty: boxQty });
      emit("committed");
    }
    return true;
  } catch (e) {
    handleCommitFailure(e, request);
    return false;
  } finally {
    scanning.value = false;
  }
}

async function retryPendingRequest(): Promise<void> {
  const request = pendingRequest.value;
  if (!request || checking.value || committing.value || scanning.value) return;
  checking.value = true;
  try {
    let reconciled = false;
    if (props.reconcileRequest) {
      try {
        reconciled = await props.reconcileRequest(request.clientScanId);
      } catch {
        // A failed refresh is still safe to follow with the same idempotent POST.
      }
    }
    if (reconciled) {
      completePendingRequest(request);
      return;
    }
    if (request.mode === "boxes") committing.value = true;
    else scanning.value = true;
    try {
      await props.commit(request.payload); // exact frozen body + request ID
      completePendingRequest(request);
    } catch (e) {
      handleCommitFailure(e, request);
    } finally {
      committing.value = false;
      scanning.value = false;
    }
  } finally {
    checking.value = false;
  }
}

async function discardPendingRequest(): Promise<void> {
  const request = pendingRequest.value;
  if (!request || checking.value) return;
  checking.value = true;
  try {
    if (props.reconcileRequest && await props.reconcileRequest(request.clientScanId)) {
      completePendingRequest(request);
      return;
    }
    pendingRequest.value = null;
    showToast(t("manualEntry.requestDiscarded"));
  } catch (e) {
    // A failed refresh cannot prove non-commit; keep the safe pending state.
    showToast(e instanceof Error ? e.message : String(e));
  } finally {
    checking.value = false;
  }
}

/**
 * A scanned label (hardware or camera). Decodes through /scan/decode: a
 * recognized part fills the Part No + empty batch fields — in scan mode it
 * also credits one box (parsed qty, else QTY/盒). An unrecognized scan only
 * credits a box in scan mode (previous behavior); in boxes mode it's an error.
 */
// Focus-aware scanning: when a text input is focused, a scan fills THAT
// input only (no box credit, no other actions) — the operator is editing,
// not counting boxes.
const focusedField = ref<"partNo" | "dateCode" | "lotCode" | null>(null);

async function handleModalScan(raw: string): Promise<boolean> {
  const value = raw.trim();
  if (!value || committing.value || scanning.value || checking.value || pendingRequest.value) return false;
  let parsed: ParsedFields | null = null;
  try {
    // Pass the modal's selected brand as decode context — brand-scoped QR
    // templates (e.g. koa) only resolve when their brand is in the hint.
    parsed = (await parseRawValue(value, undefined, brand.value ? [brand.value] : undefined)).parsed;
  } catch {
    parsed = null;
  }
  const scannedPart = parsed?.itemId || parsed?.wclItemNo || "";
  if (focusedField.value === "partNo") {
    // Resolve the scanned identity to the parts master's wcl item no — the
    // field is WCL Part No, not the label's raw part no.
    let resolved = scannedPart || value;
    if (scannedPart) {
      try {
        const master = await warehouse.lookupAdHocPutAwayPart(scannedPart);
        if (master?.wclItemNo) resolved = master.wclItemNo;
      } catch { /* unknown part — keep the scanned identity */ }
    }
    partNo.value = resolved;
    partTouched.value = false;
    return true;
  }
  if (focusedField.value === "dateCode") {
    if (parsed?.dateCode) dateCode.value = parsed.dateCode;
    else dateCode.value = value;
    dateCodeError.value = false;
    return true;
  }
  if (focusedField.value === "lotCode") {
    if (parsed?.lotCode) lotCode.value = parsed.lotCode;
    else lotCode.value = value;
    return true;
  }
  if (scannedPart) {
    // Resolve the scanned identity to the parts master's wcl item no — the
    // field is WCL Part No, not the label's raw part no.
    let resolved = scannedPart;
    try {
      const master = await warehouse.lookupAdHocPutAwayPart(scannedPart);
      if (master?.wclItemNo) resolved = master.wclItemNo;
    } catch { /* unknown part — keep the scanned identity */ }
    // Scan truth (label carries it) + stale-data guard: a scan of a
    // DIFFERENT part means the previous label's batch data is no longer
    // valid — reset date/lot to the new label's values (or empty) and take
    // the new label's per-box qty, so a second scan can never commit the
    // first label's date/lot. A scan of the SAME part (next box/reel)
    // refreshes only the fields the label itself carries, so values the
    // operator pre-typed for fields the label lacks survive.
    const partChanged = partNo.value !== resolved;
    partNo.value = resolved;
    partTouched.value = false;
    if (partChanged) {
      dateCode.value = parsed?.dateCode ?? "";
      lotCode.value = parsed?.lotCode ?? "";
      qtyPerBox.value = parsed?.qty && parsed.qty > 0 ? parsed.qty : null;
    } else {
      if (parsed?.dateCode) dateCode.value = parsed.dateCode;
      dateCodeError.value = false;
      if (parsed?.lotCode) lotCode.value = parsed.lotCode;
      if (!qtyPerBox.value && parsed?.qty && parsed.qty > 0) qtyPerBox.value = parsed.qty;
    }
    if (!coo.value && parsed?.coo) coo.value = parsed.coo;
    if (!cow.value && parsed?.cow) cow.value = parsed.cow;
    if (mode.value !== "scan") return true;
    const qty = parsed?.qty && parsed.qty > 0 ? parsed.qty : Number(qtyPerBox.value);
    if (!Number.isInteger(qty) || qty <= 0) {
      showToast(t("manualEntry.qtyRequired"));
      return false;
    }
    const ok = await commitOneBox(qty);
    if (ok) playScanSuccess();
    else playScanError();
    return ok;
  }
  if (mode.value === "scan") {
    if (!fieldsValid.value) {
      showToast(t("manualEntry.noPartNo"));
      return false;
    }
    const ok = await commitOneBox();
    if (ok) playScanSuccess();
    else playScanError();
    return ok;
  }
  showToast(t("manualEntry.noPartNo"));
  return false;
}

// Hardware scanner: active while the modal is open (both modes — in boxes
// mode a product QR fills the part fields instead of crediting a box).
useHardwareScanner({
  enabled: () => props.modelValue && !committing.value && !scanning.value && !checking.value && !pendingRequest.value,
  onScan: handleModalScan,
});

async function onCameraScan() {
  const capture = await captureLabel();
  if (!capture) return;
  await handleModalScan(captureRawLabelValue(capture));
}
</script>

<template>
  <div v-if="modelValue" class="modal-backdrop" @click.self="close">
    <div class="modal">
      <div class="modal__head">
        <h3 class="modal__title">{{ $t("manualEntry.title") }}</h3>
        <button class="modal__close" :aria-label="$t('actions.cancel')" @click="close">✕</button>
      </div>

      <div v-if="pendingRequest" class="pending-manual">
        <p>{{ $t("manualEntry.outcomeUnknown") }}</p>
        <div class="modal__actions">
          <button class="btn" :disabled="checking || committing || scanning" @click="retryPendingRequest">
            {{ checking || committing || scanning ? $t("actions.confirming") : $t("manualEntry.retryRequest") }}
          </button>
          <button class="btn btn--ghost" :disabled="checking || committing || scanning" @click="discardPendingRequest">
            {{ $t("manualEntry.discardAfterRefresh") }}
          </button>
        </div>
      </div>

      <fieldset class="manual-fields" :disabled="!!pendingRequest || checking">
      <div v-if="!simpleQty && !boxesOnly" class="mode-tabs">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': mode === 'boxes' }"
          @click="mode = 'boxes'"
        >
          {{ $t("manualEntry.modeBoxes") }}
        </button>
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': mode === 'scan' }"
          @click="mode = 'scan'"
        >
          {{ $t("manualEntry.modeScan") }}
        </button>
      </div>

      <div v-if="brandOptions.length" class="modal__field">
        <span>{{ $t("manualEntry.brand") }}</span>
        <SearchableSelect
          v-model="brand"
          :options="brandOptions.map((b) => ({ value: b, label: b }))"
          :all-label="$t('manualEntry.allBrands')"
          :aria-label="$t('manualEntry.brand')"
        />
      </div>

      <div v-if="items.length" class="modal__field">
        <span>{{ $t("manualEntry.partNo") }}</span>
        <SearchableSelect
          v-model="partNo"
          :options="visibleItems"
          :all-label="$t('manualEntry.partNoPlaceholder')"
          :aria-label="$t('manualEntry.partNo')"
        />
        <span v-if="partTouched && !partFilled" class="modal__error">{{ $t("manualEntry.partNoRequired") }}</span>
        <span v-else class="modal__hint">{{ $t("manualEntry.partNoHint") }}</span>
      </div>

      <!-- Free-entry mode: searchable select with free text — the search box
           drives the debounced GET /parts?search= (see onPartQuery), and a
           value that matches no option can still be committed via the
           使用「…」 row. -->
      <div v-else class="modal__field">
        <span>{{ $t("manualEntry.partNo") }}</span>
        <SearchableSelect
          v-model="partNo"
          :options="remoteParts"
          free-text
          :all-label="$t('manualEntry.partNoPlaceholder')"
          :aria-label="$t('manualEntry.partNo')"
          @query="onPartQuery"
        />
        <span v-if="partTouched && !partFilled" class="modal__error">{{ $t("manualEntry.partNoRequired") }}</span>
        <span v-else class="modal__hint">{{ $t("manualEntry.partNoScanHint") }}</span>
      </div>

      <label class="modal__field">
        <span>{{ $t("manualEntry.dateCode") }}</span>
        <input
          v-model="dateCode"
          class="modal__input"
          type="text"
          inputmode="numeric"
          pattern="[0-9]*"
          :class="{ 'modal__input--error': dateCodeError }"
          @input="onDateCodeInput"
          @focus="focusedField = 'dateCode'"
          @blur="focusedField = null"
        />
        <span v-if="dateCodeError" class="modal__error">{{ /^\d{4}$/.test(dateCode.trim()) ? $t("manualEntry.dateCodeFormatInvalid") : $t("manualEntry.dateCodeInvalid") }}</span>
      </label>

      <label class="modal__field">
        <span>{{ $t("manualEntry.lotCode") }}</span>
        <input
          v-model="lotCode"
          class="modal__input"
          type="text"
          @focus="focusedField = 'lotCode'"
          @blur="focusedField = null"
        />
      </label>

      <label class="modal__field">
        <span>{{ $t("manualEntry.coo") }}</span>
        <CountrySelect v-model="coo" :placeholder="$t('manualEntry.coo')" />
      </label>

      <label class="modal__field">
        <span>{{ $t("manualEntry.cow") }}</span>
        <CountrySelect v-model="cow" :placeholder="$t('manualEntry.cow')" />
      </label>

      <label class="modal__field">
        <span>{{ simpleQty ? $t("manualEntry.qty") : $t("manualEntry.qtyPerBox") }}</span>
        <input v-model.number="qtyPerBox" class="modal__input" type="number" inputmode="numeric" min="1" step="1" />
      </label>

      <!-- simpleQty: the 數量 field IS the total — no box math, no scan records,
           no 總數 echo. -->
      <template v-if="!simpleQty && mode === 'boxes'">
        <label class="modal__field">
          <span>{{ $t("manualEntry.boxCount") }}</span>
          <input v-model.number="boxCount" class="modal__input" type="number" inputmode="numeric" min="1" step="1" />
        </label>
        <p v-if="boxesTotal !== null" class="modal__total">
          {{ $t("manualEntry.total", { qty: boxesTotal.toLocaleString() }) }}
        </p>
      </template>

      <template v-else-if="!simpleQty && !boxesOnly">
        <p class="modal__hint">{{ $t("manualEntry.scanHint") }}</p>
        <div v-if="groupedRecords.length" class="records">
          <div v-for="row in groupedRecords" :key="row.part" class="records__row">
            <span class="records__part">{{ row.part }}</span>
            <span class="records__count">×{{ row.count }}</span>
          </div>
        </div>
        <p class="modal__total">
          {{ $t("manualEntry.total", { qty: scanTotal.toLocaleString() }) }}
        </p>
      </template>

      <div class="modal__actions">
        <button class="btn btn--ghost" @click="close">{{ $t("actions.cancel") }}</button>
        <button
          v-if="mode === 'boxes'"
          class="btn"
          :disabled="!fieldsValid || committing || (!simpleQty && boxesTotal === null)"
          @click="commitBoxes"
        >
          {{ committing ? $t("actions.confirming") : $t("manualEntry.finish") }}
        </button>
        <button v-else class="btn" @click="close">{{ $t("manualEntry.finish") }}</button>
      </div>

      <!-- Camera scan fills fields in simpleQty / boxesOnly mode (no
           scan-mode tabs there, but the operator may still scan instead of
           typing — boxes mode never commits on a scan). -->
      <ScanFab v-if="mode === 'scan' || simpleQty || boxesOnly" :loading="scanning" @click="onCameraScan" />
      </fieldset>
    </div>
  </div>
</template>

<style scoped>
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
  position: relative;
  background: var(--surface);
  border-radius: 1rem;
  padding: 1rem;
  width: 100%;
  max-width: 22rem;
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
  display: grid;
  gap: 0.75rem;
}
.manual-fields {
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
  display: grid;
  gap: 0.75rem;
}
.pending-manual {
  display: grid;
  gap: 0.5rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 0.75rem;
}
.pending-manual p {
  margin: 0;
}
.modal__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.modal__title {
  margin: 0;
  font-size: 1rem;
}
.modal__close {
  border: none;
  background: none;
  font-size: 1rem;
  color: var(--muted);
  padding: 0.25rem;
  cursor: pointer;
}
.mode-tabs {
  display: flex;
  gap: 0.5rem;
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
  background: var(--bg);
  color: var(--text);
}
.modal__hint {
  font-size: 0.8rem;
  color: var(--muted);
}
.modal__total {
  margin: 0;
  text-align: right;
  font-weight: 700;
}
.modal__input--error,
.modal__input.modal__input--error {
  border-color: var(--danger, #dc2626);
}
.modal__error {
  font-size: 0.8rem;
  color: var(--danger, #dc2626);
}
.records {
  display: grid;
  gap: 0.375rem;
  padding: 0.5rem 0.75rem;
  border: 1px dashed var(--border);
  border-radius: 0.5rem;
  font-size: 0.9rem;
}
.records__row {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
}
.records__part {
  font-weight: 600;
  word-break: break-all;
}
.records__count {
  flex-shrink: 0;
  font-weight: 700;
}
.modal__actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}
/* The FAB lives inside the modal card; keep it clear of the action buttons. */
:deep(.scan-fab) {
  position: static;
  align-self: center;
}
/* Keep the SearchableSelect dropdown panels inside the narrow modal card
   (the component's default max-content panel is wider than the card) and
   wrap long part names instead of overflowing. */
.manual-fields :deep(.ssel-panel) {
  width: 100%;
  min-width: 0;
  max-width: none;
}
.manual-fields :deep(.ssel-item),
.manual-fields :deep(.ssel-item-label) {
  white-space: normal;
}
</style>
