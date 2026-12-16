// Brand required_fields enforce points (spec
// 2026-12-17-brand-required-fields-design.md, PR-2): one test per flow —
// 409 missing_required_fields on the empty effective value, pass when the
// declaration already carries the value, pass after an explicit re-submit,
// and no gate for an unknown brand / empty setting.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet } from "./query.js";
import { insertReceivingOrder } from "./test-fixtures.js";
import { confirmReceivingArrival } from "./receiving.js";
import { scanReceivingOrder } from "./receiving.js";
import { recordPutAwayScan } from "./putaway.js";
import { scanCnTaskAggregate } from "./receivingCnScan.js";
import { completeCnPutAway } from "./putawayCn.js";
import { commitAdHocPutAway } from "./adhocPutaway.js";
import { scanPickingOrderReel } from "./picking.js";
import { allocateAll } from "./allocate.js";
import { missingRequiredFields, requiredFieldsForPart } from "./requiredFields.js";

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

async function actorIdOf(username = "operator"): Promise<string> {
  return (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`))!.id;
}

/** Turn the four-field requirement on/off for one brand (demo parts are KOA). */
async function setRequired(brand: string, fields: string[] | null): Promise<void> {
  await client.db.execute(
    sql`UPDATE brand_config SET required_fields = ${fields ? JSON.stringify(fields) : null}::jsonb WHERE brand = ${brand}`
  );
}

/** Run the callable, assert it throws the structured 409 and return the body. */
async function catchMissing(p: Promise<unknown>): Promise<{ requiredFields: string[]; [k: string]: unknown }> {
  try {
    await p;
    throw new Error("expected requiredFieldsConflict, resolved instead");
  } catch (e) {
    assert.ok(e instanceof HTTPException, `expected HTTPException, got ${String(e)}`);
    assert.equal(e.status, 409);
    const body = JSON.parse(await e.getResponse().text());
    assert.equal(body.message, "missing_required_fields");
    return body;
  }
}

// --- helper unit ------------------------------------------------------------

test("helper: missingRequiredFields / requiredFieldsForPart", async () => {
  await reseed(client);
  assert.deepEqual(missingRequiredFields(["date_code", "coo", "lot_code"], { dateCode: "2610", coo: "JP", cow: "", lotCode: null }), ["lot_code"]);
  assert.deepEqual(missingRequiredFields(["date_code", "coo"], { dateCode: "2610", coo: "JP", cow: "", lotCode: null }), []);
  assert.deepEqual(missingRequiredFields([], { dateCode: null }), []);
  // part key: wcl match wins (HK rows carry wcl_item_no as part_no)
  await setRequired("KOA", ["date_code"]);
  const req = await requiredFieldsForPart(client.db, "RK73B1JTTD181G");
  assert.deepEqual(req, ["date_code"]);
  await setRequired("KOA", null);
  assert.deepEqual(await requiredFieldsForPart(client.db, "RK73B1JTTD181G"), []);
  assert.deepEqual(await requiredFieldsForPart(client.db, "unknown-part-xyz"), []);
});

// --- Flow A: HK receiving scan ----------------------------------------------

test("receiving: required brand gate 409 → explicit re-submit passes; declaration counts", async () => {
  await reseed(client);
  await setRequired("KOA", ["date_code", "coo", "cow"]);
  try {
    const actorId = await actorIdOf("operator");
    // Own fixture: the item's declaration carries date_code/coo/cow (no lot).
    const { orderId } = await seedPlainOrder();
    const itemId = (await queryGet<{ id: string }>(
      client.db,
      sql`SELECT rii.id AS id FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orderId} AND rii.part_no = 'RK73B1JTTD181G'`
    ))!.id;

    // Declaration covers date/coo/cow → a scan without explicit fields passes.
    const ok = await scanReceivingOrder(client.db, orderId, { actorId, partNo: "RK73B1JTTD181G", qty: 100 });
    assert.equal(ok.id, itemId);

    // Now require a field the declaration lacks: lot_code.
    await setRequired("KOA", ["lot_code"]);
    const body = await catchMissing(
      scanReceivingOrder(client.db, orderId, { actorId, partNo: "RK73B1JTTD181G", qty: 100 })
    );
    assert.deepEqual(body.requiredFields, ["lot_code"]);

    // Explicit re-submit supplies it → applied; nothing was written by the
    // failed attempt (received_qty unchanged between attempts).
    const applied = await scanReceivingOrder(client.db, orderId, {
      actorId,
      partNo: "RK73B1JTTD181G",
      qty: 100,
      lotCode: "L-RF",
    });
    assert.equal(applied.receivedQty, 200);

    // An unknown-brand part is never gated.
    const item2 = (await queryGet<{ id: string }>(
      client.db,
      sql`SELECT rii.id AS id FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orderId} AND rii.part_no = 'PLAIN-PART-1'`
    ))!.id;
    const ok2 = await scanReceivingOrder(client.db, orderId, { actorId, partNo: "PLAIN-PART-1", qty: 1 });
    assert.equal(ok2.id, item2);
  } finally {
    await setRequired("KOA", null);
  }
});

async function seedPlainOrder(): Promise<{ orderId: string }> {
  const orderId = await insertReceivingOrder(client.db, `REQF-${randomUUID().slice(0, 8)}`, {
    order: { orgId: 2 },
    invoices: [
      {
        invoiceNo: "INV-REQF-1",
        totalQty: 110,
        items: [
          // KOA brand part; declaration covers date/coo/cow, lot_code NULL.
          // wcl_item_no set — the brand join keys on the item's wcl key.
          { partNo: "RK73B1JTTD181G", wclItemNo: "RK73B1JTTD181G", lineQty: 300, dateCode: "2610", coo: "JP", cow: "JP" },
          // No parts row → brandless → never gated.
          { partNo: "PLAIN-PART-1", lineQty: 10 },
        ],
      },
    ],
  });
  return { orderId };
}

// --- Flow B: CN receiving scan aggregate -------------------------------------

test("CN scan aggregate: required gate 409 before any credit; same clientScanId re-submit passes", async () => {
  await reseed(client);
  const orderId = "reqf-cn-order";
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id, arrived_at)
        VALUES (${orderId}, 'REQF-CN-1', 'scanning', '2026-10-10', 2, now())`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id)
        VALUES ('reqf-cn-inv', ${orderId}, 'INV-REQF-CN', 2)`
  );
  // WCL/181G resolves to the KOA master (required brand); no declaration.
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, po_no, line_qty, received_qty, org_id, sub_inventory_code)
        VALUES ('reqf-cn-item', 'reqf-cn-inv', 'RK73B1JTTD181G', 'RK73B1JTTD181G', 'PO-REQF', 100, 0, 2, 'STORE1')`
  );
  await setRequired("KOA", ["coo", "cow"]);
  try {
    const actorId = await actorIdOf("operator");
    const base = { clientScanId: "00000000-0000-4000-8000-000000001111", source: "manual" as const, partNo: "RK73B1JTTD181G" };

    // manual commit without the fields → 409, nothing credited
    const body = await catchMissing(
      scanCnTaskAggregate(client.db, orderId, { ...base, qty: 100 }, { id: actorId })
    );
    assert.deepEqual(body.requiredFields, ["coo", "cow"]);
    const scanQty = await queryGet<{ q: number | null }>(
      client.db,
      sql`SELECT scan_qty AS q FROM receiving_invoice_items_cn WHERE id = 'reqf-cn-item'`
    );
    assert.equal(scanQty!.q ?? 0, 0);

    // same clientScanId (failed attempt wrote no request row) + values → passes
    const res = await scanCnTaskAggregate(client.db, orderId, {
      ...base,
      qty: 100,
      coo: "JP",
      cow: "JP",
    }, { id: actorId });
    const scanQty2 = await queryGet<{ q: number }>(
      client.db,
      sql`SELECT scan_qty AS q FROM receiving_invoice_items_cn WHERE id = 'reqf-cn-item'`
    );
    assert.equal(scanQty2!.q, 100);
  } finally {
    await setRequired("KOA", null);
  }
});

