import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, ensureWclPartDrawnoTable, type TestDb } from "./test-helper.js";
import { queryAll, queryGet } from "./query.js";
import { allocateAll, allocateForPickingOrder } from "./allocate.js";
import { confirmReceivingArrival } from "./receiving.js";
import { _setPickingShelfScanForTests, _setPickingFromSubinventoryOrgsForTests, _setReceivingSubInventoryRulesForTests, _setOutdatedStockYearsForTests, _setFlowStepsDisabledForTests, _resetFlowConfigForTests } from "../config.js";
import { dateToDateCode, toCanonicalDateCode } from "./dateCode.js";
import {
  acquireWorkLock,
  finishPickingOrder,
  scanPickingOrderReel,
  getPickingOrderDetail,
  getPickingShelfStock,
  listPickingOrderLogs,
  listPickingOrders,
  releaseWorkLock,
  removeScannedPackage,
  reorderPickingOrders,
  reportPickingOrderIssues,
  resolvePickingOrderIssue,
  scanPickingItem,
  resetPickingOrderProgress,} from "./picking.js";
import { createPackBox, scanPack } from "./pack.js";
import { finishInternalTransferOrder } from "./internalTransferPicking.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));


let client: TestDb;

before(async () => {
  client = await setupTestDb();
  // wcl_part_drawno is externally managed (not in the schema/migrations) —
  // the reel scan's NCC drawing-code fallback joins it. Remote-shaped
  // fixture (NOT NULL inventory_item_id) — test-helper.ensureWclPartDrawnoTable.
  await ensureWclPartDrawnoTable(client);
});

// --- business-key lookups (never hardcode seed UUIDs) ------------------------

async function actorIdOf(username = "operator"): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`);
  return row!.id;
}

async function pickingOrderIdOf(orderNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE order_no = ${orderNo}`);
  return row!.id;
}

async function receivingOrderIdOf(batchNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM receiving_orders WHERE batch_no = ${batchNo}`);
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

async function receivingItemIdOf(receivingOrderId: string, partNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${receivingOrderId} AND rii.part_no = ${partNo}`
  );
  return row!.id;
}

interface AllocRow {
  id: string;
  qty: number;
  inventoryLotId: string | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
}

async function allocationOf(pickingItemId: string): Promise<AllocRow> {
  const row = await queryGet<AllocRow>(
    client.db,
    sql`SELECT id, qty, inventory_lot_id AS "inventoryLotId",
               receiving_invoice_item_id AS "receivingInvoiceItemId", receiving_order_id AS "receivingOrderId"
        FROM allocations WHERE picking_item_id = ${pickingItemId}`
  );
  return row!;
}

async function itemStateOf(pickingItemId: string): Promise<{ pickedQty: number; allocatedQty: number }> {
  const row = await queryGet<{ pickedQty: number; allocatedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty", allocated_qty AS "allocatedQty" FROM picking_items WHERE id = ${pickingItemId}`
  );
  return row!;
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

/** The seeded pending order (SO-DEMO-0001) with allocations computed. */
async function seededOrderAllocated(): Promise<{ orderId: string; actorId: string }> {
  const actorId = await actorIdOf();
  await allocateAll(client.db);
  return { orderId: await pickingOrderIdOf("SO-DEMO-0001"), actorId };
}

/** Insert a bare picking order via SQL (business-key parts). */
async function insertPickingOrder(orderNo: string, status: string): Promise<string> {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO picking_orders (id, order_no, status, created_date, last_update_date)
        VALUES (${id}, ${orderNo}, ${status}, now(), now())`
  );
  return id;
}

async function insertPickingItem(orderId: string, partNo: string, qty: number): Promise<string> {
  const id = randomUUID();
  const lineId = 9000 + Math.floor(Math.random() * 100000);
  await client.db.execute(
    sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, created_date, last_update_date)
        VALUES (${id}, ${orderId}, ${partNo}, ${qty}, ${lineId}, 1, 1, now(), now())`
  );
  return id;
}

/** Confirmed internal transfer order with one item (display/scan fixture).
 *  Also pins the item's from-side supply to one real lot of the same part
 *  (internal_transfer_allocations) so the promise can name the shelf. */
async function insertTransferOrder(orderNo: string, partNo: string, qty: number): Promise<{ orderId: string; itemId: string }> {
  const orderId = randomUUID();
  const itemId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_orders (id, order_no, from_org_id, from_sub_inventory_code, to_org_id, status, priority_seq, created_date, last_update_date)
    VALUES (${orderId}, ${orderNo}, 2, 'STORE1', 5, 'allocated', 1, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, line_number, created_date, last_update_date)
    VALUES (${itemId}, ${orderId}, ${partNo}, ${qty}, 1, now(), now())`);
  const lot = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM inventory_lots WHERE part_no = ${partNo} AND total_qty > 0 ORDER BY date_code ASC NULLS LAST LIMIT 1`
  ))!;
  if (lot) {
    await client.db.execute(sql`
      INSERT INTO internal_transfer_allocations (id, transfer_item_id, inventory_lot_id, qty, created_date, last_update_date)
      VALUES (${randomUUID()}, ${itemId}, ${lot.id}, ${qty}, now(), now())`);
  }
  return { orderId, itemId };
}

async function transferOf(transferOrderId: string): Promise<{ status: string }> {
  return (await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM internal_transfer_orders WHERE id = ${transferOrderId}`
  ))!;
}

/** Manual picking promise on a transfer item — backdated so the reel FIFO
 *  walk meets it BEFORE any engine-built lot allocation. */
async function insertTransferPromise(pickingItemId: string, transferItemId: string, qty: number): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, internal_transfer_item_id, qty, manual, created_date, last_update_date)
    VALUES (${id}, ${pickingItemId}, ${transferItemId}, ${qty}, true, '2026-01-01', now())`);
  return id;
}

// --- list ----------------------------------------------------------------------

test("list: seeded order with item/qty counts; status filter", async () => {
  await reseed(client);
  const { orderId } = await seededOrderAllocated();
  // keep the demo world hermetic: drop the other seeded picking order
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${orderId}`);

  const { rows, total } = await listPickingOrders(client.db);
  assert.equal(rows.length, 1);
  assert.equal(total, 1);
  const row = rows[0];
  assert.ok(!("total" in row));
  assert.equal(row.id, orderId);
  assert.equal(row.orderNo, "SO-DEMO-0001");
  assert.equal(row.status, "pending");
  assert.equal(row.poNo, "CUST-PO-9001");
  assert.equal(row.shipTo, "ACME Electronics (HK)");
  assert.equal(row.customerCode, "ACME");
  assert.ok(row.deliveryDate);
  assert.equal(row.itemCount, 3);
  assert.equal(row.totalQty, 1800);
  assert.equal(row.pickedQty, 0);

  assert.equal((await listPickingOrders(client.db, { status: "pending" })).rows.length, 1);
  assert.equal((await listPickingOrders(client.db, { status: "picking_finished" })).rows.length, 0);
});

test("list: limit/offset slice the ordered window; total counts all matches", async () => {
  await reseed(client);

  const all = await listPickingOrders(client.db);
  assert.equal(all.rows.length, 5);
  assert.equal(all.total, 5);

  const page1 = await listPickingOrders(client.db, { limit: 2 });
  assert.equal(page1.total, 5);
  assert.deepEqual(page1.rows.map((r) => r.id), all.rows.slice(0, 2).map((r) => r.id));

  const page2 = await listPickingOrders(client.db, { limit: 2, offset: 2 });
  assert.equal(page2.total, 5);
  assert.deepEqual(page2.rows.map((r) => r.id), all.rows.slice(2, 4).map((r) => r.id));

  const rest = await listPickingOrders(client.db, { limit: 2, offset: 4 });
  assert.equal(rest.total, 5);
  assert.deepEqual(rest.rows.map((r) => r.id), all.rows.slice(4).map((r) => r.id));
});

test("list: comma-separated status list matches each value", async () => {
  await reseed(client);
  const shipped = await insertPickingOrder("SO-LIST-SHIPPED", "shipped");

  const single = await listPickingOrders(client.db, { status: "shipped" });
  assert.equal(single.total, 1);
  assert.deepEqual(single.rows.map((r) => r.id), [shipped]);

  const multi = await listPickingOrders(client.db, { status: "pending, shipped" });
  assert.equal(multi.total, 6);
  assert.ok(multi.rows.every((r) => r.status === "pending" || r.status === "shipped"));

  assert.equal((await listPickingOrders(client.db, { status: "" })).total, 6);
});

test("list: allocation filter matches allocation_status", async () => {
  await reseed(client);
  await allocateAll(client.db);

  const expected = async (statuses: string[]) =>
    (
      await queryGet<{ n: number }>(
        client.db,
        sql`SELECT COUNT(*)::int AS n FROM picking_orders WHERE allocation_status = ANY(ARRAY[${sql.join(statuses, sql`, `)}])`
      )
    )!.n;

  const allocated = await listPickingOrders(client.db, { allocation: "allocated" });
  assert.ok(allocated.rows.length > 0);
  assert.ok(allocated.rows.every((r) => r.allocationStatus === "allocated"));
  assert.equal(allocated.total, await expected(["allocated"]));

  const multi = await listPickingOrders(client.db, { allocation: "partial,unallocated" });
  assert.ok(multi.rows.every((r) => r.allocationStatus === "partial" || r.allocationStatus === "unallocated"));
  assert.equal(multi.total, await expected(["partial", "unallocated"]));
});

test("list: search matches order_no/po_no/customer_code case-insensitively", async () => {
  await reseed(client);

  const byOrderNo = await listPickingOrders(client.db, { search: "so-demo-0001" });
  assert.equal(byOrderNo.total, 1);
  assert.deepEqual(byOrderNo.rows.map((r) => r.orderNo), ["SO-DEMO-0001"]);

  const byPoNo = await listPickingOrders(client.db, { search: "cust-po-9002" });
  assert.equal(byPoNo.total, 1);
  assert.deepEqual(byPoNo.rows.map((r) => r.orderNo), ["SO-DEMO-0002"]);

  const byCustomer = await listPickingOrders(client.db, { search: "ACME" });
  assert.equal(byCustomer.total, 5);

  const none = await listPickingOrders(client.db, { search: "no-such-order" });
  assert.equal(none.total, 0);
  assert.equal(none.rows.length, 0);
});

test("list: search also matches ship_to", async () => {
  await reseed(client);

  const byShipTo = await listPickingOrders(client.db, { search: "electronics (hk)" });
  assert.ok(byShipTo.total >= 1);
  assert.ok(byShipTo.rows.every((r) => (r.shipTo ?? "").toLowerCase().includes("electronics (hk)")));
});

test("list: type filter matches picking_order_type (comma-separated list)", async () => {
  await reseed(client);
  const invoice = await insertPickingOrder("SO-LIST-INVOICE", "pending");
  const tn = await insertPickingOrder("SO-LIST-TN", "pending");
  await client.db.execute(sql`UPDATE picking_orders SET picking_order_type = 'invoice' WHERE id = ${invoice}`);
  await client.db.execute(sql`UPDATE picking_orders SET picking_order_type = 'tn' WHERE id = ${tn}`);

  const onlyInvoice = await listPickingOrders(client.db, { type: "invoice" });
  assert.deepEqual(onlyInvoice.rows.map((r) => r.id), [invoice]);
  assert.equal(onlyInvoice.total, 1);

  const both = await listPickingOrders(client.db, { type: "invoice,tn" });
  assert.equal(both.total, 2);
  assert.ok(both.rows.every((r) => r.pickingOrderType === "invoice" || r.pickingOrderType === "tn"));

  // No filter → the NULL-type seeded orders stay visible.
  assert.equal((await listPickingOrders(client.db)).total, 7);
});

test("list: sort whitelist orders the window; unknown key falls back to the default order", async () => {
  await reseed(client);

  const asc = await listPickingOrders(client.db, { sort: "orderNo", dir: "asc" });
  const orderNos = asc.rows.map((r) => r.orderNo);
  assert.deepEqual(orderNos, [...orderNos].sort());

  const desc = await listPickingOrders(client.db, { sort: "orderNo", dir: "desc" });
  assert.deepEqual(desc.rows.map((r) => r.orderNo), [...orderNos].reverse());

  // Sorting composes with paging.
  const page = await listPickingOrders(client.db, { sort: "orderNo", dir: "asc", limit: 2 });
  assert.deepEqual(page.rows.map((r) => r.orderNo), orderNos.slice(0, 2));
  assert.equal(page.total, asc.total);

  const fallback = await listPickingOrders(client.db, { sort: "no-such-column" });
  const def = await listPickingOrders(client.db);
  assert.deepEqual(fallback.rows.map((r) => r.id), def.rows.map((r) => r.id));
});

test("list: first-item pair — allocation source pair (lot / receiving item), TN to_subinventory, null when unallocated", async () => {
  await reseed(client);

  // Invoice order whose first item is allocated from a lot — re-stamp the
  // lot to a distinct org_info pair so the source is unambiguous.
  const lotOrder = await insertPickingOrder("SO-PAIR-LOT", "pending");
  const lotItem = await insertPickingItem(lotOrder, "RK73H1JTTD1002F", 10);
  const lotId = "00000000-0000-4000-9000-000000000044"; // A0101 / BOX-H-20260701-0001
  await client.db.execute(
    sql`UPDATE inventory_lots SET org_id = 140, sub_inventory_code = 'HUAWEI' WHERE id = ${lotId}`
  );
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${lotItem}, ${lotId}, 10, now(), now())`
  );

  // Invoice order whose first item is allocated from a receiving invoice
  // item (seeded pair 2/STORE1).
  const recOrder = await insertPickingOrder("SO-PAIR-REC", "pending");
  const recItem = await insertPickingItem(recOrder, "RK73H1JTTD2202F", 5);
  const riiId = await receivingItemIdOf(await receivingOrderIdOf("100001"), "RK73H1JTTD2202F");
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${recItem}, ${riiId}, 5, now(), now())`
  );

  // First-item anchor: only the SECOND item is allocated → the order shows
  // no pair (the first item is the anchor, per the owner spec).
  const anchorOrder = await insertPickingOrder("SO-PAIR-ANCHOR", "pending");
  const firstItem = await insertPickingItem(anchorOrder, "RK73H1JTTD1002F", 1);
  const secondItem = await insertPickingItem(anchorOrder, "RK73B1JTTD181G", 1);
  await client.db.execute(sql`UPDATE picking_items SET created_date = '2026-01-01' WHERE id = ${firstItem}`);
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${secondItem}, ${"00000000-0000-4000-9000-000000000046"}, 1, now(), now())`
  );

  // TN order: no invoice items — the first item's
  // additional_data.to_subinventory is the displayed sub-inventory, org NULL.
  const tnOrder = await insertPickingOrder("SO-PAIR-TN", "pending");
  await client.db.execute(sql`UPDATE picking_orders SET picking_order_type = 'tn' WHERE id = ${tnOrder}`);
  const tnItem = await insertPickingItem(tnOrder, "RK73H1JTTD1002F", 3);
  await client.db.execute(
    sql`UPDATE picking_items SET additional_data = '{"from_subinventory":"STORE1","to_subinventory":"WSTORE1"}'::jsonb WHERE id = ${tnItem}`
  );

  // Unallocated order → null pair.
  const bareOrder = await insertPickingOrder("SO-PAIR-NONE", "pending");
  await insertPickingItem(bareOrder, "RK73H1JTTD1002F", 1);

  const { rows, total } = await listPickingOrders(client.db, { search: "SO-PAIR-" });
  assert.equal(total, 5);
  const byNo = new Map(rows.map((r) => [r.orderNo, r]));

  const lotRow = byNo.get("SO-PAIR-LOT")!;
  assert.equal(lotRow.firstItemOrgId, 140);
  assert.equal(lotRow.firstItemSubInventoryCode, "HUAWEI");

  const recRow = byNo.get("SO-PAIR-REC")!;
  assert.equal(recRow.firstItemOrgId, 2);
  assert.equal(recRow.firstItemSubInventoryCode, "STORE1");

  const anchorRow = byNo.get("SO-PAIR-ANCHOR")!;
  assert.equal(anchorRow.firstItemOrgId, null);
  assert.equal(anchorRow.firstItemSubInventoryCode, null);

  const tnRow = byNo.get("SO-PAIR-TN")!;
  assert.equal(tnRow.firstItemOrgId, null);
  assert.equal(tnRow.firstItemSubInventoryCode, "WSTORE1");

  const bareRow = byNo.get("SO-PAIR-NONE")!;
  assert.equal(bareRow.firstItemOrgId, null);
  assert.equal(bareRow.firstItemSubInventoryCode, null);
});

// --- detail ---------------------------------------------------------------------

test("detail: nested shape — order, items with allocations/packages, boxes; 404", async () => {
  await reseed(client);
  const { orderId } = await seededOrderAllocated();

  const detail = await getPickingOrderDetail(client.db, orderId);
  assert.equal(detail.orderNo, "SO-DEMO-0001");
  assert.equal(detail.status, "pending");
  assert.equal(detail.customerCode, "ACME");
  assert.equal(detail.issueReason, null);
  assert.equal(detail.issueReportedBy, null);
  assert.equal(detail.boxes.length, 0);

  assert.equal(detail.items.length, 3);
  const item1 = detail.items.find((i) => i.partNo === "RK73H1JTTD1002F")!;
  const item2 = detail.items.find((i) => i.partNo === "RK73H1JTTD2202F")!;
  const item3 = detail.items.find((i) => i.partNo === "RK73B1JTTD181G")!;
  assert.equal(item1.partNo, "RK73H1JTTD1002F");
  assert.equal(item1.wclItemNo, "RK73H1JTTD1002F");
  assert.equal(item1.qty, 1000);
  assert.equal(item1.pickedQty, 0);
  assert.equal(item1.allocatedQty, 1000);
  assert.equal(item2.partNo, "RK73H1JTTD2202F");
  assert.equal(item2.qty, 500);
  assert.equal(item2.allocatedQty, 500);
  assert.equal(item3.partNo, "RK73B1JTTD181G");
  assert.equal(item3.qty, 300);
  assert.equal(item3.allocatedQty, 300);

  assert.equal(item1.allocations.length, 1);
  const alloc = item1.allocations[0];
  assert.equal(alloc.qty, 1000);
  assert.equal(alloc.receivingInvoiceItemId, null);
  assert.equal(alloc.receivingOrderId, null);
  assert.equal(alloc.boxId, null);
  assert.equal(alloc.receiving, null);
  assert.ok(alloc.lot);
  assert.equal(alloc.lot.shelfCode, "A0101");
  assert.equal(alloc.lot.boxId, "BOX-H-20260701-0001");
  assert.equal(alloc.lot.dateCode, "0326");
  assert.equal(alloc.lot.lotCode, "L2603A");
  assert.equal(alloc.lot.coo, "JP");
  assert.equal(alloc.lot.cow, "JP");
  assert.equal(alloc.lot.totalQty, 1000);
  assert.equal(alloc.lot.allocatedQty, 1000);
  assert.equal(alloc.lot.availableQty, 0);
  assert.equal(item1.packages.length, 0);

  // the 181G item allocates from the A0102 lot, which SO-DEMO-0002 also
  // draws on (300 + 400 = the full 700)
  assert.equal(item3.allocations.length, 1);
  const alloc3 = item3.allocations[0];
  assert.equal(alloc3.qty, 300);
  assert.ok(alloc3.lot);
  assert.equal(alloc3.lot.shelfCode, "A0102");
  assert.equal(alloc3.lot.boxId, "BOX-H-20260701-0002");
  assert.equal(alloc3.lot.dateCode, "0426");
  assert.equal(alloc3.lot.lotCode, "L2604A");
  assert.equal(alloc3.lot.totalQty, 700);
  assert.equal(alloc3.lot.allocatedQty, 700);
  assert.equal(alloc3.lot.availableQty, 0);
  assert.equal(item3.packages.length, 0);

  const notFound = await catchHttp(getPickingOrderDetail(client.db, randomUUID()));
  assert.equal(notFound.status, 404);
  assert.equal(notFound.message, "picking_order_not_found");
});

