// PDA CN manual receiving (手動收貨) route (spec
// docs/superpowers/specs/2026-10-27-manual-receiving-pda-design.md): config
// gate, payload validation, and the one-tx commit — _cn order (in_hand) + ONE
// branded invoice + items (po_no → org/sub rules) + put-away task + audit
// rows. No DocPal workflow is involved, so no fake workflow server is needed.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { _setCnReceivingForTests, _resetFlowConfigForTests } from "../config.js";
import { queryAll, queryGet } from "../db/query.js";
import { deriveCnManualOrgSub, nextCnBrandedNo } from "../db/receivingCn.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;
// dotenv (via seed.ts) loads the local apps/backend/.env — on an SZ dev
// checkout WAREHOUSE_CODE=sz would re-seed the SZ world and prefix every
// generated number SZ- instead of the HK- default these tests assert. Stamp
// the default explicitly (same pattern as bugReports/pickingList tests).
process.env.WAREHOUSE_CODE = "hk";

let client: TestDb;
let app: (typeof import("../index.js"))["app"];

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
  _setCnReceivingForTests(true); // the route 404s while the receiving-cn step is off
});

after(() => {
  _resetFlowConfigForTests();
});

async function login(username: string, password: string): Promise<string> {
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token as string;
}

/** The po_no prefix rules write org/sub pairs the item FK needs in org_info. */
async function seedOrgInfoPairs() {
  for (const [id, orgId, sub] of [
    ["test-orginfo-mr-1", 14, "GZSZ"],
    ["test-orginfo-mr-2", 7, "SZSZ1"],
    ["test-orginfo-mr-3", 7, "STORE1"],
  ] as const) {
    await client.db.execute(
      sql`INSERT INTO org_info (id, org_id, secondary_inventory_name) VALUES (${id}, ${orgId}, ${sub})
          ON CONFLICT ON CONSTRAINT org_info_org_subinv_unique DO NOTHING`
    );
  }
}

test("deriveCnManualOrgSub: default po-prefix rules (hk) vs the SH override", async () => {
  const previous = process.env.WAREHOUSE_CODE;
  try {
    delete process.env.WAREHOUSE_CODE;
    assert.deepEqual(deriveCnManualOrgSub("329063176T3"), { orgId: 14, subInventoryCode: "GZSZ" });
    assert.deepEqual(deriveCnManualOrgSub("319000001T1"), { orgId: 7, subInventoryCode: "SZSZ1" });
    assert.deepEqual(deriveCnManualOrgSub("311000001T1"), { orgId: 7, subInventoryCode: "STORE1" });

    process.env.WAREHOUSE_CODE = "sh";
    // Every order lands in 5/SHSH1 on SH — the prefix table is skipped.
    assert.deepEqual(deriveCnManualOrgSub("329063176T3"), { orgId: 5, subInventoryCode: "SHSH1" });
    assert.deepEqual(deriveCnManualOrgSub("311000001T1"), { orgId: 5, subInventoryCode: "SHSH1" });

    process.env.WAREHOUSE_CODE = "sz"; // other warehouses keep the prefix rules
    assert.deepEqual(deriveCnManualOrgSub("329063176T3"), { orgId: 14, subInventoryCode: "GZSZ" });
  } finally {
    if (previous === undefined) delete process.env.WAREHOUSE_CODE;
    else process.env.WAREHOUSE_CODE = previous;
  }
});

const VALID_BODY = {
  orders: [
    {
      orderNo: "329063176T3", // → org 14 / GZSZ
      items: [
        {
          partNo: "RK73B1JTTD181G",
          wclItemNo: "RK73B1JTTD181G",
          qty: 30000,
          dateCode: "2641",
          lotCode: "L1",
          coo: "JP",
          supplierCode: "KOA",
          brand: "KOA",
          raw: ":RAW-LABEL-1:",
        },
        { partNo: "RK73H1JTTD1002F", qty: "5000", dateCode: "2640", supplierCode: "KOA", brand: "KOA" },
      ],
    },
    {
      orderNo: "319000001T1", // → org 7 / SZSZ1
      items: [{ partNo: "UNKNOWN-PART-9", qty: 100, supplierCode: "KOA", brand: "KOA" }],
    },
  ],
};

