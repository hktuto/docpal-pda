import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryAll, queryGet } from "./query.js";
import { allocateAll } from "./allocate.js";
import {
  acquireWorkLock,
  finishPickingOrder,
  scanPickingItem,
} from "./picking.js";
import { createPackBox, scanPack } from "./pack.js";
import { confirmPackaging, getPackagingOrderDetail, listPackagingOrders } from "./packaging.js";
import { getShippingOrderDetail, listShippingOrders, shipShippingBox } from "./shipping.js";
import { listTaskAssignments, setTaskAssignee } from "./taskAssignments.js";
import { _setFlowStepsDisabledForTests, _setPackagingBoxEntriesForTests, _setStepEnabledForTests, type FlowStep } from "../config.js";
import { _setPickingShelfScanForTests } from "../config.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));


let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

/** Reseed + default steps (packaging OFF — it is opt-in); `packaging` flips the step on.
 *  label_print_rules is not truncated by reseed (see labeling.test.ts) — stale
 *  demo rules would push the fixture order into the label-printing queue. */
async function reset(opts: { packaging?: boolean; disabled?: FlowStep[] } = {}): Promise<void> {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM label_print_rules`);
  _setFlowStepsDisabledForTests(opts.disabled ?? []);
  _setStepEnabledForTests("packaging", opts.packaging === true);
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
    sql`SELECT pi.id FROM picking_items pi
        WHERE pi.picking_order_id = ${orderId} AND pi.part_no = ${partNo}`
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

interface PackagedFixture {
  orderId: string;
  actorId: string;
  boxId: string;
  packageIds: string[];
}

/** The seeded pending order (SO-DEMO-0001) driven all the way through:
 *  allocate → scan all three items → finish → pack every package into one box
 *  (pack-at-verify: rescanned_qty credited + shipping_box_id written). */
async function verifiedOrder(): Promise<PackagedFixture> {
  const actorId = await actorIdOf();
  await allocateAll(client.db);
  const orderId = await pickingOrderIdOf("SO-DEMO-0001");
  const item1 = await pickingItemIdOf(orderId, "RK73H1JTTD1002F"); // qty 1000
  const item2 = await pickingItemIdOf(orderId, "RK73H1JTTD2202F"); // qty 500
  const item3 = await pickingItemIdOf(orderId, "RK73B1JTTD181G"); // qty 300
  const p1 = (await scanPickingItem(client.db, item1, { actorId, allocationId: await allocationIdOf(item1), qty: 1000 })).packageIds[0];
  const p2 = (await scanPickingItem(client.db, item2, { actorId, allocationId: await allocationIdOf(item2), qty: 500 })).packageIds[0];
  const p3 = (await scanPickingItem(client.db, item3, { actorId, allocationId: await allocationIdOf(item3), qty: 300 })).packageIds[0];
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  await acquireWorkLock(client.db, { orderId, actorId, openStatuses: ["picking_finished"] });
  const { id: boxId } = await createPackBox(client.db, { orderId, actorId });
  const packageIds = [p1, p2, p3];
  for (const packageId of packageIds) {
    const pkg = await queryGet<{ partNo: string; qty: number }>(
      client.db,
      sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${packageId}`
    );
    await scanPack(client.db, {
      orderId,
      raw: `RAW-${packageId}`,
      boxId,
      identity: { parsed: { itemId: pkg!.partNo, qty: pkg!.qty } },
      actorId,
    });
  }
  return { orderId, actorId, boxId, packageIds };
}

/** Raw second order whose packages ride in an existing box (cross-order packing). */
async function orderInBox(orderNo: string, boxId: string, status = "picking_finished"): Promise<string> {
  const orderId = randomUUID();
  const itemId = randomUUID();
  await client.db.execute(sql`INSERT INTO picking_orders (id, order_no, status, created_date, last_update_date)
      VALUES (${orderId}, ${orderNo}, ${status}, now(), now())`);
  await client.db.execute(sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, created_date, last_update_date)
      VALUES (${itemId}, ${orderId}, 'RK73B1JTTD181G', 100, now(), now())`);
  // rescanned_qty = qty: the fixture rides in the box as a pack-credited
  // package (pack-at-verify truth) so the order can complete packaging.
  await client.db.execute(sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, rescanned_qty, shipping_box_id, created_date, last_update_date)
      VALUES (${randomUUID()}, ${itemId}, (SELECT part_no FROM picking_items WHERE id = ${itemId}), ${orderId}, 'inventory_lot', 'x-order-src', 100, 100, ${boxId}, now(), now())`);
  return orderId;
}

