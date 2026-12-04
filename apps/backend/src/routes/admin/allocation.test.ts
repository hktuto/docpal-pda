// Route-level tests for the admin manual allocation triggers (spec
// 2026-09-14-admin-allocation-buttons-design.md):
//   POST /admin/picking-orders/:id/reallocate   — recompute scoped to the
//     order's part keys (404 unknown / 409 order_not_open / 409 lock_held)
//   POST /admin/receiving-orders/:id/reallocate — same scoped recompute for
//     a receiving order (404 unknown / 409 order_not_in_hand unless in_hand)
// Dynamic app import so DATABASE_URL points at the test DB first (same
// pattern as src/routes/admin/receivingShipper.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { queryAll, queryGet } from "../../db/query.js";
import { confirmReceivingArrival } from "../../db/receiving.js";
import { insertReceivingOrder, insertPickingOrder } from "../../db/test-fixtures.js";
import { allocateAll } from "../../db/allocate.js";
import { recomputeLot, recomputePickingItem, overridePickingOrderStatus } from "../../db/picking.js";
import { _setPickingAllocationForTests, _setPickingFromSubinventoryOrgsForTests, _setReceivingSubInventoryRulesForTests, _resetFlowConfigForTests } from "../../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
});

function req(path: string, init?: RequestInit) {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init?.headers },
  });
}

interface Scenario {
  orderA: string; // picking order ids
  orderB: string;
  orderC: string;
  receivingOrderId: string;
}

// Hermetic scenario on parts the demo seed never uses:
//   receiving REALLOC-P1 ×1000 (ctn 9001), REALLOC-P2 ×500 (no ctn), in_hand
//   SO-RA-001: REALLOC-P1 ×600   SO-RA-002: REALLOC-P1 ×400   SO-RC-003: REALLOC-P2 ×100
// (insertPickingOrder appends to the priority queue in call order → seq A<B<C)
async function seedScenario(): Promise<Scenario> {
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const receivingOrderId = await insertReceivingOrder(client.db, "RA-TEST-01", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-14" },
    invoices: [
      {
        invoiceNo: "INV-RA-01",
        totalCtn: 1,
        items: [
          { partNo: "REALLOC-P1", poNo: "PO-1", poLine: "1", lineQty: 1000, ctnNo: "9001", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "REALLOC-P2", poNo: "PO-2", poLine: "1", lineQty: 500, orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, receivingOrderId, actorId);

  const orderA = randomUUID();
  const orderB = randomUUID();
  const orderC = randomUUID();
  await insertPickingOrder(client.db, orderA, {
    order: { orderNo: "SO-RA-001", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "REALLOC-P1", qty: 600 }],
  });
  await insertPickingOrder(client.db, orderB, {
    order: { orderNo: "SO-RA-002", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "REALLOC-P1", qty: 400 }],
  });
  await insertPickingOrder(client.db, orderC, {
    order: { orderNo: "SO-RC-003", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "REALLOC-P2", qty: 100 }],
  });
  await allocateAll(client.db);
  return { orderA, orderB, orderC, receivingOrderId };
}

const allocRows = (orderId: string) =>
  queryAll<{ id: string; lotId: string | null; receivingItemId: string | null; receivingOrderId: string | null; qty: number }>(
    client.db,
    sql`SELECT a.id, a.inventory_lot_id AS "lotId", a.receiving_invoice_item_id AS "receivingItemId",
               a.receiving_order_id AS "receivingOrderId", a.qty
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        WHERE pi.picking_order_id = ${orderId}
        ORDER BY a.qty DESC`
  );

test("reallocate: 404 for an unknown picking order", async () => {
  await reseed(client);
  const res = await req(`/admin/picking-orders/${randomUUID()}/reallocate`, { method: "POST" });
  assert.equal(res.status, 404);
});

test("reallocate: strictly single-order (same-part orders keep their rows, netted out of availability)", async () => {
  await reseed(client);
  const { orderA, orderB, orderC } = await seedScenario();

  // Baseline: no lots for REALLOC-P1 — both orders draw on the receiving ctn.
  assert.ok((await allocRows(orderA)).every((a) => a.receivingItemId !== null));
  const orderBBefore = (await allocRows(orderB)).map((a) => a.id).sort();
  const orderCBefore = (await allocRows(orderC)).map((a) => a.id).sort();

  // New shelf stock arrives (lot, FIFO before receiving sources) — nobody has
  // recomputed yet, so allocations still point at the receiving carton.
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-REALLOC-1', 'REALLOC-P1', '2001', 'A0405', 'REALLOCBOX1', 2, 'STORE1', 700, now(), now())
  `);

  const res = await req(`/admin/picking-orders/${orderA}/reallocate`, { method: "POST" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.allocation.durationMs >= 0);
  assert.deepEqual(body.allocation.partKeys, ["REALLOC-P1"]);

  // Order A (the selected order) is wiped/rebuilt: now holds 600 from the lot.
  const a = await allocRows(orderA);
  assert.deepEqual(a.map((r) => [r.lotId, r.qty]), [["LOT-REALLOC-1", 600]]);

  // Strictly single-order scope (spec 2026-11-05-picking-reallocate-single-order):
  // same-part order B is NOT rebuilt — its baseline dock rows survive untouched,
  // and B's lot remainder (700 − 600 − 0) stays unallocated (netting only
  // removes B's dock 400 from the pool, it never pins new rows for B).
  const b = await allocRows(orderB);
  assert.deepEqual(b.map((r) => r.id).sort(), orderBBefore);
  assert.ok(b.every((r) => r.receivingItemId !== null && r.lotId === null));

  // Order C (different part) was not in scope — allocation rows untouched.
  const orderCAfter = (await allocRows(orderC)).map((x) => x.id).sort();
  assert.deepEqual(orderCAfter, orderCBefore);
});

test("reallocate: 409 lock_held when a PDA holds the order's work lock", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  const operator = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderA}`
  );

  const res = await req(`/admin/picking-orders/${orderA}/reallocate`, { method: "POST" });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, "lock_held");
  assert.equal(body.holderId, operator!.id);
});

test("reallocate: 409 order_not_open for a finished order", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await client.db.execute(sql`UPDATE picking_orders SET status = 'picking_finished' WHERE id = ${orderA}`);

  const res = await req(`/admin/picking-orders/${orderA}/reallocate`, { method: "POST" });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /order_not_open/);
});

// --- POST /admin/receiving-orders/:id/reallocate -----------------------------

test("receiving-reallocate: 404 for an unknown receiving order", async () => {
  await reseed(client);
  const res = await req(`/admin/receiving-orders/${randomUUID()}/reallocate`, { method: "POST" });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /receiving_order_not_found/);
});

test("receiving-reallocate: 409 order_not_in_hand for a pending order", async () => {
  await reseed(client);
  const receivingOrderId = await insertReceivingOrder(client.db, "RA-PENDING-01", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-14" },
    invoices: [
      {
        invoiceNo: "INV-RA-P01",
        totalCtn: 1,
        items: [{ partNo: "REALLOC-P1", poNo: "PO-9", poLine: "1", lineQty: 10, orgId: 2, subInventoryCode: "STORE1" }],
      },
    ],
  });

  const res = await req(`/admin/receiving-orders/${receivingOrderId}/reallocate`, { method: "POST" });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /order_not_in_hand/);
});

test("receiving-reallocate: rebuilds the order's part scope for an in-hand order", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  const receivingOrderId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM receiving_orders WHERE batch_no = 'RA-TEST-01'`)
  )!.id;

  // New shelf stock arrives after the last allocateAll — stale until the
  // scoped recompute runs.
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-REALLOC-R1', 'REALLOC-P1', '2001', 'A0405', 'REALLOCRBX1', 2, 'STORE1', 700, now(), now())
  `);
  assert.ok((await allocRows(orderA)).every((a) => a.receivingItemId !== null));

  const res = await req(`/admin/receiving-orders/${receivingOrderId}/reallocate`, { method: "POST" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.allocation.durationMs >= 0);

  // Order A (priority first) now holds 600 from the new lot.
  const a = await allocRows(orderA);
  assert.deepEqual(a.map((r) => [r.lotId, r.qty]), [["LOT-REALLOC-R1", 600]]);
});

test("allocate-all: full recompute returns the summary and rebuilds allocations", async () => {
  await reseed(client);
  await seedScenario();
  await client.db.execute(sql`DELETE FROM allocations`);

  const summary = await allocateAll(client.db);
  assert.ok(summary.demands > 0);
  assert.ok(summary.allocationsCreated > 0);

  const count = await queryGet<{ n: number }>(client.db, sql`SELECT count(*)::int AS n FROM allocations`);
  assert.ok(count!.n > 0);
});

// --- DELETE /admin/picking-orders/:id/items/:itemId/allocations/:allocationId

const itemIdOf = async (orderId: string) =>
  (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId}`))!.id;

test("remove-allocation: deletes one allocation row and recomputes state", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  const itemId = await itemIdOf(orderA);
  const before = await allocRows(orderA);
  assert.ok(before.length > 0);
  const target = before[0];
  const qtySum = before.reduce((s, a) => s + a.qty, 0);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/${target.id}`, { method: "DELETE" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.removed, 1);
  assert.equal(body.qty, target.qty);

  const after = await allocRows(orderA);
  assert.equal(after.length, before.length - 1);
  assert.ok(!after.some((a) => a.id === target.id));
  const item = await queryGet<{ allocatedQty: number; pickedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty", picked_qty AS "pickedQty" FROM picking_items WHERE id = ${itemId}`
  );
  assert.equal(item!.allocatedQty, qtySum - target.qty);
  const order = await queryGet<{ allocationStatus: string }>(
    client.db,
    sql`SELECT allocation_status AS "allocationStatus" FROM picking_orders WHERE id = ${orderA}`
  );
  assert.equal(order!.allocationStatus, after.length === 0 ? "unallocated" : "partial");
  const audit = await queryGet<{ metadata: { action?: string; allocationId?: string; itemId?: string; qty?: number } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderA}
          AND metadata->>'action' = 'remove_allocation'`
  );
  assert.ok(audit);
  assert.equal(audit!.metadata.allocationId, target.id);
  assert.equal(audit!.metadata.itemId, itemId);
  assert.equal(audit!.metadata.qty, target.qty);
});

test("remove-allocation: releases only the removed row's lot reservation", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-REMOVE-1', 'REALLOC-P1', '2001', 'A0405', 'REMOVEBOX1', 2, 'STORE1', 700, now(), now())
  `);
  await allocateAll(client.db);
  // Shelf lots are allocated before dock receiving: orderA takes 600 and
  // orderB the remaining 100 from the lot, so it is fully reserved.
  const lotBefore = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-REMOVE-1'`
  );
  assert.equal(lotBefore!.allocatedQty, 700);

  const itemId = await itemIdOf(orderA);
  const lotAlloc = (await allocRows(orderA)).find((a) => a.lotId === "LOT-REMOVE-1");
  assert.ok(lotAlloc);
  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/${lotAlloc!.id}`, { method: "DELETE" });
  assert.equal(res.status, 200);

  // orderA's 600 is released; orderB's 100 reservation on the lot remains.
  const lotAfter = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-REMOVE-1'`
  );
  assert.equal(lotAfter!.allocatedQty, 100);
});

