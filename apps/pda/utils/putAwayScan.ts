import { normalizePartNo } from "~/utils/text";
import type { PutAwayBox, PutAwayExpectedItem, Shelf } from "~/services/types";

/**
 * Where a hardware scan on the put-away page should go, checked in order:
 * shelf label (exact shelf code) → box label (an order's placed box id, the
 * order's staging box id, or a `BOX-*` generated-format id) → anything else is
 * a supplier item label. Box ids that are neither the order's nor
 * `BOX-*`-prefixed fall through to the item flow — the scan-box dialog remains
 * the entry point for those.
 */
export type PutAwayScanClass =
  | { type: "shelf"; code: string }
  | { type: "box"; boxId: string; existing: PutAwayBox | null; staging: boolean }
  | { type: "item" };

export function classifyPutAwayScan(
  raw: string,
  shelves: Shelf[],
  boxes: PutAwayBox[],
  stagingBoxId?: string | null
): PutAwayScanClass {
  const value = raw.trim();
  if (!value) return { type: "item" };
  const upper = value.toUpperCase();
  const shelf = shelves.find((s) => s.code.toUpperCase() === upper);
  if (shelf) return { type: "shelf", code: shelf.code };
  const existing = boxes.find((b) => b.id.toUpperCase() === upper) ?? null;
  if (existing) return { type: "box", boxId: existing.id, existing, staging: false };
  if (stagingBoxId && stagingBoxId.toUpperCase() === upper)
    return { type: "box", boxId: stagingBoxId, existing: null, staging: true };
  if (/^box-/i.test(value)) return { type: "box", boxId: value, existing: null, staging: false };
  return { type: "item" };
}

/**
 * First item whose part number or WCL item no matches the label's part no /
 * WCL item no (space-insensitive — same key rule as the picking scan queue's
 * findTarget) and whose remaining qty fits the scanned qty. `remainingQty` is
 * already net of staged scans (server-side, see apps/backend/src/db/putaway.ts).
 * Supplier templates return space-stripped item ids (collapseSpaces in
 * parseOcrScan.ts), so a space-preserving compare would miss parts whose
 * master part number contains spaces.
 */
export function findPutAwayTarget(
  items: PutAwayExpectedItem[],
  partNo: string,
  qty: number,
  wclItemNo?: string
): PutAwayExpectedItem | null {
  const scannedKeys = [partNo, wclItemNo]
    .filter((v): v is string => !!v)
    .map((v) => normalizePartNo(v));
  if (scannedKeys.length === 0 || !Number.isInteger(qty) || qty <= 0) return null;
  for (const item of items) {
    const itemKeys = [item.partNo, item.wclItemNo]
      .filter((v): v is string => !!v)
      .map((v) => normalizePartNo(v));
    if (!itemKeys.some((k) => scannedKeys.includes(k))) continue;
    if (qty <= (item.remainingQty ?? 0)) return item;
  }
  return null;
}

/**
 * Like findPutAwayTarget, but allows one label's qty to span several order
 * lines with the same part (the same part may sit on multiple invoice
 * lines, e.g. 300 + 20000 — a 20300 package covers neither line alone).
 * Consumes lines in list order, each capped at its remainingQty, returning
 * one portion per line touched, or null when the aggregated remaining of
 * all matching lines cannot cover the qty. Every portion is written as its
 * own per-line scan so the backend's per-line guards stay intact.
 */
export function findPutAwayTargets(
  items: PutAwayExpectedItem[],
  partNo: string,
  qty: number,
  wclItemNo?: string
): { item: PutAwayExpectedItem; qty: number }[] | null {
  const scannedKeys = [partNo, wclItemNo]
    .filter((v): v is string => !!v)
    .map((v) => normalizePartNo(v));
  if (scannedKeys.length === 0 || !Number.isInteger(qty) || qty <= 0) return null;
  const portions: { item: PutAwayExpectedItem; qty: number }[] = [];
  let remaining = qty;
  for (const item of items) {
    const itemKeys = [item.partNo, item.wclItemNo]
      .filter((v): v is string => !!v)
      .map((v) => normalizePartNo(v));
    if (!itemKeys.some((k) => scannedKeys.includes(k))) continue;
    const available = item.remainingQty ?? 0;
    if (available <= 0) continue;
    const take = Math.min(available, remaining);
    portions.push({ item, qty: take });
    remaining -= take;
    if (remaining === 0) return portions;
  }
  return null;
}

