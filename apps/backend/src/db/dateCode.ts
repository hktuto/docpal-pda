// ---------------------------------------------------------------------------
// Date codes. Canonical stored format is YYWW (2-digit ISO year + 2-digit ISO
// week, e.g. "2637" = week 37 of 2026) everywhere downstream of receiving;
// plain lexicographic order on a canonical code IS chronological. The
// receiving flow (receiving_orders / receiving_invoice_items + supplier-label
// scan decode output) stays in the label format — "wwyy" (default, e.g. HK /
// KOA) or "yyww" per the flow config dateCodeFormat — and converts at the
// boundaries via toCanonicalDateCode / toLabelDateCode (spec
// docs/superpowers/specs/2026-10-22-datecode-format-config-design.md).
// Mirrored by apps/admin/utils/dateCode.ts and apps/pda/utils/dateCode.ts.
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
export const WEEK_CONVENTIONS: readonly WeekConvention[] = ["iso", "sunday"];

/** Comparable rank (fullYear * 100 + week) for a canonical YYWW code; null
 *  when invalid. The 2-digit year is windowed: 2000+YY, minus 100 when that
 *  lands more than a year in the future (date codes are never from the future —
 *  "9637" is 1996, not 2096). */
export function dateCodeRank(code: string | null | undefined, ref: Date = new Date()): number | null {
  if (!code || !/^\d{4}$/.test(code)) return null;
  const week = Number(code.slice(2, 4));
  if (week < 1 || week > 53) return null;
  let fullYear = 2000 + Number(code.slice(0, 2));
  if (fullYear > ref.getUTCFullYear() + 1) fullYear -= 100;
  return fullYear * 100 + week;
}

/** ISO-8601 week of a UTC instant as a canonical YYWW code. */
export function dateToDateCode(date: Date): string {
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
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
 *  identity). Applied at in boundaries (label scans, lot creation). Null-safe;
 *  non-4-digit codes pass through unchanged. */
export function toCanonicalDateCode(code: string | null | undefined, format: DateCodeFormat): string | null {
  return format === "wwyy" ? swapDateCode(code) : (code ?? null);
}

/** Whether a canonical YYWW code is a plausible production week: week 01–53,
 *  the windowed 2-digit year is 2015 or later (older codes are almost
 *  certainly a different on-label convention — same policy as the PDA's
 *  parseDateCode, mirrored by apps/pda/utils/dateCode.ts), and a week 53 only
 *  when the year actually has one. The windowing makes the plausible year
 *  range the 2-digit codes "15"–"27" (2015–2027, future-windowed back to
 *  19xx < 2015). */
export function isPlausibleCanonicalDateCode(code: string | null | undefined, ref: Date = new Date()): boolean {
  if (!code || !/^\d{4}$/.test(code)) return false;
  const week = Number(code.slice(2, 4));
  if (week < 1 || week > 53) return false;
  let fullYear = 2000 + Number(code.slice(0, 2));
  if (fullYear > ref.getUTCFullYear() + 1) fullYear -= 100;
  if (fullYear < 2015) return false;
  if (week < 53) return true;
  // Week 53 exists only when its Thursday stays inside the windowed year.
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7);
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  return thursday.getUTCFullYear() === fullYear;
}

// ---------------------------------------------------------------------------
// Week-convention rendering (spec 2026-12-02-datecode-week-convention-design).
// Render-only: a canonical ISO YYWW is converted to the customer-facing
// Sunday convention at out boundaries; storage and compares stay ISO.
// ---------------------------------------------------------------------------

/** Optional render context for the out boundaries. `convention` defaults to
 *  "iso" (current behaviour). `exactDate` ("YYYY-MM-DD" or Date) is the
 *  day-precision production date recovered from the lot code when the brand
 *  codec carries one (e.g. KOA month-counter + day) — it wins over the
 *  week-anchor conversion, which loses the Sunday-vs-rest distinction. */
