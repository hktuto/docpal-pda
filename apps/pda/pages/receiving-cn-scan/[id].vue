<script setup lang="ts">
import { captureLabel, captureRawLabelValue } from "~/composables/useLabelScan";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import { buildCnScanGroups, cnScanGroupKey, type CnScanGroup } from "~/utils/cnScanGroups";
import { newClientRequestId } from "~/utils/clientRequestId";
import { commitErrorCode, isUnknownCommitOutcome } from "~/utils/commitOutcome";
import { cnDetailHasRequest, normalizePartKey, shouldApplyCnScanDetail } from "~/utils/cnReceivingScan";
import { parseCnBoxQr, parseCnKoaCartonCheck, resolveCnBox } from "~/utils/cnBoxQr";
import { buildCnScanBoxEntries, findCnScanBoxEntry, type CnScanBoxEntry } from "~/utils/cnScanBox";
import ManualEntryModal from "~/components/ManualEntryModal.vue";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import RequiredFieldsDialog from "~/components/RequiredFieldsDialog.vue";
import CnScanBoxDialog from "~/components/receiving-cn-scan/CnScanBoxDialog.vue";
import { formatCompactQtyUpper } from "~/utils/formatNumber";
import type {
  CnFlagItemInput,
  CnScanAggregateInput,
  CnScanEvent,
  CnScanReason,
  CnScanTaskDetail,
} from "~/services/types";

// Shared CN receiving scan (2026-12-01): part-only FIFO and over-receipt rules
// stay server-side. Every mutation is order-locked; this page orders snapshots
// by scanRevision and preserves uncertain request IDs for idempotent retry.

definePageMeta({ title: "meta.receivingScan" });

const { t } = useI18n();
useHead({ title: t("receivingScan.title") });

const route = useRoute();
const taskId = route.params.id as string;

const { showToast } = useToast();
const errorMessage = useErrorMessage();
const warehouse = useWarehouse();
const { parseRawValue } = useLabelScan();

const detail = ref<CnScanTaskDetail | null>(null);
const pending = ref(true);
const error = ref<string | null>(null);
const scanning = ref(false);
// Group scroll-into-view after a successful scan: keep DOM nodes per group
// key (cnScanGroupKey = normalized wclItemNo || partNo) and scroll the
// matched group to viewport center so the operator sees the credited row.
const groupEls = new Map<string, HTMLElement>();
function setGroupEl(key: string, el: unknown) {
  if (el) groupEls.set(key, el as HTMLElement);
  else groupEls.delete(key);
}
async function scrollToGroup(key: string | null) {
  if (!key) return;
  await nextTick();
  groupEls.get(key)?.scrollIntoView({ behavior: "smooth", block: "center" });
}
/** Resolve the display group key from what the scan actually matched:
 *  itemId → the credited item's group; otherwise the normalized part key. */
function scanGroupKey(input: CnScanAggregateInput, items: CnScanTaskDetail["items"]): string | null {
  if (input.itemId) {
    const item = items.find((i) => i.id === input.itemId);
    if (item) return cnScanGroupKey(item);
  }
  if (input.wclItemNo) return normalizePartKey(input.wclItemNo);
  if (input.partNo) return normalizePartKey(input.partNo);
  return null;
}
// Blocking scan-failure dialog (shared with picking's ScanBlockDialog): a
// failed/wrong-label scan opens the modal and pauses hardware intake until
// the operator confirms.
const scanBlock = ref<{ raw: string; reason: string } | null>(null);
const pendingScan = ref<CnScanAggregateInput | null>(null);

// Required batch fields supplement (spec 2026-12-17-brand-required-fields):
// the aggregate commit's structured 409 opens the dialog; confirm re-posts
// the same request (same clientScanId — the failed attempt wrote nothing).
function missingFieldList(e: unknown): string[] {
  const fields = (e as { body?: { requiredFields?: unknown } }).body?.requiredFields;
  return Array.isArray(fields) ? (fields as string[]) : [];
}
const missingFields = ref<string[] | null>(null);
const missingPrefill = ref<Record<string, string | null>>({});
const missingResubmit = ref<CnScanAggregateInput | null>(null);

async function onMissingFieldsConfirm(values: { dateCode: string; coo: string; cow: string; lotCode: string }) {
  if (!missingResubmit.value) {
    missingFields.value = null;
    return;
  }
  const input = missingResubmit.value;
  missingResubmit.value = null;
  await submitNormalScan({
    ...input,
    dateCode: values.dateCode || undefined,
    coo: values.coo || undefined,
    cow: values.cow || undefined,
    lotCode: values.lotCode || undefined,
  });
  // Applied → submitNormalScan cleared pendingScan + applied the detail;
  // a second missing_required_fields re-opens the dialog with the new gap.
  if (!missingFields.value) return;
}
const terminalHandled = ref(false);
const ownFinalize = ref(false);

async function leaveTerminal(message: string): Promise<void> {
  if (terminalHandled.value) return;
  terminalHandled.value = true;
  showToast(message);
  await navigateTo("/receiving-cn-scan");
}

function applyDetail(next: CnScanTaskDetail, options: { interruptReviews?: boolean } = {}): boolean {
  const currentRevision = detail.value?.order.scanRevision ?? null;
  if (!shouldApplyCnScanDetail(currentRevision, next.order.scanRevision)) return false;
  const newer = currentRevision !== null && next.order.scanRevision > currentRevision;
  detail.value = next;
  error.value = null;
  // A box-scan confirm holds a pre-computed takes list — re-derive it from
  // the refreshed detail so a concurrent scan on another PDA never lets the
  // operator confirm stale quantities.
  if (boxScanConfirm.value) {
    const sel = boxScanConfirm.value;
    const fresh = findCnScanBoxEntry(scanBoxEntries.value, sel.entry.invoiceNo, sel.entry.ctnNo);
    boxScanConfirm.value = fresh ? { entry: fresh, raw: sel.raw } : null;
  }
  const uncertain = pendingScan.value;
  if (uncertain && cnDetailHasRequest(next, uncertain.clientScanId)) {
    pendingScan.value = null;
    showToast(t("receivingScan.scanRecovered"));
  }
  if (newer && options.interruptReviews !== false && closeReviewDialogs()) {
    showToast(t("receivingScan.reviewChanged"));
  }
  return true;
}