// Item PO No (additional_data ->> 'order_no', owner request 2026-12-20):
// item rows carry their own value; the order-level scan record inherits it
// via the part-level item match (unbound reel packages).
test("detail: itemOrderNo — item rows + orderScanRecord carry additional_data.order_no", async () => {
  await reseed(client);
  const { orderId } = await seededOrderAllocated();

  await client.db.execute(
    sql`UPDATE picking_items SET additional_data = jsonb_build_object('order_no', 'CUST-PO-77')
        WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD1002F'`
  );

  const detail = await getPickingOrderDetail(client.db, orderId);
  const withPo = detail.items.find((i) => i.partNo === "RK73H1JTTD1002F")!;
  const withoutPo = detail.items.find((i) => i.partNo === "RK73H1JTTD2202F")!;
  assert.equal(withPo.itemOrderNo, "CUST-PO-77");
  assert.equal(withoutPo.itemOrderNo, null);

  // Unbound reel-scan package → orderScanRecord: no item binding, but the
  // matching part's item order_no still rides the row.
  const actorId = await actorIdOf();
  await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 100,
    partNo: "RK73H1JTTD1002F",
    barcode: "2811225000000000000000100456",
    scannedDateCode: "2551",
  });
  const detail2 = await getPickingOrderDetail(client.db, orderId);
  assert.equal(detail2.orderScanRecord.length, 1);
  assert.equal(detail2.orderScanRecord[0].partNo, "RK73H1JTTD1002F");
  assert.equal(detail2.orderScanRecord[0].itemOrderNo, "CUST-PO-77");

  // A scan of a part whose items hold no order_no → null (empty value).
  await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 100,
    partNo: "RK73H1JTTD2202F",
    barcode: "2811225000000000000000100789",
    scannedDateCode: "2551",
  });
  const detail3 = await getPickingOrderDetail(client.db, orderId);
  const noPoRow = detail3.orderScanRecord.find((p) => p.partNo === "RK73H1JTTD2202F");
  assert.ok(noPoRow);
  assert.equal(noPoRow.itemOrderNo, null);
});

// Customer PO number (picking_items.cust_po_number, owner request
// 2026-12-21): item rows carry their own value; the order-level scan record
// inherits it via the same part-level item match as itemOrderNo.
test("detail: custPoNumber — item rows + orderScanRecord carry cust_po_number", async () => {
  await reseed(client);
  const { orderId } = await seededOrderAllocated();

  await client.db.execute(
    sql`UPDATE picking_items SET cust_po_number = 'CPO-9001'
        WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD1002F'`
  );

  const detail = await getPickingOrderDetail(client.db, orderId);
  const withPo = detail.items.find((i) => i.partNo === "RK73H1JTTD1002F")!;
  const withoutPo = detail.items.find((i) => i.partNo === "RK73H1JTTD2202F")!;
  assert.equal(withPo.custPoNumber, "CPO-9001");
  assert.equal(withoutPo.custPoNumber, null);

  // Unbound reel-scan package: the matching part's cust_po_number rides the
  // orderScanRecord row (part-level, same rule as itemOrderNo).
  const actorId = await actorIdOf();
  await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 100,
    partNo: "RK73H1JTTD1002F",
    barcode: "281122500000000000000010457",
    scannedDateCode: "2551",
  });
  const detail2 = await getPickingOrderDetail(client.db, orderId);
  const reel = detail2.orderScanRecord.find((p) => p.partNo === "RK73H1JTTD1002F");
  assert.ok(reel);
  assert.equal(reel.itemCustPoNumber, "CPO-9001");
});

test("detail: dateCodeExact — KOA lot recovers the day-precision date, non-decodable lot stays null", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();

  // Item-bound package: scanned lot "1223" = KOA counter 12 (2025/12 cycle →
  // 2026/02), day 23 → 2026-02-23 (latest cycle candidate not in the future).
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);
  const { packageIds } = await scanPickingItem(client.db, itemId, {
    actorId, allocationId: alloc.id, qty: 500, scannedLotCode: "1223",
  });
  const detail = await getPickingOrderDetail(client.db, orderId);
  const koaPkg = detail.items.find((i) => i.partNo === "RK73H1JTTD1002F")!
    .packages.find((p) => p.id === packageIds[0])!;
  assert.equal(koaPkg.dateCodeExact, "2026-02-23");

  // A non-decodable lot ("L2605A"-style) → null — the Excel yyyymmdd falls
  // back to the YYWW week anchor.
  const itemId2 = await pickingItemIdOf(orderId, "RK73H1JTTD2202F");
  const alloc2 = await allocationOf(itemId2);
  const { packageIds: packageIds2 } = await scanPickingItem(client.db, itemId2, {
    actorId, allocationId: alloc2.id, qty: 200, scannedLotCode: "L2605A",
  });
  const detail1b = await getPickingOrderDetail(client.db, orderId);
  const plainPkg = detail1b.items.find((i) => i.partNo === "RK73H1JTTD2202F")!
    .packages.find((p) => p.id === packageIds2[0])!;
  assert.equal(plainPkg.dateCodeExact, null);

  // Unbound reel-scan package: scan-truth lot "1223" (the consumed lot's
  // own code may differ) → orderScanRecord row still recovers the date.
  await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 100, partNo: "RK73H1JTTD1002F",
    scannedLotCode: "1223", barcode: "2811225000000000000000100789",
  });
  const detail2 = await getPickingOrderDetail(client.db, orderId);
  const reel = detail2.orderScanRecord.find((p) => p.partNo === "RK73H1JTTD1002F");
  assert.ok(reel, "reel scan recorded at order level");
  assert.equal(reel.scannedLotCode, "1223");
  assert.equal(reel.dateCodeExact, "2026-02-23");
});

// Scan-truth stamp (2026-12-15 SZ2612-0152): KOA-type labels carry the date
// inside the lot code — when the scan decoded no explicit date, the
// scanned lot's KOA resolution stamps scanned_date_code so the scan truth
// is consistent across the chain. The package date_code keeps the source
// snapshot; the outdated gate stays on the posted label date code.
test("scan: lot-date stamp — decodable scanned lot stamps scanned_date_code, source snapshot + outdated gate unchanged", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);

  // Item-bound scan: lot "9523C138" = KOA counter 95 + day 23 → 2025-07-23
  // (previous cycle 10=2018/06 … 99=2025/11 — the current cycle would be
  // future) → canonical YYWW 2530. date_code stays the source snapshot.
  const { packageIds } = await scanPickingItem(client.db, itemId, {
    actorId, allocationId: alloc.id, qty: 500, scannedLotCode: "9523C138",
  });
  const pkg = await queryGet<{ scannedDateCode: string | null; scannedLotCode: string | null; dateCode: string | null }>(
    client.db,
    sql`SELECT scanned_date_code AS "scannedDateCode", scanned_lot_code AS "scannedLotCode",
               date_code AS "dateCode" FROM picking_packages WHERE id = ${packageIds[0]}`
  );
  assert.equal(pkg!.scannedDateCode, "2530");
  assert.equal(pkg!.scannedLotCode, "9523C138");
  assert.equal(pkg!.dateCode, "0326"); // source snapshot untouched

  // Aggregate reel scan gets the same stamp.
  await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 100, partNo: "RK73H1JTTD1002F",
    scannedLotCode: "9523C138", barcode: "2811225000000000000000100456",
  });
  const reel = await queryGet<{ scannedDateCode: string | null; dateCode: string | null }>(
    client.db,
    sql`SELECT scanned_date_code AS "scannedDateCode", date_code AS "dateCode"
        FROM picking_packages WHERE picking_order_id = ${orderId} AND picking_item_id IS NULL
          AND label_barcode = '2811225000000000000000100456'`
  );
  assert.equal(reel!.scannedDateCode, "2530");

  // An explicit scanned date wins (no derivation overwrites it).
  const scanExplicit = await scanPickingItem(client.db, itemId, {
    actorId, allocationId: alloc.id, qty: 100,
    scannedDateCode: "2551", scannedLotCode: "9523C138",
  });
  const pkgExplicit = await queryGet<{ scannedDateCode: string | null }>(
    client.db,
    sql`SELECT scanned_date_code AS "scannedDateCode" FROM picking_packages WHERE id = ${scanExplicit.packageIds[0]}`
  );
  assert.equal(pkgExplicit!.scannedDateCode, toCanonicalDateCode("2551", "wwyy"));

  // A non-decodable lot (no digit-leading KOA resolution) leaves
  // scanned_date_code NULL — the Excel falls back to the source snapshot.
  const scanPlain = await scanPickingItem(client.db, itemId, {
    actorId, allocationId: alloc.id, qty: 50, scannedLotCode: "L2605A",
  });
  const pkgPlain = await queryGet<{ scannedDateCode: string | null }>(
    client.db,
    sql`SELECT scanned_date_code AS "scannedDateCode" FROM picking_packages WHERE id = ${scanPlain.packageIds[0]}`
  );
  assert.equal(pkgPlain!.scannedDateCode, null);
});

test("detail: allocation lot carries the shelf warning (null when unset)", async () => {
  await reseed(client);
  const { orderId } = await seededOrderAllocated();

  await client.db.execute(
    sql`UPDATE shelves SET warning = 'Outdated stock — verify before picking' WHERE code = 'A0101'`
  );

  const detail = await getPickingOrderDetail(client.db, orderId);
  const item1 = detail.items.find((i) => i.partNo === "RK73H1JTTD1002F")!;
  const item3 = detail.items.find((i) => i.partNo === "RK73B1JTTD181G")!;
  assert.equal(item1.allocations[0].lot?.shelfCode, "A0101");
  assert.equal(item1.allocations[0].lot?.shelfWarning, "Outdated stock — verify before picking");
  assert.equal(item3.allocations[0].lot?.shelfCode, "A0102");
  assert.equal(item3.allocations[0].lot?.shelfWarning, null);
});

// --- outdated allocation flag (spec 2026-10-20) ---------------------------------

test("detail: allocation outdated flag — old code true, fresh/invalid/null false", async () => {
  await reseed(client);
  const { orderId } = await seededOrderAllocated();

  // seed lots carry canonical YYWW 2003/2004 codes → outdated at the default 2y threshold
  let detail = await getPickingOrderDetail(client.db, orderId);
  const item1002F = (d: typeof detail) => d.items.find((i) => i.partNo === "RK73H1JTTD1002F")!;
  const item181G = (d: typeof detail) => d.items.find((i) => i.partNo === "RK73B1JTTD181G")!;
  assert.equal(item1002F(detail).allocations[0].outdated, true);

  // fresh code → not outdated
  await client.db.execute(
    sql`UPDATE inventory_lots SET date_code = ${dateToDateCode(new Date())} WHERE shelf_code = 'A0101'`
  );
  detail = await getPickingOrderDetail(client.db, orderId);
  assert.equal(item1002F(detail).allocations[0].outdated, false);
  assert.equal(item181G(detail).allocations[0].outdated, true); // A0102 still 2004

  // invalid code → never flagged
  await client.db.execute(sql`UPDATE inventory_lots SET date_code = 'ABCD' WHERE shelf_code = 'A0102'`);
  detail = await getPickingOrderDetail(client.db, orderId);
  assert.equal(item181G(detail).allocations[0].outdated, false);

  // NULL code → never flagged
  await client.db.execute(sql`UPDATE inventory_lots SET date_code = NULL WHERE shelf_code = 'A0102'`);
  detail = await getPickingOrderDetail(client.db, orderId);
  assert.equal(item181G(detail).allocations[0].outdated, false);
});

test("list: hasOutdatedAllocations follows the source date code and threshold config", async () => {
  await reseed(client);
  const { orderId } = await seededOrderAllocated();
  // keep the demo world hermetic: drop the other seeded picking order
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${orderId}`);

  // seed lots carry canonical YYWW 2003/2004 codes → outdated at the default 2y threshold
  let rows = (await listPickingOrders(client.db)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hasOutdatedAllocations, true);

  // fresh codes everywhere → false
  await client.db.execute(sql`UPDATE inventory_lots SET date_code = ${dateToDateCode(new Date())}`);
  rows = (await listPickingOrders(client.db)).rows;
  assert.equal(rows[0].hasOutdatedAllocations, false);

  // config sensitivity: a 30y threshold un-flags even the 2003/2004 seed codes
  await client.db.execute(sql`UPDATE inventory_lots SET date_code = '0326'`);
  _setOutdatedStockYearsForTests(30);
  try {
    rows = (await listPickingOrders(client.db)).rows;
    assert.equal(rows[0].hasOutdatedAllocations, false);
  } finally {
    _resetFlowConfigForTests();
  }
});

// --- scan (lot source) -----------------------------------------------------------

test("scan: lot source — package + batch snapshot, lot/allocation shrink, PICK ledger, recompute, transitions", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);
  assert.equal(alloc.qty, 1000);
  assert.ok(alloc.inventoryLotId);
  const lotId = alloc.inventoryLotId;

  const { packageIds } = await scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 500 });
  assert.equal(packageIds.length, 1);

  // package with source + batch snapshot from the lot
  const pkg = await queryGet<{
    id: string;
    pickingOrderId: string;
    sourceType: string;
    sourceId: string;
    qty: number;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    verified: boolean;
    shippingBoxId: string | null;
  }>(
    client.db,
    sql`SELECT id, picking_order_id AS "pickingOrderId", source_type AS "sourceType", source_id AS "sourceId",
               qty, date_code AS "dateCode", lot_code AS "lotCode", coo, cow, verified,
               shipping_box_id AS "shippingBoxId"
        FROM picking_packages WHERE id = ${packageIds[0]}`
  );
  assert.ok(pkg);
  assert.equal(pkg.pickingOrderId, orderId);
  assert.equal(pkg.sourceType, "inventory_lot");
  assert.equal(pkg.sourceId, lotId);
  assert.equal(pkg.qty, 500);
  assert.equal(pkg.dateCode, "0326");
  assert.equal(pkg.lotCode, "L2603A");
  assert.equal(pkg.coo, "JP");
  assert.equal(pkg.cow, "JP");
  assert.equal(pkg.verified, false);
  assert.equal(pkg.shippingBoxId, null);

  // lot total/allocated decremented; allocation shrunk; item recomputed
  const lot = await queryGet<{ totalQty: number; allocatedQty: number }>(
    client.db,
    sql`SELECT total_qty AS "totalQty", allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = ${lotId}`
  );
  assert.deepEqual(lot, { totalQty: 500, allocatedQty: 500 });
  assert.equal((await allocationOf(itemId)).qty, 500);
  assert.deepEqual(await itemStateOf(itemId), { pickedQty: 500, allocatedQty: 500 }); // picked = scanned qty (boxing is pack-stage now)

  // PICK ledger rows: reserved −qty AND on_hand −qty
  const txns = await queryAll<{
    qtyType: string;
    qtyDelta: number;
    lotId: string | null;
    shelfCode: string | null;
    boxId: string | null;
    referenceType: string | null;
    referenceId: string | null;
    actorId: string | null;
    dateCode: string | null;
    txnReason: string | null;
  }>(
    client.db,
    sql`SELECT qty_type AS "qtyType", qty_delta AS "qtyDelta", inventory_lot_id AS "lotId",
               shelf_code AS "shelfCode", box_id AS "boxId",
               reference_type AS "referenceType", reference_id AS "referenceId",
               actor_id AS "actorId", date_code AS "dateCode", txn_reason AS "txnReason"
        FROM inventory_transactions WHERE txn_type = 'PICK'`
  );
  assert.equal(txns.length, 2);
  const byType = new Map(txns.map((t) => [t.qtyType, t]));
  assert.equal(byType.get("reserved")!.qtyDelta, -500);
  assert.equal(byType.get("on_hand")!.qtyDelta, -500);
  for (const t of txns) {
    assert.equal(t.lotId, lotId);
    assert.equal(t.shelfCode, "A0101");
    assert.equal(t.boxId, "BOX-H-20260701-0001");
    assert.equal(t.referenceType, "picking_item");
    assert.equal(t.referenceId, itemId);
    assert.equal(t.actorId, actorId);
    assert.equal(t.dateCode, "0326");
    assert.equal(t.txnReason, "pick");
  }

  // order pending → picking + transition logs
  const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM picking_orders WHERE id = ${orderId}`);
  assert.equal(order!.status, "picking");
  const orderLogs = await queryAll<{ fromState: string | null; toState: string; actorId: string | null }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", actor_id AS "actorId"
        FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId}`
  );
  assert.deepEqual(orderLogs, [{ fromState: "pending", toState: "picking", actorId }]);
  const itemLog = await queryGet<{ fromState: string; toState: string; metadata: { qty: number } }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", metadata
        FROM transaction_logs WHERE entity_type = 'picking_item' AND entity_id = ${itemId}`
  );
  assert.equal(itemLog!.fromState, "picking");
  assert.equal(itemLog!.toState, "scanned");
  assert.equal(itemLog!.metadata.qty, 500);

  // the source's batch attrs win over provided overrides (7202aac9)
  const scan2 = await scanPickingItem(client.db, itemId, {
    actorId,
    allocationId: alloc.id,
    qty: 100,
    lotCode: "L-OVR",
    coo: "CN",
  });
  const pkg2 = await queryGet<{ lotCode: string | null; coo: string | null; dateCode: string | null }>(
    client.db,
    sql`SELECT lot_code AS "lotCode", coo, date_code AS "dateCode" FROM picking_packages WHERE id = ${scan2.packageIds[0]}`
  );
  assert.equal(pkg2!.lotCode, "L2603A");
  assert.equal(pkg2!.coo, "JP");
  assert.equal(pkg2!.dateCode, "0326");

  // Scan-truth fields (2026-11-19): the label's own values as scanned land on
  // the package's scanned_* columns, including the drawing code; empty strings
  // normalize to NULL.
  const scan3 = await scanPickingItem(client.db, itemId, {
    actorId,
    allocationId: alloc.id,
    qty: 50,
    barcode: "6245005121592004433007503018",
    scannedPartNo: "624500",
    scannedWclItemNo: "NCC-EGXE630EC3471MK30S",
    scannedDateCode: "2551",
    scannedLotCode: "51215-0920044-33",
    scannedCoo: "JP",
    scannedCow: "",
    scannedDrawingNo: "624500",
  });
  const pkg3 = await queryGet<{
    labelBarcode: string | null;
    scannedPartNo: string | null;
    scannedWclItemNo: string | null;
    scannedDateCode: string | null;
    scannedLotCode: string | null;
    scannedCoo: string | null;
    scannedCow: string | null;
    scannedDrawingNo: string | null;
  }>(
    client.db,
    sql`SELECT label_barcode AS "labelBarcode", scanned_part_no AS "scannedPartNo",
               scanned_wcl_item_no AS "scannedWclItemNo", scanned_date_code AS "scannedDateCode",
               scanned_lot_code AS "scannedLotCode", scanned_coo AS "scannedCoo",
               scanned_cow AS "scannedCow", scanned_drawing_no AS "scannedDrawingNo"
        FROM picking_packages WHERE id = ${scan3.packageIds[0]}`
  );
  assert.equal(pkg3!.labelBarcode, "6245005121592004433007503018");
  assert.equal(pkg3!.scannedPartNo, "624500");
  assert.equal(pkg3!.scannedWclItemNo, "NCC-EGXE630EC3471MK30S");
  // The scanned date code is canonicalized at the boundary (label format →
  // YYWW): under this test env's default wwyy format, "2551" swaps to "5125"
  // (SZ runs yyww where it stays "2551" — see the incident spec).
  assert.equal(pkg3!.scannedDateCode, toCanonicalDateCode("2551", "wwyy"));
  assert.equal(pkg3!.scannedLotCode, "51215-0920044-33");
  assert.equal(pkg3!.scannedCoo, "JP");
  assert.equal(pkg3!.scannedCow, null); // empty string → NULL
  assert.equal(pkg3!.scannedDrawingNo, "624500");
});

