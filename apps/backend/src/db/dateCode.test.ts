import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dateCodeRank,
  dateToDateCode,
  isPlausibleCanonicalDateCode,
  swapDateCode,
  toCanonicalDateCode,
  toLabelDateCode,
  toWeekConventionDateCode,
  toBrandDateCode,
  toBrandDateCodeDisplay,
  outdatedThresholdRank,
  outdatedThresholdRankMonths,
  isOutdatedRank,
} from "./dateCode.js";

// Canonical YYWW date codes (spec 2026-10-22-datecode-format-config-design.md).
// Pure unit tests — no database.

const REF = new Date(Date.UTC(2026, 9, 22)); // 2026-10-22, ISO week 43

test("dateCodeRank: canonical YYWW orientation (year = first pair)", () => {
  assert.equal(dateCodeRank("2637", REF), 202637);
  assert.equal(dateCodeRank("2701", REF), 202701);
  assert.equal(dateCodeRank("2652", REF), 202652);
  // wk52/2026 is chronologically BEFORE wk01/2027 — rank AND lexicographic order agree
  assert.ok(dateCodeRank("2652", REF)! < dateCodeRank("2701", REF)!);
  assert.ok("2652" < "2701");
});

test("dateCodeRank: 2-digit-year window (a YY > ref+1 is a century earlier)", () => {
  assert.equal(dateCodeRank("9637", REF), 199637);
  assert.equal(dateCodeRank("2537", REF), 202537);
  assert.equal(dateCodeRank("2737", REF), 202737); // ref+1 is not windowed
  assert.equal(dateCodeRank("2837", REF), 192837); // ref+2 windows to the past
});

test("dateCodeRank: invalid codes → null", () => {
  assert.equal(dateCodeRank(null), null);
  assert.equal(dateCodeRank(undefined), null);
  assert.equal(dateCodeRank(""), null);
  assert.equal(dateCodeRank("123"), null);
  assert.equal(dateCodeRank("12345"), null);
  assert.equal(dateCodeRank("abcd"), null);
  assert.equal(dateCodeRank("2600", REF), null); // week 00 invalid
  assert.equal(dateCodeRank("2654", REF), null); // week 54 invalid
});

test("dateToDateCode: emits canonical YYWW", () => {
  // 2026-10-22 is a Thursday of ISO week 43 of 2026
  assert.equal(dateToDateCode(new Date(Date.UTC(2026, 9, 22))), "2643");
  // year boundary: Monday 2026-12-28 is ISO week 53 of 2026
  assert.equal(dateToDateCode(new Date(Date.UTC(2026, 11, 28))), "2653");
  // Sunday 2027-01-03 still belongs to ISO week 53 of 2026
  assert.equal(dateToDateCode(new Date(Date.UTC(2027, 0, 3))), "2653");
  // Monday 2027-01-04 is ISO week 1 of 2027
  assert.equal(dateToDateCode(new Date(Date.UTC(2027, 0, 4))), "2701");
});

test("swapDateCode: WWYY↔YYWW pair swap, guarded", () => {
  assert.equal(swapDateCode("3726"), "2637");
  assert.equal(swapDateCode("2637"), "3726");
  assert.equal(swapDateCode("2652"), "5226");
  // swap is an involution
  assert.equal(swapDateCode(swapDateCode("3726")), "3726");
});

test("swapDateCode: non-4-digit input passes through unchanged, null-safe", () => {
  assert.equal(swapDateCode("123"), "123");
  assert.equal(swapDateCode("12345"), "12345");
  assert.equal(swapDateCode("abcd"), "abcd");
  assert.equal(swapDateCode(""), "");
  assert.equal(swapDateCode(null), null);
  assert.equal(swapDateCode(undefined), null);
});

test("toCanonicalDateCode: wwyy swaps, yyww is identity", () => {
  assert.equal(toCanonicalDateCode("3726", "wwyy"), "2637");
  assert.equal(toCanonicalDateCode("2637", "yyww"), "2637");
  assert.equal(toCanonicalDateCode("123", "wwyy"), "123");
  assert.equal(toCanonicalDateCode(null, "wwyy"), null);
  assert.equal(toCanonicalDateCode(null, "yyww"), null);
});