async function load(): Promise<CnScanTaskDetail | null> {
  try {
    const next = await warehouse.getCnScanTask(taskId);
    const applied = applyDetail(next);
    return applied ? next : detail.value;
  } catch (e: unknown) {
    if (commitErrorCode(e) === "receiving_cn_scan_task_not_found") {
      if (!ownFinalize.value) await leaveTerminal(t("receivingScan.inactive"));
    } else {
      error.value = errorMessage(e);
    }
    return null;
  } finally {
    pending.value = false;
  }
}

useVisibleReload(async () => { await load(); }, ["/receiving-cn-scan-tasks"]);

const items = computed(() => detail.value?.items ?? []);
const groups = computed(() => buildCnScanGroups(items.value));
// Finish-prompt counts (CR-047): never-scanned vs partially-scanned lines.
const unscannedCount = computed(
  () => items.value.filter((i) => i.scanStatus === null && (i.scanQty ?? 0) === 0).length
);
const shortfallCount = computed(
  () => items.value.filter((i) => i.scanStatus === null && (i.scanQty ?? 0) > 0).length
);
const totalScanQty = computed(() => items.value.reduce((sum, i) => sum + (i.scanQty ?? 0), 0));
const totalLineQty = computed(() => {
  let sum = 0;
  let known = false;
  for (const i of items.value) {
    if (i.lineQty != null) {
      sum += i.lineQty;
      known = true;
    }
  }
  return known ? sum : null;
});

function closeReviewDialogs(): boolean {
  const hadReview = flagOpen.value || resetOpen.value || !!removeEvent.value || finalizeOpen.value;
  flagOpen.value = false;
  resetOpen.value = false;
  removeEvent.value = null;
  finalizeOpen.value = false;
  return hadReview;
}

// ---- scanning + idempotent retry ----

async function submitNormalScan(input: CnScanAggregateInput): Promise<boolean> {
  if (scanning.value) return false;
  scanning.value = true;
  try {
    const updated = await warehouse.scanCnTaskAggregate(taskId, input);
    pendingScan.value = null;
    missingFields.value = null; // a supplemented re-submit succeeded
    applyDetail(updated);
    void scrollToGroup(scanGroupKey(input, updated.items));
    const overQty = updated.lastScan.overQty;
    if (overQty > 0) showToast(t("receivingScan.overReceived", { qty: formatCompactQtyUpper(overQty) }));
    return true;
  } catch (e: unknown) {
    const code = commitErrorCode(e);
    if (code === "missing_required_fields") {
      // Spec 2026-12-17-brand-required-fields: open the supplement dialog —
      // the failed attempt wrote nothing, so re-submitting the SAME
      // clientScanId with the values is safe (no request_hash row).
      pendingScan.value = null;
      missingFields.value = missingFieldList(e);
      missingPrefill.value = { dateCode: input.dateCode ?? "", coo: input.coo ?? "", cow: input.cow ?? "", lotCode: input.lotCode ?? "" };
      missingResubmit.value = input;
      return false;
    }
    if (isUnknownCommitOutcome(e)) {
      pendingScan.value = input; // frozen by convention: retry uses this exact object
      showToast(t("receivingScan.outcomeUnknown"));
    } else {
      pendingScan.value = null;
      if (code === "label_already_scanned") {
        await load();
        showToast(t("receivingScan.duplicateLabel"));
      } else if (code === "no_matching_item") {
        scanBlock.value = { raw: input.raw ?? "", reason: t("receivingScan.noMatch") };
      } else if (code === "no_open_matching_item") {
        await load();
        scanBlock.value = { raw: input.raw ?? "", reason: t("receivingScan.noOpenMatch") };
      } else if (code === "order_not_scanning") {
        await leaveTerminal(t("receivingScan.inactive"));
      } else if (code === "scan_request_conflict" || code === "scan_request_removed") {
        await load();
        showToast(t(code === "scan_request_conflict" ? "receivingScan.requestConflict" : "receivingScan.requestRemoved"));
      } else if (code === "scan_state_changed") {
        await load();
      } else {
        showToast(errorMessage(e));
      }
    }
    return false;
  } finally {
    scanning.value = false;
  }
}

async function handleRawScan(raw: string): Promise<boolean> {
  const value = raw.trim();
  if (!value || !detail.value) return false;
  // Box-scan dialog open: it owns the scan (carton QR / carton number),
  // mirroring the CN put-away box-picker routing.
  if (boxScanActive.value) return handleBoxScan(value);
  if (pendingScan.value || scanBlock.value) return false;
  try {
    const result = await parseRawValue(value);
    const parsed = result.parsed;
    if (!parsed.itemId && !parsed.wclItemNo) {
      scanBlock.value = { raw: value, reason: t("receivingScan.noPartNo") };
      return false;
    }
    const qty = parsed.qty;
    if (qty == null || qty <= 0) {
      scanBlock.value = { raw: value, reason: t("receivingScan.noQty") };
      return false;
    }
    return await submitNormalScan({
      clientScanId: newClientRequestId(),
      source: "scan",
      ...(parsed.itemId ? { itemId: parsed.itemId } : {}),
      ...(parsed.wclItemNo ? { wclItemNo: parsed.wclItemNo } : {}),
      qty,
      ...(parsed.dateCode ? { dateCode: parsed.dateCode } : {}),
      ...(parsed.lotCode ? { lotCode: parsed.lotCode } : {}),
      ...(parsed.coo ? { coo: parsed.coo } : {}),
      ...(parsed.cow ? { cow: parsed.cow } : {}),
      ...(parsed.serialNo?.trim() ? { serialNo: parsed.serialNo.trim() } : {}),
      raw: value,
    });
  } catch (e) {
    if (commitErrorCode(e) === "no_matching_item") {
      scanBlock.value = { raw: value, reason: t("receivingScan.noMatch") };
    } else {
      showToast(e instanceof Error ? errorMessage(e) : String(e));
    }
    return false;
  }
}