/** The seeded pending order (SO-DEMO-0001) driven through allocate → scan →
 *  finish but with NO pack work: packages stay unboxed (verify-off world,
 *  or the verify-on regression case before packing). */
async function pickFinishedNoBox(): Promise<{ orderId: string; actorId: string; packageIds: string[] }> {
  const actorId = await actorIdOf();
  await allocateAll(client.db);
  const orderId = await pickingOrderIdOf("SO-DEMO-0001");
  const item1 = await pickingItemIdOf(orderId, "RK73H1JTTD1002F"); // qty 1000
  const item2 = await pickingItemIdOf(orderId, "RK73H1JTTD2202F"); // qty 500
  const item3 = await pickingItemIdOf(orderId, "RK73B1JTTD181G"); // qty 300
  const p1 = (await scanPickingItem(client.db, item1, { actorId, allocationId: await allocationIdOf(item1), qty: 1000 })).packageIds[0];
  const p2 = (await scanPickingItem(client.db, item2, { actorId, allocationId: await allocationIdOf(item2), qty: 500 })).packageIds[0];
  const p3 = (await scanPickingItem(client.db, item3, { actorId, allocationId: await allocationIdOf(item3), qty: 300 })).packageIds[0];
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  return { orderId, actorId, packageIds: [p1, p2, p3] };
}

interface PackagedCols {
  packagedAt: Date | null;
  packedWeight: number | null;
  packedBoxCount: number | null;
  packedPalletCount: number | null;
  packedInputBoxCount: number | null;
  packedCarts: { boxCount: number; weight: number }[] | null;
}

async function packagedRow(orderId: string): Promise<PackagedCols> {
  return (await queryGet<PackagedCols>(
    client.db,
    sql`SELECT packaged_at AS "packagedAt", packed_weight AS "packedWeight",
               packed_box_count AS "packedBoxCount", packed_pallet_count AS "packedPalletCount",
               packed_input_box_count AS "packedInputBoxCount", packed_carts AS "packedCarts"
        FROM picking_orders WHERE id = ${orderId}`
  ))!;
}

// --- queue derivation --------------------------------------------------------------

test("queue: fully-packed order appears with auto box/package counts; unboxed/partial/unpacked-credit/labeling states are excluded", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  const rows = await listPackagingOrders(client.db);
  const row = rows.find((r) => r.id === fx.orderId)!;
  assert.ok(row, "verified order in the packaging queue");
  assert.equal(row.boxCount, 1);
  assert.equal(row.packageCount, 3);
  assert.equal(row.packedBoxCount, null);
  assert.equal(row.assignee, null);

  // a package torn out of the box → not fully boxed
  await client.db.execute(sql`UPDATE picking_packages SET shipping_box_id = NULL WHERE id = ${fx.packageIds[0]}`);
  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), undefined);
  await client.db.execute(sql`UPDATE picking_packages SET shipping_box_id = ${fx.boxId} WHERE id = ${fx.packageIds[0]}`);

  // a pack credit rolled back (re-scan qty dropped) → excluded
  await client.db.execute(sql`UPDATE picking_packages SET rescanned_qty = 0 WHERE id = ${fx.packageIds[0]}`);
  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), undefined);
  await client.db.execute(
    sql`UPDATE picking_packages SET rescanned_qty = qty WHERE id = ${fx.packageIds[0]}`
  );

  // labeling stage still open → excluded
  await client.db.execute(sql`UPDATE picking_orders SET labeling_pending = true WHERE id = ${fx.orderId}`);
  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), undefined);
  await client.db.execute(sql`UPDATE picking_orders SET labeling_pending = false WHERE id = ${fx.orderId}`);

  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId)?.boxCount, 1);
});

