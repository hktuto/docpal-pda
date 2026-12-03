import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { db } from "../db.js";
import {
  acquireWorkLock,
  releaseWorkLock,
} from "../db/picking.js";
import {
  confirmPackComplete,
  createPackBox,
  deletePackBox,
  getPackOrderDetail,
  listPackOrders,
  listShippingBoxes,
  movePackage,
  movePackScan,
  printCartonLabel,
  removePackScan,
  scanPack,
  boxPerItem,
  type ScanIdentity,
} from "../db/pack.js";
import { actorFrom, visibilityUsername } from "../auth/middleware.js";
import { getUserScope } from "../db/user-scope.js";

export const packRoute = new Hono();

async function readJson<T>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

// Derived pack queue: pick-finished, label-clear orders with remaining pack
// work; `?search=` + `?limit=`/`?offset=` page server-side.
packRoute.get("/pack-orders", async (c) => {
  const limit = Number(c.req.query("limit"));
  const offset = Number(c.req.query("offset"));
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  return c.json(
    await listPackOrders(db, {
      search: c.req.query("search"),
      limit: Number.isNaN(limit) ? undefined : limit,
      offset: Number.isNaN(offset) ? undefined : offset,
      scope,
      username: visibilityUsername(c),
    }),
    200
  );
});

// Order header + pick-truth groups + boxes with contents.
packRoute.get("/pack-orders/:id", async (c) => {
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  return c.json(await getPackOrderDetail(db, c.req.param("id"), { scope, username: visibilityUsername(c) }), 200);
});

// Pack work-lock: same mechanism/expiry as picking, but accepting
// pick-finished orders (the pack page is per order).
packRoute.post("/pack-orders/:id/lock", async (c) => {
  const lock = await acquireWorkLock(db, {
    orderId: c.req.param("id"),
    actorId: actorFrom(c).id,
    openStatuses: ["picking_finished"],
  });
  return c.json(lock, 200);
});

packRoute.delete("/pack-orders/:id/lock", async (c) => {
  await releaseWorkLock(db, { orderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json({ ok: true }, 200);
});

// The pack scan: { raw, boxId, identity (client POST /scan/decode result),
// qty?, newBox? } — the server matches against pick truth, credits
// rescanned_qty and writes shipping_box_id atomically (one tx; 409s per the
// spec's rejection list). newBox = box-per-item mode: a fresh box is created
// for THIS scan inside the same tx (boxId must be absent then).
packRoute.post("/pack-orders/:orderId/scan", async (c) => {
  const body = await readJson<{ raw?: string; boxId?: string; newBox?: boolean; identity?: ScanIdentity; qty?: number }>(c);
  const raw = body.raw?.trim();
  if (!raw) throw new HTTPException(400, { message: "raw_required" });
  if (!body.boxId && !body.newBox) throw new HTTPException(400, { message: "box_id_required" });
  const result = await scanPack(db, {
    orderId: c.req.param("orderId"),
    raw,
    boxId: body.boxId,
    newBox: body.newBox === true,
    identity: body.identity,
    qty: body.qty,
    actorId: actorFrom(c).id,
  });
  return c.json(result, 200);
});

// Unshipped boxes with ≥1 package — the pack-page box switcher.
packRoute.get("/shipping-boxes", async (c) => {
  return c.json({ boxes: await listShippingBoxes(db) }, 200);
});

// Create an empty box (creator = the pack order).
packRoute.post("/shipping-boxes", async (c) => {
  const body = await readJson<{ orderId?: string }>(c);
  if (!body.orderId) throw new HTTPException(400, { message: "order_id_required" });
  const box = await createPackBox(db, { orderId: body.orderId, actorId: actorFrom(c).id });
  return c.json(box, 201);
});

// Delete an empty, unshipped box.
packRoute.delete("/shipping-boxes/:id", async (c) => {
  await deletePackBox(db, { boxId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json({ ok: true }, 200);
});

// Correction path: move a package between boxes / out of a box (boxId null).
packRoute.post("/packages/:id/move", async (c) => {
  const body = await readJson<{ boxId?: string | null }>(c);
  if (!("boxId" in body)) throw new HTTPException(400, { message: "box_id_required" });
  await movePackage(db, { packageId: c.req.param("id"), boxId: body.boxId ?? null, actorId: actorFrom(c).id });
  return c.json({ ok: true }, 200);
});

// Operator-confirmed completion: every picked unit packed → stamp + release.
packRoute.post("/pack-orders/:id/complete", async (c) => {
  const result = await confirmPackComplete(db, { orderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json(result, 200);
});

// Box per item: one new box per selected pack scan of this order, one
// transaction ({ scanIds: [...]} → { items: [{ scanId, packageId, boxId }] }).
packRoute.post("/pack-orders/:id/box-per-item", async (c) => {
  const body = await readJson<{ scanIds?: string[] }>(c);
  if (!Array.isArray(body.scanIds) || body.scanIds.length === 0) {
    throw new HTTPException(400, { message: "scan_ids_required" });
  }
  const result = await boxPerItem(db, {
    orderId: c.req.param("id"),
    scanIds: body.scanIds,
    actorId: actorFrom(c).id,
  });
  return c.json(result, 200);
});

// Move one pack scan to another box (the box-card contents are scan rows).
packRoute.post("/pack-scans/:id/move", async (c) => {
  const body = await readJson<{ boxId?: string }>(c);
  if (!body.boxId) throw new HTTPException(400, { message: "box_id_required" });
  await movePackScan(db, { scanId: c.req.param("id"), boxId: body.boxId, actorId: actorFrom(c).id });
  return c.json({ ok: true }, 200);
});

// Remove one pack scan (frees the credit + the raw for a re-scan).
packRoute.delete("/pack-scans/:id", async (c) => {
  await removePackScan(db, { scanId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json({ ok: true }, 200);
});

// Per-box outer (carton) label: active carton rule of the box's creator
// order, param rows filtered to this box; reprints allowed.
packRoute.post("/shipping-boxes/:id/print-carton", async (c) => {
  const body = await readJson<{ ruleId?: string; serviceId?: string; deviceKey?: string }>(c);
  if (!body.ruleId) throw new HTTPException(400, { message: "rule_id_required" });
  if (Boolean(body.serviceId) !== Boolean(body.deviceKey)) {
    throw new HTTPException(400, { message: "printer_incomplete" });
  }
  const result = await printCartonLabel(db, {
    boxId: c.req.param("id"),
    ruleId: body.ruleId,
    actorId: actorFrom(c).id,
    printer: body.serviceId ? { serviceId: body.serviceId, deviceKey: body.deviceKey! } : undefined,
  });
  return c.json(result, 200);
});
