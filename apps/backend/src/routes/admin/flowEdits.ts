import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { db } from "../../db.js";
import { queryGet } from "../../db/query.js";
import { sql } from "drizzle-orm";
import { updatePickingDeliveryDate, updatePickingOrderFields, updatePickingPackageFields, updateReceivingDeliveryDate, updateReceivingItemFields, updateInventoryLotFields, type PickingPackageField } from "../../db/adminedits.js";
import { overridePickingOrderStatus, resetPickingOrderProgress } from "../../db/picking.js";
import { overrideReceivingOrderStatus } from "../../db/receiving.js";
import { allocateForReceivingOrder, awaitAllocationTask } from "../../db/allocate.js";
import { commitShelfExchange } from "../../db/shelfExchange.js";
import { moveLotShelf } from "../../db/adminShelfMove.js";
import { deleteStockFromLots, type DeleteStockItemInput } from "../../db/adminStockDelete.js";
import { actorFrom } from "../../auth/middleware.js";

// Thin routes over db/adminedits.ts — admin console edits to flow data.

async function readJson(c: Context): Promise<Record<string, unknown>> {
  try {
    return await c.req.json<Record<string, unknown>>();
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

export const adminFlowEditsRoute = new Hono();

// Change the picking order's delivery date (TOC 4.2), ship-to text, and/or
// ship-from location pair (orgId + subInventoryCode, set together; both null
// clears the pair). `null` clears a field; absent keys stay unchanged.
adminFlowEditsRoute.patch("/picking-orders/:id", async (c) => {
  const body = await readJson(c);
  const orderId = c.req.param("id");
  const actorId = actorFrom(c).id;
  const hasDate = "deliveryDate" in body;
  const hasShipTo = "shipTo" in body;
  const hasLocation = "orgId" in body || "subInventoryCode" in body;
  if (!hasDate && !hasShipTo && !hasLocation)
    throw new HTTPException(400, { message: "at least one of deliveryDate, shipTo, orgId/subInventoryCode is required" });
  let result: Record<string, unknown> = { id: orderId };
  if (hasDate) {
    const v = body.deliveryDate;
    if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: "deliveryDate must be YYYY-MM-DD" });
    result = await updatePickingDeliveryDate(db, {
      orderId,
      deliveryDate: v === null || (v as string).trim() === "" ? null : (v as string).trim(),
      actorId,
    });
  }
  if (hasShipTo || hasLocation) {
    const fields: { orderId: string; shipTo?: string | null; orgId?: number | null; subInventoryCode?: string | null; actorId: string | null } = { orderId, actorId };
    if (hasShipTo) {
      const v = body.shipTo;
      if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: "shipTo must be a string" });
      fields.shipTo = v === null || (v as string).trim() === "" ? null : (v as string).trim();
    }
    if ("orgId" in body) {
      const v = body.orgId;
      if (v !== null && !Number.isInteger(v)) throw new HTTPException(400, { message: "orgId must be an integer" });
      fields.orgId = v as number | null;
    }
    if ("subInventoryCode" in body) {
      const v = body.subInventoryCode;
      if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: "subInventoryCode must be a string" });
      fields.subInventoryCode = v === null || (v as string).trim() === "" ? null : (v as string).trim();
    }
    result = { ...result, ...(await updatePickingOrderFields(db, fields)) };
  }
  return c.json(result, 200);
});

// Edit a picked package's scanned batch fields (picking finished-view scan
// edit, spec docs/superpowers/specs/2026-12-01-picking-finished-scan-edit-design.md):
// `null`/"" clears the scanned field (falls back to the source snapshot);
// absent keys stay unchanged; the client posts the date code already
// canonicalized to YYWW. 409 picking_order_not_editable / box_already_shipped
// once the goods are out the door.
adminFlowEditsRoute.patch("/picking-packages/:id", async (c) => {
  const body = await readJson(c);
  const packageId = c.req.param("id");
  const actorId = actorFrom(c).id;
  const known: PickingPackageField[] = ["dateCode", "lotCode", "coo", "cow"];
  const fields: Partial<Record<PickingPackageField, string | null>> = {};
  for (const k of known) {
    if (!(k in body)) continue;
    const v = body[k];
    if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: `${k} must be a string` });
    fields[k] = v === null || (v as string).trim() === "" ? null : (v as string).trim();
  }
  if (Object.keys(fields).length === 0)
    throw new HTTPException(400, { message: "at least one of dateCode, lotCode, coo, cow is required" });
  return c.json(await updatePickingPackageFields(db, { packageId, fields, actorId }), 200);
});

