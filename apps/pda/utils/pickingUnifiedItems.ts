// Pure logic for the picking unified list (spec
// docs/superpowers/specs/2026-10-12-picking-unified-detail-scan-design.md §5):
// collapsed-line rendering (both collapsedStyle modes) and pending-scan
// aggregation. Framework-free (no vue import) so it unit-tests in the
// node-env vitest suite; the component owns markup and passes i18n `t`.

import type { PickingOrderDetail } from "~/services/types";
import type { ScanQueueRow } from "~/composables/usePickingScanQueue";
import type { PdaDetailCollapsedStyle } from "~/utils/viewConfig";
import { formatCompactQtyUpper } from "~/utils/formatNumber";
import { normalizePartNo, reelRecordPartKeys } from "~/utils/text";
import { toBrandDateCodeDisplay, type BrandDateCodeFormat, type DateCodeFormat, type DateCodeRender } from "~/utils/dateCode";
import { IDENTITY_DETAIL_FIELDS, PICKING_GROUP_FIELDS } from "~/utils/viewConfig";

type PickingItem = PickingOrderDetail["items"][number];

/** Allocation display form (merged across a part group's lines/sources). */
export interface UnifiedAllocation {
  lot: {
    lotCode: string | null;
    shelfCode: string | null;
    dateCode: string | null;
    dateCodeExact?: string | null;
    coo: string | null;
    cow: string | null;
    brand?: string | null;
  } | null;
  boxId: string | null;
  /** Internal-transfer promise (spec 2026-11-17): stock physically still on
   *  the transfer until its finish materializes the lots. */
  transfer?: {
    orderId: string;
    orderNo: string;
    status: string;
    /** From-side shelf display names (FIFO by date code) — where the goods
     *  physically sit before the transfer finishes. */
    shelves?: string[];
    /** Raw shelf codes for the same lots (the value shelf labels scan). */
    shelfCodes?: string[];
  } | null;
  qty: number;
}

/** Collapsed line-2 input (everything the formatters need). */
export interface UnifiedCollapsedMetaArgs {
  scannedQty: number;
  qty: number;
  queuedQty: number;
  actionable: boolean;
  collapsedStyle: PdaDetailCollapsedStyle;
  itemFields: readonly string[];
  allocations: UnifiedAllocation[];
  /** Resolved flow config dateCodeFormat — drives the allocation chip's
   *  date-code display conversion (canonical YYWW → label format, or the
   *  per-brand override when the lot knows its brand, spec 2026-11-24). */
  dateCodeFormat?: DateCodeFormat;
  /** Per-brand display overrides (GET /config dateCodeBrandFormats):
   *  parts.brand → format; {} = every brand uses dateCodeFormat. */
  dateCodeBrandFormats?: Record<string, BrandDateCodeFormat>;
  /** Resolved week convention + the lot's exact date (spec 2026-12-02). */
  dateCodeRender?: (exactDate?: string | null) => DateCodeRender;
}

export type TranslateFn = (key: string) => string;

/**
 * Collapsed row's second line.
 *
 * "allocations" (default): `{scanned}/{required}` in compact KMB form, then —
 * when the queue holds rows for this part — ` (+{queued} pending)`, then
 * ` · {required}({chip}, {chip})` with one chip per open allocation
 * (`{qtyCompact} lot-date-coo-cow` / `CTN {boxId}` / receiving-area label).
 * Allocation chips render only while the group is not fully scanned.
 *
 * "fields": the itemFields-driven meta line (pre-2026-10-12 behavior).
 */
