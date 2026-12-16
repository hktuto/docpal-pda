import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { verifyLabelApply } from "./labelApply.js";
import { extractMoq } from "./custItemLookup.js";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { _setFlowStepsDisabledForTests } from "../config.js";
import { queryAll, queryGet } from "./query.js";
import { allocateAll } from "./allocate.js";
import {
  acquireWorkLock,
  finishPickingOrder,
  scanPickingItem,
} from "./picking.js";
import {
  boxPerItem,
  confirmPackComplete,
  createPackBox,
  deletePackBox,
  getPackOrderDetail,
  listPackOrders,
  listShippingBoxes,
  movePackage,
  movePackScan,
  removePackScan,
  scanPack,
} from "./pack.js";
import { resolveLabelPrintRulesForOrder } from "./labelPrint.js";
import { printOrderLabel } from "./labelPrintParams.js";
import { _setPickingShelfScanForTests } from "../config.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));


let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

/** Reseed with the label stages off — these tests exercise the pack domain,
 *  not the label queues (covered in labeling.test.ts). */
async function reset(): Promise<void> {
  await reseed(client);
  _setFlowStepsDisabledForTests(["label-printing", "labeling"]);
  // reseed does not truncate label_print_rules — clear for a deterministic world.
  await client.db.execute(sql`DELETE FROM label_print_rules`);
}

async function actorIdOf(username = "operator"): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`);
  return row!.id;
}

async function pickingOrderIdOf(orderNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE order_no = ${orderNo}`);
  return row!.id;
}

async function pickingItemIdOf(orderId: string, partNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND part_no = ${partNo}`
  );
  return row!.id;
}

async function allocationIdOf(pickingItemId: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM allocations WHERE picking_item_id = ${pickingItemId}`);
  return row!.id;
}

async function catchHttp(p: Promise<unknown>): Promise<HTTPException> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof HTTPException, `expected HTTPException, got ${err}`);
    return err;
  }
  assert.fail("expected HTTPException");
}

interface PackedFixture {
  orderId: string;
  actorId: string;
  boxId: string;
  packageIds: string[];
}

/** Scan all three seeded items in full, finish, lock, create a box. Caller
 *  drives the pack scans (or uses packAll). */
async function packReadyOrder(): Promise<PackedFixture> {
  const actorId = await actorIdOf();
  await allocateAll(client.db);
  const orderId = await pickingOrderIdOf("SO-DEMO-0001");
  const packageIds: string[] = [];
  for (const [partNo, qty] of [["RK73H1JTTD1002F", 1000], ["RK73H1JTTD2202F", 500], ["RK73B1JTTD181G", 300]] as const) {
    const itemId = await pickingItemIdOf(orderId, partNo);
      const { packageIds: ids } = await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: await allocationIdOf(itemId),
      qty,
    });
    packageIds.push(...ids);
  }
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  await acquireWorkLock(client.db, { orderId, actorId, openStatuses: ["picking_finished"] });
  const { id: boxId } = await createPackBox(client.db, { orderId, actorId });
  return { orderId, actorId, boxId, packageIds };
}

async function pkgOf(packageId: string): Promise<{ rescannedQty: number; shippingBoxId: string | null; labelVerified: boolean }> {
  return (await queryGet<{ rescannedQty: number; shippingBoxId: string | null; labelVerified: boolean }>(
    client.db,
    sql`SELECT rescanned_qty AS "rescannedQty", shipping_box_id AS "shippingBoxId", label_verified AS "labelVerified"
        FROM picking_packages WHERE id = ${packageId}`
  ))!;
}

function identity(partNo: string, qty: number, extra: Record<string, unknown> = {}) {
  return { parsed: { itemId: partNo, qty, ...extra } };
}

// --- queue ---------------------------------------------------------------------

test("queue: finished orders with remaining pack work appear; fully packed drop off", async () => {
  await reset();
  const fx = await packReadyOrder();
  let rows = (await listPackOrders(client.db)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, fx.orderId);
  assert.equal(rows[0].remainingCount, 3);
  assert.equal(rows[0].totalQty, 1800);

  // pack one package → still queued with progress
  const pkg = await queryGet<{ partNo: string; qty: number }>(
    client.db,
    sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`
  );
  await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-1", boxId: fx.boxId, identity: identity(pkg!.partNo, pkg!.qty), actorId: fx.actorId });
  rows = (await listPackOrders(client.db)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].remainingCount, 2);

  // pack the rest → READY, but the order stays on the queue until the
  // operator CONFIRMS (feedback 2026-11-21)
  for (const packageId of fx.packageIds.slice(1)) {
    const p = await queryGet<{ partNo: string; qty: number }>(
      client.db,
      sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${packageId}`
    );
    await scanPack(client.db, { orderId: fx.orderId, raw: `RAW-${packageId}`, boxId: fx.boxId, identity: identity(p!.partNo, p!.qty), actorId: fx.actorId });
  }
  assert.equal((await listPackOrders(client.db)).rows.length, 1, "ready-but-unconfirmed stays queued");
  await confirmPackComplete(client.db, { orderId: fx.orderId, actorId: fx.actorId });
  assert.equal((await listPackOrders(client.db)).rows.length, 0, "confirmed drops off");
});

