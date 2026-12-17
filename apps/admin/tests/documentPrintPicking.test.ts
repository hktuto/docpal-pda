import { describe, expect, it } from "vitest";
import { pickingListDocToPrintDoc, type PickingListDocument, type PickingListGroup } from "~/utils/documentPrintPicking";

const HEAD: PickingListDocument["head"] = {
  orderId: "order-1",
  orderNo: "PO-1001",
  poNo: "PO-XYZ",
  customerCode: "CUST1",
  deliveryDate: "2026-11-12",
  shipTo: "HK",
  orgId: 2,
  subInventoryCode: "HK01",
  status: "picking",
  allocationStatus: "allocated",
  remark: null,
};

// The default (merged) layout ignores mfrPartNo/lines — fixtures only set
// them when they exercise the SZ variant.
type GroupFixture = Omit<PickingListGroup, "mfrPartNo" | "brand" | "lines"> &
  Partial<Pick<PickingListGroup, "mfrPartNo" | "brand" | "lines">>;

function doc(groups: GroupFixture[], warehouse?: string): PickingListDocument {
  return {
    head: HEAD,
    generatedAt: "2026-11-06T08:00:00Z",
    groups: groups.map((g) => ({ mfrPartNo: null, brand: null, lines: [], ...g })),
    ...(warehouse ? { warehouse } : {}),
  };
}

describe("pickingListDocToPrintDoc", () => {
  it("carries the item columns on the group's first row only; continuation rows are blank", () => {
    const d = pickingListDocToPrintDoc(
      doc([
        {
          partNo: "P1",
          qty: 10,
          allocatedQty: 10,
          pickedQty: 4,
          allocs: [
            { kind: "lot", shelfCode: "A-01", boxId: "BOX-1", dateCode: "2641", lotCode: "L1", coo: "HK", cow: null, orgId: 2, subInventoryCode: "HK01", qty: 6 },
            { kind: "lot", shelfCode: "A-02", boxId: null, dateCode: null, lotCode: null, coo: null, cow: null, orgId: null, subInventoryCode: null, qty: 4 },
          ],
        },
      ])
    );
    expect(d.table.rows).toHaveLength(2);
    expect(d.table.rows[0].slice(0, 3)).toEqual([10, 10, 4]);
    expect(d.table.rows[1].slice(0, 3)).toEqual(["", "", ""]);
  });

  it("maps lot allocs to Shelf rows with \" / \" joins, receiving allocs to dock rows", () => {
    const d = pickingListDocToPrintDoc(
      doc([
        {
          partNo: "P1",
          qty: 10,
          allocatedQty: 10,
          pickedQty: 0,
          allocs: [
            { kind: "lot", shelfCode: "A-01", boxId: "BOX-1", dateCode: "2641", lotCode: "L1", coo: "HK", cow: "CN", orgId: 2, subInventoryCode: "HK01", qty: 6 },
            { kind: "receiving", receivingBatchNo: "RB-9", qty: 4 },
          ],
        },
      ])
    );
    expect(d.table.rows[0].slice(3)).toEqual(["Shelf", "A-01", "2641", "L1", "HK / CN"]);
    expect(d.table.rows[1].slice(3)).toEqual(["Receiving RB-9", "(dock)", "", "", ""]);
  });

  it("adds an UNALLOCATED shortfall row when allocs do not cover the item qty", () => {
    const d = pickingListDocToPrintDoc(
      doc([
        {
          partNo: "P1",
          qty: 10,
          allocatedQty: 4,
          pickedQty: 0,
          allocs: [{ kind: "receiving", receivingBatchNo: "RB-9", qty: 4 }],
        },
      ])
    );
    const unalloc = d.table.rows[1];
    expect(unalloc.slice(0, 4)).toEqual(["", "", "", "UNALLOCATED (6)"]);
  });

  it("emits a single \"(no allocation)\" row for a group without allocs", () => {
    const d = pickingListDocToPrintDoc(doc([{ partNo: "P1", qty: 5, allocatedQty: 0, pickedQty: 0, allocs: [] }]));
    expect(d.table.rows).toHaveLength(1);
    expect(d.table.rows[0]).toEqual([5, 0, 0, "(no allocation)", "", "", "", ""]);
  });

  it("separates groups with a blank row and sums the totals row", () => {
    const d = pickingListDocToPrintDoc(
      doc([
        { partNo: "P1", qty: 10, allocatedQty: 4, pickedQty: 1, allocs: [] },
        { partNo: "P2", qty: 5, allocatedQty: 5, pickedQty: 2, allocs: [] },
      ])
    );
    // no-alloc row, blank separator, no-alloc row
    expect(d.table.rows).toHaveLength(3);
    expect(d.table.rows[1].every((c) => c === "")).toBe(true);
    expect(d.table.totals).toEqual(["Total", 15, 9, 3, "", "", "", ""]);
  });

  it("mirrors the xlsx head rows, title/ref and picking order-link QR", () => {
    const d = pickingListDocToPrintDoc(doc([]));
    expect(d.title).toBe("Picking List — PO-1001");
    expect(d.ref).toBe("PO-1001");
    expect(d.head).toEqual([
      ["Order No", "PO-1001"],
      ["Customer", "CUST1"],
      ["Delivery Date", "2026-11-12"],
      ["Ship To", "HK"],
      ["Remark", ""],
    ]);
    expect(d.foot).toEqual(["Generated At: 2026-11-06T08:00:00Z"]);
    expect(d.qr).toEqual({ payload: "warehouse://picking/order-1" });
  });

  it("derives column weights from the xlsx column widths, normalized to 1", () => {
    const d = pickingListDocToPrintDoc(doc([]));
    expect(d.table.columns.map((c) => c.header)).toEqual([
      "Item Qty",
      "Allocated Qty",
      "Picked Qty",
      "Source",
      "Location (Shelf)",
      "Date Code",
      "Lot Code",
      "COO / COW",
    ]);
    expect(d.table.columns.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 10);
    // Widest column = Source (18), narrowest = Item Qty / Picked Qty (10).
    expect(d.table.columns[0].weight).toBeCloseTo(10 / 102, 10);
    expect(d.table.columns[3].weight).toBeCloseTo(18 / 102, 10);
  });
});

