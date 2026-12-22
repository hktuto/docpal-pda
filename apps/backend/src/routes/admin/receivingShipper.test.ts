// Route-level tests for GET /admin/receiving-orders/:id/shipper (spec
// 2026-09-14-admin-receiving-shipper-download-design.md): shipper-style xlsx —
// merged per-part blocks (one row per carton, slot rows overlaid on the
// block's last three rows), order-level (no ctn) rows, Total/Balance.
// Modes: default (live — slots from the current `allocations` table, no
// in-request recompute) and ?mode=finished (slots from actual
// `picking_packages` traced back to the order's invoice items).
// Dynamic app import so DATABASE_URL points at the test DB first (same
// pattern as src/routes/admin-flow-config.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import ExcelJS from "exceljs";
import { unzipSync } from "fflate";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { queryAll, queryGet } from "../../db/query.js";
import { confirmReceivingArrival } from "../../db/receiving.js";
import { insertReceivingOrder, insertPickingOrder } from "../../db/test-fixtures.js";
import { allocateAll } from "../../db/allocate.js";
import { newId } from "../../db/id.js";
import { _setReceivingSubInventoryRulesForTests } from "../../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
});

function req(path: string, init?: RequestInit) {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init?.headers },
  });
}

/** Sheet rows as a plain array-of-arrays (blank cells → ""). */
async function sheetRows(buf: ArrayBuffer): Promise<(string | number)[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(buf));
  const ws = wb.worksheets[0]!;
  return Array.from({ length: ws.rowCount }, (_, r) =>
    Array.from({ length: ws.columnCount }, (_, c) => {
      const v = ws.getRow(r + 1).getCell(c + 1).value;
      if (v === null || v === undefined || v === "") return "";
      if (typeof v === "object" && !(v instanceof Date)) {
        const o = v as { result?: unknown; text?: unknown };
        return (o.result ?? o.text ?? "") as string | number;
      }
      return v as string | number;
    })
  );
}