// Override a picking order's status (spec
// docs/superpowers/specs/2026-09-17-admin-picking-status-override-design.md).
// Body { status, reason? } — any of
// pending/allocated/skip/picking/issue/picking_finished/shipped,
// no transition guards; a live PDA work lock is force-cleared. 400
// invalid_status, 404 picking_order_not_found. No-op (changed: false) when
// the status already matches. No recompute is scheduled: closing releases the
// order's own allocations inside the tx, and reopening stays unallocated
// until the admin runs the manual Re-allocate (POST
// /admin/picking-orders/:id/reallocate) — a global allocateAll after every
// status flip made routine overrides painfully slow.
adminFlowEditsRoute.patch("/picking-orders/:id/status", async (c) => {
  const body = await readJson(c);
  const v = body.status;
  if (typeof v !== "string") throw new HTTPException(400, { message: "status must be a string" });
  const reason = body.reason;
  if (reason !== undefined && reason !== null && typeof reason !== "string")
    throw new HTTPException(400, { message: "reason must be a string" });
  const result = await overridePickingOrderStatus(db, {
    orderId: c.req.param("id"),
    status: v.trim(),
    reason: typeof reason === "string" ? reason : null,
    actorId: actorFrom(c).id,
  });
  return c.json(result, 200);
});

// "Reset order" on the picking detail (spec
// docs/superpowers/specs/2026-11-07-admin-order-reset-design.md): remove ALL
// picked/boxed progress (packages reversed like a scan removal — source qty,
// allocation, reverse PICK ledger rows; boxes deleted) and return the order
// to 'pending', KEEPING allocations. 404 picking_order_not_found, 409
// picking_order_shipped.
adminFlowEditsRoute.post("/picking-orders/:id/reset", async (c) => {
  const result = await resetPickingOrderProgress(db, {
    orderId: c.req.param("id"),
    actorId: actorFrom(c).id,
  });
  return c.json(result, 200);
});

// Override a receiving order's status. Body { status, reason? } — any of
// pending/provisional_received/in_hand/clear, no transition guards; a status
// stamp only (items, ledger rows and allocations untouched). Entering
// in_hand stamps arrived_at/arrived_by; moving back to
// pending/provisional_received clears them. 400 invalid_status, 404
// receiving_order_not_found. No-op (changed: false) when the status already
// matches. On change the recompute runs SCOPED to the order's part keys
// (allocateForReceivingOrder — a status flip only adds/removes sources for
// those parts, and the scoped core carries the perfect-match pre-pass); on
// scoped failure the demand stays stale until the next Re-allocate.
adminFlowEditsRoute.patch("/receiving-orders/:id/status", async (c) => {
  const body = await readJson(c);
  const v = body.status;
  if (typeof v !== "string") throw new HTTPException(400, { message: "status must be a string" });
  const reason = body.reason;
  if (reason !== undefined && reason !== null && typeof reason !== "string")
    throw new HTTPException(400, { message: "reason must be a string" });
  const result = await overrideReceivingOrderStatus(db, {
    orderId: c.req.param("id"),
    status: v.trim(),
    reason: typeof reason === "string" ? reason : null,
    actorId: actorFrom(c).id,
  });
  if (result.changed) {
    try {
      await awaitAllocationTask(db, "receiving status override", (runnerDb) =>
        allocateForReceivingOrder(runnerDb, c.req.param("id"))
      );
    } catch (err) {
      console.error("scoped allocation after receiving status override failed; demand stays stale until the next Re-allocate", err);
    }
  }
  return c.json(result, 200);
});

// Change the receiving order's delivery date. `null` clears it.
adminFlowEditsRoute.patch("/receiving-orders/:id", async (c) => {
  const body = await readJson(c);
  if (!("deliveryDate" in body)) throw new HTTPException(400, { message: "deliveryDate is required" });
  const v = body.deliveryDate;
  if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: "deliveryDate must be YYYY-MM-DD" });
  return c.json(
    await updateReceivingDeliveryDate(db, {
      orderId: c.req.param("id"),
      deliveryDate: v === null || (v as string).trim() === "" ? null : (v as string).trim(),
      actorId: actorFrom(c).id,
    }),
    200
  );
});

// Change editable fields on one receiving invoice item (date code, lot code,
// COO, COW, CTN no, drawing no — the latter persisted in additional_data).
// `null` or "" clears a field; absent keys stay unchanged.
const RECEIVING_ITEM_EDITABLE = ["dateCode", "lotCode", "coo", "cow", "ctnNo", "drawingNo"] as const;

adminFlowEditsRoute.patch("/receiving-invoice-items/:id", async (c) => {
  const body = await readJson(c);
  const fields: Record<string, string | null> = {};
  for (const k of RECEIVING_ITEM_EDITABLE) {
    if (!(k in body)) continue;
    const v = body[k];
    if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: `${k} must be a string` });
    fields[k] = v === null || v.trim() === "" ? null : v.trim();
  }
  if (Object.keys(fields).length === 0)
    throw new HTTPException(400, { message: `at least one of ${RECEIVING_ITEM_EDITABLE.join(", ")} is required` });
  return c.json(
    await updateReceivingItemFields(db, {
      itemId: c.req.param("id"),
      fields,
      actorId: actorFrom(c).id,
    }),
    200
  );
});

