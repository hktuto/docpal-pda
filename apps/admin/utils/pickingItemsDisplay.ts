// Shared picking-order item display helpers — the flat item table's row
// building, used by both OrderDetailView (every-status detail view) and
// PickingFinishedView (read-only detail table at picking_finished).
import type { PickingItemRow, PickingOrderDetail } from "~/utils/flowApi";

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
