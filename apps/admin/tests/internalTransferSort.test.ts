// internalTransferSort — server-side column sort params for the
// internal-transfer detail page's item table (owner 2026-12-23). The DB
// collation and a JS localeCompare can disagree on ordering, so the sort
// rides on the detail fetch (?sort=&dir=) instead of a client comparison —
// no client-side comparator anymore. Covers the param/URL building, the
// click cycle and the never-sortable columns.
import { describe, expect, it } from "vitest";
import {
  TRANSFER_ITEM_SORT_KEYS,
  isTransferSortableKey,
  internalTransferSortQuery,
  nextTransferSortDir,
} from "~/utils/internalTransferSort";

describe("nextTransferSortDir", () => {
  it("cycles asc → desc → payload default", () => {
    expect(nextTransferSortDir(null)).toBe("asc");
    expect(nextTransferSortDir("asc")).toBe("desc");
    expect(nextTransferSortDir("desc")).toBeNull();
  });
});

describe("internalTransferSortQuery", () => {
  it("no sort → no query string (payload default order)", () => {
    expect(internalTransferSortQuery(null, "asc")).toBe("");
    expect(internalTransferSortQuery(null, "desc")).toBe("");
  });

  it("rides sort+dir on the detail fetch, first click = asc", () => {
    expect(internalTransferSortQuery("partNo", "asc")).toBe("?sort=partNo&dir=asc");
    expect(internalTransferSortQuery("partNo", "desc")).toBe("?sort=partNo&dir=desc");
    expect(internalTransferSortQuery("qty", "asc")).toBe("?sort=qty&dir=asc");
  });

  it("every whitelisted key builds a valid param pair (numeric vs text is the backend's concern)", () => {
    for (const key of TRANSFER_ITEM_SORT_KEYS) {
      expect(internalTransferSortQuery(key, "desc")).toBe(`?sort=${key}&dir=desc`);
    }
  });

  it("never allows the allocations or actions columns", () => {
    expect(isTransferSortableKey("allocations")).toBe(false);
    expect(isTransferSortableKey("actions")).toBe(false);
    expect(isTransferSortableKey("")).toBe(false);
    expect(internalTransferSortQuery("allocations" as never, "asc")).toBe("");
  });
});

describe("TRANSFER_ITEM_SORT_KEYS", () => {
  it("covers the eight sortable columns in table order (matches the backend whitelist)", () => {
    expect(TRANSFER_ITEM_SORT_KEYS).toEqual([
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
});