test("queue: verify step off — pack queue stays empty server-side (order rides packaging)", async () => {
  await reset();
  const fx = await packReadyOrder();
  _setFlowStepsDisabledForTests(["label-printing", "labeling", "verify"]);
  assert.deepEqual(await listPackOrders(client.db), { rows: [], total: 0 });
  _setFlowStepsDisabledForTests(["label-printing", "labeling"]); // restore for later tests
  assert.equal((await listPackOrders(client.db)).rows.length, 1);
});

// --- scan: aggregate credit + box write -----------------------------------------

test("scan: aggregate credit writes rescanned_qty + shipping_box_id; FIFO spanning; remaining cap", async () => {
  await reset();
  const fx = await packReadyOrder();
  // item1 was scanned in ONE package of 1000 — split it into two scans:
  // 400 then 700 (capped at remaining 600).
  const r1 = await scanPack(client.db, {
    orderId: fx.orderId, raw: "RAW-A", boxId: fx.boxId,
    identity: identity("RK73H1JTTD1002F", 400), actorId: fx.actorId,
  });
  assert.equal(r1.orderReady, false);
  assert.deepEqual(r1.credited, [{ packageId: fx.packageIds[0], qty: 400 }]);
  assert.deepEqual(await pkgOf(fx.packageIds[0]), { rescannedQty: 400, shippingBoxId: fx.boxId, labelVerified: false });

  // qty beyond the remaining is rejected whole (client matcher semantics):
  const over = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-OVER", boxId: fx.boxId, identity: identity("RK73H1JTTD1002F", 700), actorId: fx.actorId })
  );
  assert.equal(over.status, 409);
  assert.equal(over.message, "no_pack_match");

  const r2 = await scanPack(client.db, {
    orderId: fx.orderId, raw: "RAW-B", boxId: fx.boxId,
    identity: identity("RK73H1JTTD1002F", 600), actorId: fx.actorId,
  });
  assert.deepEqual(r2.credited, [{ packageId: fx.packageIds[0], qty: 600 }]);

  // fully credited now → pack_already_done
  const again = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-C", boxId: fx.boxId, identity: identity("RK73H1JTTD1002F", 10), actorId: fx.actorId })
  );
  assert.equal(again.status, 409);
  assert.equal(again.message, "pack_already_done");
});

test("scan: one label spanning two packages credits both (one scan row per portion)", async () => {
  await reset();
  const actorId = await actorIdOf();
  await allocateAll(client.db);
  const orderId = await pickingOrderIdOf("SO-DEMO-0001");
  // Two packages of the SAME part (600 + 400) — a pack scan can span both.
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const allocationId = await allocationIdOf(itemId);
  const { packageIds: idsA } = await scanPickingItem(client.db, itemId, { actorId, allocationId, qty: 600 });
  const { packageIds: idsB } = await scanPickingItem(client.db, itemId, { actorId, allocationId, qty: 400 });
  for (const [partNo, qty] of [["RK73H1JTTD2202F", 500], ["RK73B1JTTD181G", 300]] as const) {
    const iid = await pickingItemIdOf(orderId, partNo);
    await scanPickingItem(client.db, iid, { actorId, allocationId: await allocationIdOf(iid), qty });
  }
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  await acquireWorkLock(client.db, { orderId, actorId, openStatuses: ["picking_finished"] });
  const { id: boxId } = await createPackBox(client.db, { orderId, actorId });

  // 500 lands on the first package; the next 300 must span A(100) + B(200) —
  // two pack_scans rows with ONE raw (regression: the (order, raw) unique
  // index used to 500 this scan).
  await scanPack(client.db, { orderId, raw: "RAW-SPLIT-0", boxId, identity: identity("RK73H1JTTD1002F", 500), actorId });
  const span = await scanPack(client.db, { orderId, raw: "RAW-SPLIT-1", boxId, identity: identity("RK73H1JTTD1002F", 300), actorId });
  assert.deepEqual(span.credited, [
    { packageId: idsA[0], qty: 100 },
    { packageId: idsB[0], qty: 200 },
  ]);
  assert.equal((await pkgOf(idsA[0])).rescannedQty, 600);
  assert.equal((await pkgOf(idsB[0])).rescannedQty, 200);
  const detail = await getPackOrderDetail(client.db, orderId);
  assert.equal(detail.scans.filter((r) => r.raw === "RAW-SPLIT-1").length, 2);
  // the order-level dup rule still rejects a re-scan of that raw (owner rule
  // 2026-12-13: the guard is serial-conditional — the re-scan carries the
  // label's serial)
  const dup = await catchHttp(
    scanPack(client.db, { orderId, raw: "RAW-SPLIT-1", boxId, identity: identity("RK73H1JTTD1002F", 100, { serialNo: "SN-1" }), actorId })
  );
  assert.equal(dup.status, 409);
  assert.equal(dup.message, "pack_scan_duplicate");
});

