// Route-level tests for GET /admin/ad-hoc-put-aways/export — the admin list
// page's "Export to Excel": item-granularity inventory import template
// (owner decision 2026-12-13, replaces the old batch summary export).
// ALL matching items, 11 template columns, one row per items-jsonb entry.
// Dynamic app import so DATABASE_URL points at the test DB first (same
// pattern as custItemLookup.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;
let adminUserId: string;
let adminDisplayName: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
  const users = await client.db.execute(sql`SELECT id, display_name FROM users WHERE username = 'admin'`);
  adminUserId = (users[0] as { id: string }).id;
  adminDisplayName = (users[0] as { display_name: string }).display_name;
});

async function getExport(query = "") {
  return app.request(`/admin/ad-hoc-put-aways/export${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function seedBatch(opts: {
  id: string;
  brand: string;
  shelfCode: string;
  createdDate: string;
  items: Array<{
    partNo: string;
    wclItemNo: string | null;
    qty: number;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    serialNo?: string | null;
  }>;
}) {
  const { id, brand, shelfCode, createdDate, items } = opts;
  await client.db.execute(sql`
    INSERT INTO shelves (id, code, created_date, last_update_date)
    VALUES (${"SHELF-" + id}, ${shelfCode}, now(), now())
    ON CONFLICT (code) DO NOTHING
  `);
  const totalQty = items.reduce((s, i) => s + i.qty, 0);
  await client.db.execute(sql`
    INSERT INTO ad_hoc_put_aways
      (id, brand, shelf_code, org_id, sub_inventory_code, total_qty, item_count, items, actor_id, created_date, last_update_date)
    VALUES (${id}, ${brand}, ${shelfCode}, 2, 'STORE1', ${totalQty}, ${items.length}, ${JSON.stringify(items)}::jsonb, ${adminUserId}, ${createdDate}::timestamp, now())
  `);
}

async function seedScenario() {
  await client.db.execute(sql`DELETE FROM ad_hoc_put_aways WHERE id LIKE 'AHP-%'`);
  // Newest first in the export: AHP-3 (1 item) → AHP-2 (1 item) → AHP-1
  // (2 items — proves one batch expands to multiple rows, in array order).
  await seedBatch({
    id: "AHP-1", brand: "KOA", shelfCode: "A0405", createdDate: "2026-12-01 10:00:00",
    items: [
      { partNo: "P-1", wclItemNo: "KOA/R-1K", qty: 10, dateCode: "2650", lotCode: "LOT-1", coo: "JP", cow: null, serialNo: null },
      { partNo: "P-2", wclItemNo: "KOA/R-10K", qty: 20, dateCode: "2651", lotCode: null, coo: "JP", cow: "CN", serialNo: null },
    ],
  });
  await seedBatch({
    id: "AHP-2", brand: "YAGEO", shelfCode: "A0405", createdDate: "2026-12-05 12:00:00",
    items: [
      { partNo: "P-3", wclItemNo: "YAGEO/C-100N", qty: 5, dateCode: "2650", lotCode: "LOT-2", coo: null, cow: null, serialNo: null },
    ],
  });
  await seedBatch({
    id: "AHP-3", brand: "KOA", shelfCode: "B0102", createdDate: "2026-12-10 08:00:00",
    items: [
      { partNo: "P-4", wclItemNo: null, qty: 7, dateCode: null, lotCode: "LOT-3", coo: "JP", cow: null, serialNo: null },
    ],
  });
}

/** Read the export response as an xlsx and return { headers, rows } (arrays of strings/values). */
async function readSheet(res: Response) {
  assert.equal(res.status, 200);
  assert.match(
    res.headers.get("Content-Type") ?? "",
    /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/
  );
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const ws = wb.worksheets[0];
  const headers = (ws.getRow(1).values as unknown[]).slice(1) as string[];
  const rows: unknown[][] = [];
  ws.eachRow((row, i) => {
    if (i > 1) rows.push((row.values as unknown[]).slice(1));
  });
  return { headers, rows };
}

test("export: 11-column inventory import template header, exact wording", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport();
  const { headers } = await readSheet(res);
  assert.deepEqual(headers, [
    "Shelf", "WCL Item No", "QTY", "LotNo", "Date Code", "COO", "COW",
    "Drawing No", "Operator", "From Sub Inventory", "To Sub Inventory",
  ]);
});

test("export: item granularity — one batch with two items yields two rows", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport();
  const { rows } = await readSheet(res);
  // 1 + 1 + 2 items = 4 rows total, batches newest first, items in array order.
  assert.equal(rows.length, 4);
  const [r3, r2, r1a, r1b] = rows;
  // AHP-3 (KOA, B0102): wclItemNo/dateCode empty, stored strings verbatim.
  assert.equal(r3[0], "B0102");
  assert.equal(r3[1] ?? null, null);
  assert.equal(r3[2], 7);
  assert.equal(r3[4] ?? null, null);
  // AHP-2 (YAGEO, A0405).
  assert.equal(r2[0], "A0405");
  assert.equal(r2[1], "YAGEO/C-100N");
  assert.equal(r2[2], 5);
  assert.equal(r2[3], "LOT-2");
  assert.equal(r2[4], "2650");
  // AHP-1's two items keep their stored array order.
  assert.equal(r1a[1], "KOA/R-1K");
  assert.equal(r1a[2], 10);
  assert.equal(r1a[3], "LOT-1");
  assert.equal(r1a[4], "2650");
  assert.equal(r1a[5], "JP");
  assert.equal(r1a[6] ?? null, null);
  assert.equal(r1b[1], "KOA/R-10K");
  assert.equal(r1b[2], 20);
  assert.equal(r1b[6], "CN");
  // From Sub Inventory = the batch's sub inventory; To Sub Inventory blank.
  for (const r of [r3, r2, r1a, r1b]) {
    assert.equal(r[9], "STORE1");
    assert.equal(r[10] ?? null, null);
    // Drawing No always blank (owner decision).
    assert.equal(r[7] ?? null, null);
  }
});

test("export: Operator column carries the users.display_name (LEFT JOIN actorName)", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport();
  const { rows } = await readSheet(res);
  for (const r of rows) assert.equal(r[8], adminDisplayName);
});

test("export: missing users row leaves Operator blank (no actorId fallback)", async () => {
  await reseed(client);
  await seedScenario();
  // No FK path to a dangling actor_id in prod, but a deleted user is
  // possible (LEFT JOIN miss) — bypass the FK like a historical row would.
  await client.db.execute(sql`ALTER TABLE ad_hoc_put_aways DISABLE TRIGGER ALL`);
  try {
    await client.db.execute(sql`
      UPDATE ad_hoc_put_aways SET actor_id = 'ghost-user' WHERE id = 'AHP-2'
    `);
  } finally {
    await client.db.execute(sql`ALTER TABLE ad_hoc_put_aways ENABLE TRIGGER ALL`);
  }
  const res = await getExport();
  const { rows } = await readSheet(res);
  // AHP-2's single item = the row right after AHP-3's.
  assert.equal(rows[0][0], "B0102");
  assert.equal(rows[1][0], "A0405");
  assert.equal(rows[1][8] ?? null, null);
});

test("export: filename carries today's date", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport();
  assert.match(
    res.headers.get("Content-Disposition") ?? "",
    new RegExp(`inventory-import-${new Date().toISOString().slice(0, 10)}\\.xlsx`)
  );
});

test("export: supplier filter accepts the page's supplierCode param", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?supplierCode=KOA");
  const { rows } = await readSheet(res);
  // AHP-3's item then AHP-1's two items.
  assert.deepEqual(
    rows.map((r) => r[2]),
    [7, 10, 20]
  );
});

test("export: legacy brand param filters the same way", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?brand=YAGEO");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[1]),
    ["YAGEO/C-100N"]
  );
});

test("export: shelf filter", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?shelfCode=B0102");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[1] ?? null),
    [null]
  );
  assert.deepEqual(
    rows.map((r) => r[2]),
    [7]
  );
});

test("export: date range from/to", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?from=2026-12-02&to=2026-12-09");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[1]),
    ["YAGEO/C-100N"]
  );
});

test("export: combined filters AND together", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?supplierCode=KOA&shelfCode=B0102");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[2]),
    [7]
  );
});

test("list route: supplierCode param now filters (BUG-049 filter half)", async () => {
  await reseed(client);
  await seedScenario();
  const res = await app.request("/admin/ad-hoc-put-aways?supplierCode=YAGEO", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const { rows, total } = await res.json();
  assert.equal(total, 1);
  assert.equal(rows[0].id, "AHP-2");
  assert.equal(rows[0].brand, "YAGEO");
  // display_name via LEFT JOIN users, actorId kept for fallback.
  assert.equal(rows[0].actorName, adminDisplayName);
  assert.equal(rows[0].actorId, adminUserId);
});

test("detail route: actorName joins users.display_name", async () => {
  await reseed(client);
  await seedScenario();
  const res = await app.request("/admin/ad-hoc-put-aways/AHP-1", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const detail = await res.json();
  assert.equal(detail.actorName, adminDisplayName);
  assert.equal(detail.actorId, adminUserId);
});

test("export: /export is not swallowed by the /:id detail route", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport();
  // The detail route would 404 on id "export"; the export never hits it.
  assert.equal(res.status, 200);
  const detail = await app.request("/admin/ad-hoc-put-aways/export", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(detail.status, 200);
});
