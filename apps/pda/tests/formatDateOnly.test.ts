import { describe, expect, it } from "vitest";
import { formatDateOnly } from "~/utils/formatDateOnly";

// Regression (BUG: PDA picking list delivery date one day off vs admin):
// the backend returns delivery_date as a plain "YYYY-MM-DD" string; the
// label must render the string parts with no timezone conversion, so the
// +0800 client and a UTC server agree on the same calendar day.
describe("formatDateOnly", () => {
  it("renders the calendar day, TZ-independent", () => {
    expect(formatDateOnly("2026-12-08")).toBe("8/12/2026");
    expect(formatDateOnly("2026-01-01")).toBe("1/1/2026");
  });

  it("returns empty for null/undefined/malformed values", () => {
    expect(formatDateOnly(null)).toBe("");
    expect(formatDateOnly(undefined)).toBe("");
    expect(formatDateOnly("")).toBe("");
    expect(formatDateOnly("2026-12-08T16:00:00.000Z")).toBe("");
    expect(formatDateOnly("not-a-date")).toBe("");
  });
});