test("scan: part-level matching — a different batch on the scan no longer rejects; the scan row records what was scanned", async () => {
  await reset();
  const fx = await packReadyOrder();
  // Pack-time batch may differ from pick truth (operator decision 2026-11-21):
  // a scan carrying a lot/date the packages do not have still credits by part.
  await client.db.execute(sql`UPDATE picking_packages SET scanned_lot_code = 'LOT-1', scanned_date_code = '2647' WHERE id = ${fx.packageIds[0]}`);
  const credited = await scanPack(client.db, {
    orderId: fx.orderId, raw: "RAW-BATCH-DIFF", boxId: fx.boxId,
    identity: identity("RK73H1JTTD1002F", 10, { lotCode: "NO-SUCH-LOT", dateCode: "9999", coo: "XX" }),
    actorId: fx.actorId,
  });
  assert.deepEqual(credited.credited, [{ packageId: fx.packageIds[0], qty: 10 }]);
  // no part match at all still rejects
  const noMatch = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-NO-PART", boxId: fx.boxId, identity: identity("NO-SUCH-PART", 10), actorId: fx.actorId })
  );
  assert.equal(noMatch.status, 409);
  assert.equal(noMatch.message, "no_pack_match");

  // the scan row keeps the SCAN-TIME batch for display
  const detail = await getPackOrderDetail(client.db, fx.orderId);
  const row = detail.scans.find((r) => r.raw === "RAW-BATCH-DIFF")!;
  assert.equal(row.lotCode, "NO-SUCH-LOT");
  assert.equal(row.coo, "XX");
  assert.equal(row.qty, 10);
});