// Scenario: RK73H2ATTD1372F arrives in two cartons (item-level allocation), RK73H1JTTD3302F
// without a carton (whole-order allocation). Two picking orders draw on them:
//   SO-PL-001 (ACME): RK73H2ATTD1372F ×1500, RK73H1JTTD3302F ×200
//   SO-PL-002:        RK73H2ATTD1372F ×1000
async function seedScenario(): Promise<string> {
  // Keep the scenario hermetic: the demo seed's picking orders would also
  // draw on this stock (allocate.ts FIFO spans every open demand).
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await insertReceivingOrder(client.db, "PL-TEST-01", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-07" },
    invoices: [
      {
        invoiceNo: "INV-PL-01",
        totalCtn: 2,
        items: [
          { partNo: "RK73H2ATTD1372F", poNo: "PO-1", poLine: "1", lineQty: 1000, ctnNo: "7001", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "RK73H2ATTD1372F", poNo: "PO-2", poLine: "1", lineQty: 2000, ctnNo: "7002", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "RK73H1JTTD3302F", poNo: "PO-3", poLine: "1", lineQty: 500, orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const orderId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM receiving_orders WHERE batch_no = 'PL-TEST-01'`)
  )!.id;
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-PL-001", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H2ATTD1372F", qty: 1500 },
      { partNo: "RK73H1JTTD3302F", qty: 200 },
    ],
  });
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-PL-002", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 1000 }],
  });
  await allocateAll(client.db);
  return orderId;
}

test("GET shipper: embeds an order-link QR image and caption in the header", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  const buf = await res.arrayBuffer();
  const entries = Object.keys(unzipSync(new Uint8Array(buf)));
  assert.ok(entries.some((e) => e.startsWith("xl/media/")), "xlsx contains an embedded image");
  assert.equal((await sheetRows(buf))[3]![0], "Scan to open in PDA");
});

test("GET shipper: 404 for an unknown receiving order", async () => {
  await reseed(client);
  const res = await req(`/admin/receiving-orders/${randomUUID()}/shipper`);
  assert.equal(res.status, 404);
});

test("GET shipper: merged part blocks with per-block order slots and balance", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("Content-Type"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  assert.match(res.headers.get("Content-Disposition") ?? "", /shipper-PL-TEST-01\.xlsx/);

  const rows = await sheetRows(await res.arrayBuffer());

  // Title block
  assert.match(String(rows[0]![0]), /^Shipper — PL-TEST-01 \(DAITO\)/);
  assert.equal(rows[1]![0], "Date: 2026-09-07");
  assert.equal(rows[2]![0], "Total Ctn: 2");

  // Generic slot headers: one column per DISTINCT order — the widest block
  // (the 2-carton group) has 3 allocations but only 2 distinct orders
  // (SO-PL-001 draws from both cartons). The actual customer / order_no
  // values ride on each group's own block.
  assert.deepEqual(rows[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Customer", "Balance", "Brand / Org"]);
  assert.deepEqual(rows[5], ["", "Shelf", "", "", "Order No", "Order No", "", ""]);
  assert.deepEqual(rows[6], ["", "", "", "", "", "", "", ""]); // blank row after the header

  // RK73H1JTTD3302F group first (alphabetical): the receipt has no item-level
  // allocations; order-level covers 200 of 500. The group header cell is
  // empty: SO-PL-001 + SO-PL-002 are related (both draw on this order), but
  // their allocations for this part are all sourced from this order itself —
  // excluded from the related-source breakdown (already visible as slots).
  // The whole-order block closes the group carrying Total/Balance.
  assert.deepEqual(rows[7], ["", "", "", "", "", "", "", ""]); // customer names (none)
  assert.deepEqual(rows[8], ["", "", "", "", "", "", "", ""]); // related sources (own-order sources excluded) + order refs
  assert.deepEqual(rows[9], ["INV-PL-01", "RK73H1JTTD3302F", 500, "", "", "", "", "KOA"]);
  assert.deepEqual(rows[10], ["", "", "", "", "ACME Electronics (HK)", "", "", ""]);
  assert.deepEqual(rows[11], ["", "", "", "", "SO-PL-001", "", "", ""]);
  assert.deepEqual(rows[12], ["(order-level)", "RK73H1JTTD3302F", "", 500, 200, "", 300, ""]);
  assert.deepEqual(rows[13], ["", "", "", "", "", "", "", ""]); // group separator

  // RK73H2ATTD1372F group: both cartons merge into ONE block — item rows
  // stay bottom-aligned (block height = 2 cartons + 2). One column per
  // distinct order: SO-PL-001's two allocations (1000 from ctn 7001 + 500
  // from ctn 7002) share column E on DIFFERENT rows; SO-PL-002's 1000 from
  // ctn 7002 is column F. All customers/refs sit on the two header rows.
  // The related-source cell is empty — every related allocation is
  // sourced from this order's own cartons.
  assert.deepEqual(rows[14], ["", "", "", "", "ACME Electronics (HK)", "SO-PL-002", "", ""]);
  assert.deepEqual(rows[15], ["", "", "", "", "SO-PL-001", "SO-PL-002", "", ""]);
  assert.deepEqual(rows[16], ["INV-PL-01 7001", "RK73H2ATTD1372F", 1000, "", 1000, "", "", "KOA"]);
  assert.deepEqual(rows[17], ["INV-PL-01 7002", "RK73H2ATTD1372F", 2000, 3000, 500, 1000, 500, "KOA"]);

  assert.equal(rows.length, 18);
});

test("GET shipper: reflects current allocations — recompute happens on the reallocate endpoint, not the download", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  // New demand arrives AFTER the last allocateAll — the download alone must
  // NOT pick it up (no in-request recompute since 2026-09-15).
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-PL-003", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 500 }],
  });

  const resBefore = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(resBefore.status, 200);
  const rowsBefore = await sheetRows(await resBefore.arrayBuffer());
  // Still 2 columns (SO-PL-001's two allocations share one), balance 500.
  // The related-source cell is empty (own-carton sources are excluded).
  assert.deepEqual(rowsBefore[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Customer", "Balance", "Brand / Org"]);
  assert.deepEqual(rowsBefore[16], ["INV-PL-01 7001", "RK73H2ATTD1372F", 1000, "", 1000, "", "", "KOA"]);
  assert.deepEqual(rowsBefore[17], ["INV-PL-01 7002", "RK73H2ATTD1372F", 2000, 3000, 500, 1000, 500, "KOA"]);

  // The separate re-allocate endpoint runs the scoped recompute…
  const re = await req(`/admin/receiving-orders/${orderId}/reallocate`, { method: "POST" });
  assert.equal(re.status, 200);
  assert.ok((await re.json()).allocation);

  // …and the next download reflects it. The scoped recompute also runs the
  // dock perfect-match pass (spec 2026-11-05; the cartons carry no date
  // code, so the oldest-date-code gate is vacuous): ctn 7001 (1000) exactly
  // fits SO-PL-002's 1000 and is PINNED to it, so SO-PL-001's 1500 now comes
  // entirely from ctn 7002, and the remaining 500 of ctn 7002 goes to
  // SO-PL-003 — a third distinct order column, zero balance.
  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);

  const rows = await sheetRows(await res.arrayBuffer());

  assert.deepEqual(rows[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Customer", "Customer", "Balance", "Brand / Org"]);
  assert.deepEqual(rows[14], ["", "", "", "", "ACME Electronics (HK)", "SO-PL-002", "SO-PL-003", "", ""]);
  assert.deepEqual(rows[15], ["", "", "", "", "SO-PL-001", "SO-PL-002", "SO-PL-003", "", ""]);
  assert.deepEqual(rows[16], ["INV-PL-01 7001", "RK73H2ATTD1372F", 1000, "", "", 1000, "", "", "KOA"]);
  assert.deepEqual(rows[17], ["INV-PL-01 7002", "RK73H2ATTD1372F", 2000, 3000, 1500, "", 500, 0, "KOA"]);
});

test("GET shipper: group header counts stock-sourced allocations on related orders, ignores unrelated orders", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  const so1 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_orders WHERE order_no = 'SO-PL-001'`
  );
  const piH1 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${so1!.id} AND part_no = 'RK73H1JTTD3302F'`
  );

  // Stock-sourced allocation on a RELATED order (SO-PL-001 also draws on this
  // receiving order): +50 for the RK73H1JTTD3302F group.
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-REL-01', 'RK73H1JTTD3302F', '2436', 'A0405', 'RELBOX1', 2, 'STORE1', 200, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piH1!.id}, 'LOT-REL-01', 50, now(), now())
  `);

  // An UNRELATED order (nothing traces back to this receiving order) with its
  // own stock-sourced allocation: must NOT be counted.
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-PL-009", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 800 }],
  });
  const piH2Unrelated = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'SO-PL-009' AND pi.part_no = 'RK73H2ATTD1372F'`
  );
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-UNREL-01', 'RK73H2ATTD1372F', 'A0405', 'UNRELBOX1', 2, 'STORE1', 800, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piH2Unrelated!.id}, 'LOT-UNREL-01', 800, now(), now())
  `);

  // Positive cases on the same related order (SO-PL-001's RK73H1JTTD3302F):
  // a stock lot that originally came from THIS batch via put-away
  // (inventory_lot_sources) — once shelved it is stock, so it still shows —
  // and a dock source from ANOTHER receiving order's carton, which no longer
  // renders (the breakdown lists shelf stock only).
  const otherOrderId = await insertReceivingOrder(client.db, "PL-TEST-OTHER", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-08" },
    invoices: [
      {
        invoiceNo: "INV-OTH-01",
        totalCtn: 1,
        items: [{ partNo: "RK73H1JTTD3302F", lineQty: 300, ctnNo: "0333", orgId: 2, subInventoryCode: "STORE1" }],
      },
    ],
  });
  const otherItem = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${otherOrderId}`
  );
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piH1!.id}, ${otherItem!.id}, 120, now(), now())
  `);
  const ownNoCtnItem = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} AND rii.ctn_no IS NULL`
  );
  // No date_code → renders without the dash.
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-TRC-01', 'RK73H1JTTD3302F', 'A0405', 'TRCBOX1', 2, 'STORE1', 500, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lot_sources (id, inventory_lot_id, receiving_invoice_item_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, 'LOT-TRC-01', ${ownNoCtnItem!.id}, 500, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piH1!.id}, 'LOT-TRC-01', 80, now(), now())
  `);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());

  // RK73H1JTTD3302F: only shelf stock shows — 80 from the lot traced back to
  // this batch (no date_code → no dash) and 50 from the plain stock lot
  // (date_code 2436 → WWYY render 3624), qty desc. Excluded: the 200 own-order whole-order
  // source and the 120 dock carton from the other receiving order.
  assert.deepEqual(rows[8], ["", "A0405/80, A0405-3624/50", "", "", "", "", "", ""]);
  // RK73H2ATTD1372F: own-carton sources excluded, SO-PL-009 is not related —
  // the cell is empty.
  assert.deepEqual(rows[16], ["INV-PL-01 7001", "RK73H2ATTD1372F", 1000, "", 1000, "", "", "KOA"]);
});

test("GET shipper: repeat allocations of one carton to the same order sum into a single cell", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  // A second picking_items row for the same part on SO-PL-001, allocated
  // against ctn 7001 — the order's column on that carton's row sums to 1200
  // and the block still has 2 columns (2 distinct orders).
  const so1 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_orders WHERE order_no = 'SO-PL-001'`
  );
  const ctn7001 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} AND rii.ctn_no = '7001'`
  );
  const piExtra = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, created_date, last_update_date)
    VALUES (${piExtra}, ${so1!.id}, 'RK73H2ATTD1372F', 200, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piExtra}, ${ctn7001!.id}, 200, now(), now())
  `);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());

  assert.deepEqual(rows[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Customer", "Balance", "Brand / Org"]);
  assert.deepEqual(rows[14], ["", "", "", "", "ACME Electronics (HK)", "SO-PL-002", "", ""]);
  assert.deepEqual(rows[15], ["", "", "", "", "SO-PL-001", "SO-PL-002", "", ""]);
  assert.deepEqual(rows[16], ["INV-PL-01 7001", "RK73H2ATTD1372F", 1000, "", 1200, "", "", "KOA"]);
  assert.deepEqual(rows[17], ["INV-PL-01 7002", "RK73H2ATTD1372F", 2000, 3000, 500, 1000, 300, "KOA"]);
});

test("GET shipper: related cell falls back to col D of row height-2 in a no-slot multi-carton block", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  // PART-X-1: two cartons, no allocations — every block row is a carton row,
  // so the top seat (row 1 col B) is occupied by the part number. PART-Y-1
  // (whole-order) makes SO-SEAT-1 a related order.
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SEAT", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-21" },
    invoices: [
      {
        invoiceNo: "INV-SEAT-01",
        totalCtn: 2,
        items: [
          { partNo: "PART-X-1", lineQty: 100, ctnNo: "8001", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-X-1", lineQty: 100, ctnNo: "8002", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-Y-1", lineQty: 50, orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-SEAT-1", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "PART-Y-1", qty: 30 },
      { partNo: "PART-X-1", qty: 40 },
    ],
  });
  const piY = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'SO-SEAT-1' AND pi.part_no = 'PART-Y-1'`
  );
  const piX = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'SO-SEAT-1' AND pi.part_no = 'PART-X-1'`
  );
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, receiving_order_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piY!.id}, ${orderId}, 30, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SEAT-01', 'PART-X-1', 'A0405', 'SEATBOX1', 2, 'STORE1', 100, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piX!.id}, 'LOT-SEAT-01', 40, now(), now())
  `);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());

  assert.deepEqual(rows[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Balance", "Brand / Org"]);
  // PART-X-1 block (height 3, cartons bottom-aligned on rows 8-9): the
  // related cell lands on the fallback seat — col D of row height-2 (abs row
  // 8) — because row 1 col B already holds the part number.
  assert.deepEqual(rows[7], ["", "", "", "", "", "", ""]);
  assert.deepEqual(rows[8], ["INV-SEAT-01 8001", "PART-X-1", 100, "A0405/40", "", "", ""]);
  assert.deepEqual(rows[9], ["INV-SEAT-01 8002", "PART-X-1", 100, 200, "", 200, ""]);
  // PART-Y-1: own whole-order source excluded from related; the closing
  // block carries the slot.
  assert.deepEqual(rows[16], ["(order-level)", "PART-Y-1", "", 50, 30, 20, ""]);
});

