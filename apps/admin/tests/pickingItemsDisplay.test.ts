// attachOrderScanRecord / orderScanPartNo — shared picking-order item
// display helpers (OrderDetailView flat table + PickingFinishedView).
import { describe, expect, it } from "vitest";
import { attachOrderScanRecord, latestArchivedOnly, orderScanPartNo, pickingPartKey } from "~/utils/pickingItemsDisplay";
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

describe("latestArchivedOnly", () => {
  const arch = (id: string, archivedAt: string): NonNullable<PickingItemRow["archivedAllocations"]>[number] => ({
    id,
    allocationId: `alloc-${id}`,
    qty: 1,
    manual: false,
    reason: "reallocated",
    actorId: null,
    archivedAt,
    partNo: null,
    shelfCode: null,
    lotCode: null,
    dateCode: null,
    coo: null,
    cow: null,
    inventoryLotId: null,
    receivingInvoiceItemId: null,
    receivingOrderId: null,
    internalTransferItemId: null,
  });

  it("passes items without archived rows (or a single one) through untouched", () => {
    const noArch = [item({})];
    expect(latestArchivedOnly(noArch)[0]).toBe(noArch[0]);
    const oneArch = [item({ archivedAllocations: [arch("h1", "2026-12-15T01:00:00.000Z")] })];
    expect(latestArchivedOnly(oneArch)[0]).toBe(oneArch[0]);
  });

  it("keeps only the latest archive batch per item (owner 2026-12-15: repeated re-allocate stacked history rows)", () => {
    const rows = latestArchivedOnly([
      item({
        id: "item-a",
        archivedAllocations: [
          arch("old-1", "2026-12-14T09:00:00.000Z"),
          arch("old-2", "2026-12-14T10:00:00.000Z"),
          arch("new-1", "2026-12-15T09:00:00.000Z"),
        ],
      }),
      item({ id: "item-b", archivedAllocations: [arch("keep", "2026-12-13T00:00:00.000Z")] }),
    ]);
    expect(rows[0].archivedAllocations?.map((h) => h.id)).toEqual(["new-1"]);
    expect(rows[1].archivedAllocations?.map((h) => h.id)).toEqual(["keep"]);
  });

  it("keeps every row of the latest batch (one wipe archives several lots at the same timestamp)", () => {
    const rows = latestArchivedOnly([
      item({
        archivedAllocations: [
          arch("wipe-a", "2026-12-15T09:00:00.000Z"),
          arch("wipe-b", "2026-12-15T09:00:00.000Z"),
          arch("earlier", "2026-12-15T08:00:00.000Z"),
        ],
      }),
    ]);
    expect(rows[0].archivedAllocations?.map((h) => h.id)).toEqual(["wipe-a", "wipe-b"]);
  });

  it("does not mutate the source items", () => {
    const source = [item({ archivedAllocations: [arch("old", "2026-12-14T00:00:00.000Z"), arch("new", "2026-12-15T00:00:00.000Z")] })];
    latestArchivedOnly(source);
    expect(source[0].archivedAllocations).toHaveLength(2);
  });
});
