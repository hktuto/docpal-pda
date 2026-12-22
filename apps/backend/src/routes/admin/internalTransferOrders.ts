import { Hono } from "hono";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { db } from "../../db.js";
import {
  listInternalTransferOrders,
  getInternalTransferOrder,
  TRANSFER_ITEM_SORT_KEYS,
  type TransferItemSort,
} from "../../db/internalTransfer.js";
import {
  allocateForInternalTransferOrder,
  addManualInternalTransferAllocation,
  addManualInternalTransferAllocations,
  removeInternalTransferAllocation,
  listPickablePickingOrders,
  addManualTransferPromise,
  removeManualTransferPromise,
} from "../../db/internalTransferAllocate.js";
import { overrideInternalTransferStatus } from "../../db/internalTransferPicking.js";
import { listInternalTransferOrderLogs } from "../../db/internalTransfer.js";
import type { OrderLogsParams } from "../../db/picking.js";
import { awaitAllocationTask } from "../../db/allocate.js";
import { actorFrom } from "../../auth/middleware.js";

// Internal transfer orders — admin console view + the stage-1 mutations
// (spec 2026-11-10-internal-transfer-admin-allocate-design.md): per-order
// Re-allocate, delegated picking order assignment, manual allocation
// add/remove. Upstream sync writes the order/item rows; the flow itself is
// stage 2 (PDA picking, finish → put-away task or feed the delegated order).

export const adminInternalTransferRoute = new Hono();

// ?status=pending|allocated|picking|issue|finished  &search=<order no / customer>
// &page=1&pageSize=50 (1-based server paging)
adminInternalTransferRoute.get("/internal-transfer-orders", async (c) => {
  return c.json(
    await listInternalTransferOrders(db, {
      status: c.req.query("status") || undefined,
      search: c.req.query("search") || undefined,
      page: Number(c.req.query("page")) || undefined,
      pageSize: Number(c.req.query("pageSize")) || undefined,
    }),
    200
  );
});

/** ?sort=&dir= detail items-table order override (owner 2026-12-23): the
 *  admin page's column sort rides on the detail fetch — a client-side JS
 *  sort disagreed with the DB collation (same move as the picking-list
 *  ?sort=, 843c61f7). Absent → the payload default order. Unknown keys →
 *  400 (the frontend only sends whitelisted ids); dir without sort is
 *  still validated so a typo surfaces instead of being silently ignored. */
function detailSortParam(c: Context): TransferItemSort | undefined {
  const raw = c.req.query("sort");
  if (raw === undefined || raw === "") {
    const orphan = c.req.query("dir");
    if (orphan !== undefined && orphan !== "" && orphan !== "asc" && orphan !== "desc") {
      throw new HTTPException(400, { message: `invalid dir "${orphan}" — use asc | desc` });
    }
    return undefined;
  }
  if (!(TRANSFER_ITEM_SORT_KEYS as readonly string[]).includes(raw)) {
    throw new HTTPException(400, {
      message: `invalid sort "${raw}" — use ${TRANSFER_ITEM_SORT_KEYS.join(" | ")}`,
    });
  }
  const dirRaw = c.req.query("dir");
  if (dirRaw !== undefined && dirRaw !== "" && dirRaw !== "asc" && dirRaw !== "desc") {
    throw new HTTPException(400, { message: `invalid dir "${dirRaw}" — use asc | desc` });
  }
  return { key: raw as TransferItemSort["key"], dir: dirRaw === "desc" ? "desc" : "asc" };
}

adminInternalTransferRoute.get("/internal-transfer-orders/:id", async (c) => {
  const detail = await getInternalTransferOrder(db, c.req.param("id"), detailSortParam(c));
  return detail ? c.json(detail, 200) : c.json({ error: "internal transfer order not found" }, 404);
});

// Admin status override, deliberately narrow (spec
// 2026-11-10-internal-transfer-pda-picking §lifecycle): `pending` ↔
// `allocated` (Confirm / Unconfirm) with work-lock steal on confirm —
// `finished` is a physical-world fact recorded by the PDA finish, never an
// admin keystroke. Body {status: "pending" | "allocated"}.
adminInternalTransferRoute.patch("/internal-transfer-orders/:id/status", async (c) => {
  const body = await c.req.json<{ status?: string }>();
  if (body.status !== "pending" && body.status !== "allocated") {
    throw new HTTPException(400, { message: "invalid_status" });
  }
  const result = await overrideInternalTransferStatus(db, {
    transferOrderId: c.req.param("id"),
    status: body.status,
    actorId: actorFrom(c).id,
  });
  return c.json(result);
});

// "Re-allocate" on the transfer detail — strictly single-order scope, the
// transfer mirror of POST /admin/picking-orders/:id/reallocate. Serialized
// through the allocation runner like every allocation mutation. 404
// transfer_order_not_found / 409 order_not_open / 409 lock_held.
adminInternalTransferRoute.post("/internal-transfer-orders/:id/reallocate", async (c) => {
  const allocation = await awaitAllocationTask(db, "admin re-allocate (internal transfer)", (runnerDb) =>
    allocateForInternalTransferOrder(runnerDb, c.req.param("id"))
  );
  return c.json({ allocation });
});

