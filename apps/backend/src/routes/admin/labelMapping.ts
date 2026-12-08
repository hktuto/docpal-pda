// Admin CRUD for user-maintained label lookup tables (label_mapping,
// owner 2026-12-08). Mounted at /label-mapping under the admin route.
// The content shape is validated on every write (flat object; values are
// scalars or flat objects of scalars) so a rule can never point at junk.

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import { db } from "../../db.js";
import {
  createLabelMapping,
  getLabelMappingByName,
  listLabelMappings,
  updateLabelMapping,
  validateLabelMappingContent,
  validateLabelMappingFields,
  validateLabelMappingKeyField,
  validateLabelMappingName,
} from "../../db/labelMapping.js";

export const adminLabelMappingRoute = new Hono();

adminLabelMappingRoute.get("/", async (c) => c.json({ mappings: await listLabelMappings(db) }));

adminLabelMappingRoute.get("/:name", async (c) => {
  const row = await getLabelMappingByName(db, c.req.param("name"));
  if (!row) throw new HTTPException(404, { message: "label_mapping_not_found" });
  return c.json(row);
});

/** Shared write validation: name (create only), keyField, fields, content.
 *  Content is validated against the mapping's OWN fields declaration (the
 *  PUT body may change fields and content together — validate the merged
 *  shape). Throws 400 with the joined error list. */
async function validateMappingWrite(
  body: Record<string, unknown>,
  opts: { existingFields?: string[] | null; requireName: boolean }
): Promise<{
  name?: string;
  description: string | null | undefined;
  keyField: string | null | undefined;
  fields: string[] | null | undefined;
  content: unknown;
}> {
  const errors: string[] = [];
  const { name, description, keyField, fields, content } = body;
  if (opts.requireName) {
    const nameError = validateLabelMappingName(name);
    if (nameError) errors.push(nameError);
  }
  const keyError = validateLabelMappingKeyField(keyField);
  if (keyError) errors.push(keyError);
  const fieldsError = validateLabelMappingFields(fields);
  if (fieldsError) errors.push(fieldsError);
  const mergedFields = (fields !== undefined ? fields : opts.existingFields) as string[] | null | undefined;
  if (content !== undefined) {
    errors.push(...validateLabelMappingContent(content, mergedFields ?? null));
  }
  if (errors.length > 0) {
    throw new HTTPException(400, { message: `label_mapping_invalid: ${errors.join("; ")}` });
  }
  return {
    ...(opts.requireName ? { name: (name as string).trim() } : {}),
    // Omitted description stays untouched; explicit null clears it.
    description: typeof description === "string" ? description : description === null ? null : undefined,
    // Omitted keyField/fields stay untouched (only content saves flow
    // through PUT in the detail page).
    keyField:
      keyField === undefined ? undefined : typeof keyField === "string" && keyField !== "" ? keyField : null,
    fields: fields === undefined ? undefined : Array.isArray(fields) ? (fields as string[]) : null,
    content,
  };
}

adminLabelMappingRoute.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null) {
    throw new HTTPException(400, { message: "invalid body" });
  }
  if ((body as Record<string, unknown>).content === undefined) {
    throw new HTTPException(400, { message: "label_mapping_invalid: content is required" });
  }
  const parsed = await validateMappingWrite(body as Record<string, unknown>, { requireName: true });
  const existing = await getLabelMappingByName(db, parsed.name!);
  if (existing) throw new HTTPException(409, { message: "label_mapping_name_exists" });
  const row = await createLabelMapping(db, { ...parsed, name: parsed.name! });
  return c.json(row, 201);
});

adminLabelMappingRoute.put("/:name", async (c) => {
  const row = await getLabelMappingByName(db, c.req.param("name"));
  if (!row) throw new HTTPException(404, { message: "label_mapping_not_found" });
  const body = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null) {
    throw new HTTPException(400, { message: "invalid body" });
  }
  const parsed = await validateMappingWrite(body as Record<string, unknown>, {
    existingFields: row.fields,
    requireName: false,
  });
  await updateLabelMapping(db, row.id, parsed);
  const updated = await getLabelMappingByName(db, row.name);
  return c.json(updated);
});

adminLabelMappingRoute.delete("/:name", async (c) => {
  const row = await getLabelMappingByName(db, c.req.param("name"));
  if (!row) throw new HTTPException(404, { message: "label_mapping_not_found" });
  await db.execute(sql`DELETE FROM label_mapping WHERE id = ${row.id}`);
  return c.body(null, 204);
});
