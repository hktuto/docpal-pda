import { computed, ref, type Ref } from "vue";
import type { PickingOrderDetail, PickingShelfStockQuery } from "~/services/types";
import type { OcrInput } from "~/utils/ocrNormalize";
import type { DateCodeFormat } from "~/utils/dateCode";
import { missingRequiredFields as missingOfEffective } from "~/utils/requiredFields";
import { usePickingScanQueue, type ScanQueueRow } from "~/composables/usePickingScanQueue";
import { useLabelScan, ocrResultToInput } from "~/composables/useLabelScan";
import { createShelfStockChecker } from "~/utils/shelfStockCheck";
import { normalizePartNo, reelRecordPartKeys } from "~/utils/text";
import { buildReelIdentity } from "~/utils/reelIdentity";
import type { PickFromBoxEntry } from "~/components/picking/PickFromBoxDialog.vue";

export type PickingShelfScanMode = "off" | "require-match" | "require-any";

export interface ScanSessionResult {
  ok: boolean;
  /** i18n suffix under `picking.scanSession.` when not ok. */
  message?: string;
  /** Interpolation params for the failure message (e.g. coo_mismatch's
   *  scanned/expected) — the queue's ScanRejection params, flattened here. */
  params?: Record<string, string>;
  /** What happened on success — the page maps it to a toast. */
  kind?: "queued" | "carton" | "shelf" | "boxpick" | "order-link";
  /** Carton auto-queue summary (kind "carton"). */
  count?: number;
  qty?: number;
  /** missing_required_fields pre-gate (spec 2026-12-17-brand-required-
   *  fields): the page opens the supplement dialog, then re-queues the scan
   *  via the session's resubmitWithFields. */
  missing?: string[];
}

export interface PickingScanSessionOptions {
  /** Live ref of the order's items (the queue validates against these). */
  orderItems: Ref<PickingOrderDetail["items"]>;
  /** Order-level org/sub-inventory scope for the shelf-stock probe. orderId
   *  lets the backend resolve the scope server-side (transfer orders convert
   *  to the from_subinventory source location). */
  scope: Ref<{ orgId?: number; subInventoryCode?: string; orderId?: string }>;
  /** Resolved pickingShelfScan mode (useFlowSteps). */
  shelfMode: Ref<PickingShelfScanMode>;
  /** Resolved dateCodeFormat (useFlowSteps) — drives the queue's scanned-vs-
   *  source date-code compare (label format → canonical YYWW). */
  dateCodeFormat?: Ref<DateCodeFormat>;
  /** Backend shelf-stock probe (warehouse.getPickingShelfStock → qty). */
  shelfStockFn: (query: PickingShelfStockQuery) => Promise<number>;
  /** Brand → required batch fields (GET /scan-templates cache, spec
   *  2026-12-17-brand-required-fields): the queue-time pre-gate. Optional —
   *  when absent the backend's structured 409 is the only gate. */
  requiredFieldsFn?: (brands: readonly (string | null | undefined)[]) => Promise<string[]>;
  /** Flow config pickingScanRecord = "aggregate" → label scans queue against
   *  the ORDER (scan-reel) instead of line items; optional, default false. */
  aggregate?: Ref<boolean>;
  /** Scan part-exception translator (owner 2026-12-22): rewrites a scanned
   *  part identity to its mapped target wcl key for MATCHING (identity
   *  unchanged on no hit / cache failure). The picking page injects
   *  translateScanIdentity bound to the warehouse service; default = no-op
   *  (framework-free session, the exceptions never narrow matching). */
  translateMatch?: (scanned: { partNo?: string | null; wclItemNo?: string | null }) => Promise<{ partNo: string; wclItemNo: string | null }>;
  /** Live ref of the whole order (aggregate completion reads orderScanRecord
   *  per part). Optional — only needed in aggregate mode. */
  order?: Ref<PickingOrderDetail | null>;
}

