import { describe, expect, it } from "vitest";
import { resolveBatchDateCode } from "~/utils/adHocPutAwayDateCode";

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
