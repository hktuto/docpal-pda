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
  validateLabelMappingName,
} from "../../db/labelMapping.js";

export const adminLabelMappingRoute = new Hono();

adminLabelMappingRoute.get("/", async (c) => c.json({ mappings: await listLabelMappings(db) }));

adminLabelMappingRoute.get("/:name", async (c) => {
  const row = await getLabelMappingByName(db, c.req.param("name"));
  if (!row) throw new HTTPException(404, { message: "label_mapping_not_found" });
  return c.json(row);
});

adminLabelMappingRoute.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null) {
    throw new HTTPException(400, { message: "invalid body" });
  }
  const { name, description, content } = body as Record<string, unknown>;
  const errors: string[] = [];
  const nameError = validateLabelMappingName(name);
  if (nameError) errors.push(nameError);
  if (content === undefined) {
    errors.push("content is required");
  } else {
    errors.push(...validateLabelMappingContent(content));
  }
  if (errors.length > 0) {
    throw new HTTPException(400, { message: `label_mapping_invalid: ${errors.join("; ")}` });
  }
  const existing = await getLabelMappingByName(db, name as string);
  if (existing) throw new HTTPException(409, { message: "label_mapping_name_exists" });
  const row = await createLabelMapping(db, {
    name: name as string,
    description: typeof description === "string" ? description : null,
    content,
  });
  return c.json(row, 201);
});

adminLabelMappingRoute.put("/:name", async (c) => {
  const row = await getLabelMappingByName(db, c.req.param("name"));
  if (!row) throw new HTTPException(404, { message: "label_mapping_not_found" });
  const body = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null) {
    throw new HTTPException(400, { message: "invalid body" });
  }
  const { description, content } = body as Record<string, unknown>;
  const errors: string[] = [];
  if (content !== undefined) errors.push(...validateLabelMappingContent(content));
  if (errors.length > 0) {
    throw new HTTPException(400, { message: `label_mapping_invalid: ${errors.join("; ")}` });
  }
  await updateLabelMapping(db, row.id, {
    ...(description !== undefined ? { description: typeof description === "string" ? description : null } : {}),
    ...(content !== undefined ? { content } : {}),
  });
  // Bump the row's denormalized timestamps through the same query shape the
  // list endpoint returns (the update above already touched last_update_date).
  const updated = await getLabelMappingByName(db, row.name);
  return c.json(updated);
});

adminLabelMappingRoute.delete("/:name", async (c) => {
  const row = await getLabelMappingByName(db, c.req.param("name"));
  if (!row) throw new HTTPException(404, { message: "label_mapping_not_found" });
  await db.execute(sql`DELETE FROM label_mapping WHERE id = ${row.id}`);
  return c.body(null, 204);
});
