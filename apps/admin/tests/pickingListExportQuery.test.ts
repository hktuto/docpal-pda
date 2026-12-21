import { describe, expect, it } from "vitest";
import {
  pickingListExportParams,
  pickingListExportQuery,
  PICKING_LIST_EXPORT_SORTS,
} from "~/utils/pickingListExport";

// Export sort pass-through (owner request 2026-12-21): the picking-list xlsx
// + PNG print follow the items table's current TanStack column sort via
// ?sort=&dir=; the backend falls back to the flow-config pickingList.itemOrder
// default when the params are absent.

describe("pickingListExportParams", () => {
  it("passes the active column sort through", () => {
    expect(pickingListExportParams("per-row", { id: "partNo", desc: false })).toEqual({
      dateCodes: "per-row",
      sort: "partNo",
      dir: "asc",
    });
    expect(pickingListExportParams("same-row", { id: "line", desc: true })).toEqual({
      dateCodes: "same-row",
      sort: "line",
      dir: "desc",
    });
  });

  it("drops non-whitelisted columns (display-derived: status / counts / transfer)", () => {
    expect(pickingListExportParams("per-row", { id: "status", desc: true })).toEqual({
      dateCodes: "per-row",
      sort: undefined,
      dir: "desc",
    });
    expect(pickingListExportParams("per-row", { id: "allocations", desc: false })).toEqual({
      dateCodes: "per-row",
      sort: undefined,
      dir: "asc",
    });
  });

  it("no active sort → params absent (backend uses the flow-config itemOrder)", () => {
    expect(pickingListExportParams("per-row", null)).toEqual({
      dateCodes: "per-row",
      sort: undefined,
      dir: "asc",
    });
    expect(pickingListExportParams("per-row")).toEqual({ dateCodes: "per-row", sort: undefined, dir: "asc" });
  });

  it("whitelist covers every sortable exported column", () => {
    expect([...PICKING_LIST_EXPORT_SORTS].sort()).toEqual(
      ["allocatedQty", "custPartNo", "line", "partNo", "pickedQty", "qty"]
    );
  });
});

describe("pickingListExportQuery", () => {
  it("builds the xlsx URL query string", () => {
    expect(pickingListExportQuery("same-row", { id: "qty", desc: true })).toBe("?dateCodes=same-row&sort=qty&dir=desc");
    expect(pickingListExportQuery("per-row", { id: "partNo", desc: false })).toBe("?sort=partNo&dir=asc");
  });

  it("empty string when there is nothing to send", () => {
    expect(pickingListExportQuery("per-row", null)).toBe("");
    expect(pickingListExportQuery("per-row", { id: "packages", desc: true })).toBe("");
  });
});
