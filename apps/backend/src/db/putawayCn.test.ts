// CN put-away (spec docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md):
// flow-config gating (404 unless cnReceiving, default false, exposed on
// GET /config), task list/detail, and completion — on-hand lot + PUT_AWAY
// ledger row per item, task/order completion, idempotency of full completion.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "./test-helper.js";
import { queryAll, queryGet } from "./query.js";
import { completeCnPutAway, completeCnPutAwayTx, getCnPutAwayTaskDetail, listCnPutAwayTasks } from "./putawayCn.js";
import { _setCnReceivingForTests, _setAllowedOrgIdsForTests, _resetFlowConfigForTests } from "../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../index.js"))["app"];

async function actorIdOf(username: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`);
  return row!.id;
}

/** Seed the finalized-CN-order world: in_hand order + invoice + item + task. */
async function seedCnPutAwayWorld(): Promise<{ orderId: string; itemId: string; taskId: string }> {
  const orderId = "cn-order-pa-1";
  const taskId = "cn-task-pa-1";
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES (${orderId}, 'TE20261010-9', 'in_hand', 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, org_id) VALUES ('cn-inv-pa-1', ${orderId}, 'INV-CN-9', 100, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, received_qty, date_code, org_id, sub_inventory_code)
        VALUES ('cn-item-pa-1', 'cn-inv-pa-1', 'RK73B1JTTD181G', 'WCL/181G', 100, '2641', 2, 'STORE1')`
  );
  await client.db.execute(
    sql`INSERT INTO put_away_tasks_cn (id, receiving_order_cn_id, org_id, sub_inventory_code, status)
        VALUES (${taskId}, ${orderId}, 2, 'STORE1', 'pending')`
  );
  return { orderId, itemId: "cn-item-pa-1", taskId };
}

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
});

after(() => {
  _setCnReceivingForTests(false);
});

async function operatorToken(): Promise<string> {
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "operator", password: "DocPal2026!" }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token as string;
}

