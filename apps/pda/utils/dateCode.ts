// ---------------------------------------------------------------------------
// Date codes. Canonical stored format downstream of receiving is YYWW
// (2-digit ISO year + 2-digit ISO week, e.g. "2637" = week 37 of 2026);
// plain lexicographic order on a canonical code IS chronological. The
// receiving flow (upstream receiving data + supplier-label scan decode
// output) stays in the label format — "wwyy" (default, e.g. HK / KOA) or
// "yyww" per the flow config dateCodeFormat — and converts at the boundaries
// via toCanonicalDateCode / toLabelDateCode (spec
// docs/superpowers/specs/2026-10-22-datecode-format-config-design.md).
// Mirrors apps/backend/src/db/dateCode.ts.
// ---------------------------------------------------------------------------

/** Label/upstream (receiving enclave) date-code format; canonical storage is
 *  always YYWW. */
export type DateCodeFormat = "wwyy" | "yyww";

/** Week conventions for date-code RENDERING (spec
 *  docs/superpowers/specs/2026-12-02-datecode-week-convention-design.md).
 *  "iso" = ISO-8601 Monday-start (the storage convention, default);
 *  "sunday" = Sunday-start with Jan 1 always in week 1 — a customer-facing
 *  render convention only: storage, comparisons and supplier decode stay ISO. */
export type WeekConvention = "iso" | "sunday";

/** Optional render context for the out boundaries. `convention` defaults to
 *  "iso" (current behaviour). `exactDate` ("YYYY-MM-DD" or Date) is the
 *  day-precision production date recovered from the lot code when the brand
 *  codec carries one (e.g. KOA month-counter + day, served as
 *  lot.dateCodeExact) — it wins over the week-anchor conversion, which loses
 *  the Sunday-vs-rest distinction. */
export interface DateCodeRender {
  convention?: WeekConvention;
  exactDate?: string | Date | null;
}

/** ISO-8601 week of a calendar date as a canonical YYWW code. Operates on
 *  the date's LOCAL calendar day (getFullYear/getMonth/getDate) — callers
 *  hand us local midnights from date pickers and `new Date()`, and reading
 *  UTC parts made HK (UTC+8) resolve a local Monday to the previous week
 *  (audit 2026-11-03 #6). */
export function dateToDateCode(date: Date): string {
  const thursday = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = (thursday.getUTCDay() + 6) % 7; // Monday = 0
  thursday.setUTCDate(thursday.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const firstDay = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDay + 3);
  const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 24 * 3600 * 1000));
  return `${String(thursday.getUTCFullYear() % 100).padStart(2, "0")}${String(week).padStart(2, "0")}`;
}

/** Guarded WWYY↔YYWW pair swap ("3726" ↔ "2637"). Returns the input unchanged
 *  when it is not a 4-digit string; null-safe. */
export function swapDateCode(code: string | null | undefined): string | null {
  if (!code || !/^\d{4}$/.test(code)) return code ?? null;
  return `${code.slice(2, 4)}${code.slice(0, 2)}`;
}

/** Enclave/label format → canonical YYWW ("wwyy" → pair swap, "yyww" →
 *  identity). Applied right after label-scan decode, before scanned codes are
 *  compared against canonical lots/packages. Null-safe; non-4-digit codes pass
 *  through unchanged. */
export function toCanonicalDateCode(code: string | null | undefined, format: DateCodeFormat): string | null {
  return format === "wwyy" ? swapDateCode(code) : (code ?? null);
}

// ---------------------------------------------------------------------------
// Week-convention rendering (spec 2026-12-02-datecode-week-convention-design).
// Render-only: a canonical ISO YYWW is converted to the customer-facing
// Sunday convention at out boundaries; storage and compares stay ISO.
// Mirrored by apps/backend/src/db/dateCode.ts and apps/admin/utils/dateCode.ts.
// ---------------------------------------------------------------------------

/** Sunday-convention YYWW of a UTC calendar date: Jan 1 always in week 1
 *  (running to the first Saturday), every following Sunday opens a new week,
 *  week-year = the calendar year. Week 54 is possible (a leap year starting
 *  on Saturday ends on a 1-day week 54) — render-only, never parsed back
 *  into canonical storage. */