test("remove-allocation: 404 unknown order / item / allocation", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  const itemId = await itemIdOf(orderA);
  const allocId = (await allocRows(orderA))[0].id;
  const res1 = await req(`/admin/picking-orders/${randomUUID()}/items/${randomUUID()}/allocations/${randomUUID()}`, { method: "DELETE" });
  assert.equal(res1.status, 404);
  const res2 = await req(`/admin/picking-orders/${orderA}/items/${randomUUID()}/allocations/${randomUUID()}`, { method: "DELETE" });
  assert.equal(res2.status, 404);
  assert.match(await res2.text(), /picking_item_not_found/);
  const res3 = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/${randomUUID()}`, { method: "DELETE" });
  assert.equal(res3.status, 404);
  assert.match(await res3.text(), /allocation_not_found/);
  // An allocation belonging to a different item is also a 404.
  const res4 = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/${allocId}`, { method: "DELETE" });
  assert.equal(res4.status, 200);
  const res5 = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/${allocId}`, { method: "DELETE" });
  assert.equal(res5.status, 404);
});

test("remove-allocation: succeeds on a finished order (no status check)", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  const itemId = await itemIdOf(orderA);
  const allocId = (await allocRows(orderA))[0].id;
  await client.db.execute(sql`UPDATE picking_orders SET status = 'picking_finished' WHERE id = ${orderA}`);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/${allocId}`, { method: "DELETE" });
  assert.equal(res.status, 200);
});

test("remove-allocation: 409 lock_held when a PDA holds the order's work lock", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  const itemId = await itemIdOf(orderA);
  const allocId = (await allocRows(orderA))[0].id;
  const operator = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderA}`
  );

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/${allocId}`, { method: "DELETE" });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, "lock_held");
  assert.equal(body.holderId, operator!.id);
});

// --- POST /admin/picking-orders/:id/items/:itemId/allocations (manual pin) --

const insertLot = (id: string, partNo: string, qty: number) =>
  client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES (${id}, ${partNo}, '2001', 'A0405', ${id + "-BOX"}, 2, 'STORE1', ${qty}, now(), now())
  `);

// seedScenario's confirm-arrival already auto-allocates the orders; manual
// allocation tests start from a clean slate so the over_allocation guard
// doesn't reject the pin.
const clearAllocations = async () => {
  await client.db.execute(sql`DELETE FROM allocations`);
  await client.db.execute(sql`UPDATE picking_items SET allocated_qty = 0`);
};

test("manual-allocate: pins a lot allocation that survives allocate-all", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-MAN-1", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 200, inventoryLotId: "LOT-MAN-1" }),
  });
  assert.equal(res.status, 200);
  const { allocationId } = await res.json();
  assert.ok(allocationId);

  const lotMid = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-MAN-1'`
  );
  assert.equal(lotMid!.allocatedQty, 200);
  const audit = await queryGet<{ metadata: { action?: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderA}
          AND metadata->>'action' = 'manual_allocation'`
  );
  assert.ok(audit);

  // Full-fleet recompute must preserve the pinned row and auto-allocate only
  // the remaining demand around it (orderA 600-200=400, orderB 400 → lot).
  await allocateAll(client.db);

  const manual = await queryGet<{ id: string; qty: number }>(
    client.db,
    sql`SELECT id, qty FROM allocations WHERE id = ${allocationId} AND manual`
  );
  assert.ok(manual);
  assert.equal(manual!.qty, 200);

  const item = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM picking_items WHERE id = ${itemId}`
  );
  assert.equal(item!.allocatedQty, 600);
  const lotAfter = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-MAN-1'`
  );
  assert.equal(lotAfter!.allocatedQty, 1000); // 200 manual + 400 orderA + 400 orderB
  assert.equal((await allocRows(orderB)).reduce((s, a) => s + a.qty, 0), 400);
});

test("manual-allocate: pinned row survives order-scoped reallocate", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-MAN-2", "REALLOC-P1", 100);
  const itemId = await itemIdOf(orderA);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 50, inventoryLotId: "LOT-MAN-2" }),
  });
  assert.equal(res.status, 200);
  const { allocationId } = await res.json();

  const re = await req(`/admin/picking-orders/${orderA}/reallocate`, { method: "POST" });
  assert.equal(re.status, 200);
  const manual = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE id = ${allocationId} AND manual`
  );
  assert.ok(manual);
  const item = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM picking_items WHERE id = ${itemId}`
  );
  assert.equal(item!.allocatedQty, 600);
});

test("manual-allocate: receiving source is pinned and netted out of dock availability", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  const itemId = await itemIdOf(orderA);
  const rii = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM receiving_invoice_items WHERE part_no = 'REALLOC-P1'`
  );
  assert.ok(rii);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 100, receivingInvoiceItemId: rii!.id }),
  });
  assert.equal(res.status, 200);
  const { allocationId } = await res.json();

  await allocateAll(client.db);

  const manual = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE id = ${allocationId} AND manual`
  );
  assert.ok(manual);
  // Total held against the receiving line = 100 manual + 900 auto (orderA
  // 500 remaining + orderB 400) — never more than the received 1000.
  const held = await queryGet<{ s: number }>(
    client.db,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM allocations WHERE receiving_invoice_item_id = ${rii!.id}`
  );
  assert.equal(held!.s, 1000);
  const item = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM picking_items WHERE id = ${itemId}`
  );
  assert.equal(item!.allocatedQty, 600);
});

test("manual-allocate: validation and guard errors", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-MAN-3", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);
  const post = (body: unknown) =>
    req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  assert.equal((await post({ qty: 0, inventoryLotId: "LOT-MAN-3" })).status, 400); // invalid_qty
  assert.equal((await post({ qty: 1.5, inventoryLotId: "LOT-MAN-3" })).status, 400);
  assert.equal((await post({ qty: 10 })).status, 400); // source_required
  assert.equal((await post({ qty: 10, inventoryLotId: "LOT-MAN-3", receivingInvoiceItemId: "x" })).status, 400);
  const notFound = await post({ qty: 10, inventoryLotId: "NO-SUCH-LOT" });
  assert.equal(notFound.status, 404);
  assert.match(await notFound.text(), /inventory_lot_not_found/);
  const insufficient = await post({ qty: 5000, inventoryLotId: "LOT-MAN-3" });
  assert.equal(insufficient.status, 409);
  assert.match(await insufficient.text(), /insufficient_available/);
  const over = await post({ qty: 700, inventoryLotId: "LOT-MAN-3" }); // open qty is 600
  assert.equal(over.status, 409);
  assert.match(await over.text(), /over_allocation/);

  const ok = await post({ qty: 600, inventoryLotId: "LOT-MAN-3" });
  assert.equal(ok.status, 200);
  const over2 = await post({ qty: 1, inventoryLotId: "LOT-MAN-3" }); // fully allocated now
  assert.equal(over2.status, 409);
  assert.match(await over2.text(), /over_allocation/);

  const operator = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderA}`
  );
  assert.equal((await post({ qty: 1, inventoryLotId: "LOT-MAN-3" })).status, 409); // lock_held
});

// --- POST .../allocations with override: true (reclaim from other orders) ---

// seedScenario (orderA demand 600, orderB 400, REALLOC-P1 receiving 1000) + a
// shelf lot; allocateAll gives orderA the lot first (shelf before dock), B the
// receiving carton. Dropping orderB's rows leaves orderA holding the
// fully-reserved lot — the greyed-out case the override button unlocks.
async function seedStealScenario(lotId: string, lotQty: number) {
  const { orderA, orderB } = await seedScenario();
  await clearAllocations();
  await insertLot(lotId, "REALLOC-P1", lotQty);
  await allocateAll(client.db);
  const itemB = await itemIdOf(orderB);
  await client.db.execute(sql`DELETE FROM allocations WHERE picking_item_id = ${itemB}`);
  await client.db.execute(sql`UPDATE picking_items SET allocated_qty = 0 WHERE id = ${itemB}`);
  return { orderA, orderB };
}

test("manual-allocate override: steals the shortfall from another order's auto allocation", async () => {
  await reseed(client);
  // Lot 500: orderA takes 500 from the lot (+100 dock); orderB's 400 sit on
  // the dock carton. B pins 400 on the lot — 400 above its availability.
  const { orderA, orderB } = await seedStealScenario("LOT-OVR-1", 500);
  const itemA = await itemIdOf(orderA);
  const itemB = await itemIdOf(orderB);

  const res = await req(`/admin/picking-orders/${orderB}/items/${itemB}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 400, inventoryLotId: "LOT-OVR-1", override: true }),
  });
  assert.equal(res.status, 200);

  // orderA's auto row is partially reclaimed (500 → 100).
  const aRows = await queryAll<{ qty: number; manual: boolean }>(
    client.db,
    sql`SELECT a.qty, a.manual FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        WHERE pi.picking_order_id = ${orderA} AND a.inventory_lot_id = 'LOT-OVR-1'`
  );
  assert.equal(aRows.reduce((s, r) => s + r.qty, 0), 100);
  assert.ok(aRows.every((r) => !r.manual));
  const bRows = await queryAll<{ qty: number; manual: boolean }>(
    client.db,
    sql`SELECT a.qty, a.manual FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        WHERE pi.picking_order_id = ${orderB} AND a.inventory_lot_id = 'LOT-OVR-1'`
  );
  assert.equal(bRows.length, 1);
  assert.equal(bRows[0].qty, 400);
  assert.equal(bRows[0].manual, true);

  const lot = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-OVR-1'`
  );
  assert.equal(lot!.allocatedQty, 500);
  // orderA: 100 lot + 100 dock = 200 allocated of its 600 open.
  const itemAState = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM picking_items WHERE id = ${itemA}`
  );
  assert.equal(itemAState!.allocatedQty, 200);

  // Victim-side audit + release ledger.
  const audit = await queryGet<{ metadata: { action?: string; qty?: number; thiefOrderId?: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderA}
          AND metadata->>'action' = 'allocation_stolen'`
  );
  assert.ok(audit);
  assert.equal(audit!.metadata.qty, 400);
  assert.equal(audit!.metadata.thiefOrderId, orderB);
  const ledger = await queryGet<{ qtyDelta: number; txnReason: string }>(
    client.db,
    sql`SELECT qty_delta AS "qtyDelta", txn_reason AS "txnReason" FROM inventory_transactions
        WHERE txn_reason = 'admin: override steal' AND qty_delta = -400`
  );
  assert.ok(ledger);
});