test("queue: fully-packed order qualifies (per-package check, no box status gate)", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  const row = (await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId);
  assert.ok(row, "fully-packed order queues");
});

test("detail: boxes listed; unknown order 404", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  const detail = await getPackagingOrderDetail(client.db, fx.orderId);
  assert.equal(detail.orderNo, "SO-DEMO-0001");
  assert.equal(detail.boxes.length, 1);
  assert.equal(detail.boxes[0].id, fx.boxId);
  assert.equal(detail.boxes[0].packageCount, 3);
  assert.equal((await catchHttp(getPackagingOrderDetail(client.db, "nope"))).message, "packaging_order_not_found");
});

// --- confirm ----------------------------------------------------------------------

test("confirm: box mode stamps the 打包記錄 box count + auto count, ledger + SSE event; pending queue drains, completed lists it", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  const result = await confirmPackaging(client.db, {
    orderId: fx.orderId,
    input: { mode: "box", weight: 12.3456, boxCount: 4 },
    actorId: fx.actorId,
  });
  assert.deepEqual(result, { id: fx.orderId, boxCount: 1 });
  const row = await packagedRow(fx.orderId);
  assert.ok(row.packagedAt, "packaged_at stamped");
  assert.equal(row.packedWeight, 12.346, "kg rounded to ≤3 dp");
  assert.equal(row.packedBoxCount, 1, "auto scan count — never overridden by the input");
  assert.equal(row.packedInputBoxCount, 4, "operator's 打包記錄 box count");
  assert.equal(row.packedPalletCount, null);
  assert.equal(row.packedCarts, null);
  const order = await queryGet<{ status: string; packagedBy: string }>(
    client.db,
    sql`SELECT status, packaged_by AS "packagedBy" FROM picking_orders WHERE id = ${fx.orderId}`
  );
  assert.equal(order!.status, "picking_finished", "status untouched (pack never flips it)");
  assert.equal(order!.packagedBy, fx.actorId);

  const log = await queryGet<{ from: string; to: string }>(
    client.db,
    sql`SELECT from_state AS "from", to_state AS "to" FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${fx.orderId} AND to_state = 'packaged'`
  );
  assert.deepEqual(log, { from: "packaging_pending", to: "packaged" });
  const evt = await queryGet<{ topics: string[] }>(
    client.db,
    sql`SELECT topics FROM app_events WHERE type = 'picking.packaged' ORDER BY id DESC LIMIT 1`
  );
  assert.deepEqual(evt?.topics, ["/packaging-orders", "/picking-orders", "/shipping-orders"]);

  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), undefined);
  const done = (await listPackagingOrders(client.db, { status: "completed" })).find((r) => r.id === fx.orderId)!;
  assert.equal(done.packedWeight, 12.346);
  assert.equal(done.packagedBy, fx.actorId);
  assert.equal(done.packedInputBoxCount, 4);
});

test("confirm: cart (卡板) mode stores the per-cart array + derived totals", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  await confirmPackaging(client.db, {
    orderId: fx.orderId,
    input: { mode: "pallet", pallets: [{ boxCount: 2, weight: 30.5 }, { boxCount: 3, weight: 20 }] },
    actorId: fx.actorId,
  });
  const row = await packagedRow(fx.orderId);
  assert.deepEqual(row.packedCarts, [
    { boxCount: 2, weight: 30.5 },
    { boxCount: 3, weight: 20 },
  ]);
  assert.equal(row.packedPalletCount, 2, "pallet count = row count");
  assert.equal(row.packedInputBoxCount, 5, "Σ cart box counts");
  assert.equal(row.packedWeight, 50.5, "Σ cart weights");
  assert.equal(row.packedBoxCount, 1, "auto scan count kept alongside");
  const done = (await listPackagingOrders(client.db, { status: "completed" })).find((r) => r.id === fx.orderId)!;
  assert.deepEqual(done.packedCarts, [
    { boxCount: 2, weight: 30.5 },
    { boxCount: 3, weight: 20 },
  ]);
});

