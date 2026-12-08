// User-maintained lookup tables for label print rules (owner 2026-12-08).
// A rule's print_params may carry a reserved `lookups` block defining
// virtual fields resolved from a named label_mapping row at print time:
//
//   "lookups": { "partName": { "table": "rifeng_names", "from": "wcl_item_no" } }
//   "pratName": "[partName]"
//
// content value shapes: string/number (used as-is) or a flat object of
// strings (the lookup picks one entry via its optional `field`). A missing
// key renders BLANK — the same convention as the cus_item_no chain (owner
// decision 2026-12-08: never block the whole print run over one gap).

import { sql } from "drizzle-orm";
import { queryAll, queryGet, type DbOrTx } from "./query.js";
import { labelMapping } from "./schema/index.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { CATALOG_FIELD_NAMES } from "./labelPrintMapping.js";

export const RESERVED_LOOKUPS_KEY = "lookups";

export interface LabelLookupDef {
  table: string;
  from: string;
  /** Required when the content value is an object — which entry to use. */
  field?: string;
}

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function validateLabelMappingName(name: unknown): string | null {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    return 'name must match [a-zA-Z0-9_-]{1,64} (used from print_params "lookups")';
  }
  return null;
}

/** content: a plain object; every value a scalar (→ string) or a flat
 *  object whose own values are all scalars. */
export function validateLabelMappingContent(content: unknown): string[] {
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
      for (const [sub, subValue] of Object.entries(value as Record<string, unknown>)) {
        if (typeof subValue !== "string" && typeof subValue !== "number") {
          errors.push(`content.${key}.${sub}: must be a string or number`);
        }
      }
    } else if (typeof value !== "string" && typeof value !== "number") {
      errors.push(`content.${key}: must be a string, number, or flat object of strings`);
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
    if (typeof def !== "object" || def === null || Array.isArray(def)) {
      errors.push(`lookups.${virtual}: must be { table, from, field? }`);
      continue;
    }
    const d = def as Record<string, unknown>;
    if (typeof d.table !== "string" || !NAME_RE.test(d.table)) {
      errors.push(`lookups.${virtual}.table: must be a mapping name ([a-zA-Z0-9_-]{1,64})`);
    }
    if (typeof d.from !== "string" || !CATALOG_FIELD_NAMES.has(d.from)) {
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

/** Batched load of the tables a print run references. Missing table →
 *  empty content (every virtual field renders blank, never a crash mid-run). */
export async function loadLabelMappingContents(
  db: DbOrTx,
  names: string[]
): Promise<Map<string, MappingContent>> {
  const out = new Map<string, MappingContent>();
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) return out;
  const rows = await queryAll<{ name: string; content: MappingContent }>(
    db,
    sql`SELECT name, content FROM label_mapping WHERE name IN (${sql.join(unique.map((n) => sql`${n}`), sql`, `)})`
  );
  for (const r of rows) out.set(r.name, r.content ?? {});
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
  content: MappingContent;
  createdDate: Date;
  lastUpdateDate: Date;
}

export async function listLabelMappings(db: DbOrTx): Promise<LabelMappingRow[]> {
  return queryAll<LabelMappingRow>(
    db,
    sql`SELECT id, name, description, content, created_date AS "createdDate", last_update_date AS "lastUpdateDate"
        FROM label_mapping ORDER BY name ASC`
  );
}

export async function getLabelMappingByName(db: DbOrTx, name: string): Promise<LabelMappingRow | null> {
  return (
    (await queryGet<LabelMappingRow>(
      db,
      sql`SELECT id, name, description, content, created_date AS "createdDate", last_update_date AS "lastUpdateDate"
        FROM label_mapping WHERE name = ${name}`
    )) ?? null
  );
}

export async function createLabelMapping(
  db: DbOrTx,
  input: { name: string; description?: string | null; content: unknown }
): Promise<LabelMappingRow> {
  const row = {
    id: newId(),
    name: input.name,
    description: input.description ?? null,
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
  input: { description?: string | null; content?: unknown }
): Promise<void> {
  await db
    .update(labelMapping)
    .set({
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.content !== undefined ? { content: input.content as MappingContent } : {}),
      lastUpdateDate: now(),
    })
    .where(sql`${labelMapping.id} = ${id}`);
}