// --- Flow C: HK put-away ------------------------------------------------------

test("put-away: required gate on the scan's effective value (input ?? declaration)", async () => {
  await reseed(client);
  await setRequired("KOA", ["date_code", "coo", "cow"]);
  try {
    const actorId = await actorIdOf("operator");
    const { orderId } = await seedPlainOrder();
    // Put-away scans credit received stock — confirm the arrival first
    // (received_qty = line_qty on every item).
    await confirmReceivingArrival(client.db, orderId, actorId);
    const item181g = (await queryGet<{ id: string }>(
      client.db,
      sql`SELECT rii.id AS id FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orderId} AND rii.part_no = 'RK73B1JTTD181G'`
    ))!.id;
    // 181G declaration: dateCode 2610, coo JP, cow JP, lot_code NULL.
    // date/coo/cow are covered by the declaration → all-four requirement passes.
    const pass = await recordPutAwayScan(client.db, orderId, {
      actorId,
      receivingInvoiceItemId: item181g,
      qty: 100,
    });
    assert.equal(pass.dateCode, "2610");

    // Require a field the declaration lacks: lot_code → 409.
    await setRequired("KOA", ["lot_code"]);
    const body = await catchMissing(
      recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: item181g, qty: 100 })
    );
    assert.deepEqual(body.requiredFields, ["lot_code"]);
    // explicit lotCode → passes
    const scan = await recordPutAwayScan(client.db, orderId, {
      actorId,
      receivingInvoiceItemId: item181g,
      qty: 100,
      lotCode: "L-PA",
    });
    assert.equal(scan.lotCode, "L-PA");
  } finally {
    await setRequired("KOA", null);
  }
});