export function unifiedCollapsedMeta(args: UnifiedCollapsedMetaArgs, t: TranslateFn): string {
  if (args.collapsedStyle === "fields") {
    const parts: string[] = [];
    for (const field of args.itemFields) {
      if (IDENTITY_DETAIL_FIELDS.has(field) || !PICKING_GROUP_FIELDS.has(field)) continue;
      if (field === "qty") parts.push(`${t("picking.itemsSection.requiredQty")}: ${args.qty}`);
      else if (field === "picked_qty") parts.push(`${t("picking.itemsSection.scannedQty")}: ${args.scannedQty}`);
      else if (field === "allocated_qty") {
        parts.push(`${t("picking.itemsSection.allocatedQty")}: ${args.allocations.reduce((s, a) => s + a.qty, 0)}`);
      }
    }
    return parts.join(" · ");
  }
  const progress = [`${formatCompactQtyUpper(args.scannedQty)}/${formatCompactQtyUpper(args.qty)}`];
  if (args.queuedQty > 0) {
    progress.push(`(+${formatCompactQtyUpper(args.queuedQty)} ${t("picking.unified.pending")})`);
  }
  const parts = [progress.join(" ")];
  if (args.actionable && args.scannedQty < args.qty && args.allocations.length > 0) {
    const chips = args.allocations.map(
      (a) =>
        `${formatCompactQtyUpper(a.qty)} ${
          allocationChipLabel(
            a,
            t,
            (a.lot?.brand && args.dateCodeBrandFormats?.[a.lot.brand]) || args.dateCodeFormat,
            args.dateCodeRender?.(a.lot?.dateCodeExact),
            // Warehouse default for the parenthetical hint (2026-12-18 owner
            // rule 1) — the chip format above is the brand resolution.
            args.dateCodeFormat ?? "wwyy"
          )
        }`
    );

    parts.push(`${formatCompactQtyUpper(args.qty)}(${chips.join(", ")})`);
  }
  return parts.join(" · ");
}

/** Allocation chip suffix: `lot-shelf-date-coo-cow` (empties skipped), the carton
 *  id for receiving-carton sources, the transfer order no for transfer
 *  promises, or the receiving-area label. The lot's date
 *  code stores canonical YYWW — it renders in the label format (spec
 *  2026-10-22; `format` defaults to the flow-config default "wwyy"). When
 *  `defaultFormat` is supplied and differs from `format`, the date renders
 *  with the default-format value parenthesized (2026-12-18 owner rule 1). */
export function allocationChipLabel(
  a: UnifiedAllocation,
  t: TranslateFn,
  format: DateCodeFormat | BrandDateCodeFormat = "wwyy",
  render?: DateCodeRender,
  defaultFormat?: BrandDateCodeFormat
): string {
  if (a.lot) {
    // defaultFormat undefined → treated as equal to format → single value.
    const date = toBrandDateCodeDisplay(a.lot.dateCode, format, defaultFormat ?? format, render);
    return [a.lot.lotCode, a.lot.shelfCode, date, a.lot.coo, a.lot.cow]
      .filter((v): v is string => !!v && v.trim() !== "")
      .join("-");
  }
  if (a.transfer)
    return ["IT", a.transfer.orderNo, ...(a.transfer.shelves ?? [])].join(" ");
  if (a.boxId) return `CTN ${a.boxId}`;
  return t("picking.itemsSection.receivingArea");
}

/** One aggregated pending-scan line of a part group. */
export interface PendingGroup {
  key: string;
  keys: string[];
  qty: number;
  lotCode: string | null;
  dateCode: string | null;
  source: "qr" | "ocr" | "mixed";
  status: "queued" | "failed";
  error: string | null;
}

/** Pending/failed queue rows of one part group, aggregated per batch (part +
 *  lot/date/coo/cow) — one label may span several allocations. */