test("manual-allocate override: a fully-covered victim row is deleted outright", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-OVR-F", "REALLOC-P1", 60);
  const itemA = await itemIdOf(orderA);
  const itemB = await itemIdOf(orderB);
  // Craft a small auto allocation on orderB's item directly (the engine would
  // never create one this small here) so the steal consumes the whole row.
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, manual, created_date, last_update_date)
    VALUES ('ALLOC-VIC-RAW', ${itemB}, 'LOT-OVR-F', 60, false, now(), now())
  `);
  await recomputeLot(client.db, "LOT-OVR-F");
  await recomputePickingItem(client.db, itemB);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemA}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 60, inventoryLotId: "LOT-OVR-F", override: true }),
  });
  assert.equal(res.status, 200);

  const raw = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM allocations WHERE id = 'ALLOC-VIC-RAW'`);
  assert.ok(!raw);
  const pin = await queryGet<{ qty: number; manual: boolean }>(
    client.db,
    sql`SELECT qty, manual FROM allocations WHERE picking_item_id = ${itemA} AND inventory_lot_id = 'LOT-OVR-F'`
  );
  assert.ok(pin);
  assert.equal(pin!.qty, 60);
  assert.equal(pin!.manual, true);
});

test("manual-allocate override: manual pins are never stolen (409 insufficient_available)", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedStealScenario("LOT-OVR-2", 600);
  const itemA = await itemIdOf(orderA);
  const itemB = await itemIdOf(orderB);
  // Reset the lot completely so orderA's hold is purely a manual pin.
  await client.db.execute(sql`DELETE FROM allocations WHERE picking_item_id = ${itemA}`);
  await client.db.execute(sql`UPDATE picking_items SET allocated_qty = 0 WHERE id = ${itemA}`);
  await client.db.execute(sql`UPDATE inventory_lots SET allocated_qty = 0 WHERE id = 'LOT-OVR-2'`);

  // orderA's 600 on the lot is a manual pin now.
  const pin = await req(`/admin/picking-orders/${orderA}/items/${itemA}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 600, inventoryLotId: "LOT-OVR-2" }),
  });
  assert.equal(pin.status, 200);

  const res = await req(`/admin/picking-orders/${orderB}/items/${itemB}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 100, inventoryLotId: "LOT-OVR-2", override: true }),
  });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /insufficient_available/);

  const aRows = await queryAll<{ qty: number; manual: boolean }>(
    client.db,
    sql`SELECT a.qty, a.manual FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        WHERE pi.picking_order_id = ${orderA} AND a.inventory_lot_id = 'LOT-OVR-2'`
  );
  assert.equal(aRows.reduce((s, r) => s + r.qty, 0), 600);
  assert.ok(aRows.every((r) => r.manual));
});

test("manual-allocate override: skips a locked victim order and 409s on the leftover shortfall", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedStealScenario("LOT-OVR-3", 500);
  const itemB = await itemIdOf(orderB);
  const operator = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderA}`
  );

  const res = await req(`/admin/picking-orders/${orderB}/items/${itemB}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 400, inventoryLotId: "LOT-OVR-3", override: true }),
  });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /insufficient_available/);

  // Nothing was stolen and no allocation was pinned.
  const lot = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-OVR-3'`
  );
  assert.equal(lot!.allocatedQty, 500);
});

// --- GET /admin/part-availability ------------------------------------------

test("part-availability: returns stock and receiving rows for the part", async () => {
  await reseed(client);
  await seedScenario();
  // parts master row so the per-brand date-code display brand resolves
  // (matched on wcl_item_no, with the part_no fallback like the dialogs).
  await client.db.execute(sql`
    INSERT INTO parts (id, brand, part_no, wcl_item_no)
    VALUES ('PART-AVAIL-1', 'TESTBRAND', 'REALLOC-P1', 'REALLOC-P1')
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, coo, cow, total_qty, created_date, last_update_date)
    VALUES ('LOT-AVAIL-1', 'REALLOC-P1', '2001', 'A0405', 'AVAILBOX1', 2, 'STORE1', 'JP', 'CN', 50, now(), now())
  `);

  const res = await req(`/admin/part-availability?partNo=REALLOC-P1`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.stock.length, 1);
  assert.equal(body.stock[0].lotId, "LOT-AVAIL-1");
  assert.equal(body.stock[0].totalQty, 50);
  assert.equal(body.stock[0].availableQty, 50);
  assert.equal(body.stock[0].coo, "JP");
  assert.equal(body.stock[0].cow, "CN");
  assert.equal(body.stock[0].brand, "TESTBRAND");
  assert.equal(body.receiving.length, 1);
  assert.equal(body.receiving[0].batchNo, "RA-TEST-01");
  assert.equal(body.receiving[0].ctnNo, "9001");
  assert.equal(body.receiving[0].lineQty, 1000);
  assert.equal(body.receiving[0].brand, "TESTBRAND");
  // orderA (600) + orderB (400) both draw on this ctn → fully reserved.
  assert.equal(body.receiving[0].allocatedQty, 1000);
});

test("part-availability: `matched` flags the order's location and its share group", async () => {
  await reseed(client);
  await seedScenario();
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-MATCH-1', 'REALLOC-P1', '2001', 'A0405', 'MBOX1', 2, 'STORE1', 10, now(), now()),
           ('LOT-MATCH-2', 'REALLOC-P1', '2001', 'A0405', 'MBOX2', 2, 'WSTORE1', 10, now(), now()),
           ('LOT-MATCH-3', 'REALLOC-P1', '2001', 'A0405', 'MBOX3', 2, 'ZTE', 10, now(), now()),
           ('LOT-MATCH-4', 'REALLOC-P1', '2001', 'A0405', 'MBOX4', 7, 'STORE1', 10, now(), now())
  `);

  const body = await (await req(`/admin/part-availability?partNo=REALLOC-P1&orgId=2&subInventoryCode=STORE1`)).json();
  const byLot = Object.fromEntries(body.stock.map((s: any) => [s.lotId, s.matched]));
  // STORE1 itself and WSTORE1 (same "HK" share group, org 2) match;
  // another org-2 sub-inventory and STORE1 under org 7 do not.
  assert.equal(byLot["LOT-MATCH-1"], true);
  assert.equal(byLot["LOT-MATCH-2"], true);
  assert.equal(byLot["LOT-MATCH-3"], false);
  assert.equal(byLot["LOT-MATCH-4"], false);
  // The receiving line is stamped org 2 / STORE1 → matches too.
  assert.equal(body.receiving.every((r: any) => r.matched), true);

  // No context → nothing is cut (every row is "applicable").
  const all = await (await req(`/admin/part-availability?partNo=REALLOC-P1`)).json();
  assert.equal(all.stock.every((s: any) => s.matched), true);
});

test("part-availability: pickingItemId resolves a tn line's source partition (from_subinventory), not the order's", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  const itemA = await itemIdOf(orderA);
  // Transfer line: the order's pair (org 2/STORE1) is the DESTINATION; stock
  // comes FROM WSTORE1, which the flow config converts to org 143/GZHK2.
  await client.db.execute(sql`
    UPDATE picking_orders SET picking_order_type = 'tn' WHERE id = ${orderA}
  `);
  await client.db.execute(sql`
    UPDATE picking_items SET additional_data = '{"from_subinventory":"WSTORE1","order_no":"319001"}'::jsonb
    WHERE id = ${itemA}
  `);
  await client.db.execute(sql`
    INSERT INTO org_info (id, org_id, secondary_inventory_name, creation_date, last_update_date)
    VALUES ('ORGINFO-TN-SRC', 143, 'GZHK2', now(), now())
    ON CONFLICT (org_id, secondary_inventory_name) DO NOTHING
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-TN-SRC', 'REALLOC-P1', '2001', 'A0405', 'TNSRCBOX', 143, 'GZHK2', 10, now(), now()),
           ('LOT-TN-DST', 'REALLOC-P1', '2001', 'A0405', 'TNDSTBOX', 2, 'STORE1', 10, now(), now())
  `);
  _setPickingFromSubinventoryOrgsForTests([{ orgId: 143, fromSubinventories: ["WSTORE1"] }]);
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [143], patterns: [{ poNoPattern: "319*", subInventoryCode: "GZHK2" }], default: "GZHK2" },
  ]);
  try {
    const body = await (await req(`/admin/part-availability?partNo=REALLOC-P1&pickingItemId=${itemA}`)).json();
    // The server-resolved context is the transfer SOURCE partition…
    assert.deepEqual(body.context, { orgId: 143, subInventoryCode: "GZHK2" });
    // …so the from_subinventory stock matches and the order's own
    // destination pair (shelf lot AND the receiving line on it) does not.
    const byLot = Object.fromEntries(body.stock.map((s: any) => [s.lotId, s.matched]));
    assert.equal(byLot["LOT-TN-SRC"], true);
    assert.equal(byLot["LOT-TN-DST"], false);
    assert.equal(body.receiving.every((r: any) => r.matched === false), true);

    // Without pickingItemId the caller-passed context still applies unchanged.
    const explicit = await (
      await req(`/admin/part-availability?partNo=REALLOC-P1&orgId=2&subInventoryCode=STORE1`)
    ).json();
    assert.equal(explicit.context, null);
    const explicitByLot = Object.fromEntries(explicit.stock.map((s: any) => [s.lotId, s.matched]));
    assert.equal(explicitByLot["LOT-TN-DST"], true);
    assert.equal(explicitByLot["LOT-TN-SRC"], false);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("part-availability: transferItemId resolves an internal transfer item's converted source partition", async () => {
  await reseed(client);
  await client.db.execute(sql`
    INSERT INTO org_info (id, org_id, secondary_inventory_name, creation_date, last_update_date)
    VALUES ('ORGINFO-TF-143S1', 143, 'STORE1', now(), now()),
           ('ORGINFO-TF-7SZHK2', 7, 'SZHK2', now(), now())
    ON CONFLICT (org_id, secondary_inventory_name) DO NOTHING`);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_orders (id, order_no, from_org_id, from_sub_inventory_code, to_org_id, status, priority_seq, created_date, last_update_date)
    VALUES ('ITO-AVAIL', 'ITO-TN1', 7, 'SZHK2', 2, 'pending', 1, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, line_number, created_date, last_update_date)
    VALUES ('ITI-AVAIL', 'ITO-AVAIL', 'REALLOC-P1', 5, 1, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-TF-SRC', 'REALLOC-P1', '2001', 'A0405', 'TFSRCBOX', 143, 'STORE1', 10, now(), now()),
           ('LOT-TF-RAW', 'REALLOC-P1', '2001', 'A0405', 'TFRAWBOX', 7, 'SZHK2', 10, now(), now())`);
  _setPickingFromSubinventoryOrgsForTests([{ orgId: 143, fromSubinventories: ["SZHK2"] }]);
  _setReceivingSubInventoryRulesForTests([{ orgIds: [143], patterns: [], default: "STORE1" }]);
  try {
    const body = await (await req(`/admin/part-availability?partNo=REALLOC-P1&transferItemId=ITI-AVAIL`)).json();
    // The dialog context is the tn-converted SOURCE partition (same rule the
    // transfer engine applies), not the order's synced foreign pair.
    assert.deepEqual(body.context, { orgId: 143, subInventoryCode: "STORE1" });
    const byLot = Object.fromEntries(body.stock.map((s: any) => [s.lotId, s.matched]));
    assert.equal(byLot["LOT-TF-SRC"], true);
    assert.equal(byLot["LOT-TF-RAW"], false);
  } finally {
    _resetFlowConfigForTests();
    // internal_transfer_* are outside the reseed wipe — clean explicitly
    await client.db.execute(sql`DELETE FROM internal_transfer_allocations WHERE transfer_item_id = 'ITI-AVAIL'`);
    await client.db.execute(sql`DELETE FROM internal_transfer_items WHERE id = 'ITI-AVAIL'`);
    await client.db.execute(sql`DELETE FROM internal_transfer_orders WHERE id = 'ITO-AVAIL'`);
    await client.db.execute(sql`DELETE FROM inventory_lots WHERE id IN ('LOT-TF-SRC', 'LOT-TF-RAW')`);
  }
});