// --- Flow D: CN put-away ------------------------------------------------------

test("CN put-away: required gate judged on the effective (scanned ?? declaration) value", async () => {
  await reseed(client);
  const orderId = "reqf-cnpa-order";
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES (${orderId}, 'REQF-PA-1', 'in_hand', 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, org_id)
        VALUES ('reqf-cnpa-inv', ${orderId}, 'INV-REQF-PA', 100, 2)`
  );
  // Declaration carries date_code + coo but no lot_code / cow.
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, received_qty, date_code, coo, org_id, sub_inventory_code)
        VALUES ('reqf-cnpa-item', 'reqf-cnpa-inv', 'RK73B1JTTD181G', 'RK73B1JTTD181G', 100, '2641', 'JP', 2, 'STORE1')`
  );
  await client.db.execute(
    sql`INSERT INTO put_away_tasks_cn (id, receiving_order_cn_id, org_id, sub_inventory_code, status)
        VALUES ('reqf-cnpa-task', ${orderId}, 2, 'STORE1', 'pending')`
  );
  await setRequired("KOA", ["date_code", "cow"]);
  try {
    const actorId = await actorIdOf("operator");
    // date_code covered by declaration; cow missing → 409.
    const body = await catchMissing(
      completeCnPutAway(client.db, {
        taskId: "reqf-cnpa-task",
        actorId,
        items: [{ itemId: "reqf-cnpa-item", qty: 50, shelfCode: "A0101" }],
      })
    );
    assert.deepEqual(body.requiredFields, ["cow"]);
    // scanned (explicit) cow supplied → passes.
    await client.db.execute(
      sql`UPDATE put_away_tasks_cn SET status = 'pending' WHERE id = 'reqf-cnpa-task'`
    );
    const r = await completeCnPutAway(client.db, {
      taskId: "reqf-cnpa-task",
      actorId,
      items: [{ itemId: "reqf-cnpa-item", qty: 50, shelfCode: "A0101", cow: "JP" }],
    });
    assert.equal(typeof r.taskCompleted, "boolean");
  } finally {
    await setRequired("KOA", null);
  }
});

// --- Flow D2: ad-hoc put-away --------------------------------------------------