test("scan guards: over-allocation, over-required, ownership, actor, qty, order status", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const item1 = await pickingItemIdOf(orderId, "RK73H1JTTD1002F"); // qty 1000
  const item2 = await pickingItemIdOf(orderId, "RK73H1JTTD2202F");
  const alloc1 = await allocationOf(item1);
  const alloc2 = await allocationOf(item2);

  const badQty = await catchHttp(scanPickingItem(client.db, item1, { actorId, allocationId: alloc1.id, qty: 0 }));
  assert.equal(badQty.status, 400);
  assert.equal(badQty.message, "qty_must_be_positive_integer");

  const overAlloc = await catchHttp(scanPickingItem(client.db, item1, { actorId, allocationId: alloc1.id, qty: 2001 }));
  assert.equal(overAlloc.status, 409);
  assert.equal(overAlloc.message, "scanned_qty_exceeds_allocation");

  // allocation of another item → 404
  const wrongItem = await catchHttp(scanPickingItem(client.db, item1, { actorId, allocationId: alloc2.id, qty: 1 }));
  assert.equal(wrongItem.status, 404);
  assert.equal(wrongItem.message, "allocation_not_found");

  const noAlloc = await catchHttp(scanPickingItem(client.db, item1, { actorId, allocationId: randomUUID(), qty: 1 }));
  assert.equal(noAlloc.status, 404);
  assert.equal(noAlloc.message, "allocation_not_found");

  const badActor = await catchHttp(scanPickingItem(client.db, item1, { actorId: randomUUID(), allocationId: alloc1.id, qty: 1 }));
  assert.equal(badActor.status, 400);
  assert.equal(badActor.message, "actor_not_found");

  // shrink the allocation, then qty > remaining allocation → 409
  await scanPickingItem(client.db, item1, { actorId, allocationId: alloc1.id, qty: 500 });
  const overRemaining = await catchHttp(scanPickingItem(client.db, item1, { actorId, allocationId: alloc1.id, qty: 501 }));
  assert.equal(overRemaining.status, 409);
  assert.equal(overRemaining.message, "scanned_qty_exceeds_allocation");

  // packaged (1000 = item qty after the next scan) + qty > item.qty with a
  // second allocation present → 409 scan_qty_exceeds_required
  const lot2 = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002' AND part_no = 'RK73B1JTTD181G'`
  ))!;
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${item1}, ${lot2.id}, 100, now(), now())`
  );
  const extraAlloc = (await queryAll<AllocRow>(
    client.db,
    sql`SELECT id, qty, inventory_lot_id AS "inventoryLotId",
               receiving_invoice_item_id AS "receivingInvoiceItemId", receiving_order_id AS "receivingOrderId"
        FROM allocations WHERE picking_item_id = ${item1} AND inventory_lot_id = ${lot2.id}`
  ))[0];
  await scanPickingItem(client.db, item1, { actorId, allocationId: alloc1.id, qty: 500 }); // packaged = 1000
  const overRequired = await catchHttp(scanPickingItem(client.db, item1, { actorId, allocationId: extraAlloc.id, qty: 100 }));
  assert.equal(overRequired.status, 409);
  assert.equal(overRequired.message, "scan_qty_exceeds_required");

  // order with an open issue rejects scans
  await reportPickingOrderIssues(client.db, {
    actorId,
    entries: [{ pickingOrderId: orderId, reason: "other" }],
  });
  const issued = await catchHttp(scanPickingItem(client.db, item1, { actorId, allocationId: extraAlloc.id, qty: 100 }));
  assert.equal(issued.status, 409);
  assert.equal(issued.message, "picking_order_has_open_issue");
});

// --- shared-lot scan race (audit 2026-11-03 #2) --------------------------------

// --- aggregate order-level reel scan (2026-11-19 aggregate scan-record spec) ---

test("remove package: reverses lot/allocation/ledger; guards", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);
  const lotId = alloc.inventoryLotId!;
  const { packageIds } = await scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 500 });

  await removeScannedPackage(client.db, { packageId: packageIds[0], actorId });

  // lot + allocation + item restored
  const lot = await queryGet<{ totalQty: number; allocatedQty: number }>(
    client.db,
    sql`SELECT total_qty AS "totalQty", allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = ${lotId}`
  );
  assert.deepEqual(lot, { totalQty: 1000, allocatedQty: 1000 });
  assert.equal((await allocationOf(itemId)).qty, 1000);
  assert.deepEqual(await itemStateOf(itemId), { pickedQty: 0, allocatedQty: 1000 });
  assert.equal(await queryGet(client.db, sql`SELECT id FROM picking_packages WHERE id = ${packageIds[0]}`), undefined);

  // reverse ledger rows (+qty)
  const reverseTxns = await queryAll<{ qtyType: string; qtyDelta: number; lotId: string | null }>(
    client.db,
    sql`SELECT qty_type AS "qtyType", qty_delta AS "qtyDelta", inventory_lot_id AS "lotId"
        FROM inventory_transactions WHERE txn_type = 'PICK' AND txn_reason = 'remove package'`
  );
  assert.equal(reverseTxns.length, 2);
  const byType = new Map(reverseTxns.map((t) => [t.qtyType, t]));
  assert.equal(byType.get("reserved")!.qtyDelta, 500);
  assert.equal(byType.get("on_hand")!.qtyDelta, 500);
  assert.equal(byType.get("reserved")!.lotId, lotId);

  const itemLog = await queryGet<{ fromState: string; toState: string }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState"
        FROM transaction_logs WHERE entity_type = 'picking_item' AND entity_id = ${itemId} AND to_state = 'removed'`
  );
  assert.deepEqual(itemLog, { fromState: "scanned", toState: "removed" });

  // guards
  const notFound = await catchHttp(removeScannedPackage(client.db, { packageId: randomUUID(), actorId }));
  assert.equal(notFound.status, 404);
  assert.equal(notFound.message, "package_not_found");

  const scan2 = await scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 200 });
  const boxId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO shipping_boxes (id, picking_order_id, created_date, last_update_date)
        VALUES (${boxId}, ${orderId}, now(), now())`
  );
  await client.db.execute(sql`UPDATE picking_packages SET shipping_box_id = ${boxId} WHERE id = ${scan2.packageIds[0]}`);
  const boxed = await catchHttp(removeScannedPackage(client.db, { packageId: scan2.packageIds[0], actorId }));
  assert.equal(boxed.status, 409);
  assert.equal(boxed.message, "package_already_in_box");
});

test("scan-reel: one scan = one unbound package row, per-part room check, finish by part totals", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  // Dedicated order — one item, 1000 pcs, so the finish check covers only
  // this part.
  const orderId = await insertPickingOrder("SO-REEL-1", "pending");
  const item = await insertPickingItem(orderId, "RK73H1JTTD1002F", 1000);
  await allocateForPickingOrder(client.db, orderId);

  // Scan 1: reel of 750 (qty from the label, not the line pre-fill).
  const scan1 = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 750,
    partNo: "RK73H1JTTD1002F",
    barcode: "2811225000000000000000750123",
    serialNo: "S-750", // serial-bearing so the raw guard applies (owner rule 2026-12-13)
    scannedDateCode: "2551",
    scannedDrawingNo: "624500",
  });
  const pkg1 = await queryGet<{
    pickingItemId: string | null;
    partNo: string;
    qty: number;
    scannedDateCode: string | null;
    scannedDrawingNo: string | null;
  }>(
    client.db,
    sql`SELECT picking_item_id AS "pickingItemId", picking_part_no AS "partNo", qty,
               scanned_date_code AS "scannedDateCode", scanned_drawing_no AS "scannedDrawingNo"
        FROM picking_packages WHERE id = ${scan1.packageIds[0]}`
  );
  assert.equal(pkg1!.pickingItemId, null); // unbound — one row per scan
  assert.equal(pkg1!.partNo, "RK73H1JTTD1002F");
  assert.equal(pkg1!.qty, 750);
  assert.equal(pkg1!.scannedDrawingNo, "624500");

  // 750 + 250 = 1000 = demand — finishes exactly; 251 would be rejected.
  const overflow = await catchHttp(scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 251, partNo: "RK73H1JTTD1002F",
  }));
  assert.equal(overflow.status, 409);
  assert.equal((await overflow.res!.text()).includes("\"no_room_for_part\""), true);

  // The part is not on the order — rejected.
  const offOrder = await catchHttp(scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 10, partNo: "NOT-ON-ORDER-1",
  }));
  assert.equal(offOrder.status, 404);
  assert.equal(offOrder.message, "reel_part_not_on_order");

  // Duplicate reel guard: the same label barcode commits only once — a QR
  // re-scan double-counts the reel (the client queue de-dupes per session
  // only; the backend is the authority). Serial-bearing (owner rule
  // 2026-12-13): the raw barcode guard applies only to serial-bearing scans.
  const dup = await catchHttp(scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 750, partNo: "RK73H1JTTD1002F",
    barcode: "2811225000000000000000750123", serialNo: "S-750",
  }));
  assert.equal(dup.status, 409);
  assert.ok((await dup.res!.text()).includes("duplicate_reel_scan"));

  // Owner-rule regression: a serial-less label (OKAYA) with the same raw is
  // a different physical reel — allowed (per-part room cap protects).
  await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 50, partNo: "RK73H1JTTD1002F",
    barcode: "2811225000000000000000750123",
  });
  // 750 + 50 = 800 of 1000 — the finish scan below covers the remaining 200.

  // Second scan of 200 → part fully covered → finish succeeds with the
  // order-level packages (unbound) counted by part totals.
  await scanPickingOrderReel(client.db, orderId, { actorId, qty: 200, partNo: "RK73H1JTTD1002F" });
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM picking_orders WHERE id = ${orderId}`);
  assert.equal(order!.status, "picking_finished");
  // Item-level bookkeeping untouched by unbound rows (picked_qty stays 0);
  // the part totals are the completion truth.
  const picked = await queryGet<{ pickedQty: number }>(client.db, sql`SELECT picked_qty AS "pickedQty" FROM picking_items WHERE id = ${item}`);
  assert.equal(picked!.pickedQty, 0);
});

test("scan-reel: receiving-sourced pick canonicalizes the enclave's label-format date code (HK wwyy, 2026-12-17 manual date-code report)", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-REEL-WWYY-1", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD2202F", 100);
  // Keep the world hermetic: the seeded shelf stock would win FIFO before
  // the dock source under test (same pattern as the receiving-sources test).
  await client.db.execute(sql`DELETE FROM picking_orders WHERE order_no IN ('SO-DEMO-0001', 'SO-DEMO-0002')`);
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE part_no = 'RK73H1JTTD2202F'`);
  // The seeded dock line's date code becomes a LABEL-format code under the
  // default test config (wwyy): "5026" reads week 50 of 2026 on the label;
  // canonical storage is "2650". Allocation resolves to the receiving line
  // (dock source, no lot).
  const roId = await receivingOrderIdOf("100002");
  const riiId = await receivingItemIdOf(roId, "RK73H1JTTD2202F");
  await client.db.execute(sql`UPDATE receiving_invoice_items SET date_code = '5026' WHERE id = ${riiId}`);
  await confirmReceivingArrival(client.db, roId, actorId);
  await allocateForPickingOrder(client.db, orderId);
  const alloc = await allocationOf(await pickingItemIdOf(orderId, "RK73H1JTTD2202F"));
  assert.ok(alloc.receivingInvoiceItemId !== null || alloc.receivingOrderId !== null);

  // Manual entry posts the typed label code on both channels (the PDA's
  // manual-entry commit mirrors dateCode + scannedDateCode).
  const scan = await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 100, partNo: "RK73H1JTTD2202F",
    dateCode: "5026", scannedDateCode: "5026",
  });
  assert.equal(scan.packageIds.length, 1);
  const pkg = await queryGet<{ dateCode: string | null; scannedDateCode: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode", scanned_date_code AS "scannedDateCode"
        FROM picking_packages WHERE id = ${scan.packageIds[0]}`
  );
  // Package + scan truth are canonical YYWW — the admin picking records then
  // render "5026" through the wwyy display chain (the pre-fix rows stored the
  // raw label code and displayed flipped "2650").
  assert.equal(pkg!.dateCode, "2650");
  assert.equal(pkg!.scannedDateCode, "2650");

  // The detail payload's source date code is canonicalized too (the admin's
  // 來源日期碼 column renders through the same display chain). The reel scan
  // is unbound — the package rides the order-level scan record.
  const detail = await getPickingOrderDetail(client.db, orderId);
  const detailPkg = detail.orderScanRecord.find((p) => p.id === scan.packageIds[0])!;
  assert.equal(detailPkg.sourceDateCode, "2650");

  // The PICK ledger rows carry the canonical code as well.
  const ledger = await queryGet<{ dateCode: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode" FROM inventory_transactions
        WHERE reference_type = 'picking_item' AND reference_id = ${itemId}
          AND txn_type = 'PICK' LIMIT 1`
  );
  assert.equal(ledger!.dateCode, "2650");
});

test("scan-reel: reel-identity duplicate guard (part+lot+serial+qty, 2026-12 KOA fix)", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-REEL-ID-1", "pending");
  await insertPickingItem(orderId, "RK73H1JTTD1002F", 1000);
  await allocateForPickingOrder(client.db, orderId);

  // Scan 1: full identity — the same reel's QR and Code128 render different
  // raw strings, but part+lot+serial+qty are the label's identity.
  const scan1 = await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 300, partNo: "RK73H1JTTD1002F",
    lotCode: "1223", serialNo: "S606",
    barcode: ":RK73H1JTTD1002F::303:X:1223:S606:KOA+RK73H1JTTD1002F",
  });
  const stored = await queryGet<{ reelIdentity: string | null }>(
    client.db,
    sql`SELECT reel_identity AS "reelIdentity" FROM picking_packages WHERE id = ${scan1.packageIds[0]}`
  );
  assert.equal(stored!.reelIdentity, "RK73H1JTTD1002F|1223|S606|300");

  // Same identity, DIFFERENT raw (other symbology / noisy scan) → duplicate.
  const dupIdentity = await catchHttp(scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 300, partNo: "rk73h1jttd1002f", // case-insensitive part
    lotCode: "1223", serialNo: "s606",
    barcode: "RK73H1JTTD1002F,303,1223,S606", // Code128-style raw
  }));
  assert.equal(dupIdentity.status, 409);
  assert.ok((await dupIdentity.res!.text()).includes("duplicate_reel_scan"));

  // Same reel scanned with a DIFFERENT qty = a different identity (owner
  // decision 2026-12) — not blocked, and no raw match either.
  await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 100, partNo: "RK73H1JTTD1002F",
    lotCode: "1223", serialNo: "S606",
    barcode: "RK73H1JTTD1002F,100,1223,S606",
  });

  // No serial decoded → identity NULL → no reel-identity guard, and the raw
  // barcode guard is exempt too (owner rule 2026-12-13): the same raw
  // re-scan applies while the per-part room allows it.
  await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 50, partNo: "RK73H1JTTD1002F",
    lotCode: "1223",
    barcode: ":RK73H1JTTD1002F::303:X:1223:S606:KOA+RK73H1JTTD1002F", // scan1's raw verbatim
  });
  // A serial-bearing scan of the SAME raw is still the raw guard's case →
  // duplicate_reel_scan.
  const dupSerialRaw = await catchHttp(scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 50, partNo: "RK73H1JTTD1002F",
    lotCode: "1223", serialNo: "S606",
    barcode: ":RK73H1JTTD1002F::303:X:1223:S606:KOA+RK73H1JTTD1002F", // scan1's raw verbatim
  }));
  assert.equal(dupSerialRaw.status, 409);
  assert.ok((await dupSerialRaw.res!.text()).includes("duplicate_reel_scan"));
  await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 50, partNo: "RK73H1JTTD1002F",
    lotCode: "1223",
    barcode: "other-symbology-raw-1",
  });

  // Undo (remove-scan) deletes the rows — the legitimate re-scan passes.
  const before = await queryGet<{ n: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS n FROM picking_packages WHERE picking_order_id = ${orderId} AND reel_identity = 'RK73H1JTTD1002F|1223|S606|100'`
  );
  assert.equal(before!.n, 1);
  await removeScannedPackage(client.db, { packageId: (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_packages WHERE picking_order_id = ${orderId} AND reel_identity = 'RK73H1JTTD1002F|1223|S606|100'`
  ))!.id, actorId });
  await scanPickingOrderReel(client.db, orderId, {
    actorId, qty: 100, partNo: "RK73H1JTTD1002F",
    lotCode: "1223", serialNo: "S606",
    barcode: "RK73H1JTTD1002F,100-again,1223,S606",
  });
});

// --- internal-transfer promise sources (2026-11-21) ---------------------------

test("detail: transfer-sourced allocations carry the transfer order identity", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-DETAIL-IT", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-DETAIL-1", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);

  const detail = await getPickingOrderDetail(client.db, orderId);
  const alloc = detail.items[0].allocations.find((a) => a.transfer);
  assert.ok(alloc, "transfer promise should be exposed on the detail payload");
  assert.equal(alloc.lot, null);
  assert.equal(alloc.transfer!.orderId, transfer.orderId);
  assert.equal(alloc.transfer!.orderNo, "ITO-DETAIL-1");
  assert.equal(alloc.transfer!.status, "allocated");
  // the promise names the physical shelf/date of the transfer's from-side lot
  const expectedShelf = await queryGet<{ shelf: string | null }>(
    client.db,
    sql`SELECT COALESCE(sh.display_name, il.shelf_code) AS shelf
        FROM internal_transfer_allocations ita
        JOIN inventory_lots il ON il.id = ita.inventory_lot_id
        LEFT JOIN shelves sh ON sh.code = il.shelf_code
        WHERE ita.transfer_item_id = ${transfer.itemId}`
  );
  assert.ok(expectedShelf?.shelf, "fixture lot must carry a shelf");
  assert.deepEqual(alloc.transfer!.shelves, [expectedShelf.shelf]);
  assert.equal(alloc.transfer!.dateCodes.length, 1);
});

test("scan-reel: transfer promise skipped FIFO — the real lot source is consumed", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-REEL-IT", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 1000);
  const transfer = await insertTransferOrder("ITO-REEL-1", "RK73H1JTTD1002F", 500);
  const promiseId = await insertTransferPromise(itemId, transfer.itemId, 500);
  // manual pin reserves 500 → the engine tops up the remaining 500 from the lot
  await allocateForPickingOrder(client.db, orderId);

  // The backdated promise is FIRST in the FIFO walk — it now DIVERTS (spec
  // 2026-11-23): the scan consumes the transfer's from-side lot and the
  // transfer counts the qty as picked.
  const scan = await scanPickingOrderReel(client.db, orderId, { actorId, qty: 500, partNo: "RK73H1JTTD1002F" });
  assert.equal(scan.packageIds.length, 1);

  // promise fully consumed via divert; the lot allocation (second in FIFO)
  // was never reached — the promise covered the whole scan.
  // Auto-finish (UAT 2026-11-28): the transfer item is fully picked, so the
  // scan auto-finishes the transfer — the manual promise pin is deleted by
  // the finish (fulfilled) and the transfer lands in 'finished'.
  const transferOrder = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM internal_transfer_orders WHERE id = ${transfer.orderId}`
  );
  assert.equal(transferOrder!.status, "finished");
  const promise = await queryGet<{ qty: number }>(client.db, sql`SELECT qty FROM allocations WHERE id = ${promiseId}`);
  assert.equal(promise, undefined);
  // the diverted package row remains linked to the picking package (audit)
  const itp = await queryGet<{ qty: number; pickingPackageId: string | null }>(
    client.db,
    sql`SELECT qty, picking_package_id AS "pickingPackageId" FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itp!.qty, 500);
  assert.equal(itp!.pickingPackageId, scan.packageIds[0]);
  // the item's remaining demand was re-allocated from the lot by the finish's
  // post-finish re-allocate
  const lotAlloc = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE picking_item_id = ${itemId} AND inventory_lot_id IS NOT NULL`
  );
  assert.equal(lotAlloc!.qty, 500);
});