test("GET shipper?mode=finished: slots come from actual picked packages", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  const items = await queryAll<{ id: string; partNo: string; ctnNo: string | null }>(
    client.db,
    sql`SELECT rii.id, rii.part_no AS "partNo", rii.ctn_no AS "ctnNo"
        FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId}`
  );
  const ctn7001 = items.find((i) => i.ctnNo === "7001")!;
  const noCtn = items.find((i) => i.partNo === "RK73H1JTTD3302F")!;

  const so1 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_orders WHERE order_no = 'SO-PL-001'`
  );
  const pickingItems = await queryAll<{ id: string; partNo: string }>(
    client.db,
    sql`SELECT id, part_no AS "partNo" FROM picking_items WHERE picking_order_id = ${so1!.id}`
  );
  const piH2 = pickingItems.find((p) => p.partNo === "RK73H2ATTD1372F")!;
  const piH1 = pickingItems.find((p) => p.partNo === "RK73H1JTTD3302F")!;

  // Actuals: 400 picked straight off ctn 7001 (dock stock), and 150 of the
  // no-ctn part picked from a put-away lot traced via inventory_lot_sources.
  await client.db.execute(sql`
    INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piH2.id}, (SELECT part_no FROM picking_items WHERE id = ${piH2.id}), ${so1!.id}, 'receiving_invoice_item', ${ctn7001.id}, 400, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-FIN-01', 'RK73H1JTTD3302F', 'A0405', 'FINBOX1', 2, 'STORE1', 500, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lot_sources (id, inventory_lot_id, receiving_invoice_item_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, 'LOT-FIN-01', ${noCtn.id}, 500, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piH1.id}, (SELECT part_no FROM picking_items WHERE id = ${piH1.id}), ${so1!.id}, 'inventory_lot', 'LOT-FIN-01', 150, now(), now())
  `);

  // Order completed.
  await client.db.execute(sql`UPDATE receiving_orders SET status = 'clear' WHERE id = ${orderId}`);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper?mode=finished`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Disposition") ?? "", /finished-shipper-PL-TEST-01\.xlsx/);

  const rows = await sheetRows(await res.arrayBuffer());

  assert.match(String(rows[0]![0]), /^Finished Shipper — PL-TEST-01 \(DAITO\)/);
  assert.equal(rows[1]![0], "Date: 2026-09-07");
  assert.equal(rows[2]![0], "Total Ctn: 2");

  // One slot per group (only SO-PL-001 actually picked).
  assert.deepEqual(rows[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Balance", "Brand / Org"]);
  assert.deepEqual(rows[5], ["", "Shelf", "", "", "Order No", "", ""]);
  assert.deepEqual(rows[6], ["", "", "", "", "", "", ""]);

  // RK73H1JTTD3302F: 150 of 500 actually picked (lot-traced) → balance 350.
  // No group header cell in finished mode.
  assert.deepEqual(rows[7], ["", "", "", "", "ACME Electronics (HK)", "", ""]);
  assert.deepEqual(rows[8], ["", "", "", "", "SO-PL-001", "", ""]);
  assert.deepEqual(rows[9], ["INV-PL-01", "RK73H1JTTD3302F", 500, 500, 150, 350, "KOA"]);
  assert.deepEqual(rows[10], ["", "", "", "", "", "", ""]);

  // RK73H2ATTD1372F: 400 of 3000 actually picked (direct from ctn 7001).
  // Finished mode keeps the overlay: package slots can't pin to carton rows.
  assert.deepEqual(rows[11], ["", "", "", "", "ACME Electronics (HK)", "", ""]);
  assert.deepEqual(rows[12], ["INV-PL-01 7001", "RK73H2ATTD1372F", 1000, "", "SO-PL-001", "", "KOA"]);
  assert.deepEqual(rows[13], ["INV-PL-01 7002", "RK73H2ATTD1372F", 2000, 3000, 400, 2600, "KOA"]);

  assert.equal(rows.length, 14);
});


