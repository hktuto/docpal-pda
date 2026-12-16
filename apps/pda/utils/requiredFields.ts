import type { SupplierQrcodeTemplate } from "~/services/types";

/**
 * Per-brand REQUIRED batch fields from the GET /scan-templates list (spec
 * 2026-12-17-brand-required-fields-design.md): the client-side queue
 * pre-gate for picking / ad-hoc put-away. Takes the template list directly
 * (kept vue-free so the plain vitest runtime can import this module — the
 * caller fetches the cached list via getCachedSupplierQrTemplates). The
 * server's structured 409 missing_required_fields stays the authority —
 * this only lets the PDA prompt before a commit.
 */
export function requiredFieldsForBrands(
  templates: readonly SupplierQrcodeTemplate[],
  brands: readonly (string | null | undefined)[]
): string[] {
  const present = [...new Set(brands.filter((b): b is string => !!b && b.trim() !== ""))];
  if (present.length === 0) return [];
  const out = new Set<string>();
  for (const template of templates) {
    if (!template.requiredFields?.length) continue;
    for (const brand of template.brands ?? []) {
      if (present.includes(brand)) {
        for (const field of template.requiredFields) out.add(field);
      }
    }
  }
  return [...out];
}

/** The required fields whose effective value (scanned ?? source) is empty. */
export function missingRequiredFields(
  required: readonly string[],
  effective: { dateCode?: string | null; coo?: string | null; cow?: string | null; lotCode?: string | null }
): string[] {
  const byField: Record<string, string | null | undefined> = {
    date_code: effective.dateCode,
    coo: effective.coo,
    cow: effective.cow,
    lot_code: effective.lotCode,
  };
  return required.filter((f) => {
    const v = byField[f];
    return v === null || v === undefined || String(v).trim() === "";
  });
}

/** The structured 409's requiredFields array (ApiError), [] otherwise — the
 *  server gate is the authority for manual paths. */
export function missingFieldsFromError(err: unknown): string[] {
  const fields = (err as { body?: { message?: string; requiredFields?: unknown } }).body;
  if (fields?.message === "missing_required_fields" && Array.isArray(fields.requiredFields)) {
    return fields.requiredFields as string[];
  }
  return [];
}
