// Brand required_fields (spec docs/superpowers/specs/2026-12-17-brand-required-fields-design.md):
// per-brand REQUIRED batch fields — scans that would land an empty effective
// value for any listed field are rejected with 409 missing_required_fields and
// the PDA prompts for the values. The enum is locked to the four batch fields
// (owner 2026-12-17); null / empty array on brand_config.required_fields = no
// enforcement (current behavior).
//
// The effective value = scan-provided ?? label parse ?? declaration, the same
// fallback chain each flow's write already uses — a declaration that already
// carries the value is not "missing" (no false block). Brand resolution is per
// matched/credited item's parts-master brand; an unknown brand / missing
// brand_config row / empty setting means no enforcement.

import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "./query.js";
import { queryAll, queryGet } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";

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

/** Batch-field key → effective-value lookup shared by the enforce points. */
export interface BatchFieldValues {
  dateCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  lotCode?: string | null;
}

/** The required fields whose effective value is empty (undefined, or a string
 *  that trims to ""). `dateCode` is judged AFTER canonicalization — callers
 *  canonicalize first (a value that fails toCanonicalDateCode arrives null). */
export function missingRequiredFields(
  required: readonly RequiredField[],
  effective: BatchFieldValues
): RequiredField[] {
  const empty = (v: string | null | undefined): boolean =>
    v === null || v === undefined || v.trim() === "";
  const byField: Record<RequiredField, string | null | undefined> = {
    date_code: effective.dateCode,
    coo: effective.coo,
    cow: effective.cow,
    lot_code: effective.lotCode,
  };
  return required.filter((f) => empty(byField[f]));
}

/** Structured 409 (same JSON-Response shape as receiving.ts matchConflict):
 *  body {message: "missing_required_fields", requiredFields, ...extras} — the
 *  PDA opens the supplement dialog and re-submits with explicit values. */
export function requiredFieldsConflict(
  missing: RequiredField[],
  extras?: Record<string, unknown>
): HTTPException {
  return new HTTPException(409, {
    res: new Response(
      JSON.stringify({
        message: "missing_required_fields",
        requiredFields: missing,
        ...(extras ?? {}),
      }),
      { status: 409, headers: { "Content-Type": "application/json" } }
    ),
  });
}

/** The required_fields setting for a list of brands (union — one query for
 *  multi-brand scans). Unknown brands / missing brand_config rows / NULL or
 *  empty arrays contribute nothing (= no enforcement). */
export async function requiredFieldsForBrands(
  tx: DbOrTx,
  brands: readonly (string | null | undefined)[]
): Promise<RequiredField[]> {
  const present = [...new Set(brands.filter((b): b is string => !!b && b.trim() !== ""))];
  if (present.length === 0) return [];
  const rows = await queryAll<{ requiredFields: string[] | null }>(
    tx,
    sql`SELECT bc.required_fields AS "requiredFields"
        FROM brand_config bc
        WHERE bc.brand IN (${sql.join(
          present.map((b) => sql`${b}`),
          sql`, `
        )})`
  );
  const out = new Set<RequiredField>();
  for (const row of rows) {
    for (const f of row.requiredFields ?? []) {
      if (REQUIRED_FIELD_VALUES.includes(f as RequiredField)) out.add(f as RequiredField);
    }
  }
  return [...out];
}

/** The required_fields for one part key (picking flows: picking_items.part_no
 *  is a wcl_item_no on HK rows and the MPN on VMI rows — both are matched,
 *  the wcl match wins, same key condition as checkPartScanOutdated). [] when
 *  the part / brand / setting is unknown. */
export async function requiredFieldsForPart(tx: DbOrTx, partKey: string): Promise<RequiredField[]> {
  if (!partKey.trim()) return [];
  const row = await queryGet<{ brand: string | null }>(
    tx,
    sql`SELECT pm.brand AS brand FROM ${partsMasterByWcl} pm
        WHERE pm.wcl_item_no = ${partKey} OR pm.part_no = ${partKey}
        ORDER BY (pm.wcl_item_no = ${partKey}) DESC, pm.wcl_item_no
        LIMIT 1`
  );
  return requiredFieldsForBrands(tx, [row?.brand]);
}
