import { describe, expect, it } from "vitest";
import type { InternalTransferBatchEntryInput, InternalTransferPickingItem } from "~/services/types";
import {
  filterInternalTransferGroups,
  groupInternalTransferItems,
  internalTransferBatchTotal,
  internalTransferEntryCapacity,
  removeInternalTransferEntry,
  rebalanceInternalTransferAllSelections,
  setInternalTransferAllSelection,
  staleInternalTransferEntryIds,
  upsertInternalTransferEntry,
} from "./internalTransferBatch";

function item(over: Partial<InternalTransferPickingItem> = {}): InternalTransferPickingItem {
  return {
    id: "i1",
    partNo: "ABC-123",
    wclItemNo: "WCL-A",
    qty: 100,
    pickedQty: 0,
    allocatedQty: 100,
    status: "pending",
    lineNumber: 1,
    poNo: null,
    promisedQty: 0,
    promisedOrders: null,
    groupKey: "wcl:WCL-A",
    shelfableQty: 100,
    allocations: [],
    ...over,
  };
}

describe("internal transfer batch helpers", () => {
  it("groups repeated WCL lines without merging another WCL sharing the part", () => {
    const groups = groupInternalTransferItems([
      item({ id: "a1", shelfableQty: 60, promisedQty: 10, promisedOrders: "SO-1" }),
      item({ id: "a2", lineNumber: 2, shelfableQty: 40, qty: 50, pickedQty: 10 }),
      item({ id: "b1", wclItemNo: "WCL-B", groupKey: "wcl:WCL-B", shelfableQty: 20 }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.items.map((line) => line.id)).toEqual(["a1", "a2"]);
    expect(groups[0]!.shelfableQty).toBe(100);
    expect(groups[0]!.promisedOrders).toEqual(["SO-1"]);
    expect(groups[1]!.key).toBe("wcl:WCL-B");
  });

  it("checkbox selects only the residual after manual/QR entries and never duplicates on toggles", () => {
    const group = groupInternalTransferItems([item()])[0]!;
    const manual: InternalTransferBatchEntryInput = {
      entryId: "manual-1",
      groupKey: group.key,
      mode: "manual",
      qty: 25,
    };
    let entries = upsertInternalTransferEntry([], manual);
    expect(internalTransferEntryCapacity(group, entries)).toBe(75);
    entries = setInternalTransferAllSelection(entries, group, true, "all-1");
    expect(entries.map((entry) => [entry.mode, entry.qty])).toEqual([["manual", 25], ["all", 75]]);
    expect(internalTransferBatchTotal(entries)).toBe(100);
    entries = setInternalTransferAllSelection(entries, group, true, "all-replacement");
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.mode === "all")!.qty).toBe(75);
    entries = setInternalTransferAllSelection(entries, group, false, "unused");
    expect(entries).toEqual([manual]);
    entries = removeInternalTransferEntry(entries, manual.entryId);
    expect(entries).toEqual([]);
  });

  it("edit replaces a QR entry with manual semantics while retaining fields and identity", () => {
    const qr: InternalTransferBatchEntryInput = {
      entryId: "scan-1",
      groupKey: "wcl:WCL-A",
      mode: "qr",
      qty: 500,
      partNo: "ABC-123",
      wclItemNo: "WCL-A",
      dateCode: "2525",
      lotCode: "LOT-1",
      coo: "HK",
      cow: "CN",
    };
    const edited: InternalTransferBatchEntryInput = { ...qr, mode: "manual", qty: 320 };
    const entries = upsertInternalTransferEntry([qr], edited);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entryId: "scan-1",
      mode: "manual",
      qty: 320,
      dateCode: "2525",
      lotCode: "LOT-1",
    });
  });

  it("search/hide-completed affect display only and never hide pending edits", () => {
    const groups = groupInternalTransferItems([
      item({ id: "done", shelfableQty: 0, pickedQty: 100 }),
      item({ id: "other", partNo: "ZZ-9", wclItemNo: "WCL-Z", groupKey: "wcl:WCL-Z" }),
    ]);
    const pending: InternalTransferBatchEntryInput[] = [
      { entryId: "old", groupKey: groups[0]!.key, mode: "manual", qty: 10 },
    ];
    expect(filterInternalTransferGroups(groups, "", true, pending).map((group) => group.key)).toEqual([
      groups[0]!.key,
      groups[1]!.key,
    ]);
    expect(filterInternalTransferGroups(groups, "zz-9", false, []).map((group) => group.key)).toEqual([
      groups[1]!.key,
    ]);
  });

  it("local removal rebalances a checked remainder without changing it on later server reload", () => {
    const group = groupInternalTransferItems([item()])[0]!;
    let entries: InternalTransferBatchEntryInput[] = [
      { entryId: "scan", groupKey: group.key, mode: "manual", qty: 20 },
    ];
    entries = setInternalTransferAllSelection(entries, group, true, "all");
    expect(entries.find((entry) => entry.mode === "all")!.qty).toBe(80);
    entries = removeInternalTransferEntry(entries, "scan");
    entries = rebalanceInternalTransferAllSelections([group], entries);
    expect(entries).toEqual([{ entryId: "all", groupKey: group.key, mode: "all", qty: 100 }]);
    const grown = { ...group, shelfableQty: 120 };
    // No rebalance on reload: the old reviewed 100 becomes stale instead.
    expect([...staleInternalTransferEntryIds([grown], entries)]).toEqual(["all"]);
    expect(entries[0]!.qty).toBe(100);
  });

  it("reload marks changed group entries stale instead of rewriting their quantities", () => {
    const group = groupInternalTransferItems([item()])[0]!;
    const entries: InternalTransferBatchEntryInput[] = [
      { entryId: "scan", groupKey: group.key, mode: "manual", qty: 20 },
      { entryId: "all", groupKey: group.key, mode: "all", qty: 80 },
    ];
    expect(staleInternalTransferEntryIds([group], entries).size).toBe(0);
    const grown = { ...group, shelfableQty: 120 };
    expect([...staleInternalTransferEntryIds([grown], entries)].sort()).toEqual(["all", "scan"]);
    expect(entries.map((entry) => entry.qty)).toEqual([20, 80]);
  });
});