test("scan: promise-only part — 409 transfer_source_pending naming the transfer order", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-REEL-IT2", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-REEL-2", "RK73H1JTTD1002F", 500);
  const promiseId = await insertTransferPromise(itemId, transfer.itemId, 500);
  // dock-sourced promise (no from-side lot rows): nothing to divert → 409
  await client.db.execute(sql`DELETE FROM internal_transfer_allocations WHERE transfer_item_id = ${transfer.itemId}`);
  await allocateForPickingOrder(client.db, orderId); // pin covers full demand → no lot rows

  // order-level reel scan
  const reel = await catchHttp(scanPickingOrderReel(client.db, orderId, { actorId, qty: 100, partNo: "RK73H1JTTD1002F" }));
  assert.equal(reel.status, 409);
  const reelBody = await reel.res!.text();
  assert.ok(reelBody.includes("transfer_source_pending"));
  assert.ok(reelBody.includes("ITO-REEL-2"));
  assert.ok(reelBody.includes("shelves"), "the 409 body names the physical shelves");

  // item-bound scan against the promise itself
  const direct = await catchHttp(scanPickingItem(client.db, itemId, { actorId, allocationId: promiseId, qty: 100 }));
  assert.equal(direct.status, 409);
  const directBody = await direct.res!.text();
  assert.ok(directBody.includes("transfer_source_pending"));
  assert.ok(directBody.includes("ITO-REEL-2"));
});

test("scan: promise divert — item-bound scan picks the transfer's from-side lot", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-DIVERT-1", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-DIVERT-1", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId); // pin covers full demand → no lot rows
  const actorId = await actorIdOf();
  const promise = await queryGet<{ id: string; qty: number }>(
    client.db,
    sql`SELECT id, qty FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId}`
  );
  const ita = await queryGet<{ qty: number; lotId: string }>(
    client.db,
    sql`SELECT qty, inventory_lot_id AS "lotId" FROM internal_transfer_allocations WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.ok(promise && ita);
  const lotBefore = await queryGet<{ totalQty: number }>(
    client.db,
    sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${ita.lotId}`
  );

  const { packageIds } = await scanPickingItem(client.db, itemId, { actorId, allocationId: promise.id, qty: 300 });
  assert.equal(packageIds.length, 1);

  // plain lot-sourced picking package on the transfer's from-side lot
  const pkg = await queryGet<{ sourceType: string; sourceId: string; qty: number }>(
    client.db,
    sql`SELECT source_type AS "sourceType", source_id AS "sourceId", qty FROM picking_packages WHERE id = ${packageIds[0]}`
  );
  assert.equal(pkg!.sourceType, "inventory_lot");
  assert.equal(pkg!.sourceId, ita.lotId);
  assert.equal(pkg!.qty, 300);

  // lot decremented, reservation row shrunk
  const lotAfter = await queryGet<{ totalQty: number }>(
    client.db,
    sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${ita.lotId}`
  );
  assert.equal(lotAfter!.totalQty, lotBefore!.totalQty - 300);
  const itaAfter = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM internal_transfer_allocations WHERE id IN (
          SELECT id FROM internal_transfer_allocations WHERE transfer_item_id = ${transfer.itemId}) LIMIT 1`
  );
  assert.equal(itaAfter!.qty, ita.qty - 300);

  // transfer side counts the diverted qty as picked, linked to the package
  const itp = await queryGet<{ qty: number; pickingPackageId: string | null }>(
    client.db,
    sql`SELECT qty, picking_package_id AS "pickingPackageId" FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.ok(itp);
  assert.equal(itp!.qty, 300);
  assert.equal(itp!.pickingPackageId, packageIds[0]);
  const item = await queryGet<{ pickedQty: number; status: string }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty", status FROM internal_transfer_items WHERE id = ${transfer.itemId}`
  );
  assert.equal(item!.pickedQty, 300);
  assert.equal(item!.status, "pending");
  // promise reduced, not deleted
  const promiseAfter = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE id = ${promise.id}`
  );
  assert.equal(promiseAfter!.qty, 200);
});

test("order reset reopens an auto-finished diverted transfer", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-DIVERT-3", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-DIVERT-3", "RK73H1JTTD1002F", 500);
  const promiseId = await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId);
  const actorId = await actorIdOf();
  const promise = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId}`
  );
  // the divert auto-finishes the transfer (picked 500 = qty)
  await scanPickingItem(client.db, itemId, { actorId, allocationId: promise!.id, qty: 500 });
  assert.equal((await transferOf(transfer.orderId)).status, "finished");

  // resetting the picking order reverses the diversion: the transfer's
  // reservation is restored but its status stayed finished — the reset must
  // REOPEN it (the promise demand is open again)
  await resetPickingOrderProgress(client.db, { orderId, actorId });
  const reopened = await transferOf(transfer.orderId);
  assert.equal(reopened.status, "allocated");
  const item = await queryGet<{ pickedQty: number; qty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty", qty FROM internal_transfer_items WHERE id = ${transfer.itemId}`
  );
  assert.equal(item!.pickedQty, 0);
  // the promise allocation is back (re-allocation after reset)
  assert.ok(await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId} AND qty > 0`
  ));
});

test("scan: diverted transfer finish — diverted qty never materializes at the destination", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-DIVERT-2", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-DIVERT-2", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId);
  const actorId = await actorIdOf();
  const promise = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId}`
  );
  await scanPickingItem(client.db, itemId, { actorId, allocationId: promise!.id, qty: 500 });

  // Auto-finish (UAT 2026-11-28): the divert fully picked the transfer, so the
  // transfer is already finished — a manual finish here would 409.
  const order = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM internal_transfer_orders WHERE id = ${transfer.orderId}`
  );
  assert.equal(order!.status, "finished");
  // the diverted units never appear as destination-pair stock
  const destLots = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM inventory_lots WHERE part_no = 'RK73H1JTTD1002F' AND org_id = 5`
  );
  assert.equal(destLots.length, 0);
  // and no put-away task (nothing to shelve)
  const tasks = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM put_away_tasks WHERE internal_transfer_order_id = ${transfer.orderId}`
  );
  assert.equal(tasks.length, 0);
});

test("scan: diverted package removal restores the transfer's reservation + promise", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-DIVERT-3", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-DIVERT-3", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId);
  const actorId = await actorIdOf();
  const promise = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId}`
  );
  const ita = await queryGet<{ qty: number; lotId: string }>(
    client.db,
    sql`SELECT qty, inventory_lot_id AS "lotId" FROM internal_transfer_allocations WHERE transfer_item_id = ${transfer.itemId}`
  );
  const { packageIds } = await scanPickingItem(client.db, itemId, { actorId, allocationId: promise!.id, qty: 300 });

  await removeScannedPackage(client.db, { packageId: packageIds[0], actorId });

  const itaAfter = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM internal_transfer_allocations WHERE transfer_item_id = ${transfer.itemId} AND inventory_lot_id = ${ita!.lotId}`
  );
  assert.equal(itaAfter!.qty, ita!.qty);
  const itp = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itp.length, 0);
  const item = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM internal_transfer_items WHERE id = ${transfer.itemId}`
  );
  assert.equal(item!.pickedQty, 0);
  const promiseAfter = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId} AND picking_item_id = ${itemId}`
  );
  assert.equal(promiseAfter!.qty, 500);
  const lotAfter = await queryGet<{ totalQty: number }>(
    client.db,
    sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${ita!.lotId}`
  );
  assert.ok(lotAfter);
});

/** Simulate the transfer's OWN PDA pick having already run: dock-sourced
 *  (receiving-line) reservation consumed, one unshelved internal_transfer_packages
 *  row, item fully/partially picked. Spec 2026-11-30 adoption tests. */
async function simulateTransferPick(
  transferItemId: string,
  opts: { qty: number }
): Promise<{ id: string; ctnNo: string | null }> {
  // own receiving fixture (in-hand dock stock) — the demo seed has no
  // receiving line for the transfer-fixture part
  const roId = randomUUID();
  const invId = randomUUID();
  const riiId = randomUUID();
  const suffix = randomUUID().slice(0, 8);
  await client.db.execute(sql`
    INSERT INTO receiving_orders (id, batch_no, org_id, status, created_date, last_update_date)
    VALUES (${roId}, ${"BATCH-ADOPT-" + suffix}, 2, 'in_hand', now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoices (id, receiving_order_id, invoice_no, org_id, created_date, last_update_date)
    VALUES (${invId}, ${roId}, ${"INV-ADOPT-" + suffix}, 2, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, line_qty, received_qty, ctn_no,
                                         date_code, coo, org_id, sub_inventory_code, created_date, last_update_date)
    VALUES (${riiId}, ${invId}, 'RK73H1JTTD1002F', ${opts.qty}, ${opts.qty}, ${"CTN-" + suffix},
            '2649', 'TH', 2, 'STORE1', now(), now())`);
  const at = new Date().toISOString();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_packages (id, transfer_item_id, transfer_order_id, source_type, source_id, qty,
                                            date_code, coo, picking_package_id, created_date, last_update_date)
    SELECT ${randomUUID()}, ${transferItemId}, iti.transfer_order_id, 'receiving_invoice_item', ${riiId}, ${opts.qty},
           '2649', 'TH', NULL, ${at}, ${at}
    FROM internal_transfer_items iti WHERE iti.id = ${transferItemId}`);
  await client.db.execute(sql`
    DELETE FROM internal_transfer_allocations WHERE transfer_item_id = ${transferItemId}`);
  await client.db.execute(sql`
    UPDATE internal_transfer_items SET picked_qty = picked_qty + ${opts.qty},
           status = CASE WHEN picked_qty + ${opts.qty} >= qty THEN 'picked' ELSE 'pending' END
    WHERE id = ${transferItemId}`);
  await client.db.execute(sql`
    UPDATE receiving_invoice_items SET picked_qty = picked_qty + ${opts.qty} WHERE id = ${riiId}`);
  return { id: riiId, ctnNo: "CTN-" + suffix };
}

test("scan: transfer promise adopts the transfer's already-picked package (transfer picked first)", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-ADOPT-1", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-ADOPT-1", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId); // pin covers full demand → no lot rows
  const actorId = await actorIdOf();
  // the transfer's own picking ran first: dock reservation consumed into one
  // unshelved package, reservation rows drained
  const pickedRii = await simulateTransferPick(transfer.itemId, { qty: 500 });
  const riiBefore = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items
        WHERE id = (SELECT source_id FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId})`
  );

  // before the fix this 409ed scan_qty_exceeds_required — now it adopts
  const scan = await scanPickingOrderReel(client.db, orderId, { actorId, qty: 500, partNo: "RK73H1JTTD1002F" });
  assert.equal(scan.packageIds.length, 1);
  const pkg = await queryGet<{ sourceType: string; qty: number; riiId: string | null }>(
    client.db,
    sql`SELECT source_type AS "sourceType", qty, receiving_invoice_item_id AS "riiId"
        FROM picking_packages WHERE id = ${scan.packageIds[0]}`
  );
  assert.equal(pkg!.sourceType, pickedRii.ctnNo ? "receiving_invoice_item" : "receiving_order");
  assert.equal(pkg!.qty, 500);
  assert.equal(pkg!.riiId, pickedRii.id);
  // the transfer's own package row is now linked (adopted, not duplicated)
  const itp = await queryAll<{ qty: number; pickingPackageId: string | null }>(
    client.db,
    sql`SELECT qty, picking_package_id AS "pickingPackageId" FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itp.length, 1);
  assert.equal(itp[0].qty, 500);
  assert.equal(itp[0].pickingPackageId, scan.packageIds[0]);
  // the receiving line's picked_qty is untouched by the adoption (net-zero)
  const riiAfter = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${pkg!.riiId}`
  );
  assert.equal(riiAfter!.pickedQty, riiBefore!.pickedQty);
  // fully picked + fully promised → auto-finish consumed the promise, nothing materializes
  const order = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM internal_transfer_orders WHERE id = ${transfer.orderId}`
  );
  assert.equal(order!.status, "finished");
});

test("scan: directly shelved transfer packages are never adopted by a picking order", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-ADOPT-SHELVED", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-ADOPT-SHELVED", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId);
  const actorId = await actorIdOf();
  await simulateTransferPick(transfer.itemId, { qty: 500 });
  // New direct batching can leave shelf-stamped packages while the transfer is
  // active. They already credit the destination and must not become pick stock.
  await client.db.execute(sql`
    UPDATE internal_transfer_packages SET shelf_code = 'A0102'
    WHERE transfer_item_id = ${transfer.itemId}`);

  const failure = await catchHttp(
    scanPickingOrderReel(client.db, orderId, { actorId, qty: 500, partNo: "RK73H1JTTD1002F" })
  );
  assert.equal(failure.status, 409);
  assert.ok((await failure.res!.text()).includes("transfer_source_pending"));
  const pkg = await queryGet<{ shelfCode: string | null; pickingPackageId: string | null }>(
    client.db,
    sql`SELECT shelf_code AS "shelfCode", picking_package_id AS "pickingPackageId"
        FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.deepEqual(pkg, { shelfCode: "A0102", pickingPackageId: null });
});

test("scan: partial promise adoption splits the transfer's picked package; remainder still shelves", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-ADOPT-2", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 300);
  const transfer = await insertTransferOrder("ITO-ADOPT-2", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 300);
  await allocateForPickingOrder(client.db, orderId);
  const actorId = await actorIdOf();
  await simulateTransferPick(transfer.itemId, { qty: 500 });

  const scan = await scanPickingOrderReel(client.db, orderId, { actorId, qty: 300, partNo: "RK73H1JTTD1002F" });
  assert.equal(scan.packageIds.length, 1);
  const itp = (await queryAll<{ qty: number; pickingPackageId: string | null }>(
    client.db,
    sql`SELECT qty, picking_package_id AS "pickingPackageId" FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  )).sort((a, b) => a.qty - b.qty);
  assert.equal(itp.length, 2);
  assert.equal(itp[0].qty, 200);
  assert.equal(itp[0].pickingPackageId, null); // remainder stays with the transfer
  assert.equal(itp[1].qty, 300);
  assert.equal(itp[1].pickingPackageId, scan.packageIds[0]); // adopted split
  // the picked 500 stays fully picked (split is net-zero) and the transfer
  // auto-finishes — the unlinked 200 remainder goes to shelving
  const order = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM internal_transfer_orders WHERE id = ${transfer.orderId}`
  );
  assert.equal(order!.status, "finished");
  const tasks = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM put_away_tasks WHERE internal_transfer_order_id = ${transfer.orderId}`
  );
  assert.equal(tasks.length, 1);
});

test("scan: adopted package removal restores the transfer's pre-pick state", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-ADOPT-3", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-ADOPT-3", "RK73H1JTTD1002F", 1000);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId);
  const actorId = await actorIdOf();
  const pickedRii = await simulateTransferPick(transfer.itemId, { qty: 500 });
  const riiId = { id: pickedRii.id };
  const riiBefore = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${riiId!.id}`
  );

  const scan = await scanPickingOrderReel(client.db, orderId, { actorId, qty: 500, partNo: "RK73H1JTTD1002F" });
  assert.equal(scan.packageIds.length, 1);

  await removeScannedPackage(client.db, { packageId: scan.packageIds[0], actorId });

  // the adoption is undone the same way a divert reversal is: the goods go
  // back to the transfer's reservation (pending pick), not its picked package
  const itp = await queryAll<{ qty: number; pickingPackageId: string | null }>(
    client.db,
    sql`SELECT qty, picking_package_id AS "pickingPackageId" FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itp.length, 0);
  const itaAfter = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM internal_transfer_allocations WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itaAfter!.qty, 500);
  const item = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM internal_transfer_items WHERE id = ${transfer.itemId}`
  );
  assert.equal(item!.pickedQty, 0);
  const riiAfter = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${riiId!.id}`
  );
  assert.equal(riiAfter!.pickedQty, riiBefore!.pickedQty - 500);
  const promise = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId} AND picking_item_id = ${itemId}`
  );
  assert.equal(promise!.qty, 500);
});

test("scan-reel: promise divert via reel scan — the transfer's lot feeds the order", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-DIVERT-4", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 300);
  const transfer = await insertTransferOrder("ITO-DIVERT-4", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId);
  const actorId = await actorIdOf();

  const scan = await scanPickingOrderReel(client.db, orderId, { actorId, qty: 300, partNo: "RK73H1JTTD1002F" });
  assert.equal(scan.packageIds.length, 1);
  const pkg = await queryGet<{ sourceType: string; sourceId: string }>(
    client.db,
    sql`SELECT source_type AS "sourceType", source_id AS "sourceId" FROM picking_packages WHERE id = ${scan.packageIds[0]}`
  );
  assert.equal(pkg!.sourceType, "inventory_lot");
  const itp = await queryGet<{ pickingPackageId: string | null }>(
    client.db,
    sql`SELECT picking_package_id AS "pickingPackageId" FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itp!.pickingPackageId, scan.packageIds[0]);
  const item = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM internal_transfer_items WHERE id = ${transfer.itemId}`
  );
  assert.equal(item!.pickedQty, 300);
});