test("scan: duplicate raw rejects (pack_scan_duplicate); scan rows move between boxes and remove frees the credit", async () => {
  await reset();
  const fx = await packReadyOrder();
  const actorId = fx.actorId;
  const p0 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`);

  // serial-bearing labels dedup by raw (owner rule 2026-12-13)
  const first = await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-DUP-1", boxId: fx.boxId, identity: identity(p0!.partNo, 100, { serialNo: "SN-9" }), actorId });
  assert.equal(first.credited[0].qty, 100);
  const dup = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-DUP-1", boxId: fx.boxId, identity: identity(p0!.partNo, 100, { serialNo: "SN-9" }), actorId })
  );
  assert.equal(dup.status, 409);
  assert.equal(dup.message, "pack_scan_duplicate");

  // owner rule regression: a serial-less label (OKAYA) with the same raw is
  // a different physical reel — it scans on (aggregate matcher + remaining
  // qty protect against over-credit)
  const serialless = await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-DUP-SERIALLESS", boxId: fx.boxId, identity: identity(p0!.partNo, 100), actorId });
  assert.equal(serialless.credited[0].qty, 100);
  const serialless2 = await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-DUP-SERIALLESS", boxId: fx.boxId, identity: identity(p0!.partNo, 100), actorId });
  assert.ok(serialless2.credited.length >= 1);
  // clean the regression rows + their credits so the move/remove flow below
  // operates on the original state
  for (const row of (await getPackOrderDetail(client.db, fx.orderId)).scans.filter((r) => r.raw === "RAW-DUP-SERIALLESS")) {
    await removePackScan(client.db, { scanId: row.id, actorId });
  }

  // move the scan row to a second box (package box follows)
  const { id: box2 } = await createPackBox(client.db, { orderId: fx.orderId, actorId });
  const scanRow = (await getPackOrderDetail(client.db, fx.orderId)).scans.find((r) => r.raw === "RAW-DUP-1")!;
  await movePackScan(client.db, { scanId: scanRow.id, boxId: box2, actorId });
  const afterMove = await getPackOrderDetail(client.db, fx.orderId);
  assert.equal(afterMove.scans.find((r) => r.id === scanRow.id)!.boxId, box2);
  assert.equal(afterMove.boxes.find((b) => b.id === box2)!.orderPackageCount, 1);

  // remove the scan: credit rolls back, the raw frees for a re-scan
  await removePackScan(client.db, { scanId: scanRow.id, actorId });
  const afterRemove = await getPackOrderDetail(client.db, fx.orderId);
  assert.equal(afterRemove.scans.length, 0);
  const pkg = await queryGet<{ rescannedQty: number; boxId: string | null }>(
    client.db, sql`SELECT rescanned_qty AS "rescannedQty", shipping_box_id AS "boxId" FROM picking_packages WHERE id = ${fx.packageIds[0]}`);
  assert.equal(pkg!.rescannedQty, 0);
  assert.equal(pkg!.boxId, null);
  const again = await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-DUP-1", boxId: fx.boxId, identity: identity(p0!.partNo, 100, { serialNo: "SN-9" }), actorId });
  assert.equal(again.credited[0].qty, 100);
});

// --- scan: box-per-item mode (newBox) -------------------------------------------

test("scan: newBox mode — each scan creates its own fresh box in the same tx", async () => {
  await reset();
  const fx = await packReadyOrder();
  const p0 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`);
  const p1 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[1]}`);

  const r1 = await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-MODE-1", newBox: true, identity: identity(p0!.partNo, p0!.qty), actorId: fx.actorId });
  const r2 = await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-MODE-2", newBox: true, identity: identity(p1!.partNo, p1!.qty), actorId: fx.actorId });
  // Two DIFFERENT fresh boxes, neither is the fixture box, creator = the order.
  assert.notEqual(r1.boxId, r2.boxId);
  assert.notEqual(r1.boxId, fx.boxId);
  for (const [r, packageId] of [[r1, fx.packageIds[0]], [r2, fx.packageIds[1]]] as const) {
    const row = await queryGet<{ creator: string | null }>(
      client.db, sql`SELECT picking_order_id AS creator FROM shipping_boxes WHERE id = ${r.boxId}`);
    assert.equal(row!.creator, fx.orderId);
    assert.equal((await pkgOf(packageId)).shippingBoxId, r.boxId);
  }
  assert.equal((await pkgOf(fx.packageIds[0])).rescannedQty, p0!.qty);
  assert.equal((await pkgOf(fx.packageIds[1])).rescannedQty, p1!.qty);

  // Mutually exclusive with boxId.
  const conflict = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-MODE-3", newBox: true, boxId: fx.boxId, identity: identity(p0!.partNo, 1), actorId: fx.actorId })
  );
  assert.equal(conflict.status, 400);
  assert.equal(conflict.message, "box_id_not_allowed_with_new_box");

  // A rejected scan (bad part) leaves NO orphan empty box behind.
  const boxesBefore = (await listShippingBoxes(client.db)).length;
  const bad = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-MODE-BAD", newBox: true, identity: identity("NO-SUCH-PART", 1), actorId: fx.actorId })
  );
  assert.equal(bad.status, 409);
  assert.equal((await listShippingBoxes(client.db)).length, boxesBefore);
});

// --- box per item ---------------------------------------------------------------

test("box per item: one new box per selected scan; credits untouched; unknown scan 404s", async () => {
  await reset();
  const fx = await packReadyOrder();
  // Two full scans of two different parts into ONE box.
  const p0 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`);
  const p1 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[1]}`);
  await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-BPI-1", boxId: fx.boxId, identity: identity(p0!.partNo, p0!.qty), actorId: fx.actorId });
  await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-BPI-2", boxId: fx.boxId, identity: identity(p1!.partNo, p1!.qty), actorId: fx.actorId });
  const before = await getPackOrderDetail(client.db, fx.orderId);
  const scanIds = before.scans.map((r) => r.id);

  const result = await boxPerItem(client.db, { orderId: fx.orderId, scanIds, actorId: fx.actorId });
  assert.equal(result.items.length, 2);
  // Each scan gets its OWN new box (never the original one).
  const boxIds = result.items.map((i) => i.boxId);
  assert.equal(new Set(boxIds).size, 2);
  for (const id of boxIds) assert.notEqual(id, fx.boxId);
  const after = await getPackOrderDetail(client.db, fx.orderId);
  for (const item of result.items) {
    const scan = after.scans.find((r) => r.id === item.scanId)!;
    assert.equal(scan.boxId, item.boxId);
    // The package pointer follows its scan; the credit is untouched.
    const pkg = await pkgOf(item.packageId);
    assert.equal(pkg.shippingBoxId, item.boxId);
  }
  assert.equal((await pkgOf(fx.packageIds[0])).rescannedQty, p0!.qty);
  assert.equal((await pkgOf(fx.packageIds[1])).rescannedQty, p1!.qty);
  // The original box is now empty of this order's scans; the new boxes show.
  assert.equal(after.boxes.find((b) => b.id === boxIds[0])!.orderPackageCount, 1);

  // One unknown id fails the whole batch (404, nothing created).
  const beforeBoxes = after.boxes.length;
  const unknown = await catchHttp(
    boxPerItem(client.db, { orderId: fx.orderId, scanIds: [scanIds[0], "no-such-scan"], actorId: fx.actorId })
  );
  assert.equal(unknown.status, 404);
  assert.equal(unknown.message, "pack_scan_not_found");
  assert.equal((await getPackOrderDetail(client.db, fx.orderId)).boxes.length, beforeBoxes);
});

// --- lock -----------------------------------------------------------------------

test("scan: requires the caller's work lock (pack_lock_required)", async () => {
  await reset();
  const actorId = await actorIdOf();
  // hand-built picked order (no allocation/stock dependency)
  const order2 = randomUUID();
  const item2 = randomUUID();
  await client.db.execute(sql`INSERT INTO picking_orders (id, order_no, status, created_date, last_update_date)
      VALUES (${order2}, 'SO-PACK-LOCK', 'picking', now(), now())`);
  await client.db.execute(sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, created_date, last_update_date)
      VALUES (${item2}, ${order2}, 'RK73H1JTTD1002F', 10, 10, now(), now())`);
  await client.db.execute(sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
      VALUES (${randomUUID()}, ${item2}, 'RK73H1JTTD1002F', ${order2}, 'inventory_lot', 'lock-src', 10, now(), now())`);
  await finishPickingOrder(client.db, { pickingOrderId: order2, actorId });
  const { id: box2 } = await createPackBox(client.db, { orderId: order2, actorId });
  const noLock = await catchHttp(
    scanPack(client.db, { orderId: order2, raw: "RAW-NL", boxId: box2, identity: identity("RK73H1JTTD1002F", 10), actorId })
  );
  assert.equal(noLock.status, 409);
  assert.equal(noLock.message, "pack_lock_required");
});

// --- cross-order ------------------------------------------------------------------

test("scan: no cross-order fallback — another order's part 409s naming its order; unfinished orders are never touched", async () => {
  await reset();
  const fx = await packReadyOrder();
  const actorId = fx.actorId;

  async function seedFinished(orderNo: string, partNo: string, qty: number): Promise<string> {
    const orderId = randomUUID();
    const itemId = randomUUID();
    await client.db.execute(sql`INSERT INTO picking_orders (id, order_no, status, created_date, last_update_date)
        VALUES (${orderId}, ${orderNo}, 'picking_finished', now(), now())`);
    await client.db.execute(sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, created_date, last_update_date)
        VALUES (${itemId}, ${orderId}, ${partNo}, ${qty}, ${qty}, now(), now())`);
    await client.db.execute(sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${itemId}, ${partNo}, ${orderId}, 'inventory_lot', ${`src-${orderNo}`}, ${qty}, now(), now())`);
    return orderId;
  }

  // another finished order shares CROSS-PART-A → the scan names it (no
  // cross-order credit since operator decision 2026-11-22)
  await seedFinished("SO-PACK-B", "CROSS-PART-A", 250);
  await seedFinished("SO-PACK-E", "CROSS-PART-A", 100);
  await seedFinished("SO-PACK-C", "CROSS-PART-C", 250);
  // an unfinished order carrying the same part is never a candidate
  const orderD = randomUUID();
  const itemD = randomUUID();
  await client.db.execute(sql`INSERT INTO picking_orders (id, order_no, status, created_date, last_update_date)
      VALUES (${orderD}, 'SO-PACK-D', 'picking', now(), now())`);
  await client.db.execute(sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, created_date, last_update_date)
      VALUES (${itemD}, ${orderD}, 'CROSS-PART-A', 7, 7, now(), now())`);
  await client.db.execute(sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
      VALUES (${randomUUID()}, ${itemD}, 'CROSS-PART-A', ${orderD}, 'inventory_lot', 'src-D', 7, now(), now())`);

  // cross-order part → 409 with the owning order named in the body
  const otherOrder = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-AMBIG", boxId: fx.boxId, identity: identity("CROSS-PART-A", 100), actorId })
  );
  assert.equal(otherOrder.status, 409);
  const otherBody = (await otherOrder.getResponse().json()) as { error: string; orderNo: string };
  assert.equal(otherBody.error, "label_belongs_to_other_order");
  assert.equal(otherBody.orderNo, "SO-PACK-B");
  // an unknown part still rejects generically
  const noMatch = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-NOBODY", boxId: fx.boxId, identity: identity("NO-SUCH-PART", 10), actorId })
  );
  assert.equal(noMatch.status, 409);
  assert.equal(noMatch.message, "no_pack_match");
  // nothing was credited anywhere — the unfinished order is untouched
  const dQty = await queryGet<{ c: number }>(client.db, sql`SELECT COALESCE(SUM(rescanned_qty),0)::int AS c FROM picking_packages WHERE picking_order_id = ${orderD}`);
  assert.equal(dQty!.c, 0, "unfinished order never credited");
});

// --- COO -------------------------------------------------------------------------

test("scan: one COO per box (box_coo_mismatch rolls back); movePackage enforces the same rule, credits untouched", async () => {
  await reset();
  const fx = await packReadyOrder();
  // give the two first packages distinct COOs
  await client.db.execute(sql`UPDATE picking_packages SET coo = 'JP' WHERE id = ${fx.packageIds[0]}`);
  await client.db.execute(sql`UPDATE picking_packages SET coo = 'CN' WHERE id = ${fx.packageIds[1]}`);

  const p0 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`);
  await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-JP", boxId: fx.boxId, identity: identity(p0!.partNo, p0!.qty, { coo: "JP" }), actorId: fx.actorId });

  const p1 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[1]}`);
  const mixed = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-CN", boxId: fx.boxId, identity: identity(p1!.partNo, p1!.qty, { coo: "CN" }), actorId: fx.actorId })
  );
  assert.equal(mixed.status, 409);
  assert.equal(mixed.message, "box_coo_mismatch");
  // rolled back: package1 still uncredited + unboxed
  assert.deepEqual(await pkgOf(fx.packageIds[1]), { rescannedQty: 0, shippingBoxId: null, labelVerified: false });

  // move package0 out of the box → order re-enters the queue (credits kept)
  await movePackage(client.db, { packageId: fx.packageIds[0], boxId: null, actorId: fx.actorId });
  const afterMove = await pkgOf(fx.packageIds[0]);
  assert.equal(afterMove.shippingBoxId, null);
  assert.equal(afterMove.rescannedQty, p0!.qty, "credits untouched by the move");
  const rows = (await listPackOrders(client.db)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, fx.orderId);

  // moving it into a fresh box is fine (COO rule applies per target box)
  const { id: box2 } = await createPackBox(client.db, { orderId: fx.orderId, actorId: fx.actorId });
  await movePackage(client.db, { packageId: fx.packageIds[0], boxId: box2, actorId: fx.actorId });
  assert.equal((await pkgOf(fx.packageIds[0])).shippingBoxId, box2);

  // box list: only boxes with ≥1 package (box1 was emptied by the move-out)
  const boxes = await listShippingBoxes(client.db);
  assert.deepEqual(boxes.map((b) => ({ id: b.id, packageCount: b.packageCount })), [{ id: box2, packageCount: 1 }]);
  const notEmpty = await catchHttp(deletePackBox(client.db, { boxId: box2, actorId: fx.actorId }));
  assert.equal(notEmpty.status, 409);
  assert.equal(notEmpty.message, "box_not_empty");
  await deletePackBox(client.db, { boxId: fx.boxId, actorId: fx.actorId }); // empty → ok
});

// --- completion -------------------------------------------------------------------

test("completion: all packed = READY only; confirm releases the lock; corrections re-open", async () => {
  await reset();
  const fx = await packReadyOrder();
  for (const packageId of fx.packageIds) {
    const p = await queryGet<{ partNo: string; qty: number }>(
      client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${packageId}`);
    const r = await scanPack(client.db, { orderId: fx.orderId, raw: `RAW-${packageId}`, boxId: fx.boxId, identity: identity(p!.partNo, p!.qty), actorId: fx.actorId });
    if (packageId === fx.packageIds[2]) assert.equal(r.orderReady, true, "last scan reports READY");
  }
  // scans alone never complete: lock held, still queued
  const held = await queryGet<{ workingBy: string | null }>(client.db, sql`SELECT working_by AS "workingBy" FROM picking_orders WHERE id = ${fx.orderId}`);
  assert.equal(held!.workingBy, fx.actorId, "lock held until confirm");
  assert.equal((await listPackOrders(client.db)).rows.length, 1);
  // not-ready guard: removing one scan makes confirm reject
  const scanRow = (await getPackOrderDetail(client.db, fx.orderId)).scans[0]!;
  await removePackScan(client.db, { scanId: scanRow.id, actorId: fx.actorId });
  const early = await catchHttp(confirmPackComplete(client.db, { orderId: fx.orderId, actorId: fx.actorId }));
  assert.equal(early.status, 409);
  assert.equal(early.message, "pack_not_ready");
  // re-scan it, confirm → lock released, off the queue
  const p0 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`);
  await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-REDO", boxId: fx.boxId, identity: identity(p0!.partNo, scanRow.qty), actorId: fx.actorId });
  await confirmPackComplete(client.db, { orderId: fx.orderId, actorId: fx.actorId });
  const lock = await queryGet<{ workingBy: string | null }>(client.db, sql`SELECT working_by AS "workingBy" FROM picking_orders WHERE id = ${fx.orderId}`);
  assert.equal(lock!.workingBy, null, "lock released on confirm");
  assert.equal((await listPackOrders(client.db)).rows.length, 0);

  // correction AFTER confirm: removing a scan re-opens the order
  const after = (await getPackOrderDetail(client.db, fx.orderId)).scans[0]!;
  await removePackScan(client.db, { scanId: after.id, actorId: fx.actorId });
  const rows = (await listPackOrders(client.db)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, fx.orderId);
});

// --- label mode ---------------------------------------------------------------------

async function insertItemRule(orderNoGlob: string): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source)
    VALUES
      (${id}, ${`rule-${id}`}, 'item',
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: orderNoGlob }] })}::jsonb,
       ${`tpl-${id}`}, 100, true, 'internal')
  `);
  return id;
}

