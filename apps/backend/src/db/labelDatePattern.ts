// Generic date-pattern transform shared by the print mapping engine
// (labelPrintMapping) and the verify template grammar (labelVerify):
// `[delivery_date(yyyy/mm/dd)]`, `[date_code(dd.mm.yy)]`, …
//
// A transform name that consists ONLY of the tokens YYYY/YY/MM/DD (any case)
// plus separator characters (/ . -) is a date pattern — no registration in
// the named-transform tables needed. A date pattern may carry one optional
// integer day-offset argument ("yyyymmdd,364" / "yyyy/mm/dd,-7", 2026-12-21):
// the underlying date is shifted by N days BEFORE the pattern formats it
// (owner example [date_code(yyyymmdd, 364)] — bare numbers are positive). Input values are "YYYY-MM-DD" strings
// (delivery_date, canonical date_code) or 4-digit label week codes
// (YYWW/WWYY → the Monday of that ISO week, same convention as the named
// slashDate/yymmdd transforms); anything else passes through unchanged.

import { dateCodeRank } from "./dateCode.js";

const DATE_PATTERN_RE = /^[YyMmDd./-]+$/;

/** True when a transform name is a date pattern (e.g. "yyyy/mm/dd"). */
export function isDatePatternTransform(transform: string): boolean {
  return DATE_PATTERN_RE.test(transform) && /[YyMmDd]/.test(transform);
}

/** Split a print-transform name / verify format specifier into a generic
 *  date pattern plus one optional integer day offset ("yyyymmdd,364",
 *  "yyyy/mm/dd,-7"). null when there is no comma, the pattern part is not a
 *  date pattern, or the offset is not an integer (signs + and - accepted,
 *  bare digits are positive). */
export function parseDatePatternWithOffset(transform: string): { pattern: string; offset: number } | null {
  const comma = transform.indexOf(",");
  if (comma < 0) return null;
  const pattern = transform.slice(0, comma).trim();
  const raw = transform.slice(comma + 1).trim();
  if (!isDatePatternTransform(pattern) || !/^[+-]?\d+$/.test(raw)) return null;
  return { pattern, offset: Number(raw) };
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

/** The underlying date of a date-ish value as a UTC-midnight Date (ISO
 *  "YYYY-MM-DD…" string, or a 4-digit week code → its Monday anchor — the
 *  same convention as the named slashDate/yymmdd transforms); null when the
 *  value is not date-ish. */
function underlyingDateOf(anchor: { y: string; m: string; d: string }): Date {
  return new Date(Date.UTC(Number(anchor.y), Number(anchor.m) - 1, Number(anchor.d)));
}

/** Add N days (UTC, cross-month/year safe) to a date-ish value's underlying
 *  date → "YYYY-MM-DD"; null when the value is not date-ish (callers pass
 *  the raw value through — the shift never invents a date). */
export function shiftDateValue(value: string, offset: number): string | null {
  const anchor = dateAnchor(value);
  if (!anchor) return null;
  const d = underlyingDateOf(anchor);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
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

/** Anchored regex with capture groups for a pattern: yyyy → (\d{4}),
 *  yy/mm/dd → (\d{2}), separators escaped, plus the group kinds in order
 *  ("y4"/"y2"/"m"/"d"). Returns null for a pattern that is not a date
 *  pattern. */
function datePatternCaptureRegex(pattern: string): { re: RegExp; kinds: string[] } | null {
  if (!isDatePatternTransform(pattern)) return null;
  let source = "";
  const kinds: string[] = [];
  let i = 0;
  while (i < pattern.length) {
    const rest = pattern.slice(i);
    if (/^yyyy/i.test(rest)) {
      source += "(\\d{4})";
      kinds.push("y4");
      i += 4;
    } else if (/^yy/i.test(rest) || /^mm/i.test(rest) || /^dd/i.test(rest)) {
      source += "(\\d{2})";
      kinds.push(/^yy/i.test(rest) ? "y2" : /^mm/i.test(rest) ? "m" : "d");
      i += 2;
    } else {
      source += /[.\\/\\-]/.test(pattern[i]) ? `\\${pattern[i]}` : pattern[i];
      i += 1;
    }
  }
  return { re: new RegExp(`^${source}$`), kinds };
}

/** Reverse of the offset render: a value formatted under `pattern` was the
 *  underlying date shifted by +offset days — parse per pattern, subtract
 *  the offset, return the underlying date as ISO "YYYY-MM-DD". null when
 *  the value does not match the pattern shape or lacks a y/m/d triple
 *  (callers leave the parsed value untouched then). */
export function unshiftDatePatternValue(value: string, pattern: string, offset: number): string | null {
  const built = datePatternCaptureRegex(pattern);
  if (!built) return null;
  const m = built.re.exec(value);
  if (!m) return null;
  let y: number | null = null;
  let mo: number | null = null;
  let d: number | null = null;
  built.kinds.forEach((kind, idx) => {
    const n = Number(m[idx + 1]);
    if (kind === "y4" && y === null) y = n;
    else if (kind === "y2" && y === null) y = 2000 + n;
    else if (kind === "m" && mo === null) mo = n;
    else if (kind === "d" && d === null) d = n;
  });
  if (y === null || mo === null || d === null) return null;
  const date = new Date(Date.UTC(y, mo - 1, d));
  date.setUTCDate(date.getUTCDate() - offset);
  return date.toISOString().slice(0, 10);
}
