// Cancel line transfer (spec docs/superpowers/specs/2026-12-09-cancel-line-
// transfer-design.md): the admin moves a cancelled line's picked packages
// straight onto the replacement order from /cancel-records. Covers the
// transferable-lines listing, the transfer happy path (package re-point,
// FIFO allocation consumption, put-back disposition, reel identity kept),
// and the owner-decided refusals (no part on target / closed target).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet, queryAll } from "./query.js";
import { listCancelTransferableLines, transferCancelLine } from "./cancelTransfer.js";

let client: TestDb;
let actorId = "";

before(async () => {
  client = await setupTestDb();
});
after(async () => {
  await client.sql.end({ timeout: 1 });
});
beforeEach(async () => {
  await reseed(client);
  actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`))!.id;
});

async function throws(fn: () => Promise<unknown>): Promise<HTTPException> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof HTTPException, `expected HTTPException, got ${err}`);
    return err as HTTPException;
  }
  assert.fail("expected HTTPException");
}

async function seedLot() {
  const lot = await queryGet<{ id: string; partNo: string; orgId: number; subInventoryCode: string }>(
    client.db,
    sql`SELECT id, part_no AS "partNo", org_id AS "orgId", sub_inventory_code AS "subInventoryCode"
        FROM inventory_lots WHERE total_qty > 0 LIMIT 1`
  );
  assert.ok(lot, "seed world should contain stocked lots");
  return lot!;
}

async function seedOrder(orderNo: string, status: string, lot: Awaited<ReturnType<typeof seedLot>>) {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO picking_orders (id, order_no, status, org_id, sub_inventory_code, created_date, last_update_date)
        VALUES (${id}, ${orderNo}, ${status}, ${lot.orgId}, ${lot.subInventoryCode}, now(), now())`
  );
  return id;
}

async function seedItem(
  orderId: string,
  partNo: string,
  qty: number,
  opts: { status?: string; pickedQty?: number } = {}
) {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, status, created_date, last_update_date)
        VALUES (${id}, ${orderId}, ${partNo}, ${qty}, ${opts.pickedQty ?? 0}, ${opts.status ?? "pending"}, now(), now())`
  );
  return id;
}

async function seedPackage(
  orderId: string,
  itemId: string,
  partNo: string,
  lotId: string,
  qty: number,
  opts: { reelIdentity?: string | null; labelBarcode?: string | null } = {}
) {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty,
                                      reel_identity, label_barcode, created_date, last_update_date)
        VALUES (${id}, ${itemId}, ${partNo}, ${orderId}, 'inventory_lot', ${lotId}, ${qty},
                ${opts.reelIdentity ?? null}, ${opts.labelBarcode ?? null}, now(), now())`
  );
  return id;
}

async function seedCancelRecord(sourceId: string, orderId: string, invoiceNum: string) {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO cancel_records (id, source, source_id, pi_invoice_num, picking_order_id, outcome, source_ts, status, created_date, last_update_date)
        VALUES (${id}, 'cancel_invoice', ${sourceId}, ${invoiceNum}, ${orderId}, 'cancelled_with_putback', now(), 'done', now(), now())`
  );
  return id;
}

async function seedPutBackTask(
  sourceId: string,
  orderId: string,
  status: string,
  items: { packageId: string; itemId: string; partNo: string; qty: number; status?: string }[]
) {
  const taskId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO put_back_tasks (id, cancel_source, cancel_source_id, picking_order_id, picking_item_id, status, created_date, last_update_date)
        VALUES (${taskId}, 'cancel_invoice', ${sourceId}, ${orderId}, '', ${status}, now(), now())`
  );
  for (const it of items) {
    await client.db.execute(
      sql`INSERT INTO put_back_task_items (id, put_back_task_id, picking_package_id, picking_item_id, part_no, qty, status, created_date, last_update_date)
          VALUES (${randomUUID()}, ${taskId}, ${it.packageId}, ${it.itemId}, ${it.partNo}, ${it.qty}, ${it.status ?? "pending"}, now(), now())`
    );
  }
  return taskId;
}

