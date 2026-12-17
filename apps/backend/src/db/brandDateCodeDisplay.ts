// ---------------------------------------------------------------------------
// Per-brand date-code DISPLAY rendering for backend-generated reports
// (2026-12-19): the admin/pda screens render canonical YYWW lot codes through
// the per-brand display chain (useDateCodeFormat → toBrandDateCode — spec
// 2026-11-24-brand-datecode-display-design.md); the backend excel exports
// (picking list, shipper, put-away records) are printed for the same
// warehouse staff, so they follow the SAME chain instead of printing the raw
// canonical value.
//
// Lives outside db/dateCode.ts because it reads the runtime config
// (config.ts) — dateCode.ts must stay import-cycle-free (config imports it).
// ---------------------------------------------------------------------------

import { dateCodeBrandFormats, dateCodeFormat, dateCodeWeekConvention } from "../config.js";
import { toBrandDateCode } from "./dateCode.js";

/** Canonical YYWW → the display string for a part's brand: the brand's
 *  dateCodeBrandFormats override (brand_config / flow config) when set, else
 *  the warehouse-wide dateCodeFormat; the week convention renders inside
 *  toBrandDateCode for the week-shaped formats. Non-4-digit / invalid codes
 *  pass through unchanged (same policy as the client chain). When the
 *  conversion changed the value, toBrandDateCode appends the canonical
 *  code — `converted(canonical)`, e.g. "1126(2648)" — matching the admin/PDA
 *  UI (2026-12-18 owner request). */
export function brandDateCodeDisplay(
  code: string | null | undefined,
  brand: string | null | undefined
): string | null {
  if (!code) return code ?? null;
  const formats = dateCodeBrandFormats();
  const format = (brand && formats[brand]) || dateCodeFormat();
  return toBrandDateCode(code, format, { convention: dateCodeWeekConvention() });
}
