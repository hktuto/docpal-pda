// Regression tests for scripts/reconcile-allocations-after-wipe.mjs — the
// nightly HK wipe (18:30 HKT upstream stock re-import) deletes allocations +
// internal_transfer_allocations, rebuilds inventory_lots with NEW ids and
// clears inventory_transactions without recomputing allocated_qty caches.
//
// These tests run the script as a real CLI process against TEST_DATABASE_URL:
// build a world with all four picking source types + transfer allocations,
// snapshot it, simulate the wipe (new lot ids, receiving sources deleted),
// then verify dry-run writes nothing, restore rematches by business key,
// recomputes caches/statuses, writes RESERVE ledger rows and is idempotent
// on re-run. Sources that no longer exist must be skipped, never guessed.

import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { reseed, setupTestDb, TEST_DATABASE_URL, type TestDb } from "./test-helper.js";

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/reconcile-allocations-after-wipe.mjs");

let client: TestDb;
let backupDir: string;
let orderId: string;

const ids = {
  itemLot: "wr-item-lot",
  itemRecvLine: "wr-item-recv-line",
  itemRecvOrder: "wr-item-recv-order",
  itemTransfer: "wr-item-transfer",
  lot1: "wr-lot-1",
  lot2: "wr-lot-2",
  recOrder: "wr-rec-order",
  invoice: "wr-invoice",
  recLine: "wr-rec-line",
  recOrderLine: "wr-rec-orderline",
  allocLot: "wr-alloc-lot",
  allocRecvLine: "wr-alloc-recv-line",
  allocRecvOrder: "wr-alloc-recv-order",
  allocTransfer: "wr-alloc-transfer",
  transferOrder: "wr-transfer",
  titemPromise: "wr-titem-promise",
  titemLot: "wr-titem-lot",
  titemRecv: "wr-titem-recv",
  tallocLot: "wr-talloc-lot",
  tallocRecv: "wr-talloc-recv",
};

async function rows(query: ReturnType<typeof sql>): Promise<Record<string, any>[]> {
  const out = await client.db.execute(query);
  return out as unknown as Record<string, any>[];
}

async function scalar(query: ReturnType<typeof sql>): Promise<number> {
  return Number((await rows(query))[0].value);
}

async function value(query: ReturnType<typeof sql>): Promise<unknown> {
  return (await rows(query))[0].value;
}

