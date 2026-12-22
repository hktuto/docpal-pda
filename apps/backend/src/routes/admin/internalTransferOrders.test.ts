// Route-level tests for GET /admin/internal-transfer-orders/:id?sort=&dir=
// (owner 2026-12-23): the admin detail items-table column sort moved
// server-side — a JS localeCompare disagreed with the DB collation (same
// move as the picking-list ?sort= override, 843c61f7). Whitelisted keys
// ride through to the db layer; unknown keys / bad dir → 400; absent
// params → the payload default order. Dynamic app import so DATABASE_URL
// points at the test DB first (same pattern as pickingList.test.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.WAREHOUSE_CODE = "hk";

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

after(async () => {
  if (!client) return;
  await client.db.execute(sql`DELETE FROM internal_transfer_items`);
  await client.db.execute(sql`DELETE FROM internal_transfer_orders`);
  await client.sql.end();
});

async function insertOrderWithItems(orderNo: string): Promise<string> {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO internal_transfer_orders (id, order_no, status) VALUES (${id}, ${orderNo}, 'pending')`
  );
  await client.db.execute(
    sql`INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, line_number, po_no)
        VALUES (${randomUUID()}, ${id}, 'PART-A', 790000, 1, 'PO-1'),
               (${randomUUID()}, ${id}, 'PART-B', 20000, 2, 'PO-2')`
  );
  return id;
}

function getDetail(id: string, query = "") {
  return app.request(`/admin/internal-transfer-orders/${id}${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

test("detail ?sort=qty&dir=desc orders by numeric value through the route", async () => {
  const id = await insertOrderWithItems("ITO-RT-SORT");
  const res = await getDetail(id, "?sort=qty&dir=desc");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual((body.items as { partNo: string }[]).map((i) => i.partNo), ["PART-A", "PART-B"]);
});

test("detail ?sort= unknown key → 400 listing the whitelist", async () => {
  const id = await insertOrderWithItems("ITO-RT-BADKEY");
  const res = await getDetail(id, "?sort=promisedQty");
  assert.equal(res.status, 400);
  const message = await res.text();
  assert.match(message, /invalid sort/);
  assert.match(message, /lineNumber/);
});

test("detail ?dir= bad value → 400, also when sent without sort", async () => {
  const id = await insertOrderWithItems("ITO-RT-BADDIR");
  const withSort = await getDetail(id, "?sort=qty&dir=up");
  assert.equal(withSort.status, 400);
  const orphan = await getDetail(id, "?dir=up");
  assert.equal(orphan.status, 400);
  // dir=asc|desc without sort is meaningless but valid.
  const orphanOk = await getDetail(id, "?dir=desc");
  assert.equal(orphanOk.status, 200);
});

test("detail without sort params keeps the payload default order", async () => {
  const id = await insertOrderWithItems("ITO-RT-DEFAULT");
  const res = await getDetail(id);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual((body.items as { partNo: string }[]).map((i) => i.partNo), ["PART-A", "PART-B"]);
  // item rows keep the allocation-embed shape the admin table renders.
  assert.ok(Array.isArray((body.items as { allocations: unknown[] }[])[0].allocations));
});