test("part-availability: no receiving rows when dock-stock allocation is off", async () => {
  await reseed(client);
  await seedScenario();
  _setPickingAllocationForTests({ allowDockStock: false });
  try {
    const res = await req(`/admin/part-availability?partNo=REALLOC-P1&orgId=2&subInventoryCode=STORE1`);
    const body = await res.json();
    assert.equal(body.dockStockAllowed, false);
    assert.deepEqual(body.receiving, []);
  } finally {
    _setPickingAllocationForTests({ allowDockStock: true });
  }
});

test("part-availability: empty arrays for an unknown part; 400 without partNo", async () => {
  await reseed(client);
  const res = await req(`/admin/part-availability?partNo=NO-SUCH-PART`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.stock, []);
  assert.deepEqual(body.receiving, []);
  assert.equal(body.dockStockAllowed, true);

  const res400 = await req(`/admin/part-availability`);
  assert.equal(res400.status, 400);
  assert.match(await res400.text(), /part_no_required/);
});

// --- GET /admin/part-demand -------------------------------------------------

test("part-demand: lists open picking items with remaining uncovered qty", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  await clearAllocations(); // scenario confirm-arrival fully allocates; start clean
  await insertLot("LOT-DEM-1", "REALLOC-P1", 1000);

  const res = await req(`/admin/part-demand?partNo=REALLOC-P1`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.demand.length, 2);
  const rowA = body.demand.find((d: any) => d.pickingOrderId === orderA);
  const rowB = body.demand.find((d: any) => d.pickingOrderId === orderB);
  assert.equal(rowA.remainingQty, 600);
  assert.equal(rowB.remainingQty, 400);
  assert.ok(rowA.pickingItemId);
  // Both orders sit in org 2 / STORE1 — the demand context they are read with.
  assert.equal(body.demand.every((d: any) => d.matched), true);
  const scoped = await (
    await req(`/admin/part-demand?partNo=REALLOC-P1&orgId=7&subInventoryCode=STORE1`)
  ).json();
  assert.equal(scoped.demand.every((d: any) => d.matched === false), true);

  // Pin 200 to orderA's item — the demand list reflects it immediately.
  const pin = await req(`/admin/picking-orders/${orderA}/items/${rowA.pickingItemId}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 200, inventoryLotId: "LOT-DEM-1" }),
  });
  assert.equal(pin.status, 200);
  const res2 = await req(`/admin/part-demand?partNo=REALLOC-P1`);
  const body2 = await res2.json();
  assert.equal(body2.demand.find((d: any) => d.pickingOrderId === orderA).remainingQty, 400);

  // orderC (REALLOC-P2) was also un-covered by clearAllocations.
  const res3 = await req(`/admin/part-demand?partNo=REALLOC-P2`);
  const p2 = (await res3.json()).demand;
  assert.equal(p2.length, 1);
  assert.equal(p2[0].remainingQty, 100);

  // Fully-allocated parts drop off the list entirely.
  await allocateAll(client.db);
  const res4 = await req(`/admin/part-demand?partNo=REALLOC-P1`);
  assert.deepEqual((await res4.json()).demand, []);

  const res400 = await req(`/admin/part-demand`);
  assert.equal(res400.status, 400);
});

// --- POST /admin/receiving-orders/:id/items/:itemId/reallocate-demand -------
// Final-state redistribution of one receiving item's dock stock across open
// picking demand (spec 2026-10-12-admin-receiving-reallocate-form-design.md):
// release the rows that shrink first, then grow the rows that grow, in one
// all-or-nothing transaction.

/** Per-order allocation ROW count (not qty) — one row per order, never two. */
const rowsFromItem = async (itemId: string) => {
  const rows = await queryAll<{ orderNo: string; n: number }>(
    client.db,
    sql`SELECT po.order_no AS "orderNo", COUNT(*)::int AS n
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE a.receiving_invoice_item_id = ${itemId}
        GROUP BY po.order_no ORDER BY po.order_no`
  );
  return Object.fromEntries(rows.map((r) => [r.orderNo, r.n]));
};

const reallocItemId = async (receivingOrderId: string) =>
  (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${receivingOrderId} AND rii.part_no = 'REALLOC-P1'`
  ))!.id;

const postRealloc = (receivingOrderId: string, itemId: string, rows: { pickingItemId: string; qty: number }[]) =>
  req(`/admin/receiving-orders/${receivingOrderId}/items/${itemId}/reallocate-demand`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rows }),
  });

/** Holdings of `itemId` on each picking item, straight from allocations. */
const fromItem = async (itemId: string) => {
  const rows = await queryAll<{ orderNo: string; qty: number }>(
    client.db,
    sql`SELECT po.order_no AS "orderNo", SUM(a.qty)::int AS qty
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE a.receiving_invoice_item_id = ${itemId}
        GROUP BY po.order_no ORDER BY po.order_no`
  );
  return Object.fromEntries(rows.map((r) => [r.orderNo, r.qty]));
};

/**
 * seedScenario receives 1000 of REALLOC-P1 and creates SO-RA-001 (600, priority
 * 1) + SO-RA-002 (400, priority 2). We add SO-RA-003 (200, priority 3) so the
 * form has three rows totalling 1200 of demand against a 1000 pool — enough
 * headroom to prove the form can place the pool differently from the engine's
 * greedy priority fill.
 */
async function reallocFixture() {
  await reseed(client);
  const { orderA, orderB, receivingOrderId } = await seedScenario();
  const orderC = randomUUID();
  await insertPickingOrder(client.db, orderC, {
    order: { orderNo: "SO-RA-003", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "REALLOC-P1", qty: 200 }],
  });
  await clearAllocations();
  return {
    orderA,
    orderB,
    receivingOrderId,
    itemId: await reallocItemId(receivingOrderId),
    itemA: await itemIdOf(orderA),
    itemB: await itemIdOf(orderB),
    itemC: await itemIdOf(orderC),
  };
}

test("reallocate-demand: places the pool differently from the engine's priority fill", async () => {
  const { receivingOrderId, itemId, itemA, itemB, itemC } = await reallocFixture();

  // The engine's greedy fill would give priority-1 SO-RA-001 its full 600.
  // The admin places the whole 1000 pool as 400/400/200 instead, and it sticks:
  // a manual pin is preserved by the wipe/rebuild and nothing is left over for
  // the engine to re-distribute.
  const res = await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 400 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 200 },
  ]);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.available, 1000); // receivedQty - pickedQty
  assert.equal(body.fromItemQty, 1000);
  assert.equal(body.changed.length, 3);

  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 400, "SO-RA-002": 400, "SO-RA-003": 200 });
  const item = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT allocated_qty AS qty FROM picking_items WHERE id = ${itemA}`
  );
  assert.equal(item!.qty, 400);
});

test("reallocate-demand: raising an already-allocated row above its old remaining", async () => {
  const { receivingOrderId, itemId, itemA, itemB, itemC } = await reallocFixture();

  // SO-RA-001 is fully allocated by the engine — the case the old per-row form
  // could not act on (its input was capped at remainingQty and disabled at 0).
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 600 },
    { pickingItemId: itemB, qty: 400 },
  ]);
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 600, "SO-RA-002": 400 });

  // Take 200 from SO-RA-001 (down to its 400) and give it to SO-RA-003, which
  // only the admin can satisfy that way: the engine's priority order would
  // never hand SO-RA-003 stock while SO-RA-001 is short.
  const res = await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 400 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 200 },
  ]);
  assert.equal(res.status, 200);
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 400, "SO-RA-002": 400, "SO-RA-003": 200 });
});

test("reallocate-demand: raising a row amends its allocation line instead of adding one", async () => {
  const { receivingOrderId, itemId, itemA, itemB, itemC } = await reallocFixture();
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 400 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 200 },
  ]);
  assert.deepEqual(await rowsFromItem(itemId), { "SO-RA-001": 1, "SO-RA-002": 1, "SO-RA-003": 1 });

  // Raise SO-RA-001 by 200, taking 200 off SO-RA-003. Each order must still be
  // exactly ONE allocation line — a duplicate row would render as a second
  // line in the per-allocation list on the receiving/picking detail pages.
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 600 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 0 },
  ]);
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 600, "SO-RA-002": 400 });
  assert.deepEqual(await rowsFromItem(itemId), { "SO-RA-001": 1, "SO-RA-002": 1 });

  // Move again — still one line per order, every time.
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 600 },
    { pickingItemId: itemB, qty: 200 },
    { pickingItemId: itemC, qty: 200 },
  ]);
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 600, "SO-RA-002": 200, "SO-RA-003": 200 });
  assert.deepEqual(await rowsFromItem(itemId), { "SO-RA-001": 1, "SO-RA-002": 1, "SO-RA-003": 1 });

  // Every surviving row is a pin, so a recompute keeps them.
  const nonManual = await queryAll<{ n: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS n FROM allocations WHERE receiving_invoice_item_id = ${itemId} AND manual = false`
  );
  assert.equal(nonManual[0].n, 0);
});

test("reallocate-demand: leaving qty unplaced lets the engine redistribute it", async () => {
  const { receivingOrderId, itemId, itemA, itemB } = await reallocFixture();

  // Only 400 of the 1000 pool is placed. SO-RA-001 still has uncovered demand,
  // so the post-commit recompute hands it the 600 that was left over — this is
  // why the form's real power is placing the whole pool, not starving a row.
  const res = await postRealloc(receivingOrderId, itemId, [{ pickingItemId: itemB, qty: 400 }]);
  assert.equal(res.status, 200);
  const after = await fromItem(itemId);
  assert.equal(after["SO-RA-002"], 400);
  assert.equal(after["SO-RA-001"], 600);
});