async function runCli(mode: string, extra: string[] = []): Promise<string> {
  return execFileSync(process.execPath, [scriptPath, mode, "--dir", backupDir, ...extra], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function makeWorld(): Promise<void> {
  await reseed(client);
  orderId = (await rows(sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`))[0].id;
  await client.db.execute(sql`DELETE FROM allocations`);
  await client.db.execute(sql`DELETE FROM internal_transfer_allocations`);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${orderId}`);
  await client.db.execute(sql`DELETE FROM picking_items WHERE picking_order_id = ${orderId}`);
  await client.db.execute(sql`
    UPDATE picking_orders
    SET status = 'pending', allocation_status = 'unallocated', working_by = NULL, working_at = NULL
    WHERE id = ${orderId}`);

  // Picking demand: one item per source type (lot / receiving line /
  // receiving order / internal-transfer promise).
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, created_date, last_update_date)
    VALUES
      (${ids.itemLot}, ${orderId}, 'WR-PART-1', 10, 101, 1, now(), now()),
      (${ids.itemRecvLine}, ${orderId}, 'WR-PART-2', 10, 102, 2, now(), now()),
      (${ids.itemRecvOrder}, ${orderId}, 'WR-PART-3', 10, 103, 3, now(), now()),
      (${ids.itemTransfer}, ${orderId}, 'WR-PART-4', 10, 104, 4, now(), now())`);

  await client.db.execute(sql`
    INSERT INTO inventory_lots
      (id, part_no, date_code, lot_code, coo, cow, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES
      (${ids.lot1}, 'WR-PART-1', '2601', 'WR-LOT-A', 'CN', 'TW', 'WR-BOX-1', 2, 'STORE1', 10, now(), now()),
      (${ids.lot2}, 'WR-PART-T2', '2602', 'WR-LOT-B', 'CN', 'TW', 'WR-BOX-2', 2, 'STORE1', 20, now(), now())`);

  await client.db.execute(sql`
    INSERT INTO receiving_orders (id, batch_no, org_id, status, created_date, last_update_date)
    VALUES (${ids.recOrder}, 'WR-BATCH', 2, 'in_hand', now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoices (id, receiving_order_id, invoice_no, org_id, created_date, last_update_date)
    VALUES (${ids.invoice}, ${ids.recOrder}, 'WR-INVOICE', 2, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoice_items
      (id, receiving_invoice_id, part_no, po_no, po_line, received_qty, ctn_no, org_id, sub_inventory_code, created_date, last_update_date)
    VALUES
      (${ids.recLine}, ${ids.invoice}, 'WR-PART-2', 'PO-WR', '10', 100, 'WR-CTN', 2, 'STORE1', now(), now()),
      (${ids.recOrderLine}, ${ids.invoice}, 'WR-PART-3', 'PO-WR', '20', 100, NULL, 2, 'STORE1', now(), now())`);

  await client.db.execute(sql`
    INSERT INTO internal_transfer_orders (id, order_no, status, allocation_status, created_date, last_update_date)
    VALUES (${ids.transferOrder}, 'WR-TO-1', 'allocated', 'allocated', now(), now())`);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, line_id, line_number, created_date, last_update_date)
    VALUES
      (${ids.titemPromise}, ${ids.transferOrder}, 'WR-PART-4', 10, 201, 11, now(), now()),
      (${ids.titemLot}, ${ids.transferOrder}, 'WR-PART-T2', 20, 202, 12, now(), now()),
      (${ids.titemRecv}, ${ids.transferOrder}, 'WR-PART-2', 10, 203, 13, now(), now())`);

  // Allocations covering every source type + the caches they drive.
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, receiving_invoice_item_id, receiving_order_id, internal_transfer_item_id, qty, manual)
    VALUES
      (${ids.allocLot}, ${ids.itemLot}, ${ids.lot1}, NULL, NULL, NULL, 10, false),
      (${ids.allocRecvLine}, ${ids.itemRecvLine}, NULL, ${ids.recLine}, NULL, NULL, 10, true),
      (${ids.allocRecvOrder}, ${ids.itemRecvOrder}, NULL, NULL, ${ids.recOrder}, NULL, 10, false),
      (${ids.allocTransfer}, ${ids.itemTransfer}, NULL, NULL, NULL, ${ids.titemPromise}, 10, false)`);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_allocations (id, transfer_item_id, inventory_lot_id, receiving_invoice_item_id, receiving_order_id, qty, manual)
    VALUES
      (${ids.tallocLot}, ${ids.titemLot}, ${ids.lot2}, NULL, NULL, 20, false),
      (${ids.tallocRecv}, ${ids.titemRecv}, NULL, ${ids.recLine}, NULL, 10, false)`);
  await client.db.execute(sql`
    UPDATE picking_items SET allocated_qty = 10 WHERE id IN
      (${ids.itemLot}, ${ids.itemRecvLine}, ${ids.itemRecvOrder}, ${ids.itemTransfer})`);
  await client.db.execute(sql`
    UPDATE inventory_lots SET allocated_qty = CASE id WHEN ${ids.lot1} THEN 10 WHEN ${ids.lot2} THEN 20 ELSE allocated_qty END`);
  await client.db.execute(sql`
    UPDATE internal_transfer_items SET allocated_qty = CASE id
      WHEN ${ids.titemPromise} THEN 10 WHEN ${ids.titemLot} THEN 20 WHEN ${ids.titemRecv} THEN 10
      ELSE allocated_qty END`);
}

/** The nightly wipe: reservation layer deleted, lots rebuilt with NEW ids
 *  (same business keys), transactions cleared, one receiving source gone,
 *  allocated_qty caches left stale (exactly the production symptom). */
async function simulateWipe(): Promise<void> {
  await client.db.execute(sql`DELETE FROM allocations`);
  await client.db.execute(sql`DELETE FROM internal_transfer_allocations`);
  await client.db.execute(sql`DELETE FROM inventory_transactions`);
  await client.db.execute(sql`DELETE FROM inventory_lots`);
  await client.db.execute(sql`
    INSERT INTO inventory_lots
      (id, part_no, date_code, lot_code, coo, cow, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES
      ('wr-lot-1-new', 'WR-PART-1', '2601', 'WR-LOT-A', 'CN', 'TW', 'WR-BOX-1', 2, 'STORE1', 10, now(), now()),
      ('wr-lot-2-new', 'WR-PART-T2', '2602', 'WR-LOT-B', 'CN', 'TW', 'WR-BOX-2', 2, 'STORE1', 20, now(), now())`);
  await client.db.execute(sql`DELETE FROM receiving_orders WHERE id = ${ids.recOrder}`);
  // allocated_qty caches stay stale: picking items 10/10/10/10, transfer
  // items 10/20/10, no allocation rows back them.
}

before(async () => {
  client = await setupTestDb();
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "wipe-reconcile-"));
});

