// User-maintained lookup tables for label print rules (owner 2026-12-08).
// A rule's print_params may carry a reserved `lookups` block defining
// virtual fields resolved from a named label_mapping row at print time:
//
//   "lookups": { "partName": { "table": "rifeng_names" } }
//   "pratName": "[partName]"
//
// The table's key_fields declare which catalog fields build the lookup key
// (composite keys are the field values joined with "|"); a lookups entry may
// still override with an explicit single `from`. content value shapes:
// string/number (used as-is) or a flat object of strings (the lookup picks
// one entry via its optional `field`). A missing key renders BLANK — the
// same convention as the cus_item_no chain (owner decision 2026-12-08:
// never block the whole print run over one gap).
//
// Inline bracket form (owner request 2026-12-25): the engine grammar also
// accepts `[@table]` / `[@table.field]` tokens MIXED inside one expression
// — e.g. "[@CHANGDA-01-desc.customer_item_no]$E7$[qty]..." — resolved per
// row with the same batched load + key_fields join (miss → blank). The
// standalone whole-param form and the `lookups` block stay compatible.

import { sql } from "drizzle-orm";
import { queryAll, queryGet, type DbOrTx } from "./query.js";
import { labelMapping } from "./schema/index.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { CATALOG_FIELD_NAMES } from "./labelPrintMapping.js";

export const RESERVED_LOOKUPS_KEY = "lookups";

/** Engine helper names — expression tokens shaped `[name(...)]` are
 *  interpreted as helpers, never as field references, so a virtual field
 *  may not shadow them (a `lookups` entry named `slice` would be
 *  unreachable). */
const RESERVED_HELPER_FIELD_NAMES = new Set(["seq", "pipejoin", "slice"]);

/** Direct lookup expression form: a whole param expression of "@table"
 *  resolves the param straight from that label_mapping table (key from the
 *  table's key_fields). The simple path for the common one-param-one-table
 *  case — no `lookups` block / virtual field needed.
 *
 *  "@table.field" (owner 2026-12-21) additionally picks ONE entry from an
 *  object-shaped value (the table must declare value_fields and store flat
 *  object content). The bare "@table" form stays scalar-only. */
export const DIRECT_LOOKUP_RE = /^@([a-zA-Z0-9_-]{1,64})(?:\.([a-zA-Z0-9_]{1,64}))?$/;

export interface LabelLookupDef {
  table: string;
  /** Optional single-field key override; absent → the table's declared
   *  key_fields (composite values joined with "|"). */
  from?: string;
  /** Entry picker for object values. */
  field?: string;
}

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function validateLabelMappingName(name: unknown): string | null {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    return 'name must match [a-zA-Z0-9_-]{1,64} (used from print_params "lookups")';
  }
  return null;
}

/** key_fields: 1–4 catalog fields that build the lookup key. A rule's
 *  lookups entry only names the table — the engine joins on THESE fields
 *  (composite keys are the field values joined with "|"). An explicit
 *  `from` on the entry overrides for a single-field key. */
export function validateLabelMappingKeyFields(keyFields: unknown): string | null {
  if (keyFields === undefined || keyFields === null) return null;
  if (!Array.isArray(keyFields)) return "key_fields must be an array of catalog field names";
  if (keyFields.length === 0) return null;
  if (keyFields.length > 4) return "key_fields: at most 4 fields";
  const seen = new Set<string>();
  for (const f of keyFields) {
    if (typeof f !== "string" || !CATALOG_FIELD_NAMES.has(f)) {
      return `key_fields: "${String(f)}" is not a catalog field name`;
    }
    if (seen.has(f)) return `key_fields: duplicate field "${f}"`;
    seen.add(f);
  }
  return null;
}

/** value_fields (owner 2026-12-18, multi-field values): optional ordered
 *  declaration of the per-key value entry names. Rules: 1–16 fields, each a
 *  non-empty string (≤64 chars), unique, and never containing "|" (the
 *  composite key separator). Absent/null/empty = scalar mode. */
export function validateLabelMappingValueFields(valueFields: unknown): string | null {
  if (valueFields === undefined || valueFields === null) return null;
  if (!Array.isArray(valueFields)) return "value_fields must be an array of field names";
  if (valueFields.length === 0) return null;
  if (valueFields.length > 16) return "value_fields: at most 16 fields";
  const seen = new Set<string>();
  for (const f of valueFields) {
    if (typeof f !== "string" || f.trim() === "") {
      return "value_fields: field names must be non-empty strings";
    }
    if (f.includes("|")) {
      return `value_fields: "${f}" must not contain "|" (the composite key separator)`;
    }
    if (f.length > 64) return "value_fields: field names must be at most 64 characters";
    if (seen.has(f)) return `value_fields: duplicate field "${f}"`;
    seen.add(f);
  }
  return null;
}