function sundayDateCodeOf(date: Date): string {
  const y = date.getUTCFullYear();
  const dayOfYear = Math.floor((date.getTime() - Date.UTC(y, 0, 1)) / 86400000) + 1;
  const jan1Weekday = new Date(Date.UTC(y, 0, 1)).getUTCDay(); // 0 = Sunday
  const week = 1 + Math.floor((dayOfYear - 1 + jan1Weekday) / 7);
  return `${String(y % 100).padStart(2, "0")}${String(week).padStart(2, "0")}`;
}

/** Parse an exact-date input ("YYYY-MM-DD" or Date) to a UTC midnight; null
 *  when absent or invalid. */
function parseExactDate(exact: string | Date | null | undefined): Date | null {
  if (exact instanceof Date) return Number.isNaN(exact.getTime()) ? null : exact;
  if (!exact) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(exact);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? d : null;
}

/** Monday (UTC midnight) of a canonical YYWW code's ISO week — the
 *  week-to-week conversion anchor: both conventions agree on the Mon–Sat
 *  block, so a non-Sunday production renders exactly. Null for invalid
 *  codes or a week 53 that does not exist in the windowed year (same
 *  windowing as yywwToDate). */
function canonicalMonday(code: string, ref: Date = new Date()): Date | null {
  if (!/^\d{4}$/.test(code)) return null;
  const week = Number(code.slice(2, 4));
  if (week < 1 || week > 53) return null;
  let fullYear = 2000 + Number(code.slice(0, 2));
  if (fullYear > ref.getUTCFullYear() + 1) fullYear -= 100;
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
  // A week-53 that does not exist in this year rolls its Thursday past
  // Jan 4 of next year — reject so the render never shows a January misread.
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  if (thursday.getUTCFullYear() !== fullYear) return null;
  return monday;
}

/** Canonical ISO YYWW → the render convention's YYWW. The exact date wins
 *  when present; otherwise the Monday anchor. Convention absent/"iso" and
 *  non-4-digit codes pass through unchanged (null-safe). */
export function toWeekConventionDateCode(code: string | null | undefined, render?: DateCodeRender): string | null {
  if (!code || !/^\d{4}$/.test(code)) return code ?? null;
  if (!render || render.convention !== "sunday") return code;
  const exact = parseExactDate(render.exactDate);
  if (exact) return sundayDateCodeOf(exact);
  const monday = canonicalMonday(code);
  return monday ? sundayDateCodeOf(monday) : code;
}

/** Canonical YYWW → enclave/label format (the inverse of
 *  toCanonicalDateCode). Applied where a system-generated canonical code is
 *  posted to a backend boundary that expects the label format. The week
 *  convention converts first, then the format pair-swap — so under "sunday"
 *  + "wwyy" a customer label renders the Sunday week in WWYY shape.
 *  Null-safe; non-4-digit codes pass through unchanged. */
export function toLabelDateCode(
  code: string | null | undefined,
  format: DateCodeFormat,
  render?: DateCodeRender
): string | null {
  const conv = toWeekConventionDateCode(code, render);
  return format === "wwyy" ? swapDateCode(conv) : conv;
}

// ---------------------------------------------------------------------------
// Per-brand display formats (spec 2026-11-24-brand-datecode-display-design.md):
// some suppliers print production dates in YYMM on the physical label (NCC,
// e.g.) — the per-brand override renders the canonical code in that shape so
// the screen matches the reel. Display-only and lossy (a month spans 4–5
// weeks; the exact day is not recoverable) — compares and storage stay
// canonical YYWW. Mirrored by apps/admin/utils/dateCode.ts.
// ---------------------------------------------------------------------------

/** Display date-code formats: the warehouse-wide values plus the
 *  display-only month/day forms resolved per brand. */
export type BrandDateCodeFormat = DateCodeFormat | "yymm" | "yymmdd" | "mmyy";
export const BRAND_DATE_CODE_FORMATS: readonly BrandDateCodeFormat[] = ["wwyy", "yyww", "yymm", "yymmdd", "mmyy"];

/** The Thursday of a canonical YYWW code's ISO week (UTC) — the inverse of
 *  dateToDateCode and the fixed point for the lossy month/day renders.
 *  Null when the code is not a valid YYWW (same windowing as dateCodeRank). */