export function pendingScanGroups(items: PickingItem[], queueRows: ScanQueueRow[]): PendingGroup[] {
  const itemIds = new Set(items.map((i) => i.id));
  const groups = new Map<string, PendingGroup>();
  for (const row of queueRows) {
    if (!itemIds.has(row.itemId)) continue;
    const gk = [normalizePartNo(row.partNo), row.lotCode ?? "", row.dateCode ?? "", row.coo ?? "", row.cow ?? ""].join("|");
    const g = groups.get(gk);
    if (g) {
      g.keys.push(row.key);
      g.qty += row.qty;
      if (g.source !== row.source) g.source = "mixed";
      if (row.status === "failed") {
        g.status = "failed";
        g.error = row.error;
      }
    } else {
      groups.set(gk, {
        key: row.key,
        keys: [row.key],
        qty: row.qty,
        lotCode: row.lotCode,
        dateCode: row.dateCode,
        source: row.source,
        status: row.status === "failed" ? "failed" : "queued",
        error: row.error,
      });
    }
  }
  return [...groups.values()];
}

/** Unmerged-display record distribution (spec
 *  docs/superpowers/specs/2026-12-03-sz-picking-per-line-and-picking-list-
 *  options-design.md): order-level aggregate scan records (unbound
 *  `orderScanRecord` rows) fill their part's lines in display order by
 *  remaining need (line qty − its own bound scans). A record that spans a
 *  line boundary clones with the assigned qty on every line it feeds, so
 *  per-line scanned counters read naturally; records matching more than one
 *  decoded identity attach only once. Display-only — crediting and the
 *  per-part completion math stay untouched.
 *
 *  Merged view (mergeByPart=true, the default) attaches every part's
 *  records to its FIRST line instead (`attachOrderScanRecords`). */
export function attachOrderScanRecords(
  items: PickingItem[],
  record: PickingItem["packages"],
  mergeByPart: boolean
): PickingItem[] {
  if (record.length === 0) return items;
  const byPart = new Map<string, PickingItem["packages"]>();
  for (const r of record) {
    // A record row may carry the bare part no, the wcl item no, or both —
    // index it under EVERY identity it decoded so the part match is by the
    // label's part no even when the wcl no (KOA*…) normalizes differently.
    for (const k of reelRecordPartKeys(r)) {
      const list = byPart.get(k) ?? [];
      list.push(r);
      byPart.set(k, list);
    }
  }
  if (!mergeByPart) {
    const out = [...items];
    // Records attached under another decoded identity (a record indexed under
    // BOTH the bare part no and the wcl item no) never attach twice.
    const usedRecords = new Set<string>();
    for (const [partKey, recs] of byPart) {
      const lineIdxs = out
        .map((i, idx) => (normalizePartNo(i.partNo) === partKey ? idx : -1))
        .filter((idx) => idx >= 0);
      if (lineIdxs.length === 0) continue;
      // Water-fill queue: each record keeps its own remaining qty while the
      // part's lines take what they need in display order.
      const queue = recs
        .filter((r) => !usedRecords.has(r.id))
        .map((rec) => ({ rec, remaining: rec.qty }));
      for (const li of lineIdxs) {
        const line = out[li]!;
        let lineRemaining = line.qty - (line.packages ?? []).reduce((s, p) => s + p.qty, 0);
        const clones: PickingItem["packages"] = [];
        while (lineRemaining > 0 && queue.length > 0) {
          const head = queue[0]!;
          const take = Math.min(head.remaining, lineRemaining);
          if (take > 0) {
            clones.push({ ...head.rec, qty: take });
            usedRecords.add(head.rec.id);
            lineRemaining -= take;
            head.remaining -= take;
          }
          if (head.remaining <= 0) queue.shift();
        }
        if (clones.length > 0) {
          out[li] = { ...line, packages: [...(line.packages ?? []), ...clones] };
        }
      }
    }
    return out;
  }
  const attachedParts = new Set<string>();
  return items.map((i) => {
    const partKey = normalizePartNo(i.partNo);
    const extra = byPart.get(partKey);
    if (!extra || attachedParts.has(partKey)) return i;
    // Attach ONCE per part (the first line) — every line of the part shares
    // the same order-level scan record; per-line duplication would multiply
    // the group's unboxed list and qty totals.
    attachedParts.add(partKey);
    return { ...i, packages: [...(i.packages ?? []), ...extra] };
  });
}