/** A scalar string that parses as a JSON object is almost always the
 *  admin UI's flattened object value (the 2026-12-18 round-trip bug) —
 *  reject it so the corruption can never be saved. */
function isStringEncodedObject(value: string): boolean {
  const t = value.trim();
  if (!(t.startsWith("{") && t.endsWith("}"))) return false;
  try {
    const parsed = JSON.parse(t);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** content: a plain object; every value a scalar (→ string) or a flat
 *  object whose own values are all scalars (legacy multi-entry rows).
 *  When value_fields is DECLARED (multi-field mode) every value must be a
 *  flat object with non-empty keys ⊆ value_fields (at least one entry) and
 *  scalar sub-values. */
export function validateLabelMappingContent(
  content: unknown,
  valueFields?: string[] | null
): string[] {
  const declared = Array.isArray(valueFields) && valueFields.length > 0 ? valueFields : null;
  const errors: string[] = [];
  if (typeof content !== "object" || content === null || Array.isArray(content)) {
    return ["content must be an object of key → value"];
  }
  for (const [key, value] of Object.entries(content as Record<string, unknown>)) {
    if (key.trim() === "") {
      errors.push("content: empty key");
      continue;
    }
    if (value === null || value === undefined) {
      errors.push(`content.${key}: value must be a string or an object of strings`);
      continue;
    }
    if (typeof value === "object") {
      if (Array.isArray(value)) {
        errors.push(`content.${key}: arrays are not supported — use a flat object`);
        continue;
      }
      const entries = Object.entries(value as Record<string, unknown>);
      if (declared) {
        for (const [sub, subValue] of entries) {
          if (!declared.includes(sub)) {
            errors.push(`content.${key}.${sub}: not a declared value field (declared: ${declared.join(", ")})`);
            continue;
          }
          if (typeof subValue !== "string" && typeof subValue !== "number") {
            errors.push(`content.${key}.${sub}: must be a string or number`);
          } else if (String(subValue).trim() === "") {
            errors.push(`content.${key}.${sub}: must not be empty`);
          }
        }
        if (entries.length === 0) {
          errors.push(`content.${key}: multi-field value must have at least one entry`);
        }
      } else {
        for (const [sub, subValue] of entries) {
          if (typeof subValue !== "string" && typeof subValue !== "number") {
            errors.push(`content.${key}.${sub}: must be a string or number`);
          }
        }
      }
      continue;
    }
    if (declared) {
      errors.push(`content.${key}: table declares value_fields — the value must be a flat object`);
      continue;
    }
    if (typeof value !== "string" && typeof value !== "number") {
      errors.push(`content.${key}: must be a string, number, or flat object of strings`);
      continue;
    }
    if (typeof value === "string" && isStringEncodedObject(value)) {
      errors.push(`content.${key}: string-encoded object not allowed — send the object itself`);
    }
  }
  return errors;
}

/** Validate a print_params `lookups` block (save-time, D7 — a typo must
 *  never save). Virtual field names must not shadow catalog fields. */
export function validateLabelLookups(lookups: unknown): string[] {
  const errors: string[] = [];
  if (typeof lookups !== "object" || lookups === null || Array.isArray(lookups)) {
    return ["lookups must be an object of field → { table, from, field? }"];
  }
  for (const [virtual, def] of Object.entries(lookups as Record<string, unknown>)) {
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(virtual)) {
      errors.push(`lookups.${virtual}: invalid field name`);
      continue;
    }
    if (CATALOG_FIELD_NAMES.has(virtual)) {
      errors.push(`lookups.${virtual}: name collides with a catalog field`);
      continue;
    }
    if (RESERVED_HELPER_FIELD_NAMES.has(virtual)) {
      errors.push(`lookups.${virtual}: name collides with an engine helper (seq/pipejoin/slice)`);
      continue;
    }
    if (typeof def !== "object" || def === null || Array.isArray(def)) {
      errors.push(`lookups.${virtual}: must be { table, from, field? }`);
      continue;
    }
    const d = def as Record<string, unknown>;
    if (typeof d.table !== "string" || !NAME_RE.test(d.table)) {
      errors.push(`lookups.${virtual}.table: must be a mapping name ([a-zA-Z0-9_-]{1,64})`);
    }
    // `from` is OPTIONAL: absent → the engine joins on the table's declared
    // key_fields (composite keys joined with "|"); present → single-field
    // override.
    if (d.from !== undefined && (typeof d.from !== "string" || !CATALOG_FIELD_NAMES.has(d.from))) {
      errors.push(`lookups.${virtual}.from: must be a catalog field name`);
    }
    if (d.field !== undefined && typeof d.field !== "string") {
      errors.push(`lookups.${virtual}.field: must be a string`);
    }
  }
  return errors;
}

export function parseLabelLookups(printParams: unknown): Record<string, LabelLookupDef> | null {
  if (typeof printParams !== "object" || printParams === null) return null;
  const raw = (printParams as Record<string, unknown>)[RESERVED_LOOKUPS_KEY];
  if (raw === undefined || raw === null) return null;
  if (validateLabelLookups(raw).length > 0) return null;
  return raw as Record<string, LabelLookupDef>;
}

type MappingContent = Record<string, string | number | Record<string, string | number>>;

export interface LoadedLabelMapping {
  keyFields: string[] | null;
  content: MappingContent;
}

/** Batched load of the tables a print run references. Missing table →
 *  empty content (every virtual field renders blank, never a crash mid-run). */
export async function loadLabelMappingContents(
  db: DbOrTx,
  names: string[]
): Promise<Map<string, LoadedLabelMapping>> {
  const out = new Map<string, LoadedLabelMapping>();
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) return out;
  const rows = await queryAll<{ name: string; keyFields: string[] | null; content: MappingContent }>(
    db,
    sql`SELECT name, key_fields AS "keyFields", content FROM label_mapping WHERE name IN (${sql.join(unique.map((n) => sql`${n}`), sql`, `)})`
  );
  for (const r of rows) out.set(r.name, { keyFields: r.keyFields ?? null, content: r.content ?? {} });
  return out;
}