test("reallocate-demand: qty 0 releases the row entirely", async () => {
  const { receivingOrderId, itemId, itemA, itemB, itemC } = await reallocFixture();
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 400 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 200 },
  ]);

  // Release SO-RA-003 and give its 200 to SO-RA-001 — still the whole pool, so
  // the result holds after the recompute.
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 600 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 0 },
  ]);
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 600, "SO-RA-002": 400 });
  const ledger = await queryAll<{ qtyDelta: number }>(
    client.db,
    sql`SELECT qty_delta AS "qtyDelta" FROM inventory_transactions
        WHERE receiving_invoice_item_id = ${itemId} AND txn_reason = 'admin: reallocate'
        ORDER BY txn_at, id`
  );
  // 200 released from SO-RA-003 and 200 taken by SO-RA-001 — both signed.
  assert.ok(ledger.some((l) => l.qtyDelta === -200), "release row");
  assert.ok(ledger.some((l) => l.qtyDelta === 200), "add row");
});

test("reallocate-demand: rejecting the pool changes nothing (all-or-nothing)", async () => {
  const { receivingOrderId, itemId, itemA, itemB, itemC } = await reallocFixture();
  // Deterministic setup: place the whole pool so the recompute can't shift it.
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 600 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 0 },
  ]);

  // 600 + 400 + 200 = 1200 > the item's 1000.
  const res = await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 600 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 200 },
  ]);
  assert.equal(res.status, 409);
  const body = JSON.parse(await res.text());
  assert.equal(body.error, "insufficient_available");
  assert.equal(body.plannedTotal, 1200);
  assert.equal(body.available, 1000);
  // Nothing moved — not even the valid rows in the same batch.
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 600, "SO-RA-002": 400 });
});

test("reallocate-demand: a row over its own requirement rejects the whole batch", async () => {
  const { receivingOrderId, itemId, itemA, itemB } = await reallocFixture();

  // SO-RA-001 only needs 600.
  const res = await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 601 },
    { pickingItemId: itemB, qty: 100 },
  ]);
  assert.equal(res.status, 409);
  const body = JSON.parse(await res.text());
  assert.equal(body.error, "reallocate_rejected");
  assert.deepEqual(body.rows, [{ pickingItemId: itemA, orderNo: "SO-RA-001", reason: "over_allocation" }]);
  assert.deepEqual(await fromItem(itemId), {});
});

test("reallocate-demand: a work-locked order rejects the whole batch with per-row reasons", async () => {
  const { orderB, receivingOrderId, itemId, itemA, itemB } = await reallocFixture();
  await req(`/picking-orders/${orderB}/work-lock`, { method: "POST" });

  const res = await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 200 },
    { pickingItemId: itemB, qty: 200 },
  ]);
  assert.equal(res.status, 409);
  const body = JSON.parse(await res.text());
  assert.equal(body.error, "reallocate_rejected");
  assert.deepEqual(body.rows, [{ pickingItemId: itemB, orderNo: "SO-RA-002", reason: "lock_held" }]);

  // The unlocked row in the same batch did not commit.
  assert.deepEqual(await fromItem(itemId), {});

  // part-demand surfaces the lock so the form can grey the row up front.
  const demand = await (
    await req(`/admin/part-demand?partNo=REALLOC-P1&fromReceivingItemId=${itemId}`)
  ).json();
  const rowB = demand.demand.find((d: any) => d.pickingItemId === itemB);
  assert.equal(rowB.locked, true);
  assert.ok(rowB.workingByName);
});

test("reallocate-demand: untouched rows keep their qty and still consume the pool", async () => {
  const { receivingOrderId, itemId, itemA, itemB, itemC } = await reallocFixture();
  // Deterministic setup: the whole 1000 pool placed on two rows.
  await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 600 },
    { pickingItemId: itemB, qty: 400 },
    { pickingItemId: itemC, qty: 0 },
  ]);
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 600, "SO-RA-002": 400 });

  // A call naming ONLY SO-RA-003: if the untouched rows were ignored the pool
  // would look empty and this would succeed. They are counted, so it is 1100
  // against 1000 and the whole batch is refused.
  const res = await postRealloc(receivingOrderId, itemId, [{ pickingItemId: itemC, qty: 100 }]);
  assert.equal(res.status, 409);
  assert.equal(JSON.parse(await res.text()).error, "insufficient_available");
  assert.deepEqual(await fromItem(itemId), { "SO-RA-001": 600, "SO-RA-002": 400 });
});

test("reallocate-demand: 404 for an item that isn't on the order, 400 for a bad qty", async () => {
  const { receivingOrderId, itemId, itemA } = await reallocFixture();
  const other = await req(`/admin/receiving-orders/${randomUUID()}/items/${itemA}/reallocate-demand`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rows: [{ pickingItemId: itemA, qty: 10 }] }),
  });
  assert.equal(other.status, 404);

  const bad = await postRealloc(receivingOrderId, itemId, [{ pickingItemId: itemA, qty: -1 }]);
  assert.equal(bad.status, 400);
  const dup = await postRealloc(receivingOrderId, itemId, [
    { pickingItemId: itemA, qty: 10 },
    { pickingItemId: itemA, qty: 20 },
  ]);
  assert.equal(dup.status, 400);
});

// --- POST .../allocate-form: ONE Confirm for the whole availability form ---

const postForm = (orderId: string, itemId: string, rows: unknown[]) =>
  req(`/admin/picking-orders/${orderId}/items/${itemId}/allocate-form`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rows }),
  });

/** Allocation rows for one picking item: one line per source, never two. */
const formRows = (itemId: string) =>
  queryAll<{ lotId: string | null; qty: number; manual: boolean }>(
    client.db,
    sql`SELECT inventory_lot_id AS "lotId", qty, manual FROM allocations
        WHERE picking_item_id = ${itemId} ORDER BY inventory_lot_id`
  );

const lotAllocated = async (lotId: string) =>
  (await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT allocated_qty AS qty FROM inventory_lots WHERE id = ${lotId}`
  ))!.qty;

test("allocate-form: applies every row at once and amends rather than duplicates", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-FORM-1", "REALLOC-P1", 1000);
  await insertLot("LOT-FORM-2", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);

  const split = await postForm(orderA, itemId, [
    { inventoryLotId: "LOT-FORM-1", qty: 300 },
    { inventoryLotId: "LOT-FORM-2", qty: 300 },
  ]);
  assert.equal(split.status, 200);
  assert.equal((await formRows(itemId)).reduce((s, r) => s + r.qty, 0), 600);
  assert.equal(await lotAllocated("LOT-FORM-1"), 300);
  assert.equal(await lotAllocated("LOT-FORM-2"), 300);

  // Move everything onto LOT-FORM-1: grown in place, never a second line.
  const move = await postForm(orderA, itemId, [
    { inventoryLotId: "LOT-FORM-1", qty: 600 },
    { inventoryLotId: "LOT-FORM-2", qty: 0 },
  ]);
  assert.equal(move.status, 200);
  const after = await formRows(itemId);
  assert.deepEqual(
    after.map((r) => [r.lotId, r.qty]),
    [["LOT-FORM-1", 600]]
  );
  assert.equal(await lotAllocated("LOT-FORM-1"), 600);
  assert.equal(await lotAllocated("LOT-FORM-2"), 0);
  // Every surviving row is a pin, so a recompute keeps it.
  assert.ok(after.every((r) => r.manual));
});

test("allocate-form: rows left out of the payload keep their current qty", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-FORM-3", "REALLOC-P1", 1000);
  await insertLot("LOT-FORM-4", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);

  assert.equal((await postForm(orderA, itemId, [{ inventoryLotId: "LOT-FORM-3", qty: 250 }])).status, 200);
  assert.equal((await postForm(orderA, itemId, [{ inventoryLotId: "LOT-FORM-4", qty: 150 }])).status, 200);
  assert.deepEqual(
    (await formRows(itemId)).map((r) => [r.lotId, r.qty]),
    [["LOT-FORM-3", 250], ["LOT-FORM-4", 150]]
  );

  // The date-code / match filters can hide a source — they must never release it.
  assert.equal((await postForm(orderA, itemId, [])).status, 200);
  assert.equal((await formRows(itemId)).reduce((s, r) => s + r.qty, 0), 400);
});

test("allocate-form: a rejected row rolls the whole batch back", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-FORM-5", "REALLOC-P1", 1000);
  await insertLot("LOT-FORM-6", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);

  // 600 is the item's whole open qty; the extra 1 invalidates the batch, so
  // the 600 that was valid must NOT be applied either.
  const over = await postForm(orderA, itemId, [
    { inventoryLotId: "LOT-FORM-5", qty: 600 },
    { inventoryLotId: "LOT-FORM-6", qty: 1 },
  ]);
  assert.equal(over.status, 409);
  const body = await over.json();
  assert.equal(body.error, "over_allocation");
  assert.equal(body.openQty, 600);
  assert.equal(await lotAllocated("LOT-FORM-5"), 0);
  assert.equal(await lotAllocated("LOT-FORM-6"), 0);
  assert.equal((await formRows(itemId)).length, 0);
});

test("allocate-form: validation and per-row rejection reasons", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-FORM-7", "REALLOC-P1", 1000);
  await insertLot("LOT-FORM-8", "REALLOC-P1", 100); // short source
  const itemId = await itemIdOf(orderA);

  assert.equal((await postForm(orderA, itemId, [{ qty: 10 }])).status, 400); // source_required
  assert.equal(
    (
      await postForm(orderA, itemId, [
        { inventoryLotId: "LOT-FORM-7", receivingInvoiceItemId: "x", qty: 10 },
      ])
    ).status,
    400
  );
  assert.equal((await postForm(orderA, itemId, [{ inventoryLotId: "LOT-FORM-7", qty: -1 }])).status, 400);
  assert.equal(
    (
      await postForm(orderA, itemId, [
        { inventoryLotId: "LOT-FORM-7", qty: 1 },
        { inventoryLotId: "LOT-FORM-7", qty: 2 },
      ])
    ).status,
    400
  ); // duplicate_source
  assert.equal((await postForm(orderA, itemId, [{ inventoryLotId: "NO-SUCH-LOT", qty: 1 }])).status, 404);

  // A row past its source's availability, without override, rejects the batch
  // with a key the form can hang on the offending row.
  const rejected = await postForm(orderA, itemId, [
    { inventoryLotId: "LOT-FORM-7", qty: 100 },
    { inventoryLotId: "LOT-FORM-8", qty: 500 },
  ]);
  assert.equal(rejected.status, 409);
  const body = await rejected.json();
  assert.equal(body.error, "allocate_rejected");
  assert.deepEqual(body.rows, [{ key: "l:LOT-FORM-8", reason: "insufficient_available" }]);
  assert.equal((await formRows(itemId)).length, 0);
});

test("allocate-form: an override row reclaims other orders' stock in the same call", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedStealScenario("LOT-FORM-9", 500);
  const itemB = await itemIdOf(orderB);

  const res = await postForm(orderB, itemB, [
    { inventoryLotId: "LOT-FORM-9", qty: 400, override: true },
  ]);
  assert.equal(res.status, 200);

  assert.deepEqual(
    (await formRows(itemB)).map((r) => [r.lotId, r.qty, r.manual]),
    [["LOT-FORM-9", 400, true]]
  );
  const aRows = await queryAll<{ qty: number }>(
    client.db,
    sql`SELECT a.qty FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        WHERE pi.picking_order_id = ${orderA} AND a.inventory_lot_id = 'LOT-FORM-9'`
  );
  assert.equal(aRows.reduce((s, r) => s + r.qty, 0), 100);
  assert.equal(await lotAllocated("LOT-FORM-9"), 500);
});

test("allocate-form: 404 for an unknown order or item, 409 when a PDA holds the lock", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-FORM-10", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);
  const row = [{ inventoryLotId: "LOT-FORM-10", qty: 1 }];

  assert.equal((await postForm(randomUUID(), itemId, row)).status, 404);
  assert.equal((await postForm(orderA, randomUUID(), row)).status, 404);

  const operator = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderA}`
  );
  const locked = await postForm(orderA, itemId, row);
  assert.equal(locked.status, 409);
  assert.match(await locked.text(), /lock_held/);
});

