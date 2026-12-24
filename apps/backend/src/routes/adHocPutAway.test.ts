// Route-level guard test for POST /ad-hoc-put-away (owner 2026-12-31):
// every committed item must carry a date code — the PDA pre-gates with the
// supplement dialog (MissingDateCodeDialog), this 400 is the anti-bypass
// guard (whitespace-only counts as missing). The domain module still
// accepts NULL (spec 2026-10-22) — the gate lives on the route body
// validation only, like the other per-item checks.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../index.js"))["app"];
let token = "";

const TEST_SHELF_CODE = "A-01-01";
const TEST_PART_NO = "PART-DATECODE-001";
const TEST_WCL_ITEM_NO = "WCL-DATECODE-001";
const TEST_ORG_ID = 2;
const TEST_SUB_INVENTORY = "MAIN";

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "operator", password: "DocPal2026!" }),
  });
  assert.equal(res.status, 200);
  token = (await res.json()).token;

  // Reference rows for the commit path (same shape as the domain test).
  await client.db.execute(sql`
    INSERT INTO shelves (id, code, created_date, last_update_date)
    VALUES ('shelf-datecode-test', ${TEST_SHELF_CODE}, now(), now())
    ON CONFLICT DO NOTHING
  `);
  await client.db.execute(sql`
    INSERT INTO parts (id, brand, part_no, wcl_item_no, description, creation_date, last_update_date)
    VALUES ('part-datecode-test', 'TEST', ${TEST_PART_NO}, ${TEST_WCL_ITEM_NO}, 'Date-code gate test part', now(), now())
    ON CONFLICT DO NOTHING
  `);
  await client.db.execute(sql`
    INSERT INTO org_info (id, org_id, secondary_inventory_name, creation_date, last_update_date)
    VALUES ('org-datecode-test', ${TEST_ORG_ID}, ${TEST_SUB_INVENTORY}, now(), now())
    ON CONFLICT DO NOTHING
  `);
});

after(async () => {
  await client.db.execute(sql`DELETE FROM inventory_transactions WHERE reference_type = 'ad_hoc_put_away'`);
  await client.db.execute(sql`DELETE FROM ad_hoc_put_aways`);
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE part_no = ${TEST_PART_NO}`);
  await client.end?.();
});

function item(dateCode: string | null) {
  return {
    partNo: TEST_PART_NO,
    wclItemNo: TEST_WCL_ITEM_NO,
    qty: 5,
    dateCode,
    lotCode: null,
    coo: null,
    cow: null,
    serialNo: null,
    orgId: TEST_ORG_ID,
    subInventoryCode: TEST_SUB_INVENTORY,
  };
}

async function post(items: unknown[]) {
  return app.request("/ad-hoc-put-away", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ brand: "TEST", shelfCode: TEST_SHELF_CODE, items }),
  });
}

test("commits an item that carries a date code", async () => {
  const res = await post([item("2640")]);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.itemCount, 1);
});

test("rejects an item with a NULL date code (400)", async () => {
  const res = await post([item(null)]);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /each item requires a dateCode/);
});

test("rejects an item with a whitespace-only date code (400)", async () => {
  const res = await post([item("   ")]);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /each item requires a dateCode/);
});