test("config: cnReceiving defaults to false and is exposed on GET /config", async () => {
  await reseed(client);
  const token = await operatorToken();
  const res = await app.request("/config", { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { cnReceiving: boolean };
  assert.equal(body.cnReceiving, false);
});

test("routes: 404 while cnReceiving is off, live when on", async () => {
  await reseed(client);
  const token = await operatorToken();
  assert.equal(
    (await app.request("/put-away-cn/tasks", { headers: { Authorization: `Bearer ${token}` } })).status,
    404
  );
  _setCnReceivingForTests(true);
  const res = await app.request("/put-away-cn/tasks", { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

test("list: task row carries order + item counts", async () => {
  await reseed(client);
  await seedCnPutAwayWorld();
  const rows = await listCnPutAwayTasks(client.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].batchNo, "TE20261010-9");
  assert.equal(rows[0].status, "pending");
  assert.equal(rows[0].receivedItems, 1);
  assert.equal(rows[0].remainingItems, 1);
  assert.equal(rows[0].orgId, 2);
  assert.equal(rows[0].subInventoryCode, "STORE1");
});

test("list: no allowedOrgIds filter — a task in this warehouse lists even when its org is out of scope", async () => {
  await reseed(client);
  await seedCnPutAwayWorld();
  try {
    _setAllowedOrgIdsForTests([7, 14, 5, 12]); // org 2 deliberately excluded
    const rows = await listCnPutAwayTasks(client.db, "pending");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].orgId, 2);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("detail: items with remaining + lots; unknown id → 404", async () => {
  await reseed(client);
  const { taskId } = await seedCnPutAwayWorld();
  const detail = await getCnPutAwayTaskDetail(client.db, taskId);
  assert.equal(detail.order.batchNo, "TE20261010-9");
  assert.equal(detail.items.length, 1);
  assert.equal(detail.items[0].remainingQty, 100);
  assert.equal(detail.items[0].invoiceNo, "INV-CN-9");
  assert.deepEqual(detail.lots, []);
  const err = await getCnPutAwayTaskDetail(client.db, "00000000-0000-4000-8000-000000000000").catch((e) => e);
  assert.equal(err.status, 404);
  assert.equal(err.message, "put_away_task_cn_not_found");
});

test("detail: admin suggestedShelf override (additional_data) wins over the computed suggestion", async () => {
  await reseed(client);
  const { taskId } = await seedCnPutAwayWorld();
  // Computed suggestion for this part (seed stock history) is "A0102"; the
  // admin-set override must replace it and drop the computed reason/box.
  await client.db.execute(
    sql`UPDATE receiving_invoice_items_cn
        SET additional_data = jsonb_build_object('suggestedShelf', 'A0999')
        WHERE id = 'cn-item-pa-1'`
  );
  const detail = await getCnPutAwayTaskDetail(client.db, taskId);
  assert.equal(detail.items[0].suggestedShelfCode, "A0999");
  assert.equal(detail.items[0].suggestionReason, null);
});

test("complete: partial put-away creates on-hand lot + ledger, task stays pending", async () => {
  await reseed(client);
  const { orderId, itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  const result = await client.db.transaction(async (tx) =>
    completeCnPutAwayTx(tx, { taskId, items: [{ itemId, qty: 60, shelfCode: "A0103" }], actorId })
  );
  assert.equal(result.taskCompleted, false);

  const lot = await queryGet<{
    partNo: string;
    shelfCode: string | null;
    orgId: number | null;
    subInventoryCode: string | null;
    totalQty: number;
    wclItemNo: string | null;
  }>(
    client.db,
    sql`SELECT part_no AS "partNo", shelf_code AS "shelfCode", org_id AS "orgId",
               sub_inventory_code AS "subInventoryCode", total_qty AS "totalQty", wcl_item_no AS "wclItemNo"
        FROM inventory_lots
        WHERE part_no = 'RK73B1JTTD181G' AND shelf_code = 'A0103'`
  );
  assert.ok(lot);
  assert.equal(lot!.totalQty, 60);
  assert.equal(lot!.orgId, 2); // pair from the CN item — allocation/stock-search see it
  assert.equal(lot!.subInventoryCode, "STORE1");
  // enclave → canonical at the lot boundary: the CN item's label code "2641"
  // is stored on the lot as canonical YYWW "4126" (spec
  // 2026-10-22-datecode-format-config-design.md)
  const lotDc = await queryGet<{ dateCode: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode" FROM inventory_lots WHERE part_no = 'RK73B1JTTD181G' AND shelf_code = 'A0103'`
  );
  assert.equal(lotDc!.dateCode, "4126");

  const txns = await queryAll<{ txnType: string; qtyType: string; qtyDelta: number; referenceType: string | null; referenceId: string | null }>(
    client.db,
    sql`SELECT txn_type AS "txnType", qty_type AS "qtyType", qty_delta AS "qtyDelta",
               reference_type AS "referenceType", reference_id AS "referenceId"
        FROM inventory_transactions
        WHERE part_no = 'RK73B1JTTD181G' AND shelf_code = 'A0103'`
  );
  assert.equal(txns.length, 1);
  assert.equal(txns[0].txnType, "PUT_AWAY");
  assert.equal(txns[0].qtyType, "on_hand");
  assert.equal(txns[0].qtyDelta, 60);
  assert.equal(txns[0].referenceType, "receiving_order_cn");
  assert.equal(txns[0].referenceId, orderId);

  const task = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM put_away_tasks_cn WHERE id = ${taskId}`);
  assert.equal(task!.status, "pending");
  const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`);
  assert.equal(order!.status, "in_hand");
});

test("complete: scanned label batch fields win over the declaration and are stamped back", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  await client.db.transaction(async (tx) =>
    completeCnPutAwayTx(tx, {
      taskId,
      items: [{
        itemId,
        qty: 60,
        shelfCode: "A0103",
        dateCode: "2501",
        lotCode: "L9",
        coo: "CN",
        cow: "TW",
        drawingNo: "D-123",
      }],
      actorId,
    })
  );

  // Lot carries the scanned values (date code canonicalized: label "2501" →
  // canonical "0125" under the test warehouse's wwyy format).
  const lot = await queryGet<{
    dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null; drawingNo: string | null;
  }>(
    client.db,
    sql`SELECT date_code AS "dateCode", lot_code AS "lotCode", coo, cow, drawing_no AS "drawingNo"
        FROM inventory_lots WHERE part_no = 'RK73B1JTTD181G' AND shelf_code = 'A0103'`
  );
  assert.deepEqual(lot, { dateCode: "0125", lotCode: "L9", coo: "CN", cow: "TW", drawingNo: "D-123" });

  const txn = await queryGet<{ dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode", lot_code AS "lotCode", coo, cow
        FROM inventory_transactions WHERE part_no = 'RK73B1JTTD181G' AND shelf_code = 'A0103'`
  );
  assert.deepEqual(txn, { dateCode: "0125", lotCode: "L9", coo: "CN", cow: "TW" });

  // The declaration row is stamped with the scanned truth too.
  const item = await queryGet<{ dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null; drawingNo: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode", lot_code AS "lotCode", coo, cow, drawing_no AS "drawingNo"
        FROM receiving_invoice_items_cn WHERE id = ${itemId}`
  );
  assert.deepEqual(item, { dateCode: "2501", lotCode: "L9", coo: "CN", cow: "TW", drawingNo: "D-123" });
});

test("complete: absent scanned fields fall back to the declaration; a scanned null clears it", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  // Only coo scanned — date code stays the declaration's ("2641" → "4126").
  await client.db.transaction(async (tx) =>
    completeCnPutAwayTx(tx, {
      taskId,
      items: [{ itemId, qty: 60, shelfCode: "A0103", coo: "JP" }],
      actorId,
    })
  );
  const lot = await queryGet<{ dateCode: string | null; coo: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode", coo FROM inventory_lots WHERE part_no = 'RK73B1JTTD181G' AND shelf_code = 'A0103'`
  );
  assert.deepEqual(lot, { dateCode: "4126", coo: "JP" });

  // Second put on a fresh world: a scanned null date code overrides the
  // declaration (the label physically has none → the lot must not invent one).
  await reseed(client);
  await seedCnPutAwayWorld();
  await client.db.transaction(async (tx) =>
    completeCnPutAwayTx(tx, {
      taskId,
      items: [{ itemId, qty: 60, shelfCode: "A0103", dateCode: null }],
      actorId,
    })
  );
  const lot2 = await queryGet<{ dateCode: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode" FROM inventory_lots WHERE part_no = 'RK73B1JTTD181G' AND shelf_code = 'A0103'`
  );
  assert.equal(lot2!.dateCode, null);
});

test("complete: full put-away completes the task + clears the order; over-remaining and repeats rejected", async () => {
  await reseed(client);
  const { orderId, itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  await client.db.transaction(async (tx) =>
    completeCnPutAwayTx(tx, { taskId, items: [{ itemId, qty: 100, shelfCode: "A0103" }], actorId })
  );
  assert.equal((await queryGet<{ status: string }>(client.db, sql`SELECT status FROM put_away_tasks_cn WHERE id = ${taskId}`))!.status, "completed");
  assert.equal((await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`))!.status, "clear");

  // Second completion on the completed task → 409.
  const again = await client.db
    .transaction(async (tx) => completeCnPutAwayTx(tx, { taskId, items: [{ itemId, qty: 1, shelfCode: "A0103" }], actorId }))
    .catch((e) => e);
  assert.equal(again.status, 409);
  assert.equal(again.message, "put_away_task_cn_not_pending");
});

test("complete: qty over remaining → 409; unknown shelf → 404; wrong order's item → 404", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");

  const over = await client.db
    .transaction(async (tx) => completeCnPutAwayTx(tx, { taskId, items: [{ itemId, qty: 101, shelfCode: "A0103" }], actorId }))
    .catch((e) => e);
  assert.equal(over.status, 409);
  assert.equal(over.message, "scanned_qty_exceeds_remaining");

  const badShelf = await client.db
    .transaction(async (tx) => completeCnPutAwayTx(tx, { taskId, items: [{ itemId, qty: 1, shelfCode: "NOPE-99" }], actorId }))
    .catch((e) => e);
  assert.equal(badShelf.status, 404);
  assert.equal(badShelf.message, "shelf_not_found");

  // An item of another CN order does not belong to this task's order.
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES ('cn-order-other', 'TE-OTHER', 'in_hand', 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id) VALUES ('cn-inv-other', 'cn-order-other', 'INV-OTHER', 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, received_qty, org_id, sub_inventory_code)
        VALUES ('cn-item-other', 'cn-inv-other', 'RK73H1JTTD4702F', 5, 2, 'STORE1')`
  );
  const wrongItem = await client.db
    .transaction(async (tx) =>
      completeCnPutAwayTx(tx, { taskId, items: [{ itemId: "cn-item-other", qty: 1, shelfCode: "A0103" }], actorId })
    )
    .catch((e) => e);
  assert.equal(wrongItem.status, 404);
});

test("route: POST complete commits and reports taskCompleted", async () => {
  await reseed(client);
  const { taskId } = await seedCnPutAwayWorld();
  const token = await operatorToken();
  _setCnReceivingForTests(true);
  try {
    const res = await app.request(`/put-away-cn/tasks/${taskId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ itemId: "cn-item-pa-1", qty: 100, shelfCode: "A0103" }] }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { taskCompleted: boolean };
    assert.equal(body.taskCompleted, true);
    const task = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM put_away_tasks_cn WHERE id = ${taskId}`);
    assert.equal(task!.status, "completed");
  } finally {
    _setCnReceivingForTests(false);
  }
});

// --- cross-session label dedup (spec 2026-12-17-cn-putaway-scan-dedup) -----

test("dedup: committed raw label rejects a repeat commit (409 label_already_scanned)", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  // Raw dedup is serial-conditional (owner rule 2026-12-13) — the label
  // carries a decoded serial so the guard applies.
  await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId, qty: 40, shelfCode: "A0103", raw: "QR-LABEL-001", serialNo: "SN-OK" }],
    actorId,
  });
  // Line still has remaining (60) — the qty guard alone would pass this.
  const dup = await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId, qty: 40, shelfCode: "A0103", raw: "QR-LABEL-001", serialNo: "SN-OK" }],
    actorId,
  }).catch((e) => e);
  assert.equal(dup.status, 409);
  assert.equal(dup.message, "label_already_scanned");
  // The rejected batch must not have put anything away.
  const item = await queryGet<{ putAway: number }>(
    client.db,
    sql`SELECT put_away_qty AS "putAway" FROM receiving_invoice_items_cn WHERE id = ${itemId}`
  );
  assert.equal(item!.putAway, 40);
});

