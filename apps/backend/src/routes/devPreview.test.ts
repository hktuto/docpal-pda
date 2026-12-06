// Dev preview routes (src/routes/devPreview.ts): /dev/picking-order shows the
// REAL scan targets of an allocated picking order (built supplier label from
// the batch snapshot + real-decoder readback), /dev/label shows everything a
// picking-finished order's label rules would print (recorded label_prints
// payload verbatim, or a mapping-engine dry render) with the verify-rule
// template parse + per-package expected values. Read-only, /dev/* open, no
// print-service call. Tests are focused (no full-suite run): the demo world
// (SO-DEMO-0001, lots dated 0326/0426 — 2003/2004, outside the seeded KOA
// counter periods) proves the graceful no-build path; fresh fixtures with a
// current date code prove the build + decode round-trip and the label
// preview's recorded/dry-render + verify branches.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { queryGet } from "../db/query.js";
import { dateToDateCode, swapDateCode } from "../db/dateCode.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.WAREHOUSE_CODE = "TestWh";

let client: TestDb;
let app: (typeof import("../index.js"))["app"];

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
});

after(async () => {
  await cleanup();
  await client.end?.();
});

async function cleanup() {
  // Fresh fixtures carry the SO-DP- prefix; demo data stays untouched.
  await client.db.execute(
    sql`DELETE FROM label_prints WHERE picking_order_id IN (SELECT id FROM picking_orders WHERE order_no LIKE 'SO-DP-%')`
  );
  await client.db.execute(
    sql`DELETE FROM label_print_rules WHERE name LIKE 'devpreview-%'`
  );
  await client.db.execute(sql`DELETE FROM picking_packages WHERE picking_order_id IN (SELECT id FROM picking_orders WHERE order_no LIKE 'SO-DP-%')`);
  await client.db.execute(sql`DELETE FROM picking_items WHERE picking_order_id IN (SELECT id FROM picking_orders WHERE order_no LIKE 'SO-DP-%')`);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE order_no LIKE 'SO-DP-%'`);
  await client.db.execute(sql`DELETE FROM receiving_invoice_items WHERE lot_code LIKE 'L-DP-%'`);
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE lot_code LIKE 'L-DP-%'`);
}

// The Monday of the canonical code's ISO week (same derivation the route uses
// to feed the label builders a calendar date).
function mondayOf(code: string): string {
  const fullYear = 2000 + Number(code.slice(0, 2));
  const week = Number(code.slice(2, 4));
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
  return `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(monday.getUTCDate()).padStart(2, "0")}`;
}

// One shelf lot + one dock (receiving line) allocation on one pending order,
// both dated with the CURRENT canonical week code so the KOA counter encoder
// can round-trip.
async function seedFixtures(): Promise<{ orderId: string; canonical: string }> {
  await cleanup();
  const canonical = dateToDateCode(new Date());
  const orderNo = "SO-DP-0001";
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, ${orderNo}, 'pending', 'allocated')`);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'RK73H1JTTD1002F', 600, 0, 600, 'pending')`);
  const itemId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId}`
  ))!.id;

  // Shelf source: a current-week lot on the demo shelf A0101.
  const lotId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO inventory_lots
      (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, org_id, sub_inventory_code, total_qty)
    VALUES (${lotId}, 'RK73H1JTTD1002F', 'RK73H1JTTD1002F', ${canonical}, 'L-DP-SHELF', 'JP', 'JP', 'A0101', 2, 'STORE1', 1000)`);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty)
    VALUES (${randomUUID()}, ${itemId}, ${lotId}, 400)`);

  // Dock source: a fresh receiving line in the demo invoice, current week in
  // the LABEL format (wwyy — the receiving enclave stores label format).
  const riiId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO receiving_invoice_items
      (id, receiving_invoice_id, part_no, wcl_item_no, line_qty, ctn_no, date_code, lot_code, coo, cow, org_id, sub_inventory_code)
    VALUES (${riiId}, '00000000-0000-4000-9000-000000000004', 'RK73H1JTTD1002F', 'RK73H1JTTD1002F', 300, 'C-DP-1',
            ${swapDateCode(canonical)}, 'L-DP-DOCK', 'JP', 'JP', 2, 'STORE1')`);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty)
    VALUES (${randomUUID()}, ${itemId}, ${riiId}, 200)`);

  // A partially allocated companion order (allocation_status 'partial').
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${randomUUID()}, 'SO-DP-0009', 'picking', 'partial')`);

  return { orderId, canonical };
}

// A picking_finished order + one package + one internal item rule (no print
// recorded yet → dry render; then a recorded payload + verify template).
async function seedLabelFixture(): Promise<{ orderId: string; packageId: string; ruleId: string }> {
  await cleanup();
  const orderId = randomUUID();
  const packageId = "pkg-dp-1";
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-DP-0002', 'picking_finished', 'allocated')`);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'RK73H1JTTD1002F', 50, 50, 50, 'picked')`);
  await client.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty, date_code, lot_code, coo)
    VALUES (${packageId}, (SELECT id FROM picking_items WHERE picking_order_id = ${orderId} LIMIT 1), ${orderId},
            'RK73H1JTTD1002F', 'inventory_lot', ${randomUUID()}, 50, '2640', 'L-DP-SHELF', 'JP')`);
  const ruleId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source)
    VALUES (${ruleId}, 'devpreview-item-rule', 'item',
            ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-DP-*" }] })}::jsonb,
            'tpl-dp-1', 100, true, 'internal')`);
  return { orderId, packageId, ruleId };
}

