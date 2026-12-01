import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryAll, queryGet } from "./query.js";
import { updatePickingDeliveryDate, updatePickingOrderFields, updatePickingPackageFields, updateReceivingDeliveryDate, updateReceivingItemFields, updateInventoryLotFields } from "./adminedits.js";

let client: TestDb;

before(async () => {
  // Legacy shelf-scan mode for the picking-package edit fixtures — they scan
  // via scanPickingItem without a shelf (same as pack.test.ts).
  const { _setPickingShelfScanForTests } = await import("../config.js");
  _setPickingShelfScanForTests("off");
  client = await setupTestDb();
});

async function catchHttp(p: Promise<unknown>): Promise<HTTPException> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof HTTPException, `expected HTTPException, got ${err}`);
    return err;
  }
  assert.fail("expected HTTPException");
}

test("admin edits: set and clear picking order delivery date + audit row", async () => {
  await reseed(client);
  const orderId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`
  ))!.id;
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;

  const set = await updatePickingDeliveryDate(client.db, { orderId, deliveryDate: "2026-08-01", actorId });
  assert.equal(set.deliveryDate, "2026-08-01");
  const row = await queryGet<{ d: string }>(
    client.db,
    sql`SELECT delivery_date::date::text AS d FROM picking_orders WHERE id = ${orderId}`
  );
  assert.equal(row!.d, "2026-08-01");

  const log = await queryGet<{ toState: string; metadata: { field: string; to: string }; actorId: string }>(
    client.db,
    sql`SELECT to_state AS "toState", metadata, actor_id AS "actorId"
        FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId}
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(log!.toState, "admin_edit");
  assert.equal(log!.metadata.field, "delivery_date");
  assert.equal(log!.metadata.to, "2026-08-01");
  assert.equal(log!.actorId, actorId);

  const cleared = await updatePickingDeliveryDate(client.db, { orderId, deliveryDate: null, actorId });
  assert.equal(cleared.deliveryDate, null);

  const bad = await catchHttp(updatePickingDeliveryDate(client.db, { orderId, deliveryDate: "01/08/2026", actorId }));
  assert.equal(bad.status, 400);
  const missing = await catchHttp(updatePickingDeliveryDate(client.db, { orderId: "nope", deliveryDate: null, actorId }));
  assert.equal(missing.status, 404);
});

test("admin edits: set and clear receiving order delivery date + audit row", async () => {
  await reseed(client);
  const orderId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM receiving_orders WHERE batch_no = '100001'`
  ))!.id;
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;

  const set = await updateReceivingDeliveryDate(client.db, { orderId, deliveryDate: "2026-08-01", actorId });
  assert.equal(set.deliveryDate, "2026-08-01");
  const row = await queryGet<{ d: string }>(
    client.db,
    sql`SELECT delivery_date::date::text AS d FROM receiving_orders WHERE id = ${orderId}`
  );
  assert.equal(row!.d, "2026-08-01");

  const log = await queryGet<{ toState: string; metadata: { field: string; to: string }; actorId: string }>(
    client.db,
    sql`SELECT to_state AS "toState", metadata, actor_id AS "actorId"
        FROM transaction_logs WHERE entity_type = 'receiving_order' AND entity_id = ${orderId}
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(log!.toState, "admin_edit");
  assert.equal(log!.metadata.field, "delivery_date");
  assert.equal(log!.metadata.to, "2026-08-01");
  assert.equal(log!.actorId, actorId);

  const cleared = await updateReceivingDeliveryDate(client.db, { orderId, deliveryDate: null, actorId });
  assert.equal(cleared.deliveryDate, null);

  const bad = await catchHttp(updateReceivingDeliveryDate(client.db, { orderId, deliveryDate: "01/08/2026", actorId }));
  assert.equal(bad.status, 400);
  const missing = await catchHttp(updateReceivingDeliveryDate(client.db, { orderId: "nope", deliveryDate: null, actorId }));
  assert.equal(missing.status, 404);
});

