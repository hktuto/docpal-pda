import { describe, expect, it } from "vitest";
import {
  groupPutAwayItems,
  hidePutAwayDoneGroups,
  putAwayGroupDone,
  skipScanLines,
} from "./putAwayGroups";
import type { PutAwayExpectedItem } from "~/services/types";

function item(over: Partial<PutAwayExpectedItem>): PutAwayExpectedItem {
  return {
    id: over.id ?? "i1",
    partNo: "ABC-123",
    wclItemNo: null,
    lineQty: 100,
    receivedQty: 100,
    pickedQty: 0,
    putAwayQty: 0,
    allocatedQty: 0,
    remainingQty: 100,
    dateCode: null,
    lotCode: null,
    coo: null,
    cow: null,
    ...over,
  };
}

describe("skipScanLines", () => {
  it("returns one portion per selected member line with qty = remainingQty", () => {
    const groups = groupPutAwayItems(
      [
        item({ id: "a1", partNo: "ABC-123", remainingQty: 60 }),
        item({ id: "a2", partNo: "ABC-123", remainingQty: 40 }),
        item({ id: "b1", partNo: "ZZ-9", remainingQty: 10 }),
      ],
      {}
    );
    expect(groups).toHaveLength(2);
    const lines = skipScanLines(groups, new Set([groups[0].key]));
    expect(lines).toEqual([
      { item: expect.objectContaining({ id: "a1" }), qty: 60 },
      { item: expect.objectContaining({ id: "a2" }), qty: 40 },
    ]);
  });

  it("skips fully put-away lines and unselected groups", () => {
    const groups = groupPutAwayItems(
      [
        item({ id: "a1", partNo: "ABC-123", remainingQty: 0 }),
        item({ id: "b1", partNo: "ZZ-9", remainingQty: 10 }),
      ],
      {}
    );
    expect(skipScanLines(groups, new Set(groups.map((g) => g.key)))).toEqual([
      { item: expect.objectContaining({ id: "b1" }), qty: 10 },
    ]);
  });

  it("returns nothing for an empty selection", () => {
    const groups = groupPutAwayItems([item({ id: "a1" })], {});
    expect(skipScanLines(groups, new Set())).toEqual([]);
  });
});

describe("hidePutAwayDoneGroups (隱藏已上架項目 toggle, owner 2026-12-15)", () => {
  it("drops only groups that are complete with nothing staged — mixed order keeps the rest", () => {
    const groups = groupPutAwayItems(
      [
        // Fully put away: putAway covers received − picked.
        item({ id: "d1", partNo: "DONE-1", remainingQty: 0, putAwayQty: 100 }),
        // Allocated to picking: remainingQty 0 but NOT complete — must stay visible.
        item({ id: "a1", partNo: "ALLOC-1", remainingQty: 0, allocatedQty: 100 }),
        // Half put away.
        item({ id: "h1", partNo: "HALF-1", remainingQty: 40, putAwayQty: 60 }),
      ],
      {}
    );
    expect(putAwayGroupDone(groups[0])).toBe(true);
    expect(putAwayGroupDone(groups[1])).toBe(false);
    expect(putAwayGroupDone(groups[2])).toBe(false);
    const visible = hidePutAwayDoneGroups(groups);
    expect(visible.map((g) => g.key)).toEqual(["ALLOC-1", "HALF-1"]);
  });

  it("keeps a complete group while its scans are still staged (unconfirmed)", () => {
    const groups = groupPutAwayItems(
      [item({ id: "d1", partNo: "DONE-1", remainingQty: 0, putAwayQty: 100 })],
      { d1: 20 }
    );
    // 100 put-away + 20 staged ≥ received − picked → complete, but the
    // staged scans mean the operator still has unconfirmed pieces.
    expect(putAwayGroupDone(groups[0])).toBe(false);
    expect(hidePutAwayDoneGroups(groups)).toHaveLength(1);
  });

  it("empties the list when every group is done (the page then shows 全部已上架)", () => {
    const groups = groupPutAwayItems(
      [
        item({ id: "d1", partNo: "DONE-1", remainingQty: 0, putAwayQty: 100 }),
        item({ id: "d2", partNo: "DONE-2", receivedQty: 50, lineQty: 50, remainingQty: 0, putAwayQty: 50 }),
      ],
      {}
    );
    expect(hidePutAwayDoneGroups(groups)).toEqual([]);
  });
});
