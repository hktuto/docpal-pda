// Allocation history archive (2026-12-13, plan A): every release/steal/shrink
// site archives the removed qty into allocation_history in the same
// transaction, and the picking order detail payload exposes the archived rows
// per item. One test per reason family + the detail payload.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryAll, queryGet } from "./query.js";
import {
  allocateAll,
  allocateForPickingOrder,
  removePickingAllocation,
  stealAllocationsOnSource,
} from "./allocate.js";
import { getPickingOrderDetail, reduceAllocation } from "./picking.js";
import { releaseUnconfirmedDockAllocations } from "./putawayRelease.js";
import { confirmReceivingArrival } from "./receiving.js";

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

// --- business-key lookups ----------------------------------------------------

async function actorIdOf(username = "operator"): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`);
  return row!.id;
}

async function orderIdOf(orderNo: string): Promise<string> {
  return (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE order_no = ${orderNo}`))!.id;
}

async function itemIdOf(orderId: string, partNo: string): Promise<string> {
  return (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi WHERE pi.picking_order_id = ${orderId} AND pi.part_no = ${partNo}`
  ))!.id;
}

async function lotIdOf(boxId: string, partNo: string): Promise<string> {
  return (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM inventory_lots WHERE box_id = ${boxId} AND part_no = ${partNo}`
  ))!.id;
}

interface HistoryRow {
  id: string;
  allocationId: string;
  pickingOrderId: string;
  pickingItemId: string;
  qty: number;
  manual: boolean;
  reason: string;
  actorId: string | null;
  partNo: string | null;
  shelfCode: string | null;
  lotCode: string | null;
  dateCode: string | null;
  coo: string | null;
}

async function historyByAllocation(allocationId: string): Promise<HistoryRow[]> {
  return queryAll<HistoryRow>(
    client.db,
    sql`SELECT id, allocation_id AS "allocationId", picking_order_id AS "pickingOrderId",
               picking_item_id AS "pickingItemId", qty, manual, reason, actor_id AS "actorId",
               part_no AS "partNo", shelf_code AS "shelfCode", lot_code AS "lotCode",
               date_code AS "dateCode", coo
        FROM allocation_history WHERE allocation_id = ${allocationId}`
  );
}

// --- released: admin remove --------------------------------------------------

test("allocation_history: admin remove archives the deleted row (released)", async () => {
  await reseed(client);
  await allocateAll(client.db);
  const actorId = await actorIdOf();
  const orderId = await orderIdOf("SO-DEMO-0001");
  const itemId = await itemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await queryGet<{ id: string; qty: number }>(
    client.db,
    sql`SELECT id, qty FROM allocations WHERE picking_item_id = ${itemId} LIMIT 1`
  );
  assert.ok(alloc);

  await removePickingAllocation(client.db, orderId, itemId, alloc.id, actorId);

  // The live row is gone; history keeps it with the released reason.
  const live = await queryGet(client.db, sql`SELECT id FROM allocations WHERE id = ${alloc.id}`);
  assert.equal(live, undefined);
  const rows = await historyByAllocation(alloc.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, "released");
  assert.equal(rows[0].allocationId, alloc.id);
  assert.equal(rows[0].pickingOrderId, orderId);
  assert.equal(rows[0].pickingItemId, itemId);
  assert.equal(rows[0].qty, alloc.qty);
  assert.equal(rows[0].actorId, actorId);
  // Denormalized display snapshot came from the lot.
  assert.equal(rows[0].partNo, "RK73H1JTTD1002F");
  assert.ok(rows[0].shelfCode);
  assert.ok(rows[0].dateCode);
});

// --- picked: scan consumption shrink ----------------------------------------

test("allocation_history: scan consumption archives the shrunk-away qty (picked)", async () => {
  await reseed(client);
  await allocateAll(client.db);
  const orderId = await orderIdOf("SO-DEMO-0001");
  const itemId = await itemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await queryGet<{ id: string; qty: number }>(
    client.db,
    sql`SELECT id, qty FROM allocations WHERE picking_item_id = ${itemId} AND qty > 1 LIMIT 1`
  );
  assert.ok(alloc);

  await client.db.transaction(async (tx) => {
    await reduceAllocation(tx, alloc.id, 1);
  });

  // The archived row carries ONLY the taken portion; the live row keeps the rest.
  const rows = await historyByAllocation(alloc.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, "picked");
  assert.equal(rows[0].qty, 1);
  assert.equal(rows[0].pickingItemId, itemId);
  const live = await queryGet<{ qty: number }>(client.db, sql`SELECT qty FROM allocations WHERE id = ${alloc.id}`);
  assert.equal(live!.qty, alloc.qty - 1);
});

// --- stolen: override steal --------------------------------------------------