test("confirm: legacy payload (single weight, optional pallet count) still confirms", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  await confirmPackaging(client.db, {
    orderId: fx.orderId,
    input: { mode: "box", weight: 80, boxCount: null, palletCount: 2 },
    actorId: fx.actorId,
  });
  const row = await packagedRow(fx.orderId);
  assert.equal(row.packedPalletCount, 2);
  assert.equal(row.packedInputBoxCount, null);
  assert.equal(row.packedCarts, null);
  assert.equal(row.packedBoxCount, 1);
});

test("confirm guards: not-ready 409, double-confirm 409, unknown 404, bad payload 400", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  const bad = () => ({ orderId: fx.orderId, actorId: fx.actorId });

  // unbox one package → not ready
  await client.db.execute(sql`UPDATE picking_packages SET shipping_box_id = NULL WHERE id = ${fx.packageIds[0]}`);
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "box", weight: 1, boxCount: 1 } }))).message,
    "packaging_not_ready"
  );
  await client.db.execute(sql`UPDATE picking_packages SET shipping_box_id = ${fx.boxId} WHERE id = ${fx.packageIds[0]}`);

  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { orderId: "nope", input: { mode: "box", weight: 1, boxCount: 1 }, actorId: fx.actorId }))).message,
    "packaging_order_not_found"
  );
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "box", weight: 0, boxCount: 1 } }))).message,
    "invalid_weight"
  );
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "box", weight: NaN, boxCount: 1 } }))).message,
    "invalid_weight"
  );
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "box", weight: 1, boxCount: 0 } }))).message,
    "invalid_box_count"
  );
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "box", weight: 1, boxCount: 1.5 } }))).message,
    "invalid_box_count"
  );
  assert.equal((await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "pallet", pallets: [] } }))).message, "invalid_pallets");
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "pallet", pallets: [{ boxCount: 1, weight: 0 }] } }))).message,
    "invalid_pallets"
  );
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "pallet", pallets: [{ boxCount: 0, weight: 1 }] } }))).message,
    "invalid_pallets"
  );

  await confirmPackaging(client.db, { ...bad(), input: { mode: "box", weight: 5, boxCount: 1 } });
  assert.equal(
    (await catchHttp(confirmPackaging(client.db, { ...bad(), input: { mode: "box", weight: 5, boxCount: 1 } }))).message,
    "packaging_not_ready",
    "double-confirm drains the queue"
  );
});

// --- ship gate --------------------------------------------------------------------

test("ship gate: box ships only once every order in it is packaged (shared box); cancelled orders do not block", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();

  assert.equal((await listShippingOrders(client.db)).find((r) => r.boxId === fx.boxId), undefined, "unpacked order blocks the feed");
  assert.equal((await catchHttp(shipShippingBox(client.db, fx.boxId, fx.actorId))).message, "box_not_ready_to_ship");

  // cross-order: a second order sharing the box blocks even after the first is packaged
  const orderB = await orderInBox("SO-PKG-B", fx.boxId);
  await confirmPackaging(client.db, { orderId: fx.orderId, input: { mode: "box", weight: 10, boxCount: null }, actorId: fx.actorId });
  assert.equal((await listShippingOrders(client.db)).find((r) => r.boxId === fx.boxId), undefined, "B still blocks");
  await confirmPackaging(client.db, { orderId: orderB, input: { mode: "box", weight: 4, boxCount: null }, actorId: fx.actorId });

  // a cancelled order in the box does not block
  await orderInBox("SO-PKG-C", fx.boxId, "cancelled");
  const feed = await listShippingOrders(client.db);
  const row = feed.find((r) => r.boxId === fx.boxId)!;
  assert.ok(row, "all live orders packaged → feed");
  assert.equal(row.packaged, true);

  const detail = await getShippingOrderDetail(client.db, fx.boxId);
  const a = detail.orders.find((o) => o.id === fx.orderId)!;
  assert.equal(a.packedWeight, 10);
  assert.equal(a.packedBoxCount, 1);
  assert.ok(a.packagedAt);

  assert.equal((await shipShippingBox(client.db, fx.boxId, fx.actorId)).status, "shipped");
});

