// Generic date-pattern transform — [field(yyyy/mm/dd)] style (2026-12-08).
// Pure module tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isDatePatternTransform,
  formatDatePattern,
  datePatternToRegexSource,
} from "./labelDatePattern.js";

test("isDatePatternTransform recognises token/separator-only names", () => {
  assert.equal(isDatePatternTransform("yyyy-mm-dd"), true);
  assert.equal(isDatePatternTransform("YYYY/MM/DD"), true);
  assert.equal(isDatePatternTransform("dd.mm.yy"), true);
  assert.equal(isDatePatternTransform("mm/dd"), true);
  assert.equal(isDatePatternTransform("yyyy"), true);
  // Named transforms are not patterns.
  assert.equal(isDatePatternTransform("yymmdd"), true); // token-only name — a pattern by shape
  assert.equal(isDatePatternTransform("yyyymmdd"), true); // ditto (8 digits rendered from yyyy+mm+dd)
  assert.equal(isDatePatternTransform("slashDate"), false);
  assert.equal(isDatePatternTransform("upper"), false);
  // Garbage is not a pattern.
  assert.equal(isDatePatternTransform("yyyymmdd("), false);
  assert.equal(isDatePatternTransform("date"), false);
  assert.equal(isDatePatternTransform("---"), false); // separators only, no tokens
});

test("formatDatePattern renders YYYY-MM-DD values under patterns", () => {
  assert.equal(formatDatePattern("2026-12-08", "yyyy-mm-dd"), "2026-12-08");
  assert.equal(formatDatePattern("2026-12-08", "yyyy/mm/dd"), "2026/12/08");
  assert.equal(formatDatePattern("2026-12-08", "dd.mm.yyyy"), "08.12.2026");
  assert.equal(formatDatePattern("2026-12-08", "yymmdd"), "261208");
  assert.equal(formatDatePattern("2026-12-08", "mm/dd"), "12/08");
  assert.equal(formatDatePattern("2026-12-08", "yy"), "26");
});

test("formatDatePattern resolves 4-digit week codes to the week's Monday", () => {
  // Canonical date codes are YYWW-shaped (dateCodeRank convention): week 49
  // of 2026 → Monday 2026-11-30.
  assert.equal(formatDatePattern("2649", "yyyy/mm/dd"), "2026/11/30");
  assert.equal(formatDatePattern("2649", "yyyymmdd"), "20261130");
  assert.equal(formatDatePattern("2649", "dd-mm-yyyy"), "30-11-2026");
});

test("formatDatePattern passes non-date values through unchanged", () => {
  assert.equal(formatDatePattern("", "yyyy/mm/dd"), "");
  assert.equal(formatDatePattern("ABC123", "yyyy/mm/dd"), "ABC123");
  assert.equal(formatDatePattern("12345", "yyyy/mm/dd"), "12345");
});

test("datePatternToRegexSource builds anchored digit-class shapes", () => {
  assert.equal(new RegExp(`^${datePatternToRegexSource("yyyy/mm/dd")}$`).test("2026/12/08"), true);
  assert.equal(new RegExp(`^${datePatternToRegexSource("yyyy/mm/dd")}$`).test("2026-12-08"), false);
  assert.equal(new RegExp(`^${datePatternToRegexSource("dd.mm.yy")}$`).test("08.12.26"), true);
  assert.equal(new RegExp(`^${datePatternToRegexSource("yymmdd")}$`).test("261208"), true);
  assert.equal(new RegExp(`^${datePatternToRegexSource("yymmdd")}$`).test("2612"), false);
});