test("isPlausibleCanonicalDateCode: windowed plausibility (2026-12-17 manual date-code report)", () => {
  // Weeks 01–52 of the plausible year window (2015–2027).
  assert.equal(isPlausibleCanonicalDateCode("2650"), true); // week 50 of 2026
  assert.equal(isPlausibleCanonicalDateCode("2651"), true);
  assert.equal(isPlausibleCanonicalDateCode("1515"), true); // 2015 boundary
  assert.equal(isPlausibleCanonicalDateCode("2752"), true); // 2027 boundary
  // Week 00 / 54+ invalid; week 53 only when the year has one.
  assert.equal(isPlausibleCanonicalDateCode("2600"), false);
  assert.equal(isPlausibleCanonicalDateCode("2654"), false);
  assert.equal(isPlausibleCanonicalDateCode("2653"), true); // 2026 has ISO week 53
  assert.equal(isPlausibleCanonicalDateCode("1653", new Date(Date.UTC(2017, 0, 1))), false); // 2016 has 52 ISO weeks
  // Years outside the windowed 2015–2027 range (the 2-digit codes "00"–"14"
  // and "28"–"99").
  assert.equal(isPlausibleCanonicalDateCode("0111"), false); // 2001 (BUG-069-style old code)
  assert.equal(isPlausibleCanonicalDateCode("5126"), false); // 2051 → windowed 1951
  assert.equal(isPlausibleCanonicalDateCode("2852"), false); // 2028 → windowed 1928
  assert.equal(isPlausibleCanonicalDateCode(""), false);
  assert.equal(isPlausibleCanonicalDateCode("123"), false);
  assert.equal(isPlausibleCanonicalDateCode(null), false);
});

test("toLabelDateCode: inverse of toCanonicalDateCode", () => {
  assert.equal(toLabelDateCode("2637", "wwyy"), "3726");
  assert.equal(toLabelDateCode("2637", "yyww"), "2637");
  // round-trip both ways
  for (const fmt of ["wwyy", "yyww"] as const) {
    assert.equal(toLabelDateCode(toCanonicalDateCode("3726", fmt), fmt), "3726");
    assert.equal(toCanonicalDateCode(toLabelDateCode("2637", fmt), fmt), "2637");
  }
});

test("Sunday convention: Jan 1 is week 1 on every weekday", () => {
  const cases = [
    ["2019-01-01", "1901"], // Tuesday
    ["2020-01-01", "2001"], // Wednesday
    ["2021-01-01", "2101"], // Friday
    ["2022-01-01", "2201"], // Saturday
    ["2023-01-01", "2301"], // Sunday
    ["2024-01-01", "2401"], // Monday
    ["2026-01-01", "2601"], // Thursday
  ];
  for (const [exactDate, expected] of cases) {
    assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate }), expected, exactDate);
  }
});

test("Sunday convention: each following Sunday opens a new week", () => {
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2026-01-03" }), "2601");
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2026-01-04" }), "2602");
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2022-01-01" }), "2201");
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2022-01-02" }), "2202");
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2023-01-08" }), "2302");
});

test("Sunday convention: calendar-year boundary and the possible week 54", () => {
  // 2028 is a leap year starting Saturday; Dec 31 is the Sunday opening a
  // one-day week 54. It never rolls into 2029, unlike an ISO week-year.
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2028-12-30" }), "2853");
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2028-12-31" }), "2854");
  assert.equal(toWeekConventionDateCode("0001", { convention: "sunday", exactDate: "2029-01-01" }), "2901");
});

test("Sunday convention: exact date wins over the Monday-anchor fallback", () => {
  // ISO week 40/2026 = Mon Sep 28 … Sun Oct 4. The Monday anchor stays in
  // Sunday week 40, but the Sunday-produced lot opens Sunday week 41.
  assert.equal(toWeekConventionDateCode("2640", { convention: "sunday" }), "2640");
  assert.equal(
    toWeekConventionDateCode("2640", { convention: "sunday", exactDate: "2026-10-04" }),
    "2641"
  );
  assert.equal(
    toLabelDateCode("2640", "wwyy", { convention: "sunday", exactDate: "2026-10-04" }),
    "4126"
  );
  // Default/ISO rendering and invalid inputs remain untouched.
  assert.equal(toWeekConventionDateCode("2640", { exactDate: "2026-10-04" }), "2640");
  assert.equal(toWeekConventionDateCode("not-a-code", { convention: "sunday" }), "not-a-code");
  assert.equal(toWeekConventionDateCode(null, { convention: "sunday" }), null);
});