test("GET shipper: HCC (supplier 23) renders the drawing-no first column; other suppliers keep Invoice / Ctn", async () => {
  await reseed(client);
  // Hermetic: the demo seed's picking orders would allocate against these
  // receipts and add slot columns (same reason as seedScenario).
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  // receiving_orders.supplier_code FKs to suppliers.code — seed HCC.
  await client.db.execute(
    sql`INSERT INTO suppliers (id, code, name) VALUES (${randomUUID()}, '23', 'HCC') ON CONFLICT (code) DO NOTHING`
  );

  // HCC order: first column header/value switch to the drawing number
  // (spec 2026-09-21-shipper-hcc-drawing-no-variant-design.md).
  const hccOrderId = await insertReceivingOrder(client.db, "HCC-TEST-01", {
    order: { supplierCode: "23", deliveryDate: "2026-09-21" },
    invoices: [
      {
        invoiceNo: "INV-HCC-01",
        totalCtn: 1,
        items: [
          { partNo: "HCC-PART-1", lineQty: 100, ctnNo: "7001", orgId: 2, subInventoryCode: "STORE1", additionalData: { drawing_no: "DRWG-9001" } },
        ],
      },
    ],
  });
  await confirmReceivingArrival(client.db, hccOrderId, actorId);
  // Non-HCC order in the same run: the default layout still applies
  // (registry scoping — the HCC variant must not leak across suppliers).
  const daitoOrderId = await insertReceivingOrder(client.db, "PL-TEST-HCC-CTRL", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-21" },
    invoices: [
      {
        invoiceNo: "INV-CTRL-01",
        totalCtn: 1,
        items: [{ partNo: "CTRL-PART-1", lineQty: 100, ctnNo: "8001", orgId: 2, subInventoryCode: "STORE1" }],
      },
    ],
  });
  await confirmReceivingArrival(client.db, daitoOrderId, actorId);

  const hccRes = await req(`/admin/receiving-orders/${hccOrderId}/shipper`);
  assert.equal(hccRes.status, 200);
  const hccRows = await sheetRows(await hccRes.arrayBuffer());

  assert.match(String(hccRows[0]![0]), /^Shipper — HCC-TEST-01/);
  // No allocations → zero Customer slots; the first header cell switches.
  assert.deepEqual(hccRows[4], ["Drawing No / CTN", "Part Number", "Qty", "Total Qty", "Balance", "Brand / Org"]);
  assert.deepEqual(hccRows[5], ["", "Shelf", "", "", "", ""]);
  // Single-carton block: drawing_no + ctn_no on the item row, totals on the
  // block's last row (no invoice_no anywhere — no fallback).
  assert.deepEqual(hccRows[7], ["", "", "", "", "", ""]);
  assert.deepEqual(hccRows[8], ["", "", "", "", "", ""]);
  assert.deepEqual(hccRows[9], ["DRWG-9001 7001", "HCC-PART-1", 100, 100, 100, ""]);
  assert.equal(hccRows.length, 10);

  const ctrlRes = await req(`/admin/receiving-orders/${daitoOrderId}/shipper`);
  assert.equal(ctrlRes.status, 200);
  const ctrlRows = await sheetRows(await ctrlRes.arrayBuffer());
  assert.deepEqual(ctrlRows[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Balance", "Brand / Org"]);
  assert.deepEqual(ctrlRows[9], ["INV-CTRL-01 8001", "CTRL-PART-1", 100, 100, 100, ""]);
});

// Split by location (spec 2026-09-21-shipper-split-by-location-design.md) is
// the ONLY mode: the route emits one xlsx per receiving-office (org_id,
// sub_inventory_code) section — a zip when the order spans >1 section, the
// plain xlsx under the renderer's file name when it spans exactly one.

/** Zip member name → sheet rows, in member order. */
async function zipSheets(buf: ArrayBuffer): Promise<[string, (string | number)[][]][]> {
  return Promise.all(
    Object.entries(unzipSync(new Uint8Array(buf))).map(async ([name, data]) => [
      name,
      await sheetRows(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
    ])
  );
}

// Two-section live scenario: PART-A-1 (ctn 9001, STORE1) + PART-B-1
// (ctn 9002, WSTORE1); SO-SP-001 (STORE1) draws 60 of PART-A-1, SO-SP-002
// (WSTORE1) draws 80 of PART-B-1 (both item-level).
// Ungroups the demo seed's STORE1+WSTORE1 share group "HK" (spec
// 2026-09-30-shipper-group-by-share-group-design.md) so this scenario
// exercises raw per-pair splitting; the grouping tests below keep the
// seeded members.
async function seedSplitScenario(): Promise<string> {
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await client.db.execute(sql`DELETE FROM sub_inventory_share_members`);
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SP1", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-21" },
    invoices: [
      {
        invoiceNo: "INV-SP-01",
        totalCtn: 2,
        items: [
          { partNo: "PART-A-1", poNo: "PO-A", poLine: "1", lineQty: 100, ctnNo: "9001", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-B-1", poNo: "PO-B", poLine: "1", lineQty: 200, ctnNo: "9002", orgId: 2, subInventoryCode: "WSTORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-SP-001", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "PART-A-1", qty: 60 }],
  });
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-SP-002", orgId: 2, subInventoryCode: "WSTORE1" },
    items: [{ partNo: "PART-B-1", qty: 80 }],
  });
  await allocateAll(client.db);
  return orderId;
}

test("GET shipper split: two sections → zip of per-section xlsx, item-level slots stay in their item's section", async () => {
  await reseed(client);
  const orderId = await seedSplitScenario();

  // Related stock-sourced allocations, one per section — the related cell
  // attributes by the source LOT's (org_id, sub_inventory_code), so each
  // appears only in its own lot's section member.
  const piA = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'SO-SP-001' AND pi.part_no = 'PART-A-1'`
  );
  const piB = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'SO-SP-002' AND pi.part_no = 'PART-B-1'`
  );
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SP-S1', 'PART-A-1', 'A0405', 'SPBOX1', 2, 'STORE1', 100, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piA!.id}, 'LOT-SP-S1', 25, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SP-W1', 'PART-B-1', '2510', 'A0405', 'SPBOX2', 2, 'WSTORE1', 100, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${piB!.id}, 'LOT-SP-W1', 30, now(), now())
  `);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/zip");
  assert.match(res.headers.get("Content-Disposition") ?? "", /shipper-PL-TEST-SP1\.zip/);

  const members = await zipSheets(await res.arrayBuffer());
  assert.deepEqual(
    members.map(([name]) => name),
    ["shipper-PL-TEST-SP1-org2-STORE1.xlsx", "shipper-PL-TEST-SP1-org2-WSTORE1.xlsx"]
  );

  const store1 = members[0]![1]!;
  assert.match(String(store1[0]![0]), /^Shipper — PL-TEST-SP1 \(DAITO\)/);
  // Per-section Total Ctn: the invoice declares 2 cartons for the whole
  // batch, but each section holds only its own one.
  assert.equal(store1[2]![0], "Total Ctn: 1");
  assert.deepEqual(store1[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Balance", "Brand / Org"]);
  // Single-carton block: the related cell lists the stock-sourced
  // allocation attributed by its lot's location (LOT-SP-S1 lives in
  // STORE1; no date_code → no dash); the item row carries the carton slot.
  assert.deepEqual(store1[7], ["", "", "", "", "ACME Electronics (HK)", "", ""]);
  assert.deepEqual(store1[8], ["", "A0405/25", "", "", "SO-SP-001", "", ""]);
  assert.deepEqual(store1[9], ["INV-SP-01 9001", "PART-A-1", 100, 100, 60, 40, ""]);
  assert.equal(store1.length, 10);

  const wstore1 = members[1]![1]!;
  assert.equal(wstore1[2]![0], "Total Ctn: 1");
  assert.deepEqual(wstore1[7], ["", "", "", "", "SO-SP-002", "", ""]);
  // LOT-SP-W1 (WSTORE1, date_code 2510 → WWYY render 1025) appears ONLY in this member.
  assert.deepEqual(wstore1[8], ["", "A0405-1025/30", "", "", "SO-SP-002", "", ""]);
  assert.deepEqual(wstore1[9], ["INV-SP-01 9002", "PART-B-1", 200, 200, 80, 120, ""]);
  assert.equal(wstore1.length, 10);
});

test("GET shipper split: whole-order slots attribute by the picking order's pair, fallback to the part's first section", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  // Ungroup the demo seed's STORE1+WSTORE1 "HK" group (spec 2026-09-30) so
  // the pair-match / fallback paths are exercised on raw pairs.
  await client.db.execute(sql`DELETE FROM sub_inventory_share_members`);
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SP2", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-21" },
    invoices: [
      {
        invoiceNo: "INV-SP2-01",
        totalCtn: 1,
        items: [
          { partNo: "PART-C-1", poNo: "PO-C", poLine: "1", lineQty: 300, orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-E-1", poNo: "PO-E", poLine: "1", lineQty: 50, ctnNo: "9003", orgId: 2, subInventoryCode: "WSTORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  // SO-WO-1's pair (2, STORE1) matches PART-C-1's section; SO-WO-2's pair
  // (140, STORE1) matches no section → falls back to the part's first
  // section (STORE1). Inserted directly — deterministic, no allocateAll.
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-WO-1", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "PART-C-1", qty: 100 }],
  });
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-WO-2", orgId: 140, subInventoryCode: "STORE1" },
    items: [{ partNo: "PART-C-1", qty: 50 }],
  });
  const pis = await queryAll<{ id: string; orderNo: string }>(
    client.db,
    sql`SELECT pi.id, po.order_no AS "orderNo" FROM picking_items pi
        JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no IN ('SO-WO-1', 'SO-WO-2')`
  );
  for (const pi of pis) {
    await client.db.execute(sql`
      INSERT INTO allocations (id, picking_item_id, receiving_order_id, qty, created_date, last_update_date)
      VALUES (${randomUUID()}, ${pi.id}, ${orderId}, ${pi.orderNo === "SO-WO-1" ? 100 : 50}, now(), now())
    `);
  }

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/zip");

  const members = await zipSheets(await res.arrayBuffer());
  assert.deepEqual(
    members.map(([name]) => name),
    ["shipper-PL-TEST-SP2-org2-STORE1.xlsx", "shipper-PL-TEST-SP2-org2-WSTORE1.xlsx"]
  );

  const store1 = members[0]![1]!;
  // Carton-less section (order-level only): blank Total Ctn, not 0 — the
  // invoice-level total_ctn (1) can't be apportioned across sections.
  assert.equal(store1[2]![0], "Total Ctn: ");
  assert.deepEqual(store1[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Customer", "Balance", "Brand / Org"]);
  // Both whole-order slots land in STORE1 — SO-WO-1 by pair match, SO-WO-2
  // by fallback; the related cell is empty (both are own-order sources —
  // already visible as the closing block's slots).
  assert.deepEqual(store1[8], ["", "", "", "", "", "", "", ""]);
  assert.deepEqual(store1[9], ["INV-SP2-01", "PART-C-1", 300, "", "", "", "", ""]);
  assert.deepEqual(store1[10], ["", "", "", "", "SO-WO-1", "SO-WO-2", "", ""]);
  assert.deepEqual(store1[11], ["", "", "", "", "SO-WO-1", "SO-WO-2", "", ""]);
  assert.deepEqual(store1[12], ["(order-level)", "PART-C-1", "", 300, 100, 50, 150, ""]);
  assert.equal(store1.length, 13);

  const wstore1 = members[1]![1]!;
  assert.equal(wstore1[2]![0], "Total Ctn: 1");
  assert.deepEqual(wstore1[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Balance", "Brand / Org"]);
  assert.deepEqual(wstore1[9], ["INV-SP2-01 9003", "PART-E-1", 50, 50, 50, ""]);
  assert.equal(wstore1.length, 10);
});

test("GET shipper split: NULL sub-inventory items form the no-subinventory section, ordered last", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SP3", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-21" },
    invoices: [
      {
        invoiceNo: "INV-SP3-01",
        totalCtn: 2,
        items: [
          { partNo: "PART-N-1", lineQty: 10, ctnNo: "9005", orgId: 2, subInventoryCode: null },
          { partNo: "PART-S-1", lineQty: 20, ctnNo: "9006", orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/zip");

  const members = await zipSheets(await res.arrayBuffer());
  assert.deepEqual(
    members.map(([name]) => name),
    ["shipper-PL-TEST-SP3-org2-STORE1.xlsx", "shipper-PL-TEST-SP3-org2-no-subinventory.xlsx"]
  );
  assert.deepEqual(members[0]![1]![2]![0], "Total Ctn: 1");
  assert.deepEqual(members[0]![1]![9], ["INV-SP3-01 9006", "PART-S-1", 20, 20, 20, ""]);
  assert.deepEqual(members[1]![1]![2]![0], "Total Ctn: 1");
  assert.deepEqual(members[1]![1]![9], ["INV-SP3-01 9005", "PART-N-1", 10, 10, 10, ""]);
});

test("GET shipper: single-section order returns the plain xlsx under the renderer file name, not a zip", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("Content-Type"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  const disposition = res.headers.get("Content-Disposition") ?? "";
  assert.match(disposition, /shipper-PL-TEST-01\.xlsx/);
  assert.doesNotMatch(disposition, /org2/);

  // Same rows as the combined download.
  const rows = await sheetRows(await res.arrayBuffer());
  assert.deepEqual(rows[16], ["INV-PL-01 7001", "RK73H2ATTD1372F", 1000, "", 1000, "", "", "KOA"]);
  assert.deepEqual(rows[17], ["INV-PL-01 7002", "RK73H2ATTD1372F", 2000, 3000, 500, 1000, 500, "KOA"]);
  assert.equal(rows.length, 18);
});

test("GET shipper?mode=finished split: package slots attribute per section", async () => {
  await reseed(client);
  const orderId = await seedSplitScenario();

  const items = await queryAll<{ id: string; ctnNo: string | null }>(
    client.db,
    sql`SELECT rii.id, rii.ctn_no AS "ctnNo"
        FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId}`
  );
  const orders = await queryAll<{ id: string; orderNo: string }>(
    client.db,
    sql`SELECT id, order_no AS "orderNo" FROM picking_orders WHERE order_no IN ('SO-SP-001', 'SO-SP-002')`
  );
  const so1 = orders.find((o) => o.orderNo === "SO-SP-001")!;
  const so2 = orders.find((o) => o.orderNo === "SO-SP-002")!;
  const piA = (
    await queryGet<{ id: string }>(
      client.db,
      sql`SELECT id FROM picking_items WHERE picking_order_id = ${so1.id} AND part_no = 'PART-A-1'`
    )
  )!;
  const piB = (
    await queryGet<{ id: string }>(
      client.db,
      sql`SELECT id FROM picking_items WHERE picking_order_id = ${so2.id} AND part_no = 'PART-B-1'`
    )
  )!;
  await client.db.execute(sql`
    INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
    VALUES
      (${randomUUID()}, ${piA.id}, (SELECT part_no FROM picking_items WHERE id = ${piA.id}), ${so1.id}, 'receiving_invoice_item', ${items.find((i) => i.ctnNo === "9001")!.id}, 40, now(), now()),
      (${randomUUID()}, ${piB.id}, (SELECT part_no FROM picking_items WHERE id = ${piB.id}), ${so2.id}, 'receiving_invoice_item', ${items.find((i) => i.ctnNo === "9002")!.id}, 70, now(), now())
  `);
  await client.db.execute(sql`UPDATE receiving_orders SET status = 'clear' WHERE id = ${orderId}`);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper?mode=finished`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/zip");
  assert.match(res.headers.get("Content-Disposition") ?? "", /finished-shipper-PL-TEST-SP1\.zip/);

  const members = await zipSheets(await res.arrayBuffer());
  assert.deepEqual(
    members.map(([name]) => name),
    ["finished-shipper-PL-TEST-SP1-org2-STORE1.xlsx", "finished-shipper-PL-TEST-SP1-org2-WSTORE1.xlsx"]
  );

  const store1 = members[0]![1]!;
  assert.match(String(store1[0]![0]), /^Finished Shipper — PL-TEST-SP1 \(DAITO\)/);
  assert.deepEqual(store1[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Balance", "Brand / Org"]);
  assert.deepEqual(store1[8], ["", "", "", "", "SO-SP-001", "", ""]);
  assert.deepEqual(store1[9], ["INV-SP-01 9001", "PART-A-1", 100, 100, 40, 60, ""]);
  assert.equal(store1.length, 10);

  const wstore1 = members[1]![1]!;
  assert.deepEqual(wstore1[8], ["", "", "", "", "SO-SP-002", "", ""]);
  assert.deepEqual(wstore1[9], ["INV-SP-01 9002", "PART-B-1", 200, 200, 70, 130, ""]);
  assert.equal(wstore1.length, 10);
});


