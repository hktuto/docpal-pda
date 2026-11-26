import { computed, type ComputedRef, type Ref } from "vue";
import type { PickingOrderDetail } from "~/services/types";
import { normalizePartNo, reelRecordPartKeys } from "~/utils/text";

/**
 * Guided picking walk order (spec
 * docs/superpowers/specs/2026-12-01-picking-guided-scan-mode-design.md):
 * derives the operator's location steps from the order's allocations, net of
 * what is already scanned (packages + aggregate scan record) and queued.
 *
 * Step ordering (user decision 2026-12-01):
 * - shelf steps: grouped by `lot.shelfCode`, sorted by shelfCode name
 *   ascending — a temporary rule; the user will supply a physical route
 *   ordering later (shelf steps ONLY, dock steps stay on batchNo/ctnNo).
 *   The comparator below is the single seam for that swap.
 * - dock steps: grouped by receiving order + carton no, sorted by
 *   receiving order batchNo, then carton no. Carton-less dock allocations
 *   form one "receiving area" step.
 * - internal-transfer-promise allocations are not pickable — excluded.
 */

export interface GuidedStepEntry {
  partNo: string;
  wclItemNo: string | null;
  /** Outstanding qty still to scan for this part at this location. */
  qty: number;
  /** Part qty already scanned (packages + aggregate scan record) — shown
   *  next to the remaining as the (scanned/total) progress pair. */
  scannedQty: number;
  /** Source batch date code (canonical YYWW; rendered in the label format). */
  dateCode: string | null;
  /** Allocation lot's parts.brand — per-brand date-code display (spec 2026-11-24). */
  brand?: string | null;
}

export interface GuidedStep {
  kind: "shelf" | "dock";
  key: string;
  /** Shelf steps: the shelf to walk to (null = unknown shelf). */
  shelfCode: string | null;
  /** Dock steps: receiving order batch no + carton no. */
  batchNo: string | null;
  cartonNo: string | null;
  entries: GuidedStepEntry[];
  totalQty: number;
}

export interface GuidedPickingOptions {
  order: Ref<PickingOrderDetail | null>;
  /** Queued qty per picking item id (in-flight scans, from the scan session). */
  queuedQtyByItem: Ref<Record<string, number>>;
}

/** Scanned qty + outstanding still to scan for one part (per-part, across
 *  all of the part's picking lines, because aggregate reel scans are not
 *  per-item). */
export function partProgress(
  order: PickingOrderDetail,
  queuedQtyByItem: Record<string, number>,
  partKey: string
): { scanned: number; outstanding: number } {
  const items = order.items.filter((i) => normalizePartNo(i.partNo) === partKey);
  let scanned = 0;
  for (const item of items) {
    for (const p of item.packages ?? []) scanned += p.qty;
  }
  // Aggregate order-level reel scans: map each record row to its part (by
  // ANY decoded identity — part no or wcl no normalize differently).
  for (const p of order.orderScanRecord ?? []) {
    if (reelRecordPartKeys(p).includes(partKey)) scanned += p.qty;
  }
  let demand = 0;
  let queued = 0;
  for (const item of items) {
    demand += item.qty;
    queued += queuedQtyByItem[item.id] ?? 0;
  }
  return { scanned, outstanding: Math.max(0, demand - scanned - queued) };
}

function appendMerged(
  step: GuidedStep,
  partKey: string,
  entry: GuidedStepEntry,
  take: number
) {
  // Merge consecutive same-part allocations (same lot/date code) into one
  // entry line — a different date code starts a new line.
  const last = step.entries[step.entries.length - 1];
  if (
    last &&
    normalizePartNo(last.partNo) === partKey &&
    (last.dateCode ?? null) === (entry.dateCode ?? null)
  ) {
    last.qty += take;
  } else {
    step.entries.push(entry);
  }
  step.totalQty += take;
}

function pushDockEntry(
  dockSteps: Map<string, GuidedStep & { sortBatch: string }>,
  partKey: string,
  entry: GuidedStepEntry,
  take: number,
  allocation: PickingOrderDetail["items"][number]["allocations"][number]
) {
  // Dock/receiving source: carton no lives on allocation.boxId, receiving
  // order batch no on allocation.receiving.batchNo.
  const carton = allocation.boxId ?? null;
  const batchNo = allocation.receiving?.batchNo ?? null;
  const key = `dock|${allocation.receivingOrderId ?? ""}|${carton ?? ""}`;
  let step = dockSteps.get(key);
  if (!step) {
    step = {
      kind: "dock", key, shelfCode: null, batchNo, cartonNo: carton,
      sortBatch: batchNo ?? "", entries: [], totalQty: 0,
    };
    dockSteps.set(key, step);
  }
  appendMerged(step, partKey, entry, take);
}