test("scan: dock-sourced promise divert — in-hand receiving batch feeds the order", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const roId = await receivingOrderIdOf("100002");
  const orderId = await insertPickingOrder("SO-DIVERT-5", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  const transfer = await insertTransferOrder("ITO-DIVERT-5", "RK73H1JTTD1002F", 500);
  await insertTransferPromise(itemId, transfer.itemId, 500);
  await allocateForPickingOrder(client.db, orderId);
  // Replace the fixture's shelf-lot reservation with a dock reservation on
  // the seeded in-hand receiving line (no ctn_no → order-level pool? no —
  // line-level ita row on the rii).
  const riiId = await receivingItemIdOf(roId, "RK73H1JTTD1002F");
  await client.db.execute(sql`DELETE FROM internal_transfer_allocations WHERE transfer_item_id = ${transfer.itemId}`);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_allocations (id, transfer_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${transfer.itemId}, ${riiId}, 500, now(), now())`);
  await client.db.execute(sql`UPDATE receiving_invoice_items SET line_qty = 1000, received_qty = 1000 WHERE id = ${riiId}`);

  const promise = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId}`
  );
  const { packageIds } = await scanPickingItem(client.db, itemId, { actorId, allocationId: promise!.id, qty: 300 });
  assert.equal(packageIds.length, 1);
  const pkg = await queryGet<{ sourceType: string; sourceId: string; receivingInvoiceItemId: string | null }>(
    client.db,
    sql`SELECT source_type AS "sourceType", source_id AS "sourceId", receiving_invoice_item_id AS "receivingInvoiceItemId"
        FROM picking_packages WHERE id = ${packageIds[0]}`
  );
  assert.equal(pkg!.sourceType, "receiving_invoice_item");
  assert.equal(pkg!.sourceId, riiId);
  const rii = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${riiId}`
  );
  assert.equal(rii!.pickedQty, 300);
  const itp = await queryGet<{ pickingPackageId: string | null }>(
    client.db,
    sql`SELECT picking_package_id AS "pickingPackageId" FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itp!.pickingPackageId, packageIds[0]);
  const item = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM internal_transfer_items WHERE id = ${transfer.itemId}`
  );
  assert.equal(item!.pickedQty, 300);

  // reversal restores the dock pool + the transfer's reservation and promise
  await removeScannedPackage(client.db, { packageId: packageIds[0], actorId });
  const riiAfter = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${riiId}`
  );
  assert.equal(riiAfter!.pickedQty, 0);
  const itpAfter = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM internal_transfer_packages WHERE transfer_item_id = ${transfer.itemId}`
  );
  assert.equal(itpAfter.length, 0);
  const promiseAfter = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE internal_transfer_item_id = ${transfer.itemId} AND picking_item_id = ${itemId}`
  );
  assert.equal(promiseAfter!.qty, 500);
  const itemAfter = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM internal_transfer_items WHERE id = ${transfer.itemId}`
  );
  assert.equal(itemAfter!.pickedQty, 0);
});

test("scan race: two orders draining one lot — guarded decrement, lot never negative", async () => {
  await reseed(client);
  const actorA = await actorIdOf("operator");
  const actorB = await actorIdOf("admin");

  // Stale-allocation world (normal under manual-only allocation): one 100-unit
  // lot pinned by 80-unit allocations on TWO different orders. Any unallocated
  // 100+ lot works — nothing else is scanning in this test world.
  const lot = (await queryGet<{ id: string; partNo: string }>(
    client.db,
    sql`SELECT il.id, il.part_no AS "partNo" FROM inventory_lots il
        WHERE il.total_qty >= 100 AND il.part_no IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM allocations a WHERE a.inventory_lot_id = il.id)
        LIMIT 1`
  ))!;
  await client.db.execute(sql`UPDATE inventory_lots SET total_qty = 100 WHERE id = ${lot.id}`);

  const orderA = await insertPickingOrder("SO-RACE-1", "pending");
  const orderB = await insertPickingOrder("SO-RACE-2", "pending");
  const itemA = await insertPickingItem(orderA, lot.partNo, 80);
  const itemB = await insertPickingItem(orderB, lot.partNo, 80);
  const allocA = randomUUID();
  const allocB = randomUUID();
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
        VALUES (${allocA}, ${itemA}, ${lot.id}, 80, now(), now()), (${allocB}, ${itemB}, ${lot.id}, 80, now(), now())`
  );

  // Both scans pass every pre-check against the 100-unit lot; before the
  // guarded UPDATE both would subtract 80 → −60. Exactly one may land.
  const [resA, resB] = await Promise.allSettled([
    scanPickingItem(client.db, itemA, { actorId: actorA, allocationId: allocA, qty: 80 }),
    scanPickingItem(client.db, itemB, { actorId: actorB, allocationId: allocB, qty: 80 }),
  ]);
  const ok = [resA, resB].filter((r) => r.status === "fulfilled");
  const failed = [resA, resB].filter((r) => r.status === "rejected");
  assert.equal(ok.length, 1, "exactly one scan must succeed");
  assert.equal(failed.length, 1);
  const err = (failed[0] as PromiseRejectedResult).reason as HTTPException;
  assert.equal(err.status, 409);
  assert.equal(err.message, "insufficient_lot_qty");

  const after = await queryGet<{ totalQty: number }>(
    client.db,
    sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${lot.id}`
  );
  assert.equal(after!.totalQty, 20);
  const pkgs = await queryAll(
    client.db,
    sql`SELECT id FROM picking_packages WHERE picking_item_id IN (${itemA}, ${itemB})`
  );
  assert.equal(pkgs.length, 1, "the losing scan must leave no phantom package");
});

// --- remove package ----------------------------------------------------------------


// --- create box with pre-printed id --------------------------------------------------


// --- box membership + cancel --------------------------------------------------------


// --- one COO per box (spec 2026-10-16) ------------------------------------------------





// --- close flow + manual finish ---------------------------------------------------------


// --- finish ------------------------------------------------------------------------


// --- verify cascade --------------------------------------------------------------------


// --- receiving-source picking ------------------------------------------------------------

test("scan from receiving sources: order-level (no box) and box-level allocations", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const roId = await receivingOrderIdOf("100002"); // KOA, pending in the seed

  // keep the world hermetic: the seeded orders compete for the same parts
  // (SO-DEMO-0001 now also demands 181G, and the seeded shelf stock would win
  // FIFO before the receiving sources under test)
  await client.db.execute(sql`DELETE FROM picking_orders WHERE order_no IN ('SO-DEMO-0001', 'SO-DEMO-0002')`);
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002'`);

  // give the RK73H1JTTD4702F line a box → its allocation becomes box-level;
  // the 181G line (no box, qty raised to cover the demand) pools into an
  // order-level allocation
  const f4702ItemId = await receivingItemIdOf(roId, "RK73H1JTTD4702F");
  await client.db.execute(sql`UPDATE receiving_invoice_items SET ctn_no = 'BOX-KOA-1' WHERE id = ${f4702ItemId}`);
  const g181ItemId = await receivingItemIdOf(roId, "RK73B1JTTD181G");
  await client.db.execute(sql`UPDATE receiving_invoice_items SET ctn_no = NULL, line_qty = 1000 WHERE id = ${g181ItemId}`);

  const orderId = await insertPickingOrder("SO-2026-0002", "pending");
  const itemA = await insertPickingItem(orderId, "RK73B1JTTD181G", 1000); // order-level source
  const itemB = await insertPickingItem(orderId, "RK73H1JTTD4702F", 500); // box-level source

  await confirmReceivingArrival(client.db, roId, actorId);
  await allocateAll(client.db);

  const allocA = await allocationOf(itemA);
  assert.equal(allocA.qty, 1000);
  assert.equal(allocA.inventoryLotId, null);
  assert.equal(allocA.receivingInvoiceItemId, null);
  assert.equal(allocA.receivingOrderId, roId);
  const allocB = await allocationOf(itemB);
  assert.equal(allocB.qty, 500);
  assert.equal(allocB.receivingInvoiceItemId, f4702ItemId);
  assert.equal(allocB.receivingOrderId, null);

  // --- order-level scan: FIFO distribution across the order's lines for the part
  const scanA = await scanPickingItem(client.db, itemA, { actorId, allocationId: allocA.id, qty: 600 });
  assert.equal(scanA.packageIds.length, 1);
  const pkgA = await queryGet<{ sourceType: string; sourceId: string; qty: number; dateCode: string | null; coo: string | null }>(
    client.db,
    sql`SELECT source_type AS "sourceType", source_id AS "sourceId", qty, date_code AS "dateCode", coo
        FROM picking_packages WHERE id = ${scanA.packageIds[0]}`
  );
  assert.ok(pkgA);
  assert.equal(pkgA.sourceType, "receiving_order");
  assert.equal(pkgA.sourceId, roId);
  assert.equal(pkgA.qty, 600);
  assert.equal(pkgA.dateCode, "2607"); // batch snapshot from the consumed line
  assert.equal(pkgA.coo, "JP");

  const resItem = await receivingItemIdOf(roId, "RK73B1JTTD181G");
  const riiA = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${resItem}`
  );
  assert.equal(riiA!.pickedQty, 600);
  assert.equal((await allocationOf(itemA)).qty, 400);
  assert.deepEqual(await itemStateOf(itemA), { pickedQty: 600, allocatedQty: 400 });

  const pickTxns = await queryAll<{ qtyType: string; qtyDelta: number; riiId: string | null; boxId: string | null; shelfCode: string | null }>(
    client.db,
    sql`SELECT qty_type AS "qtyType", qty_delta AS "qtyDelta",
               receiving_invoice_item_id AS "riiId", box_id AS "boxId", shelf_code AS "shelfCode"
        FROM inventory_transactions WHERE txn_type = 'PICK' AND reference_id = ${itemA}`
  );
  assert.equal(pickTxns.length, 2);
  const pickByType = new Map(pickTxns.map((t) => [t.qtyType, t]));
  assert.equal(pickByType.get("reserved")!.qtyDelta, -600);
  assert.equal(pickByType.get("on_hand")!.qtyDelta, -600);
  assert.equal(pickByType.get("on_hand")!.riiId, resItem);
  assert.equal(pickByType.get("on_hand")!.boxId, null); // order-level line has no box
  assert.equal(pickByType.get("on_hand")!.shelfCode, null);

  // --- box-level scan
  const scanB = await scanPickingItem(client.db, itemB, { actorId, allocationId: allocB.id, qty: 200 });
  const pkgB = await queryGet<{ sourceType: string; sourceId: string; dateCode: string | null }>(
    client.db,
    sql`SELECT source_type AS "sourceType", source_id AS "sourceId", date_code AS "dateCode"
        FROM picking_packages WHERE id = ${scanB.packageIds[0]}`
  );
  assert.equal(pkgB!.sourceType, "receiving_invoice_item");
  assert.equal(pkgB!.sourceId, f4702ItemId);
  assert.equal(pkgB!.dateCode, "2607");
  const riiB = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${f4702ItemId}`
  );
  assert.equal(riiB!.pickedQty, 200);
  const boxTxn = await queryGet<{ boxId: string | null; riiId: string | null }>(
    client.db,
    sql`SELECT box_id AS "boxId", receiving_invoice_item_id AS "riiId"
        FROM inventory_transactions WHERE txn_type = 'PICK' AND reference_id = ${itemB} AND qty_type = 'on_hand'`
  );
  assert.equal(boxTxn!.boxId, "BOX-KOA-1");
  assert.equal(boxTxn!.riiId, f4702ItemId);

  // --- removal of an order-level package credits the line back + restores the allocation
  await removeScannedPackage(client.db, { packageId: scanA.packageIds[0], actorId });
  const riiA2 = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${resItem}`
  );
  assert.equal(riiA2!.pickedQty, 0);
  assert.equal((await allocationOf(itemA)).qty, 1000);
  const reverseTxns = await queryAll<{ qtyType: string; qtyDelta: number; riiId: string | null }>(
    client.db,
    sql`SELECT qty_type AS "qtyType", qty_delta AS "qtyDelta", receiving_invoice_item_id AS "riiId"
        FROM inventory_transactions WHERE txn_type = 'PICK' AND txn_reason = 'remove package' AND reference_id = ${itemA}`
  );
  assert.equal(reverseTxns.length, 2);
  const revByType = new Map(reverseTxns.map((t) => [t.qtyType, t]));
  assert.equal(revByType.get("reserved")!.qtyDelta, 600);
  assert.equal(revByType.get("on_hand")!.qtyDelta, 600);
  assert.equal(revByType.get("on_hand")!.riiId, resItem);
});

test("scan from receiving order-level source matches lines by wcl_item_no when part_no differs", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const roId = await receivingOrderIdOf("100002");

  // hermetic world: no competing demands or shelf stock
  await client.db.execute(sql`DELETE FROM picking_orders WHERE order_no IN ('SO-DEMO-0001', 'SO-DEMO-0002')`);
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002'`);

  // the picking item carries the WCL business key while the receiving line
  // stores the supplier part number — the engine matched via wcl_item_no
  const g181ItemId = await receivingItemIdOf(roId, "RK73B1JTTD181G");
  await client.db.execute(
    sql`UPDATE receiving_invoice_items SET ctn_no = NULL, line_qty = 1000, wcl_item_no = 'WCL/181G' WHERE id = ${g181ItemId}`
  );

  const orderId = await insertPickingOrder("SO-2026-0002", "pending");
  const itemId = await insertPickingItem(orderId, "WCL/181G", 600);

  await confirmReceivingArrival(client.db, roId, actorId);
  await allocateAll(client.db);

  const alloc = await allocationOf(itemId);
  assert.equal(alloc.qty, 600);
  assert.equal(alloc.receivingOrderId, roId);

  // previously 409 receiving_source_qty_not_available: the FIFO distribution
  // matched only rii.part_no and found no lines
  const scan = await scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 600 });
  assert.equal(scan.packageIds.length, 1);
  const rii = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${g181ItemId}`
  );
  assert.equal(rii!.pickedQty, 600);

  // removal credits the line back through the same wcl_item_no match
  await removeScannedPackage(client.db, { packageId: scan.packageIds[0], actorId });
  const rii2 = await queryGet<{ pickedQty: number }>(
    client.db,
    sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${g181ItemId}`
  );
  assert.equal(rii2!.pickedQty, 0);
  assert.equal((await allocationOf(itemId)).qty, 600);
});

// Regression (2026-11-23, HK order HK2611-0417): an order-level allocation
// FIFO-consumes several carton lines; removing one of the resulting packages
// used to guess the give-back lines by picked_qty DESC, which under
// interleaved scan/remove churn returned qty to the WRONG carton and left
// phantom picked_qty behind — shrinking that carton's future allocations
// (carton only allocatable 7k instead of 8k). The package now records the
// exact receiving_invoice_item per portion and the reversal restores it 1:1.
test("order-level scan/remove keeps per-carton picked_qty exact across interleaved churn", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const roId = await receivingOrderIdOf("100002");

  // hermetic world: no competing demands or shelf stock
  await client.db.execute(sql`DELETE FROM picking_orders WHERE order_no IN ('SO-DEMO-0001', 'SO-DEMO-0002')`);
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002'`);

  // two ctn-less lines of the same part → one pooled order-level allocation
  const lineA = await receivingItemIdOf(roId, "RK73B1JTTD181G");
  await client.db.execute(
    sql`UPDATE receiving_invoice_items SET ctn_no = NULL, line_qty = 600 WHERE id = ${lineA}`
  );
  const riId = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM receiving_invoices WHERE receiving_order_id = ${roId} LIMIT 1`
  );
  const lineB = randomUUID();
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, wcl_item_no, line_qty, received_qty,
                                             put_away_qty, ctn_no, date_code, org_id, sub_inventory_code,
                                             created_date, last_update_date)
        VALUES (${lineB}, ${riId!.id}, 'RK73B1JTTD181G', 'WCL/RK73B1JTTD181G', 400, 400,
                0, NULL, '2607', 2, 'STORE1', now(), now())`
  );

  const orderId = await insertPickingOrder("SO-2026-0002", "pending");
  const itemId = await insertPickingItem(orderId, "RK73B1JTTD181G", 1000);

  await confirmReceivingArrival(client.db, roId, actorId);
  await allocateAll(client.db);

  // A pooled order-level allocation is one row per FIFO source line — the
  // two ctn-less lines (600 + 400) must both be allocated (the old pooled
  // usable math capped the allocation at the largest single line, 600).
  const allocs = await queryAll<{ qty: number; receivingOrderId: string | null }>(
    client.db,
    sql`SELECT qty, receiving_order_id AS "receivingOrderId" FROM allocations WHERE picking_item_id = ${itemId}`
  );
  assert.equal(allocs.reduce((sum, a) => sum + a.qty, 0), 1000);
  assert.ok(allocs.every((a) => a.receivingOrderId === roId));

  const pickedOf = async (riiId: string) =>
    (await queryGet<{ pickedQty: number }>(
      client.db,
      sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${riiId}`
    ))!.pickedQty;

  // scan 1000 → FIFO portions 600 (lineA) + 400 (lineB), each recording its line
  const scan1 = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 1000,
    partNo: "RK73B1JTTD181G",
  });
  assert.equal(scan1.packageIds.length, 2);
  const pkgs1 = await queryAll<{ id: string; qty: number; riiId: string | null }>(
    client.db,
    sql`SELECT id, qty, receiving_invoice_item_id AS "riiId" FROM picking_packages
        WHERE id IN (${sql.raw(scan1.packageIds.map((id) => `'${id}'`).join(","))}) ORDER BY qty DESC`
  );
  assert.deepEqual(pkgs1, [
    { id: pkgs1[0]!.id, qty: 600, riiId: lineA },
    { id: pkgs1[1]!.id, qty: 400, riiId: lineB },
  ]);
  assert.equal(await pickedOf(lineA), 600);
  assert.equal(await pickedOf(lineB), 400);

  // remove only the 600 package → lineA must give back exactly 600
  await removeScannedPackage(client.db, { packageId: pkgs1[0]!.id, actorId });
  assert.equal(await pickedOf(lineA), 0);
  assert.equal(await pickedOf(lineB), 400);

  // re-scan 400 (aggregate reel path) → FIFO consumes lineA (remaining 600);
  // remove it → the exact reversal restores lineA only.
  const scan2 = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 400,
    partNo: "RK73B1JTTD181G",
  });
  assert.equal(scan2.packageIds.length, 1);
  await removeScannedPackage(client.db, { packageId: scan2.packageIds[0]!, actorId });

  // the old picked_qty-DESC guess distributed the step-3 give-back to the
  // WRONG line (lineB first), ending with lineA stuck at 400 (phantom picked
  // qty that shrank lineA's future allocations)
  assert.equal(await pickedOf(lineA), 0);
  assert.equal(await pickedOf(lineB), 400);
  // allocation bookkeeping: 1000 allocated − 1000 consumed (scan1) + 600
  // restored (undo) − 400 re-consumed (scan2) + 400 restored (undo) = 600
  const allocsFinal = await queryAll<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE picking_item_id = ${itemId} AND qty > 0`
  );
  assert.equal(allocsFinal.reduce((sum, a) => sum + a.qty, 0), 600);
});