test("dedup: serial-less raw repeats are exempt (owner rule 2026-12-13, OKAYA)", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  // Two different reels of the same part/lot/qty print byte-identical raws
  // when the label carries no serial — both commit (remaining-qty cap).
  await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId, qty: 40, shelfCode: "A0103", raw: "OKAYA-SAME-RAW" }],
    actorId,
  });
  const second = await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId, qty: 40, shelfCode: "A0103", raw: "OKAYA-SAME-RAW" }],
    actorId,
  });
  assert.equal(second.taskCompleted, false);
  const item = await queryGet<{ putAway: number }>(
    client.db,
    sql`SELECT put_away_qty AS "putAway" FROM receiving_invoice_items_cn WHERE id = ${itemId}`
  );
  assert.equal(item!.putAway, 80);
});

test("dedup: split portions of one label are one event; a different raw on the same part commits", async () => {
  await reseed(client);
  const { orderId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  // Two lines of the same part: one label split FIFO across both, identity on
  // every portion (identical values) — must collapse into ONE event row.
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, org_id)
        VALUES ('cn-inv-pa-2', ${orderId}, 'INV-CN-9B', 50, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, received_qty, org_id, sub_inventory_code)
        VALUES ('cn-item-pa-2', 'cn-inv-pa-2', 'RK73B1JTTD181G', 'WCL/181G', 50, 2, 'STORE1')`
  );
  await completeCnPutAway(client.db, {
    taskId,
    items: [
      { itemId: "cn-item-pa-1", qty: 100, shelfCode: "A0103", raw: "QR-SPLIT-1" },
      { itemId: "cn-item-pa-2", qty: 50, shelfCode: "A0103", raw: "QR-SPLIT-1" },
    ],
    actorId,
  });
  const events = await queryAll<{ qty: number; raw: string | null; takes: { itemId: string; qty: number }[] }>(
    client.db,
    sql`SELECT qty, raw, takes FROM put_away_cn_scan_events WHERE receiving_order_cn_id = ${orderId}`
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].raw, "QR-SPLIT-1");
  assert.equal(events[0].qty, 150);
  assert.deepEqual(events[0].takes, [
    { itemId: "cn-item-pa-1", qty: 100 },
    { itemId: "cn-item-pa-2", qty: 50 },
  ]);
});

test("dedup: raw-less serial repeats on the same part reject; same serial on another part commits", async () => {
  await reseed(client);
  const { orderId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, org_id)
        VALUES ('cn-inv-pa-3', ${orderId}, 'INV-CN-9C', 20, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, received_qty, org_id, sub_inventory_code)
        VALUES ('cn-item-pa-3', 'cn-inv-pa-3', 'RK73H1JTTD4702F', 'WCL/4702F', 20, 2, 'STORE1')`
  );
  // KOA-style serial reuse across parts of one delivery: scoped per part.
  await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId: "cn-item-pa-1", qty: 10, shelfCode: "A0103", serialNo: "SN-9" }],
    actorId,
  });
  const otherPart = await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId: "cn-item-pa-3", qty: 10, shelfCode: "A0103", serialNo: "SN-9" }],
    actorId,
  });
  assert.equal(otherPart.taskCompleted, false);
  const samePart = await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId: "cn-item-pa-1", qty: 10, shelfCode: "A0103", serialNo: "SN-9" }],
    actorId,
  }).catch((e) => e);
  assert.equal(samePart.status, 409);
  assert.equal(samePart.message, "label_already_scanned");
});

