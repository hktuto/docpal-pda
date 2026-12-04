import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { _setPickingShelfScanForTests } from "../config.js";
import { allocateForInternalTransferOrder } from "./internalTransferAllocate.js";
import { internalTransferGroupKey } from "./internalTransferAvailability.js";
import {
  commitInternalTransferBatch,
  previewInternalTransferBatch,
  type InternalTransferBatchEntryInput,
} from "./internalTransferBatch.js";
import {
  overrideInternalTransferStatus,
  scanInternalTransferItem,
} from "./internalTransferPicking.js";

let client: TestDb;
let ACTOR: string;
let LOT_18: string;

before(async () => {
  _setPickingShelfScanForTests("off");
  client = await setupTestDb();
  ACTOR = (await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`))[0]!.id as string;
  LOT_18 = (await client.db.execute(
    sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0001' AND part_no = 'RK73H1JTTD1002F'`
  ))[0]!.id as string;
});

after(() => _setPickingShelfScanForTests("off"));

beforeEach(async () => {
  _setPickingShelfScanForTests("off");
  await reseed(client);
  await client.db.execute(sql`DELETE FROM internal_transfer_orders`);
  await client.db.execute(sql`DELETE FROM picking_orders`);
});

async function rejects(fn: () => Promise<unknown>, message: string): Promise<void> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof HTTPException, `expected HTTPException, got ${error}`);
    assert.equal(error.message, message);
    return;
  }
  assert.fail(`expected HTTPException ${message}`);
}

async function insertTransfer(orderNo: string): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_orders
      (id, order_no, from_org_id, from_sub_inventory_code, to_org_id, status, priority_seq, created_date, last_update_date)
    VALUES (${id}, ${orderNo}, 2, 'STORE1', 5, 'pending', 1, now(), now())`);
  return id;
}

async function insertItem(
  transferOrderId: string,
  qty: number,
  lineNumber: number,
  wclItemNo = "WCL-1002F"
): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_items
      (id, transfer_order_id, part_no, wcl_item_no, qty, line_number, created_date, last_update_date)
    VALUES (${id}, ${transferOrderId}, 'RK73H1JTTD1002F', ${wclItemNo}, ${qty}, ${lineNumber}, now(), now())`);
  return id;
}

async function insertOldLot(qty = 200): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO inventory_lots
      (id, part_no, wcl_item_no, org_id, sub_inventory_code, shelf_code, date_code,
       total_qty, allocated_qty, created_date, last_update_date)
    VALUES (${id}, 'RK73H1JTTD1002F', 'WCL-1002F', 2, 'STORE1', 'A0101', '0111',
            ${qty}, 0, now(), now())`);
  return id;
}

async function openAllocated(transferOrderId: string): Promise<void> {
  await allocateForInternalTransferOrder(client.db, transferOrderId);
  await overrideInternalTransferStatus(client.db, { transferOrderId, status: "allocated", actorId: ACTOR });
}

async function insertPickingOrder(
  orderNo: string,
  qty: number
): Promise<{ orderId: string; itemId: string }> {
  const orderId = randomUUID();
  const itemId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_orders
      (id, order_no, customer_code, org_id, sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${orderId}, ${orderNo}, 'ACME', 5, 'CHECKING', 'pending', 1, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO picking_items
      (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, created_date, last_update_date)
    VALUES (${itemId}, ${orderId}, 'RK73H1JTTD1002F', ${qty}, 1, 1, 1, now(), now())`);
  return { orderId, itemId };
}

