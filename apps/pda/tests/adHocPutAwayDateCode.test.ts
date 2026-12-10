import { describe, expect, it } from "vitest";
import { resolveBatchDateCode, stageAdHocDateCode } from "~/utils/adHocPutAwayDateCode";

// stageAdHocDateCode (BUG fix 2026-12-09): a scanned KOA QR without a date
// segment decodes dateCode NULL — it must stay NULL on the staged item (the
// old addItem default stamped today's code on scanned items too). Only the
// manual-entry path defaults an empty code to today, in the flow's label
// format ("wwyy" pair swap vs "yyww" identity).
const TODAY = new Date("2026-12-09T12:00:00Z"); // ISO week 50 → canonical 2650

describe("stageAdHocDateCode", () => {
  it("a scanned label with no dateCode stays NULL (KOA QR without a date segment)", () => {
    expect(stageAdHocDateCode(null, "scan", "wwyy", TODAY)).toBeNull();
    expect(stageAdHocDateCode(null, "scan", "yyww", TODAY)).toBeNull();
  });

  it("a scanned label's own dateCode is kept verbatim (label fact wins)", () => {
    expect(stageAdHocDateCode("5026", "scan", "wwyy", TODAY)).toBe("5026");
    expect(stageAdHocDateCode("2650", "scan", "yyww", TODAY)).toBe("2650");
  });

  it("a manual entry with no dateCode defaults to today in the flow's label format", () => {
    // Canonical YYWW of 2026-12-09 is 2650; the wwyy label format swaps to 5026.
    expect(stageAdHocDateCode(null, "manual", "wwyy", TODAY)).toBe("5026");
    expect(stageAdHocDateCode(null, "manual", "yyww", TODAY)).toBe("2650");
  });

  it("a manual entry with an entered dateCode is kept verbatim (behaviour unchanged)", () => {
    expect(stageAdHocDateCode("2207", "manual", "wwyy", TODAY)).toBe("2207");
  });
});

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