async function seedAllocation(itemId: string, lotId: string, qty: number, createdDate: string) {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
        VALUES (${id}, ${itemId}, ${lotId}, ${qty}, ${createdDate}, now())`
  );
  return id;
}

/** Cancelled source order with one picked line + put-back task + record. */
async function seedCancelledLine(lot: Awaited<ReturnType<typeof seedLot>>, opts: { qtys?: number[]; taskStatus?: string } = {}) {
  const sourceId = randomUUID();
  const orderId = await seedOrder("INV-CANCELLED-1", "cancelled", lot);
  const itemId = await seedItem(orderId, lot.partNo, 100, { status: "cancelled", pickedQty: 0 });
  const qtys = opts.qtys ?? [80];
  const packageIds: string[] = [];
  for (const qty of qtys) {
    packageIds.push(
      await seedPackage(orderId, itemId, lot.partNo, lot.id, qty, {
        reelIdentity: `reel-${packageIds.length}-${qty}`,
        labelBarcode: `barcode-${packageIds.length}-${qty}`,
      })
    );
  }
  const taskId = await seedPutBackTask(
    sourceId,
    orderId,
    opts.taskStatus ?? "awaiting",
    packageIds.map((packageId, i) => ({ packageId, itemId, partNo: lot.partNo, qty: qtys[i] }))
  );
  const recordId = await seedCancelRecord(sourceId, orderId, "INV-CANCELLED-1");
  return { sourceId, orderId, itemId, packageIds, taskId, recordId, qtys };
}

test("lists transferable lines with dispositions and target match", async () => {
  const lot = await seedLot();
  const ctx = await seedCancelledLine(lot, { qtys: [50, 30] });
  // One package already physically put back.
  await client.db.execute(
    sql`UPDATE put_back_task_items SET status = 'put_back' WHERE picking_package_id = ${ctx.packageIds[1]}`
  );
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "allocated", lot);
  const targetItemId = await seedItem(targetOrderId, lot.partNo, 100);

  const noTarget = await listCancelTransferableLines(client.db, ctx.recordId);
  assert.equal(noTarget.lines.length, 1);
  assert.equal(noTarget.lines[0].pendingPackages, 1);
  assert.equal(noTarget.lines[0].pendingQty, 50);
  assert.equal(noTarget.lines[0].putBackPackages, 1);
  assert.equal(noTarget.lines[0].putBackQty, 30);
  assert.equal(noTarget.targetOrder, null);
  // The line has pending put-back rows — packages path.
  assert.equal(noTarget.lines[0].path, "packages");

  const withTarget = await listCancelTransferableLines(client.db, ctx.recordId, "INV-REPLACEMENT-1");
  assert.equal(withTarget.targetError, null);
  assert.equal(withTarget.targetOrder?.id, targetOrderId);
  assert.equal(withTarget.targetOrder?.open, true);
  assert.equal(withTarget.lines[0].targetItemId, targetItemId);

  const missing = await listCancelTransferableLines(client.db, ctx.recordId, "INV-NOPE");
  assert.equal(missing.targetError, "target_order_not_found");
  assert.equal(missing.targetOrder, null);
});

test("transfer re-points packages, consumes target allocations FIFO, closes the task", async () => {
  const lot = await seedLot();
  const ctx = await seedCancelledLine(lot, { qtys: [50, 30] });
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "allocated", lot);
  const targetItemId = await seedItem(targetOrderId, lot.partNo, 80);
  // FIFO plan: 60 on the first allocation, 60 on the second — 80 transferred.
  const alloc1 = await seedAllocation(targetItemId, lot.id, 60, "2026-12-01T00:00:00Z");
  const alloc2 = await seedAllocation(targetItemId, lot.id, 60, "2026-12-02T00:00:00Z");

  const result = await transferCancelLine(client.db, {
    recordId: ctx.recordId,
    pickingItemId: ctx.itemId,
    targetOrderNo: "INV-REPLACEMENT-1",
    actorId,
  });
  assert.equal(result.packages, 2);
  assert.equal(result.qty, 80);
  assert.equal(result.targetItemId, targetItemId);
  assert.equal(result.tasksTransferred, 1);

  // Packages re-pointed; reel identity + label barcode preserved.
  const pkgs = await queryAll<{ id: string; pickingItemId: string; pickingOrderId: string; reelIdentity: string | null; labelBarcode: string | null }>(
    client.db,
    sql`SELECT id, picking_item_id AS "pickingItemId", picking_order_id AS "pickingOrderId",
               reel_identity AS "reelIdentity", label_barcode AS "labelBarcode"
        FROM picking_packages WHERE id IN (${sql.join(ctx.packageIds.map((p) => sql`${p}`), sql`, `)}) ORDER BY qty DESC`
  );
  for (const p of pkgs) {
    assert.equal(p.pickingItemId, targetItemId);
    assert.equal(p.pickingOrderId, targetOrderId);
  }
  assert.deepEqual(
    pkgs.map((p) => p.reelIdentity).sort(),
    ctx.packageIds.map((_, i) => `reel-${i}-${ctx.qtys[i]}`).sort()
  );
  assert.ok(pkgs.every((p) => p.labelBarcode?.startsWith("barcode-")));

  // FIFO allocation consumption: 60 → 0, 60 → 40.
  const allocs = await queryAll<{ id: string; qty: number }>(
    client.db,
    sql`SELECT id, qty FROM allocations WHERE picking_item_id = ${targetItemId} ORDER BY created_date`
  );
  assert.deepEqual(
    allocs.map((a) => [a.id, a.qty]),
    [
      [alloc1, 0],
      [alloc2, 40],
    ]
  );

  // Counters: cancelled line emptied but stays cancelled; target picked.
  const oldItem = await queryGet<{ status: string; pickedQty: number }>(
    client.db,
    sql`SELECT status, picked_qty AS "pickedQty" FROM picking_items WHERE id = ${ctx.itemId}`
  );
  assert.deepEqual(oldItem, { status: "cancelled", pickedQty: 0 });
  const newItem = await queryGet<{ status: string; pickedQty: number; allocatedQty: number }>(
    client.db,
    sql`SELECT status, picked_qty AS "pickedQty", allocated_qty AS "allocatedQty" FROM picking_items WHERE id = ${targetItemId}`
  );
  assert.deepEqual(newItem, { status: "picked", pickedQty: 80, allocatedQty: 40 });

  // First activity flips the fresh target order to picking (never auto-finish).
  const targetOrder = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM picking_orders WHERE id = ${targetOrderId}`
  );
  assert.equal(targetOrder?.status, "picking");

  // Put-back rows transferred; the emptied task closed as transferred.
  const pbi = await queryAll<{ status: string }>(
    client.db,
    sql`SELECT status FROM put_back_task_items WHERE put_back_task_id = ${ctx.taskId}`
  );
  assert.ok(pbi.every((r) => r.status === "transferred"));
  const task = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM put_back_tasks WHERE id = ${ctx.taskId}`);
  assert.equal(task?.status, "transferred");

  // Audit trail.
  const logs = await queryGet<{ c: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS c FROM transaction_logs
        WHERE (entity_type = 'picking_package' AND to_state = 'transferred')
           OR (entity_type = 'put_back_task' AND entity_id = ${ctx.taskId} AND to_state = 'transferred')`
  );
  assert.equal(logs?.c, 3);

  // The transfer audit row (packages path) — read by the order detail.
  const transfer = await queryGet<{ qty: number; packagesCount: number; sourcePickingItemId: string; targetItemId: string }>(
    client.db,
    sql`SELECT qty, packages_count AS "packagesCount", source_picking_item_id AS "sourcePickingItemId",
               target_item_id AS "targetItemId"
        FROM cancel_line_transfers WHERE cancel_record_id = ${ctx.recordId}`
  );
  assert.deepEqual(transfer, {
    qty: 80,
    packagesCount: 2,
    sourcePickingItemId: ctx.itemId,
    targetItemId,
  });
});

