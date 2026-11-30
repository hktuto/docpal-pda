import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryAll, queryGet, queryRun } from "./query.js";
import { confirmReceivingArrival } from "./receiving.js";
import { insertReceivingOrder } from "./test-fixtures.js";
import { addAllUnboxedToBox, createShelfBox, getPutAwayAggregate, listPutAwayCandidates, recordPutAwayScan } from "./putaway.js";
import { createPutAwayTaskTx, getPutAwayTaskDetail, listPutAwayTasks, reconcilePutAwayTasks } from "./putawaytasks.js";
import { _setPutAwayConfigForTests } from "../config.js";

// Put-away tasks (spec 2026-08-10-put-away-tasks-design.md).

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

after(() => {
  _setPutAwayConfigForTests({ autoCreateTasks: false, suggestShelf: "existing-stock" });
});

// --- helpers (business-key lookups, never hardcoded seed UUIDs) ---------------

async function actorIdOf(username: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`);
  return row!.id;
}

async function orderIdOf(batchNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM receiving_orders WHERE batch_no = ${batchNo}`);
  return row!.id;
}

async function itemIdOf(orderId: string, partNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} AND rii.part_no = ${partNo}`
  );
  return row!.id;
}

async function taskOf(orderId: string): Promise<{ id: string; status: string } | undefined> {
  return queryGet<{ id: string; status: string }>(
    client.db,
    sql`SELECT id, status FROM put_away_tasks WHERE receiving_order_id = ${orderId}`
  );
}

async function daitoInHand(): Promise<{ orderId: string; actorId: string }> {
  const actorId = await actorIdOf("operator");
  await insertReceivingOrder(client.db, "04958210", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-07-29", dateCode: "2610" },
    invoices: [
      {
        invoiceNo: "INV-04958210-01",
        wclCompanyName: "WCL Components Ltd",
        totalQty: 8000,
        totalCtn: 2,
        items: [
          { partNo: "RK73B1JTTD181G", poNo: "PO-DAI-301", poLine: "1", lineQty: 5000, dateCode: "2610", coo: "JP", cow: "JP", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "RK73H1JTTD4702F", poNo: "PO-DAI-301", poLine: "2", lineQty: 3000, dateCode: "2610", coo: "JP", cow: "JP", orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const orderId = await orderIdOf("04958210");
  await confirmReceivingArrival(client.db, orderId, actorId);
  return { orderId, actorId };
}

// --- creation -----------------------------------------------------------------

test("reconcile: upstream-synced in_hand order without a task gets one on the next list read", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    // Simulate the upstream sync: insert the order directly as in_hand with no
    // task row (confirmReceivingArrival never ran).
    await insertReceivingOrder(client.db, "04958211", {
      order: { supplierCode: "DAITO", deliveryDate: "2026-07-29", dateCode: "2610" },
      invoices: [
        {
          invoiceNo: "INV-04958211-01",
          wclCompanyName: "WCL Components Ltd",
          totalQty: 8000,
          totalCtn: 2,
          items: [
            { partNo: "RK73B1JTTD181G", poNo: "PO-DAI-302", poLine: "1", lineQty: 5000, dateCode: "2610", coo: "JP", cow: "JP", orgId: 2, subInventoryCode: "STORE1" },
          ],
        },
      ],
    });
    const orderId = await orderIdOf("04958211");
    await queryRun(client.db, sql`UPDATE receiving_orders SET status = 'in_hand' WHERE id = ${orderId}`);
    assert.equal(await taskOf(orderId), undefined);

    await listPutAwayTasks(client.db); // triggers reconcilePutAwayTasks
    const task = await taskOf(orderId);
    assert.ok(task);
    assert.equal(task!.status, "pending");
    // Second read is a no-op (idempotent, no duplicate).
    await listPutAwayTasks(client.db);
    assert.equal(await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM put_away_tasks WHERE receiving_order_id = ${orderId}`).then((r) => r.n), 1);
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