// --- Shelf-FK orphan lots ---------------------------------------------------
// Upstream sync writes inventory_lots past the shelves FK (replication-role
// writes), so a lot can point at a shelf code the layout table doesn't know.
// The engine excludes such lots; the admin manual-allocate paths must reject
// new pins on them instead of crashing on the inventory_transactions shelf FK.

// Mirror the replication-role write: SET LOCAL bypasses the FK inside the tx.
const insertOrphanLot = (id: string, partNo: string, qty: number) =>
  client.db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
    await tx.execute(sql`
      INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
      VALUES (${id}, ${partNo}, '2001', 'NOSUCHSHELF', ${id + "-BOX"}, 2, 'STORE1', ${qty}, now(), now())
    `);
  });

test("allocate-form: a lot on an unknown shelf rejects with shelf_not_found, batch rolls back", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertOrphanLot("LOT-ORPHAN-1", "REALLOC-P1", 1000);
  await insertLot("LOT-FORM-11", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);

  const res = await postForm(orderA, itemId, [
    { inventoryLotId: "LOT-ORPHAN-1", qty: 100 },
    { inventoryLotId: "LOT-FORM-11", qty: 100 },
  ]);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, "allocate_rejected");
  assert.deepEqual(body.rows, [{ key: "l:LOT-ORPHAN-1", reason: "shelf_not_found" }]);
  // The valid row goes down with the batch (all-or-nothing).
  assert.equal((await formRows(itemId)).length, 0);
  assert.equal(await lotAllocated("LOT-FORM-11"), 0);

  // The availability lookup flags the row so the dialog can warn about it.
  const avail = await (await req(`/admin/part-availability?partNo=REALLOC-P1`)).json();
  assert.equal(avail.stock.find((s: { lotId: string }) => s.lotId === "LOT-ORPHAN-1").shelfKnown, false);
  assert.equal(avail.stock.find((s: { lotId: string }) => s.lotId === "LOT-FORM-11").shelfKnown, true);
});

test("manual-allocate: 409 shelf_not_found for a lot on an unknown shelf", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertOrphanLot("LOT-ORPHAN-2", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 100, inventoryLotId: "LOT-ORPHAN-2" }),
  });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /shelf_not_found/);
  assert.equal((await formRows(itemId)).length, 0);
});

test("remove-allocation: a legacy pin on an orphan-shelf lot releases with a NULL-shelf ledger row", async () => {
  await reseed(client);
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertOrphanLot("LOT-ORPHAN-3", "REALLOC-P1", 1000);
  const itemId = await itemIdOf(orderA);
  // A pin created before the guard existed.
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, manual, created_date, last_update_date)
    VALUES ('ALLOC-ORPHAN-1', ${itemId}, 'LOT-ORPHAN-3', 100, true, now(), now())
  `);

  const res = await req(`/admin/picking-orders/${orderA}/items/${itemId}/allocations/ALLOC-ORPHAN-1`, { method: "DELETE" });
  assert.equal(res.status, 200);

  const txn = await queryGet<{ shelfCode: string | null; qtyDelta: number }>(
    client.db,
    sql`SELECT shelf_code AS "shelfCode", qty_delta AS "qtyDelta" FROM inventory_transactions
        WHERE reference_id = 'ALLOC-ORPHAN-1' ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(txn!.shelfCode, null);
  assert.equal(txn!.qtyDelta, -100);
});

// --- POST /admin/picking-orders/:id/allocate-group ---------------------------
// The availability modal opened from the GROUPED items view: each row's qty is
// the desired final GROUP total from that source for every line sharing the
// part_no (spec 2026-10-14-admin-picking-group-allocate-design.md). Growth
// fills the lines in line order, shrink releases from the last line backwards.

const postGroup = (orderId: string, partNo: string, rows: unknown[]) =>
  req(`/admin/picking-orders/${orderId}/allocate-group`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ partNo, rows }),
  });

/** Per-line allocation rows for one part on one order, in line order. */
const groupRows = (orderId: string, partNo: string) =>
  queryAll<{ lineNumber: number | null; lotId: string | null; qty: number; manual: boolean }>(
    client.db,
    sql`SELECT pi.line_number AS "lineNumber", a.inventory_lot_id AS "lotId", a.qty, a.manual
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        WHERE pi.picking_order_id = ${orderId} AND pi.part_no = ${partNo}
        ORDER BY pi.line_number ASC NULLS LAST, a.inventory_lot_id`
  );

// One order whose three lines share REALLOC-P1: 200 / 300 / 100 (total 600).
async function groupFixture() {
  await reseed(client);
  await seedScenario();
  await clearAllocations();
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-GRP-001", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "REALLOC-P1", qty: 200, lineNumber: 1 },
      { partNo: "REALLOC-P1", qty: 300, lineNumber: 2 },
      { partNo: "REALLOC-P1", qty: 100, lineNumber: 3 },
    ],
  });
  return { orderId };
}

test("allocate-group: growth fills the lines in line order", async () => {
  const { orderId } = await groupFixture();
  await insertLot("LOT-GRP-1", "REALLOC-P1", 1000);

  const res = await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-1", qty: 400 }]);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.itemIds.length, 3);
  assert.equal(body.openQty, 600);
  assert.equal(body.allocated, 400);

  // 400 fills line 1 (200) then line 2 (200 of its 300); line 3 stays empty.
  const rows = await groupRows(orderId, "REALLOC-P1");
  assert.deepEqual(
    rows.map((r) => [r.lineNumber, r.lotId, r.qty, r.manual]),
    [
      [1, "LOT-GRP-1", 200, true],
      [2, "LOT-GRP-1", 200, true],
    ]
  );
  assert.equal(await lotAllocated("LOT-GRP-1"), 400);

  const audit = await queryGet<{ metadata: { action?: string; partNo?: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderId}
          AND metadata->>'action' = 'allocate_group'`
  );
  assert.ok(audit);
  assert.equal(audit!.metadata.partNo, "REALLOC-P1");
});

test("allocate-group: shrink releases from the last line backwards", async () => {
  const { orderId } = await groupFixture();
  await insertLot("LOT-GRP-2", "REALLOC-P1", 1000);
  assert.equal((await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-2", qty: 400 }])).status, 200);

  // Down to 250: line 3 is empty, so line 2 gives back 150; line 1 is untouched.
  const res = await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-2", qty: 250 }]);
  assert.equal(res.status, 200);
  assert.deepEqual(
    (await groupRows(orderId, "REALLOC-P1")).map((r) => [r.lineNumber, r.qty]),
    [
      [1, 200],
      [2, 50],
    ]
  );

  // Zero releases the group from the source entirely.
  assert.equal((await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-2", qty: 0 }])).status, 200);
  assert.equal((await groupRows(orderId, "REALLOC-P1")).length, 0);
  assert.equal(await lotAllocated("LOT-GRP-2"), 0);
});

test("allocate-group: unmentioned sources keep their qty", async () => {
  const { orderId } = await groupFixture();
  await insertLot("LOT-GRP-3", "REALLOC-P1", 1000);
  await insertLot("LOT-GRP-4", "REALLOC-P1", 1000);
  assert.equal((await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-3", qty: 200 }])).status, 200);

  // The date-code / match filters can hide a source — it must survive a submit
  // that never mentions it.
  const res = await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-4", qty: 100 }]);
  assert.equal(res.status, 200);
  assert.deepEqual(
    (await groupRows(orderId, "REALLOC-P1")).map((r) => [r.lineNumber, r.lotId, r.qty]),
    [
      [1, "LOT-GRP-3", 200],
      [2, "LOT-GRP-4", 100],
    ]
  );
});

test("allocate-group: over-allocation rejects with group sums and rolls back", async () => {
  const { orderId } = await groupFixture();
  await insertLot("LOT-GRP-5", "REALLOC-P1", 1000);
  await insertLot("LOT-GRP-6", "REALLOC-P1", 1000);

  // 600 is the group's whole open qty; the extra 1 invalidates the batch.
  const res = await postGroup(orderId, "REALLOC-P1", [
    { inventoryLotId: "LOT-GRP-5", qty: 600 },
    { inventoryLotId: "LOT-GRP-6", qty: 1 },
  ]);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, "over_allocation");
  assert.equal(body.openQty, 600);
  assert.equal(body.allocated, 601);
  assert.equal((await groupRows(orderId, "REALLOC-P1")).length, 0);
  assert.equal(await lotAllocated("LOT-GRP-5"), 0);
});

test("allocate-group: a line's picked packages still cap its headroom", async () => {
  const { orderId } = await groupFixture();
  await insertLot("LOT-GRP-7", "REALLOC-P1", 1000);
  const line1 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND line_number = 1`
  );
  // 150 of line 1's 200 is already packed — only 50 of headroom remains.
  await client.db.execute(sql`
    INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
    VALUES ('PKG-GRP-1', ${line1!.id}, (SELECT part_no FROM picking_items WHERE id = ${line1!.id}), ${orderId}, 'inventory_lot', 'LOT-GRP-7', 150, now(), now())
  `);

  // 450 = 50 + 300 + 100: line 1 caps at its remaining 50, the rest flows on.
  const res = await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-7", qty: 450 }]);
  assert.equal(res.status, 200);
  assert.deepEqual(
    (await groupRows(orderId, "REALLOC-P1")).map((r) => [r.lineNumber, r.qty]),
    [
      [1, 50],
      [2, 300],
      [3, 100],
    ]
  );

  // One more piece than the open 450 is an over-allocation.
  const over = await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-7", qty: 451 }]);
  assert.equal(over.status, 409);
  assert.equal((await over.json()).error, "over_allocation");
});