export interface DateCodeRender {
  convention?: WeekConvention;
  exactDate?: string | Date | null;
}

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
 *  windowing as dateCodeRank). */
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
 *  toCanonicalDateCode). Applied at out boundaries (label printing). The
 *  week convention converts first, then the format pair-swap — so under
 *  "sunday" + "wwyy" a customer label renders the Sunday week in WWYY
 *  shape. Null-safe; non-4-digit codes pass through unchanged. */
export function toLabelDateCode(
  code: string | null | undefined,
  format: DateCodeFormat,
  render?: DateCodeRender
): string | null {
  const conv = toWeekConventionDateCode(code, render);
  return format === "wwyy" ? swapDateCode(conv) : conv;
}

/** Rank of the YYWW code exactly `years` before ref — the stock-search
 *  outdated threshold. */
export function outdatedThresholdRank(years: number, ref: Date = new Date()): number {
  const d = new Date(Date.UTC(ref.getUTCFullYear() - years, ref.getUTCMonth(), ref.getUTCDate()));
  return dateCodeRank(dateToDateCode(d))!;
}

/** True when `rank` (dateCodeRank of a code) is valid and below the outdated
 *  threshold rank; null ranks never flag. */
export function isOutdatedRank(rank: number | null, thresholdRank: number): boolean {
  return rank !== null && rank < thresholdRank;
}

/** Rank of the YYWW code exactly `months` before ref — the per-supplier
 *  outdated threshold (a scanned code ranking below it is outdated). */
export function outdatedThresholdRankMonths(months: number, ref: Date = new Date()): number {
  const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() - months, ref.getUTCDate()));
  return dateCodeRank(dateToDateCode(d))!;
}

// ---------------------------------------------------------------------------
// Per-brand display formats (spec 2026-11-24-brand-datecode-display-design.md):
// some suppliers print production dates in YYMM on the physical label (NCC,
// e.g.) — the per-brand override renders the canonical code in that shape so
// screens / printed reports match the reel. Display-only and lossy (a month
// spans 4–5 weeks; the exact day is not recoverable) — compares and storage
// stay canonical YYWW. Mirrored by apps/admin/utils/dateCode.ts and
// apps/pda/utils/dateCode.ts. Consumed by the excel-export display reports
// (export/picking-list, export/shipper, putawayRecords) through
// brandDateCodeDisplay (src/db/brandDateCodeDisplay.ts).
// ---------------------------------------------------------------------------

/** Display date-code formats: the warehouse-wide values plus the
 *  display-only month/day forms resolved per brand. Mirrored by config.ts
 *  (kept there too — config re-exports it for its own validation). */
export type BrandDateCodeFormat = DateCodeFormat | "yymm" | "yymmdd" | "mmyy";
export const BRAND_DATE_CODE_FORMATS: readonly BrandDateCodeFormat[] = ["wwyy", "yyww", "yymm", "yymmdd", "mmyy"];

/** The Thursday of a canonical YYWW code's ISO week (UTC) — the fixed point
 *  for the lossy month/day renders. Null when the code is not a valid YYWW
 *  (same windowing as dateCodeRank). Mirrors yywwToDate in
 *  apps/admin/utils/dateCode.ts. */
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
 *  e.g. 2026-11 → 1126) and ignore the convention. Null-safe; invalid codes
 *  pass through unchanged. Mirrors toBrandDateCode in apps/admin/utils and
 *  apps/pda/utils dateCode.ts. Pure conversion — the parenthetical display
 *  lives in toBrandDateCodeDisplay below. */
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
 *  or a coincidental equality) a single value stands. The backend display
 *  exports (picking list / shipper, via brandDateCodeDisplay) follow the
 *  UI; the put-away records export renders single-value instead, and label
 *  printing / verify derive stay unparenthesized (toLabelDateCode /
 *  toWeekConventionDateCode directly). */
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
