// Shared picking-order item display helpers — the flat item table's row
// building, used by both OrderDetailView (every-status detail view) and
// PickingFinishedView (read-only detail table at picking_finished).
import type { PickingItemRow, PickingOrderDetail } from "~/utils/flowApi";

/** Confirm-allocation guard (owner request 2026-12-23): sums the allocation
 *  shortfall across the order's open item lines — allocated_qty (the live
 *  allocation bookkeeping column) vs qty per item. Cancelled lines are
 *  skipped, over-allocated lines don't offset shortfalls (each line must
 *  stand on its own). Returns zeroes when every open line is fully
 *  allocated. Consumed by OrderDetailView's confirmAllocation shortcut; the
 *  status-override endpoint itself stays permissive (escape hatch). */
export function pickingAllocationShortfall(items: PickingItemRow[]): {
  /** Open item lines with allocatedQty < qty. */
  itemCount: number;
  /** Total missing units across those lines. */
  qty: number;
} {
  let itemCount = 0;
  let qty = 0;
  for (const i of items) {
    if (i.status === "cancelled") continue;
    const short = i.qty - i.allocatedQty;
    if (short > 0) {
      itemCount++;
      qty += short;
    }
  }
  return { itemCount, qty };
}

type ScanRecordRow = NonNullable<PickingOrderDetail["orderScanRecord"]>[number];

/** Part-key normalization for scan-record ↔ item matching: the bare part no
 *  and the wcl item no can normalize differently (KOA*…), so a package
 *  matches under ANY decoded identity. */
export function pickingPartKey(v: string): string {
  return v.toUpperCase().replace(/\s+/g, "");
}

/** Unbound reel-scan packages (orderScanRecord — incl. diverted transfer
 *  promises, whose allocation rows are fully consumed) attach to the part's
 *  first open line so the items table shows them in the packages/picked
 *  columns. */
export function attachOrderScanRecord(
  items: PickingItemRow[],
  record: PickingOrderDetail["orderScanRecord"]
): PickingItemRow[] {
  const rows = record ?? [];
  if (rows.length === 0) return items;
  const attached = items.map((i) => ({ ...i, packages: [...(i.packages ?? [])] }));
  for (const r of rows) {
    const keys = [r.scannedPartNo, r.scannedWclItemNo]
      .filter((k): k is string => !!k?.trim())
      .map((k) => pickingPartKey(k));
    const target = attached.find((i) => i.status !== "cancelled" && keys.includes(pickingPartKey(i.partNo)));
    if (target) {
      target.packages.push(r);
      target.pickedQty += r.qty;
    }
  }
  return attached;
}

/** Archived allocation rows (allocation_history archive, 2026-12-13) stack up
 *  when an order is re-allocated repeatedly — every wipe archives one
 *  "reallocated" row per removed allocation. Owner request 2026-12-15: the
 *  admin allocation column shows ONLY the latest archive batch per item line
 *  (all rows whose archived_at equals the item's max — a single wipe archives
 *  several lots at the same timestamp); the full history stays in
 *  allocation_history / the transaction log. Backend payloads are unchanged —
 *  display-side filtering only, applied in OrderDetailView (flat + grouped
 *  derive from the same trimmed list) and PickingFinishedView. */
export function latestArchivedOnly(items: PickingItemRow[]): PickingItemRow[] {
  return items.map((i) => {
    const list = i.archivedAllocations;
    if (!list || list.length <= 1) return i;
    const max = list.reduce((m, h) => (h.archivedAt > m ? h.archivedAt : m), list[0].archivedAt);
    if (list.every((h) => h.archivedAt === max)) return i;
    return { ...i, archivedAllocations: list.filter((h) => h.archivedAt === max) };
  });
}

/** Part-no display for an orderScanRecord row in the finished scan table:
 *  the pick-time scanned identity wins; the package's own part no
 *  (picking_packages.picking_part_no — orderScanRecord rows only, item-bound
 *  rows don't carry it) is the fallback. No order-no fallback — an unknown
 *  part stays blank instead of showing the order no in the part column
 *  (owner report 2026-12-13: legacy scans have NULL scanned fields). */
export function orderScanPartNo(p: {
  scannedWclItemNo?: string | null;
  scannedPartNo?: string | null;
  partNo?: string | null;
}): string {
  return p.scannedWclItemNo ?? p.scannedPartNo ?? p.partNo ?? "";
}