// Change editable fields on one inventory lot (stock-search batch edit):
// date code, COO, COW, drawing no. `null` or "" clears a field; absent keys
// stay unchanged. 409 duplicate_lot_identity when the new identity collides
// with another located lot.
const INVENTORY_LOT_EDITABLE = ["dateCode", "coo", "cow", "drawingNo"] as const;

adminFlowEditsRoute.patch("/inventory-lots/:id", async (c) => {
  const body = await readJson(c);
  const fields: Record<string, string | null> = {};
  for (const k of INVENTORY_LOT_EDITABLE) {
    if (!(k in body)) continue;
    const v = body[k];
    if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: `${k} must be a string` });
    fields[k] = v === null || v.trim() === "" ? null : v.trim();
  }
  if (Object.keys(fields).length === 0)
    throw new HTTPException(400, { message: `at least one of ${INVENTORY_LOT_EDITABLE.join(", ")} is required` });
  return c.json(
    await updateInventoryLotFields(db, {
      lotId: c.req.param("id"),
      fields,
      actorId: actorFrom(c).id,
    }),
    200
  );
});

// Stock-search whole-lot shelf move: the selected lot (including its
// allocated qty — reservations follow the lot) moves to the target shelf on
// the same org + sub-inventory; when the target shelf already holds a lot
// with the same identity the two merge. Body { targetShelfCode }.
adminFlowEditsRoute.post("/inventory-lots/:id/move-shelf", async (c) => {
  const body = await readJson(c);
  const targetShelfCode = body.targetShelfCode;
  if (typeof targetShelfCode !== "string" || targetShelfCode.trim() === "")
    throw new HTTPException(400, { message: "targetShelfCode is required" });
  return c.json(
    await moveLotShelf(db, {
      lotId: c.req.param("id"),
      targetShelfCode: targetShelfCode.trim(),
      actorId: actorFrom(c).id,
    }),
    200
  );
});

// Stock-search split-shelf: move a partial (unallocated) qty of one lot to
// another shelf — a thin wrapper over the PDA shelf-exchange commit (the
// find-or-create target lot + MOVE ledger rows live there). Body
// { targetShelfCode, qty }; the source shelf is read from the lot.
adminFlowEditsRoute.post("/inventory-lots/:id/split-shelf", async (c) => {
  const body = await readJson(c);
  const targetShelfCode = body.targetShelfCode;
  const qty = body.qty;
  if (typeof targetShelfCode !== "string" || targetShelfCode.trim() === "")
    throw new HTTPException(400, { message: "targetShelfCode is required" });
  if (!Number.isInteger(qty) || (qty as number) <= 0)
    throw new HTTPException(400, { message: "qty must be a positive integer" });
  const lot = await queryGet<{ shelfCode: string | null }>(
    db,
    sql`SELECT shelf_code AS "shelfCode" FROM inventory_lots WHERE id = ${c.req.param("id")}`
  );
  if (!lot) throw new HTTPException(404, { message: "inventory_lot_not_found" });
  if (!lot.shelfCode) throw new HTTPException(400, { message: "lot_not_on_a_shelf" });
  return c.json(
    await commitShelfExchange(db, {
      sourceShelfCode: lot.shelfCode,
      targetShelfCode: targetShelfCode.trim(),
      lotId: c.req.param("id"),
      qty: qty as number,
      actorId: actorFrom(c).id,
    }),
    200
  );
});

// Stock-search delete stock (spec
// docs/superpowers/specs/2026-12-18-stock-search-delete-stock.md): one
// endpoint for both modes — { items: [{ lotId }] } deletes the WHOLE lot
// (batch bar, requires allocated = 0), { items: [{ lotId, qty }] } deducts
// the given qty from the lot (per-row 🗑, capped at available; the lot row
// goes when its total reaches 0). Each item validates independently and
// fails with its own error code (per-item results, never a silent skip);
// every deletion writes a negative ADJUST ledger row as the audit trail.
// The 10 s undo lives client-side (delayed submission) — the server sees
// only committed deletes.
adminFlowEditsRoute.post("/inventory-lots/delete-stock", async (c) => {
  const body = await readJson(c);
  const rawItems = Array.isArray(body.items) ? body.items : null;
  if (!rawItems) throw new HTTPException(400, { message: "items is required" });
  const items: DeleteStockItemInput[] = rawItems.map((raw) => {
    const r = raw as Record<string, unknown>;
    const lotId = typeof r.lotId === "string" ? r.lotId.trim() : "";
    if (!lotId) throw new HTTPException(400, { message: "each item needs a lotId" });
    if (r.qty === undefined || r.qty === null) return { lotId };
    if (typeof r.qty !== "number" || !Number.isInteger(r.qty) || r.qty < 0)
      throw new HTTPException(400, { message: "qty must be a non-negative integer" });
    return { lotId, qty: r.qty };
  });
  return c.json(
    await deleteStockFromLots(db, { items, actorId: actorFrom(c).id }),
    200
  );
});