function yywwToDate(code: string | null | undefined, ref: Date = new Date()): Date | null {
  if (!code || !/^\d{4}$/.test(code)) return null;
  const week = Number(code.slice(2, 4));
  if (week < 1 || week > 53) return null;
  let fullYear = 2000 + Number(code.slice(0, 2));
  if (fullYear > ref.getUTCFullYear() + 1) fullYear -= 100;
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7; // Monday = 0
  const thursday = new Date(jan4);
  thursday.setUTCDate(jan4.getUTCDate() - jan4Day + 3 + (week - 1) * 7);
  // A week-53 that does not exist in this year rolls past Jan 4 of next year —
  // reject so the render never shows a January misread.
  if (thursday.getUTCFullYear() !== fullYear) return null;
  return thursday;
}

/** Canonical YYWW → a display format. "wwyy"/"yyww" behave like
 *  toLabelDateCode (including the week convention); "yymm"/"mmyy"/"yymmdd"
 *  render the week's Thursday month/date (lossy — see above) through the
 *  SAME week→date helper (yymm = YYMM, mmyy = the month-first MMYY shape,
 *  e.g. 2026-11 → 1126) and ignore the convention (they render calendar
 *  dates, not weeks). Null-safe; invalid codes pass through unchanged.
 *  Pure conversion — the parenthetical display lives in
 *  toBrandDateCodeDisplay below. */