test("ship gate: packaging step off — feed unchanged (packaged flag reflects data only)", async () => {
  await reset(); // packaging OFF
  const fx = await verifiedOrder();
  const row = (await listShippingOrders(client.db)).find((r) => r.boxId === fx.boxId)!;
  assert.ok(row, "unpacked box still shippable with the step off");
  assert.equal(row.packaged, false);
  assert.equal((await shipShippingBox(client.db, fx.boxId, fx.actorId)).status, "shipped");
});

// --- assignees ----------------------------------------------------------------------

test("assignee: picking_tasks side row drives the admin picker + queue visibility", async () => {
  await reset({ packaging: true });
  const fx = await verifiedOrder();
  await setTaskAssignee(client.db, { flow: "packaging", id: fx.orderId, assignee: "operator", actorId: null });

  const rows = await listTaskAssignments(client.db, "packaging");
  assert.deepEqual(
    rows.find((r) => r.id === fx.orderId),
    { id: fx.orderId, label: "SO-DEMO-0001", orderNo: "SO-DEMO-0001", status: "picking_finished", assignee: "operator" }
  );

  assert.equal((await listPackagingOrders(client.db, { username: "operator" })).find((r) => r.id === fx.orderId)?.assignee, "operator");
  assert.equal((await listPackagingOrders(client.db, { username: "someone-else" })).find((r) => r.id === fx.orderId), undefined);
  assert.ok((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), "unfiltered (admin) sees it");

  await setTaskAssignee(client.db, { flow: "packaging", id: fx.orderId, assignee: null, actorId: null });
  assert.equal((await listPackagingOrders(client.db, { username: "someone-else" })).find((r) => r.id === fx.orderId)?.assignee, null);
});

// --- verify step off: the pack gate disappears from the queue predicate -----------

test("queue: verify off — unboxed labeling-clear order enters the packaging queue; confirm stamps packaged_at", async () => {
  await reset({ packaging: true, disabled: ["verify"] });
  const fx = await pickFinishedNoBox();
  const row = (await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId);
  assert.ok(row, "verify off: order queued with no box at all");
  assert.equal(row.packageCount, 3);
  assert.equal(row.boxCount, 0, "no boxes yet");

  const result = await confirmPackaging(client.db, {
    orderId: fx.orderId,
    input: { mode: "box", weight: 9.5, boxCount: 2 },
    actorId: fx.actorId,
  });
  assert.deepEqual(result, { id: fx.orderId, boxCount: 0 });
  const pr = await packagedRow(fx.orderId);
  assert.ok(pr.packagedAt, "packaged_at stamped");
  assert.equal(pr.packedWeight, 9.5);
  assert.equal(pr.packedBoxCount, 0);
  assert.equal(pr.packedInputBoxCount, 2, "operator's 打包記錄 box count kept");
  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), undefined, "queue drained");
});

test("queue: verify on (default) — unboxed order stays out of the packaging queue (regression)", async () => {
  await reset({ packaging: true });
  const fx = await pickFinishedNoBox();
  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), undefined);
  // partially boxed is still not enough while verify is on
  const { id: boxId } = await createPackBox(client.db, { orderId: fx.orderId, actorId: fx.actorId });
  await client.db.execute(sql`UPDATE picking_packages SET shipping_box_id = ${boxId}, rescanned_qty = qty WHERE id = ${fx.packageIds[0]}`);
  assert.equal((await listPackagingOrders(client.db)).find((r) => r.id === fx.orderId), undefined);
});

// --- per-box entries (spec 2026-11-23-packaging-per-box-entries) -----------------