// Carton-targeted reel scan (2026-11-23): a carton barcode scan consumes ITS
// carton's allocations, not the part's FIFO — so the planned chips stay in
// sync with the physical carton scanned, and scanning a carton whose
// allocation was consumed elsewhere fails loudly instead of silently
// consuming another carton's allocation.
test("reel scan with ctnNo consumes that carton's allocation exactly", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const roId = await receivingOrderIdOf("100002");

  await client.db.execute(sql`DELETE FROM picking_orders WHERE order_no IN ('SO-DEMO-0001', 'SO-DEMO-0002')`);
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002'`);

  // two box-level lines of the same part: ctn 00021 (600) + 00022 (400)
  const lineA = await receivingItemIdOf(roId, "RK73B1JTTD181G");
  await client.db.execute(
    sql`UPDATE receiving_invoice_items SET ctn_no = '00021', line_qty = 600 WHERE id = ${lineA}`
  );
  const riId = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM receiving_invoices WHERE receiving_order_id = ${roId} LIMIT 1`
  );
  const lineB = randomUUID();
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, wcl_item_no, line_qty, received_qty,
                                             put_away_qty, ctn_no, date_code, org_id, sub_inventory_code,
                                             created_date, last_update_date)
        VALUES (${lineB}, ${riId!.id}, 'RK73B1JTTD181G', 'WCL/RK73B1JTTD181G', 400, 400,
                0, '00022', '2607', 2, 'STORE1', now(), now())`
  );

  const orderId = await insertPickingOrder("SO-2026-0002", "pending");
  const itemId = await insertPickingItem(orderId, "RK73B1JTTD181G", 1000);

  await confirmReceivingArrival(client.db, roId, actorId);
  await allocateAll(client.db);

  const pickedOf = async (riiId: string) =>
    (await queryGet<{ pickedQty: number }>(
      client.db,
      sql`SELECT picked_qty AS "pickedQty" FROM receiving_invoice_items WHERE id = ${riiId}`
    ))!.pickedQty;

  // scanning carton 00022 consumes lineB only — lineA untouched
  const scan = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 400,
    partNo: "RK73B1JTTD181G",
    ctnNo: "00022",
  });
  assert.equal(scan.packageIds.length, 1);
  assert.equal(await pickedOf(lineA), 0);
  assert.equal(await pickedOf(lineB), 400);

  // a carton without remaining allocation fails loudly (the PDA no_match
  // gate mirrors this client-side)
  await catchHttp(
    scanPickingOrderReel(client.db, orderId, {
      actorId,
      qty: 600,
      partNo: "RK73B1JTTD181G",
      ctnNo: "00099",
    })
  );
  // insufficient carton allocation: carton 00022 has nothing left
  const err = await catchHttp(
    scanPickingOrderReel(client.db, orderId, {
      actorId,
      qty: 600,
      partNo: "RK73B1JTTD181G",
      ctnNo: "00022",
    })
  );
  assert.equal(err.status, 409);
});

// Duplicate reel guard is scoped per part (2026-11-23): one carton barcode
// can legitimately commit one reel scan PER PART of the order (a carton
// holding several allocated parts posts the same barcode once per part) —
// only a re-scan of the same part on the same barcode is a double-count.
test("reel duplicate guard: same barcode + different part passes, same part blocked", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  // two different parts, one carton barcode
  const scan1 = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 500,
    partNo: "RK73H1JTTD2202F",
    barcode: "CARTON-1",
  });
  assert.equal(scan1.packageIds.length, 1);
  // same barcode, different part → allowed (carton holds multiple parts)
  const scan2 = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    qty: 300,
    partNo: "RK73B1JTTD181G",
    barcode: "CARTON-1",
  });
  assert.equal(scan2.packageIds.length, 1);
  // same barcode, same part → duplicate
  const err = await catchHttp(
    scanPickingOrderReel(client.db, orderId, {
      actorId,
      qty: 300,
      partNo: "RK73B1JTTD181G",
      barcode: "CARTON-1",
    })
  );
  assert.equal(err.status, 409);
});

// --- report issues --------------------------------------------------------------------------

test("picking order logs: order + item/package rows with actor name, newest first; 404 unknown order", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const item1 = await pickingItemIdOf(orderId, "RK73H1JTTD1002F"); // qty 1000
  const item2 = await pickingItemIdOf(orderId, "RK73H1JTTD2202F"); // qty 500
  const item3 = await pickingItemIdOf(orderId, "RK73B1JTTD181G"); // qty 300

  assert.deepEqual(await listPickingOrderLogs(client.db, orderId), []);

  // full flow: scan all items in full → explicit finish → pack one package
  // (work lock + box + pack scan credit).
  const p1 = (
    await scanPickingItem(client.db, item1, { actorId, allocationId: (await allocationOf(item1)).id, qty: 1000 })
  ).packageIds[0]!;
  await scanPickingItem(client.db, item2, { actorId, allocationId: (await allocationOf(item2)).id, qty: 500 });
  await scanPickingItem(client.db, item3, { actorId, allocationId: (await allocationOf(item3)).id, qty: 300 });
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  await acquireWorkLock(client.db, { orderId, actorId, openStatuses: ["picking_finished"] });
  const { id: boxId } = await createPackBox(client.db, { orderId, actorId });
  await scanPack(client.db, {
    orderId,
    raw: "RAW-PACK-1",
    boxId,
    identity: { parsed: { itemId: "RK73H1JTTD1002F", qty: 1000 } },
    actorId,
  });

  // logs can share a millisecond — make the order deterministic
  await client.db.execute(
    sql`UPDATE transaction_logs SET created_date = created_date - interval '1 minute' WHERE to_state <> 'verified'`
  );

  const logs = await listPickingOrderLogs(client.db, orderId);
  assert.ok(logs.length >= 5);
  for (const l of logs) {
    assert.equal(l.actorId, actorId);
    assert.equal(l.actorName, "Demo Operator");
  }

  // newest first: the package pack credit is the latest entry
  assert.equal(logs[0]!.entityType, "picking_package");
  assert.equal(logs[0]!.entityId, p1);
  assert.equal(logs[0]!.fromState, "unverified");
  assert.equal(logs[0]!.toState, "verified");
  assert.equal((logs[0]!.metadata as { box: string }).box, boxId);

  const byType = new Map<string, string[]>();
  for (const l of logs) byType.set(l.entityType, [...(byType.get(l.entityType) ?? []), l.entityId]);
  assert.ok(byType.get("picking_order")!.includes(orderId));
  assert.deepEqual(new Set(byType.get("picking_item")), new Set([item1, item2, item3]));
  assert.deepEqual(byType.get("picking_package"), [p1]);

  // item transitions carry partNo in metadata
  const scanned1 = logs.find((l) => l.entityType === "picking_item" && l.entityId === item1 && l.toState === "scanned");
  assert.equal(scanned1!.metadata.partNo, "RK73H1JTTD1002F");
  const scanned3 = logs.find((l) => l.entityType === "picking_item" && l.entityId === item3 && l.toState === "scanned");
  assert.equal(scanned3!.metadata.partNo, "RK73B1JTTD181G");

  // paged variant: { rows, total } with LIMIT/OFFSET over the same WHERE
  const page1 = await listPickingOrderLogs(client.db, orderId, { page: 1, pageSize: 2 });
  assert.ok(!Array.isArray(page1));
  assert.equal(page1.total, logs.length);
  assert.equal(page1.rows.length, 2);
  assert.deepEqual(
    page1.rows.map((l) => l.id),
    logs.slice(0, 2).map((l) => l.id)
  );

  // q searches metadata::text — the partNo shows up in the item's scanned rows
  const byPart = await listPickingOrderLogs(client.db, orderId, { page: 1, q: "RK73B1JTTD181G" });
  assert.ok(!Array.isArray(byPart));
  assert.equal(byPart.total, 1);
  assert.deepEqual(byPart.rows.map((l) => l.toState), ["scanned"]);

  const missing = await catchHttp(listPickingOrderLogs(client.db, randomUUID()));
  assert.equal(missing.status, 404);
  assert.equal(missing.message, "picking_order_not_found");
});

test("report-issues: reported/skipped, issue fields + log; validations", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const finishedId = await insertPickingOrder("SO-DONE", "picking_finished");

  // validations first (all roll back)
  const noOrders = await catchHttp(reportPickingOrderIssues(client.db, { actorId, entries: [] }));
  assert.equal(noOrders.status, 400);
  assert.equal(noOrders.message, "no_orders_selected");

  const badReason = await catchHttp(
    reportPickingOrderIssues(client.db, {
      actorId,
      entries: [{ pickingOrderId: orderId, reason: "bogus" as never }],
    })
  );
  assert.equal(badReason.status, 400);
  assert.equal(badReason.message, "unhandled_issue_reason");

  const noQty = await catchHttp(
    reportPickingOrderIssues(client.db, { actorId, entries: [{ pickingOrderId: orderId, reason: "insufficient_stock" }] })
  );
  assert.equal(noQty.status, 400);
  assert.equal(noQty.message, "actual_quantity_required");

  const fullQty = await catchHttp(
    reportPickingOrderIssues(client.db, {
      actorId,
      entries: [{ pickingOrderId: orderId, reason: "insufficient_stock", qty: 1800 }], // = totalQty
    })
  );
  assert.equal(fullQty.status, 400);
  assert.equal(fullQty.message, "actual_qty_must_be_less_than_requested");

  const noPackSize = await catchHttp(
    reportPickingOrderIssues(client.db, { actorId, entries: [{ pickingOrderId: orderId, reason: "cannot_divide" }] })
  );
  assert.equal(noPackSize.status, 400);
  assert.equal(noPackSize.message, "pack_size_required");

  const mergeSingle = await catchHttp(
    reportPickingOrderIssues(client.db, { actorId, entries: [{ pickingOrderId: orderId, reason: "merge" }] })
  );
  assert.equal(mergeSingle.status, 400);
  assert.equal(mergeSingle.message, "select_at_least_two_orders_to_merge");

  const unknownId = randomUUID();
  const noneReportable = await catchHttp(
    reportPickingOrderIssues(client.db, { actorId, entries: [{ pickingOrderId: unknownId, reason: "other" }] })
  );
  assert.equal(noneReportable.status, 400);
  assert.equal(noneReportable.message, "no_reportable_orders_selected");

  // happy path: one reported, unknown + finished skipped
  const result = await reportPickingOrderIssues(client.db, {
    actorId,
    entries: [
      { pickingOrderId: orderId, reason: "insufficient_stock", qty: 500, note: "only 500 on shelf", remark: "partial ship" },
      { pickingOrderId: unknownId, reason: "other" },
      { pickingOrderId: finishedId, reason: "other" },
    ],
  });
  assert.deepEqual(result, { reported: [orderId], skipped: [unknownId, finishedId] });

  const order = await queryGet<{
    status: string;
    issueReason: string | null;
    issueQty: number | null;
    issuePackSize: number | null;
    issueNote: string | null;
    issueRemark: string | null;
    issueReportedBy: string | null;
    issueReportedAt: Date | null;
  }>(
    client.db,
    sql`SELECT status, issue_reason AS "issueReason", issue_qty AS "issueQty",
               issue_pack_size AS "issuePackSize", issue_note AS "issueNote", issue_remark AS "issueRemark",
               issue_reported_by AS "issueReportedBy", issue_reported_at AS "issueReportedAt"
        FROM picking_orders WHERE id = ${orderId}`
  );
  assert.equal(order!.status, "issue");
  assert.equal(order!.issueReason, "insufficient_stock");
  assert.equal(order!.issueQty, 500);
  assert.equal(order!.issuePackSize, null);
  assert.equal(order!.issueNote, "only 500 on shelf");
  assert.equal(order!.issueRemark, "partial ship");
  assert.equal(order!.issueReportedBy, actorId);
  assert.ok(order!.issueReportedAt);

  const log = await queryGet<{ fromState: string; toState: string; metadata: { reason: string; qty: number } }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", metadata
        FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND to_state = 'issue'`
  );
  assert.equal(log!.fromState, "pending");
  assert.equal(log!.metadata.reason, "insufficient_stock");
  assert.equal(log!.metadata.qty, 500);
});

test("resolve-issue: report → resolve → pending, issue fields cleared, log; allocation restored", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  // keep the demo world hermetic: drop the other seeded picking order so the
  // demand counts below only reflect this order
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${orderId}`);
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  assert.ok((await itemStateOf(itemId)).allocatedQty > 0);

  // report → the order is no longer an allocation demand
  await reportPickingOrderIssues(client.db, {
    actorId,
    entries: [{ pickingOrderId: orderId, reason: "other", note: "label unreadable" }],
  });
  const whileIssue = await allocateAll(client.db);
  assert.equal(whileIssue.demands, 0);

  // resolve → back to pending with every issue field cleared
  const resolved = await resolvePickingOrderIssue(client.db, {
    orderId,
    actorId,
    resolutionNote: " label re-printed ",
  });
  assert.deepEqual(resolved, { id: orderId, orderNo: "SO-DEMO-0001", status: "pending" });

  const order = await queryGet<{
    status: string;
    issueReason: string | null;
    issueQty: number | null;
    issuePackSize: number | null;
    issueNote: string | null;
    issueRemark: string | null;
    issueReportedBy: string | null;
    issueReportedAt: Date | null;
  }>(
    client.db,
    sql`SELECT status, issue_reason AS "issueReason", issue_qty AS "issueQty",
               issue_pack_size AS "issuePackSize", issue_note AS "issueNote", issue_remark AS "issueRemark",
               issue_reported_by AS "issueReportedBy", issue_reported_at AS "issueReportedAt"
        FROM picking_orders WHERE id = ${orderId}`
  );
  assert.deepEqual(order, {
    status: "pending",
    issueReason: null,
    issueQty: null,
    issuePackSize: null,
    issueNote: null,
    issueRemark: null,
    issueReportedBy: null,
    issueReportedAt: null,
  });

  // transition log: issue → pending with the old reason + resolution note
  const log = await queryGet<{
    fromState: string;
    toState: string;
    actorId: string;
    metadata: { reason: string; resolutionNote: string };
  }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", actor_id AS "actorId", metadata
        FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND to_state = 'pending'`
  );
  assert.equal(log!.fromState, "issue");
  assert.equal(log!.actorId, actorId);
  assert.deepEqual(log!.metadata, { reason: "other", resolutionNote: "label re-printed" });

  // SSE event for open pages
  const evt = await queryGet<{ type: string; topics: string[] }>(
    client.db,
    sql`SELECT type, topics FROM app_events WHERE type = 'picking_order.updated' AND data->>'id' = ${orderId}`
  );
  assert.deepEqual(evt!.topics, ["/picking-orders"]);

  // participates in allocation again on the next recompute (routes no longer
  // run it automatically — allocation is manual-only)
  const afterResolve = await allocateAll(client.db);
  assert.equal(afterResolve.demands, 3);
  assert.ok((await itemStateOf(itemId)).allocatedQty > 0);

  // error paths
  const noIssue = await catchHttp(resolvePickingOrderIssue(client.db, { orderId, actorId }));
  assert.equal(noIssue.status, 409);
  assert.equal(noIssue.message, "picking_order_no_open_issue");

  const missing = await catchHttp(resolvePickingOrderIssue(client.db, { orderId: randomUUID(), actorId }));
  assert.equal(missing.status, 404);
  assert.equal(missing.message, "picking_order_not_found");
});

// --- page work lock + priority reorder (2026-07-23 design) -------------------

test("finish: explicit finish + guards (unfinished, empty, already finished)", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();

  const unfinished = await catchHttp(finishPickingOrder(client.db, { pickingOrderId: orderId, actorId }));
  assert.equal(unfinished.status, 409);
  assert.equal(unfinished.message, "not_all_items_fully_boxed");

  const emptyOrderId = await insertPickingOrder("SO-EMPTY", "pending");
  const noItems = await catchHttp(finishPickingOrder(client.db, { pickingOrderId: emptyOrderId, actorId }));
  assert.equal(noItems.status, 409);
  assert.equal(noItems.message, "no_items_to_pick");

  // finish the seeded order fully by hand: scan all parts (boxing is NOT
  // required — packages stay unboxed until the pack stage), then finish.
  const item1 = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const item2 = await pickingItemIdOf(orderId, "RK73H1JTTD2202F");
  const item3 = await pickingItemIdOf(orderId, "RK73B1JTTD181G");
  await scanPickingItem(client.db, item1, { actorId, allocationId: (await allocationOf(item1)).id, qty: 1000 });
  await scanPickingItem(client.db, item2, { actorId, allocationId: (await allocationOf(item2)).id, qty: 500 });
  await scanPickingItem(client.db, item3, { actorId, allocationId: (await allocationOf(item3)).id, qty: 300 });
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });

  const already = await catchHttp(finishPickingOrder(client.db, { pickingOrderId: orderId, actorId }));
  assert.equal(already.status, 409);
  assert.equal(already.message, "picking_order_already_finished");

  const scanFinished = await catchHttp(
    scanPickingItem(client.db, item1, { actorId, allocationId: (await allocationOf(item1)).id, qty: 1 })
  );
  assert.equal(scanFinished.status, 409);
  assert.equal(scanFinished.message, "picking_order_already_finished");
});

test("work lock: acquire, same-user refresh, 409 other user, release, expired re-acquire", async () => {
  await reseed(client);
  const orderId = await pickingOrderIdOf("SO-DEMO-0001");
  const operator = await actorIdOf("operator");
  const admin = await actorIdOf("admin");

  const lock = await acquireWorkLock(client.db, { orderId, actorId: operator });
  assert.equal(lock.workingBy, operator);

  // same-user refresh is idempotent
  const again = await acquireWorkLock(client.db, { orderId, actorId: operator });
  assert.equal(again.workingBy, operator);

  // another user → 409 lock_held with holder info in the JSON body
  const err = await catchHttp(acquireWorkLock(client.db, { orderId, actorId: admin }));
  assert.equal(err.status, 409);
  const body = (await err.res!.json()) as { error: string; holderId: string };
  assert.equal(body.error, "lock_held");
  assert.equal(body.holderId, operator);

  // non-holder release is a silent no-op
  await releaseWorkLock(client.db, { orderId, actorId: admin });
  const stillHeld = await catchHttp(acquireWorkLock(client.db, { orderId, actorId: admin }));
  assert.equal(stillHeld.status, 409);

  // holder release clears the lock
  await releaseWorkLock(client.db, { orderId, actorId: operator });
  const reacquired = await acquireWorkLock(client.db, { orderId, actorId: admin });
  assert.equal(reacquired.workingBy, admin);

  // an expired lock (> 10 min) can be taken by anyone
  await client.db.execute(
    sql`UPDATE picking_orders SET working_at = now() - interval '20 minutes' WHERE id = ${orderId}`
  );
  const taken = await acquireWorkLock(client.db, { orderId, actorId: operator });
  assert.equal(taken.workingBy, operator);
});

// --- concurrent acquire (audit 2026-11-03 #9) ---------------------------------

test("work lock: concurrent acquires — exactly one device wins", async () => {
  await reseed(client);
  const orderId = await pickingOrderIdOf("SO-DEMO-0001");
  const operator = await actorIdOf("operator");
  const admin = await actorIdOf("admin");
  const [resA, resB] = await Promise.allSettled([
    acquireWorkLock(client.db, { orderId, actorId: operator }),
    acquireWorkLock(client.db, { orderId, actorId: admin }),
  ]);
  const ok = [resA, resB].filter((r) => r.status === "fulfilled");
  const failed = [resA, resB].filter((r) => r.status === "rejected");
  assert.equal(ok.length, 1, "both devices must not think they own the order");
  assert.equal(failed.length, 1);
  const err = (failed[0] as PromiseRejectedResult).reason as HTTPException;
  assert.equal(err.status, 409);

  const holder = await queryGet<{ by: string }>(
    client.db,
    sql`SELECT working_by AS "by" FROM picking_orders WHERE id = ${orderId}`
  );
  const winnerId = (ok[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireWorkLock>>>).value.workingBy;
  assert.equal(holder!.by, winnerId);
});

test("work lock: finished order cannot be locked", async () => {
  await reseed(client);
  const orderId = await insertPickingOrder("SO-LOCK-FIN", "picking_finished");
  const err = await catchHttp(acquireWorkLock(client.db, { orderId, actorId: await actorIdOf() }));
  assert.equal(err.status, 409);
});

test("work lock: finishing the order clears the lock", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-LOCK-FINISH", "picking");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 5);
  await acquireWorkLock(client.db, { orderId, actorId });
  await client.db.execute(
    sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${itemId}, 'RK73H1JTTD1002F', ${orderId}, 'inventory_lot', 'test-lot', 5, now(), now())`
  );

  const result = await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  assert.deepEqual(result, { id: orderId, status: "picking_finished", labelPrintingPending: false, labelingPending: false });
  const row = await queryGet<{ w: string | null }>(
    client.db,
    sql`SELECT working_by AS w FROM picking_orders WHERE id = ${orderId}`
  );
  assert.equal(row!.w, null);
});

