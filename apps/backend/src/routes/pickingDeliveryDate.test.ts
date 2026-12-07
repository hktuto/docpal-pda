// Route-level regression tests for the date-only delivery_date contract.
//
// picking_orders.delivery_date is stored as the HK wall-clock value directly
// (verified 2026-12-07 against HK/SZ/SH prod: invoice orders store end-of-day
// '23:59:00'/'23:57:00', TN orders midnight '00:00:00'; no UTC-converted
// '16:00:00' rows exist). The list/detail selects render `::date::text` — the
// stored calendar day, no timezone conversion — so the API returns a plain
// "YYYY-MM-DD" and both frontends display the string verbatim. (A +8
// conversion would roll end-of-day values into the next day.)
//
// receiving_orders.delivery_date follows the OTHER convention — UTC
// wall-clock written by the upstream sync (e.g. HK midnight 2026-12-08 as
// '2026-12-07 16:00:00') — and still renders through businessDateText.
// Dynamic app import so DATABASE_URL points at the test DB first (same
// pattern as admin/pickingList.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { insertPickingOrder, insertReceivingOrder } from "../db/test-fixtures.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.WAREHOUSE_CODE = "hk";

let client: TestDb;
let app: (typeof import("../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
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

/** Insert a picking order and stamp delivery_date exactly like the upstream
 *  sync writes it (raw HK wall-clock text). */
async function seedPickingOrder(orderNo: string, deliveryTimestamp: string | null): Promise<string> {
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo, customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 10 }],
  });
  if (deliveryTimestamp !== null) {
    await client.db.execute(
      sql`UPDATE picking_orders SET delivery_date = ${deliveryTimestamp}::timestamp WHERE id = ${orderId}`
    );
  }
  return orderId;
}

test("GET /picking-orders renders an end-of-day delivery_date as its stored calendar day", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  // HK end-of-day 2026-12-08, as the upstream sync stores it (wall-clock):
  const id = await seedPickingOrder("SO-DD-EOD", "2026-12-08 23:59:00");

  const list = await (await req("/picking-orders")).json();
  const row = list.rows.find((r: { id: string }) => r.id === id);
  assert.ok(row, "seeded order in list");
  assert.equal(row.deliveryDate, "2026-12-08");

  const detail = await (await req(`/picking-orders/${id}`)).json();
  assert.equal(detail.deliveryDate, "2026-12-08");
});

test("GET /picking-orders renders midnight-stored delivery_date unchanged", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const id = await seedPickingOrder("SO-DD-MIDNIGHT", "2026-12-08 00:00:00");

  const list = await (await req("/picking-orders")).json();
  const row = list.rows.find((r: { id: string }) => r.id === id);
  assert.equal(row.deliveryDate, "2026-12-08");
});

test("delivery-date range filter matches the date-only value", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const id = await seedPickingOrder("SO-DD-FILTER", "2026-12-08 23:59:00");

  const inRange = await (
    await req("/picking-orders?deliveryDateFrom=2026-12-08&deliveryDateTo=2026-12-08")
  ).json();
  assert.ok(
    inRange.rows.some((r: { id: string }) => r.id === id),
    "HK-day 2026-12-08 order is inside its own day's range"
  );
  const nextDay = await (await req("/picking-orders?deliveryDateFrom=2026-12-09")).json();
  assert.ok(
    !nextDay.rows.some((r: { id: string }) => r.id === id),
    "the order is not inside the next day's range"
  );
});

test("GET /receiving-orders renders a UTC-shifted delivery_date as its calendar day", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM receiving_orders`);
  const batchNo = "DD-SHIFT-01";
  await insertReceivingOrder(client.db, batchNo, {
    order: { supplierCode: "DAITO", deliveryDate: "2026-12-08" },
    invoices: [{ invoiceNo: "INV-DD-1", totalCtn: 1, items: [] }],
  });
  // Receiving orders keep the OTHER convention: the external sync writes the
  // UTC wall-clock, and businessDateText still renders the HK business day.
  await client.db.execute(
    sql`UPDATE receiving_orders SET delivery_date = '2026-12-07 16:00:00'::timestamp WHERE batch_no = ${batchNo}`
  );

  const list = await (await req("/receiving-orders")).json();
  const row = list.rows.find((r: { batchNo: string }) => r.batchNo === batchNo);
  assert.ok(row, "seeded receiving order in list");
  assert.equal(row.deliveryDate, "2026-12-08");
});
