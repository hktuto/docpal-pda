// internalTransferSort — client-side column sorting for the internal-transfer
// detail page's item table (pure client transform over the detail payload;
// no backend change). Covers the default payload order, the click cycle,
// numeric vs locale-aware comparison and the never-sortable columns.
import { describe, expect, it } from "vitest";
import type { InternalTransferItemRow } from "~/utils/flowApi";
import {
  TRANSFER_SORTABLE_KEYS,
  isTransferSortableKey,
  nextTransferSortDir,
  sortInternalTransferItems,
} from "~/utils/internalTransferSort";

function item(overrides: Partial<InternalTransferItemRow>): InternalTransferItemRow {
  return {
    id: "item-1",
    partNo: "PART-A",
    wclItemNo: "WCL-A",
    qty: 10,
    pickedQty: 0,
    allocatedQty: 0,
    promisedQty: 0,
    promisedOrders: null,
    status: "pending",
    poNo: null,
    lineId: 1,
    lineNumber: 1,
    additionalData: null,
    allocations: [],
    createdDate: "2026-12-23T00:00:00.000Z",
    lastUpdateDate: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

describe("nextTransferSortDir", () => {
  it("cycles asc → desc → payload order", () => {
    expect(nextTransferSortDir(null)).toBe("asc");
    expect(nextTransferSortDir("asc")).toBe("desc");
    expect(nextTransferSortDir("desc")).toBeNull();
  });
});

describe("sortInternalTransferItems", () => {
  it("returns the payload order untouched with no active sort", () => {
    const rows = [
      item({ id: "a", partNo: "ZZZ", lineNumber: 9 }),
      item({ id: "b", partNo: "AAA", lineNumber: null }),
    ];
    expect(sortInternalTransferItems(rows, null, "asc")).toBe(rows);
  });

  it("sorts text columns asc then desc (partNo)", () => {
    const rows = [
      item({ id: "a", partNo: "KOA-2" }),
      item({ id: "b", partNo: "abc-1" }),
      item({ id: "c", partNo: "KOA-10" }),
    ];
    // locale-aware, case-insensitive, numeric-aware: abc-1 < KOA-2 < KOA-10
    expect(sortInternalTransferItems(rows, "partNo", "asc").map((r) => r.id)).toEqual(["b", "a", "c"]);
    expect(sortInternalTransferItems(rows, "partNo", "desc").map((r) => r.id)).toEqual(["c", "a", "b"]);
  });

  it("compares numeric columns by value, not lexicographically", () => {
    const rows = [
      item({ id: "big", qty: 790000 }),
      item({ id: "small", qty: 20000 }),
      item({ id: "mid", qty: 100000 }),
    ];
    // String comparison would order "100000" < "20000" < "790000".
    expect(sortInternalTransferItems(rows, "qty", "asc").map((r) => r.id)).toEqual(["small", "mid", "big"]);
    expect(sortInternalTransferItems(rows, "qty", "desc").map((r) => r.id)).toEqual(["big", "mid", "small"]);
  });

  it("sorts the line column numerically and keeps empty line numbers last", () => {
    const rows = [
      item({ id: "n2", lineNumber: 2 }),
      item({ id: "n10", lineNumber: 10 }),
      item({ id: "n1", lineNumber: 1 }),
      item({ id: "blank", lineNumber: null }),
    ];
    expect(sortInternalTransferItems(rows, "lineNumber", "asc").map((r) => r.id)).toEqual(["n1", "n2", "n10", "blank"]);
    // NULLS LAST in both directions, like the backend's default order.
    expect(sortInternalTransferItems(rows, "lineNumber", "desc").map((r) => r.id)).toEqual(["n10", "n2", "n1", "blank"]);
  });

  it("sorts status and poNo text with empty poNo last", () => {
    const rows = [
      item({ id: "p", status: "picked", poNo: "PO-2" }),
      item({ id: "q", status: "pending", poNo: "PO-1" }),
      item({ id: "r", status: "picked", poNo: null }),
    ];
    expect(sortInternalTransferItems(rows, "status", "asc").map((r) => r.id)).toEqual(["q", "p", "r"]);
    expect(sortInternalTransferItems(rows, "poNo", "asc").map((r) => r.id)).toEqual(["q", "p", "r"]);
  });

  it("does not mutate the source rows", () => {
    const rows = [item({ id: "b", partNo: "B" }), item({ id: "a", partNo: "A" })];
    const sorted = sortInternalTransferItems(rows, "partNo", "asc");
    expect(rows.map((r) => r.id)).toEqual(["b", "a"]);
    expect(sorted.map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("isTransferSortableKey", () => {
  it("covers the eight sortable columns in table order", () => {
    expect(TRANSFER_SORTABLE_KEYS).toEqual([
      "lineNumber",
      "partNo",
      "wclItemNo",
      "qty",
      "pickedQty",
      "allocatedQty",
      "status",
      "poNo",
    ]);
  });

  it("never allows the allocations or actions columns", () => {
    expect(isTransferSortableKey("allocations")).toBe(false);
    expect(isTransferSortableKey("actions")).toBe(false);
    expect(isTransferSortableKey("")).toBe(false);
  });
});