async function insertPrint(orderId: string, ruleId: string, packageId: string, raw: string): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO label_prints (id, picking_order_id, rule_id, label_type, print_template_id, expected_label_count, payload, printed_by, created_date, last_update_date)
    VALUES (${randomUUID()}, ${orderId}, ${ruleId}, 'item', 'tpl-x', 1,
            ${JSON.stringify([{ packageId, shippingBoxId: null, params: { barcodeValue: raw, serialNo: "S-1" } }])}::jsonb,
            ${await actorIdOf()}, now(), now())
  `);
}

test("label mode: labeling apply verifies; pack scans gate until applied; verified reel packs full-qty", async () => {
  await reset();
  const fx = await packReadyOrder();
  const ruleId = await insertItemRule("SO-DEMO-*");
  const target = fx.packageIds[1];
  await insertPrint(fx.orderId, ruleId, target, "RAW-INNER-1");

  const p1 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${target}`);

  // pack gate: printed labels not applied yet → every pack scan 409s
  const gated = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-NOT-PRINTED", boxId: fx.boxId, identity: identity(p1!.partNo, p1!.qty), actorId: fx.actorId })
  );
  assert.equal(gated.status, 409);
  const gatedBody = (await gated.getResponse().json()) as { error: string; unapplied: number };
  assert.equal(gatedBody.error, "labeling_pending");
  assert.equal(gatedBody.unapplied, 1);

  // labeling stage: apply the printed label (pairing scan)
  const applied = await verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId });
  assert.equal(applied.packageVerified, true);

  // wrong product pairing → 409
  const wrong = await catchHttp(
    verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId })
  );
  assert.equal(wrong.status, 409);
  assert.equal(wrong.message, "label_already_applied");

  // pack unlocks: the verified package credits its FULL qty in one scan
  const labeled = await scanPack(client.db, {
    orderId: fx.orderId, raw: "RAW-NOT-PRINTED", boxId: fx.boxId,
    identity: identity(p1!.partNo, p1!.qty), actorId: fx.actorId,
  });
  assert.deepEqual(labeled.credited, [{ packageId: target, qty: p1!.qty }]);
  const stamped = await pkgOf(target);
  assert.equal(stamped.labelVerified, true);
  assert.equal(stamped.shippingBoxId, fx.boxId);
  assert.equal(stamped.rescannedQty, p1!.qty);

  // re-scan of the same raw → the package is already fully packed
  const dup = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-NOT-PRINTED", boxId: fx.boxId, identity: identity(p1!.partNo, p1!.qty), actorId: fx.actorId })
  );
  assert.equal(dup.status, 409);
  assert.equal(dup.message, "pack_already_done");
});