test("reorder: rewrites priority_seq, emits event, list follows, rejects bad ids", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const a = await pickingOrderIdOf("SO-DEMO-0001");
  const b = await insertPickingOrder("SO-REORDER-B", "pending");
  const cOrder = await insertPickingOrder("SO-REORDER-C", "pending");

  const res = await reorderPickingOrders(client.db, { actorId, orderIds: [cOrder, a, b] });
  assert.equal(res.reordered, 3);
  const seqOf = async (id: string) =>
    Number((await queryGet<{ seq: number }>(client.db, sql`SELECT priority_seq AS seq FROM picking_orders WHERE id = ${id}`))!.seq);
  assert.equal(await seqOf(cOrder), 1);
  assert.equal(await seqOf(a), 2);
  assert.equal(await seqOf(b), 3);

  const ev = await queryGet<{ type: string }>(
    client.db,
    sql`SELECT type FROM app_events WHERE type = 'picking.reordered' ORDER BY id DESC LIMIT 1`
  );
  assert.ok(ev);

  const list = await listPickingOrders(client.db);
  const wanted = list.rows.map((o) => o.id).filter((id) => [cOrder, a, b].includes(id));
  assert.deepEqual(wanted, [cOrder, a, b]);

  const fin = await insertPickingOrder("SO-REORDER-FIN", "picking_finished");
  const err = await catchHttp(reorderPickingOrders(client.db, { actorId, orderIds: [a, fin] }));
  assert.equal(err.status, 400);
  assert.match(err.message, /invalid_order_ids/);
});

// --- admin audit logs (2026-07-27 design) --------------------------------------



// --- whole-box exact-match claim ------------------------------------------------

interface ClaimWorld {
  actorId: string;
  boxId: string;
  lotIds: string[];
  orderId: string;
}

/** Controlled world: one shelf box (500 × RK73H1JTTD1002F + 300 ×
 *  RK73H1JTTD2202F, sourced from receiving lines carrying carton metadata in
 *  additional_data) and a pending order with exactly that demand. */
async function seedClaimWorld(): Promise<ClaimWorld> {
  await reseed(client);
  const actorId = await actorIdOf();
  const boxId = "BOX-H-TEST-CLAIM-1";
  await client.db.execute(
    sql`INSERT INTO shelf_boxes (id, shelf_code, org_id, sub_inventory_code, status, created_date, last_update_date)
        VALUES (${boxId}, 'A0101', 2, 'STORE1', 'closed', now(), now())`
  );
  const roId = randomUUID();
  const riId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO receiving_orders (id, batch_no, org_id, status, created_date, last_update_date)
        VALUES (${roId}, 'TEST-CLAIM-BATCH', 2, 'clear', now(), now())`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices (id, receiving_order_id, invoice_no, org_id, created_date, last_update_date)
        VALUES (${riId}, ${roId}, 'INV-CLAIM-1', 2, now(), now())`
  );
  const lines: { partNo: string; ad: string }[] = [
    { partNo: "RK73H1JTTD1002F", ad: JSON.stringify({ boxSize: "33 X 24 X 18", netWeight: 1200, grossWeight: 1500, weightUnit: "g" }) },
    { partNo: "RK73H1JTTD2202F", ad: JSON.stringify({ netWeight: 0.8, grossWeight: 1.1 }) },
  ];
  const lotIds: string[] = [];
  const qtys = [500, 300];
  for (let i = 0; i < lines.length; i++) {
    const riiId = randomUUID();
    const lotId = randomUUID();
    lotIds.push(lotId);
    await client.db.execute(
      sql`INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, line_qty, received_qty, put_away_qty,
                                               org_id, sub_inventory_code, additional_data, created_date, last_update_date)
          VALUES (${riiId}, ${riId}, ${lines[i]!.partNo}, ${qtys[i]}, ${qtys[i]}, ${qtys[i]}, 2, 'STORE1',
                  ${lines[i]!.ad}::jsonb, now(), now())`
    );
    await client.db.execute(
      sql`INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty,
                                     created_date, last_update_date)
          VALUES (${lotId}, ${lines[i]!.partNo}, 'A0101', ${boxId}, 2, 'STORE1', ${qtys[i]}, now(), now())`
    );
    await client.db.execute(
      sql`INSERT INTO inventory_lot_sources (id, inventory_lot_id, receiving_invoice_item_id, qty, created_date, last_update_date)
          VALUES (${randomUUID()}, ${lotId}, ${riiId}, ${qtys[i]}, now(), now())`
    );
  }
  const orderId = await insertPickingOrder("SO-TEST-CLAIM", "pending");
  await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  await insertPickingItem(orderId, "RK73H1JTTD2202F", 300);
  return { actorId, boxId, lotIds, orderId };
}






// --- scan-into-box (cross-order packing) ------------------------------------------


// --- label barcode record ---------------------------------------------------


// --- scanned part identity (2026-10-05 measuring scan-truth) -------------------


// --- pickingShelfScan flow-config modes --------------------------------------
// (spec 2026-10-02-picking-shelf-scan-config-design.md)

test("scan shelf-scan mode off: shelfCode/boxId fields are ignored", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);
  _setPickingShelfScanForTests("off");
  try {
    const { packageIds } = await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 100,
      shelfCode: "NOPE-01",
      boxId: "BOX-NOPE",
    });
    const pkg = await queryGet<{ sourceId: string }>(
      client.db,
      sql`SELECT source_id AS "sourceId" FROM picking_packages WHERE id = ${packageIds[0]}`
    );
    assert.equal(pkg!.sourceId, alloc.inventoryLotId);
  } finally {
    _setPickingShelfScanForTests("off");
  }
});

test("scan shelf-scan mode require-match: required, resolves the scanned lot like require-any", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);
  // A second lot for the same part at a different shelf (the physical pick).
  const otherLotId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, total_qty, allocated_qty, created_date, last_update_date)
        VALUES (${otherLotId}, 'RK73H1JTTD1002F', 'RK73H1JTTD1002F', '2601', 'L2601X', 'JP', 'JP', 'A0102', 2, 'STORE1', 300, 0, now(), now())`
  );
  _setPickingShelfScanForTests("require-match");
  try {
    const missing = await catchHttp(scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 100 }));
    assert.equal(missing.status, 409);
    assert.equal(missing.message, "shelf_scan_required");

    // no allocation-shelf comparison anymore: a part with no stock on the
    // scanned shelf → 409 (the client pre-checks; this is the safety net)
    const noStock = await catchHttp(
      scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 100, shelfCode: "A0103" })
    );
    assert.equal(noStock.status, 409);
    assert.equal(noStock.message, "no_stock_at_location");

    // scanned shelf == the allocation's lot location → unchanged behavior
    await scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 100, shelfCode: "A0101" });
    const lot = await queryGet<{ totalQty: number }>(
      client.db,
      sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${alloc.inventoryLotId}`
    );
    assert.equal(lot!.totalQty, 900);
    assert.equal((await allocationOf(itemId)).qty, 900);

    // scanned shelf elsewhere → deducted there, exactly like require-any
    const { packageIds } = await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 200,
      shelfCode: "A0102",
    });
    const pkg = await queryGet<{ sourceId: string }>(
      client.db,
      sql`SELECT source_id AS "sourceId" FROM picking_packages WHERE id = ${packageIds[0]}`
    );
    assert.equal(pkg!.sourceId, otherLotId);
    const otherLot = await queryGet<{ totalQty: number }>(
      client.db,
      sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${otherLotId}`
    );
    assert.equal(otherLot!.totalQty, 100);
    assert.equal((await allocationOf(itemId)).qty, 700);
  } finally {
    _setPickingShelfScanForTests("off");
  }
});

test("getPickingShelfStock: stock of a part at a shelf/box with org scoping", async () => {
  await reseed(client);
  await seededOrderAllocated();
  // the seeded lot: RK73H1JTTD1002F ×1000 at A0101 / BOX-H-20260701-0001 (org 2 / STORE1)
  const byShelf = await getPickingShelfStock(client.db, { partNo: "RK73H1JTTD1002F", shelfCode: "A0101" });
  assert.equal(byShelf.qty, 1000);
  const byBox = await getPickingShelfStock(client.db, { wclItemNo: "RK73H1JTTD1002F", boxId: "BOX-H-20260701-0001" });
  assert.equal(byBox.qty, 1000);
  // scoped to the order's org/sub-inventory
  const scoped = await getPickingShelfStock(client.db, {
    partNo: "RK73H1JTTD1002F",
    shelfCode: "A0101",
    orgId: 2,
    subInventoryCode: "STORE1",
  });
  assert.equal(scoped.qty, 1000);
  // wrong location / wrong part / wrong org scope → 0
  assert.equal((await getPickingShelfStock(client.db, { partNo: "RK73H1JTTD1002F", shelfCode: "A0103" })).qty, 0);
  assert.equal((await getPickingShelfStock(client.db, { partNo: "NOPE-1", shelfCode: "A0101" })).qty, 0);
  assert.equal((await getPickingShelfStock(client.db, { partNo: "RK73H1JTTD1002F", shelfCode: "A0101", orgId: 99 })).qty, 0);
  // guards: no part / no location → 400
  const noPart = await catchHttp(getPickingShelfStock(client.db, { shelfCode: "A0101" }));
  assert.equal(noPart.status, 400);
  const noLocation = await catchHttp(getPickingShelfStock(client.db, { partNo: "RK73H1JTTD1002F" }));
  assert.equal(noLocation.status, 400);
  assert.equal(noLocation.message, "shelf_scan_required");
});

test("getPickingShelfStock: unwraps the TE AMP(...)/TE-AMP(...) wrapper on both sides", async () => {
  await reseed(client);
  await seededOrderAllocated();
  // Real-world TE rows (see parts master): the bare label PN is wrapped in
  // the parts master — part_no 'AMP(170213-1)', wcl_item_no 'TE-AMP(170213-1)'.
  await client.db.execute(
    sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, total_qty, allocated_qty, created_date, last_update_date)
        VALUES (${randomUUID()}, 'AMP(170213-1)', 'TE-AMP(170213-1)', '3826', ' ', 'CN', '', 'A0101', 2, 'STORE1', 30000, 0, now(), now())`
  );
  // the bare scanned PN (what the label carries) must find the wrapped lot
  assert.equal((await getPickingShelfStock(client.db, { partNo: "170213-1", shelfCode: "A0101" })).qty, 30000);
  assert.equal((await getPickingShelfStock(client.db, { wclItemNo: "170213-1", shelfCode: "A0101" })).qty, 30000);
  // wrapped keys still match (literal path), whitespace-insensitive unwrap too
  assert.equal((await getPickingShelfStock(client.db, { partNo: "TE-AMP(170213-1)", shelfCode: "A0101" })).qty, 30000);
  assert.equal((await getPickingShelfStock(client.db, { partNo: "AMP(170213-1)", shelfCode: "A0101" })).qty, 30000);
  assert.equal((await getPickingShelfStock(client.db, { partNo: "TE-AMP( 170213-1 )", shelfCode: "A0101" })).qty, 30000);
  // org scope still applies
  assert.equal((await getPickingShelfStock(client.db, { partNo: "170213-1", shelfCode: "A0101", orgId: 99 })).qty, 0);
  assert.equal((await getPickingShelfStock(client.db, { partNo: "170213-1", shelfCode: "A0102" })).qty, 0);
});


test("transfer (tn) item: shelf probe + scanned-shelf resolution use the from_subinventory source scope", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);
  // Make it a transfer order: the order's pair is the DESTINATION (no stock
  // there); the seeded lot ×1000 sits at A0101 in the from_subinventory's org.
  await client.db.execute(sql`UPDATE picking_orders SET org_id = 14, sub_inventory_code = 'GZSZ' WHERE id = ${orderId}`);
  await client.db.execute(
    sql`UPDATE picking_items SET additional_data = '{"from_subinventory":"STORE1","to_subinventory":"GZSZ","order_no":"319-DEMO"}'::jsonb WHERE id = ${itemId}`
  );
  // A second lot at another shelf in the from location (the physical pick).
  const otherLotId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, total_qty, allocated_qty, created_date, last_update_date)
        VALUES (${otherLotId}, 'RK73H1JTTD1002F', 'RK73H1JTTD1002F', '2601', 'L2601X', 'JP', 'JP', 'A0102', 2, 'STORE1', 300, 0, now(), now())`
  );
  _setPickingFromSubinventoryOrgsForTests([{ orgId: 2, fromSubinventories: ["STORE1"] }]);
  _setReceivingSubInventoryRulesForTests([]);
  try {
    // Destination-scoped probe (the legacy client scope) sees no stock…
    assert.equal(
      (await getPickingShelfStock(client.db, { partNo: "RK73H1JTTD1002F", shelfCode: "A0101", orgId: 14, subInventoryCode: "GZSZ" })).qty,
      0
    );
    // …but the order-scoped probe converts to the from location and finds it.
    assert.equal((await getPickingShelfStock(client.db, { partNo: "RK73H1JTTD1002F", shelfCode: "A0101", orderId })).qty, 1000);
    assert.equal((await getPickingShelfStock(client.db, { partNo: "RK73H1JTTD1002F", shelfCode: "A0102", orderId })).qty, 300);

    // Confirm-time resolution deducts the scanned shelf's lot in the from
    // location instead of 409 no_stock_at_location.
    _setPickingShelfScanForTests("require-match");
    const { packageIds } = await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 200,
      shelfCode: "A0102",
    });
    const pkg = await queryGet<{ sourceId: string }>(
      client.db,
      sql`SELECT source_id AS "sourceId" FROM picking_packages WHERE id = ${packageIds[0]}`
    );
    assert.equal(pkg!.sourceId, otherLotId);
    const otherLot = await queryGet<{ totalQty: number }>(
      client.db,
      sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${otherLotId}`
    );
    assert.equal(otherLot!.totalQty, 100);

    // A shelf with no stock anywhere still 409s (the conversion does not leak).
    const noStock = await catchHttp(
      scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 100, shelfCode: "A0103" })
    );
    assert.equal(noStock.status, 409);
    assert.equal(noStock.message, "no_stock_at_location");
  } finally {
    _setPickingFromSubinventoryOrgsForTests([]);
    _setReceivingSubInventoryRulesForTests([]);
    _setPickingShelfScanForTests("off");
  }
});

test("scan shelf-scan mode require-any: deducts the scanned shelf's lot; 409s", async () => {
  await reseed(client);
  const { orderId, actorId } = await seededOrderAllocated();
  const itemId = await pickingItemIdOf(orderId, "RK73H1JTTD1002F");
  const alloc = await allocationOf(itemId);
  // A second lot for the same part at a different shelf (the physical pick).
  const otherLotId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, total_qty, allocated_qty, created_date, last_update_date)
        VALUES (${otherLotId}, 'RK73H1JTTD1002F', 'RK73H1JTTD1002F', '2601', 'L2601X', 'JP', 'JP', 'A0102', 2, 'STORE1', 300, 0, now(), now())`
  );
  _setPickingShelfScanForTests("require-any");
  try {
    const missing = await catchHttp(scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 100 }));
    assert.equal(missing.status, 409);
    assert.equal(missing.message, "shelf_scan_required");

    // scanned shelf has no lot for the part → 409
    const empty = await catchHttp(
      scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 100, shelfCode: "A0103" })
    );
    assert.equal(empty.status, 409);
    assert.equal(empty.message, "no_stock_at_location");

    // scanned shelf's lot is too small → 409
    const tooSmall = await catchHttp(
      scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 400, shelfCode: "A0102" })
    );
    assert.equal(tooSmall.status, 409);
    assert.equal(tooSmall.message, "no_stock_at_location");

    // scanned shelf == the allocation's lot location → unchanged behavior
    await scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 100, shelfCode: "A0101" });
    assert.equal((await allocationOf(itemId)).qty, 900);

    // scanned shelf elsewhere → stock deducted from the scanned shelf's lot,
    // package source + PICK ledger point at it, original allocation reduced
    const { packageIds } = await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 200,
      shelfCode: "A0102",
    });
    const pkg = await queryGet<{ sourceType: string; sourceId: string; dateCode: string | null; lotCode: string | null }>(
      client.db,
      sql`SELECT source_type AS "sourceType", source_id AS "sourceId",
                 date_code AS "dateCode", lot_code AS "lotCode"
          FROM picking_packages WHERE id = ${packageIds[0]}`
    );
    assert.equal(pkg!.sourceType, "inventory_lot");
    assert.equal(pkg!.sourceId, otherLotId);
    assert.equal(pkg!.dateCode, "2601");
    assert.equal(pkg!.lotCode, "L2601X");
    const otherLot = await queryGet<{ totalQty: number }>(
      client.db,
      sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${otherLotId}`
    );
    assert.equal(otherLot!.totalQty, 100);
    const txns = await queryAll<{ qtyType: string; qtyDelta: number; lotId: string | null; shelfCode: string | null }>(
      client.db,
      sql`SELECT qty_type AS "qtyType", qty_delta AS "qtyDelta", inventory_lot_id AS "lotId", shelf_code AS "shelfCode"
          FROM inventory_transactions WHERE txn_type = 'PICK' AND inventory_lot_id = ${otherLotId}`
    );
    assert.equal(txns.length, 2);
    for (const t of txns) {
      assert.equal(t.qtyDelta, -200);
      assert.equal(t.shelfCode, "A0102");
    }
    // original allocation reduced; its lot untouched by this scan
    assert.equal((await allocationOf(itemId)).qty, 700);
    const origLot = await queryGet<{ totalQty: number; allocatedQty: number }>(
      client.db,
      sql`SELECT total_qty AS "totalQty", allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = ${alloc.inventoryLotId}`
    );
    assert.equal(origLot!.totalQty, 900); // only the A0101 scan above
    assert.equal(origLot!.allocatedQty, 700);

    // label batch fields vs the candidate lot: the scanned date code must not
    // be NEWER than the lot's (equal-or-earlier passes; unparseable codes
    // skip), and the label's lot code must match unless the lot's own
    // lot_code is empty — the scanned label code arrives in the label format
    // ("0126" = wk01/2026) and is canonicalized ("2601") before the compare
    const newerDate = await catchHttp(
      scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 50, shelfCode: "A0102", dateCode: "0226" })
    );
    assert.equal(newerDate.status, 409);
    assert.equal(newerDate.message, "no_stock_at_location");
    // unparseable scanned date code → check skipped
    await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 10,
      shelfCode: "A0102",
      dateCode: "9999",
    });
    // earlier scanned date code (canonical "2553" < lot "2601") → passes
    await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 10,
      shelfCode: "A0102",
      dateCode: "5325",
    });
    // lot_code mismatch still 409s when the lot carries one
    const lotMiss = await catchHttp(
      scanPickingItem(client.db, itemId, { actorId, allocationId: alloc.id, qty: 10, shelfCode: "A0102", lotCode: "LOTHER" })
    );
    assert.equal(lotMiss.status, 409);
    assert.equal(lotMiss.message, "no_stock_at_location");
    await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 50,
      shelfCode: "A0102",
      dateCode: "0126",
      lotCode: "L2601X",
    });
    assert.equal((await allocationOf(itemId)).qty, 630);

    // a lot whose synced lot_code is blank (upstream writes whitespace-only
    // codes) never rejects the label's lot code
    const blankLotId = randomUUID();
    await client.db.execute(
      sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, total_qty, allocated_qty, created_date, last_update_date)
          VALUES (${blankLotId}, 'RK73H1JTTD1002F', 'RK73H1JTTD1002F', '2602', ' ', 'JP', 'JP', 'A0104', 2, 'STORE1', 300, 0, now(), now())`
    );
    await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc.id,
      qty: 25,
      shelfCode: "A0104",
      lotCode: "ANY-LABEL-LOT",
    });
    const originalAfterBlank = await queryGet<{ qty: number }>(
      client.db,
      sql`SELECT qty FROM allocations WHERE id = ${alloc.id}`
    );
    assert.equal(originalAfterBlank!.qty, 605);
    const blankAllocation = await queryGet<{ qty: number }>(
      client.db,
      sql`SELECT qty FROM allocations WHERE picking_item_id = ${itemId} AND inventory_lot_id = ${blankLotId}`
    );
    assert.equal(blankAllocation!.qty, 25);
  } finally {
    _setPickingShelfScanForTests("off");
  }
});

// --- date-code targeting (spec 2026-12-03-picking-scan-datecode-targeting-design.md) ---

/** One shelf lot for the demo part with a fixed canonical date code. */
async function insertTargetingLot(
  dateCode: string,
  lotCode: string,
  totalQty: number,
  shelfCode = "A0101"
): Promise<string> {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, total_qty, allocated_qty, created_date, last_update_date)
        VALUES (${id}, 'RK73H1JTTD1002F', 'RK73H1JTTD1002F', ${dateCode}, ${lotCode}, 'JP', 'JP', ${shelfCode}, 2, 'STORE1', ${totalQty}, 0, now(), now())`
  );
  return id;
}