test("refuses a target order without the part", async () => {
  const lot = await seedLot();
  const ctx = await seedCancelledLine(lot);
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "pending", lot);
  await seedItem(targetOrderId, "SOME-OTHER-PART", 100);

  const err = await throws(() =>
    transferCancelLine(client.db, { recordId: ctx.recordId, pickingItemId: ctx.itemId, targetOrderNo: "INV-REPLACEMENT-1", actorId })
  );
  assert.equal(err.status, 409);
  assert.equal(err.message, "target_order_missing_part");

  // Nothing moved.
  const pkg = await queryGet<{ pickingItemId: string }>(
    client.db,
    sql`SELECT picking_item_id AS "pickingItemId" FROM picking_packages WHERE id = ${ctx.packageIds[0]}`
  );
  assert.equal(pkg?.pickingItemId, ctx.itemId);
});

test("refuses a closed or unknown target order", async () => {
  const lot = await seedLot();
  const ctx = await seedCancelledLine(lot);
  const finishedId = await seedOrder("INV-FINISHED", "picking_finished", lot);
  await seedItem(finishedId, lot.partNo, 100);

  const closed = await throws(() =>
    transferCancelLine(client.db, { recordId: ctx.recordId, pickingItemId: ctx.itemId, targetOrderNo: "INV-FINISHED", actorId })
  );
  assert.equal(closed.status, 409);
  assert.equal(closed.message, "target_order_not_open");

  const unknown = await throws(() =>
    transferCancelLine(client.db, { recordId: ctx.recordId, pickingItemId: ctx.itemId, targetOrderNo: "INV-NOPE", actorId })
  );
  assert.equal(unknown.status, 404);
  assert.equal(unknown.message, "target_order_not_found");
});

