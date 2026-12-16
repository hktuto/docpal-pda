// Brand required_fields (spec docs/superpowers/specs/2026-12-17-brand-required-fields-design.md):
// per-brand REQUIRED batch fields — scans that would land an empty effective
// value for any listed field are rejected with 409 missing_required_fields and
// the PDA prompts for the values. The enum is locked to the four batch fields
// (owner 2026-12-17); null / empty array on brand_config.required_fields = no
// enforcement (current behavior).

/** The locked enum — maps 1:1 to the parseQrRaw named groups (dateCode/coo/
 *  cow/lotCode) and the batch columns (date_code/coo/cow/lot_code). */
export type RequiredField = "date_code" | "coo" | "cow" | "lot_code";

export const REQUIRED_FIELD_VALUES = ["date_code", "coo", "cow", "lot_code"] as const satisfies readonly RequiredField[];

/** Validate a candidate required_fields array (admin CRUD body): must be an
 *  array of enum members without duplicates. Returns null when invalid —
 *  callers turn that into a 400. */
export function parseRequiredFields(raw: unknown): RequiredField[] | null {
  if (!Array.isArray(raw) || raw.length > REQUIRED_FIELD_VALUES.length) return null;
  const seen = new Set<unknown>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !REQUIRED_FIELD_VALUES.includes(entry as RequiredField)) return null;
    if (seen.has(entry)) return null;
    seen.add(entry);
  }
  return raw as RequiredField[];
}

/** Batch-field key → effective-value lookup shared by the enforce points
 *  (added in PR-2); kept here so the enum and its value shape stay together. */
export interface BatchFieldValues {
  dateCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  lotCode?: string | null;
}