export function useGuidedPicking(options: GuidedPickingOptions) {
  const { order, queuedQtyByItem } = options;

  const steps = computed<GuidedStep[]>(() => {
    const data = order.value;
    if (!data) return [];
    const queued = queuedQtyByItem.value;

    const shelfSteps = new Map<string, GuidedStep>();
    const dockSteps = new Map<string, GuidedStep & { sortBatch: string }>();

    // One pass per PART: the part-level outstanding is distributed across
    // the part's items' allocations exactly once — a part spanning several
    // picking lines must not be counted per line (that over-counts).
    const itemsByPart = new Map<string, PickingOrderDetail["items"]>();
    for (const item of data.items) {
      const partKey = normalizePartNo(item.partNo);
      const list = itemsByPart.get(partKey) ?? [];
      list.push(item);
      itemsByPart.set(partKey, list);
    }

    for (const [partKey, partItems] of itemsByPart) {
      const { scanned, outstanding: scannedOutstanding } = partProgress(data, queued, partKey);
      let outstanding = scannedOutstanding;
      if (outstanding <= 0) continue;
      for (const item of partItems) {
        if (outstanding <= 0) break;
        for (const allocation of item.allocations ?? []) {
          if (outstanding <= 0) break;
          if (allocation.qty <= 0) continue;
          if (allocation.transfer) {
            // Transfer promise (spec 2026-11-23): with from-side shelf lots it
            // is a real guided step at the named shelf — the scan consumes the
            // promise directly. Dock-sourced promises (no shelves) divert too
            // (commit 14ff67a8): the scan consumes the transfer's in-hand
            // receiving batches — guide them as a dock step on the transfer
            // order, no shelf/carton to scan.
            const code = allocation.transfer.shelfCodes?.[0] ?? null;
            const take = Math.min(allocation.qty, outstanding);
            if (take <= 0) continue;
            outstanding -= take;
            const entry: GuidedStepEntry = {
              partNo: item.partNo,
              wclItemNo: item.wclItemNo,
              qty: take,
              scannedQty: scanned,
              dateCode: allocation.transfer.dateCodes?.[0] ?? null,
              brand: null,
            };
            if (!code) {
              const key = `dock|ito|${allocation.transfer.orderId}`;
              let step = dockSteps.get(key);
              if (!step) {
                step = {
                  kind: "dock", key, shelfCode: null, batchNo: allocation.transfer.orderNo, cartonNo: null,
                  sortBatch: allocation.transfer.orderNo, entries: [], totalQty: 0,
                };
                dockSteps.set(key, step);
              }
              appendMerged(step, partKey, entry, take);
              continue;
            }
            const key = `shelf|${code}`;
            let step = shelfSteps.get(key);
            if (!step) {
              step = { kind: "shelf", key, shelfCode: code, batchNo: null, cartonNo: null, entries: [], totalQty: 0 };
              shelfSteps.set(key, step);
            }
            appendMerged(step, partKey, entry, take);
            continue;
          }
          const take = Math.min(allocation.qty, outstanding);
          outstanding -= take;
          if (take <= 0) continue;
          const entry: GuidedStepEntry = {
            partNo: item.partNo,
            wclItemNo: item.wclItemNo,
            qty: take,
            scannedQty: scanned,
            // Lot date code first; dock sources carry the joined invoice
            // lines' date codes — show the first one.
            dateCode: allocation.lot?.dateCode ?? allocation.receiving?.dateCode ?? null,
            brand: allocation.lot?.brand ?? null,
          };
          if (allocation.lot != null) {
            const shelf = allocation.lot.shelfCode;
            const key = `shelf|${shelf ?? ""}`;
            let step = shelfSteps.get(key);
            if (!step) {
              step = { kind: "shelf", key, shelfCode: shelf, batchNo: null, cartonNo: null, entries: [], totalQty: 0 };
              shelfSteps.set(key, step);
            }
            appendMerged(step, partKey, entry, take);
          } else {
            pushDockEntry(dockSteps, partKey, entry, take, allocation);
          }
        }
      }
    }

    // Shelf steps: shelfCode name ascending (temporary rule — swap the
    // comparator when the physical route ordering arrives).
    const shelves = [...shelfSteps.values()].sort((a, b) =>
      (a.shelfCode ?? "").localeCompare(b.shelfCode ?? "")
    );
    // Dock steps: receiving order batch no, then carton no.
    const docks = [...dockSteps.values()].sort((a, b) =>
      a.sortBatch.localeCompare(b.sortBatch) || (a.cartonNo ?? "").localeCompare(b.cartonNo ?? "")
    );
    return [...shelves, ...docks];
  });

  /** Dock-sourced transfer promises with outstanding demand. Since the
   *  dock-source divert (commit 14ff67a8) they are guided dock steps, so
   *  nothing waits on the transfer any more — kept for promise kinds the
   *  client cannot guide (currently none). */
  const transferPendingParts = computed(() => {
    return [] as string[];
  });

  const currentStep = computed(() => steps.value[0] ?? null);

  return { steps, currentStep, transferPendingParts } as {
    steps: ComputedRef<GuidedStep[]>;
    currentStep: ComputedRef<GuidedStep | null>;
    transferPendingParts: ComputedRef<string[]>;
  };
}