test("carton rules: filtered from the finish print rules; order-level print 409s; pack detail exposes label mode", async () => {
  await reset();
  const fx = await packReadyOrder();
  const ruleId = await insertItemRule("SO-DEMO-*");
  const cartonRuleId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source)
    VALUES
      (${cartonRuleId}, 'carton-rule', 'carton',
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-DEMO-*" }] })}::jsonb,
       'tpl-carton', 100, true, 'internal')
  `);

  const { matches } = await resolveLabelPrintRulesForOrder(client.db, fx.orderId);
  assert.deepEqual(matches.map((m) => m.labelType).sort(), ["carton", "item"]);

  const err = await catchHttp(printOrderLabel(client.db, { orderId: fx.orderId, ruleId: cartonRuleId, actorId: fx.actorId }));
  assert.equal(err.status, 409);
  assert.equal(err.message, "carton_rule_mismatch");

  const detail = await getPackOrderDetail(client.db, fx.orderId);
  assert.equal(detail.order.labelMode, true);
  assert.equal(detail.order.cartonRule?.ruleId, cartonRuleId);
  assert.equal(detail.order.orderNo, "SO-DEMO-0001");
  assert.equal(detail.groups.length, 3);
  assert.equal(detail.totals.packageCount, 3);
  // nothing packed yet → the order's packages sit in no box
  assert.equal(detail.boxes.length, 0);

  // pack one package → the box shows up in the detail with contents
  const p0 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`);
  // labeled order → the printed label must be APPLIED (labeling) before pack
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0], "RAW-DETAIL");
  await verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-DETAIL", productRaw: null, actorId: fx.actorId });
  await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-DETAIL", boxId: fx.boxId, identity: identity(p0!.partNo, p0!.qty), actorId: fx.actorId });
  const withBox = await getPackOrderDetail(client.db, fx.orderId);
  assert.equal(withBox.boxes.length, 1);
  assert.equal(withBox.boxes[0].id, fx.boxId);
  assert.equal(withBox.boxes[0].orderPackageCount, 1);
});