test("allocate-group: 404 when no line carries the part; 409 lock_held", async () => {
  const { orderId } = await groupFixture();
  await insertLot("LOT-GRP-8", "REALLOC-P1", 1000);

  const noPart = await postGroup(orderId, "NO-SUCH-PART", [{ inventoryLotId: "LOT-GRP-8", qty: 1 }]);
  assert.equal(noPart.status, 404);
  assert.match(await noPart.text(), /picking_item_not_found/);

  const operator = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderId}`
  );
  const locked = await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-8", qty: 1 }]);
  assert.equal(locked.status, 409);
  assert.match(await locked.text(), /lock_held/);
});

test("allocate-group: override reclaims from other orders but never from the group itself", async () => {
  await reseed(client);
  // orderA (600) auto-holds the whole 500 lot after allocateAll; the group's
  // own REALLOC-P1 lines must not be treated as steal victims.
  const { orderA } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-GRP-9", "REALLOC-P1", 500);
  await allocateAll(client.db);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-GRP-002", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "REALLOC-P1", qty: 100, lineNumber: 1 },
      { partNo: "REALLOC-P1", qty: 100, lineNumber: 2 },
    ],
  });
  await clearAllocations(); // wipe engine rows again (group order included)
  // Give orderA back its 500 auto hold and pin 50 on the group's line 1.
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, manual, created_date, last_update_date)
    SELECT 'ALLOC-GRP-A', id, 'LOT-GRP-9', 500, false, now(), now() FROM picking_items
    WHERE picking_order_id = ${orderA}
  `);
  await recomputeLot(client.db, "LOT-GRP-9");
  const line1 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND line_number = 1`
  );
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, manual, created_date, last_update_date)
    VALUES ('ALLOC-GRP-L1', ${line1!.id}, 'LOT-GRP-9', 50, false, now(), now())
  `);
  await recomputeLot(client.db, "LOT-GRP-9");

  // Group total 150 = current 50 + 100 growth. The lot is oversubscribed
  // (500 orderA + 50 group = 550 on a 500 lot → availability −50), so the
  // shortfall is 150 — reclaimed from orderA, never from the group's own 50.
  // Growth fills line 1 first: headroom there is 50 (100 qty − 50 held), so
  // the 100 delta lands 50 on line 1 (final 100) and 50 on line 2.
  const res = await postGroup(orderId, "REALLOC-P1", [{ inventoryLotId: "LOT-GRP-9", qty: 150, override: true }]);
  assert.equal(res.status, 200);
  assert.deepEqual(
    (await groupRows(orderId, "REALLOC-P1")).map((r) => [r.lineNumber, r.qty, r.manual]),
    [
      [1, 100, true],
      [2, 50, true],
    ]
  );
  const victim = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE id = 'ALLOC-GRP-A'`
  );
  assert.equal(victim!.qty, 350);
  assert.equal(await lotAllocated("LOT-GRP-9"), 500);
});


// --- GET /admin/part-allocations --------------------------------------------
// Per-order breakdown of every allocation row holding a part (spec
// 2026-10-14-admin-cross-order-allocation-control-design.md).

const eventsOfType = async (type: string) =>
  queryAll<{ id: number; topics: string[]; data: any }>(
    client.db,
    sql`SELECT id, topics, data FROM app_events WHERE type = ${type} ORDER BY id`
  );

test("part-allocations: per-order breakdown with manual, source location and locked flags", async () => {
  await reseed(client);
  const { orderA, orderB, orderC, receivingOrderId } = await seedScenario();
  const itemA = await itemIdOf(orderA);
  await clearAllocations();
  // 600 = exactly orderA's demand: A takes the lot (200 pin + 400 auto), B the
  // receiving carton, C an order-level receiving pin (REALLOC-P2 has no ctn).
  await insertLot("LOT-PA-1", "REALLOC-P1", 600);
  const pin = await req(`/admin/picking-orders/${orderA}/items/${itemA}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty: 200, inventoryLotId: "LOT-PA-1" }),
  });
  assert.equal(pin.status, 200);
  await allocateAll(client.db);

  const res = await req(`/admin/part-allocations?partNo=REALLOC-P1`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.allocations.length, 3);
  const row = body.allocations.find((r: any) => r.manual);
  assert.equal(row.allocationId, (await pin.json()).allocationId);
  assert.equal(row.pickingOrderId, orderA);
  assert.equal(row.orderNo, "SO-RA-001");
  assert.equal(row.orderStatus, "pending");
  assert.equal(row.pickingItemId, itemA);
  assert.equal(row.partNo, "REALLOC-P1");
  assert.equal(row.qty, 200);
  assert.equal(row.sourceType, "lot");
  assert.equal(row.inventoryLotId, "LOT-PA-1");
  assert.equal(row.receivingInvoiceItemId, null);
  assert.equal(row.orgId, 2);
  assert.equal(row.subInventoryCode, "STORE1");
  assert.equal(row.shelfCode, "A0405");
  assert.ok(row.shelfDisplayName);
  assert.equal(row.locked, false);
  assert.equal(row.workingByName, null);

  // The receiving-item source: NULL lot location, ctn as boxId.
  const rowB = body.allocations.find((r: any) => r.pickingOrderId === orderB);
  assert.equal(rowB.sourceType, "receiving-item");
  assert.equal(rowB.shelfCode, null);
  assert.equal(rowB.boxId, "9001");
  assert.equal(rowB.orgId, 2);
  assert.equal(rowB.subInventoryCode, "STORE1");
  assert.equal(rowB.locked, false);

  // Order-level receiving source (no ctn on the REALLOC-P2 line).
  const resP2 = await req(`/admin/part-allocations?partNo=REALLOC-P2`);
  const rowsP2 = (await resP2.json()).allocations;
  assert.equal(rowsP2.length, 1);
  assert.equal(rowsP2[0].sourceType, "receiving-order");
  assert.equal(rowsP2[0].receivingOrderId, receivingOrderId);
  assert.equal(rowsP2[0].pickingOrderId, orderC);
  assert.equal(rowsP2[0].orgId, 2);
  assert.equal(rowsP2[0].subInventoryCode, "STORE1");

  // Lock orderB → the row reports locked + the holder's display name.
  const operator = await queryGet<{ id: string; displayName: string }>(
    client.db,
    sql`SELECT id, display_name AS "displayName" FROM users WHERE username = 'operator'`
  );
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderB}`
  );
  const res3 = await req(`/admin/part-allocations?partNo=REALLOC-P1`);
  const rowBLocked = (await res3.json()).allocations.find((r: any) => r.pickingOrderId === orderB);
  assert.equal(rowBLocked.locked, true);
  assert.equal(rowBLocked.workingByName, operator!.displayName);

  const res400 = await req(`/admin/part-allocations`);
  assert.equal(res400.status, 400);
  assert.match(await res400.text(), /part_no_required/);
});

// --- POST /admin/picking-orders/:id/items/:itemId/allocations/transfer ------

const pinLot = async (orderId: string, itemId: string, lotId: string, qty: number) => {
  const res = await req(`/admin/picking-orders/${orderId}/items/${itemId}/allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ qty, inventoryLotId: lotId }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { allocationId: string };
};