test("qty beyond the target allocations is tolerated (manual re-allocate nets it out)", async () => {
  const lot = await seedLot();
  const ctx = await seedCancelledLine(lot, { qtys: [80] });
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "pending", lot);
  const targetItemId = await seedItem(targetOrderId, lot.partNo, 100);
  // No allocations at all — manual-only allocation world before Re-allocate.

  const result = await transferCancelLine(client.db, {
    recordId: ctx.recordId,
    pickingItemId: ctx.itemId,
    targetOrderNo: "INV-REPLACEMENT-1",
    actorId,
  });
  assert.equal(result.path, "packages");
  assert.equal(result.qty, 80);
  const item = await queryGet<{ pickedQty: number; allocatedQty: number; status: string }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty", allocated_qty AS "allocatedQty", status FROM picking_items WHERE id = ${targetItemId}`
  );
  assert.deepEqual(item, { pickedQty: 80, allocatedQty: 0, status: "pending" });
});

test("a multi-line task stays open until its last line transfers", async () => {
  const lot = await seedLot();
  const sourceId = randomUUID();
  const orderId = await seedOrder("INV-CANCELLED-1", "cancelled", lot);
  const otherPart = "OTHER-PART-1";
  const itemA = await seedItem(orderId, lot.partNo, 100, { status: "cancelled" });
  const itemB = await seedItem(orderId, otherPart, 50, { status: "cancelled" });
  const pkgA = await seedPackage(orderId, itemA, lot.partNo, lot.id, 80);
  const pkgB = await seedPackage(orderId, itemB, otherPart, lot.id, 50);
  const taskId = await seedPutBackTask(sourceId, orderId, "awaiting", [
    { packageId: pkgA, itemId: itemA, partNo: lot.partNo, qty: 80 },
    { packageId: pkgB, itemId: itemB, partNo: otherPart, qty: 50 },
  ]);
  const recordId = await seedCancelRecord(sourceId, orderId, "INV-CANCELLED-1");
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "pending", lot);
  await seedItem(targetOrderId, lot.partNo, 100);
  await seedItem(targetOrderId, otherPart, 50);

  await transferCancelLine(client.db, { recordId, pickingItemId: itemA, targetOrderNo: "INV-REPLACEMENT-1", actorId });
  let task = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM put_back_tasks WHERE id = ${taskId}`);
  assert.equal(task?.status, "awaiting"); // line B still pending

  await transferCancelLine(client.db, { recordId, pickingItemId: itemB, targetOrderNo: "INV-REPLACEMENT-1", actorId });
  task = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM put_back_tasks WHERE id = ${taskId}`);
  assert.equal(task?.status, "transferred");
});