test("backup captures both allocation tables with business keys and replaces the same-day file", async () => {
  await makeWorld();
  await runCli("backup");
  await runCli("backup");
  const files = fs.readdirSync(backupDir).filter((f) => f.startsWith("backup-"));
  assert.equal(files.length, 1, `one same-day snapshot, got ${files.join(",")}`);
  const doc = JSON.parse(fs.readFileSync(path.join(backupDir, files[0]), "utf8"));
  assert.equal(doc.kind, "allocation-wipe-backup");
  assert.equal(doc.pickingAllocations.length, 4);
  assert.equal(doc.transferAllocations.length, 2);

  const lot = doc.pickingAllocations.find((r: any) => r.allocationId === ids.allocLot);
  assert.equal(lot.lotPartNo, "WR-PART-1");
  assert.equal(lot.lotId, ids.lot1);
  assert.equal(lot.dateCode, "2601");
  assert.equal(lot.orderNo, "SO-DEMO-0001");
  const transfer = doc.pickingAllocations.find((r: any) => r.allocationId === ids.allocTransfer);
  assert.equal(transfer.sourceType, "internal_transfer_item");
  assert.equal(transfer.transferSourceItemId, ids.titemPromise);
  assert.equal(transfer.transferOrderNo, "WR-TO-1");
  assert.equal(String(transfer.transferLineId), "201"); // bigint serializes as string
  const tLot = doc.transferAllocations.find((r: any) => r.allocationId === ids.tallocLot);
  assert.equal(tLot.lotId, ids.lot2);
  const tRecv = doc.transferAllocations.find((r: any) => r.allocationId === ids.tallocRecv);
  assert.equal(tRecv.sourceType, "receiving_invoice_item");
  assert.equal(tRecv.invoiceNo, "WR-INVOICE");
  assert.equal(tRecv.ctnNo, "WR-CTN");
});

