import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../db.js";
import { pickingOrders, pickingItems } from "../../db/schema/picking.js";
import { subInventories } from "../../db/schema/master.js";
import { newId } from "../../db/id.js";
import { allocateForPickingOrder, awaitAllocationTask } from "../../db/allocate.js";
import { cancelVmiPickingOrder } from "../../db/vmiOrderCancel.js";
import { actorFrom } from "../../auth/middleware.js";
import { mapDbError, optInt, optStr, reqInt, reqStr } from "./crud.js";

// VMI picking order creator — the admin "New VMI" upload (spec
// 2026-11-09-vmi-picking-excel-upload-design.md). The browser decodes the
// VMI_Template_*.xlsx client-side (utils/vmiExcel.ts) and posts one order per
// VMI Ref.No group. Mirrors test-create minus the [TEST] remark; these are
// real orders and pickingOrderType is fixed to 'vmi'.

export const adminVmiPickingOrderRoute = new Hono();

async function readJson(c: Context): Promise<Record<string, unknown>> {
  try {
    return await c.req.json<Record<string, unknown>>();
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

// POST /admin/picking-orders/vmi-create — batch-create VMI picking orders.
adminVmiPickingOrderRoute.post("/picking-orders/vmi-create", async (c) => {
  const body = await readJson(c);

  const ordersRaw = body.orders;
  if (!Array.isArray(ordersRaw) || ordersRaw.length === 0)
    throw new HTTPException(400, { message: "orders must be a non-empty array" });

  const orders = ordersRaw.map((raw, i) => {
    if (typeof raw !== "object" || raw === null)
      throw new HTTPException(400, { message: `orders[${i}] must be an object` });
    const o = raw as Record<string, unknown>;
    const itemsRaw = o.items;
    if (!Array.isArray(itemsRaw) || itemsRaw.length === 0)
      throw new HTTPException(400, { message: `orders[${i}].items must be a non-empty array` });
    const items = (itemsRaw as Record<string, unknown>[]).map((item, j) => {
      const partNo = reqStr(item, "partNo");
      const qty = reqInt(item, "qty");
      if (qty <= 0) throw new HTTPException(400, { message: `orders[${i}].items[${j}].qty must be > 0` });
      return {
        partNo,
        qty,
        lineNumber: optInt(item, "lineNumber"),
        // Non-integer PO Line cells ("18/1", "1.1") arrive as poLine text and
        // ride additional_data; line_number falls back to the row sequence.
        poLine: optStr(item, "poLine"),
        // Customer Item → picking_items.cust_part_no (owner request: the SZ
        // picking-list Cust Part No column prints the uploaded value; the
        // additional_data.customerItem passthrough is kept as the legacy
        // record so pre-column exports keep resolving it).
        customerItem: optStr(item, "customerItem"),
        // Customer PO → additional_data.customer_po per item (the order-level
        // po_no keeps the group's first non-blank cell).
        customerPo: optStr(item, "customerPo"),
      };
    });
    return {
      orderNo: reqStr(o, "orderNo"),
      orgId: reqInt(o, "orgId"),
      subInventoryCode: reqStr(o, "subInventoryCode"),
      // The picking-list "Customer" header prints customer_code; the VMI
      // sheet's Customer Name is what operators expect there, so the name
      // wins when the sheet carries it (falls back to Customer Code).
      customerCode: optStr(o, "customerName") || optStr(o, "customerCode"),
      shipTo: optStr(o, "shipTo"),
      poNo: optStr(o, "poNo"),
      items,
    };
  });

  // Double-upload guard: order_no is not unique in the table (upstream dedups
  // on its own ids), so VMI batches reject any ref that already exists —
  // creating it twice would double-reserve stock.
  const dupes = await db
    .select({ orderNo: pickingOrders.orderNo })
    .from(pickingOrders)
    .where(inArray(pickingOrders.orderNo, orders.map((o) => o.orderNo)));
  if (dupes.length > 0)
    throw new HTTPException(409, {
      message: `order(s) already exist: ${[...new Set(dupes.map((d) => d.orderNo))].join(", ")}`,
    });

  // Validate every distinct org + sub-inventory pair (composite FK).
  const pairs = new Map<string, { orgId: number; code: string }>();
  for (const o of orders) pairs.set(`${o.orgId}\u0000${o.subInventoryCode}`, { orgId: o.orgId, code: o.subInventoryCode });
  for (const p of pairs.values()) {
    const found = await db
      .select({ id: subInventories.id })
      .from(subInventories)
      .where(and(eq(subInventories.orgId, p.orgId), eq(subInventories.secondaryInventoryName, p.code)))
      .limit(1);
    if (found.length === 0)
      throw new HTTPException(400, { message: `orgId ${p.orgId} + subInventoryCode "${p.code}" is not a valid pair` });
  }

  const created: { id: string; orderNo: string }[] = [];
  const now = new Date();
  try {
    await db.transaction(async (tx) => {
      for (const o of orders) {
        const orderId = newId();
        await tx.insert(pickingOrders).values({
          id: orderId,
          orderNo: o.orderNo,
          customerCode: o.customerCode,
          orgId: o.orgId,
          subInventoryCode: o.subInventoryCode,
          shipTo: o.shipTo,
          poNo: o.poNo,
          prioritySeq: 0,
          pickingOrderType: "vmi",
          status: "pending",
          allocationStatus: "unallocated",
          createdDate: now,
          lastUpdateDate: now,
        });
        for (const [j, item] of o.items.entries()) {
          await tx.insert(pickingItems).values({
            id: newId(),
            pickingOrderId: orderId,
            partNo: item.partNo,
            qty: item.qty,
            pickedQty: 0,
            allocatedQty: 0,
            lineNumber: item.lineNumber ?? j + 1,
            status: "pending",
            custPartNo: item.customerItem || null,
            additionalData:
              item.customerItem || item.poLine || item.customerPo
                ? {
                    ...(item.customerItem ? { customerItem: item.customerItem } : {}),
                    ...(item.poLine ? { poLine: item.poLine } : {}),
                    ...(item.customerPo ? { customer_po: item.customerPo } : {}),
                  }
                : null,
            createdDate: now,
            lastUpdateDate: now,
          });
        }
        created.push({ id: orderId, orderNo: o.orderNo });
      }
    });
  } catch (e) {
    mapDbError(e);
  }

  // Allocate each new order synchronously (scoped run) like test-create —
  // a failure leaves the order unallocated until Re-allocate.
  for (const o of created) {
    try {
      await awaitAllocationTask(db, "vmi order create", (runnerDb) => allocateForPickingOrder(runnerDb, o.id));
    } catch (err) {
      console.error("allocation after VMI order create failed; order stays unallocated until Re-allocate", err);
    }
  }

  return c.json({ created }, 200);
});

// DELETE /admin/picking-orders/:id/vmi — cancel a freshly uploaded VMI order
// (owner request 2026-12-09; widened 2026-12-19 to also allow 'allocated'):
// hard delete (order + items + related rows) so the same VMI Ref.No can be
// re-uploaded (the vmi-create duplicate guard above 409s on an existing
// order_no). Allocated orders release their allocations first (RESERVE
// ledger + lot counters). 409s when the order has been touched — scans,
// boxes, label jobs/prints, a live PDA work lock or a status past
// allocated (docs in db/vmiOrderCancel.ts).
adminVmiPickingOrderRoute.delete("/picking-orders/:id/vmi", async (c) => {
  return c.json(
    await cancelVmiPickingOrder(db, { orderId: c.req.param("id"), actorId: actorFrom(c).id }),
    200
  );
});
