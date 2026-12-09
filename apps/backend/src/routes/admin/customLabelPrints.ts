import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { db } from "../../db.js";
import { actorFrom } from "../../auth/middleware.js";
import {
  createCustomLabelPrint,
  deleteCustomLabelPrint,
  getCustomLabelPrint,
  listCustomLabelPrints,
  OrderAlreadyPrintedError,
  resolveCustomLabelPrint,
  type CustomLabelPrintPayload,
} from "../../db/customLabelPrints.js";

// Custom Print Label print archive (owner 2026-12-09): the admin page
// resolves a batch BEFORE reserving serials (same hash → reuse the archived
// payload; order_no overlap → 409 with the blocking record), then archives
// the built payload before the first print job. The history page reprints /
// downloads / deletes records (delete releases the order_no lock).
export const adminCustomLabelPrintsRoute = new Hono();

function reqStringArray(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((v) => typeof v !== "string" || v.trim() === "")
  ) {
    throw new HTTPException(400, { message: `invalid_payload: ${field} must be a non-empty string array` });
  }
  return value as string[];
}

function reqPayload(value: unknown): CustomLabelPrintPayload {
  if (
    typeof value !== "object" ||
    value === null ||
    !Array.isArray((value as CustomLabelPrintPayload).smalllabel) ||
    !Array.isArray((value as CustomLabelPrintPayload).boxLabels)
  ) {
    throw new HTTPException(400, { message: "invalid_payload: payload must be {smalllabel[], boxLabels[]}" });
  }
  return value as CustomLabelPrintPayload;
}

function reqInt(value: unknown, field: string, min: number): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < min) {
    throw new HTTPException(400, { message: `invalid_payload: ${field} must be an integer ≥ ${min}` });
  }
  return n;
}

// GET /admin/custom-label-prints — history list (no payload column).
adminCustomLabelPrintsRoute.get("/", async (c) => {
  return c.json(await listCustomLabelPrints(db));
});

// POST /admin/custom-label-prints/resolve — {orderNos, contentHash} →
// {mode: reuse|conflict|new, record?}. Called before serial reservation.
adminCustomLabelPrintsRoute.post("/resolve", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    throw new HTTPException(400, { message: "invalid_payload: JSON body required" });
  }
  const orderNos = reqStringArray(body.orderNos, "orderNos");
  if (typeof body.contentHash !== "string" || body.contentHash.trim() === "") {
    throw new HTTPException(400, { message: "invalid_payload: contentHash string required" });
  }
  return c.json(await resolveCustomLabelPrint(db, orderNos, body.contentHash));
});

// POST /admin/custom-label-prints — archive a built payload. 201 created,
// 200 reuse (same content hash — the caller prints the returned record's
// payload), 409 order_already_printed {record} — delete the old record first.
adminCustomLabelPrintsRoute.post("/", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    throw new HTTPException(400, { message: "invalid_payload: JSON body required" });
  }
  const orderNos = reqStringArray(body.orderNos, "orderNos");
  if (typeof body.contentHash !== "string" || body.contentHash.trim() === "") {
    throw new HTTPException(400, { message: "invalid_payload: contentHash string required" });
  }
  const payload = reqPayload(body.payload);
  const serialStart = reqInt(body.serialStart, "serialStart", 0);
  const labelCount = reqInt(body.labelCount, "labelCount", 0);
  const filename = typeof body.filename === "string" && body.filename.trim() !== "" ? body.filename : null;
  const createdBy = actorFrom(c).username;
  try {
    const res = await createCustomLabelPrint(
      db,
      { orderNos, contentHash: body.contentHash, filename, payload, serialStart, labelCount },
      createdBy
    );
    return c.json(res, res.mode === "created" ? 201 : 200);
  } catch (e) {
    if (e instanceof OrderAlreadyPrintedError) {
      return c.json({ error: "order_already_printed", record: e.record }, 409);
    }
    throw e;
  }
});

// GET /admin/custom-label-prints/:id — full record incl. payload (reprint).
adminCustomLabelPrintsRoute.get("/:id", async (c) => {
  const record = await getCustomLabelPrint(db, c.req.param("id"));
  if (!record) throw new HTTPException(404, { message: "not_found: custom label print record" });
  return c.json(record);
});

// DELETE /admin/custom-label-prints/:id — releases the order_no lock so the
// next upload of those orders reserves fresh serials.
adminCustomLabelPrintsRoute.delete("/:id", async (c) => {
  const ok = await deleteCustomLabelPrint(db, c.req.param("id"));
  if (!ok) throw new HTTPException(404, { message: "not_found: custom label print record" });
  return c.json({ ok: true });
});