/**
 * Picking scan-session state + routing (spec
 * docs/superpowers/specs/2026-10-12-picking-unified-detail-scan-design.md):
 * the client-side scan queue, sticky shelf-scan context, pick-from-box
 * dialog, carton auto-queue and apply-with-re-resolve — the mechanics of
 * the old scan page, framework-free so the page owns all toasts/beeps/modals.
 * The unified page drains the queue automatically on every scan (auto-apply
 * amendment 2026-10-14); the old scan page batch-applies on Confirm.
 */
export function usePickingScanSession(options: PickingScanSessionOptions) {
  const { orderItems, scope, shelfMode, shelfStockFn, aggregate } = options;
  const isAggregate = () => aggregate?.value === true;
  const orderRef = options.order;
  const { parseRawValue } = useLabelScan();
  const translateMatch =
    options.translateMatch ??
    ((scanned: { partNo?: string | null; wclItemNo?: string | null }) =>
      Promise.resolve({ partNo: String(scanned.partNo ?? ""), wclItemNo: scanned.wclItemNo ?? null }));
  // Scan part-exception translation (owner 2026-12-22): the page injects the
  // cache-backed translator (translateScanIdentity + GET /scan-part-
  // exceptions); absent = identity passes through unchanged (the session
  // stays framework-free — the hook keeps Nuxt auto-imports out of here).

  const {
    rows,
    queuedRows,
    addScan,
    addScanAggregate,
    findTargets,
    matchBoxAllocations,
    matchCartonAllocations,
    cartonList,
    addCartonScan,
    addCartonScanAggregate,
    allocationRemaining,
    addAllocationScan,
    removeRow,
    forgetAppliedRaw,
    reresolveQueued,
    applyAll,
  } = usePickingScanQueue(orderItems, { dateCodeFormat: options.dateCodeFormat, aggregate });

  const queuedCount = computed(() => rows.value.filter((r) => r.status === "queued").length);
  const applying = ref(false);
  const requireShelfScan = computed(() => shelfMode.value !== "off");

  // Sticky shelf-scan context (require-* modes): one shelf/box scan per
  // location visit; replaced by the next shelf scan or cleared manually.
  const pendingShelf = ref<{ label: string; shelfCode: string | null; boxId: string | null } | null>(null);
  const shelfStockChecker = createShelfStockChecker(shelfStockFn);

  // "Pick from box" dialog (off mode): scanning a shelf box/shelf barcode
  // lists what the order still needs from it.
  const boxPickId = ref<string | null>(null);
  const boxPickEntries = computed<PickFromBoxEntry[]>(() => {
    if (!boxPickId.value) return [];
    return matchBoxAllocations(boxPickId.value).map(({ item, allocation }) => ({
      itemId: item.id,
      allocationId: allocation.id,
      lineNumber: item.lineNumber,
      shipmentNumber: item.shipmentNumber,
      partNo: item.partNo,
      wclItemNo: item.wclItemNo,
      lotCode: allocation.lot?.lotCode ?? null,
      dateCode: allocation.lot?.dateCode ?? null,
      brand: allocation.lot?.brand ?? null,
      required: allocation.qty,
      queued: allocation.qty - allocationRemaining(allocation.id),
    }));
  });

  // Distinct parts.brand values of the order's items — brand-scoped template
  // lookup tries these suppliers' QR templates first (rest as fallback).
  const orderBrands = computed(() => [
    ...new Set(orderItems.value.map((i) => i.brand).filter((b): b is string => !!b)),
  ]);

  // The order's part keys as decode targets (POST /scan/decode): the backend
  // gates template matches on them and — for NCC drawing codes / TE truncated
  // MPNs — accepts the translated identity only when exactly one resolved
  // wcl_item_no is on this order. Without targets the NCC resolution falls
  // back to the FIRST database match, which can be the wrong part when one
  // drawing no maps to several wcl item numbers.
  const orderTargets = computed(() => {
    const keys = new Set<string>();
    for (const item of orderItems.value) {
      if (item.partNo) keys.add(item.partNo);
      if (item.wclItemNo) keys.add(item.wclItemNo);
    }
    return [...keys];
  });

  /** Set/replace the sticky shelf context from a scan that matched an
   *  allocation's shelf box / shelf code. Transfer promises carry no lot —
   *  the scanned shelf code itself is the location (their from-side stock). */
  function setPendingShelfFromMatch(rawValue: string) {
    const match = matchBoxAllocations(rawValue)[0];
    const lot = match?.allocation.lot;
    pendingShelf.value = {
      label: rawValue.trim(),
      shelfCode: lot?.shelfCode ?? (match?.allocation.transfer ? rawValue.trim() : null),
      boxId: lot?.boxId ?? null,
    };
  }

  function clearPendingShelf() {
    pendingShelf.value = null;
  }

  function closeBoxPick() {
    boxPickId.value = null;
  }

  function removeGroup(keys: string[]) {
    for (const key of keys) removeRow(key);
  }

  /** Queue one parsed label record (QR or OCR). The sticky shelf context is
   *  required ONLY when the scan's matched allocations include a lot-sourced
   *  one — receiving-area (dock / receiving-carton) sources have no shelf to
   *  scan (the backend enforces shelf_scan_required inside the inventory-lot
   *  branch only, `scanPickingItem`). require-match additionally pre-checks
   *  the pending shelf's stock for lot-sourced matches (the backend's
   *  no_stock_at_location 409 is the safety net). */
  async function handleParsed(
    parsed: OcrInput,
    raw: string,
    source: ScanQueueRow["source"]
  ): Promise<ScanSessionResult> {
    // Scan part-exception translation (owner 2026-12-22): a scanned key that
    // matches no parts-master row is rewritten to its mapped target wcl key
    // for MATCHING (wcl key first, part_no key after — same order as the
    // backend helper). The scan-truth fields (reel identity, scanned_* row
    // fields) keep the label's own values; the exception only ever widens
    // matching (part_no stays the union fallback).
    const matchParsed = await translateMatch({
      partNo: String(parsed.partNo ?? ""),
      wclItemNo: parsed.wclItemNo,
    });
    const identityUnchanged =
      matchParsed.partNo === String(parsed.partNo ?? "") && matchParsed.wclItemNo === (parsed.wclItemNo ?? null);
    const match = identityUnchanged ? undefined : matchParsed;
    if (requireShelfScan.value) {
      const qty = typeof parsed.qty === "number" ? parsed.qty : Number(parsed.qty);
      const targets = findTargets(
        { partNo: matchParsed.partNo, wclItemNo: matchParsed.wclItemNo ?? undefined },
        qty
      );
      const needsShelf = !!targets?.some(
        (p) => p.allocation.lot != null || !!p.allocation.transfer?.shelfCodes?.length
      );
      // Transfer-promise stock lives at the transfer's from-pair, outside the
      // order's own scope — the require-match presence pre-check (scoped to
      // the order) would false-negative; the backend divert path is the net.
      const transferOnly =
        !!targets?.length &&
        targets.every((p) => !p.allocation.lot && !!p.allocation.transfer?.shelfCodes?.length);
      if (needsShelf) {
        if (!pendingShelf.value) return { ok: false, message: "scanShelfFirst" };
        if (shelfMode.value === "require-match" && !transferOnly) {
          const stocked = await shelfStockChecker.hasStock({
            partNo: matchParsed.partNo,
            wclItemNo: matchParsed.wclItemNo || undefined,
            shelfCode: pendingShelf.value.shelfCode ?? undefined,
            boxId: pendingShelf.value.boxId ?? undefined,
            orgId: scope.value.orgId,
            subInventoryCode: scope.value.subInventoryCode,
            orderId: scope.value.orderId,
          });
          if (!stocked) return { ok: false, message: "item_not_on_shelf" };
        }
      }
    }
    // Duplicate reel guard at SCAN time (2026-11-19): when the decoded label
    // carries a serialNo (template has a serial group — e.g. NCC), the raw
    // code identifies ONE physical reel. If that exact code is already
    // committed on this order (last fetch: item packages + the aggregate
    // scan record — covers scans from previous sessions), reject here
    // instead of waiting for the backend's commit-time 409.
    if (isAggregate() && parsed.serialNo) {
      // Reel identity (2026-12 KOA fix): committed rows store
      // part|LOT|SERIAL|qty, so a re-scan through a different symbology
      // (different raw string) is still caught here; rows without an
      // identity (legacy) only match their raw.
      const identity = buildReelIdentity({
        partNo: String(parsed.partNo ?? ""),
        lotCode: parsed.lotCode || null,
        dateCode: parsed.dateCode ? String(parsed.dateCode) : null,
        serialNo: parsed.serialNo ?? null,
        qty: typeof parsed.qty === "number" ? parsed.qty : Number(parsed.qty),
      });
      const committed =
        orderItems.value.some((i) =>
          (i.packages ?? []).some((p) => p.labelBarcode === raw || (!!identity && p.reelIdentity === identity))
        ) ||
        (orderRef?.value?.orderScanRecord ?? []).some(
          (p) => p.labelBarcode === raw || (!!identity && p.reelIdentity === identity)
        );
      if (committed) return { ok: false, message: "duplicate" };
    }
    // Brand required-fields pre-gate (spec 2026-12-17-brand-required-fields):
    // the matched targets' brands gate the scan BEFORE it is queued — a
    // queued-then-409'd batch is bad UX. Effective value = the label parse
    // ?? the allocation source lot's snapshot (the commit's fallback chain).
    // The backend's structured 409 stays the authority (manual entry and
    // legacy clients skip this).
    if (options.requiredFieldsFn) {
      const qty = typeof parsed.qty === "number" ? parsed.qty : Number(parsed.qty);
      const targets = findTargets(
        { partNo: matchParsed.partNo, wclItemNo: matchParsed.wclItemNo ?? undefined, dateCode: parsed.dateCode },
        qty
      );
      if (targets && targets.length > 0) {
        const required = await options.requiredFieldsFn(targets.map((t) => t.item.brand));
        if (required.length > 0) {
          const missing = new Set<string>();
          for (const t of targets) {
            for (const f of missingOfEffective(required, {
              dateCode: parsed.dateCode != null ? String(parsed.dateCode) : t.allocation.lot?.dateCode,
              coo: parsed.coo ?? t.allocation.lot?.coo,
              cow: parsed.cow ?? t.allocation.lot?.cow,
              lotCode: parsed.lotCode ?? t.allocation.lot?.lotCode,
            })) {
              missing.add(f);
            }
          }
          if (missing.size > 0) {
            missingRetry.value = { parsed, raw, source };
            return { ok: false, message: "missingRequiredFields", missing: [...missing] };
          }
        }
      }
    }
    const result = isAggregate()
      ? addScanAggregate(parsed, raw, source, match)
      : addScan(parsed, raw, source, match);
    return result.ok ? { ok: true, kind: "queued" } : { ok: false, message: result.message, params: result.params };
  }

  /** The failed required-fields attempt — re-queued on dialog confirm with
   *  the supplemented batch values merged into the parsed label. */
  const missingRetry = ref<{ parsed: OcrInput; raw: string; source: ScanQueueRow["source"] } | null>(null);

  /** Dialog cancel: drop the parked attempt (the operator scans again). */
  function forgetMissingRetry(): void {
    missingRetry.value = null;
  }

  async function resubmitWithFields(
    values: { dateCode: string; coo: string; cow: string; lotCode: string }
  ): Promise<ScanSessionResult> {
    const retry = missingRetry.value;
    missingRetry.value = null;
    if (!retry) return { ok: false, message: "missingRequiredFields" };
    const parsed: OcrInput = {
      ...retry.parsed,
      ...(values.dateCode ? { dateCode: values.dateCode } : {}),
      ...(values.coo ? { coo: values.coo } : {}),
      ...(values.cow ? { cow: values.cow } : {}),
      ...(values.lotCode ? { lotCode: values.lotCode } : {}),
    };
    return await handleParsed(parsed, retry.raw, retry.source);
  }

  /** Shelf/box scan handling. In the require-* modes a shelf scan ONLY
   *  sets/replaces the location banner; in off mode it opens the pick-from-box
   *  dialog as a lookup shortcut. */
  function openBoxPick(rawValue: string): ScanSessionResult {
    const matches = matchBoxAllocations(rawValue);
    if (requireShelfScan.value) {
      if (matches.length > 0) {
        setPendingShelfFromMatch(rawValue);
      } else if (shelfMode.value === "require-any") {
        pendingShelf.value = { label: rawValue.trim(), shelfCode: rawValue.trim(), boxId: null };
      } else {
        return { ok: false, message: "no_match" };
      }
      return { ok: true, kind: "shelf" };
    }
    if (matches.length === 0) return { ok: false, message: "no_match" };
    boxPickId.value = rawValue.trim();
    return { ok: true, kind: "boxpick" };
  }

  // Carton-picker dialog (spec 2026-11-28-picking-carton-picker-dialog):
  // the list of the order's cartons doubles as the scan target — while it is
  // open, any scanned barcode selects a box (symbology widened by the page);
  // rows can also be tapped, which covers cartons without a barcode.
  const cartonPickerOpen = ref(false);
  const openCartonPicker = (): void => {
    if (cartonList.value.length === 0) return;
    cartonPickerOpen.value = true;
  };
  const closeCartonPicker = (): void => {
    cartonPickerOpen.value = false;
  };

  /** Scan inside the carton-picker dialog: a carton barcode queues it and
   *  keeps the dialog open — users often pick from several cartons in a row
   *  (identical to a direct carton scan); an order-link QR
   *  signals the page to navigate (kind "order-link"); anything else is a
   *  no_match toast with the dialog kept open. */
  async function handleCartonPickerScan(rawValue: string): Promise<ScanSessionResult> {
    if (matchCartonAllocations(rawValue).length > 0) {
      return queueCarton(rawValue);
    }
    return { ok: false, message: "no_match" };
  }

  /** Dialog row tap — the fallback for cartons without a barcode. The ctn
   *  value itself exact-matches the allocation's boxId (matchCartonAllocations
   *  semantics), so the same queueCarton path applies. The dialog stays open
   *  so the user can queue further cartons. */
  function queueCartonByRow(ctn: string): ScanSessionResult {
    return queueCarton(ctn);
  }

  /** Receiving-carton scan: queue everything this order still needs from it. */
  function queueCarton(rawValue: string): ScanSessionResult {
    const matches = matchCartonAllocations(rawValue);
    if (matches.length === 0) return { ok: false, message: "no_match" };
    // Aggregate mode: one row per part for the whole carton — per-allocation
    // rows share the carton barcode and the 2nd row would hit the backend's
    // duplicate-reel guard (2026-11-23 ctn 00011's 5000+3000 allocation split).
    const result = isAggregate()
      ? addCartonScanAggregate(matches, rawValue.trim())
      : addCartonScan(matches, rawValue.trim());
    if (!result.ok) return { ok: false, message: result.message, count: 0, qty: 0 };
    return { ok: true, kind: "carton", count: result.count, qty: result.qty };
  }

  /** Hardware/camera QR path: supplier label first, receiving carton second
   *  (auto-queue), shelf box/shelf barcode last (pick-from-box dialog). */
  async function handleQrOrBoxScan(rawValue: string): Promise<ScanSessionResult> {
    const parsedResult = await parseRawValue(rawValue, undefined, orderBrands.value, orderTargets.value);
    if (parsedResult.matched) {
      return await handleParsed(ocrResultToInput(parsedResult.parsed), rawValue, "qr");
    }
    if (matchCartonAllocations(rawValue).length > 0) {
      return queueCarton(rawValue);
    }
    return openBoxPick(rawValue);
  }

  /** A scan while the pick-from-box dialog is open: a new box/shelf barcode
   *  switches the dialog; a carton barcode queues the carton (and closes the
   *  dialog); anything else must be a part label for one of the box's items. */
  async function handleBoxPickScan(rawValue: string): Promise<ScanSessionResult> {
    if (matchBoxAllocations(rawValue).length > 0) {
      boxPickId.value = rawValue.trim();
      return { ok: true, kind: "boxpick" };
    }
    if (matchCartonAllocations(rawValue).length > 0) {
      boxPickId.value = null;
      return queueCarton(rawValue);
    }
    const parsedResult = await parseRawValue(rawValue, undefined, orderBrands.value, orderTargets.value);
    if (!parsedResult.matched) return { ok: false, message: "no_match" };
    const parsed = ocrResultToInput(parsedResult.parsed);
    // Unwrapped both sides — a TE label's bare MPN must match the box
    // entry's wrapped master key (AMP(<mpn>)/TE-AMP(<mpn>)). Scan part
    // exceptions translate first (owner 2026-12-22): a scanned key that
    // matches no master row resolves to its target wcl key before the
    // entry compare, and the entry's wcl key participates too.
    const matchParsed = await translateMatch({
      partNo: String(parsed.partNo ?? ""),
      wclItemNo: parsed.wclItemNo,
    });
    const effectiveKeys = [matchParsed.wclItemNo, matchParsed.partNo]
      .filter((v): v is string => !!v)
      .map((v) => normalizePartNo(v));
    const entry = boxPickEntries.value.find((e) =>
      effectiveKeys.includes(normalizePartNo(e.partNo)) ||
      (e.wclItemNo != null && effectiveKeys.includes(normalizePartNo(e.wclItemNo)))
    );
    if (!entry) return { ok: false, message: "part_not_in_box" };
    const result = addAllocationScan(entry.itemId, entry.allocationId, parsed, rawValue, "qr");
    return result.ok ? { ok: true, kind: "queued" } : { ok: false, message: result.message, params: result.params };
  }

  /** Queued qty per picking item id (for the collapsed progress line). */
  const queuedQtyByItem = computed(() => {
    const map: Record<string, number> = {};
    for (const r of rows.value) {
      if (r.status !== "queued") continue;
      map[r.itemId] = (map[r.itemId] ?? 0) + r.qty;
    }
    return map;
  });

  function scannedQtyOf(item: PickingOrderDetail["items"][number]): number {
    return (item.packages ?? []).reduce((sum, p) => sum + p.qty, 0);
  }

  /** Per-part scanned totals (2026-11-19 aggregate scan-record): bound
   *  packages from the last fetch + the order-level scan record. */
  function partScannedTotals(): Map<string, number> {
    const totals = new Map<string, number>();
    const order = orderRef?.value;
    const bump = (part: string | null | undefined, qty: number) => {
      if (!part) return;
      totals.set(part, (totals.get(part) ?? 0) + qty);
    };
    for (const item of orderItems.value) {
      for (const p of item.packages ?? []) bump(item.partNo, p.qty);
    }
    for (const p of order?.orderScanRecord ?? []) {
    // Map by ANY decoded identity — the wcl no (KOA*…) can normalize
    // differently from the part no.
    for (const key of reelRecordPartKeys(p)) {
      bump(orderItems.value.find((i) => normalizePartNo(i.partNo) === key)?.partNo ?? key, p.qty);
    }
  }
    return totals;
  }

  /** Per-part demand. */
  function partDemands(): Map<string, number> {
    const demand = new Map<string, number>();
    for (const item of orderItems.value) {
      demand.set(item.partNo, (demand.get(item.partNo) ?? 0) + item.qty);
    }
    return demand;
  }

  // Progress-based completion (spec 2026-10-03): every item fully scanned
  // (Σ packages from the last order fetch) with an empty queue. Aggregate
  // mode completes per part (bound + order-level scan record ≥ demand).
  const completed = computed(() => {
    const items = orderItems.value;
    if (items.length === 0) return false;
    if (queuedCount.value !== 0) return false;
    if (!isAggregate()) return items.every((i) => scannedQtyOf(i) >= i.qty);
    const totals = partScannedTotals();
    const demand = partDemands();
    for (const [part, qty] of demand) {
      if ((totals.get(part) ?? 0) < qty) return false;
    }
    return true;
  });

  // The queued scans cover what the server has not confirmed yet — every
  // item's required qty is matched. The page watches this for the
  // success-cue + auto-confirm prompt (one prompt per transition).
  const orderMatched = computed(() => {
    const items = orderItems.value;
    if (items.length === 0 || queuedCount.value === 0) return false;
    if (!isAggregate()) return items.every((i) => scannedQtyOf(i) + (queuedQtyByItem.value[i.id] ?? 0) >= i.qty);
    const demand = partDemands();
    for (const item of items) {
      const pending = queuedRows.value.filter((r) => r.partNo === item.partNo).reduce((s, r) => s + r.qty, 0);
      const totals = partScannedTotals();
      if ((totals.get(item.partNo) ?? 0) + pending < (demand.get(item.partNo) ?? 0)) return false;
    }
    return true;
  });

  // Remaining shelf/box (lot-sourced) pick work: the sticky shelf scan and
  // its banner only apply while this is true — dock/receiving-carton
  // allocations have no shelf, so a dock-only order never asks for one.
  const shelfWorkRemaining = computed(() =>
    orderItems.value.some(
      (i) =>
        scannedQtyOf(i) < i.qty &&
        (i.allocations ?? []).some((a) => a.lot != null && allocationRemaining(a.id) > 0)
    )
  );

  /** Apply every queued row sequentially via `scanFn` (the page's
   *  scanPickingItem wrapper, including the sticky shelf context), draining
   *  rows queued mid-apply too. After each successful apply the order
   *  refetches and the queue re-resolves (the backend rebuilds allocation
   *  ids). No-op while a drain is running. Returns the failed-row count of
   *  the final state. */
  async function confirm(
    scanFn: (row: ScanQueueRow) => Promise<void>,
    errorMessage: (e: unknown) => string,
    afterApply?: () => Promise<void>
  ): Promise<number> {
    if (applying.value || queuedCount.value === 0) return 0;
    applying.value = true;
    boxPickId.value = null;
    try {
      return await applyAll(scanFn, errorMessage, afterApply);
    } finally {
      applying.value = false;
    }
  }

  return {
    rows,
    queuedCount,
    queuedQtyByItem,
    applying,
    requireShelfScan,
    pendingShelf,
    boxPickId,
    boxPickEntries,
    cartonList,
    cartonPickerOpen,
    openCartonPicker,
    closeCartonPicker,
    handleCartonPickerScan,
    queueCartonByRow,
    orderBrands,
    orderTargets,
    completed,
    orderMatched,
    shelfWorkRemaining,
    setPendingShelfFromMatch,
    clearPendingShelf,
    closeBoxPick,
    removeGroup,
    forgetAppliedRaw,
    handleParsed,
    queueCarton,
    openBoxPick,
    handleQrOrBoxScan,
    handleBoxPickScan,
    reresolveQueued,
    confirm,
    resubmitWithFields,
    forgetMissingRetry,
  };
}

export type PickingScanSession = ReturnType<typeof usePickingScanSession>;