test("autoCreateTasks on: confirm arrival creates a pending task in the same tx", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    const { orderId } = await daitoInHand();
    const task = await taskOf(orderId);
    assert.ok(task);
    assert.equal(task!.status, "pending");

    const logs = await queryAll<{ toState: string }>(
      client.db,
      sql`SELECT to_state AS "toState" FROM transaction_logs
          WHERE entity_type = 'put_away_task' AND entity_id = ${task!.id}`
    );
    assert.deepEqual(logs.map((l) => l.toState), ["pending"]);
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

test("autoCreateTasks off (default): confirm arrival creates no task", async () => {
  await reseed(client);
  const { orderId } = await daitoInHand();
  assert.equal(await taskOf(orderId), undefined);
});

test("createPutAwayTaskTx is idempotent (receiving_order_id unique index)", async () => {
  await reseed(client);
  const { orderId, actorId } = await daitoInHand();
  await client.db.transaction(async (tx) => {
    await createPutAwayTaskTx(tx, { receivingOrderId: orderId, actorId });
    await createPutAwayTaskTx(tx, { receivingOrderId: orderId, actorId });
  });
  const rows = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM put_away_tasks WHERE receiving_order_id = ${orderId}`
  );
  assert.equal(rows.length, 1);
});

// --- list ---------------------------------------------------------------------

test("list: queue rows carry order + item counts, oldest first, status filter", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    const { orderId } = await daitoInHand();
    const rows = await listPutAwayTasks(client.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].receivingOrderId, orderId);
    assert.equal(rows[0].batchNo, "04958210");
    assert.equal(rows[0].supplierCode, "DAITO");
    assert.equal(rows[0].receivedItems, 2);
    assert.equal(rows[0].unboxedItems, 2);
    assert.equal((await listPutAwayTasks(client.db, "completed")).length, 0);
    assert.equal((await listPutAwayTasks(client.db, "pending")).length, 1);
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

// --- completion ---------------------------------------------------------------

test("full put-away clears the order and completes the task", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    const { orderId, actorId } = await daitoInHand();
    await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: await itemIdOf(orderId, "RK73B1JTTD181G"), qty: 5000 });
    await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: await itemIdOf(orderId, "RK73H1JTTD4702F"), qty: 3000 });
    const box = await createShelfBox(client.db, { receivingOrderId: orderId, shelfCode: "A0103", actorId });
    await addAllUnboxedToBox(client.db, { shelfBoxId: box.id, actorId });

    const task = await taskOf(orderId);
    assert.equal(task!.status, "completed");
    const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders WHERE id = ${orderId}`);
    assert.equal(order!.status, "clear");
    assert.equal((await listPutAwayTasks(client.db, "pending")).length, 0);
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

test("picking-driven clear with staged scans: task stays pending until the scans are committed", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    const { orderId, actorId } = await daitoInHand();
    // Stage both lines fully (scans sit in the staging box, not on a shelf
    // yet), then simulate the picking-finish auto-clear (status → 'clear'
    // without any put-away completion).
    await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: await itemIdOf(orderId, "RK73B1JTTD181G"), qty: 5000 });
    await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: await itemIdOf(orderId, "RK73H1JTTD4702F"), qty: 3000 });
    await queryRun(client.db, sql`UPDATE receiving_orders SET status = 'clear' WHERE id = ${orderId}`);
    assert.equal((await taskOf(orderId))!.status, "pending");

    // The cleared order stays reachable: candidates list includes it while
    // staged scans remain.
    const cands = await listPutAwayCandidates(client.db);
    assert.ok(cands.some((c) => c.id === orderId));

    // Committing the staging scans onto a shelf finishes the physical work —
    // the task completes now (not at clear time).
    const box = await createShelfBox(client.db, { receivingOrderId: orderId, shelfCode: "A0103", actorId });
    await addAllUnboxedToBox(client.db, { shelfBoxId: box.id, actorId });
    assert.equal((await taskOf(orderId))!.status, "completed");
    assert.equal((await listPutAwayCandidates(client.db)).some((c) => c.id === orderId), false);
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