// ---------------------------------------------------------------------------
// /dev/picking-order
// ---------------------------------------------------------------------------

test("dev pages + JSON are open (no token) and render HTML", async () => {
  const page = await app.request("/dev/picking-order");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Dev preview — picking-order scan targets/);

  const orders = await app.request("/dev/picking-order/orders");
  assert.equal(orders.status, 200);

  const labelPage = await app.request("/dev/label");
  assert.equal(labelPage.status, 200);
  assert.match(await labelPage.text(), /Dev preview — order label print preview/);

  const labelOrders = await app.request("/dev/label/orders");
  assert.equal(labelOrders.status, 200);
});

test("order list picks up allocated orders (allocation_status semantics)", async () => {
  await seedFixtures();
  const d = await (await app.request("/dev/picking-order/orders")).json();
  const orderNos = d.orders.map((o: { orderNo: string }) => o.orderNo);
  assert.ok(orderNos.includes("SO-DP-0001")); // fully allocated fixture
  assert.ok(orderNos.includes("SO-DP-0009")); // partial fixture
  // Seeded demo orders sit at allocation_status 'unallocated' — excluded.
  assert.ok(!orderNos.includes("SO-DEMO-0001"));
  assert.ok(d.orders.every((o: { allocationStatus: string }) => ["allocated", "partial"].includes(o.allocationStatus)));
  assert.ok(d.orders.every((o: { status: string }) => ["pending", "picking", "allocated"].includes(o.status)));
});

test("targets build the real supplier label per allocation and decode it back", async () => {
  const { orderId, canonical } = await seedFixtures();

  const listed = await (await app.request("/dev/picking-order/orders")).json();
  assert.ok(listed.orders.some((o: { id: string; allocationStatus: string }) => o.id === orderId && o.allocationStatus === "allocated"));

  const d = await (await app.request(`/dev/picking-order/orders/${orderId}/targets`)).json();
  assert.equal(d.order.orderNo, "SO-DP-0001");
  assert.equal(d.targets.length, 2);

  const shelf = d.targets.find((t: { source: string }) => t.source === "shelf");
  assert.ok(shelf);
  assert.equal(shelf.pickable, true);
  assert.equal(shelf.location, "A0101");
  assert.equal(shelf.supplierCode, "32");
  assert.equal(shelf.bcid, "pdf417");
  assert.equal(shelf.batch.dateCode, canonical);
  assert.equal(shelf.batch.lotCode, "L-DP-SHELF");
  assert.equal(shelf.batch.coo, "JP");
  assert.equal(shelf.qty, 400);
  assert.equal(typeof shelf.raw, "string");
  assert.ok(shelf.raw.length > 0);
  assert.equal(shelf.warning, null);
  // The REAL decoder reads the built label back to the same identity. KOA
  // labels carry no WMS lot code — the lot segment IS the counter date code.
  assert.equal(shelf.decoded.partNo, "RK73H1JTTD1002F");
  assert.equal(shelf.decoded.qty, 400);
  assert.match(shelf.decoded.lotCode, /^\d{4}$/);
  assert.equal(shelf.decoded.wclItemNo, "RK73H1JTTD1002F");
  // KOA labels carry no COO field — the builder accepts it, the label drops it.
  assert.equal(shelf.decoded.coo, undefined);
  assert.equal(shelf.decoded.dateCode, swapDateCode(canonical));

  const dock = d.targets.find((t: { source: string }) => t.source === "dock");
  assert.ok(dock);
  assert.equal(dock.pickable, true);
  assert.equal(dock.qty, 200);
  // The receiving enclave stores the LABEL format — canonicalized for build.
  assert.equal(dock.batch.dateCode, canonical);
  assert.equal(dock.batch.lotCode, "L-DP-DOCK");
  assert.equal(dock.decoded.partNo, "RK73H1JTTD1002F");
  assert.equal(dock.decoded.qty, 200);
  assert.equal(dock.decoded.coo, undefined);
  assert.equal(dock.decoded.dateCode, swapDateCode(canonical));
});