async function retryPendingScan(): Promise<void> {
  const input = pendingScan.value;
  if (input) await submitNormalScan(input);
}

async function discardPendingScan(): Promise<void> {
  await load(); // an active matching event reconciles and clears the request
  if (pendingScan.value) {
    pendingScan.value = null;
    showToast(t("receivingScan.requestDiscarded"));
  }
}

useHardwareScanner({
  enabled: () =>
    !!detail.value &&
    !scanning.value &&
    (boxScanActive.value
      ? !pendingScan.value // the box dialog owns the scan; retry banner first
      : !scanBlock.value &&
        !pendingScan.value &&
        !flagOpen.value &&
        !resetOpen.value &&
        !finalizeOpen.value &&
        !removeEvent.value &&
        !submitting.value &&
        !manualEntryOpen.value),
  onScan: handleRawScan,
});

// ---- manual entry (opt-in idempotency; other modal flows unchanged) ----

const manualEntryOpen = ref(false);
const manualEntryItems = computed(() => {
  const seen = new Map<string, string>();
  for (const item of items.value) {
    if (!seen.has(item.partNo)) seen.set(item.partNo, item.wclItemNo || item.partNo);
  }
  return [...seen.entries()].map(([value, label]) => ({ value, label }));
});

async function commitManualEntry(payload: {
  partNo: string;
  qty: number;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
  clientScanId?: string;
}) {
  if (!payload.clientScanId) throw new Error("Missing manual-entry clientScanId");
  const updated = await warehouse.scanCnTaskAggregate(taskId, {
    clientScanId: payload.clientScanId,
    source: "manual",
    partNo: payload.partNo,
    qty: payload.qty,
    ...(payload.dateCode ? { dateCode: payload.dateCode } : {}),
    ...(payload.lotCode ? { lotCode: payload.lotCode } : {}),
    ...(payload.coo ? { coo: payload.coo } : {}),
    ...(payload.cow ? { cow: payload.cow } : {}),
  });
  applyDetail(updated);
}

async function reconcileManualRequest(clientScanId: string): Promise<boolean> {
  if (detail.value && cnDetailHasRequest(detail.value, clientScanId)) return true;
  const refreshed = await load();
  return !!refreshed && cnDetailHasRequest(refreshed, clientScanId);
}

// ---- box scan (掃箱, 2026-12-11): one carton QR credits every still-open
// line of that box at once, each at its remaining qty. The takes ride the
// aggregate endpoint's box-scan mode (one event, one clientScanId). While
// the picker is open it owns the hardware scan: a carton QR (or a carton
// number matching exactly one box) opens the confirm; rows are tappable.
const boxScanOpen = ref(false);
const boxScanConfirm = ref<{ entry: CnScanBoxEntry; raw: string | null } | null>(null);
const boxScanActive = computed(() => boxScanOpen.value || !!boxScanConfirm.value);
const scanBoxEntries = computed(() => buildCnScanBoxEntries(items.value));
const boxMultiInvoice = computed(
  () => new Set(scanBoxEntries.value.map((e) => e.invoiceNo)).size > 1
);

function toggleBoxScan() {
  boxScanOpen.value = !boxScanOpen.value;
  boxScanConfirm.value = null;
}

function closeBoxScan() {
  boxScanOpen.value = false;
  boxScanConfirm.value = null;
}

function selectBoxEntry(entry: CnScanBoxEntry, raw: string | null = null): void {
  if (entry.takes.length === 0) {
    // Same-box rescan after everything is credited: nothing left to send.
    showToast(t("receivingScan.box.allScanned"));
    return;
  }
  boxScanConfirm.value = { entry, raw };
}

async function handleBoxScan(value: string): Promise<boolean> {
  if (!detail.value) return false;
  if (scanning.value || pendingScan.value) return false;
  const qr = parseCnBoxQr(value);
  if (qr) {
    const resolved = resolveCnBox(qr, items.value);
    if ("error" in resolved) {
      showToast(
        resolved.error === "wrong_order"
          ? t("receivingScan.box.wrongOrder")
          : t("receivingScan.box.boxNotFound")
      );
      return false;
    }
    const entry = findCnScanBoxEntry(scanBoxEntries.value, qr.invoiceNo, resolved.ctnNo);
    if (!entry) {
      showToast(t("receivingScan.box.boxNotFound"));
      return false;
    }
    selectBoxEntry(entry, value);
    return true;
  }
  // KOA carton-check QR (KOA's own system, colon-delimited — 2026-12-11):
  // "KOACartonCheck:I<invoice>:C<ctn>:Q<qty>" — the I/C prefixes don't match
  // the bare invoice_no / numeric ctn_no stored on the task lines, so target
  // by the stripped pair; Q<qty> is only a toast-level sanity hint.
  const koa = parseCnKoaCartonCheck(value);
  if (koa) {
    const entry = findCnScanBoxEntry(scanBoxEntries.value, koa.invoiceNo, koa.ctnNo);
    if (!entry) {
      showToast(t("receivingScan.box.wrongOrder"));
      return false;
    }
    selectBoxEntry(entry, value);
    return true;
  }
  // Carton barcode: a plain ctn number selects exactly one listed box.
  const matches = scanBoxEntries.value.filter((e) => e.ctnNo === value);
  if (matches.length === 1) {
    selectBoxEntry(matches[0], value);
    return true;
  }
  showToast(t("receivingScan.box.notABox"));
  return false;
}