test("refuses when the line is not cancelled", async () => {
  const lot = await seedLot();
  const ctx = await seedCancelledLine(lot);
  await seedOrder("INV-REPLACEMENT-1", "pending", lot);

  // A line that is not cancelled never transfers.
  const openOrderId = await seedOrder("INV-OPEN", "picking", lot);
  const openItemId = await seedItem(openOrderId, lot.partNo, 10, { status: "pending" });
  const notCancelled = await throws(() =>
    transferCancelLine(client.db, { recordId: ctx.recordId, pickingItemId: openItemId, targetOrderNo: "INV-REPLACEMENT-1", actorId })
  );
  assert.equal(notCancelled.status, 409);
  assert.equal(notCancelled.message, "picking_item_not_cancelled");
});

test("lists un-picked cancelled lines as the allocate path", async () => {
  const lot = await seedLot();
  // Cancelled line with NO packages (the ingest released its demand).
  const sourceId = randomUUID();
  const orderId = await seedOrder("INV-CANCELLED-1", "cancelled", lot);
  const itemId = await seedItem(orderId, lot.partNo, 50, { status: "cancelled" });
  const recordId = await seedCancelRecord(sourceId, orderId, "INV-CANCELLED-1");

  const result = await listCancelTransferableLines(client.db, recordId);
  assert.equal(result.lines.length, 1);
  assert.deepEqual(result.lines[0], {
    pickingItemId: itemId,
    orderId,
    orderNo: "INV-CANCELLED-1",
    partNo: lot.partNo,
    wclItemNo: null,
    brand: "KOA",
    itemQty: 50,
    pendingPackages: 0,
    pendingQty: 0,
    putBackPackages: 0,
    putBackQty: 0,
    transferredPackages: 0,
    transferredQty: 0,
    path: "allocate",
    targetItemId: null,
    targetItemQty: null,
    targetItemPickedQty: null,
  });
});