/** Resolve one virtual field value for one row. Missing key / missing
 *  sub-field / type mismatch → "" (blank-render convention). */
export function resolveLabelLookup(
  content: MappingContent | undefined,
  keyValue: string,
  field: string | undefined
): string {
  const value = content?.[keyValue];
  if (value === undefined || value === null) return "";
  if (typeof value === "object") {
    if (!field) return "";
    const sub = value[field];
    return sub === undefined || sub === null ? "" : String(sub);
  }
  return String(value);
}

// ---------------------------------------------------------------------------
// CRUD helpers (routes/admin/labelMapping.ts)
// ---------------------------------------------------------------------------

export interface LabelMappingRow {
  id: string;
  name: string;
  description: string | null;
  keyFields: string[] | null;
  valueFields: string[] | null;
  content: MappingContent;
  createdDate: Date;
  lastUpdateDate: Date;
}

const ROW_SELECT = sql`SELECT id, name, description, key_fields AS "keyFields",
        value_fields AS "valueFields",
        content, created_date AS "createdDate", last_update_date AS "lastUpdateDate"
        FROM label_mapping`;

export async function listLabelMappings(db: DbOrTx): Promise<LabelMappingRow[]> {
  return queryAll<LabelMappingRow>(db, sql`${ROW_SELECT} ORDER BY name ASC`);
}

export async function getLabelMappingByName(db: DbOrTx, name: string): Promise<LabelMappingRow | null> {
  return (
    (await queryGet<LabelMappingRow>(db, sql`${ROW_SELECT} WHERE name = ${name}`)) ?? null
  );
}

export async function createLabelMapping(
  db: DbOrTx,
  input: {
    name: string;
    description?: string | null;
    keyFields?: string[] | null;
    valueFields?: string[] | null;
    content: unknown;
  }
): Promise<LabelMappingRow> {
  const row = {
    id: newId(),
    name: input.name,
    description: input.description ?? null,
    keyFields: input.keyFields ?? null,
    valueFields: input.valueFields ?? null,
    content: input.content as MappingContent,
    createdDate: now(),
    lastUpdateDate: now(),
  };
  await db.insert(labelMapping).values(row);
  return row;
}

export async function updateLabelMapping(
  db: DbOrTx,
  id: string,
  input: {
    description?: string | null;
    keyFields?: string[] | null;
    valueFields?: string[] | null;
    content?: unknown;
  }
): Promise<void> {
  await db
    .update(labelMapping)
    .set({
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.keyFields !== undefined ? { keyFields: input.keyFields } : {}),
      ...(input.valueFields !== undefined ? { valueFields: input.valueFields } : {}),
      ...(input.content !== undefined ? { content: input.content as MappingContent } : {}),
      lastUpdateDate: now(),
    })
    .where(sql`${labelMapping.id} = ${id}`);
}