test("partial put-away: task stays pending, unboxedItems decreases", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    const { orderId, actorId } = await daitoInHand();
    await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: await itemIdOf(orderId, "RK73B1JTTD181G"), qty: 5000 });
    const box = await createShelfBox(client.db, { receivingOrderId: orderId, shelfCode: "A0103", actorId });
    await addAllUnboxedToBox(client.db, { shelfBoxId: box.id, actorId });

    const task = await taskOf(orderId);
    assert.equal(task!.status, "pending");
    const rows = await listPutAwayTasks(client.db, "pending");
    assert.equal(rows[0].unboxedItems, 1);
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

// --- detail + shelf suggestion ------------------------------------------------

test("detail: aggregate + suggestion ranking (box > stock > sub-inventory-shelf)", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    const { orderId, actorId } = await daitoInHand();
    // put away only the 181G line → the fresh OPEN box holding it wins over
    // the seed's older A0102 lot (both parts have seed history at A0102)
    await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: await itemIdOf(orderId, "RK73B1JTTD181G"), qty: 5000 });
    const box = await createShelfBox(client.db, { receivingOrderId: orderId, shelfCode: "A0103", actorId });
    await addAllUnboxedToBox(client.db, { shelfBoxId: box.id, actorId });

    const task = await taskOf(orderId);
    const detail = await getPutAwayTaskDetail(client.db, task!.id);
    assert.equal(detail.task.receivingOrderId, orderId);
    assert.equal(detail.task.status, "pending");
    const byPart = new Map(detail.items.map((it) => [it.partNo, it]));
    const g181 = byPart.get("RK73B1JTTD181G")!;
    assert.equal(g181.suggestedShelfCode, "A0103"); // the box's shelf
    assert.equal(g181.suggestedBoxId, box.id); // same part already in this open box
    assert.equal(g181.suggestionReason, "same-part-box");
    const f4702 = byPart.get("RK73H1JTTD4702F")!;
    assert.equal(f4702.suggestedShelfCode, "A0102"); // seed history
    assert.equal(f4702.suggestedBoxId, null);
    assert.equal(f4702.suggestionReason, "same-part-stock");
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