test("admin edits: set and clear receiving invoice item date code + audit row", async () => {
  await reseed(client);
  const itemId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
        WHERE ro.batch_no = '100001' LIMIT 1`
  ))!.id;
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;

  const set = await updateReceivingItemFields(client.db, { itemId, fields: { dateCode: "2608", coo: "HK" }, actorId });
  assert.equal(set.id, itemId);
  const row = await queryGet<{ d: string | null; coo: string | null }>(
    client.db,
    sql`SELECT date_code AS d, coo FROM receiving_invoice_items WHERE id = ${itemId}`
  );
  assert.equal(row!.d, "2608");
  assert.equal(row!.coo, "HK");

  const log = await queryGet<{ metadata: { field: string; to: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item' AND entity_id = ${itemId}
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(log!.metadata.to, "HK");
  const dcLog = await queryGet<{ metadata: { field: string; to: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item' AND entity_id = ${itemId}
          AND metadata->>'field' = 'date_code'
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(dcLog!.metadata.to, "2608");

  const cleared = await updateReceivingItemFields(client.db, { itemId, fields: { dateCode: null }, actorId });
  assert.equal(cleared.id, itemId);

  const missing = await catchHttp(updateReceivingItemFields(client.db, { itemId: "nope", fields: { dateCode: "2608" }, actorId }));
  assert.equal(missing.status, 404);
});

test("admin edits: set and clear receiving invoice item drawing no (additional_data jsonb)", async () => {
  await reseed(client);
  const itemId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
        WHERE ro.batch_no = '100001' LIMIT 1`
  ))!.id;
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;

  await updateReceivingItemFields(client.db, { itemId, fields: { drawingNo: "DWG-123" }, actorId });
  const row = await queryGet<{ d: string | null }>(
    client.db,
    sql`SELECT additional_data->>'drawing_no' AS d FROM receiving_invoice_items WHERE id = ${itemId}`
  );
  assert.equal(row!.d, "DWG-123");
  const log = await queryGet<{ metadata: { field: string; to: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item' AND entity_id = ${itemId}
          AND metadata->>'field' = 'drawing_no'
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(log!.metadata.to, "DWG-123");

  await updateReceivingItemFields(client.db, { itemId, fields: { drawingNo: null }, actorId });
  const clearedRow = await queryGet<{ d: string | null }>(
    client.db,
    sql`SELECT additional_data->>'drawing_no' AS d FROM receiving_invoice_items WHERE id = ${itemId}`
  );
  assert.equal(clearedRow!.d, null);
});