test("ad-hoc put-away: required gate per item (batch brand fallback + master brand)", async () => {
  await reseed(client);
  const actorId = await actorIdOf("operator");
  await client.db.execute(
    sql`INSERT INTO shelves (id, code, zone) VALUES ('reqf-shelf', 'ZZREQF', 'TEST') ON CONFLICT DO NOTHING`
  );
  const input = {
    brand: "TESTBRAND",
    shelfCode: "ZZREQF",
    actorId,
    items: [
      {
        partNo: "RK73B1JTTD181G",
        wclItemNo: "RK73B1JTTD181G",
        qty: 10,
        dateCode: "2610",
        lotCode: "L-AH",
        coo: "JP",
        cow: "JP",
        serialNo: null,
        orgId: 2,
        subInventoryCode: "STORE1",
      },
    ],
  };
  // The batch brand TESTBRAND has no brand_config row → no gate regardless.
  await commitAdHocPutAway(client.db, { ...input, items: [{ ...input.items[0]!, lotCode: null }] });

  // The master brand KOA requires lot_code → the same batch 409s (the gate
  // follows the PART's master brand, not the batch scope brand).
  await setRequired("KOA", ["lot_code"]);
  try {
    // Drop the first commit's ADJUST ledger rows + lot so the second commit
    // starts clean.
    await client.db.execute(
      sql`DELETE FROM inventory_transactions WHERE reference_type = 'ad_hoc_put_away' AND part_no = 'RK73B1JTTD181G'`
    );
    await client.db.execute(sql`DELETE FROM ad_hoc_put_aways WHERE brand = 'TESTBRAND'`);
    await client.db.execute(sql`DELETE FROM inventory_lots WHERE part_no = 'RK73B1JTTD181G'`);
    const body = await catchMissing(
      commitAdHocPutAway(client.db, { ...input, items: [{ ...input.items[0]!, lotCode: null }] })
    );
    assert.deepEqual(body.requiredFields, ["lot_code"]);
    const r = await commitAdHocPutAway(client.db, input);
    assert.equal(r.itemCount, 1);
  } finally {
    await setRequired("KOA", null);
  }
});

// --- Flow E: picking (order-level reel scan) ----------------------------------

test("picking reel scan: required gate 409 (rollback leaves nothing) → explicit re-submit passes", async () => {
  await reseed(client);
  await setRequired("KOA", ["coo"]);
  try {
    const actorId = await actorIdOf("operator");
    await allocateAll(client.db);
    // The demo A0102 lots carry coo JP (source snapshot covers coo) — blank
    // them so the scan's own fields are the only source for the required
    // value (source snapshot absent → missing).
    await client.db.execute(
      sql`UPDATE inventory_lots SET coo = NULL WHERE shelf_code = 'A0102'`
    );
    const orderId = (await queryGet<{ id: string }>(
      client.db,
      sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`
    ))!.id;

    const body = await catchMissing(
      scanPickingOrderReel(client.db, orderId, {
        actorId,
        qty: 100,
        partNo: "RK73B1JTTD181G",
        barcode: "REQF-BARCODE-1",
        scannedDateCode: "2641",
        shelfCode: "A0102",
      })
    );
    assert.deepEqual(body.requiredFields, ["coo"]);
    // rolled back — no package rows
    const pkgs = await queryGet<{ c: number }>(
      client.db,
      sql`SELECT COUNT(*)::int AS c FROM picking_packages WHERE picking_order_id = ${orderId} AND label_barcode = 'REQF-BARCODE-1'`
    );
    assert.equal(pkgs!.c, 0);

    const res = await scanPickingOrderReel(client.db, orderId, {
      actorId,
      qty: 100,
      partNo: "RK73B1JTTD181G",
      barcode: "REQF-BARCODE-1",
      scannedDateCode: "2641",
      scannedCoo: "JP",
      coo: "JP",
      shelfCode: "A0102",
    });
    assert.equal(res.packageIds.length > 0, true);
    const stored = await queryGet<{ coo: string | null }>(
      client.db,
      sql`SELECT coo FROM picking_packages WHERE id = ${res.packageIds[0]!}`
    );
    assert.equal(stored!.coo, "JP");
  } finally {
    await setRequired("KOA", null);
  }
});
