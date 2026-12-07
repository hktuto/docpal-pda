// Route-level tests for POST /admin/cust-item-lookup (Custom Print Label CSV
// enrichment): (單號, 物料號) → picking_orders.customer_code →
// customer_accounts.account_number → mtl_cross_references.cross_reference,
// plus parts.description. mtl_cross_references is externally-managed (not in
// the Drizzle schema) so the test creates it itself. Dynamic app import so
// DATABASE_URL points at the test DB first (same pattern as
// customerAccounts.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";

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
  await client.db.execute(sql`
    CREATE TABLE IF NOT EXISTS mtl_cross_references (
      description text,
      inv_item_concat_segs text,
      cross_reference bigint
    )
  `);
});

function post(body: unknown) {
  return app.request("/admin/cust-item-lookup", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function seedChain() {
  await client.db.execute(sql`DELETE FROM mtl_cross_references`);
  await client.db.execute(sql`
    INSERT INTO customer_accounts (cust_account_id, party_id, party_name, party_type, account_number, account_status)
    VALUES (9001, 9001, 'LWXY Customer', 'ORGANIZATION', '22058', 'A')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, customer_code, delivery_date)
    VALUES ('test-cl-1', 'HK2610-0450', 'LWXY Customer', '2026-10-30')
  `);
  await client.db.execute(sql`
    INSERT INTO parts (id, brand, part_no, wcl_item_no, description, moq)
    VALUES ('test-cl-p1', 'KOA', 'SG73P2ATTD4701F', 'KOA+SG73P2ATTD 4701F', 'CHIP.RES 0402 100K OHM 1%', 10000)
  `);
  await client.db.execute(sql`
    INSERT INTO mtl_cross_references (description, inv_item_concat_segs, cross_reference)
    VALUES ('22058', 'KOA+SG73P2ATTD 4701F', 28895)
  `);
}

test("cust-item-lookup: full chain resolves custItemNumber + description", async () => {
  await reseed(client);
  await seedChain();
  const res = await post({ lines: [{ orderNo: "HK2610-0450", wclItemNo: "KOA+SG73P2ATTD 4701F" }] });
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.deepEqual(results, [
    {
      orderNo: "HK2610-0450",
      wclItemNo: "KOA+SG73P2ATTD 4701F",
      custItemNumber: "28895",
      partNo: "SG73P2ATTD4701F",
      itemDescription: "CHIP.RES 0402 100K OHM 1%",
      moq: 10000,
      deliveryDate: "2026-10-30",
    },
  ]);
});

test("cust-item-lookup: chain misses resolve to null; description is independent", async () => {
  await reseed(client);
  await seedChain();
  const res = await post({
    lines: [
      { orderNo: "NO-SUCH-ORDER", wclItemNo: "KOA+SG73P2ATTD 4701F" }, // order miss → null cust item, part fields still found
      { orderNo: "HK2610-0450", wclItemNo: "NO-SUCH-PART" }, // cross-ref + part miss → all null
    ],
  });
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.deepEqual(results, [
    {
      orderNo: "NO-SUCH-ORDER",
      wclItemNo: "KOA+SG73P2ATTD 4701F",
      custItemNumber: null,
      partNo: "SG73P2ATTD4701F",
      itemDescription: "CHIP.RES 0402 100K OHM 1%",
      moq: 10000,
      deliveryDate: null,
    },
    {
      orderNo: "HK2610-0450",
      wclItemNo: "NO-SUCH-PART",
      custItemNumber: null,
      partNo: null,
      itemDescription: null,
      moq: null,
      deliveryDate: "2026-10-30",
    },
  ]);
});

test("cust-item-lookup: null parts.moq falls back to description MOQ=", async () => {
  await reseed(client);
  await seedChain();
  await client.db.execute(sql`
    UPDATE parts
    SET moq = NULL, description = 'CHIP.RES 0603 910 OHM 0.5% 1/10W Sn MPQ=5K/R MOQ=5000'
    WHERE id = 'test-cl-p1'
  `);
  const res = await post({ lines: [{ orderNo: "HK2610-0450", wclItemNo: "KOA+SG73P2ATTD 4701F" }] });
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.equal(results[0].moq, 5000);
});

test("cust-item-lookup: null moq and no MOQ= in description returns null", async () => {
  await reseed(client);
  await seedChain();
  await client.db.execute(sql`
    UPDATE parts
    SET moq = NULL, description = 'MOF.RES 47 OHM 5% 1/2W SnCu 2K/BOX'
    WHERE id = 'test-cl-p1'
  `);
  const res = await post({ lines: [{ orderNo: "HK2610-0450", wclItemNo: "KOA+SG73P2ATTD 4701F" }] });
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.equal(results[0].moq, null);
});

// Regression (2026-12): the A4-LWXY label's barcode1 printed nil whenever the
// Oracle chain broke. picking_items.cust_part_no is now the PRIMARY
// CUST_ITEM_NUMBER source; the mtl_cross_references chain is only the
// fallback when the line or the value is missing.
test("cust-item-lookup: picking_items.cust_part_no wins over the cross-ref chain", async () => {
  await reseed(client);
  await seedChain(); // chain alone would resolve 28895
  // VMI-upload convention: part_no = supplier MPN (parts.part_no)
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, cust_part_no)
    VALUES ('test-cl-i1', 'test-cl-1', 'SG73P2ATTD4701F', 100, 'CUST-ITEM-9001')
  `);
  const res = await post({ lines: [{ orderNo: "HK2610-0450", wclItemNo: "KOA+SG73P2ATTD 4701F" }] });
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.equal(results[0].custItemNumber, "CUST-ITEM-9001");
});

test("cust-item-lookup: HK convention — picking_items.part_no holds the wcl_item_no", async () => {
  await reseed(client);
  await seedChain();
  // HK upstream-synced orders store the wcl_item_no itself in part_no
  // (verified on HK remote: 'KOA+RK73H1ETTP 1000F'), so the parts join
  // misses and the direct pi.part_no = 物料號 match must catch the line.
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, cust_part_no)
    VALUES ('test-cl-i1', 'test-cl-1', 'KOA+SG73P2ATTD 4701F', 100, '22058-0028895D')
  `);
  const res = await post({ lines: [{ orderNo: "HK2610-0450", wclItemNo: "KOA+SG73P2ATTD 4701F" }] });
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.equal(results[0].custItemNumber, "22058-0028895D");
});

test("cust-item-lookup: null/empty cust_part_no falls back to the cross-ref chain", async () => {
  await reseed(client);
  await seedChain();
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, cust_part_no)
    VALUES ('test-cl-i1', 'test-cl-1', 'SG73P2ATTD4701F', 100, NULL),
           ('test-cl-i2', 'test-cl-1', 'SG73P2ATTD4701F', 50, '')
  `);
  const res = await post({ lines: [{ orderNo: "HK2610-0450", wclItemNo: "KOA+SG73P2ATTD 4701F" }] });
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.equal(results[0].custItemNumber, "28895");
});

test("cust-item-lookup: rejects invalid payloads", async () => {
  await reseed(client);
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ lines: [] })).status, 400);
  assert.equal((await post({ lines: [{ orderNo: "X" }] })).status, 400);
  assert.equal((await post({ lines: [{ orderNo: 1, wclItemNo: "Y" }] })).status, 400);
});