test("admin edits: picking order ship-to + location pair + audit rows", async () => {
  await reseed(client);
  const orderId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`
  ))!.id;
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;

  const set = await updatePickingOrderFields(client.db, {
    orderId,
    shipTo: "ACME HK Warehouse",
    orgId: 2,
    subInventoryCode: "WSTORE1",
    actorId,
  });
  assert.equal(set.id, orderId);
  const row = await queryGet<{ shipTo: string | null; orgId: number | null; sub: string | null }>(
    client.db,
    sql`SELECT ship_to AS "shipTo", org_id AS "orgId", sub_inventory_code AS sub FROM picking_orders WHERE id = ${orderId}`
  );
  assert.equal(row!.shipTo, "ACME HK Warehouse");
  assert.equal(row!.orgId, 2);
  assert.equal(row!.sub, "WSTORE1");

  const shipLog = await queryGet<{ metadata: { field: string; to: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND metadata->>'field' = 'ship_to'
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(shipLog!.metadata.to, "ACME HK Warehouse");
  const locLog = await queryGet<{ metadata: { field: string; to: { orgId: number; subInventoryCode: string } } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND metadata->>'field' = 'org_sub_inventory'
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(locLog!.metadata.to.orgId, 2);
  assert.equal(locLog!.metadata.to.subInventoryCode, "WSTORE1");

  // Clearing the pair (both null) is allowed.
  await updatePickingOrderFields(client.db, { orderId, orgId: null, subInventoryCode: null, actorId });
  const cleared = await queryGet<{ orgId: number | null; sub: string | null }>(
    client.db,
    sql`SELECT org_id AS "orgId", sub_inventory_code AS sub FROM picking_orders WHERE id = ${orderId}`
  );
  assert.equal(cleared!.orgId, null);
  assert.equal(cleared!.sub, null);

  const halfPair = await catchHttp(updatePickingOrderFields(client.db, { orderId, orgId: 2, actorId }));
  assert.equal(halfPair.status, 400);
  const badPair = await catchHttp(
    updatePickingOrderFields(client.db, { orderId, orgId: 2, subInventoryCode: "NOPE", actorId })
  );
  assert.equal(badPair.status, 400);
  const noFields = await catchHttp(updatePickingOrderFields(client.db, { orderId, actorId }));
  assert.equal(noFields.status, 400);
  const missing = await catchHttp(updatePickingOrderFields(client.db, { orderId: "nope", shipTo: "x", actorId }));
  assert.equal(missing.status, 404);
});

test("admin edits: set and clear inventory lot identity fields + audit rows", async () => {
  await reseed(client);
  const lotId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM inventory_lots WHERE shelf_code IS NOT NULL OR box_id IS NOT NULL LIMIT 1`
  ))!.id;
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;

  const set = await updateInventoryLotFields(client.db, {
    lotId,
    fields: { dateCode: "2637", coo: "JP", cow: "JP", drawingNo: "DWG-1" },
    actorId,
  });
  assert.equal(set.id, lotId);
  const row = await queryGet<{ d: string | null; coo: string | null; cow: string | null; draw: string | null }>(
    client.db,
    sql`SELECT date_code AS d, coo, cow, drawing_no AS draw FROM inventory_lots WHERE id = ${lotId}`
  );
  assert.equal(row!.d, "2637");
  assert.equal(row!.coo, "JP");
  assert.equal(row!.cow, "JP");
  assert.equal(row!.draw, "DWG-1");

  const log = await queryGet<{ metadata: { field: string; to: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'inventory_lot' AND entity_id = ${lotId}
          AND metadata->>'field' = 'date_code'
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(log!.metadata.to, "2637");

  const cleared = await updateInventoryLotFields(client.db, { lotId, fields: { dateCode: null }, actorId });
  assert.equal(cleared.id, lotId);
  const clearedRow = await queryGet<{ d: string | null }>(
    client.db,
    sql`SELECT date_code AS d FROM inventory_lots WHERE id = ${lotId}`
  );
  assert.equal(clearedRow!.d, null);

  const missing = await catchHttp(updateInventoryLotFields(client.db, { lotId: "nope", fields: { coo: "JP" }, actorId }));
  assert.equal(missing.status, 404);
  const noFields = await catchHttp(updateInventoryLotFields(client.db, { lotId, fields: {}, actorId }));
  assert.equal(noFields.status, 400);
});

// --- picking finished-view scan edit (spec 2026-12-01) -------------------------

