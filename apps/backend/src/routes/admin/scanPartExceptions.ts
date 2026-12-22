import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { db } from "../../db.js";
import { actorFrom } from "../../auth/middleware.js";
import {
  createScanPartException,
  listScanPartExceptions,
  updateScanPartException,
} from "../../db/scanPartExceptions.js";

// ---------------------------------------------------------------------------
// Scan part exceptions (scan_part_exceptions — owner decision 2026-12-22):
// manual "source key → target wcl_item_no" mappings for scans that match no
// parts-master row. Purely manual CRUD — the scan flows only READ/increment.
// ---------------------------------------------------------------------------

export const adminScanPartExceptionsRoute = new Hono();

async function readJson(c: Context): Promise<Record<string, unknown>> {
  try {
    return await c.req.json<Record<string, unknown>>();
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

function requireActor(c: Context): string {
  const actor = actorFrom(c);
  if (!actor?.id) throw new HTTPException(400, { message: "actor_not_found" });
  return actor.id;
}

adminScanPartExceptionsRoute.get("/", async (c) => {
  const q = c.req.query("q");
  const activeRaw = c.req.query("active");
  const sortRaw = c.req.query("sort");
  const page = Number(c.req.query("page") ?? "1") || 1;
  const pageSize = Number(c.req.query("pageSize") ?? "50") || 50;
  const result = await listScanPartExceptions(db, {
    q,
    active: activeRaw === "true" ? true : activeRaw === "false" ? false : null,
    sort: sortRaw === "use_count" ? "use_count" : "created_date",
    page,
    pageSize,
  });
  return c.json(result);
});

adminScanPartExceptionsRoute.post("/", async (c) => {
  const actorId = requireActor(c);
  const b = await readJson(c);
  try {
    const row = await createScanPartException(db, {
      keyType: b.keyType,
      sourceKey: b.sourceKey,
      targetKey: b.targetKey,
      brand: b.brand,
      note: b.note,
      actorId,
    });
    return c.json(row, 201);
  } catch (e) {
    // The partial unique index collapses a second ACTIVE mapping for the
    // same source key — surface it as a clear conflict (the exception map
    // must resolve each scan identity to exactly one target).
    const code = (e as { code?: string; cause?: { code?: string } })?.code
      ?? (e as { cause?: { code?: string } })?.cause?.code;
    if (code === "23505") {
      throw new HTTPException(409, { message: "source_key_conflict" });
    }
    throw e;
  }
});

adminScanPartExceptionsRoute.patch("/:id", async (c) => {
  const actorId = requireActor(c);
  const b = await readJson(c);
  try {
    const row = await updateScanPartException(db, c.req.param("id"), {
      active: b.active,
      note: b.note,
      brand: b.brand,
      targetKey: b.targetKey,
      actorId,
    });
    return c.json(row);
  } catch (e) {
    if (e instanceof HTTPException) throw e;
    const code = (e as { code?: string; cause?: { code?: string } })?.code
      ?? (e as { cause?: { code?: string } })?.cause?.code;
    if (code === "23505") {
      throw new HTTPException(409, { message: "source_key_conflict" });
    }
    throw e;
  }
});