async function postManual(token: string, body: unknown) {
  return app.request("/receiving-cn/manual-receipts", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("config gate: 404 while the receiving-cn step is off", async () => {
  await reseed(client);
  _setCnReceivingForTests(false);
  try {
    const token = await login("operator", "DocPal2026!");
    const res = await postManual(token, VALID_BODY);
    assert.equal(res.status, 404);
    assert.match(await res.text(), /not_found/);
  } finally {
    _setCnReceivingForTests(true);
  }
});

test("validation: shape errors → 400 invalid_payload", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const cases: unknown[] = [
    {},
    { orders: [] },
    { orders: "nope" },
    { orders: [{ items: [{ partNo: "X", qty: 1 }] }] }, // missing orderNo
    { orders: [{ orderNo: "  ", items: [{ partNo: "X", qty: 1 }] }] }, // blank orderNo
    { orders: [{ orderNo: "A", items: [] }] }, // no items
    { orders: [{ orderNo: "A", items: [{ qty: 1 }] }] }, // missing partNo
    { orders: [{ orderNo: "A", items: [{ partNo: "X", qty: 0 }] }] },
    { orders: [{ orderNo: "A", items: [{ partNo: "X", qty: 1.5 }] }] },
    { orders: [{ orderNo: "A", items: [{ partNo: "X", qty: "abc" }] }] },
    { orders: [{ orderNo: "A", items: [{ partNo: "X", qty: 1, dateCode: 42 }] }] }, // non-string field
    // duplicate orderNo — space/case-insensitive
    {
      orders: [
        { orderNo: "329063176T3", items: [{ partNo: "X", qty: 1, brand: "KOA" }] },
        { orderNo: "329063176t3 ", items: [{ partNo: "Y", qty: 1, brand: "KOA" }] },
      ],
    },
  ];
  for (const body of cases) {
    const res = await postManual(token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(await res.text(), /invalid_payload/);
  }
});

test("validation: first item without a brand → 400 invalid_payload", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const res = await postManual(token, {
    orders: [{ orderNo: "329063176T3", items: [{ partNo: "X", qty: 1 }] }],
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /invalid_payload/);
});

test("happy path: one order + ONE branded invoice; batch_no = invoice_no; items carry po_no + derived org/sub", async () => {
  await reseed(client);
  await seedOrgInfoPairs();
  const token = await login("operator", "DocPal2026!");
  const res = await postManual(token, VALID_BODY);
  assert.equal(res.status, 201);
  const created = (await res.json()) as { id: string; batchNo: string; putAwayTaskId: string };
  assert.match(created.batchNo, /^HK-KOA-\d{8}-01$/); // [WH]-[brand]-yyyymmdd-[seq]
  assert.ok(created.putAwayTaskId);

  const order = await queryGet<{
    batchNo: string;
    status: string;
    orgId: number;
    deliveryDate: string | null;
    arrivedAt: string | null;
    arrivedByName: string;
  }>(
    client.db,
    sql`SELECT ro.batch_no AS "batchNo", ro.status, ro.org_id AS "orgId",
               ro.delivery_date::text AS "deliveryDate", ro.arrived_at AS "arrivedAt",
               u.display_name AS "arrivedByName"
        FROM receiving_orders_cn ro LEFT JOIN users u ON u.id = ro.arrived_by
        WHERE ro.id = ${created.id}`
  );
  assert.equal(order!.batchNo, created.batchNo);
  assert.equal(order!.status, "in_hand"); // confirm IS the receipt moment
  assert.equal(order!.orgId, 14); // first po_no (329…) → org 14
  assert.ok(order!.deliveryDate); // = the creation day at 00:00:00
  assert.match(order!.deliveryDate!, /^\d{4}-\d{2}-\d{2} 00:00:00$/);
  assert.equal(order!.deliveryDate!.slice(0, 10).replace(/-/g, ""), created.batchNo.slice(7, 15)); // same day as the invoice no
  assert.ok(order!.arrivedAt);
  assert.equal(order!.arrivedByName, "Demo Operator");

  // Exactly ONE invoice for the whole task, invoice_no = batch_no.
  const invoices = await queryAll<{ invoiceNo: string; totalQty: number | null; deliveryDate: string | null }>(
    client.db,
    sql`SELECT invoice_no AS "invoiceNo", total_qty AS "totalQty",
                delivery_date::text AS "deliveryDate"
        FROM receiving_invoices_cn WHERE receiving_order_id = ${created.id}`
  );
  assert.equal(invoices.length, 1);
  assert.equal(invoices[0].invoiceNo, created.batchNo);
  assert.equal(invoices[0].totalQty, 35100);
  // invoices carry the delivery date too (was left NULL pre-2026-11-07)
  assert.equal(invoices[0].deliveryDate, order!.deliveryDate);

  const items = await queryAll<{
    partNo: string;
    wclItemNo: string | null;
    poNo: string | null;
    lineQty: number;
    receivedQty: number;
    dateCode: string | null;
    orgId: number;
    subInventoryCode: string | null;
    additionalData: Record<string, unknown> | null;
  }>(
    client.db,
    sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo", po_no AS "poNo",
               line_qty AS "lineQty", received_qty AS "receivedQty", date_code AS "dateCode",
               org_id AS "orgId", sub_inventory_code AS "subInventoryCode",
               additional_data AS "additionalData"
        FROM receiving_invoice_items_cn
        WHERE receiving_invoice_id IN (SELECT id FROM receiving_invoices_cn WHERE receiving_order_id = ${created.id})
        ORDER BY created_date, part_no`
  );
  assert.equal(items.length, 3);
  // The user's order numbers are the items' po_no, driving org/sub.
  assert.equal(items[0].poNo, "329063176T3");
  assert.equal(items[0].orgId, 14);
  assert.equal(items[0].subInventoryCode, "GZSZ");
  assert.equal(items[0].wclItemNo, "RK73B1JTTD181G"); // client-provided wins
  assert.equal(items[0].lineQty, 30000);
  assert.equal(items[0].receivedQty, 30000);
  assert.equal(items[0].additionalData?.source, "manual");
  assert.equal(items[0].additionalData?.raw, ":RAW-LABEL-1:");
  assert.equal(items[0].additionalData?.supplierCode, "KOA");
  assert.equal(items[1].receivedQty, 5000); // qty coerced from the string "5000"
  assert.equal(items[1].wclItemNo, "RK73H1JTTD1002F"); // server-resolved from parts
  assert.equal(items[2].poNo, "319000001T1");
  assert.equal(items[2].orgId, 7);
  assert.equal(items[2].subInventoryCode, "SZSZ1");
  assert.equal(items[2].wclItemNo, null); // unmatched part stays text-only

  // Mixed item pairs → NULL pair on the task, org fallback = the order's org.
  const task = await queryGet<{ id: string; status: string; orgId: number | null; subInventoryCode: string | null }>(
    client.db,
    sql`SELECT id, status, org_id AS "orgId", sub_inventory_code AS "subInventoryCode"
        FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${created.id}`
  );
  assert.equal(task!.id, created.putAwayTaskId);
  assert.equal(task!.status, "pending");
  assert.equal(task!.orgId, 14);
  assert.equal(task!.subInventoryCode, null);

  const logs = await queryAll<{ entityType: string; toState: string; metadata: Record<string, unknown> }>(
    client.db,
    sql`SELECT entity_type AS "entityType", to_state AS "toState", metadata FROM transaction_logs
        WHERE (entity_type = 'receiving_order_cn' AND entity_id = ${created.id})
           OR (entity_type = 'put_away_task_cn' AND entity_id = ${created.putAwayTaskId})
        ORDER BY created_date, entity_type`
  );
  assert.deepEqual(
    logs.map((l) => [l.entityType, l.toState]),
    [
      ["put_away_task_cn", "pending"],
      ["receiving_order_cn", "in_hand"],
    ]
  );
  assert.equal(logs.find((l) => l.entityType === "receiving_order_cn")!.metadata.source, "manual");
  assert.deepEqual(
    logs.find((l) => l.entityType === "receiving_order_cn")!.metadata.orderNos,
    ["329063176T3", "319000001T1"]
  );

  // The order is immediately visible in the admin CN order list (no workflow).
  const adminToken = await login("admin", "DocPalAdmin2026!");
  const list = await app.request("/admin/receiving-cn/orders", { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(list.status, 200);
  const listBody = (await list.json()) as { rows: { batchNo: string; status: string; putAwayStatus: string | null }[] };
  const row = listBody.rows.find((r) => r.batchNo === created.batchNo);
  assert.ok(row);
  assert.equal(row!.status, "in_hand");
  assert.equal(row!.putAwayStatus, "pending");
});

test("invoice seq: the second same-brand receipt of the day gets -02; uniform pair lands on the task", async () => {
  await reseed(client);
  await seedOrgInfoPairs();
  const token = await login("operator", "DocPal2026!");
  const body = {
    orders: [{ orderNo: "329000000T0", items: [{ partNo: "RK73B1JTTD181G", qty: 10, brand: "KOA", supplierCode: "KOA" }] }],
  };
  const first = (await (await postManual(token, body)).json()) as { batchNo: string; putAwayTaskId: string };
  const second = (await (await postManual(token, body)).json()) as { batchNo: string; putAwayTaskId: string };
  assert.match(first.batchNo, /^HK-KOA-\d{8}-01$/);
  assert.match(second.batchNo, /^HK-KOA-\d{8}-02$/);
  assert.notEqual(first.batchNo, second.batchNo);

  // All items share one org/sub pair → the task carries it directly.
  const task = await queryGet<{ orgId: number | null; subInventoryCode: string | null }>(
    client.db,
    sql`SELECT org_id AS "orgId", sub_inventory_code AS "subInventoryCode" FROM put_away_tasks_cn WHERE id = ${first.putAwayTaskId}`
  );
  assert.equal(task!.orgId, 14);
  assert.equal(task!.subInventoryCode, "GZSZ");
});

test("po_no prefix rules: unmatched prefix falls back to org 7 / STORE1", async () => {
  await reseed(client);
  await seedOrgInfoPairs();
  const token = await login("operator", "DocPal2026!");
  const res = await postManual(token, {
    orders: [{ orderNo: "999-UNKNOWN", items: [{ partNo: "X", qty: 5, brand: "KOA" }] }],
  });
  assert.equal(res.status, 201);
  const created = (await res.json()) as { id: string };
  const item = await queryGet<{ orgId: number; subInventoryCode: string }>(
    client.db,
    sql`SELECT rii.org_id AS "orgId", rii.sub_inventory_code AS "subInventoryCode"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${created.id}`
  );
  assert.equal(item!.orgId, 7);
  assert.equal(item!.subInventoryCode, "STORE1");
});

test("parts master is authoritative: a TE bare-MPN scan stores the canonical wrapped keys", async () => {
  await reseed(client);
  await seedOrgInfoPairs();
  // Master carries the wrapped TE keys; the label scans the bare MPN and the
  // client guesses the wrong single-brand wcl shape (TE/<mpn>).
  await client.db.execute(
    sql`INSERT INTO parts (id, brand, part_no, wcl_item_no, description)
        VALUES ('part-cn-te-1', 'TE', 'AMP(5172070-CN)', 'TE-AMP(5172070-CN)', 'TE manual receiving test part')
        ON CONFLICT DO NOTHING`
  );
  const token = await login("operator", "DocPal2026!");
  const res = await postManual(token, {
    orders: [
      {
        orderNo: "329063176T3",
        items: [{ partNo: "5172070-CN", wclItemNo: "TE/5172070-CN", qty: 720, brand: "TE" }],
      },
    ],
  });
  assert.equal(res.status, 201);
  const created = (await res.json()) as { id: string };
  const item = await queryGet<{ partNo: string; wclItemNo: string | null }>(
    client.db,
    sql`SELECT rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${created.id}`
  );
  assert.equal(item!.partNo, "AMP(5172070-CN)");
  assert.equal(item!.wclItemNo, "TE-AMP(5172070-CN)");
});

test("numbering race: two concurrent txs reserving + inserting get distinct seqs (advisory lock)", async () => {
  await reseed(client);
  // Both txs run the full reserve+insert pattern concurrently — without the
  // pg_advisory_xact_lock inside nextCnBrandedNo, both MAX reads see the same
  // max and both take seq+1 (the reported batch-no race).
  const results = await Promise.all(
    [1, 2].map((n) =>
      client.db.transaction(async (tx) => {
        const no = await nextCnBrandedNo(tx, "RACE", new Date("2026-01-15T00:00:00Z"));
        await tx.execute(
          sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id)
              VALUES (${`cn-race-${n}`}, ${no}, 'pending', 2)`
        );
        return no;
      })
    )
  );
  assert.notEqual(results[0], results[1]);
  assert.match(results[0]!, /^HK-RACE-20260115-\d+$/);
  assert.match(results[1]!, /^HK-RACE-20260115-\d+$/);
  const seqs = results.map((r) => Number(r!.split("-")[3]!)).sort((a, b) => a - b);
  assert.deepEqual(seqs, [seqs[0], seqs[0] + 1]); // consecutive, no gap/collision
});