test("dry-run reports the plan and writes nothing", async () => {
  await simulateWipe();
  const out = await runCli("restore");
  assert.match(out, /DRY-RUN only/);
  assert.equal(await scalar(sql`SELECT count(*) AS value FROM allocations`), 0);
  assert.equal(await scalar(sql`SELECT count(*) AS value FROM internal_transfer_allocations`), 0);
  // caches untouched
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM picking_items WHERE id = ${ids.itemLot}`), 10);
  // plan content: restores + skips
  assert.match(out, /picking allocations: 2 restored/);
  assert.match(out, /transfer allocations: 1 restored/);
  assert.match(out, /receiving_item_not_found|receiving_order_not_found/);
});

test("restore rematches by business key, skips gone sources, recomputes caches, writes ledger", async () => {
  const out = await runCli("restore", ["--apply"]);
  assert.match(out, /APPLIED:/);

  const allocs = await rows(sql`
    SELECT id, picking_item_id AS item, inventory_lot_id AS lot, receiving_invoice_item_id AS rii,
           receiving_order_id AS ro, internal_transfer_item_id AS iti, qty, manual
    FROM allocations ORDER BY id`);
  assert.deepEqual(
    allocs.map((a) => a.id),
    [ids.allocLot, ids.allocTransfer]
  );
  assert.equal(allocs[0].item, ids.itemLot);
  assert.equal(allocs[0].lot, "wr-lot-1-new"); // rematched to the rebuilt lot
  assert.equal(allocs[0].qty, 10);
  assert.equal(allocs[1].item, ids.itemTransfer);
  assert.equal(allocs[1].iti, ids.titemPromise);

  const tallocs = await rows(sql`
    SELECT id, transfer_item_id AS item, inventory_lot_id AS lot, qty
    FROM internal_transfer_allocations ORDER BY id`);
  assert.deepEqual(tallocs.map((a) => a.id), [ids.tallocLot]);
  assert.equal(tallocs[0].lot, "wr-lot-2-new");
  assert.equal(tallocs[0].item, ids.titemLot);

  // allocated_qty caches recomputed from the restored rows (+ skipped rows zeroed)
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM inventory_lots WHERE id = 'wr-lot-1-new'`), 10);
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM inventory_lots WHERE id = 'wr-lot-2-new'`), 20);
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM picking_items WHERE id = ${ids.itemLot}`), 10);
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM picking_items WHERE id = ${ids.itemRecvLine}`), 0);
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM picking_items WHERE id = ${ids.itemRecvOrder}`), 0);
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM picking_items WHERE id = ${ids.itemTransfer}`), 10);
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM internal_transfer_items WHERE id = ${ids.titemLot}`), 20);
  assert.equal(await scalar(sql`SELECT allocated_qty AS value FROM internal_transfer_items WHERE id = ${ids.titemRecv}`), 0);

  // allocation statuses refreshed
  assert.equal(await value(sql`SELECT allocation_status AS value FROM picking_orders WHERE id = ${orderId}`), "partial");
  assert.equal(await value(sql`SELECT allocation_status AS value FROM internal_transfer_orders WHERE id = ${ids.transferOrder}`), "partial");

  // RESERVE ledger rows re-documented for the restores
  assert.equal(
    await scalar(sql`SELECT count(*) AS value FROM inventory_transactions WHERE txn_type = 'RESERVE' AND qty_type = 'reserved'`),
    3
  );
  assert.equal(
    await scalar(sql`SELECT count(*) AS value FROM inventory_transactions WHERE reference_id = ${ids.allocLot} AND inventory_lot_id = 'wr-lot-1-new'`),
    1
  );
});

test("restore re-run is a no-op (no double inserts)", async () => {
  const beforeAllocs = await scalar(sql`SELECT count(*) AS value FROM allocations`);
  const beforeTxns = await scalar(sql`SELECT count(*) AS value FROM inventory_transactions`);
  const out = await runCli("restore", ["--apply"]);
  assert.equal(await scalar(sql`SELECT count(*) AS value FROM allocations`), beforeAllocs);
  assert.equal(await scalar(sql`SELECT count(*) AS value FROM internal_transfer_allocations`), 1);
  assert.equal(await scalar(sql`SELECT count(*) AS value FROM inventory_transactions`), beforeTxns);
  assert.match(out, /already present/);
});

test("status reports the remaining backing gap for the skipped rows", async () => {
  const out = await runCli("status");
  assert.match(out, /picking_items_unbacked/);
});
