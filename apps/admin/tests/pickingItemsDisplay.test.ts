// attachOrderScanRecord / orderScanPartNo — shared picking-order item
// display helpers (OrderDetailView flat table + PickingFinishedView).
import { describe, expect, it } from "vitest";
import { attachOrderScanRecord, orderScanPartNo, pickingPartKey } from "~/utils/pickingItemsDisplay";
import type { PickingItemRow } from "~/utils/flowApi";

function item(overrides: Partial<PickingItemRow>): PickingItemRow {
  return {
    id: "item-1",
    partNo: "SII+SSP-T7-F(20PPM/12.5PF)",
    wclItemNo: "SII+SSP-T7-F(20PPM/12.5PF)",
    qty: 10,
    pickedQty: 0,
    allocatedQty: 0,
    lineId: "line-1",
    lineNumber: 1,
    shipmentNumber: 1,
    status: "open",
    allocations: [],
    packages: [],
    ...overrides,
  };
}

describe("pickingPartKey", () => {
  it("normalizes case and whitespace", () => {
    expect(pickingPartKey("koa* abc-1")).toBe("KOA*ABC-1");
  });
});

describe("attachOrderScanRecord", () => {
  it("returns the items as-is when the scan record is empty", () => {
    const items = [item({})];
    expect(attachOrderScanRecord(items, [])).toBe(items);
    expect(attachOrderScanRecord(items, undefined)).toBe(items);
  });

  it("attaches an unbound reel scan to the matching open line and adds its qty", () => {
    const items = [item({})];
    const record = [
      { id: "pkg-1", qty: 3, scannedPartNo: "sii+ssp-t7-f(20ppm/12.5pf)" },
    ];
    const attached = attachOrderScanRecord(items, record as any);
    expect(attached[0].pickedQty).toBe(3);
    expect(attached[0].packages).toHaveLength(1);
    expect(attached[0].packages[0].id).toBe("pkg-1");
    // The source items are not mutated.
    expect(items[0].pickedQty).toBe(0);
  });

  it("matches a scanned wcl item no against the item's part no key (normalized)", () => {
    const items = [item({ partNo: "KOA*ABC-1", wclItemNo: "KOA*ABC-1" })];
    const record = [{ id: "pkg-2", qty: 2, scannedWclItemNo: " koa*ABC-1 " }];
    const attached = attachOrderScanRecord(items, record as any);
    expect(attached[0].packages).toHaveLength(1);
    expect(attached[0].pickedQty).toBe(2);
  });

  it("skips cancelled lines and unmatched scans", () => {
    const items = [
      item({ id: "item-x", status: "cancelled" }),
      item({ id: "item-y", partNo: "OTHER-PART" }),
    ];
    const record = [
      { id: "pkg-3", qty: 1, scannedPartNo: "SII+SSP-T7-F(20PPM/12.5PF)" },
    ];
    const attached = attachOrderScanRecord(items, record as any);
    expect(attached[0].packages).toHaveLength(0);
    expect(attached[1].packages).toHaveLength(0);
    expect(attached[1].pickedQty).toBe(0);
  });
});

describe("orderScanPartNo", () => {
  it("prefers the pick-time scanned identity", () => {
    expect(orderScanPartNo({ scannedWclItemNo: "WCL-1", scannedPartNo: "SCAN-PART", partNo: "PKG-PART" })).toBe("WCL-1");
    expect(orderScanPartNo({ scannedPartNo: "SCAN-PART", partNo: "PKG-PART" })).toBe("SCAN-PART");
  });

  it("falls back to the package's own part no (picking_part_no) — never the order no", () => {
    expect(orderScanPartNo({ partNo: "SII+SSP-T7-F(20PPM/12.5PF)" })).toBe("SII+SSP-T7-F(20PPM/12.5PF)");
  });

  it("stays empty when nothing is known", () => {
    expect(orderScanPartNo({})).toBe("");
    expect(orderScanPartNo({ scannedWclItemNo: null, scannedPartNo: null, partNo: null })).toBe("");
  });
});