test("numbering: WAREHOUSE_CODE prefixes every generated number; legacy unprefixed rows restart the sequence", async () => {
  await reseed(client);
  const prev = process.env.WAREHOUSE_CODE;
  process.env.WAREHOUSE_CODE = "sz";
  try {
    // A pre-prefix SZ row in the old unprefixed shape must NOT seed the new
    // sequence — the prefixed namespace starts fresh (the strings differ).
    await client.db.execute(
      sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id)
          VALUES ('cn-legacy-1', 'TE-20260115-07', 'pending', 2)`
    );
    const branded = await client.db.transaction(async (tx) => {
      const no = await nextCnBrandedNo(tx, "TE", new Date("2026-01-15T00:00:00Z"));
      await tx.execute(
        sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id)
            VALUES ('cn-new-1', ${no}, 'pending', 2)`
      );
      return no;
    });
    assert.equal(branded, "SZ-TE-20260115-01");
    // Same-day second reservation takes seq 2; the truck namespace is
    // prefixed too and independent of the branded seq.
    const branded2 = await nextCnBrandedNo(client.db, "TE", new Date("2026-01-15T00:00:00Z"));
    assert.equal(branded2, "SZ-TE-20260115-02");
  } finally {
    if (prev === undefined) delete process.env.WAREHOUSE_CODE;
    else process.env.WAREHOUSE_CODE = prev;
  }
});