test("targets outside the KOA counter periods degrade gracefully (no build, explanatory note)", async () => {
  const { orderId } = await seedFixtures();
  // Old demo-style lots (0326 = 2003 wk26) predate the seeded counter periods
  // (2010-12 →) — the build must fail with an explanatory note, never throw.
  const itemId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} LIMIT 1`))!.id;
  const oldLotId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO inventory_lots
      (id, part_no, wcl_item_no, date_code, lot_code, coo, shelf_code, org_id, sub_inventory_code, total_qty)
    VALUES (${oldLotId}, 'RK73H1JTTD2202F', 'RK73H1JTTD2202F', '0326', 'L-DP-OLD', 'JP', 'A0101', 2, 'STORE1', 500)`);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'RK73H1JTTD2202F', 100, 0, 100, 'pending')`);
  const oldItemId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD2202F'`))!.id;
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty)
    VALUES (${randomUUID()}, ${oldItemId}, ${oldLotId}, 100)`);

  const d = await (await app.request(`/dev/picking-order/orders/${orderId}/targets`)).json();
  const old = d.targets.find((t: { batch: { lotCode: string | null } }) => t.batch.lotCode === "L-DP-OLD");
  assert.ok(old);
  assert.equal(old.pickable, true);
  assert.equal(old.raw, null);
  assert.match(old.note, /label build failed/);
});

test("unknown order → 404", async () => {
  const res = await app.request(`/dev/picking-order/orders/${randomUUID()}/targets`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "picking_order_not_found");
});

// ---------------------------------------------------------------------------
// /dev/label
// ---------------------------------------------------------------------------

test("label preview: dry render before any print, params + expected values, no verify rule", async () => {

  const { orderId, packageId } = await seedLabelFixture();

  const listed = await (await app.request("/dev/label/orders")).json();
  assert.ok(listed.orders.some((o: { id: string; printCount: number }) => o.id === orderId && o.printCount === 0));

  const d = await (await app.request(`/dev/label/orders/${orderId}/labels`)).json();
  assert.equal(d.verify, null);
  assert.equal(d.rules.length, 1);
  assert.equal(d.rules[0].ruleId, await ruleIdOf());
  assert.equal(d.labels.length, 1);

  const row = d.labels[0];
  assert.equal(row.source, "dry-render");
  assert.equal(row.packageId, packageId);
  // labelRawOf scans qrcode1/qrcode2/barcodeValue first — the default builder
  // prints barcodeValue = the package id, so that IS the scannable raw (same
  // string the legacy verify branch matches).
  assert.equal(row.raw, packageId);
  assert.equal(row.params.qrcode, "RK73H1JTTD1002F|2640|L-DP-SHELF|50");
  assert.equal(row.expected.part_no, "RK73H1JTTD1002F");
  assert.equal(row.expected.qty, 50);
  assert.equal(row.expected.date_code, "2640");
  assert.equal(row.expected.lot_code, "L-DP-SHELF");
  assert.equal(row.expected.coo, "JP");
  assert.equal(row.parsed, null);

  async function ruleIdOf(): Promise<string> {
    return (
      await queryGet<{ id: string }>(
        client.db,
        sql`SELECT id FROM label_print_rules WHERE name = 'devpreview-item-rule'`
      )
    )!.id;
  }
});

test("label preview: recorded payload wins verbatim and the verify template parses the raw", async () => {

  const { orderId, ruleId } = await seedLabelFixture();
  // Give the rule a verify template (manual mode) and record a print.
  await client.db.execute(sql`
    UPDATE label_print_rules
    SET verify_config = ${JSON.stringify({
      fields: [{ key: "part_no" }, { key: "qty" }],
      template: "P:[part_no];Q:[qty]",
      codeType: "qr",
    })}::jsonb
    WHERE id = ${ruleId}`);
  await client.db.execute(sql`
    INSERT INTO label_prints (id, picking_order_id, rule_id, label_type, print_template_id, expected_label_count, payload, printed_by)
    VALUES (${randomUUID()}, ${orderId}, ${ruleId}, 'item', 'tpl-dp-1', 1,
            ${JSON.stringify([{ packageId: "pkg-dp-1", shippingBoxId: null, params: { qrcode1: "P:RK73H1JTTD1002F;Q:50", qty: "50" } }])}::jsonb,
            'operator')`);

  const d = await (await app.request(`/dev/label/orders/${orderId}/labels`)).json();
  // Verify info surfaces the rule's template (what the PDA verify parses).
  assert.equal(d.verify.mode, "manual");
  assert.equal(d.verify.source, "internal");
  assert.equal(d.verify.template, "P:[part_no];Q:[qty]");
  assert.equal(d.verify.codeType, "qr");
  assert.deepEqual(d.verify.fields, [
    { key: "part_no", role: "part_no" },
    { key: "qty", role: "qty" },
  ]);

  const row = d.labels[0];
  assert.equal(row.source, "recorded");
  assert.equal(row.raw, "P:RK73H1JTTD1002F;Q:50");
  assert.equal(row.parsed.part_no, "RK73H1JTTD1002F");
  assert.equal(row.parsed.qty, "50");
  assert.equal(row.parseError, null);
  assert.equal(row.expected.part_no, "RK73H1JTTD1002F");
});

test("label preview: unknown order → 404", async () => {
  const res = await app.request(`/dev/label/orders/${randomUUID()}/labels`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "picking_order_not_found");
});

test("no picking_finished orders → empty list", async () => {
  await cleanup(); // drop the SO-DP fixtures from the tests above
  const d = await (await app.request("/dev/label/orders")).json();
  assert.deepEqual(d.orders, []);
});