test("detail: sub-inventory-shelf fallback when the part has no stock history", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    const actorId = await actorIdOf("operator");
    // seed: A0405 is the only sub-inventory-tagged shelf (STORE1)
    // brand-new part (no lots, no boxes anywhere)
    await client.db.execute(
      sql`INSERT INTO parts (id, brand, part_no, wcl_item_no) VALUES ('test-part-new-1', 'DAITO', 'ZZZ-NEW-PART-1', 'WCL/ZZZ-NEW-PART-1')`
    );
    await insertReceivingOrder(client.db, "04958211", {
      order: { supplierCode: "DAITO", deliveryDate: "2026-07-29", dateCode: "2610" },
      invoices: [
        {
          invoiceNo: "INV-04958211-01",
          wclCompanyName: "WCL Components Ltd",
          totalQty: 100,
          totalCtn: 1,
          items: [{ partNo: "ZZZ-NEW-PART-1", poNo: "PO-DAI-999", poLine: "1", lineQty: 100, dateCode: "2610", orgId: 2, subInventoryCode: "STORE1" }],
        },
      ],
    });
    const orderId = await orderIdOf("04958211");
    await confirmReceivingArrival(client.db, orderId, actorId);

    const task = await taskOf(orderId);
    const detail = await getPutAwayTaskDetail(client.db, task!.id);
    assert.equal(detail.items.length, 1);
    assert.equal(detail.items[0].suggestedShelfCode, "A0405"); // STORE1 shelf
    assert.equal(detail.items[0].suggestedBoxId, null);
    assert.equal(detail.items[0].suggestionReason, "sub-inventory-shelf");
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

test("detail: a shelf with a malformed (scalar) sub_inventory_scopes is skipped, not a 500", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true });
  try {
    // Legacy double-encoded row: scopes stored as a jsonb STRING — observed on
    // real data 2026-10-27; jsonb_array_elements errors on scalars, which 500'd
    // the whole put-away aggregate before the typeof guard.
    await client.db.execute(
      sql`UPDATE shelves SET sub_inventory_scopes = to_jsonb('[{"orgId":2,"code":"STORE1"}]'::text) WHERE code = 'A0405'`
    );
    const actorId = await actorIdOf("operator");
    await client.db.execute(
      sql`INSERT INTO parts (id, brand, part_no, wcl_item_no) VALUES ('test-part-new-2', 'DAITO', 'ZZZ-NEW-PART-2', 'WCL/ZZZ-NEW-PART-2')`
    );
    await insertReceivingOrder(client.db, "04958212", {
      order: { supplierCode: "DAITO", deliveryDate: "2026-07-29", dateCode: "2610" },
      invoices: [
        {
          invoiceNo: "INV-04958212-01",
          wclCompanyName: "WCL Components Ltd",
          totalQty: 100,
          totalCtn: 1,
          items: [{ partNo: "ZZZ-NEW-PART-2", poNo: "PO-DAI-998", poLine: "1", lineQty: 100, dateCode: "2610", orgId: 2, subInventoryCode: "STORE1" }],
        },
      ],
    });
    const orderId = await orderIdOf("04958212");
    await confirmReceivingArrival(client.db, orderId, actorId);

    const task = await taskOf(orderId);
    const detail = await getPutAwayTaskDetail(client.db, task!.id);
    assert.equal(detail.items.length, 1);
    // the malformed shelf is skipped — no suggestion, no error
    assert.equal(detail.items[0].suggestedShelfCode, null);
    assert.equal(detail.items[0].suggestionReason, null);
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false });
  }
});

test("detail: suggestShelf=off suppresses the hint", async () => {
  await reseed(client);
  _setPutAwayConfigForTests({ autoCreateTasks: true, suggestShelf: "off" });
  try {
    const { orderId, actorId } = await daitoInHand();
    await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: await itemIdOf(orderId, "RK73B1JTTD181G"), qty: 5000 });
    const box = await createShelfBox(client.db, { receivingOrderId: orderId, shelfCode: "A0103", actorId });
    await addAllUnboxedToBox(client.db, { shelfBoxId: box.id, actorId });

    const task = await taskOf(orderId);
    const detail = await getPutAwayTaskDetail(client.db, task!.id);
    for (const it of detail.items) {
      assert.equal(it.suggestedShelfCode, null);
      assert.equal(it.suggestedBoxId, null);
      assert.equal(it.suggestionReason, null);
    }
  } finally {
    _setPutAwayConfigForTests({ autoCreateTasks: false, suggestShelf: "existing-stock" });
  }
});

test("detail: unknown task id → 404", async () => {
  await reseed(client);
  const err = await getPutAwayTaskDetail(client.db, "00000000-0000-4000-8000-000000000000").catch((e) => e);
  assert.equal(err.status, 404);
  assert.equal(err.message, "put_away_task_not_found");
});

test("aggregate (no task): plain put-away detail also carries shelf hints", async () => {
  await reseed(client);
  // autoCreateTasks stays off — candidate mode, no task row at all.
  const { orderId } = await daitoInHand();
  assert.equal(await taskOf(orderId), undefined);

  const agg = await getPutAwayAggregate(client.db, orderId);
  const byPart = new Map(agg.items.map((it) => [it.partNo, it]));
  const g181 = byPart.get("RK73B1JTTD181G")!;
  assert.equal(g181.suggestedShelfCode, "A0102"); // seed history
  assert.equal(g181.suggestedBoxId, null);
  assert.equal(g181.suggestionReason, "same-part-stock");
});