// "Allocate" in the availability modal: pin a manual allocation of `qty`
// against one stock lot or receiving invoice item (any location — the modal
// filters to the from_ pair, the API trusts the admin). Body
// `{qty, inventoryLotId?} | {qty, receivingInvoiceItemId?}`. 400 invalid_qty /
// source_required, 404 *_not_found, 409 lock_held / shelf_not_found /
// insufficient_available / over_allocation. No order-status check; no
// override-steal (remove the other order's allocation by hand instead).
adminInternalTransferRoute.post("/internal-transfer-orders/:id/items/:itemId/allocations", async (c) => {
  const body = await c.req.json<{ qty?: number; inventoryLotId?: string; receivingInvoiceItemId?: string }>();
  const result = await addManualInternalTransferAllocation(
    db,
    c.req.param("id"),
    c.req.param("itemId"),
    {
      qty: Number(body.qty),
      inventoryLotId: body.inventoryLotId,
      receivingInvoiceItemId: body.receivingInvoiceItemId,
    },
    actorFrom(c).id
  );
  return c.json(result);
});

// Batch pin from the availability modal Confirm — same per-row guards as the
// single POST, one transaction (any row failing rolls the whole set back).
// Body `{ rows: [{ qty, inventoryLotId? | receivingInvoiceItemId? }, ...] }`.
adminInternalTransferRoute.post("/internal-transfer-orders/:id/items/:itemId/allocations/batch", async (c) => {
  const body = await c.req.json<{
    rows?: { qty?: number; inventoryLotId?: string; receivingInvoiceItemId?: string }[];
  }>();
  const rows = Array.isArray(body.rows)
    ? body.rows.map((r) => ({
        qty: Number(r.qty),
        inventoryLotId: r.inventoryLotId,
        receivingInvoiceItemId: r.receivingInvoiceItemId,
      }))
    : [];
  const result = await addManualInternalTransferAllocations(
    db,
    c.req.param("id"),
    c.req.param("itemId"),
    rows,
    actorFrom(c).id
  );
  return c.json(result);
});

// "Remove allocation" (x) on one allocation row of a transfer item:
// deletes that single row (transient — the next Re-allocate may re-create
// it). 404 transfer_order_not_found / transfer_item_not_found /
// allocation_not_found, 409 lock_held; no order-status check.
adminInternalTransferRoute.delete("/internal-transfer-orders/:id/items/:itemId/allocations/:allocationId", async (c) => {
  const result = await removeInternalTransferAllocation(
    db,
    c.req.param("id"),
    c.req.param("itemId"),
    c.req.param("allocationId"),
    actorFrom(c).id
  );
  return c.json(result);
});

// Same optional paging/search/sort params as the other order-log endpoints
// (routes/admin/issues.ts logParams convention).
function logParams(c: { req: { query: (name: string) => string | undefined } }): OrderLogsParams {
  const page = c.req.query("page");
  const q = (c.req.query("q") ?? "").trim();
  const sort = c.req.query("sort");
  const rawDir = c.req.query("dir");
  const dir: "asc" | "desc" | undefined = rawDir === "asc" || rawDir === "desc" ? rawDir : undefined;
  return {
    page: page !== undefined ? Math.max(1, Number(page) || 1) : undefined,
    pageSize: Math.min(200, Math.max(1, Number(c.req.query("pageSize")) || 50)),
    q: q || undefined,
    sort,
    dir,
  };
}

// Audit trail for one internal transfer order: order rows + item rows,
// newest first (spec 2026-11-24-internal-transfer-admin-staged-views-design.md).
adminInternalTransferRoute.get("/internal-transfer-orders/:id/logs", async (c) => {
  const params = logParams(c);
  return c.json(await listInternalTransferOrderLogs(db, c.req.param("id"), params));
});

// Link-dialog candidates: open picking orders matching the transfer item's
// part + to_-pair (share members widened), uncovered open qty > 0.
// ?q=<picking order no / po no>. 404 transfer_item_not_found.
adminInternalTransferRoute.get("/internal-transfer-orders/:id/items/:itemId/pickable-orders", async (c) => {
  return c.json(
    await listPickablePickingOrders(db, c.req.param("id"), c.req.param("itemId"), c.req.query("q") || undefined)
  );
});

// Manual promise: link part of the transfer item's qty to one picking item
// (partial allowed — several picking orders can share one transfer item).
// Body {pickingItemId, qty}. 400 invalid_qty / part_mismatch /
// picking_item_required, 404 transfer_order_not_found / transfer_item_not_found,
// 409 order_not_open / lock_held / over_promise.
adminInternalTransferRoute.post("/internal-transfer-orders/:id/items/:itemId/promise", async (c) => {
  const body = await c.req.json<{ pickingItemId?: string; qty?: number }>();
  const result = await addManualTransferPromise(
    db,
    c.req.param("id"),
    c.req.param("itemId"),
    body,
    actorFrom(c).id
  );
  return c.json(result);
});

// Unlink one manual promise row. Engine (non-manual) rows are refused
// (409 engine_promise) — they belong to the picking allocation engine.
adminInternalTransferRoute.delete("/internal-transfer-orders/:id/items/:itemId/promise/:allocationId", async (c) => {
  const result = await removeManualTransferPromise(
    db,
    c.req.param("id"),
    c.req.param("itemId"),
    c.req.param("allocationId"),
    actorFrom(c).id
  );
  return c.json(result);
});