const postTransfer = (orderId: string, itemId: string, body: unknown) =>
  req(`/admin/picking-orders/${orderId}/items/${itemId}/allocations/transfer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("transfer: full qty moves a manual source pin onto the target and survives allocateAll", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-TF-1", "REALLOC-P1", 1000);
  const itemA = await itemIdOf(orderA);
  const itemB = await itemIdOf(orderB);
  const { allocationId: sourceAllocId } = await pinLot(orderB, itemB, "LOT-TF-1", 300);

  const eventsBefore = await eventsOfType("allocation.computed");
  const res = await postTransfer(orderA, itemA, { allocationId: sourceAllocId });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.pickingItemId, itemA);
  assert.equal(body.qty, 300);
  assert.ok(body.allocationId);

  // Source row deleted outright; the target row is one manual pin.
  assert.ok(!(await queryGet(client.db, sql`SELECT id FROM allocations WHERE id = ${sourceAllocId}`)));
  const target = await queryGet<{ qty: number; manual: boolean }>(
    client.db,
    sql`SELECT qty, manual FROM allocations WHERE id = ${body.allocationId}`
  );
  assert.ok(target);
  assert.equal(target!.qty, 300);
  assert.equal(target!.manual, true);
  const lot = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-TF-1'`
  );
  assert.equal(lot!.allocatedQty, 300);

  // RESERVE ledger rows on both sides with the new txn reasons.
  const out = await queryGet<{ qtyDelta: number; referenceId: string }>(
    client.db,
    sql`SELECT qty_delta AS "qtyDelta", reference_id AS "referenceId" FROM inventory_transactions
        WHERE txn_reason = 'admin: transfer out' AND qty_delta = -300`
  );
  assert.ok(out);
  assert.equal(out!.referenceId, sourceAllocId);
  const inn = await queryGet<{ qtyDelta: number; referenceId: string }>(
    client.db,
    sql`SELECT qty_delta AS "qtyDelta", reference_id AS "referenceId" FROM inventory_transactions
        WHERE txn_reason = 'admin: transfer in' AND qty_delta = 300`
  );
  assert.ok(inn);
  assert.equal(inn!.referenceId, body.allocationId);

  // Audit entries on BOTH orders with before/after qtys.
  const outAudit = await queryGet<{ metadata: Record<string, unknown> }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderB}
          AND metadata->>'action' = 'allocation_transferred_out'`
  );
  assert.ok(outAudit);
  assert.equal(outAudit!.metadata.qty, 300);
  assert.equal(outAudit!.metadata.beforeQty, 300);
  assert.equal(outAudit!.metadata.afterQty, 0);
  assert.equal(outAudit!.metadata.targetOrderId, orderA);
  const inAudit = await queryGet<{ metadata: Record<string, unknown> }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderA}
          AND metadata->>'action' = 'allocation_transferred_in'`
  );
  assert.ok(inAudit);
  assert.equal(inAudit!.metadata.qty, 300);
  assert.equal(inAudit!.metadata.beforeQty, 0);
  assert.equal(inAudit!.metadata.afterQty, 300);

  // One allocation.computed SSE event on /picking-orders.
  const eventsAfter = await eventsOfType("allocation.computed");
  assert.equal(eventsAfter.length, eventsBefore.length + 1);
  assert.deepEqual(eventsAfter[eventsAfter.length - 1]!.topics, ["/picking-orders"]);
  assert.equal(eventsAfter[eventsAfter.length - 1]!.data.action, "transferred");

  // The pin survives a full wipe/rebuild: orderA gets 300 more auto, orderB
  // its 400 — the lot is exactly covered (300 pin + 300 auto + 400 auto).
  await allocateAll(client.db);
  const pinAfter = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE id = ${body.allocationId} AND manual`
  );
  assert.ok(pinAfter);
  assert.equal(pinAfter!.qty, 300);
  const lotAfter = await queryGet<{ allocatedQty: number }>(
    client.db,
    sql`SELECT allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = 'LOT-TF-1'`
  );
  assert.equal(lotAfter!.allocatedQty, 1000);
});

test("transfer: partial qty shrinks the source and amends the target's row on the same source", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-TF-2", "REALLOC-P1", 1000);
  const itemA = await itemIdOf(orderA);
  const itemB = await itemIdOf(orderB);
  const { allocationId: targetRow } = await pinLot(orderA, itemA, "LOT-TF-2", 100);
  const { allocationId: sourceAllocId } = await pinLot(orderB, itemB, "LOT-TF-2", 200);

  const res = await postTransfer(orderA, itemA, { allocationId: sourceAllocId, qty: 50 });
  assert.equal(res.status, 200);
  const body = await res.json();
  // Amended, not inserted: same allocation id, one line per (item, source).
  assert.equal(body.allocationId, targetRow);
  const target = await queryGet<{ qty: number; manual: boolean }>(
    client.db,
    sql`SELECT qty, manual FROM allocations WHERE id = ${targetRow}`
  );
  assert.equal(target!.qty, 150);
  assert.equal(target!.manual, true);
  const source = await queryGet<{ qty: number; manual: boolean }>(
    client.db,
    sql`SELECT qty, manual FROM allocations WHERE id = ${sourceAllocId}`
  );
  assert.ok(source);
  assert.equal(source!.qty, 150);
  const rowCount = await queryGet<{ n: number }>(
    client.db,
    sql`SELECT count(*)::int AS n FROM allocations WHERE picking_item_id = ${itemA} AND inventory_lot_id = 'LOT-TF-2'`
  );
  assert.equal(rowCount!.n, 1);
  // The transfer moves qty between rows, not off the lot: 150 + 150.
  assert.equal(await lotAllocated("LOT-TF-2"), 300);
  const out = await queryGet(
    client.db,
    sql`SELECT id FROM inventory_transactions WHERE txn_reason = 'admin: transfer out' AND qty_delta = -50`
  );
  assert.ok(out);
  const inn = await queryGet(
    client.db,
    sql`SELECT id FROM inventory_transactions WHERE txn_reason = 'admin: transfer in' AND qty_delta = 50`
  );
  assert.ok(inn);
});

test("transfer: 404 unknown order / item / allocation and 409 same_item", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  const itemA = await itemIdOf(orderA);
  const allocB = (await allocRows(orderB))[0]!;
  const allocA = (await allocRows(orderA))[0]!;

  const res1 = await postTransfer(randomUUID(), randomUUID(), { allocationId: allocB.id });
  assert.equal(res1.status, 404);
  assert.match(await res1.text(), /picking_order_not_found/);

  const res2 = await postTransfer(orderA, randomUUID(), { allocationId: allocB.id });
  assert.equal(res2.status, 404);
  assert.match(await res2.text(), /picking_item_not_found/);

  const res3 = await postTransfer(orderA, itemA, { allocationId: randomUUID() });
  assert.equal(res3.status, 404);
  assert.match(await res3.text(), /allocation_not_found/);

  // The allocation already belongs to the target item.
  const res4 = await postTransfer(orderA, itemA, { allocationId: allocA.id });
  assert.equal(res4.status, 409);
  assert.match(await res4.text(), /same_item/);
});

test("transfer: 409 lock_held on a live work lock of either order; nothing changed", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-TF-L", "REALLOC-P1", 1000);
  const itemA = await itemIdOf(orderA);
  const itemB = await itemIdOf(orderB);
  const { allocationId: sourceAllocId } = await pinLot(orderB, itemB, "LOT-TF-L", 300);
  const operator = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);

  // Live lock on the SOURCE order.
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderB}`
  );
  const res1 = await postTransfer(orderA, itemA, { allocationId: sourceAllocId });
  assert.equal(res1.status, 409);
  const body1 = await res1.json();
  assert.equal(body1.error, "lock_held");
  assert.equal(body1.holderId, operator!.id);
  assert.ok(
    await queryGet(client.db, sql`SELECT id FROM allocations WHERE id = ${sourceAllocId}`)
  );

  // Move the lock to the TARGET order.
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = NULL, working_at = NULL WHERE id = ${orderB}`
  );
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operator!.id}, working_at = now() WHERE id = ${orderA}`
  );
  const res2 = await postTransfer(orderA, itemA, { allocationId: sourceAllocId });
  assert.equal(res2.status, 409);
  assert.match(await res2.text(), /lock_held/);
  assert.ok(await queryGet(client.db, sql`SELECT id FROM allocations WHERE id = ${sourceAllocId}`));
  const targetRows = await queryGet<{ n: number }>(
    client.db,
    sql`SELECT count(*)::int AS n FROM allocations WHERE picking_item_id = ${itemA}`
  );
  assert.equal(targetRows!.n, 0);
});

test("transfer: 400 invalid_qty, 409 over_allocation and location_mismatch", async () => {
  await reseed(client);
  const { orderA, orderB } = await seedScenario();
  await clearAllocations();
  await insertLot("LOT-TF-V", "REALLOC-P1", 1000);
  const itemA = await itemIdOf(orderA);
  const itemB = await itemIdOf(orderB);
  const { allocationId: sourceAllocId } = await pinLot(orderB, itemB, "LOT-TF-V", 300);

  assert.equal((await postTransfer(orderA, itemA, { allocationId: sourceAllocId, qty: 0 })).status, 400);
  assert.equal((await postTransfer(orderA, itemA, { allocationId: sourceAllocId, qty: -5 })).status, 400);
  const above = await postTransfer(orderA, itemA, { allocationId: sourceAllocId, qty: 301 });
  assert.equal(above.status, 400);
  assert.match(await above.text(), /invalid_qty/);

  // Fill orderA to its full open qty (600), then the transfer over-allocates.
  await pinLot(orderA, itemA, "LOT-TF-V", 600);
  const over = await postTransfer(orderA, itemA, { allocationId: sourceAllocId, qty: 100 });
  assert.equal(over.status, 409);
  assert.match(await over.text(), /over_allocation/);

  // Source outside the target order's partition (org 7 — sub-inventory is
  // irrelevant once the org differs).
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-TF-LM', 'REALLOC-P1', '2001', 'A0405', 'TFLMBOX', 7, 'STORE1', 100, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, manual, created_date, last_update_date)
    VALUES ('ALLOC-TF-LM', ${itemB}, 'LOT-TF-LM', 50, true, now(), now())
  `);
  await recomputeLot(client.db, "LOT-TF-LM");
  await recomputePickingItem(client.db, itemB);
  const lm = await postTransfer(orderA, itemA, { allocationId: "ALLOC-TF-LM" });
  assert.equal(lm.status, 409);
  assert.match(await lm.text(), /location_mismatch/);
});

test("admin allocation snapshot and restore triggers capture, restore, and report missing snapshots", async () => {
  await reseed(client);
  const missing = await req("/admin/allocation/restore", { method: "POST" });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /allocation_snapshot_not_found/);
  await allocateAll(client.db);

  const snapshot = await req("/admin/allocation/snapshot", { method: "POST" });
  assert.equal(snapshot.status, 200);
  const captured = await snapshot.json();
  assert.ok(captured.allocations > 0);
  assert.equal(captured.snapshotDate, new Date().toLocaleDateString("en-CA"));

  await client.db.execute(sql`DELETE FROM allocations`);
  const restore = await req("/admin/allocation/restore", { method: "POST" });
  assert.equal(restore.status, 200);
  const restored = await restore.json();
  assert.equal(restored.batchId, captured.batchId);
  assert.equal(restored.total, captured.allocations);
  assert.equal(restored.restored + restored.existing + restored.skipped, captured.allocations);

  const retry = await req("/admin/allocation/restore", { method: "POST" });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).restored, 0);
});

// POST /admin/receiving-orders/:id/confirm-picking-allocations — flips every
// pending picking order holding allocations sourced from the receiving order
// (invoice-item rows or whole-order rows) to `allocated`; non-pending orders
// are left alone; repeat call is a no-op.
test("confirm-picking-allocations: flips related pending picking orders to allocated", async () => {
  await reseed(client);
  const { orderA, orderB, orderC, receivingOrderId } = await seedScenario();
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  // orderC has started picking — it must NOT be confirmed.
  await overridePickingOrderStatus(client.db, { orderId: orderC, status: "picking", actorId });
  // orderD shares no invoice-item allocation; it is only related via a
  // whole-order allocation row (receiving_order_id, no invoice item).
  const orderD = randomUUID();
  await insertPickingOrder(client.db, orderD, {
    order: { orderNo: "SO-RD-004", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "REALLOC-P9", qty: 10 }],
  });
  const orderDItemId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderD} LIMIT 1`)
  )!.id;
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, qty, manual, receiving_order_id)
    VALUES (${randomUUID()}, ${orderDItemId}, 10, true, ${receivingOrderId})
  `);

  const res = await req(`/admin/receiving-orders/${receivingOrderId}/confirm-picking-allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "test confirm all" }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    confirmed: ["SO-RA-001", "SO-RA-002", "SO-RD-004"],
    failed: [],
    total: 3,
  });

  const statuses = async () =>
    Object.fromEntries(
      (
        await queryAll<{ orderNo: string; status: string }>(
          client.db,
          sql`SELECT order_no AS "orderNo", status FROM picking_orders WHERE order_no LIKE 'SO-R%'`
        )
      ).map((r) => [r.orderNo, r.status])
    );
  assert.deepEqual(await statuses(), {
    "SO-RA-001": "allocated",
    "SO-RA-002": "allocated",
    "SO-RD-004": "allocated",
    "SO-RC-003": "picking",
  });

  // Repeat call: nothing pending left → no-op.
  const again = await req(`/admin/receiving-orders/${receivingOrderId}/confirm-picking-allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { confirmed: [], failed: [], total: 0 });
});

test("confirm-picking-allocations: 404 for an unknown receiving order", async () => {
  await reseed(client);
  const res = await req(`/admin/receiving-orders/${randomUUID()}/confirm-picking-allocations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /receiving_order_not_found/);
});
