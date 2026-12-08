// Generic date-pattern transform shared by the print mapping engine
// (labelPrintMapping) and the verify template grammar (labelVerify):
// `[delivery_date(yyyy/mm/dd)]`, `[date_code(dd.mm.yy)]`, …
//
// A transform name that consists ONLY of the tokens YYYY/YY/MM/DD (any case)
// plus separator characters (/ . -) is a date pattern — no registration in
// the named-transform tables needed. Input values are "YYYY-MM-DD" strings
// (delivery_date, canonical date_code) or 4-digit label week codes
// (YYWW/WWYY → the Monday of that ISO week, same convention as the named
// slashDate/yymmdd transforms); anything else passes through unchanged.

import { dateCodeRank } from "./dateCode.js";

const DATE_PATTERN_RE = /^[YyMmDd./-]+$/;

/** True when a transform name is a date pattern (e.g. "yyyy/mm/dd"). */
export function isDatePatternTransform(transform: string): boolean {
  return DATE_PATTERN_RE.test(transform) && /[YyMmDd]/.test(transform);
}

/** {y, m, d} anchor for a date-ish value: "YYYY-MM-DD…" string, or the
 *  Monday of a 4-digit week code; null when the value is not date-ish. */
function dateAnchor(value: string): { y: string; m: string; d: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (m) return { y: m[1], m: m[2], d: m[3] };
  const rank = dateCodeRank(value);
  if (rank === null) return null;
  const fullYear = Math.floor(rank / 100);
  const week = rank % 100;
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
  return {
    y: String(monday.getUTCFullYear()),
    m: String(monday.getUTCMonth() + 1).padStart(2, "0"),
    d: String(monday.getUTCDate()).padStart(2, "0"),
  };
}

/** Render a date-ish value under a pattern: tokens YYYY/YY/MM/DD (case-
 *  insensitive) are replaced, every other character renders verbatim.
 *  Non-date-ish values pass through unchanged (named-transform convention). */
export function formatDatePattern(value: string, pattern: string): string {
  const anchor = dateAnchor(value);
  if (!anchor) return value;
  return pattern
    .replace(/yyyy/i, anchor.y)
    .replace(/yy/i, anchor.y.slice(2))
    .replace(/mm/i, anchor.m)
    .replace(/dd/i, anchor.d);
}

/** Regex source for a pattern: tokens become digit classes, separators are
 *  escaped. Used by the verify side to validate parsed values. */
export function datePatternToRegexSource(pattern: string): string {
  return pattern
    .replace(/yyyy/i, "\\d{4}")
    .replace(/yy/i, "\\d{2}")
    .replace(/mm/i, "\\d{2}")
    .replace(/dd/i, "\\d{2}")
    .replace(/[./-]/g, (ch) => `\\${ch}`);
}
