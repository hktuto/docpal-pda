// Conversion behind the ad-hoc put-away date-code calendar picker
// (components/DateCodeCalendarDialog.vue → labelDateCodeFromDate): a picked
// calendar day becomes the ISO-week canonical YYWW code, converted to the
// flow's label format — the shape the commit endpoint expects (it
// canonicalizes server-side, same as scanned label codes).
import { describe, expect, it } from "vitest";
import { dateToDateCode, labelDateCodeFromDate, parseDateCode, swapDateCode } from "../utils/dateCode";

describe("labelDateCodeFromDate (calendar → week code)", () => {
  it("converts a picked day to the canonical ISO-week YYWW code", () => {
    expect(labelDateCodeFromDate(new Date(2026, 11, 7), "yyww")).toBe("2650"); // Mon, ISO week 50
    expect(dateToDateCode(new Date(2026, 11, 7))).toBe("2650");
  });

  it("wwyy (HK/KOA label default) swaps the pairs", () => {
    expect(labelDateCodeFromDate(new Date(2026, 11, 7), "wwyy")).toBe("5026");
    expect(swapDateCode(labelDateCodeFromDate(new Date(2026, 11, 7), "wwyy"))).toBe("2650");
  });

  it("round-trips: the yyww output parses back to the same ISO year/week", () => {
    const days = [
      new Date(2026, 0, 1), // Thu, ISO week 1 of 2026
      new Date(2025, 11, 29), // Mon, ISO week 1 of 2026 (year boundary)
      new Date(2026, 0, 4), // Sun, still ISO week 1 of 2026
      new Date(2026, 10, 2), // Mon, ISO week 45
      new Date(2026, 11, 31), // 2026 has 53 ISO weeks
      new Date(2027, 0, 1), // Fri, still ISO week 53 of 2026
    ];
    for (const day of days) {
      const code = labelDateCodeFromDate(day, "yyww");
      const parsed = parseDateCode(code);
      expect(parsed).not.toBeNull();
      // Re-encoding the week's own Thursday (dateToDateCode's fixed point)
      // must reproduce the code.
      const thursday = new Date(day);
      thursday.setDate(thursday.getDate() - ((thursday.getDay() + 6) % 7) + 3);
      expect(String(thursday.getFullYear() % 100).padStart(2, "0") + String(parsed!.week).padStart(2, "0")).toBe(code);
      expect(parsed!.year).toBe(Number(code.slice(0, 2)) + 2000);
    }
  });

  it("year boundaries: Jan 1–3 can belong to the previous year's last week", () => {
    // 2026-01-01 (Thu) is ISO week 1 of 2026; but 2027-01-01 (Fri) is still
    // 2026's week 53 — the code's year must be the ISO week-year, not the
    // calendar year.
    expect(labelDateCodeFromDate(new Date(2027, 0, 1), "yyww")).toBe("2653");
    expect(labelDateCodeFromDate(new Date(2027, 0, 1), "wwyy")).toBe("5326");
    // 2025-12-29 (Mon) opens ISO week 1 of 2026.
    expect(labelDateCodeFromDate(new Date(2025, 11, 29), "yyww")).toBe("2601");
  });

  it("whole days of a week share one code (Sunday-inclusive ISO check)", () => {
    // ISO week 50 of 2026 = Mon Dec 7 … Sun Dec 13.
    for (let d = 7; d <= 13; d++) {
      expect(labelDateCodeFromDate(new Date(2026, 11, d), "yyww")).toBe("2650");
    }
  });
});
