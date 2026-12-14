// Route-level tests for GET /admin/ad-hoc-put-aways/export — the admin list
// page's "Export to Excel": ALL batches matching the filters (no pagination),
// xlsx columns mirroring the DataTable. Dynamic app import so DATABASE_URL
// points at the test DB first (same pattern as custItemLookup.test.ts).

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
}) {
  const { id, brand, shelfCode, createdDate } = opts;
  await client.db.execute(sql`
    INSERT INTO shelves (id, code, created_date, last_update_date)
    VALUES (${"SHELF-" + id}, ${shelfCode}, now(), now())
    ON CONFLICT (code) DO NOTHING
  `);
  await client.db.execute(sql`
    INSERT INTO ad_hoc_put_aways
      (id, brand, shelf_code, org_id, sub_inventory_code, total_qty, item_count, items, actor_id, created_date, last_update_date)
    VALUES (${id}, ${brand}, ${shelfCode}, 2, 'STORE1', 30, 3, '[]'::jsonb, ${adminUserId}, ${createdDate}::timestamp, now())
  `);
}

async function seedScenario() {
  await client.db.execute(sql`DELETE FROM ad_hoc_put_aways WHERE id LIKE 'AHP-%'`);
  await seedBatch({ id: "AHP-1", brand: "KOA", shelfCode: "A0405", createdDate: "2026-12-01 10:00:00" });
  await seedBatch({ id: "AHP-2", brand: "YAGEO", shelfCode: "A0405", createdDate: "2026-12-05 12:00:00" });
  await seedBatch({ id: "AHP-3", brand: "KOA", shelfCode: "B0102", createdDate: "2026-12-10 08:00:00" });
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

test("export: all filtered rows, no pagination, columns mirror the DataTable", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport();
  const { headers, rows } = await readSheet(res);
  assert.deepEqual(headers, [
    "ID", "Supplier", "Shelf", "Org", "Sub Inventory",
    "Item Count", "Total Qty", "Actor", "Created Date",
  ]);
  // All three batches, newest first — no pageSize involved.
  assert.deepEqual(
    rows.map((r) => r[0]),
    ["AHP-3", "AHP-2", "AHP-1"]
  );
  const koa = rows.find((r) => r[0] === "AHP-1") as unknown[];
  assert.equal(koa[1], "KOA");
  assert.equal(koa[2], "A0405");
  assert.equal(koa[3], 2);
  assert.equal(koa[4], "STORE1");
  assert.equal(koa[5], 3);
  assert.equal(koa[6], 30);
  // Actor column shows the users.display_name, not the raw actorId.
  assert.equal(koa[7], adminDisplayName);
});

test("export: missing users row falls back to the raw actorId", async () => {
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
  const yageo = rows.find((r) => r[0] === "AHP-2") as unknown[];
  assert.equal(yageo[7], "ghost-user");
});

test("export: filename carries today's date", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport();
  assert.match(
    res.headers.get("Content-Disposition") ?? "",
    new RegExp(`ad-hoc-put-aways-${new Date().toISOString().slice(0, 10)}\\.xlsx`)
  );
});

test("export: supplier filter accepts the page's supplierCode param", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?supplierCode=KOA");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[0]),
    ["AHP-3", "AHP-1"]
  );
});

test("export: legacy brand param filters the same way", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?brand=YAGEO");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[0]),
    ["AHP-2"]
  );
});

test("export: shelf filter", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?shelfCode=B0102");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[0]),
    ["AHP-3"]
  );
});

test("export: date range from/to", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?from=2026-12-02&to=2026-12-09");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[0]),
    ["AHP-2"]
  );
});

test("export: combined filters AND together", async () => {
  await reseed(client);
  await seedScenario();
  const res = await getExport("?supplierCode=KOA&shelfCode=B0102");
  const { rows } = await readSheet(res);
  assert.deepEqual(
    rows.map((r) => r[0]),
    ["AHP-3"]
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