async function submitBoxScan(sel: { entry: CnScanBoxEntry; raw: string | null }): Promise<boolean> {
  const takes = sel.entry.takes;
  if (takes.length === 0 || scanning.value) return;
  const input: CnScanAggregateInput = {
    clientScanId: newClientRequestId(),
    source: "scan",
    takes,
    raw: sel.raw ?? `cn-box:${sel.entry.invoiceNo}:${sel.entry.boxSeq}`,
  };
  scanning.value = true;
  try {
    const updated = await warehouse.scanCnTaskAggregate(taskId, input);
    pendingScan.value = null;
    boxScanConfirm.value = null;
    applyDetail(updated);
    showToast(
      t("receivingScan.box.credited", { ctn: sel.entry.ctnNo, n: takes.length, qty: sel.entry.takeQty })
    );
    return true;
  } catch (e) {
    const code = commitErrorCode(e);
    if (code === "missing_required_fields") {
      // Spec 2026-12-17-brand-required-fields (box mode): the takes cover
      // several lines — the union of the brands' required fields gates the
      // whole request; supplement and re-submit the same input.
      pendingScan.value = null;
      boxScanConfirm.value = null;
      missingFields.value = missingFieldList(e);
      missingPrefill.value = { dateCode: input.dateCode ?? "", coo: input.coo ?? "", cow: input.cow ?? "", lotCode: input.lotCode ?? "" };
      missingResubmit.value = input;
      return false;
    }
    if (isUnknownCommitOutcome(e)) {
      // Outcome uncertain: drop the box dialog so the shared retry banner is
      // visible; the retry resends this exact input (same takes → idempotent).
      closeBoxScan();
      pendingScan.value = input; // frozen by convention: retry uses this exact object
      showToast(t("receivingScan.outcomeUnknown"));
    } else {
      pendingScan.value = null;
      if (code === "no_open_matching_item") {
        await load();
        boxScanConfirm.value = null;
        showToast(t("receivingScan.box.allScanned"));
      } else if (code === "order_not_scanning") {
        await leaveTerminal(t("receivingScan.inactive"));
      } else if (code === "receiving_invoice_item_cn_not_found") {
        await load();
        boxScanConfirm.value = null;
        showToast(t("receivingScan.box.boxNotFound"));
      } else if (code === "scan_request_conflict" || code === "scan_request_removed") {
        await load();
        showToast(
          t(code === "scan_request_conflict" ? "receivingScan.requestConflict" : "receivingScan.requestRemoved")
        );
      } else if (code === "scan_state_changed") {
        await load();
      } else {
        showToast(errorMessage(e));
      }
    }
  } finally {
    scanning.value = false;
  }
}

async function onCameraScan() {
  if (pendingScan.value) return;
  const capture = await captureLabel();
  if (!capture) return;
  const ok = await handleRawScan(captureRawLabelValue(capture));
  if (ok) playScanSuccess();
  else playScanError();
}

// ---- atomic flag / reset reviews ----

const flagOpen = ref(false);
const flagGroup = ref<CnScanGroup | null>(null);
const flagRevision = ref<number | null>(null);
const flagReason = ref<CnFlagItemInput["reason"]>("short_ship");
const flagNote = ref("");
const flagWrongPartNo = ref("");
const flagText = ref("");
const flagQty = ref("");
const resetOpen = ref(false);
const resetTarget = ref<CnScanGroup | null>(null);
const resetRevision = ref<number | null>(null);
const submitting = ref(false);

function flagShortfall(group: CnScanGroup): number | null {
  if (group.lineQty == null) return null;
  return Math.max(0, group.lineQty - group.scanQty);
}

function openFlag(group: CnScanGroup) {
  if (!detail.value) return;
  flagGroup.value = group;
  flagRevision.value = detail.value.order.scanRevision;
  flagReason.value = "short_ship";
  flagNote.value = "";
  flagWrongPartNo.value = "";
  flagText.value = "";
  const shortfall = flagShortfall(group);
  flagQty.value = shortfall && shortfall > 0 ? String(shortfall) : "";
  flagOpen.value = true;
}

function flagUsesQty(reason: CnFlagItemInput["reason"]): boolean {
  return reason === "short_ship" || reason === "over_ship";
}

async function handleReviewError(e: unknown): Promise<void> {
  const code = commitErrorCode(e);
  if (code === "scan_state_changed") {
    await load();
  } else if (code === "scan_event_already_removed") {
    await load();
    showToast(t("receivingScan.eventAlreadyRemoved"));
  } else if (code === "order_not_scanning" || code === "receiving_cn_scan_task_not_found") {
    await leaveTerminal(t("receivingScan.inactive"));
  } else {
    showToast(errorMessage(e));
  }
}

async function submitFlag() {
  const group = flagGroup.value;
  const revision = flagRevision.value;
  if (!group || revision === null || submitting.value) return;
  if (flagReason.value === "wrong_part" && !flagWrongPartNo.value.trim()) {
    showToast(t("receivingScan.wrongPartNoRequired"));
    return;
  }
  if ((flagReason.value === "expired" || flagReason.value === "other") && !flagText.value.trim()) {
    showToast(t("receivingScan.flagTextRequired"));
    return;
  }
  if (flagUsesQty(flagReason.value) && String(flagQty.value ?? "").trim() === "") {
    showToast(t("receivingScan.flagQtyRequired"));
    return;
  }
  let qty: number | undefined;
  const qtyText = String(flagQty.value ?? "").trim();
  if (flagUsesQty(flagReason.value) && qtyText !== "") {
    qty = Number(qtyText);
    const max = flagReason.value === "over_ship" ? Number.MAX_SAFE_INTEGER : (flagShortfall(group) ?? 0);
    if (!Number.isInteger(qty) || qty <= 0 || qty > max) {
      showToast(t("receivingScan.flagQtyInvalid", { max }));
      return;
    }
  }
  const input: CnFlagItemInput = {
    reason: flagReason.value,
    ...(flagNote.value.trim() ? { note: flagNote.value.trim() } : {}),
    ...(flagReason.value === "wrong_part" ? { wrongPartNo: flagWrongPartNo.value.trim() } : {}),
    ...(flagReason.value === "expired" || flagReason.value === "other"
      ? { mismatchText: flagText.value.trim() }
      : {}),
    ...(qty !== undefined ? { qty } : {}),
  };
  submitting.value = true;
  try {
    const updated = await warehouse.flagCnScanGroup(taskId, {
      ...input,
      itemIds: group.items.map((item) => item.id),
      expectedRevision: revision,
    });
    applyDetail(updated, { interruptReviews: false });
    flagOpen.value = false;
  } catch (e) {
    await handleReviewError(e);
  } finally {
    submitting.value = false;
  }
}

