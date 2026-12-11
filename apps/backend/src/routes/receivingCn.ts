import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { db } from "../db.js";
import { actorFrom, visibilityUsername } from "../auth/middleware.js";
import { cnReceiving } from "../config.js";
import { createCnManualReceipt, validateCnManualReceipt } from "../db/receivingCn.js";
import {
  finalizeCnScanTask,
  flagCnScanGroup,
  getCnScanTaskDetail,
  listCnScanTasks,
  removeCnScanEvent,
  resetCnScanGroup,
  scanCnTaskAggregate,
  type CnScanAggregateInput,
} from "../db/receivingCnScan.js";

// CN manual receiving (手動收貨) stages locally and commits through the first
// route below. The PDF-path scan task after it is the shared multi-user flow.
export const receivingCnRoute = new Hono();

async function readJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

receivingCnRoute.post("/receiving-cn/manual-receipts", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  const orders = validateCnManualReceipt(await readJson(c));
  const result = await createCnManualReceipt(db, { orders, actor: actorFrom(c) });
  return c.json(result, 201);
});

// --- shared receiving scan tasks (pdf path) ---------------------------------

function optString(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new HTTPException(400, { message: `invalid_payload: ${key} must be a string` });
  return v;
}

function requiredRevision(body: Record<string, unknown>): number {
  const value = body.expectedRevision;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HTTPException(400, { message: "invalid_payload: expectedRevision must be a non-negative integer" });
  }
  return value;
}

function requiredItemIds(body: Record<string, unknown>): string[] {
  const value = body.itemIds;
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) {
    throw new HTTPException(400, { message: "invalid_payload: itemIds must be a string array" });
  }
  return value;
}

receivingCnRoute.get("/receiving-cn/scan-tasks", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  return c.json(await listCnScanTasks(db, visibilityUsername(c)), 200);
});

receivingCnRoute.get("/receiving-cn/scan-tasks/:id", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  return c.json(await getCnScanTaskDetail(db, c.req.param("id"), visibilityUsername(c)), 200);
});

// One request ID per intended physical scan/manual commit. The server owns
// idempotency, serial-bearing raw dedup, matching and FIFO credit under one lock.
// `takes` (box-scan mode) replaces qty: explicit per-line takes, capped
// server-side at each line's remaining qty.
function takesFrom(body: Record<string, unknown>): CnScanAggregateInput["takes"] {
  const value = body.takes;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new HTTPException(400, { message: "invalid_payload: takes must be an array" });
  }
  if (value.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: takes must not be empty" });
  }
  const takes: { itemId: string; qty: number }[] = [];
  for (const entry of value) {
    const e = entry as Record<string, unknown> | null;
    const itemId = typeof e?.itemId === "string" ? e.itemId : undefined;
    const qty = e?.qty;
    if (!itemId || typeof qty !== "number" || !Number.isInteger(qty) || qty <= 0) {
      throw new HTTPException(400, {
        message: "invalid_payload: takes entries need an itemId string and a positive integer qty",
      });
    }
    takes.push({ itemId, qty });
  }
  return takes;
}

receivingCnRoute.post("/receiving-cn/scan-tasks/:id/scan-aggregate", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  const body = (await readJson(c)) as Record<string, unknown>;
  const takes = takesFrom(body);
  let qty: number | undefined;
  if (takes === undefined) {
    qty = body.qty as number;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty <= 0) {
      throw new HTTPException(400, { message: "invalid_payload: qty must be a positive integer" });
    }
  } else if (body.qty !== undefined) {
    throw new HTTPException(400, { message: "invalid_payload: qty must be omitted when takes is provided" });
  }
  const input: CnScanAggregateInput = {
    clientScanId: optString(body, "clientScanId") ?? "",
    source: optString(body, "source") as CnScanAggregateInput["source"],
    itemId: optString(body, "itemId"),
    wclItemNo: optString(body, "wclItemNo"),
    partNo: optString(body, "partNo"),
    qty,
    takes,
    dateCode: optString(body, "dateCode"),
    lotCode: optString(body, "lotCode"),
    coo: optString(body, "coo"),
    cow: optString(body, "cow"),
    serialNo: optString(body, "serialNo"),
    raw: optString(body, "raw"),
  };
  return c.json(await scanCnTaskAggregate(db, c.req.param("id"), input, actorFrom(c)), 200);
});

receivingCnRoute.post("/receiving-cn/scan-tasks/:id/scan-groups/flag", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json(
    await flagCnScanGroup(
      db,
      c.req.param("id"),
      {
        itemIds: requiredItemIds(body),
        expectedRevision: requiredRevision(body),
        reason: body.reason as never,
        note: optString(body, "note"),
        wrongPartNo: optString(body, "wrongPartNo"),
        mismatchText: optString(body, "mismatchText"),
        qty: body.qty as number | undefined,
      },
      actorFrom(c)
    ),
    200
  );
});

receivingCnRoute.post("/receiving-cn/scan-tasks/:id/scan-groups/reset", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json(
    await resetCnScanGroup(
      db,
      c.req.param("id"),
      { itemIds: requiredItemIds(body), expectedRevision: requiredRevision(body) },
      actorFrom(c)
    ),
    200
  );
});

receivingCnRoute.post("/receiving-cn/scan-tasks/:id/scan-events/:eventId/remove", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json(
    await removeCnScanEvent(
      db,
      c.req.param("id"),
      c.req.param("eventId"),
      { expectedRevision: requiredRevision(body) },
      actorFrom(c)
    ),
    200
  );
});

receivingCnRoute.post("/receiving-cn/scan-tasks/:id/finalize", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json(
    await finalizeCnScanTask(
      db,
      c.req.param("id"),
      { expectedRevision: requiredRevision(body), unresolvedAs: body.unresolvedAs as never },
      actorFrom(c)
    ),
    200
  );
});