// Grouping by share group (spec
// 2026-09-30-shipper-group-by-share-group-design.md): items whose
// (org_id, sub_inventory_code) belongs to a sub_inventory_share_members
// group merge into ONE section keyed by the share_group string (mirroring
// allocate.ts), the section keeping the lowest member pair (orgId asc,
// code asc) for naming and ordering. Slot attribution (whole-order /
// package / related-allocated) widens to share-group equivalence. These
// tests keep the demo seed's "HK" group (org-2 STORE1 + WSTORE1); the
// multi-group tests add an org-12 "BJ" group (BJMD1 + STAGING, both real
// org_info rows).

/** Insert the org-12 "BJ" share group used by the grouping tests below. */
async function seedBjShareGroup() {
  await client.db.execute(sql`
    INSERT INTO sub_inventory_share_members (id, org_id, code, share_group, created_date, last_update_date)
    VALUES
      (${randomUUID()}, 12, 'BJMD1', 'BJ', now(), now()),
      (${randomUUID()}, 12, 'STAGING', 'BJ', now(), now())
  `);
}

/** First row whose col A contains `text`. */
function findRow(rows: (string | number)[][], text: string): (string | number)[] {
  return rows.find((r) => String(r[0]).includes(text))!;
}

test("GET shipper group: same share-group sub-inventories merge into one xlsx", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  // Seeded "HK" group: STORE1 + WSTORE1.
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SG1", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-30" },
    invoices: [
      {
        invoiceNo: "INV-SG1-01",
        totalCtn: 2,
        items: [
          { partNo: "PART-G-1", lineQty: 100, ctnNo: "9101", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-G-2", lineQty: 200, ctnNo: "9102", orgId: 2, subInventoryCode: "WSTORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  // Merged → ONE section → plain xlsx (ungrouped this would be a zip of 2).
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("Content-Type"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  assert.match(res.headers.get("Content-Disposition") ?? "", /shipper-PL-TEST-SG1\.xlsx/);

  const rows = await sheetRows(await res.arrayBuffer());
  // Per-section Total Ctn counts distinct cartons across the merge.
  assert.equal(rows[2]![0], "Total Ctn: 2");
  assert.deepEqual(findRow(rows, "9101"), ["INV-SG1-01 9101", "PART-G-1", 100, 100, 100, ""]);
  assert.deepEqual(findRow(rows, "9102"), ["INV-SG1-01 9102", "PART-G-2", 200, 200, 200, ""]);
});

test("GET shipper group: distinct groups, ungrouped, and NULL sub-inventory each form their own ordered zip member", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await seedBjShareGroup();
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SG2", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-30" },
    invoices: [
      {
        invoiceNo: "INV-SG2-01",
        totalCtn: 6,
        items: [
          { partNo: "PART-H-1", lineQty: 10, ctnNo: "9201", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-H-2", lineQty: 20, ctnNo: "9202", orgId: 2, subInventoryCode: "WSTORE1" },
          { partNo: "PART-H-3", lineQty: 30, ctnNo: "9203", orgId: 12, subInventoryCode: "BJMD1" },
          { partNo: "PART-H-4", lineQty: 40, ctnNo: "9204", orgId: 12, subInventoryCode: "STAGING" },
          { partNo: "PART-H-5", lineQty: 50, ctnNo: "9205", orgId: 12, subInventoryCode: "DUMMY" },
          { partNo: "PART-H-6", lineQty: 60, ctnNo: "9206", orgId: 2, subInventoryCode: null },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/zip");

  const members = await zipSheets(await res.arrayBuffer());
  // Ordered by representative pair: orgId asc, then code, NULL code last
  // WITHIN the same org.
  assert.deepEqual(
    members.map(([name]) => name),
    [
      "shipper-PL-TEST-SG2-org2-STORE1.xlsx",
      "shipper-PL-TEST-SG2-org2-no-subinventory.xlsx",
      "shipper-PL-TEST-SG2-org12-BJMD1.xlsx",
      "shipper-PL-TEST-SG2-org12-DUMMY.xlsx",
    ]
  );

  // HK member holds both group's cartons; BJ member holds both of its own.
  const hk = members[0]![1]!;
  assert.equal(hk[2]![0], "Total Ctn: 2");
  assert.ok(findRow(hk, "9201"));
  assert.ok(findRow(hk, "9202"));
  const bj = members[2]![1]!;
  assert.equal(bj[2]![0], "Total Ctn: 2");
  assert.ok(findRow(bj, "9203"));
  assert.ok(findRow(bj, "9204"));
  assert.ok(findRow(members[3]![1]!, "9205"));
  assert.ok(findRow(members[1]![1]!, "9206"));
});

test("GET shipper group: whole-order slot attributes by share-group sibling pair, not first-section fallback", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await seedBjShareGroup();
  // PART-W-1 sits in BOTH sections: carton-less (2, STORE1, HK group) and
  // ctn 9301 (12, BJMD1, BJ group). Sections sort (2,STORE1) first.
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SG4", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-30" },
    invoices: [
      {
        invoiceNo: "INV-SG4-01",
        totalCtn: 1,
        items: [
          { partNo: "PART-W-1", poNo: "PO-W", poLine: "1", lineQty: 300, orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-W-1", poNo: "PO-W2", poLine: "1", lineQty: 200, ctnNo: "9301", orgId: 12, subInventoryCode: "BJMD1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  // Picking order pair (12, STAGING) — a BJ sibling of BJMD1, matching NO
  // section by raw pair. Order-level allocation against the whole order.
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-SG-1", orgId: 12, subInventoryCode: "STAGING" },
    items: [{ partNo: "PART-W-1", qty: 100 }],
  });
  const pi = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'SO-SG-1'`
  );
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, receiving_order_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${pi!.id}, ${orderId}, 100, now(), now())
  `);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/zip");

  const members = await zipSheets(await res.arrayBuffer());
  assert.deepEqual(
    members.map(([name]) => name),
    ["shipper-PL-TEST-SG4-org2-STORE1.xlsx", "shipper-PL-TEST-SG4-org12-BJMD1.xlsx"]
  );

  const store1 = members[0]![1]!;
  // No slot here: the group-equivalence match puts SO-SG-1 in the BJMD1
  // section (a raw-pair fallback would have landed it here, first section).
  assert.equal(store1.some((r) => r.some((c) => String(c).includes("SO-SG-1"))), false);
  assert.deepEqual(findRow(store1, "INV-SG4-01"), ["INV-SG4-01", "PART-W-1", 300, 300, 300, ""]);

  const bjmd1 = members[1]![1]!;
  assert.ok(bjmd1.some((r) => r.some((c) => String(c).includes("SO-SG-1"))));
  assert.deepEqual(findRow(bjmd1, "(order-level)"), ["(order-level)", "PART-W-1", "", 200, 100, 100, ""]);
});

test("GET shipper group: related-allocated row attributes by the lot's share-group sibling pair", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await seedBjShareGroup();
  // PART-R-2 sits in BOTH sections (ctn 9402 STORE1 / ctn 9403 BJMD1), so
  // the related cell's section is decided by attribution, not fallback.
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SG5", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-30" },
    invoices: [
      {
        invoiceNo: "INV-SG5-01",
        totalCtn: 3,
        items: [
          { partNo: "PART-R-1", lineQty: 100, ctnNo: "9401", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-R-2", lineQty: 100, ctnNo: "9402", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-R-2", lineQty: 200, ctnNo: "9403", orgId: 12, subInventoryCode: "BJMD1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  // SO-SG-2 (STORE1) draws PART-R-1 from this order's carton (relatedness)
  // and PART-R-2 from shelf stock sitting in (12, STAGING) — a BJ sibling.
  await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: "SO-SG-2", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "PART-R-1", qty: 60 },
      { partNo: "PART-R-2", qty: 30 },
    ],
  });
  const pis = await queryAll<{ id: string; partNo: string }>(
    client.db,
    sql`SELECT pi.id, pi.part_no AS "partNo" FROM picking_items pi
        JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'SO-SG-2'`
  );
  const ctn9401 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} AND rii.ctn_no = '9401'`
  );
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${pis.find((p) => p.partNo === "PART-R-1")!.id}, ${ctn9401!.id}, 60, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SG-01', 'PART-R-2', 'A0405', 'SGBOX1', 12, 'STAGING', 100, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${pis.find((p) => p.partNo === "PART-R-2")!.id}, 'LOT-SG-01', 25, now(), now())
  `);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/zip");

  const members = await zipSheets(await res.arrayBuffer());
  const store1 = members.find(([name]) => name.includes("org2-STORE1"))![1]!;
  const bjmd1 = members.find(([name]) => name.includes("org12-BJMD1"))![1]!;

  // The STAGING-sourced related row follows group BJ into the BJMD1 file
  // only; a raw-pair fallback would have put it in the first section.
  assert.equal(store1.some((r) => r.some((c) => String(c).includes("A0405/25"))), false);
  assert.ok(bjmd1.some((r) => r[1] === "A0405/25"));
  // PART-R-1's own carton slot stays with its item in the STORE1 file.
  assert.ok(store1.some((r) => r.some((c) => String(c).includes("SO-SG-2"))));
});