describe("pickingListDocToPrintDoc — SZ warehouse variant", () => {
  it("renders one product row per picking item line with WCL Item No / Order No / Line No", () => {
    const d = pickingListDocToPrintDoc(
      doc(
        [
          {
            partNo: "WCL-1",
            mfrPartNo: "MFR-1",
            qty: 15,
            allocatedQty: 10,
            pickedQty: 0,
            allocs: [],
            lines: [
              {
                orderNo: "CUST-ORD-7",
                lineNumber: 1,
                mfrPartNo: "MFR-1",
                custPoNo: "PO-CUST-ORD-7",
                custPartNo: "CP-WCL-1",
                qty: 10,
                allocatedQty: 10,
                pickedQty: 0,
                allocs: [{ kind: "receiving", receivingBatchNo: "RB-9", qty: 10 }],
              },
              {
                orderNo: null,
                lineNumber: 2,
                mfrPartNo: "MFR-1",
                custPoNo: null,
                custPartNo: null,
                qty: 5,
                allocatedQty: 0,
                pickedQty: 0,
                allocs: [],
              },
            ],
          },
        ],
        "sz"
      )
    );

    expect(d.table.columns.map((c) => c.header).slice(0, 8)).toEqual([
      "WCL Item No",
      "Order No",
      "Line No",
      "Cust PO No",
      "Cust Part No",
      "Item Qty",
      "Allocated Qty",
      "Picked Qty",
    ]);
    // Lines are NOT merged: one row per line, each with its own order_no +
    // customer refs (blank when the line has no order_no).
    expect(d.table.rows).toEqual([
      // Per-allocation rows carry NO line totals — the row's qty IS that
      // allocation's qty (Allocated Qty); Item/Picked stay blank.
      ["WCL-1", "CUST-ORD-7", 1, "PO-CUST-ORD-7", "CP-WCL-1", "", 10, "", "Receiving RB-9 x 10", "", ""],
      ["WCL-1", "", 2, "", "", 5, 0, 0, "(no allocation)", "", ""],
    ]);
    // The SZ xlsx has no totals row.
    expect(d.table.totals).toEqual([]);
  });

  it("keeps the default merged layout when warehouse is absent or hk", () => {
    const group: GroupFixture = { partNo: "P1", qty: 10, allocatedQty: 10, pickedQty: 0, allocs: [] };
    for (const warehouse of [undefined, "hk"]) {
      const d = pickingListDocToPrintDoc(doc([group], warehouse));
      expect(d.table.columns[0]!.header).toBe("Item Qty");
      expect(d.table.totals).toEqual(["Total", 10, 10, 0, "", "", "", ""]);
    }
  });
});