/**
 * Whole-carton lookup (the put-away port of picking's carton scan): a supplier
 * carton's contents are declared on the invoice lines, so scanning its barcode
 * puts away every line of that carton in one go. Exact match on `ctnNo`
 * first; then containment, because carton barcodes often wrap the ctn_no in
 * extra wording (e.g. KOA carton X273 scans as "TCX273"). ctn_no values under
 * 4 chars stay exact-only — they would false-positive inside unrelated scans.
 * Only lines with remaining qty match; done lines are skipped.
 */
export function matchPutAwayCarton(
  items: PutAwayExpectedItem[],
  raw: string
): PutAwayExpectedItem[] {
  const wanted = raw.trim().toUpperCase();
  if (!wanted) return [];
  const alive = items.filter((i) => (i.remainingQty ?? 0) > 0 && i.ctnNo);
  const exact = alive.filter((i) => i.ctnNo!.trim().toUpperCase() === wanted);
  if (exact.length > 0) return exact;
  return alive.filter((i) => {
    const ctn = i.ctnNo!.trim().toUpperCase();
    return ctn.length >= 4 && wanted.includes(ctn);
  });
}

/** Digit-run-aware compare: "9" < "10", "PO2A" < "PO10A" (alpha runs
 * case-insensitive). Empty sorts first. */
export function compareNumericAware(a: string, b: string): number {
  const ra = a.match(/(\d+|\D+)/g) ?? [];
  const rb = b.match(/(\d+|\D+)/g) ?? [];
  const n = Math.max(ra.length, rb.length);
  for (let i = 0; i < n; i++) {
    const x = ra[i];
    const y = rb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const cmp = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y, undefined, { sensitivity: "base" });
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/** CN put-away detail list order: po_line, then part_no (both numeric-aware;
 * items without a po_line trail at the end, ordered by part_no). */
export function compareByPoLineThenPartNo(
  a: Pick<PutAwayExpectedItem, "poLine" | "partNo">,
  b: Pick<PutAwayExpectedItem, "poLine" | "partNo">
): number {
  const al = a.poLine?.trim() ?? "";
  const bl = b.poLine?.trim() ?? "";
  if (!al && !bl) return compareNumericAware(a.partNo, b.partNo);
  if (!al) return 1;
  if (!bl) return -1;
  const c = compareNumericAware(al, bl);
  return c !== 0 ? c : compareNumericAware(a.partNo, b.partNo);
}

/**
 * CN put-away variant of findPutAwayTargets (spec
 * 2026-10-16-customer-receiving-upload-design.md): identical part-key +
 * FIFO qty-split semantics, plus the CN item's plain-text `ctnNo` as an
 * extra match key — CN labels may identify the item by carton number
 * instead of part number. CN items have no box/lot entities, so no other
 * standard-only fields are consulted.
 *
 * `exactQtyFirst` (box-dialog only, spec
 * 2026-12-04-cn-putaway-box-picker-exact-qty-design.md): when one product
 * sits on several lines of the same box, a scanned label whose qty equals
 * one matching line's remaining qty goes WHOLE to that line (one-to-one)
 * instead of being split FIFO across the lines. No exact hit → the FIFO
 * split runs as before. Ties (equal remaining qty, same part) resolve FIFO
 * — the lines are interchangeable for the same product and qty.
 */
export function findCnPutAwayTargets(
  items: PutAwayExpectedItem[],
  partNo: string,
  qty: number,
  wclItemNo?: string,
  opts: { exactQtyFirst?: boolean } = {}
): { item: PutAwayExpectedItem; qty: number }[] | null {
  const scannedKeys = [partNo, wclItemNo]
    .filter((v): v is string => !!v)
    .map((v) => normalizePartNo(v));
  if (scannedKeys.length === 0 || !Number.isInteger(qty) || qty <= 0) return null;
  if (opts.exactQtyFirst) {
    for (const item of items) {
      const itemKeys = [item.partNo, item.wclItemNo, item.ctnNo]
        .filter((v): v is string => !!v)
        .map((v) => normalizePartNo(v));
      if (!itemKeys.some((k) => scannedKeys.includes(k))) continue;
      if ((item.remainingQty ?? 0) === qty) return [{ item, qty }];
    }
  }
  const portions: { item: PutAwayExpectedItem; qty: number }[] = [];
  let remaining = qty;
  for (const item of items) {
    const itemKeys = [item.partNo, item.wclItemNo, item.ctnNo]
      .filter((v): v is string => !!v)
      .map((v) => normalizePartNo(v));
    if (!itemKeys.some((k) => scannedKeys.includes(k))) continue;
    const available = item.remainingQty ?? 0;
    if (available <= 0) continue;
    const take = Math.min(available, remaining);
    portions.push({ item, qty: take });
    remaining -= take;
    if (remaining === 0) return portions;
  }
  return null;
}
