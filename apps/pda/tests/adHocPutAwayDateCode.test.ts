import { describe, expect, it } from "vitest";
import { resolveBatchDateCode, itemsMissingDateCode } from "~/utils/adHocPutAwayDateCode";

// Date-code staging rules (BUG fix 2026-12-09, tightened 2026-12-09 — owner
// decision: no date-code default on ANY path). A scanned KOA QR without a
// date segment decodes dateCode NULL — it must stay NULL on the staged item
// (the old addItem default stamped today's code on scanned items), and a
// manual entry with an empty date code stays NULL too (2026-12-09 second
// change; the old manual default stamped today's code in the flow's label
// format, now removed — the page posts `payload.dateCode || null` directly,
// no staging helper left to unit-test). resolveBatchDateCode (below) carries
// the 8-digit quick-entry conversion.

// resolveBatchDateCode (2026-12-09): the ad-hoc put-away date-code inputs
// — the batch input and the per-item inline input (2026-12-09 second
// change: the entry dialog is gone entirely) — apply the same YYYYMMDD
// quick-entry conversion as ManualEntryModal; an invalid 8-digit date must
// never be applied silently (inline red error, previous code kept).
describe("resolveBatchDateCode (batch + per-item inline date input → label-format code)", () => {
  it("a valid 8-digit date converts to the flow's label-format code", () => {
    // 2026-12-07 is ISO week 50 → canonical 2650, wwyy swaps to 5026.
    expect(resolveBatchDateCode("20261207", "wwyy")).toEqual({ ok: true, code: "5026" });
    expect(resolveBatchDateCode("20261207", "yyww")).toEqual({ ok: true, code: "2650" });
    expect(resolveBatchDateCode(" 20261207 ", "yyww")).toEqual({ ok: true, code: "2650" });
  });

  it("an impossible 8-digit date is rejected (never applied silently)", () => {
    expect(resolveBatchDateCode("20261332", "wwyy")).toEqual({ ok: false });
    expect(resolveBatchDateCode("20260231", "yyww")).toEqual({ ok: false });
  });

  it("a 4-digit week code passes verbatim (old batch behaviour)", () => {
    expect(resolveBatchDateCode("5026", "wwyy")).toEqual({ ok: true, code: "5026" });
    expect(resolveBatchDateCode("2650", "yyww")).toEqual({ ok: true, code: "2650" });
  });

  it("an empty input clears (code null, ok)", () => {
    expect(resolveBatchDateCode("", "wwyy")).toEqual({ ok: true, code: null });
    expect(resolveBatchDateCode("   ", "wwyy")).toEqual({ ok: true, code: null });
  });
});

// Commit gate helper (owner 2026-12-31): the page pre-filters the staged
// batch into the MissingDateCodeDialog — every item whose dateCode is NULL
// or whitespace-only. Covers both intake paths that stage an empty code:
// a scanned label without a date segment (decode NULL) and a manual entry
// left blank (payload.dateCode || null).
describe("itemsMissingDateCode (commit gate pre-filter)", () => {
  const item = (dateCode: string | null) => ({ dateCode });

  it("collects items with a NULL or whitespace-only date code", () => {
    const items = [item("2640"), item(null), item("   ")];
    expect(itemsMissingDateCode(items)).toEqual([items[1], items[2]]);
  });

  it("passes a fully-stamped batch through untouched", () => {
    expect(itemsMissingDateCode([item("2640"), item("5026")])).toEqual([]);
  });

  it("treats an empty list as nothing missing", () => {
    expect(itemsMissingDateCode([])).toEqual([]);
  });
});