test("scan: serialNo perfect-match attributes the exact reel (same date/lot siblings), rejects the duplicate, falls through otherwise", async () => {
  await reset();
  const fx = await packReadyOrder();
  const actorId = fx.actorId;
  // same part, same batch anchor — two reels distinguished only by their raw labels
  const [pkg1, pkg2] = fx.packageIds;
  await client.db.execute(sql`UPDATE picking_packages SET scanned_date_code = '2647', scanned_lot_code = '26476', label_barcode = 'QR-SERIAL-1' WHERE id = ${pkg1}`);
  await client.db.execute(sql`UPDATE picking_packages SET scanned_date_code = '2647', scanned_lot_code = '26476', label_barcode = 'QR-SERIAL-2' WHERE id = ${pkg2}`);

  // reel 2 scanned first: perfect match attributes package2 — NOT FIFO package1
  const r2 = await scanPack(client.db, {
    orderId: fx.orderId, raw: "QR-SERIAL-2", boxId: fx.boxId,
    identity: { parsed: { itemId: "RK73H1JTTD2202F", qty: 500, serialNo: "S2" } },
    actorId,
  });
  assert.deepEqual(r2.credited, [{ packageId: pkg2, qty: 500 }]);

  // reel 1: perfect match attributes package1
  const r1 = await scanPack(client.db, {
    orderId: fx.orderId, raw: "QR-SERIAL-1", boxId: fx.boxId,
    identity: { parsed: { itemId: "RK73H1JTTD1002F", qty: 1000, serialNo: "S1" } },
    actorId,
  });
  assert.deepEqual(r1.credited, [{ packageId: pkg1, qty: 1000 }]);

  // reel 1 again: perfect match + fully credited → reject
  const dup = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "QR-SERIAL-1", boxId: fx.boxId, identity: { parsed: { itemId: "RK73H1JTTD1002F", qty: 1000, serialNo: "S1" } }, actorId })
  );
  assert.equal(dup.status, 409);
  assert.equal(dup.message, "pack_already_done");

  // serial scan with NO perfect match (raw not recorded at pick) → aggregate fallback
  const rest = fx.packageIds[2];
  const p3 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${rest}`);
  const fallback = await scanPack(client.db, {
    orderId: fx.orderId, raw: "QR-UNKNOWN-9", boxId: fx.boxId,
    identity: { parsed: { itemId: p3!.partNo, qty: p3!.qty, serialNo: "S9" } },
    actorId,
  });
  assert.equal(fallback.credited[0].packageId, rest);
});

// --- shipped box guard ------------------------------------------------------------

test("scan: a shipped box rejects (box_already_shipped); unknown box 404s", async () => {
  await reset();
  const fx = await packReadyOrder();
  const p0 = await queryGet<{ partNo: string; qty: number }>(
    client.db, sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${fx.packageIds[0]}`);
  await scanPack(client.db, { orderId: fx.orderId, raw: "RAW-S1", boxId: fx.boxId, identity: identity(p0!.partNo, p0!.qty), actorId: fx.actorId });
  await client.db.execute(sql`UPDATE shipping_boxes SET shipped_at = now() WHERE id = ${fx.boxId}`);
  const shipped = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-S2", boxId: fx.boxId, identity: identity(p0!.partNo, 10), actorId: fx.actorId })
  );
  assert.equal(shipped.status, 409);
  assert.equal(shipped.message, "box_already_shipped");
  const missing = await catchHttp(
    scanPack(client.db, { orderId: fx.orderId, raw: "RAW-S3", boxId: "BOX-NOPE", identity: identity(p0!.partNo, 10), actorId: fx.actorId })
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.message, "box_not_found");
});