test("GET shipper group: share-member code match is case-insensitive", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  // Replace the seed's members with a differently-cased STORE1 member — the
  // item code 'STORE1' must still resolve to group "HK" and merge with
  // WSTORE1 into one section (case-SENSITIVE lookup would leave STORE1
  // ungrouped → zip of two).
  await client.db.execute(sql`DELETE FROM sub_inventory_share_members`);
  await client.db.execute(sql`
    INSERT INTO org_info (id, org_id, secondary_inventory_name, creation_date, last_update_date)
    VALUES (${randomUUID()}, 2, 'Store1', now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO sub_inventory_share_members (id, org_id, code, share_group, created_date, last_update_date)
    VALUES
      (${randomUUID()}, 2, 'Store1', 'HK', now(), now()),
      (${randomUUID()}, 2, 'WSTORE1', 'HK', now(), now())
  `);
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-SG6", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-30" },
    invoices: [
      {
        invoiceNo: "INV-SG6-01",
        totalCtn: 2,
        items: [
          { partNo: "PART-C-1", lineQty: 100, ctnNo: "9501", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "PART-C-2", lineQty: 200, ctnNo: "9502", orgId: 2, subInventoryCode: "WSTORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("Content-Type"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  const rows = await sheetRows(await res.arrayBuffer());
  assert.equal(rows[2]![0], "Total Ctn: 2");
  assert.ok(findRow(rows, "9501"));
  assert.ok(findRow(rows, "9502"));
});

// Internal-transfer reservation slots (owner feedback 2026-12-18): a PURE
// (non-diverted) ita reservation has no picking order to take a customer
// from — the slot now carries internal_transfer_orders.customer_name on the
// customer row (picking slots show their own customer the same way), while
// the order-ref row keeps the transfer order number. Also covers the header
// org label (`[orgId]. [office_code]`, big font, left of the QR) and the
// row-end brand/org column — this scenario seeds org_info office_code NHK
// and configures no receivingSubInventoryRules, so tags degrade to the bare
// brand (owner 2026-12-23: the tag's sub-inventory part comes from the
// rules, not the office code).
test("GET shipper: pure transfer reservations show the transfer order's customer; header org label + brand/org column", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await client.db.execute(sql`
    INSERT INTO org_info (id, org_id, secondary_inventory_name, office_code, creation_date, last_update_date)
    VALUES (${randomUUID()}, 2, 'STORE1', 'NHK', now(), now())
    ON CONFLICT (org_id, secondary_inventory_name) DO UPDATE SET office_code = 'NHK'
  `);
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-ITC", {
    order: { supplierCode: "KOA", deliveryDate: "2026-12-18" },
    invoices: [
      {
        invoiceNo: "INV-ITC-01",
        totalCtn: 1,
        items: [
          { partNo: "RK73H1JTTD1002F", wclItemNo: "RK73H1JTTD1002F", lineQty: 100, ctnNo: "C1", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "RK73H1JTTD4701F", wclItemNo: "RK73H1JTTD4701F", lineQty: 200, orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, orderId, actorId);

  // Transfer order with its own customer reserving from BOTH the carton
  // (item-level ita) and the whole order (dock-level ita) — no divert.
  const itoId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_orders (id, order_no, customer_name, from_org_id, from_sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${itoId}, 'ITO-23679268', 'WELTRONICS COMPONENT LTD', 2, 'STORE1', 'allocated', 0, now(), now())
  `);
  const itiA = randomUUID();
  const itiB = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, line_number, created_date, last_update_date)
    VALUES (${itiA}, ${itoId}, 'RK73H1JTTD1002F', 60, 1, now(), now()),
           (${itiB}, ${itoId}, 'RK73H1JTTD4701F', 80, 2, now(), now())
  `);
  const itemIds = await queryAll<{ id: string; ctnNo: string | null }>(
    client.db,
    sql`SELECT rii.id, rii.ctn_no AS "ctnNo" FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId}`
  );
  await client.db.execute(sql`
    INSERT INTO internal_transfer_allocations (id, transfer_item_id, receiving_invoice_item_id, receiving_order_id, qty, manual, created_date, last_update_date)
    VALUES (${newId()}, ${itiA}, ${itemIds.find((i) => i.ctnNo === "C1")!.id}, NULL, 60, false, now(), now()),
           (${newId()}, ${itiB}, NULL, ${orderId}, 80, false, now(), now())
  `);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());

  // Header org label sits LEFT of the order-link QR (which anchors at the
  // last column, width 7 → Balance col, row 1): big `2. NHK`.
  assert.equal(rows[0]![5], "2. NHK");
  // Trailing Brand / Org column header.
  assert.deepEqual(rows[4], ["Invoice / Ctn", "Part Number", "Qty", "Total Qty", "Customer", "Balance", "Brand / Org"]);

  // RK73H1JTTD1002F block: customer row shows the TRANSFER's customer (not
  // a fallback order number), ref row keeps the transfer order number, qty
  // lands on the carton row; brand/org tag on the item row = KOA (no rule
  // group for org 2 → no sub-inventory part).
  assert.deepEqual(rows[7], ["", "", "", "", "WELTRONICS COMPONENT LTD", "", ""]);
  assert.deepEqual(rows[8], ["", "", "", "", "ITO-23679268", "", ""]);
  assert.deepEqual(rows[9], ["INV-ITC-01 C1", "RK73H1JTTD1002F", 100, 100, 60, 40, "KOA"]);
  assert.deepEqual(rows[10], ["", "", "", "", "", "", ""]); // group separator

  // RK73H1JTTD4701F (no parts master row → tag degrades to empty):
  // the carton-less item block keeps max(items, 3) shape, then the
  // dock-level pure reservation closes as its own order-level block — same
  // transfer customer; the closing row has no brand/org tag (no item row).
  assert.deepEqual(rows[11], ["", "", "", "", "", "", ""]);
  assert.deepEqual(rows[12], ["", "", "", "", "", "", ""]);
  assert.deepEqual(rows[13], ["INV-ITC-01", "RK73H1JTTD4701F", 200, "", "", "", ""]);
  assert.deepEqual(rows[14], ["", "", "", "", "WELTRONICS COMPONENT LTD", "", ""]);
  assert.deepEqual(rows[15], ["", "", "", "", "ITO-23679268", "", ""]);
  assert.deepEqual(rows[16], ["(order-level)", "RK73H1JTTD4701F", "", 200, 80, 120, ""]);
});

// Head org + brand/org tag changes (owner 2026-12-23):
//   ① the header org is the order's FIRST receiving_invoice's org
//     (created_date, id order) — not receiving_orders.org_id;
//   ② the row-end tag is `[brand]-[sub_inventory]` where the sub-inventory
//     is derived from flow config receivingSubInventoryRules on the ITEM's
//     (org_id, po_no) — the same lookup confirm-arrival stamps with.
// Helper: office_code rows for the orgs used below (org_info is empty after
// reseed — it arrives via upstream sync in real deployments).
function insertOrgInfo(db: TestDb["db"], orgId: number, sub: string, officeCode: string) {
  return db.execute(sql`
    INSERT INTO org_info (id, org_id, secondary_inventory_name, office_code, creation_date, last_update_date)
    VALUES (${randomUUID()}, ${orgId}, ${sub}, ${officeCode}, now(), now())
    ON CONFLICT (org_id, secondary_inventory_name) DO UPDATE SET office_code = ${officeCode}
  `);
}

function insertPart(db: TestDb["db"], wclItemNo: string, brand: string) {
  return db.execute(sql`
    INSERT INTO parts (id, brand, part_no, wcl_item_no, creation_date, last_update_date)
    VALUES (${randomUUID()}, ${brand}, ${wclItemNo + "-P"}, ${wclItemNo}, now(), now())
  `);
}

test("GET shipper: head org = the FIRST receiving_invoice's org (earliest wins across invoices)", async () => {
  await reseed(client);
  await insertOrgInfo(client.db, 143, "STORE1", "SHSH1");
  await insertOrgInfo(client.db, 140, "STORE1", "SZSZ1");
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-HEADORG", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-12-23" },
    invoices: [
      {
        invoiceNo: "INV-HEAD-1",
        totalCtn: 1,
        items: [{ partNo: "HEAD-PART-A", lineQty: 100, ctnNo: "H1", orgId: 143, subInventoryCode: "STORE1" }],
      },
      {
        invoiceNo: "INV-HEAD-2",
        totalCtn: 1,
        items: [{ partNo: "HEAD-PART-B", lineQty: 200, ctnNo: "H2", orgId: 143, subInventoryCode: "STORE1" }],
      },
    ],
  });
  // The fixture stamps every invoice org_id = 2 — override to two different
  // orgs. INV-HEAD-1 was inserted first, and its UUID v7 id sorts earlier
  // under the same created_date, so (created_date, id) must pick IT (143).
  await client.db.execute(sql`UPDATE receiving_invoices SET org_id = 143 WHERE invoice_no = 'INV-HEAD-1'`);
  await client.db.execute(sql`UPDATE receiving_invoices SET org_id = 140 WHERE invoice_no = 'INV-HEAD-2'`);

  const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());
  // Header org label sits LEFT of the order-link QR: `143. SHSH1`.
  assert.ok(rows[0]!.includes("143. SHSH1"), JSON.stringify(rows[0]));
});