test("dedup: identity-less (manual) entries are not deduplicated", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  await completeCnPutAway(client.db, { taskId, items: [{ itemId, qty: 10, shelfCode: "A0103" }], actorId });
  const again = await completeCnPutAway(client.db, { taskId, items: [{ itemId, qty: 10, shelfCode: "A0103" }], actorId });
  assert.equal(again.taskCompleted, false);
  const events = await queryAll<{ n: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS n FROM put_away_cn_scan_events`
  );
  assert.equal(events[0].n, 0);
});

test("dedup: detail hands back the committed label identities (scannedLabels)", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId, qty: 10, shelfCode: "A0103", raw: "QR-X", serialNo: "SN-X" }],
    actorId,
  });
  await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId, qty: 10, shelfCode: "A0103", serialNo: "SN-Y" }],
    actorId,
  });
  const detail = await getCnPutAwayTaskDetail(client.db, taskId);
  assert.deepEqual(detail.scannedLabels, [
    { raw: "QR-X", serialNo: "SN-X", partNo: "RK73B1JTTD181G", lotCode: null },
    { raw: null, serialNo: "SN-Y", partNo: "RK73B1JTTD181G", lotCode: null },
  ]);
});

test("dedup: the event carries the label's effective lot (entry override wins)", async () => {
  await reseed(client);
  const { itemId, taskId } = await seedCnPutAwayWorld();
  const actorId = await actorIdOf("operator");
  // Label with an explicit scanned lot — the event's lot_code must record
  // it (2026-12-18 part+lot serial-guard scope; the detail hands it back
  // so the PDA can scope its serial key by lot).
  await completeCnPutAway(client.db, {
    taskId,
    items: [{ itemId, qty: 5, shelfCode: "A0103", raw: "QR-L", serialNo: "SN-L", lotCode: "LOT-9" }],
    actorId,
  });
  const rows = await queryAll<{ raw: string | null; lotCode: string | null }>(
    client.db,
    sql`SELECT raw, lot_code AS "lotCode" FROM put_away_cn_scan_events`
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { raw: "QR-L", lotCode: "LOT-9" });
});