test("per-box: confirm writes one entry per box; Σ gross → packed_weight; detail carries suggestions", async () => {
  await reset({ packaging: true });
  _setPackagingBoxEntriesForTests(true);
  const fx = await verifiedOrder();

  // suggestions: no net_weight_formula rows for the demo parts → 0; the COO
  // suggestion equals the box packages' own COO (seeded demo data carries one)
  const detail = await getPackagingOrderDetail(client.db, fx.orderId);
  const box = detail.boxes[0]!;
  assert.equal(box.suggestedNetWeight, 0);
  const pkgCoos = (await queryAll<{ coo: string | null }>(
    client.db,
    sql`SELECT DISTINCT coo FROM picking_packages WHERE id IN (${sql.join(fx.packageIds.map((p) => sql`${p}`), sql`, `)}) AND coo IS NOT NULL AND coo <> ''`
  )).map((r) => r.coo!);
  assert.equal(box.defaultCoo, pkgCoos[0] ?? "");

  // seed a formula for part1 (1000 pcs @ 50 g per 100 units → 500 g = 0.5 kg)
  await client.db.execute(sql`INSERT INTO net_weight_formula (id, part_no, qty, weight, created_date, last_update_date)
      VALUES (${randomUUID()}, 'RK73H1JTTD1002F', 100, 50, now(), now())`);
  const detail2 = await getPackagingOrderDetail(client.db, fx.orderId);
  assert.equal(detail2.boxes[0]!.suggestedNetWeight, 0.5);

  const result = await confirmPackaging(client.db, {
    orderId: fx.orderId,
    input: { mode: "per-box", boxes: [{ boxId: fx.boxId, boxSize: "26 X 20 X 20", netWeight: 0.5, grossWeight: 12.3, coo: "JP" }] },
    actorId: fx.actorId,
  });
  assert.equal(result.boxCount, 1);
  const row = await queryGet<{ packedWeight: number; packedBoxCount: number; packedInputBoxCount: number }>(
    client.db,
    sql`SELECT packed_weight AS "packedWeight", packed_box_count AS "packedBoxCount",
               packed_input_box_count AS "packedInputBoxCount"
        FROM picking_orders WHERE id = ${fx.orderId}`
  );
  assert.equal(row!.packedWeight, 12.3);
  assert.equal(row!.packedBoxCount, 1);
  assert.equal(row!.packedInputBoxCount, 1);
  const entry = await queryGet<{ boxSize: string; netWeight: number; grossWeight: number; coo: string }>(
    client.db,
    sql`SELECT box_size AS "boxSize", net_weight AS "netWeight", gross_weight AS "grossWeight", coo
        FROM packaging_box_entries WHERE picking_order_id = ${fx.orderId}`
  );
  assert.deepEqual(entry, { boxSize: "26 X 20 X 20", netWeight: 0.5, grossWeight: 12.3, coo: "JP" });
});

test("per-box: gate off → 409; bad box / duplicate box / bad weights rejected", async () => {
  await reset({ packaging: true });
  _setPackagingBoxEntriesForTests(false);
  const fx = await verifiedOrder();
  const gateOff = await catchHttp(
    confirmPackaging(client.db, {
      orderId: fx.orderId,
      input: { mode: "per-box", boxes: [{ boxId: fx.boxId, boxSize: "S", netWeight: 1, grossWeight: 2 }] },
      actorId: fx.actorId,
    })
  );
  assert.equal(gateOff.status, 409);
  assert.equal(gateOff.message, "packaging_box_entries_disabled");

  _setPackagingBoxEntriesForTests(true);
  const notInOrder = await catchHttp(
    confirmPackaging(client.db, {
      orderId: fx.orderId,
      input: { mode: "per-box", boxes: [{ boxId: "BOX-S-NOPE", boxSize: "S", netWeight: 1, grossWeight: 2 }] },
      actorId: fx.actorId,
    })
  );
  assert.equal(notInOrder.status, 409);
  assert.equal(notInOrder.message, "box_not_in_order");

  const dup = await catchHttp(
    confirmPackaging(client.db, {
      orderId: fx.orderId,
      input: {
        mode: "per-box",
        boxes: [
          { boxId: fx.boxId, boxSize: "S", netWeight: 1, grossWeight: 2 },
          { boxId: fx.boxId, boxSize: "S", netWeight: 1, grossWeight: 2 },
        ],
      },
      actorId: fx.actorId,
    })
  );
  assert.equal(dup.status, 400);
  assert.equal(dup.message, "invalid_box_entries");

  const badWeight = await catchHttp(
    confirmPackaging(client.db, {
      orderId: fx.orderId,
      input: { mode: "per-box", boxes: [{ boxId: fx.boxId, boxSize: "S", netWeight: 1, grossWeight: 0 }] },
      actorId: fx.actorId,
    })
  );
  assert.equal(badWeight.status, 400);
  assert.equal(badWeight.message, "invalid_box_entries");
});