test("outdated thresholds rank below recent codes", () => {
  const threshold = outdatedThresholdRank(2, REF)!;
  assert.ok(dateCodeRank("2643", REF)! > threshold);
  // 2 years before 2026-10 → ~2024-10 (week ~43): "2443" is the boundary area
  const thresholdMonths = outdatedThresholdRankMonths(12, REF)!;
  assert.ok(dateCodeRank("2544", REF)! > thresholdMonths);
  assert.ok(isOutdatedRank(dateCodeRank("2440", REF), threshold));
  assert.ok(!isOutdatedRank(null, threshold));
});

// --- per-brand display formats (mirrors apps/admin + apps/pda dateCode.ts) ---

test("toBrandDateCode: wwyy/yyww follow toLabelDateCode incl. the convention (pure)", () => {
  assert.equal(toBrandDateCode("2646", "wwyy"), "4626");
  assert.equal(toBrandDateCode("2650", "wwyy"), "5026");
  assert.equal(toBrandDateCode("2646", "yyww"), "2646");
  assert.equal(
    toBrandDateCode("2646", "wwyy", { convention: "sunday", exactDate: "2026-11-08" }),
    toLabelDateCode("2646", "wwyy", { convention: "sunday", exactDate: "2026-11-08" })
  );
});

test("toBrandDateCode: yymm renders the week's Thursday month (lossy)", () => {
  // Week 46 of 2026: Thursday 2026-11-12 → YYMM 2611.
  assert.equal(toBrandDateCode("2646", "yymm"), "2611");
  assert.equal(toBrandDateCode("2601", "yymm"), "2601");
});

test("toBrandDateCode: mmyy renders the week's Thursday month FIRST, year second", () => {
  // Week 46 of 2026: Thursday 2026-11-12 → MMYY 1126 (month first).
  assert.equal(toBrandDateCode("2648", "mmyy"), "1126");
  assert.equal(toBrandDateCode("2646", "mmyy"), "1126");
  assert.equal(toBrandDateCode("2601", "mmyy"), "0126"); // week 1 2026 → Jan
  assert.equal(toBrandDateCode("2333", "mmyy"), "0823"); // week 33 2023 → Aug
  // Same week→date helper as yymm — only the pair order differs.
  const yymm = toBrandDateCode("2646", "yymm")!;
  assert.equal(toBrandDateCode("2646", "mmyy"), yymm.slice(2) + yymm.slice(0, 2));
  // Ignores the week convention (renders calendar dates, not weeks).
  assert.equal(toBrandDateCode("2646", "mmyy", { convention: "sunday" }), "1126");
});

// 2026-12-18 owner rule 1: the parenthetical inner value is the SAME canonical
// rendered in the WAREHOUSE DEFAULT format (not the raw canonical); brand
// render = default render → a single value.
test("toBrandDateCodeDisplay: parenthesized inner value is the default-format render", () => {
  // Owner example: NCC brand mmyy + warehouse default wwyy, canonical 2648 →
  // "1126(4826)" — outer = brand conversion, inner = default render.
  assert.equal(toBrandDateCodeDisplay("2648", "mmyy", "wwyy"), "1126(4826)");
  // Brand yyww + default wwyy → "2648(4826)".
  assert.equal(toBrandDateCodeDisplay("2648", "yyww", "wwyy"), "2648(4826)");
  // Brand yymm + default wwyy → "2611(4826)".
  assert.equal(toBrandDateCodeDisplay("2648", "yymm", "wwyy"), "2611(4826)");
});

test("toBrandDateCodeDisplay: brand render = default render → single value", () => {
  // No brand override (same format) — never repeated.
  assert.equal(toBrandDateCodeDisplay("2650", "wwyy", "wwyy"), "5026");
  assert.equal(toBrandDateCodeDisplay("2648", "yyww", "yyww"), "2648");
  assert.equal(toBrandDateCodeDisplay("2648", "mmyy", "mmyy"), "1126");
  // Coincidental equality (yymm render equals the wwyy-style code) → single.
  assert.equal(toBrandDateCodeDisplay("2601", "yymm", "yymm"), "2601");
  // Invalid codes pass through unchanged.
  assert.equal(toBrandDateCodeDisplay("9999", "mmyy", "wwyy"), "9999");
  assert.equal(toBrandDateCodeDisplay(null, "mmyy", "wwyy"), null);
});

test("toBrandDateCode: non-4-digit / invalid codes pass through unchanged", () => {
  assert.equal(toBrandDateCode(null, "mmyy"), null);
  assert.equal(toBrandDateCode("", "mmyy"), "");
  assert.equal(toBrandDateCode("9999", "mmyy"), "9999"); // week 99 invalid
  assert.equal(toBrandDateCode("AB12", "mmyy"), "AB12");
});