async function insertAllocation(pickingItemId: string, inventoryLotId: string, qty: number): Promise<string> {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, qty, inventory_lot_id, created_date, last_update_date)
        VALUES (${id}, ${pickingItemId}, ${qty}, ${inventoryLotId}, now(), now())`
  );
  return id;
}

async function lotQtyOf(lotId: string): Promise<number> {
  const row = await queryGet<{ totalQty: number }>(
    client.db,
    sql`SELECT total_qty AS "totalQty" FROM inventory_lots WHERE id = ${lotId}`
  );
  return row!.totalQty;
}

async function allocationQtyOf(allocationId: string): Promise<number> {
  const row = await queryGet<{ qty: number }>(
    client.db,
    sql`SELECT qty FROM allocations WHERE id = ${allocationId}`
  );
  return row!.qty;
}

async function packageOf(packageId: string): Promise<{ dateCode: string | null; lotId: string | null }> {
  const row = await queryGet<{ dateCode: string | null; lotId: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode",
               (SELECT inventory_lot_id FROM inventory_transactions WHERE reference_type = 'picking_item'
                  AND reference_id IN (SELECT picking_item_id FROM picking_packages pp2 WHERE pp2.id = picking_packages.id)
                  AND txn_type = 'PICK' LIMIT 1) AS "lotId"
        FROM picking_packages WHERE id = ${packageId}`
  );
  return row!;
}

test("scan date-code targeting: out-of-order exact match retargets; older code passes (FIFO) even when it exists in stock; strict case B only when the posted code is unrankable; newer rejects; case C stamps the scanned code", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-DCTARGET-1", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 3000);
  // Allocated across three date codes (canonical 2638/2640/2641 = labels
  // 3826/4026/4126 under the default wwyy format), plus an unrankable "9999"
  // allocation for the case-B rejection and unallocated 2637/2642 reels for
  // the older-passes and case-B stock witnesses.
  const lot38 = await insertTargetingLot("2638", "L2638", 1000);
  const lot40 = await insertTargetingLot("2640", "L2640", 1000, "A0102");
  const lot41 = await insertTargetingLot("2641", "L2641", 1000, "A0103");
  const lot42 = await insertTargetingLot("2642", "L2642", 500, "A0104");
  const lot37 = await insertTargetingLot("2637", "L2637", 500);
  const lotWeird = await insertTargetingLot("9999", "L9999", 200);
  const alloc38 = await insertAllocation(itemId, lot38, 1000);
  const alloc40 = await insertAllocation(itemId, lot40, 1000);
  const alloc41 = await insertAllocation(itemId, lot41, 1000);
  const allocWeird = await insertAllocation(itemId, lotWeird, 200);

  // Scan the NEWEST code first, posted against the OLDEST allocation — the
  // backend retargets to the exact-match allocation (case A).
  const res41 = await scanPickingItem(client.db, itemId, {
    actorId,
    allocationId: alloc38,
    qty: 1000,
    dateCode: "4126", // label wwyy → canonical 2641
  });
  assert.equal(await lotQtyOf(lot41), 0);
  assert.equal(await lotQtyOf(lot38), 1000);
  assert.equal(await allocationQtyOf(alloc41), 0);
  assert.equal(await allocationQtyOf(alloc38), 1000);
  const pkg41 = await packageOf(res41.packageIds[0]);
  assert.equal(pkg41.dateCode, "2641");

  // Scan an older-than-system code that exists NOWHERE (case C): the oldest
  // allocation is consumed but the package records the SCANNED code.
  const resC = await scanPickingItem(client.db, itemId, {
    actorId,
    allocationId: alloc38,
    qty: 500,
    dateCode: "3626", // canonical 2636 — no such lot anywhere
  });
  assert.equal(await lotQtyOf(lot38), 500);
  assert.equal(await allocationQtyOf(alloc38), 500);
  const pkgC = await packageOf(resC.packageIds[0]);
  assert.equal(pkgC.dateCode, "2636");
  const ledgerC = await queryAll<{ dateCode: string | null; lotId: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode", inventory_lot_id AS "lotId" FROM inventory_transactions
        WHERE txn_type = 'PICK' AND reference_id = ${itemId} AND date_code = '2636'`
  );
  assert.equal(ledgerC.length, 2);
  assert.ok(ledgerC.every((t) => t.lotId === lot38));

  // Owner 2026-12-23 FIFO policy (HK 01MA41PGC4Q20K92EZ0BEW62AS): an OLDER
  // code passes even when it exists in stock outside this order — the posted
  // allocation is consumed and the package records the SCANNED code.
  const resOlderInStock = await scanPickingItem(client.db, itemId, {
    actorId,
    allocationId: alloc38,
    qty: 500,
    dateCode: "3726", // canonical 2637 < posted 2638 — lot37 sits unallocated
  });
  assert.equal(await lotQtyOf(lot38), 0);
  assert.equal(await allocationQtyOf(alloc38), 0);
  assert.equal(await lotQtyOf(lot37), 500); // the unallocated reel untouched
  const pkgOlder = await packageOf(resOlderInStock.packageIds[0]);
  assert.equal(pkgOlder.dateCode, "2637");

  // Case B now fires only when the posted side has no comparable rank: scan
  // a parseable code against the unrankable "9999" allocation while that
  // code exists in stock outside this order → strict rejection.
  const resB = await catchHttp(
    scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: allocWeird,
      qty: 100,
      dateCode: "4226", // canonical 2642 = the unallocated lot42
    })
  );
  assert.equal(resB.status, 409);
  assert.equal(resB.message, "date_code_not_allocated");
  assert.equal(await lotQtyOf(lot42), 500);

  // Scan a code NEWER than the posted allocation's code — wrong reel →
  // date_code_newer (rank is checked first, stock presence irrelevant).
  const resNewer = await catchHttp(
    scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: alloc40,
      qty: 100,
      dateCode: "4326", // canonical 2643 > posted 2640
    })
  );
  assert.equal(resNewer.status, 409);
  assert.equal(resNewer.message, "date_code_newer");

  // Sanity: the exact match on the middle allocation still consumes it.
  await scanPickingItem(client.db, itemId, { actorId, allocationId: alloc40, qty: 400, dateCode: "4026" });
  assert.equal(await lotQtyOf(lot40), 600);
});

test("reel scan date-code targeting: exact match first regardless of FIFO order; case C stamps the scanned code", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-DCTARGET-REEL", "pending");
  await insertPickingItem(orderId, "RK73H1JTTD1002F", 3000);
  const lot38 = await insertTargetingLot("2638", "L2638R", 1000);
  const lot41 = await insertTargetingLot("2641", "L2641R", 1000, "A0102");
  const lot37 = await insertTargetingLot("2637", "L2637R", 500);
  await insertAllocation((await pickingItemIdOf(orderId, "RK73H1JTTD1002F")), lot38, 1000);
  await insertAllocation((await pickingItemIdOf(orderId, "RK73H1JTTD1002F")), lot41, 1000);

  // Scanning the NEWEST code first must consume ITS allocation, not FIFO.
  await scanPickingOrderReel(client.db, orderId, {
    actorId,
    partNo: "RK73H1JTTD1002F",
    qty: 1000,
    dateCode: "4126",
    barcode: "REEL-DCT-1",
  });
  assert.equal(await lotQtyOf(lot41), 0);
  assert.equal(await lotQtyOf(lot38), 1000);

  // An older-than-system code (case C) consumes the oldest allocation but
  // the package carries the scanned code.
  const res = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    partNo: "RK73H1JTTD1002F",
    qty: 500,
    dateCode: "3626",
    barcode: "REEL-DCT-2",
  });
  assert.equal(await lotQtyOf(lot38), 500);
  const pkg = await queryGet<{ dateCode: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode" FROM picking_packages WHERE id = ${res.packageIds[0]}`
  );
  assert.equal(pkg!.dateCode, "2636");

  // Aggregate flow mirrors the single-item policy (owner 2026-12-23): an
  // older code passes even when it exists unallocated in stock (lot37), and
  // the FIFO walk still consumes the oldest allocation.
  const resOlder = await scanPickingOrderReel(client.db, orderId, {
    actorId,
    partNo: "RK73H1JTTD1002F",
    qty: 500,
    dateCode: "3726", // canonical 2637 < earliest allocated 2638
    barcode: "REEL-DCT-3",
  });
  assert.equal(await lotQtyOf(lot37), 500); // untouched witness
  const pkgOlder = await queryGet<{ dateCode: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode" FROM picking_packages WHERE id = ${resOlder.packageIds[0]}`
  );
  assert.equal(pkgOlder!.dateCode, "2637");
});

// --- reel scan shelf scope (HK 2026-12-18 fix) ----------------------------------

/** HK 2026-12-18 TH05 case: an order's part is allocated across several
 *  shelves (TH05 manual 124800 created earlier, TH04 72000 + itemB 96000
 *  created later — all the same date code). Scanning the TH04 shelf must
 *  consume ONLY TH04's allocations; before the fix the FIFO walk ate TH05's
 *  allocation first, resolveScannedShelfLot sourced the portions from TH04's
 *  lot, and reduceAllocationForPortions → bumpAllocation moved TH05's qty
 *  onto the same item's TH04 allocation — TH05 zeroed, shelf unscannable. */
test("reel scan shelf scope: scanning shelf A0101 must not consume (or move) shelf A0102's allocation", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const orderId = await insertPickingOrder("SO-SHELFSCOPE-REEL", "allocated");
  const itemA = await insertPickingItem(orderId, "RK73H1JTTD1002F", 196800);
  const itemB = await insertPickingItem(orderId, "RK73H1JTTD1002F", 96000);
  const lot05 = await insertTargetingLot("2530", "L2530T", 124800, "A0102");
  const lot04 = await insertTargetingLot("2530", "L2530F", 168000, "A0101");
  // created_date ordering mirrors HK: TH05's manual allocation is FIFO-earlier.
  const alloc05 = randomUUID();
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, qty, inventory_lot_id, manual, created_date, last_update_date)
        VALUES (${alloc05}, ${itemA}, 124800, ${lot05}, true, now() - interval '5 minutes', now() - interval '5 minutes')`
  );
  const alloc04a = await insertAllocation(itemA, lot04, 72000);
  const alloc04b = await insertAllocation(itemB, lot04, 96000);

  _setPickingShelfScanForTests("require-match");
  try {
    // The scanned shelf's allocations cannot cover the scan → strict 409
    // (manual-only recompute policy); TH05's allocation must stay intact.
    const over = await catchHttp(
      scanPickingOrderReel(client.db, orderId, {
        actorId, partNo: "RK73H1JTTD1002F", qty: 168001,
        dateCode: "2530", shelfCode: "A0101", barcode: "REEL-SCOPE-0",
      })
    );
    assert.equal(over.status, 409);
    assert.equal((await over.res!.text()).includes("reel_no_allocation_for_part"), true);
    assert.equal(await allocationQtyOf(alloc05), 124800);

    // Exactly the HK scan shape: the full TH04 coverage in one reel scan.
    const scan = await scanPickingOrderReel(client.db, orderId, {
      actorId, partNo: "RK73H1JTTD1002F", qty: 168000,
      dateCode: "2530", shelfCode: "A0101", barcode: "REEL-SCOPE-1",
    });
    assert.equal(scan.packageIds.length, 2);
    // TH05's manual allocation untouched; TH04's allocations drained.
    assert.equal(await allocationQtyOf(alloc05), 124800);
    assert.equal(await allocationQtyOf(alloc04a), 0);
    assert.equal(await allocationQtyOf(alloc04b), 0);
    // Every package + PICK ledger row sources the scanned shelf's lot only.
    const sources = await queryAll<{ sourceId: string }>(
      client.db,
      sql`SELECT source_id AS "sourceId" FROM picking_packages
          WHERE picking_order_id = ${orderId} AND picking_item_id IS NULL`
    );
    assert.deepEqual(sources.map((s) => s.sourceId).sort(), [lot04, lot04].sort());
    assert.equal(await lotQtyOf(lot04), 0);
    assert.equal(await lotQtyOf(lot05), 124800);

    // The un-scanned shelf stays scannable (the reported PDA failure).
    const scan05 = await scanPickingOrderReel(client.db, orderId, {
      actorId, partNo: "RK73H1JTTD1002F", qty: 124800,
      dateCode: "2530", shelfCode: "A0102", barcode: "REEL-SCOPE-2",
    });
    assert.equal(scan05.packageIds.length, 1);
    assert.equal(await allocationQtyOf(alloc05), 0);
    const pkg05 = await queryGet<{ sourceId: string }>(
      client.db,
      sql`SELECT source_id AS "sourceId" FROM picking_packages WHERE id = ${scan05.packageIds[0]}`
    );
    assert.equal(pkg05!.sourceId, lot05);
  } finally {
    _setPickingShelfScanForTests("off");
  }
});

// --- finish → receiving auto-clear discovery (2026-12-17 order-level fix) -----

/** Dock fixture: an in_hand receiving order with one fully-received invoice
 *  item, like the HK stuck orders (received, nothing left after the pick). */
async function insertDockFixture(suffix: string, partNo: string, qty: number): Promise<{ roId: string; riiId: string }> {
  const roId = randomUUID();
  const invId = randomUUID();
  const riiId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO receiving_orders (id, batch_no, org_id, status, created_date, last_update_date)
    VALUES (${roId}, ${"BATCH-CLEAR-FIX-" + suffix}, 2, 'in_hand', now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoices (id, receiving_order_id, invoice_no, org_id, created_date, last_update_date)
    VALUES (${invId}, ${roId}, ${"INV-CLEAR-FIX-" + suffix}, 2, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, line_qty, received_qty, ctn_no,
                                         date_code, coo, org_id, sub_inventory_code, created_date, last_update_date)
    VALUES (${riiId}, ${invId}, ${partNo}, ${qty}, ${qty}, ${"CTN-" + suffix},
            '2649', 'TH', 2, 'STORE1', now(), now())`);
  return { roId, riiId };
}

test("finish: order-level reel-scan packages (picking_item_id NULL) still discover the receiving order for auto-clear", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const dock = await insertDockFixture("PKG", "RK73H1JTTD1002F", 500);

  const orderId = await insertPickingOrder("SO-CLEARFIX-PKG", "pending");
  await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  // Dock-typed allocation with receiving_order_id NULL (the second HK hole —
  // allocations branch used to require receiving_order_id IS NOT NULL).
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
        SELECT ${randomUUID()}, pi.id, ${dock.riiId}, 500, now(), now()
        FROM picking_items pi WHERE pi.picking_order_id = ${orderId} AND pi.part_no = 'RK73H1JTTD1002F'`
  );

  // The real reel-scan flow: consumes the dock allocation FIFO and inserts
  // ORDER-LEVEL packages (picking_item_id NULL, receiving_invoice_item_id set)
  // — the three item-bound discovery branches all JOIN picking_items and
  // never matched these rows.
  const scan = await scanPickingOrderReel(client.db, orderId, { actorId, qty: 500, partNo: "RK73H1JTTD1002F" });
  const pkg = await queryGet<{ pickingItemId: string | null; receivingInvoiceItemId: string | null }>(
    client.db,
    sql`SELECT picking_item_id AS "pickingItemId", receiving_invoice_item_id AS "receivingInvoiceItemId"
        FROM picking_packages WHERE id = ${scan.packageIds[0]}`
  );
  assert.equal(pkg!.pickingItemId, null);
  assert.equal(pkg!.receivingInvoiceItemId, dock.riiId);

  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const ro = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders WHERE id = ${dock.roId}`);
  assert.equal(ro!.status, "clear");
});

test("finish: stale dock allocation (receiving_order_id NULL, rii set) alone discovers the receiving order", async () => {
  await reseed(client);
  const actorId = await actorIdOf();
  const dock = await insertDockFixture("ALLOC", "RK73H1JTTD1002F", 500);

  const orderId = await insertPickingOrder("SO-CLEARFIX-ALLOC", "pending");
  const itemId = await insertPickingItem(orderId, "RK73H1JTTD1002F", 500);
  // The pick drew from a SHELF lot (package + allocation lot-sourced, no
  // receiving trace), while a stale dock-typed allocation (receiving_order_id
  // NULL, receiving_invoice_item_id set — the HK 01a258e3 shape) still
  // reserves the dock stock. remaining = 500 − 0 − 0 − 500 − 0 = 0.
  const lotId = "00000000-0000-4000-9000-000000000044"; // RK73H1JTTD1002F / A0101
  await client.db.execute(sql`UPDATE inventory_lots SET total_qty = 500 WHERE id = ${lotId}`);
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${itemId}, ${lotId}, 500, now(), now())`
  );
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${itemId}, ${dock.riiId}, 500, now(), now())`
  );
  await client.db.execute(
    sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
        VALUES (${randomUUID()}, ${itemId}, 'RK73H1JTTD1002F', ${orderId}, 'inventory_lot', ${lotId}, 500, now(), now())`
  );

  // No package references the receiving order — ONLY the allocations branch
  // (receiving_invoice_item_id path) can discover it.
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const ro = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders WHERE id = ${dock.roId}`);
  assert.equal(ro!.status, "clear");
});

// --- box operations (spec 2026-11-01-picking-box-operations-design.md) ---------