test("admin edits: picked package scanned batch fields — set, same-as-source, clear + effective audit", async () => {
  await reseed(client);
  const { allocateAll } = await import("./allocate.js");
  const { scanPickingItem } = await import("./picking.js");
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;
  const orderId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`))!.id;
  const itemId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD1002F'`
  ))!.id;
  await allocateAll(client.db);
  const allocationId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE picking_item_id = ${itemId}`
  ))!.id;
  const { packageIds } = await scanPickingItem(client.db, itemId, { actorId, allocationId, qty: 1000 });
  assert.ok(packageIds.length > 0);
  const packageId = packageIds[0]!;

  // Source snapshot came from the picked lot; scanned_* starts NULL.
  const src = await queryGet<{ dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null }>(
    client.db,
    sql`SELECT date_code AS "dateCode", lot_code AS "lotCode", coo, cow FROM picking_packages WHERE id = ${packageId}`
  )!;

  const set = await updatePickingPackageFields(client.db, {
    packageId,
    fields: { dateCode: "2647", lotCode: "L-EDIT", coo: "TW", cow: "CN" },
    actorId,
  });
  assert.equal(set.id, packageId);
  assert.equal(set.pickingOrderId, orderId);
  const row = await queryGet<{ sdc: string | null; slc: string | null; scoo: string | null; scow: string | null }>(
    client.db,
    sql`SELECT scanned_date_code AS sdc, scanned_lot_code AS slc, scanned_coo AS scoo, scanned_cow AS scow
        FROM picking_packages WHERE id = ${packageId}`
  );
  assert.equal(row!.sdc, "2647");
  assert.equal(row!.slc, "L-EDIT");
  assert.equal(row!.scoo, "TW");
  assert.equal(row!.scow, "CN");

  // One audit row per changed field; from = the effective value the admin saw
  // (the source snapshot, since scanned started NULL).
  const logs = await queryAll<{ metadata: { field: string; from: string | null; to: string | null } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_package' AND entity_id = ${packageId}
        ORDER BY metadata->>'field'`
  );
  assert.deepEqual(
    logs.map((l) => l.metadata.field),
    ["scanned_coo", "scanned_cow", "scanned_date_code", "scanned_lot_code"]
  );
  const dcLog = logs.find((l) => l.metadata.field === "scanned_date_code")!;
  assert.equal(dcLog.metadata.from, src!.dateCode);
  assert.equal(dcLog.metadata.to, "2647");

  // Re-setting the same value writes the column again but adds no audit row
  // (no effective change).
  const before = (await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM transaction_logs WHERE entity_type = 'picking_package' AND entity_id = ${packageId}`))!.n;
  await updatePickingPackageFields(client.db, { packageId, fields: { dateCode: "2647" }, actorId });
  const after = (await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM transaction_logs WHERE entity_type = 'picking_package' AND entity_id = ${packageId}`))!.n;
  assert.equal(after, before);

  // Clearing a scanned field restores the source snapshot as the effective value.
  const cleared = await updatePickingPackageFields(client.db, { packageId, fields: { dateCode: null, coo: "" }, actorId });
  assert.equal(cleared.id, packageId);
  const clearedRow = await queryGet<{ sdc: string | null; scoo: string | null }>(
    client.db,
    sql`SELECT scanned_date_code AS sdc, scanned_coo AS scoo FROM picking_packages WHERE id = ${packageId}`
  );
  assert.equal(clearedRow!.sdc, null);
  assert.equal(clearedRow!.scoo, null);
  const clearLog = await queryGet<{ metadata: { field: string; to: string | null } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'picking_package' AND entity_id = ${packageId} AND metadata->>'field' = 'scanned_date_code'
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(clearLog!.metadata.to, null);

  const noFields = await catchHttp(updatePickingPackageFields(client.db, { packageId, fields: {}, actorId }));
  assert.equal(noFields.status, 400);
  const missing = await catchHttp(updatePickingPackageFields(client.db, { packageId: "nope", fields: { coo: "JP" }, actorId }));
  assert.equal(missing.status, 404);
});

test("admin edits: picked package edit blocked after ship (order shipped / box shipped)", async () => {
  await reseed(client);
  const { allocateAll } = await import("./allocate.js");
  const { scanPickingItem } = await import("./picking.js");
  const actorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;
  const orderId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`))!.id;
  const itemId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD1002F'`
  ))!.id;
  await allocateAll(client.db);
  const allocationId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE picking_item_id = ${itemId}`
  ))!.id;
  const { packageIds } = await scanPickingItem(client.db, itemId, { actorId, allocationId, qty: 1000 });

  // Box stamped shipped → the package riding in it is immutable even while
  // the order itself is still open (cross-order boxes).
  await client.db.execute(sql`INSERT INTO shipping_boxes (id, picking_order_id, created_date, last_update_date)
      VALUES ('BOX-S-EDIT-1', ${orderId}, now(), now())`);
  await client.db.execute(sql`UPDATE picking_packages SET shipping_box_id = 'BOX-S-EDIT-1', last_update_date = now() WHERE id = ${packageIds[0]}`);
  await client.db.execute(sql`UPDATE shipping_boxes SET shipped_at = now(), shipped_by = ${actorId}, last_update_date = now() WHERE id = 'BOX-S-EDIT-1'`);
  const boxErr = await catchHttp(updatePickingPackageFields(client.db, { packageId: packageIds[0]!, fields: { coo: "JP" }, actorId }));
  assert.equal(boxErr.status, 409);
  assert.equal(boxErr.message, "box_already_shipped");

  // Order shipped → every remaining package of the order is immutable.
  await client.db.execute(sql`UPDATE picking_orders SET status = 'shipped', last_update_date = now() WHERE id = ${orderId}`);
  const other = packageIds[1] ?? packageIds[0]!;
  const orderErr = await catchHttp(updatePickingPackageFields(client.db, { packageId: other, fields: { coo: "JP" }, actorId }));
  assert.equal(orderErr.status, 409);
  assert.equal(orderErr.message, "picking_order_not_editable");
});
