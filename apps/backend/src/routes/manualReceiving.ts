// 手動收貨 shared session routes (owner 2026-12-08). Mounted at
// /manual-receiving under the authenticated app routes — every PDA operator
// joins the single open session and scans into it concurrently (session row
// lock + scan_revision + SSE, see db/manualReceivingSession.ts).

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { db } from "../db.js";
import { actorFrom } from "../auth/middleware.js";
import {
  addManualSessionItem,
  addManualSessionOrder,
  renameManualSessionOrder,
  cancelManualReceivingSession,
  completeManualReceivingSession,
  ensureManualReceivingSession,
  getOpenManualReceivingSession,
  removeManualSessionItem,
  removeManualSessionOrder,
  updateManualSessionItem,
} from "../db/manualReceivingSession.js";

export const manualReceivingRoute = new Hono();

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null) throw new HTTPException(400, { message: "invalid_payload" });
  return body as Record<string, unknown>;
}

function optRevision(v: unknown): number | undefined {
  return v === undefined || v === null ? undefined : Number(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

// The open session with full state (null = none — the page offers to start one).
manualReceivingRoute.get("/current", async (c) => {
  return c.json({ session: await getOpenManualReceivingSession(db) });
});

// Join-or-create the open session.
manualReceivingRoute.post("/sessions", async (c) => {
  return c.json({ session: await ensureManualReceivingSession(db, { id: actorFrom(c).id }) }, 201);
});

manualReceivingRoute.post("/sessions/:id/orders", async (c) => {
  const body = await readJson(c);
  const session = await addManualSessionOrder(db, {
    sessionId: c.req.param("id"),
    orderNo: String(body.orderNo ?? ""),
    actor: { id: actorFrom(c).id },
    expectedRevision: optRevision(body.expectedRevision),
  });
  return c.json({ session }, 201);
});

manualReceivingRoute.patch("/sessions/:id/orders/:orderId", async (c) => {
  const body = await readJson(c);
  const session = await renameManualSessionOrder(db, {
    sessionId: c.req.param("id"),
    orderId: c.req.param("orderId"),
    orderNo: String(body.orderNo ?? ""),
    actor: { id: actorFrom(c).id },
    expectedRevision: optRevision(body.expectedRevision),
  });
  return c.json({ session });
});

manualReceivingRoute.delete("/sessions/:id/orders/:orderId", async (c) => {
  const session = await removeManualSessionOrder(db, {
    sessionId: c.req.param("id"),
    orderId: c.req.param("orderId"),
    actor: { id: actorFrom(c).id },
    expectedRevision: optRevision(c.req.query("expectedRevision")),
  });
  return c.json({ session });
});

manualReceivingRoute.post("/sessions/:id/items", async (c) => {
  const body = await readJson(c);
  const qty = Number(body.qty);
  const session = await addManualSessionItem(db, {
    sessionId: c.req.param("id"),
    item: {
      orderId: String(body.orderId ?? ""),
      partNo: String(body.partNo ?? ""),
      wclItemNo: str(body.wclItemNo),
      brand: str(body.brand),
      supplierCode: str(body.supplierCode),
      qty,
      dateCode: str(body.dateCode),
      lotCode: str(body.lotCode),
      coo: str(body.coo),
      cow: str(body.cow),
      raw: str(body.raw),
      serialNo: str(body.serialNo),
    },
    actor: { id: actorFrom(c).id },
    expectedRevision: optRevision(body.expectedRevision),
  });
  return c.json({ session }, 201);
});

manualReceivingRoute.patch("/sessions/:id/items/:itemId", async (c) => {
  const body = await readJson(c);
  const patch: Record<string, unknown> = {};
  for (const key of ["partNo", "wclItemNo", "dateCode", "lotCode", "coo", "cow"] as const) {
    if (body[key] !== undefined) patch[key] = body[key];
  }
  if (body.qty !== undefined) patch.qty = Number(body.qty);
  const session = await updateManualSessionItem(db, {
    sessionId: c.req.param("id"),
    itemId: c.req.param("itemId"),
    patch,
    actor: { id: actorFrom(c).id },
    expectedRevision: optRevision(body.expectedRevision),
  });
  return c.json({ session });
});

manualReceivingRoute.delete("/sessions/:id/items/:itemId", async (c) => {
  const session = await removeManualSessionItem(db, {
    sessionId: c.req.param("id"),
    itemId: c.req.param("itemId"),
    actor: { id: actorFrom(c).id },
    expectedRevision: optRevision(c.req.query("expectedRevision")),
  });
  return c.json({ session });
});

manualReceivingRoute.post("/sessions/:id/complete", async (c) => {
  const body = await readJson(c).catch(() => ({}) as Record<string, unknown>);
  const actor = actorFrom(c);
  const result = await completeManualReceivingSession(db, {
    sessionId: c.req.param("id"),
    actor: { id: actor.id, username: actor.username },
    expectedRevision: optRevision(body.expectedRevision),
  });
  return c.json(result);
});

manualReceivingRoute.post("/sessions/:id/cancel", async (c) => {
  const body = await readJson(c).catch(() => ({}) as Record<string, unknown>);
  const session = await cancelManualReceivingSession(db, {
    sessionId: c.req.param("id"),
    actor: { id: actorFrom(c).id },
    expectedRevision: optRevision(body.expectedRevision),
  });
  return c.json({ session });
});