test("GET shipper: brandOrg = [brand]-[sub] from receivingSubInventoryRules (pattern hit / group default / no group / brandless)", async () => {
  await reseed(client);
  await insertPart(client.db, "B-WCL-317", "YAGEO");
  await insertPart(client.db, "B-WCL-999", "YAGEO");
  await insertPart(client.db, "B-WCL-ORG2", "YAGEO");
  // org_info pairs backing the items' stock partitions and the share-group
  // members below (FK): merging the partitions into one share group keeps
  // the download a single xlsx (no zip) so all tags land on one sheet.
  await insertOrgInfo(client.db, 140, "JUNK", "X1");
  await insertOrgInfo(client.db, 143, "JUNK", "X2");
  await insertOrgInfo(client.db, 2, "STORE1", "NHK");
  await client.db.execute(sql`DELETE FROM sub_inventory_share_members`);
  await client.db.execute(sql`
    INSERT INTO sub_inventory_share_members (id, org_id, code, share_group, created_date, last_update_date)
    VALUES
      (${randomUUID()}, 140, 'JUNK', 'G', now(), now()),
      (${randomUUID()}, 143, 'JUNK', 'G', now(), now()),
      (${randomUUID()}, 2, 'STORE1', 'G', now(), now())
  `);
  const orderId = await insertReceivingOrder(client.db, "PL-TEST-TAG", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-12-23" },
    invoices: [
      {
        invoiceNo: "INV-TAG-1",
        totalCtn: 4,
        items: [
          // ② pattern hit → SZHK1, joined with the brand.
          { partNo: "TAG-PART-317", wclItemNo: "B-WCL-317", poNo: "317/2026", lineQty: 100, ctnNo: "T1", orgId: 140, subInventoryCode: "JUNK" },
          // ③ pattern miss → the group default STORE1.
          { partNo: "TAG-PART-999", wclItemNo: "B-WCL-999", poNo: "999/XYZ", lineQty: 200, ctnNo: "T2", orgId: 143, subInventoryCode: "JUNK" },
          // ④ org in no rule group → brand only.
          { partNo: "TAG-PART-ORG2", wclItemNo: "B-WCL-ORG2", poNo: "317/2026", lineQty: 300, ctnNo: "T3", orgId: 2, subInventoryCode: "STORE1" },
          // ⑤ no parts master row → no brand → sub-inventory only.
          { partNo: "TAG-PART-BRANDLESS", poNo: "317/B", lineQty: 400, ctnNo: "T4", orgId: 140, subInventoryCode: "JUNK" },
        ],
      },
    ],
  });

  _setReceivingSubInventoryRulesForTests([
    {
      orgIds: [140, 143],
      patterns: [{ poNoPattern: "317*", subInventoryCode: "SZHK1" }],
      default: "STORE1",
    },
  ]);
  try {
    const res = await req(`/admin/receiving-orders/${orderId}/shipper`);
    assert.equal(res.status, 200);
    const rows = await sheetRows(await res.arrayBuffer());
    const tagOf = (ctn: string) => {
      const row = findRow(rows, ctn);
      return row[row.length - 1];
    };
    assert.equal(tagOf("T1"), "YAGEO-SZHK1"); // ② brand + pattern hit
    assert.equal(tagOf("T2"), "YAGEO-STORE1"); // ③ brand + group default
    assert.equal(tagOf("T3"), "YAGEO"); // ④ no group for org 2 → brand only
    assert.equal(tagOf("T4"), "SZHK1"); // ⑤ brandless → sub-inventory only

    // Finished mode shares the blockItems path — same tags.
    const finRes = await req(`/admin/receiving-orders/${orderId}/shipper?mode=finished`);
    assert.equal(finRes.status, 200);
    const finRows = await sheetRows(await finRes.arrayBuffer());
    const finTagOf = (ctn: string) => {
      const row = findRow(finRows, ctn);
      return row[row.length - 1];
    };
    assert.equal(finTagOf("T1"), "YAGEO-SZHK1");
    assert.equal(finTagOf("T4"), "SZHK1");
  } finally {
    _setReceivingSubInventoryRulesForTests([]);
  }
});