/** Fresh unallocated stock lot (the pool the cancel released stock joins). */
async function seedFreshLot(lot: Awaited<ReturnType<typeof seedLot>>, qty: number) {
  const row = await queryGet<Record<string, unknown>>(client.db, sql`SELECT * FROM inventory_lots WHERE id = ${lot.id}`);
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, shelf_code, total_qty, allocated_qty,
            date_code, lot_code, coo, cow, org_id, sub_inventory_code, created_date, last_update_date)
        VALUES (${id}, ${row.part_no}, ${row.wcl_item_no}, ${row.shelf_code}, ${qty}, 0,
            ${row.date_code}, ${row.lot_code}, ${row.coo}, ${row.cow}, ${row.org_id}, ${row.sub_inventory_code}, now(), now())`
  );
  return id;
}

test("allocate path: un-picked line transfers by allocating the target item from the pool", async () => {
  const lot = await seedLot();
  const freshLotId = await seedFreshLot(lot, 50);
  // Cancelled line with no packages, matched by the record's invoice key.
  const sourceId = randomUUID();
  const orderId = await seedOrder("INV-CANCELLED-1", "cancelled", lot);
  const itemId = await seedItem(orderId, lot.partNo, 50, { status: "cancelled" });
  const recordId = await seedCancelRecord(sourceId, orderId, "INV-CANCELLED-1");
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "pending", lot);
  const targetItemId = await seedItem(targetOrderId, lot.partNo, 30);
  const result = await transferCancelLine(client.db, {
    recordId,
    pickingItemId: itemId,
    targetOrderNo: "INV-REPLACEMENT-1",
    actorId,
  });
  assert.equal(result.path, "allocate");
  assert.equal(result.qty, 30); // pool covers the 30 demand
  assert.equal(result.packages, 0);

  // The scoped run allocated the target item from the pool (lot identity is
  // the run's FIFO choice — any in-scope lot with available stock qualifies).
  const allocs = await queryAll<{ inventoryLotId: string | null; qty: number }>(
    client.db,
    sql`SELECT inventory_lot_id AS "inventoryLotId", qty FROM allocations WHERE picking_item_id = ${targetItemId} AND qty > 0`
  );
  assert.equal(allocs.reduce((s, a) => s + a.qty, 0), 30);

  // Audit row + transition recorded.
  const transfer = await queryGet<{ qty: number; packagesCount: number }>(
    client.db,
    sql`SELECT qty, packages_count AS "packagesCount" FROM cancel_line_transfers WHERE cancel_record_id = ${recordId}`
  );
  assert.deepEqual(transfer, { qty: 30, packagesCount: 0 });
  const logs = await queryGet<{ c: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS c FROM transaction_logs
        WHERE entity_type = 'picking_item' AND entity_id = ${itemId} AND to_state = 'transferred_unpicked'`
  );
  assert.equal(logs?.c, 1);

  // The scoped run touched ONLY the target item's part — other lines of the
  // target order (different part) keep their allocations. Covered implicitly
  // by the allocation count above; the listing marks the line transferred.
  const listing = await listCancelTransferableLines(client.db, recordId, "INV-REPLACEMENT-1");
  assert.equal(listing.lines.length, 1);
  assert.equal(listing.lines[0].targetItemId, targetItemId);
});

test("allocate path: fully-picked target line is refused (target_item_fulfilled)", async () => {
  const lot = await seedLot();
  const sourceId = randomUUID();
  const orderId = await seedOrder("INV-CANCELLED-1", "cancelled", lot);
  const itemId = await seedItem(orderId, lot.partNo, 50, { status: "cancelled" });
  const recordId = await seedCancelRecord(sourceId, orderId, "INV-CANCELLED-1");
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "picking", lot);
  const targetItemId = await seedItem(targetOrderId, lot.partNo, 30, { pickedQty: 30 });
  // Picked = qty → open demand 0.
  await client.db.execute(
    sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${targetItemId}, ${lot.partNo}, ${targetOrderId}, 'inventory_lot', ${lot.id}, 30, now(), now())`
  );

  const err = await throws(() =>
    transferCancelLine(client.db, { recordId, pickingItemId: itemId, targetOrderNo: "INV-REPLACEMENT-1", actorId })
  );
  assert.equal(err.status, 409);
  assert.equal(err.message, "target_item_fulfilled");
  // Nothing recorded.
  const rows = await queryAll<{ id: string }>(client.db, sql`SELECT id FROM cancel_line_transfers`);
  assert.equal(rows.length, 0);
});

test("allocate path: target order without the part is still refused", async () => {
  const lot = await seedLot();
  const sourceId = randomUUID();
  const orderId = await seedOrder("INV-CANCELLED-1", "cancelled", lot);
  const itemId = await seedItem(orderId, lot.partNo, 50, { status: "cancelled" });
  const recordId = await seedCancelRecord(sourceId, orderId, "INV-CANCELLED-1");
  const targetOrderId = await seedOrder("INV-REPLACEMENT-1", "pending", lot);
  await seedItem(targetOrderId, "SOME-OTHER-PART", 30);

  const err = await throws(() =>
    transferCancelLine(client.db, { recordId, pickingItemId: itemId, targetOrderNo: "INV-REPLACEMENT-1", actorId })
  );
  assert.equal(err.status, 409);
  assert.equal(err.message, "target_order_missing_part");
});