test("allocation_history: override steal archives the victim's portion (stolen)", async () => {
  await reseed(client);
  await allocateAll(client.db);
  const actorId = await actorIdOf();

  // A thief order/item holding nothing yet — steal 5 units of the demo lot
  // (allocated to SO-DEMO-0001) with override on.
  const thiefOrderId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO picking_orders (id, order_no, status, created_date, last_update_date)
        VALUES (${thiefOrderId}, 'SO-ALHIST-THIEF', 'pending', now(), now())`
  );
  const thiefItemId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, created_date, last_update_date)
        VALUES (${thiefItemId}, ${thiefOrderId}, 'RK73H1JTTD1002F', 5, 1, 1, 1, now(), now())`
  );

  const victimAllocs = await queryAll<{ id: string; qty: number }>(
    client.db,
    sql`SELECT a.id, a.qty FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE a.inventory_lot_id = ${await lotIdOf("BOX-H-20260701-0001", "RK73H1JTTD1002F")}
          AND po.order_no = 'SO-DEMO-0001'`
  );
  assert.ok(victimAllocs.length > 0);

  await client.db.transaction(async (tx) => {
    await stealAllocationsOnSource(tx, {
      inventoryLotId: await lotIdOf("BOX-H-20260701-0001", "RK73H1JTTD1002F"),
      receivingInvoiceItemId: null,
      shortfall: 5,
      override: true,
      thiefOrderId,
      thiefItemId,
      actorId,
    });
  });

  // Every stolen unit is archived with the stolen reason (full rows deleted +
  // boundary row shrunk — both appear in history).
  const stolen = await queryAll<HistoryRow>(
    client.db,
    sql`SELECT id, allocation_id AS "allocationId", qty, reason, actor_id AS "actorId"
        FROM allocation_history WHERE reason = 'stolen'`
  );
  assert.equal(stolen.reduce((s, r) => s + r.qty, 0), 5);
  for (const r of stolen) assert.equal(r.actorId, actorId);
  // The victim rows referenced by history must have been live allocations.
  for (const r of stolen) {
    assert.ok(victimAllocs.some((v) => v.id === r.allocationId));
  }
});

// --- auto-released: put-away dock release ------------------------------------

test("allocation_history: put-away dock auto-release archives the released rows", async () => {
  await reseed(client);
  const actorId = await actorIdOf();

  // Dock allocations need CONFIRMED dock stock: confirm the arrival of batch
  // 100003, then allocate — its picking demand (SO-DEMO-0003's 3302F line)
  // allocates from the receiving line (same flow as allocate.test.ts).
  const receivingOrderId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM receiving_orders WHERE batch_no = '100003'`
  ))!.id;
  await confirmReceivingArrival(client.db, receivingOrderId, actorId);
  await allocateAll(client.db);

  const dockAlloc = await queryGet<{ id: string; qty: number }>(
    client.db,
    sql`SELECT a.id, a.qty FROM allocations a
        WHERE a.receiving_invoice_item_id IN (
          SELECT rii.id FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${receivingOrderId})
           OR a.receiving_order_id = ${receivingOrderId}`
  );
  assert.ok(dockAlloc, "allocateAll should hold dock stock from batch 100003");

  const summary = await releaseUnconfirmedDockAllocations(client.db, receivingOrderId, actorId);
  assert.ok(summary.releasedRows > 0);

  const rows = await queryAll<HistoryRow>(
    client.db,
    sql`SELECT id, allocation_id AS "allocationId", qty, reason, actor_id AS "actorId"
        FROM allocation_history WHERE reason = 'auto-released'`
  );
  assert.equal(rows.reduce((s, r) => s + r.qty, 0), summary.releasedQty);
  assert.ok(rows.some((r) => r.allocationId === dockAlloc.id));
  assert.ok(rows.every((r) => r.actorId === actorId));
});

// --- reallocated: re-allocate wipe -------------------------------------------

test("allocation_history: re-allocate wipe archives the wiped rows (reallocated)", async () => {
  await reseed(client);
  await allocateAll(client.db);
  const orderId = await orderIdOf("SO-DEMO-0001");
  const itemId = await itemIdOf(orderId, "RK73H1JTTD1002F");
  const before = await queryGet<{ s: number }>(
    client.db,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM allocations WHERE picking_item_id = ${itemId}`
  );
  assert.ok(before && before.s > 0);

  // A scoped re-allocate wipes the item's non-manual rows and rebuilds —
  // every wiped unit lands in history with the reallocated reason.
  await allocateForPickingOrder(client.db, orderId);
  const archived = await queryGet<{ s: number }>(
    client.db,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM allocation_history
        WHERE picking_item_id = ${itemId} AND reason = 'reallocated'`
  );
  assert.equal(archived!.s, before.s);
});

// --- detail payload ----------------------------------------------------------

test("picking order detail exposes archived allocations per item", async () => {
  await reseed(client);
  await allocateAll(client.db);
  const actorId = await actorIdOf();
  const orderId = await orderIdOf("SO-DEMO-0001");
  const itemId = await itemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await queryGet<{ id: string; qty: number }>(
    client.db,
    sql`SELECT id, qty FROM allocations WHERE picking_item_id = ${itemId} LIMIT 1`
  );
  assert.ok(alloc);
  await removePickingAllocation(client.db, orderId, itemId, alloc.id, actorId);

  const detail = await getPickingOrderDetail(client.db, orderId);
  const item = detail.items.find((i) => i.id === itemId)!;
  assert.ok(item.archivedAllocations.length >= 1);
  const archived = item.archivedAllocations.find((h) => h.allocationId === alloc.id)!;
  assert.ok(archived, "the released allocation shows in the item's archived list");
  assert.equal(archived.reason, "released");
  assert.equal(archived.qty, alloc.qty);
  assert.equal(archived.partNo, "RK73H1JTTD1002F");
  assert.ok(archived.shelfCode);
  assert.ok(archived.archivedAt);
  // Live rows no longer contain the removed allocation.
  assert.ok(!item.allocations.some((a) => a.id === alloc.id));
});