function openReset(group: CnScanGroup) {
  if (!detail.value || submitting.value) return;
  resetTarget.value = group;
  resetRevision.value = detail.value.order.scanRevision;
  resetOpen.value = true;
}

async function confirmReset() {
  const group = resetTarget.value;
  const revision = resetRevision.value;
  if (!group || revision === null || submitting.value) return;
  submitting.value = true;
  try {
    const updated = await warehouse.resetCnScanGroup(taskId, {
      itemIds: group.items.map((item) => item.id),
      expectedRevision: revision,
    });
    applyDetail(updated, { interruptReviews: false });
    resetOpen.value = false;
  } catch (e) {
    await handleReviewError(e);
  } finally {
    submitting.value = false;
  }
}

// ---- scan events (CR-046: expand a group, remove a single scan) ----

const expanded = ref<Set<string>>(new Set());
const removeEvent = ref<CnScanEvent | null>(null);
const removeRevision = ref<number | null>(null);

function toggleExpand(key: string) {
  const next = new Set(expanded.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expanded.value = next;
}

/** The task's scan events whose first take belongs to this group (a single
 *  scan credits lines of one part, so all its takes share a group; we
 *  attribute by the member line ids). */
function groupEvents(group: CnScanGroup): CnScanEvent[] {
  const ids = new Set(group.items.map((i) => i.id));
  return (detail.value?.scanEvents ?? []).filter((ev) =>
    ev.takes.some((t) => ids.has(t.itemId))
  );
}

/** "taken from" line label for an event's take, e.g. "PO 12345·1: 50". */
function takeLabel(itemId: string): string {
  const item = items.value.find((i) => i.id === itemId);
  if (!item) return "—";
  const po = item.poNo ? `${item.poNo}${item.poLine ? `·${item.poLine}` : ""}` : item.partNo;
  return po;
}

function openRemove(ev: CnScanEvent) {
  if (submitting.value || !detail.value) return;
  removeEvent.value = ev;
  removeRevision.value = detail.value.order.scanRevision;
}

async function confirmRemove() {
  const ev = removeEvent.value;
  const revision = removeRevision.value;
  if (!ev || revision === null || submitting.value) return;
  submitting.value = true;
  try {
    const updated = await warehouse.removeCnScanEvent(taskId, ev.id, { expectedRevision: revision });
    applyDetail(updated, { interruptReviews: false });
    showToast(t("receivingScan.scanRemoved"));
    removeEvent.value = null;
  } catch (e) {
    await handleReviewError(e);
  } finally {
    submitting.value = false;
  }
}

// ---- finalize + current-order terminal events ----

const finalizeOpen = ref(false);
const finalizeRevision = ref<number | null>(null);

function openFinalize() {
  if (!detail.value || pendingScan.value) return;
  finalizeRevision.value = detail.value.order.scanRevision;
  finalizeOpen.value = true;
}

async function finalize(unresolvedAs?: "short_ship") {
  const revision = finalizeRevision.value;
  if (revision === null || submitting.value) return;
  submitting.value = true;
  ownFinalize.value = true;
  let completed = false;
  try {
    await warehouse.finalizeCnScanTask(taskId, { expectedRevision: revision, ...(unresolvedAs ? { unresolvedAs } : {}) });
    completed = true;
    if (!terminalHandled.value) {
      showToast(t("receivingScan.finalized"));
      await navigateTo("/put-away");
    }
  } catch (e) {
    if (isUnknownCommitOutcome(e)) {
      // Finalize has no retry button: refresh to discover whether it committed.
      ownFinalize.value = false;
      await load();
      if (!terminalHandled.value) showToast(errorMessage(e));
    } else {
      await handleReviewError(e);
    }
  } finally {
    submitting.value = false;
    finalizeOpen.value = false;
    if (!completed) ownFinalize.value = false;
  }
}

const warehouseEvents = useWarehouseEvents();
let stopTerminalEvents: (() => void) | undefined;
onMounted(() => {
  stopTerminalEvents = warehouseEvents.subscribe(["/receiving-cn-scan-tasks"], (event) => {
    const data = event.data ?? {};
    if (data.receivingOrderCnId !== taskId) return;
    if (event.type === "receiving_cn.updated" && data.reset === true) {
      void leaveTerminal(t("receivingScan.resetByAdmin"));
      return;
    }
    if (event.type === "receiving_cn.completed") {
      // Our own HTTP response owns /put-away; its SSE must not win the race.
      if (ownFinalize.value) return;
      const name = String(data.completedByName || data.completedBy || "—");
      void leaveTerminal(t("receivingScan.completedBy", { name }));
    }
  });
});
onUnmounted(() => stopTerminalEvents?.());

// ---- display helpers ----

/** lineQty is nullable (OCR may leave it out) — never pass null to formatCompactQtyUpper. */
function fmtQty(n: number | null): string {
  return n == null ? "—" : formatCompactQtyUpper(n);
}

/** Delivery date display matches the other pages: locale dd/mm/yyyy. */
function fmtDate(s: string | null): string {
  return s ? new Date(s).toLocaleDateString() : t("common.noData");
}

/** Scan-event row: locale time-of-day + seconds; raw label truncated. */
function fmtEventTime(s: string | null): string {
  return s ? new Date(s).toLocaleTimeString() : "—";
}

function truncRaw(raw: string | null): string {
  if (!raw) return "—";
  return raw.length > 32 ? `${raw.slice(0, 32)}…` : raw;
}

function eventActor(event: CnScanEvent): string {
  return event.scannedByName || event.scannedBy || "—";
}

/** Badge text: scan count in brackets when the group has scan events
 *  (pre-CR-046 scans have no event rows — fall back to the plain text). */
function groupChip(group: CnScanGroup): { text: string; cls: string } {
  const count = groupEvents(group).length;
  switch (group.status) {
    case "complete":
      return {
        text: count > 0
          ? t("receivingScan.status.okScans", { count, qty: fmtQty(group.scanQty) })
          : t("receivingScan.status.ok", { qty: fmtQty(group.scanQty) }),
        cls: "badge--finished",
      };
    case "over":
      return {
        text: count > 0
          ? t("receivingScan.status.warningScans", {
              count,
              scanned: fmtQty(group.scanQty),
              expected: fmtQty(group.lineQty),
            })
          : t("receivingScan.status.warning", {
              scanned: fmtQty(group.scanQty),
              expected: fmtQty(group.lineQty),
            }),
        cls: "badge--pending",
      };
    case "partial":
      return {
        text: count > 0
          ? t("receivingScan.status.partialScans", {
              count,
              scanned: fmtQty(group.scanQty),
              expected: fmtQty(group.lineQty),
            })
          : t("receivingScan.status.partial", {
              scanned: fmtQty(group.scanQty),
              expected: fmtQty(group.lineQty),
            }),
        cls: "badge--pending",
      };
    case "error": {
      const reason: CnScanReason | null =
        group.items.find((i) => i.scanStatus === "error")?.scanReason ?? null;
      return { text: reason ? t(`receivingScan.reasons.${reason}`) : t("receivingScan.status.error"), cls: "badge--danger" };
    }
    default:
      return { text: t("receivingScan.status.unresolved"), cls: "" };
  }
}

function groupHasOpenLines(group: CnScanGroup): boolean {
  return group.items.some((i) => i.scanStatus === null);
}

function groupHasTouchedLines(group: CnScanGroup): boolean {
  return group.items.some((i) => i.scanStatus !== null || (i.scanQty ?? 0) > 0);
}

const flagReasons: CnFlagItemInput["reason"][] = [
  "short_ship",
  "over_ship",
  "wrong_part",
  "expired",
  "no_product_date",
  "no_product_place",
  "other",
];
</script>

<template>
  <div class="cn-scan">
    <p v-if="pending && !detail" class="empty">{{ $t("common.loading") }}</p>
    <p v-else-if="error" class="empty" style="color: var(--danger);">
      {{ $t("common.errorPrefix", { message: error }) }}
    </p>

    <template v-else-if="detail">
      <div class="order-card">
        <h2 class="order-card__batch">{{ detail.order.batchNo }}</h2>
        <DetailRow :label="$t('receivingScan.invoices')" :value="detail.order.invoiceNos || '—'" />
        <DetailRow :label="$t('receivingScan.deliveryDate')" :value="fmtDate(detail.order.deliveryDate)" />
        <DetailRow
          :label="$t('receivingScan.progressLabel')"
          :value="$t('receivingScan.progressQty', { scanned: fmtQty(totalScanQty), expected: fmtQty(totalLineQty) })"
        />
      </div>

      <div v-if="pendingScan" class="pending-request">
        <p>{{ $t("receivingScan.outcomeUnknown") }}</p>
        <div class="pending-request__actions">
          <button class="btn" :disabled="scanning" @click="retryPendingScan">
            {{ scanning ? $t("actions.confirming") : $t("receivingScan.retryRequest") }}
          </button>
          <button class="btn btn--ghost" :disabled="scanning" @click="discardPendingScan">
            {{ $t("receivingScan.discardAfterRefresh") }}
          </button>
        </div>
      </div>

      <EmptyState v-if="groups.length === 0" :msg="$t('receivingScan.noItems')" />

      <ul v-else class="items">
        <li
          v-for="group in groups"
          :key="group.key"
          :ref="(el) => setGroupEl(group.key, el)"
          class="group"
        >
          <div class="item">
            <div class="item__main">
              <span class="item__line1">
                <span class="item-part">{{ group.wclItemNo || group.partNo }}</span>
                <span class="badge" :class="groupChip(group).cls">{{ groupChip(group).text }}</span>
              </span>
              <span class="item-meta">
                {{ group.partNo }} ·
                {{ $t("receivingScan.groupQty", { scanned: fmtQty(group.scanQty), expected: fmtQty(group.lineQty) }) }}
              </span>
              <span class="item-meta item-meta--chips">
                <span v-if="group.dateCode" class="chip">{{ group.dateCode }}</span>
                <span v-if="group.coo" class="chip">COO {{ group.coo }}</span>
                <span v-if="group.cow" class="chip">COW {{ group.cow }}</span>
              </span>
              <span v-if="group.poNos.length > 0" class="item-meta">{{ group.poNos.join(" · ") }}</span>
              <span
                v-for="line in group.items.filter((i) => i.scanStatus === 'error' && i.scanNote)"
                :key="line.id"
                class="item-meta item-meta--note"
              >
                {{ line.scanNote }}
              </span>
            </div>
            <span class="item__actions">
              <button
                v-if="groupHasOpenLines(group)"
                class="btn btn--ghost btn--small"
                @click="openFlag(group)"
              >
                {{ $t("receivingScan.flag") }}
              </button>
              <button
                v-if="groupHasTouchedLines(group)"
                class="btn btn--ghost btn--small"
                @click="openReset(group)"
              >
                {{ $t("receivingScan.reset") }}
              </button>
              <button
                v-if="groupEvents(group).length > 0"
                class="btn btn--ghost btn--small"
                :aria-expanded="expanded.has(group.key)"
                :aria-label="$t('receivingScan.scanHistory')"
                @click="toggleExpand(group.key)"
              >
                {{ expanded.has(group.key) ? "▴" : "▾" }}
              </button>
            </span>
          </div>

          <!-- CR-046: per-scan history with individual remove (legacy
               pre-migration scans have no event rows — use Reset then) -->
          <div v-if="expanded.has(group.key)" class="events">
            <div v-for="ev in groupEvents(group)" :key="ev.id" class="event">
              <div class="event__main">
                <span class="event__head">
                  {{ $t("receivingScan.eventQty", { qty: fmtQty(ev.qty) }) }}
                  · {{ fmtEventTime(ev.scannedAt) }}
                </span>
                <span class="item-meta">
                  {{ eventActor(ev) }} · {{ $t(`receivingScan.source.${ev.source}`) }}
                </span>
                <span class="item-meta">{{ truncRaw(ev.raw) }}</span>
                <span v-if="ev.serialNo" class="item-meta">{{ $t("receivingScan.serialNo", { serial: ev.serialNo }) }}</span>
                <span v-if="ev.overQty > 0" class="item-meta item-meta--note">
                  {{ $t("receivingScan.overReceived", { qty: fmtQty(ev.overQty) }) }}
                </span>
                <span class="item-meta item-meta--chips">
                  <span v-for="t in ev.takes" :key="t.itemId" class="chip">
                    {{ takeLabel(t.itemId) }}: {{ t.qty }}
                  </span>
                </span>
              </div>
              <button
                class="btn btn--ghost btn--small"
                :disabled="submitting"
                @click="openRemove(ev)"
              >
                {{ $t("receivingScan.removeScan") }}
              </button>
            </div>
          </div>
        </li>
      </ul>

      <ScanFab :loading="scanning" @click="onCameraScan" />

      <div class="footer">
        <!-- Owner 2026-12-11: an order with no carton numbers has nothing to
             box-scan — hide the button entirely. -->
        <button
          v-if="items.some((i) => !!i.ctnNo)"
          class="btn btn--ghost"
          :disabled="!!pendingScan"
          @click="toggleBoxScan"
        >
          {{ $t("receivingScan.box.scanBtn") }}
        </button>
        <button class="btn btn--ghost" :disabled="!!pendingScan" @click="manualEntryOpen = true">
          {{ $t("manualEntry.title") }}
        </button>
        <button class="btn" :disabled="submitting || !!pendingScan" @click="openFinalize">
          {{ submitting ? $t("actions.confirming") : $t("receivingScan.finalize") }}
        </button>
      </div>
    </template>

    <!-- Scan-failure block dialog (shared with picking): pauses scanning
         until confirmed, with a full-page red flash on open. -->
    <ScanBlockDialog
      :open="!!scanBlock"
      :raw="scanBlock?.raw ?? ''"
      :reason="scanBlock?.reason ?? ''"
      @confirm="scanBlock = null"
    />

    <!-- Required batch fields supplement (spec 2026-12-17-brand-required-
         fields): confirm re-posts the same aggregate request with values. -->
    <RequiredFieldsDialog
      v-if="missingFields"
      :missing="missingFields"
      :prefill="missingPrefill"
      :applying="scanning"
      @confirm="onMissingFieldsConfirm"
      @cancel="missingFields = null; missingResubmit = null"
    />

    <!-- Manual entry (spec 2026-11-25-manual-entry-receiving-design): explicit
         fields through scan-aggregate, no raw → no dedup, per-box commits. -->
    <ManualEntryModal
      v-model="manualEntryOpen"
      :items="manualEntryItems"
      :commit="commitManualEntry"
      :idempotent="true"
      :reconcile-request="reconcileManualRequest"
    />

    <!-- Box scan (掃箱): the task's cartons, searchable; while open the
         hardware scan selects a box (carton QR / carton number), rows are
         tappable. A selection asks for a confirm before the one-shot credit. -->
    <CnScanBoxDialog
      v-if="boxScanOpen"
      :entries="scanBoxEntries"
      :multi-invoice="boxMultiInvoice"
      @select="(entry) => selectBoxEntry(entry)"
      @scan="(value) => handleBoxScan(value)"
      @close="closeBoxScan"
    />

    <!-- Box-credit confirm: shows the box's live item count + total qty so a
         mis-scan can be caught before one aggregate takes event credits it. -->
    <div
      v-if="boxScanConfirm"
      class="modal-backdrop modal-backdrop--top"
      @click.self="boxScanConfirm = null"
    >
      <div class="modal">
        <h3 class="modal__title">
          {{ $t("receivingScan.box.confirmTitle", { ctn: boxScanConfirm.entry.ctnNo }) }}
        </h3>
        <p v-if="boxMultiInvoice" class="item-meta">{{ boxScanConfirm.entry.invoiceNo }}</p>
        <p class="item-meta">
          {{ $t("receivingScan.box.seq", {
            boxSeq: boxScanConfirm.entry.boxSeq,
            totalBoxes: boxScanConfirm.entry.totalBoxes,
          }) }}
        </p>
        <p>
          {{ $t("receivingScan.box.confirmBody", {
            n: boxScanConfirm.entry.takes.length,
            qty: boxScanConfirm.entry.takeQty,
          }) }}
        </p>
        <p v-if="boxScanConfirm.entry.unknownQtyCount > 0" class="item-meta item-meta--note">
          {{ $t("receivingScan.box.confirmUnknown", { n: boxScanConfirm.entry.unknownQtyCount }) }}
        </p>
        <p v-if="boxScanConfirm.entry.doneCount > 0" class="item-meta">
          {{ $t("receivingScan.box.confirmDone", { n: boxScanConfirm.entry.doneCount }) }}
        </p>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="boxScanConfirm = null">{{ $t("actions.cancel") }}</button>
          <button class="btn" :disabled="scanning" @click="submitBoxScan(boxScanConfirm)">
            {{ scanning ? $t("actions.confirming") : $t("receivingScan.box.confirmCredit") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Flag dialog (applies to the group's open lines) -->
    <div v-if="flagOpen && flagGroup" class="modal-backdrop" @click.self="flagOpen = false">
      <div class="modal">
        <h3 class="modal__title">
          {{ $t("receivingScan.flagTitle", { part: flagGroup.wclItemNo || flagGroup.partNo }) }}
        </h3>
        <label v-for="reason in flagReasons" :key="reason" class="modal__radio">
          <input v-model="flagReason" type="radio" :value="reason" />
          <span>{{ $t(`receivingScan.reasons.${reason}`) }}</span>
        </label>
        <label v-if="flagReason === 'wrong_part'" class="modal__field">
          <span>{{ $t("receivingScan.wrongPartNo") }}</span>
          <input v-model="flagWrongPartNo" class="modal__input" type="text" />
        </label>
        <label v-if="flagReason === 'expired'" class="modal__field">
          <span>{{ $t("receivingScan.flagDateCode") }}</span>
          <input v-model="flagText" class="modal__input" type="text" />
        </label>
        <label v-if="flagReason === 'other'" class="modal__field">
          <span>{{ $t("receivingScan.flagOtherReason") }}</span>
          <input v-model="flagText" class="modal__input" type="text" />
        </label>
        <!-- CR-047: shortfall qty (short_ship, distributed FIFO) / surplus qty
             (over_ship, per line). Only meaningful when expected qty is known
             for short_ship. -->
        <label v-if="flagUsesQty(flagReason)" class="modal__field">
          <span>{{
            flagReason === "over_ship"
              ? $t("receivingScan.flagOverQty")
              : $t("receivingScan.flagQty", { max: flagShortfall(flagGroup) ?? 0 })
          }}</span>
          <input v-model="flagQty" class="modal__input" type="number" inputmode="numeric" min="1" :max="flagReason === 'short_ship' ? (flagShortfall(flagGroup) ?? undefined) : undefined" />
        </label>
        <label class="modal__field">
          <span>{{ $t("receivingScan.flagNote") }}</span>
          <input v-model="flagNote" class="modal__input" type="text" />
        </label>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="flagOpen = false">{{ $t("actions.cancel") }}</button>
          <button class="btn" :disabled="submitting" @click="submitFlag">
            {{ submitting ? $t("actions.confirming") : $t("receivingScan.flag") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Reset group review: revision-gated because it reverses shared credit. -->
    <div v-if="resetOpen && resetTarget" class="modal-backdrop" @click.self="resetOpen = false">
      <div class="modal">
        <p>{{ $t("receivingScan.confirmResetGroup", {
          part: resetTarget.wclItemNo || resetTarget.partNo,
          qty: fmtQty(resetTarget.scanQty),
        }) }}</p>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="resetOpen = false">{{ $t("actions.cancel") }}</button>
          <button class="btn btn--danger" :disabled="submitting" @click="confirmReset">
            {{ submitting ? $t("actions.confirming") : $t("receivingScan.reset") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Finalize confirm (CR-047: unscanned + partially-scanned lines both
         auto-flag 'short_ship'; the scanned qty on partials is preserved) -->
    <div v-if="finalizeOpen" class="modal-backdrop" @click.self="finalizeOpen = false">
      <div class="modal">
        <p v-if="unscannedCount > 0 && shortfallCount > 0">
          {{ $t("receivingScan.confirmFinalizeMixed", { unresolved: unscannedCount, shortfall: shortfallCount }) }}
        </p>
        <p v-else-if="unscannedCount > 0">
          {{ $t("receivingScan.confirmFinalizeUnresolved", { count: unscannedCount }) }}
        </p>
        <p v-else-if="shortfallCount > 0">
          {{ $t("receivingScan.confirmFinalizeShortfall", { count: shortfallCount }) }}
        </p>
        <p v-else>{{ $t("receivingScan.confirmFinalize") }}</p>
        <p class="item-meta">{{ $t("receivingScan.confirmAllFinished") }}</p>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="finalizeOpen = false">{{ $t("actions.cancel") }}</button>
          <button
            v-if="unscannedCount + shortfallCount > 0"
            class="btn btn--danger"
            :disabled="submitting"
            @click="finalize('short_ship')"
          >
            {{ submitting ? $t("actions.confirming") : $t("receivingScan.markRemainingMissing") }}
          </button>
          <button v-else class="btn" :disabled="submitting" @click="finalize()">
            {{ submitting ? $t("actions.confirming") : $t("receivingScan.finalize") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Remove-scan confirm (CR-046) -->
    <div v-if="removeEvent" class="modal-backdrop" @click.self="removeEvent = null">
      <div class="modal">
        <p>{{ $t("receivingScan.confirmRemoveScan", { qty: fmtQty(removeEvent.qty) }) }}</p>
        <div class="modal__actions">
          <button class="btn btn--ghost" @click="removeEvent = null">{{ $t("actions.cancel") }}</button>
          <button class="btn btn--danger" :disabled="submitting" @click="confirmRemove">
            {{ submitting ? $t("actions.confirming") : $t("receivingScan.removeScan") }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cn-scan {
  padding-bottom: 4.5rem;
}
.empty {
  color: var(--muted);
}
.order-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 0.75rem;
  margin-bottom: 1rem;
}
.order-card__batch {
  margin: 0 0 0.5rem;
  font-size: 1.125rem;
}
.pending-request {
  display: grid;
  gap: 0.625rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 0.75rem;
  margin-bottom: 1rem;
}
.pending-request p {
  margin: 0;
}
.pending-request__actions {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.5rem;
}
.group {
  display: grid;
  gap: 0.25rem;
}
.item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 0.625rem 0.75rem;
}
.item__main {
  display: grid;
  gap: 0.125rem;
  min-width: 0;
}
.item__line1 {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.item-part {
  font-weight: 600;
  word-break: break-all;
}
.item-meta {
  color: var(--muted);
  font-size: 0.85rem;
  word-break: break-all;
}
.item-meta--chips {
  display: flex;
  gap: 0.375rem;
  flex-wrap: wrap;
}
.chip {
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  padding: 0 0.375rem;
  font-size: 0.8rem;
}
.item-meta--note {
  color: var(--danger);
}
.item__actions {
  display: flex;
  gap: 0.375rem;
  flex-shrink: 0;
}
.events {
  display: grid;
  gap: 0.375rem;
  background: var(--surface);
  border: 1px dashed var(--border);
  border-radius: 0.75rem;
  padding: 0.5rem 0.75rem;
}
.event {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.event__main {
  display: grid;
  gap: 0.125rem;
  min-width: 0;
}
.event__head {
  font-size: 0.9rem;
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
/* Lift the camera FAB clear of the fixed finalize footer (footer ≈ 4rem tall). */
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
/* The box-credit confirm stacks above the box picker (z 100). */
.modal-backdrop--top {
  z-index: 110;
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
.modal__radio {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.95rem;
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
.modal__actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  flex-wrap: wrap;
}
</style>