export function toBrandDateCode(
  code: string | null | undefined,
  format: BrandDateCodeFormat,
  render?: DateCodeRender
): string | null {
  if (format === "yymm" || format === "yymmdd" || format === "mmyy") {
    const d = yywwToDate(code);
    if (!d) return code ?? null;
    const yymmdd = `${String(d.getUTCFullYear() % 100).padStart(2, "0")}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
    if (format === "mmyy") return `${yymmdd.slice(2, 4)}${yymmdd.slice(0, 2)}`;
    return format === "yymm" ? yymmdd.slice(0, 4) : yymmdd;
  }
  return toLabelDateCode(code, format, render);
}

/** Parenthetical brand display (2026-12-18 owner rule 1): the outer value is
 *  the brand's render; the parenthesized inner value is the SAME canonical
 *  rendered in the warehouse default format — e.g. brand mmyy + default
 *  wwyy, canonical 2648 → "1126(4826)" (NOT the raw canonical). When the
 *  brand render equals the default render (no brand override, same format,
 *  or a coincidental equality) a single value stands. Display-only — label
 *  printing and verify derive stay unparenthesized (they use
 *  toLabelDateCode / toWeekConventionDateCode directly). */
export function toBrandDateCodeDisplay(
  code: string | null | undefined,
  brandFormat: BrandDateCodeFormat,
  defaultFormat: BrandDateCodeFormat,
  render?: DateCodeRender
): string | null {
  const out = toBrandDateCode(code, brandFormat, render);
  if (brandFormat === defaultFormat) return out;
  const def = toBrandDateCode(code, defaultFormat, render);
  return out !== null && out !== def ? `${out}(${def})` : out;
}

export type DateCodeComparison = "equal" | "earlier" | "later" | null;

/** Parse a strict 4-digit canonical YYWW code (year = first pair, week =
 *  second pair; week 01–53). Two-digit years map to 2000+, but years before
 *  2015 are rejected as implausible: values like "0326" are almost certainly
 *  a different on-label convention (e.g. WWYY), and comparing across formats
 *  would order them nonsense — treat as unparseable so the caller SKIPS the
 *  check instead of mis-rejecting. */
export function parseDateCode(value: string | null | undefined): { year: number; week: number } | null {
  const v = (value ?? "").trim();
  if (!/^\d{4}$/.test(v)) return null;
  const year = 2000 + Number(v.slice(0, 2));
  const week = Number(v.slice(2, 4));
  if (week < 1 || week > 53 || year < 2015) return null;
  return { year, week };
}

/**
 * Compare two canonical YYWW date codes, year first then week. Returns null
 * when either side is not a valid YYWW code — callers treat that as "cannot
 * compare, do not reject" so an unknown label format never blocks a scan.
 */
export function compareDateCodes(scanned: string | null | undefined, target: string | null | undefined): DateCodeComparison {
  const a = parseDateCode(scanned);
  const b = parseDateCode(target);
  if (!a || !b) return null;
  if (a.year !== b.year) return a.year < b.year ? "earlier" : "later";
  if (a.week !== b.week) return a.week < b.week ? "earlier" : "later";
  return "equal";
}

/** Calendar date → the flow's label-format date code (calendar-picker path,
 *  e.g. the ad-hoc put-away date-code dialog). ISO-8601 week of the LOCAL
 *  calendar day (via dateToDateCode), then canonical → label for the flow's
 *  dateCodeFormat — the posted value matches scanned label codes (the commit
 *  endpoint canonicalizes server-side). */
export function labelDateCodeFromDate(date: Date, format: DateCodeFormat): string {
  return toLabelDateCode(dateToDateCode(date), format) as string;
}

/** Hand-typed date-code quick entry (ManualEntryModal, TransferEntryDialog,
 *  manual-receiving item edit): a complete YYYYMMDD input converts to the
 *  flow's label-format date code — the same shape a scanned label decode
 *  produces, so the backend's label-format boundary treats it identically.
 *  Statuses:
 *  - "pass" — not a complete 8-digit date: the raw input stands (4-digit
 *    week codes and other label formats are still valid entries);
 *  - "invalid" — 8 digits but not a real calendar date (e.g. 20261332):
 *    callers show an explicit error instead of committing the raw input;
 *  - "converted" — real date: code is labelDateCodeFromDate(date, format). */
export type YmdQuickEntryResult =
  | { status: "pass" }
  | { status: "invalid" }
  | { status: "converted"; code: string };

export function ymdQuickEntryDateCode(raw: string, format: DateCodeFormat): YmdQuickEntryResult {
  const value = raw.trim();
  if (!/^\d{8}$/.test(value)) return { status: "pass" };
  const date = parseYmdInput(value);
  if (!date) return { status: "invalid" };
  return { status: "converted", code: labelDateCodeFromDate(date, format) };
}

/** Whether a canonical YYWW code is a plausible production week: week 01–53,
 *  the windowed 2-digit year is 2015 or later (older codes are almost
 *  certainly a different on-label convention — same rule as parseDateCode),
 *  and a week 53 only when the year actually has one. */
export function isPlausibleCanonicalDateCode(code: string | null | undefined, ref: Date = new Date()): boolean {
  if (!code || !/^\d{4}$/.test(code)) return false;
  const week = Number(code.slice(2, 4));
  if (week < 1 || week > 53) return false;
  let fullYear = 2000 + Number(code.slice(0, 2));
  if (fullYear > ref.getFullYear() + 1) fullYear -= 100;
  if (fullYear < 2015) return false;
  if (week < 53) return true;
  // Week 53 exists only when the year's week-1 Monday + 52 weeks still lands
  // inside the same ISO year (the Thursday stays in the windowed year).
  const jan4 = new Date(fullYear, 0, 4);
  const monday = new Date(jan4);
  monday.setDate(jan4.getDate() - ((jan4.getDay() + 6) % 7) + (week - 1) * 7);
  const thursday = new Date(monday);
  thursday.setDate(monday.getDate() + 3);
  return thursday.getFullYear() === fullYear;
}

/** Hand-typed 4-digit date-code validation (ManualEntryModal,
 *  TransferEntryDialog, manual-receiving item edit, ad-hoc put-away staged
 *  inputs — never scan-fed fields): a complete 4-digit code is read in the
 *  flow's label format (wwyy: first pair week, second pair year; yyww:
 *  canonical) and must be a plausible week code — the operator keys what the
 *  LABEL says, so the reading direction follows the display setting, not the
 *  canonical storage shape. Everything else (shorter inputs while typing,
 *  8-digit YYYYMMDD handled by ymdQuickEntryDateCode, odd label shapes) keeps
 *  the ymdQuickEntryDateCode behavior. Statuses match YmdQuickEntryResult so
 *  call sites can reuse the same error handling. */
export function typedDateCodeStatus(raw: string, format: DateCodeFormat): YmdQuickEntryResult {
  const quick = ymdQuickEntryDateCode(raw, format);
  if (quick.status !== "pass") return quick;
  const value = raw.trim();
  if (!/^\d{4}$/.test(value)) return quick;
  const canonical = toCanonicalDateCode(value, format) ?? "";
  return isPlausibleCanonicalDateCode(canonical) ? quick : { status: "invalid" };
}

/** YYYYMMDD quick-input parsing for the date-code calendar dialog. Returns
 *  the LOCAL Date for a complete, real calendar date, or null for anything
 *  else (incomplete input, non-digits, impossible month/day like 20261332).
 *  Strict round-trip check — new Date() would silently roll 20260231 over
 *  into March. */
export function parseYmdInput(raw: string): Date | null {
  if (!/^\d{8}$/.test(raw)) return null;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(4, 6));
  const day = Number(raw.slice(6, 8));
  if (month < 1 || month > 12 || day < 1) return null;
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}
