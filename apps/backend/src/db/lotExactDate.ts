// ---------------------------------------------------------------------------
// Day-precision production date recovered from the lot code (spec
// docs/superpowers/specs/2026-12-02-datecode-week-convention-design.md).
// Some brands carry a full calendar date in the lot code: KOA's month
// counter + day-of-month, NCC's 13-digit lot YMMDD prefix, COPAL/NIDEC's
// serial YMMDD prefix. The Sunday week-convention render uses this exact
// date when it resolves — the week-anchor fallback cannot see that an ISO
// week's Sunday opens a new Sunday-convention week. Null when the brand has
// no resolver or the lot code does not parse; callers fall back to the
// Monday anchor.
// ---------------------------------------------------------------------------

import { resolveKoaLotDate, resolveYmmddDate, type DateCodePeriod } from "../decode/codecs.js";

/** Exact production date ("YYYY-MM-DD", local calendar) for a lot, or null
 *  when the brand carries no day precision or the lot code does not parse.
 *  `periods` are the date_code_counter_periods rows KOA resolution needs. */
export function lotExactDate(
  brand: string | null | undefined,
  lotCode: string | null | undefined,
  periods: DateCodePeriod[],
  ref: Date = new Date()
): string | null {
  if (!brand || !lotCode) return null;
  const b = brand.trim().toUpperCase();
  let d: Date | undefined;
  if (b === "KOA") {
    d = resolveKoaLotDate(lotCode, periods, ref)?.date;
  } else if (b === "NCC") {
    d = /^\d{13}$/.test(lotCode) ? resolveYmmddDate(lotCode.slice(0, 5), ref) : undefined;
  } else if (b === "COPAL" || b === "NIDEC") {
    d = resolveYmmddDate(lotCode.slice(0, 5), ref);
  }
  if (!d) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