async function insertPromise(pickingItemId: string, transferItemId: string, qty: number): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO allocations
      (id, picking_item_id, internal_transfer_item_id, qty, manual, created_date, last_update_date)
    VALUES (${randomUUID()}, ${pickingItemId}, ${transferItemId}, ${qty}, false, now(), now())`);
}

async function previewAndCommit(
  transferOrderId: string,
  batchId: string,
  entries: InternalTransferBatchEntryInput[],
  destinationShelfCode = "A0102"
) {
  const preview = await previewInternalTransferBatch(client.db, transferOrderId, {
    batchId,
    destinationShelfCode,
    entries,
  });
  const result = await commitInternalTransferBatch(client.db, transferOrderId, ACTOR, {
    batchId,
    destinationShelfCode,
    entries,
    planHash: preview.planHash,
  });
  return { preview, result };
}

test("trusted checkbox groups lines/date codes, shelves atomically, auto-finishes, and replays its receipt", async () => {
  _setPickingShelfScanForTests("require-match"); // trusted `all` needs no source scan
  const oldLot = await insertOldLot(200);
  const transferId = await insertTransfer("ITO-BATCH-ALL");
  await insertItem(transferId, 200, 1);
  await insertItem(transferId, 300, 2);
  await openAllocated(transferId);
  const groupKey = internalTransferGroupKey("RK73H1JTTD1002F", "WCL-1002F");
  const batchId = randomUUID();
  const entries: InternalTransferBatchEntryInput[] = [
    { entryId: "all-1", groupKey, mode: "all", qty: 500 },
  ];

  const { preview, result } = await previewAndCommit(transferId, batchId, entries);
  assert.equal(preview.totalQty, 500);
  assert.equal(preview.willAutoFinish, true);
  assert.equal(preview.splits.length, 2);
  assert.deepEqual(preview.splits.map((split) => [split.dateCode, split.qty]), [["0111", 200], ["0326", 300]]);
  assert.equal(result.orderStatus, "finished");
  assert.equal(result.autoFinished, true);
  assert.equal(result.newlyPickedQty, 500);
  assert.equal(result.remainingUnshelvedQty, 0);

  const sourceLots = await client.db.execute(sql`
    SELECT id, total_qty FROM inventory_lots WHERE id IN (${oldLot}, ${LOT_18}) ORDER BY id`);
  const sourceById = new Map(sourceLots.map((row: any) => [row.id, Number(row.total_qty)]));
  assert.equal(sourceById.get(oldLot), 0);
  assert.equal(sourceById.get(LOT_18), 700);
  const destination = await client.db.execute(sql`
    SELECT date_code, total_qty FROM inventory_lots
    WHERE org_id = 5 AND shelf_code = 'A0102' AND part_no = 'RK73H1JTTD1002F'
    ORDER BY date_code`);
  assert.deepEqual(destination.map((row: any) => [row.date_code, Number(row.total_qty)]), [["0111", 200], ["0326", 300]]);
  const packages = await client.db.execute(sql`
    SELECT shelf_code, SUM(qty)::int AS qty FROM internal_transfer_packages
    WHERE transfer_order_id = ${transferId} GROUP BY shelf_code`);
  assert.deepEqual(packages.map((row: any) => [row.shelf_code, Number(row.qty)]), [["A0102", 500]]);
  const tasks = await client.db.execute(sql`
    SELECT id FROM put_away_tasks WHERE internal_transfer_order_id = ${transferId}`);
  assert.equal(tasks.length, 0);

  const replay = await commitInternalTransferBatch(client.db, transferId, ACTOR, {
    batchId,
    destinationShelfCode: "A0102",
    entries,
    planHash: preview.planHash,
  });
  assert.deepEqual(replay, result);
  const replayDestination = await client.db.execute(sql`
    SELECT COALESCE(SUM(total_qty), 0)::int AS qty FROM inventory_lots
    WHERE org_id = 5 AND shelf_code = 'A0102' AND part_no = 'RK73H1JTTD1002F'`);
  assert.equal(Number((replayDestination[0] as any).qty), 500);
  await rejects(
    () => commitInternalTransferBatch(client.db, transferId, ACTOR, {
      batchId,
      destinationShelfCode: "A0102",
      entries: [{ ...entries[0]!, qty: 499 }],
      planHash: preview.planHash,
    }),
    "batch_id_reused"
  );
});

test("partial promise protects the package FIFO prefix and finish materializes only that promise", async () => {
  const transferId = await insertTransfer("ITO-BATCH-PROMISE");
  const itemId = await insertItem(transferId, 100, 1);
  await openAllocated(transferId);
  const promised = await insertPickingOrder("SO-BATCH-PROMISE", 40);
  await insertPromise(promised.itemId, itemId, 40);
  const allocationId = (await client.db.execute(
    sql`SELECT id FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`
  ))[0]!.id as string;
  await scanInternalTransferItem(client.db, itemId, { actorId: ACTOR, allocationId, qty: 100 });

  const groupKey = internalTransferGroupKey("RK73H1JTTD1002F", "WCL-1002F");
  const { preview, result } = await previewAndCommit(transferId, randomUUID(), [
    { entryId: "remainder", groupKey, mode: "all", qty: 60 },
  ]);
  assert.equal(preview.splits.length, 1);
  assert.equal(preview.splits[0]!.sourceKind, "package");
  assert.equal(preview.splits[0]!.qty, 60);
  assert.equal(preview.willAutoFinish, true);
  assert.equal(result.autoFinished, true);

  const stock = await client.db.execute(sql`
    SELECT org_id, sub_inventory_code, shelf_code, total_qty FROM inventory_lots
    WHERE part_no = 'RK73H1JTTD1002F' AND org_id = 5 ORDER BY shelf_code NULLS FIRST`);
  assert.deepEqual(
    stock.map((row: any) => [row.sub_inventory_code, row.shelf_code, Number(row.total_qty)]),
    [["CHECKING", null, 40], [null, "A0102", 60]]
  );
  const item = await client.db.execute(sql`
    SELECT picked_qty, status FROM internal_transfer_items WHERE id = ${itemId}`);
  assert.deepEqual(
    { picked: Number((item[0] as any).picked_qty), status: (item[0] as any).status },
    { picked: 100, status: "picked" }
  );
  const rebuilt = await client.db.execute(sql`
    SELECT qty FROM allocations WHERE picking_item_id = ${promised.itemId}`);
  assert.equal(rebuilt.length, 1);
  assert.equal(Number((rebuilt[0] as any).qty), 40);
});

test("manual and QR splits auto-resolve allocated sources and can use different destinations", async () => {
  _setPickingShelfScanForTests("require-match");
  const oldLot = await insertOldLot(200);
  const transferId = await insertTransfer("ITO-BATCH-MANUAL");
  await insertItem(transferId, 500, 1);
  await openAllocated(transferId);
  const groupKey = internalTransferGroupKey("RK73H1JTTD1002F", "WCL-1002F");
  const manual: InternalTransferBatchEntryInput = {
    entryId: "manual-1",
    groupKey,
    mode: "manual",
    qty: 150,
    // Canonical 0111 is label 1101 under the default WWYY format.
    dateCode: "1101",
  };

  const first = await previewAndCommit(transferId, randomUUID(), [manual]);
  assert.equal(first.preview.splits.length, 1);
  assert.equal(first.preview.splits[0]!.dateCode, "0111");
  assert.equal(first.preview.splits[0]!.sourceShelfCode, "A0101");
  assert.equal(first.result.autoFinished, false);

  const qr: InternalTransferBatchEntryInput = {
    entryId: "qr-1",
    groupKey,
    mode: "qr",
    qty: 50,
    partNo: "RK73H1JTTD1002F",
    wclItemNo: "WCL-1002F",
  };
  const second = await previewAndCommit(transferId, randomUUID(), [qr], "A0103");
  assert.equal(second.preview.splits[0]!.dateCode, "0111");
  assert.equal(second.preview.splits[0]!.sourceShelfCode, "A0101");
  assert.equal(second.result.destinationShelfCode, "A0103");
  assert.equal(second.result.remainingUnshelvedQty, 0);
  const old = await client.db.execute(sql`SELECT total_qty FROM inventory_lots WHERE id = ${oldLot}`);
  assert.equal(Number((old[0] as any).total_qty), 0);
  const destinations = await client.db.execute(sql`
    SELECT shelf_code, total_qty FROM inventory_lots
    WHERE org_id = 5 AND shelf_code IN ('A0102', 'A0103') AND part_no = 'RK73H1JTTD1002F'
    ORDER BY shelf_code`);
  assert.deepEqual(
    destinations.map((row: any) => [row.shelf_code, Number(row.total_qty)]),
    [["A0102", 150], ["A0103", 50]]
  );

  await rejects(
    () => previewInternalTransferBatch(client.db, transferId, {
      batchId: randomUUID(),
      destinationShelfCode: "A0102",
      entries: [{ ...manual, entryId: "wrong-date", qty: 1, dateCode: "1102" }],
    }),
    "batch_no_compatible_stock"
  );
});

test("commit rejects a stale reviewed plan without writing stock or a receipt", async () => {
  const transferId = await insertTransfer("ITO-BATCH-STALE");
  const itemId = await insertItem(transferId, 100, 1);
  await openAllocated(transferId);
  const groupKey = internalTransferGroupKey("RK73H1JTTD1002F", "WCL-1002F");
  const batchId = randomUUID();
  const entries: InternalTransferBatchEntryInput[] = [
    { entryId: "all", groupKey, mode: "all", qty: 100 },
  ];
  const preview = await previewInternalTransferBatch(client.db, transferId, {
    batchId,
    destinationShelfCode: "A0102",
    entries,
  });
  await client.db.execute(sql`
    UPDATE internal_transfer_allocations SET qty = 80 WHERE transfer_item_id = ${itemId}`);
  await rejects(
    () => commitInternalTransferBatch(client.db, transferId, ACTOR, {
      batchId,
      destinationShelfCode: "A0102",
      entries,
      planHash: preview.planHash,
    }),
    "plan_changed"
  );
  const source = await client.db.execute(sql`SELECT total_qty FROM inventory_lots WHERE id = ${LOT_18}`);
  assert.equal(Number((source[0] as any).total_qty), 1000);
  const packages = await client.db.execute(sql`
    SELECT id FROM internal_transfer_packages WHERE transfer_order_id = ${transferId}`);
  assert.equal(packages.length, 0);
  const receipt = await client.db.execute(sql`
    SELECT id FROM internal_transfer_batch_receipts WHERE id = ${batchId}`);
  assert.equal(receipt.length, 0);
});

test("BUG-069: dock-source batch pick shelves the canonical date code, not the label format", async () => {
  // Dock-only part (no shelf lots) + in-hand receiving carton with a
  // LABEL-format date code ("1101" under the wwyy default → canonical
  // "0111") — the allocation pools dock stock.
  const partNo = "BUG069-P1";
  const wclItemNo = "WCL-069";
  const roId = randomUUID();
  const invId = randomUUID();
  const riiId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO receiving_orders (id, batch_no, status, org_id, created_date, last_update_date)
    VALUES (${roId}, 'B-069', 'in_hand', 2, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoices (id, receiving_order_id, invoice_no, org_id, created_date, last_update_date)
    VALUES (${invId}, ${roId}, 'INV-069', 2, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoice_items
      (id, receiving_invoice_id, part_no, wcl_item_no, line_qty, received_qty, ctn_no, date_code,
       org_id, sub_inventory_code, created_date, last_update_date)
    VALUES (${riiId}, ${invId}, ${partNo}, ${wclItemNo}, 100, 100, 'CTN-069', '1101',
            2, 'STORE1', now(), now())`);

  const transferId = await insertTransfer("ITO-BATCH-DOCK");
  const itemId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_items
      (id, transfer_order_id, part_no, wcl_item_no, qty, line_number, created_date, last_update_date)
    VALUES (${itemId}, ${transferId}, ${partNo}, ${wclItemNo}, 100, 1, now(), now())`);
  await openAllocated(transferId);
  const alloc = (await client.db.execute(sql`
    SELECT receiving_invoice_item_id FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`))[0] as any;
  assert.equal(alloc?.receiving_invoice_item_id, riiId);

  const groupKey = internalTransferGroupKey(partNo, wclItemNo);
  const { preview, result } = await previewAndCommit(transferId, randomUUID(), [
    // The PDA sends the entry's date code in the warehouse's LABEL format.
    { entryId: "m1", groupKey, mode: "manual", qty: 100, dateCode: "1101" },
  ]);
  assert.equal(preview.totalQty, 100);
  assert.equal(result.newlyPickedQty, 100);
  assert.deepEqual(preview.splits.map((split) => [split.dateCode, split.qty]), [["0111", 100]]);

  // The transfer package AND the destination lot store the canonical code —
  // before the fix the label-format "1101" landed in inventory_lots (the
  // flipped-date report).
  const pkg = (await client.db.execute(sql`
    SELECT date_code FROM internal_transfer_packages WHERE transfer_order_id = ${transferId}`))[0] as any;
  assert.equal(pkg?.date_code, "0111");
  const destination = (await client.db.execute(sql`
    SELECT date_code, total_qty FROM inventory_lots
    WHERE org_id = 5 AND shelf_code = 'A0102' AND part_no = ${partNo}`))[0] as any;
  assert.equal(destination?.date_code, "0111");
  assert.equal(Number(destination?.total_qty), 100);
});
