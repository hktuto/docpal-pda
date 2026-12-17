// Route-level tests for the admin ad-hoc put-away delete + import endpoints
// (owner request 2026-12-18):
//   DELETE /admin/ad-hoc-put-aways/:id — reverses the batch's stock;
//   POST  /admin/ad-hoc-put-aways/import — multipart xlsx in the inventory
//         import template shape → batches + stock, rejected rows reported;
//   GET   /admin/ad-hoc-put-aways/export?template=1 — header-only template.
// Dynamic app import so DATABASE_URL points at the test DB first.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { sql, eq } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { inventoryLots } from "../../db/schema/inventory.js";
import { adHocPutAways } from "../../db/schema/adhocPutaway.js";
import { parts, shelves, subInventories } from "../../db/schema/master.js";
import { newId } from "../../db/id.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;
let adminUserId: string;

const run = `adhocroute-${Date.now().toString(36)}`;
const SHELF = `${run}-SH`;
const SUB = `${run}-SUB`;
const WCL = `${run}-W1`;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
  const users = await client.db.execute(sql`SELECT id FROM users WHERE username = 'admin'`);
  adminUserId = (users[0] as { id: string }).id;
});

after(async () => {
  if (!client) return;
  await client.db.delete(adHocPutAways).where(sql`${adHocPutAways.actorId} = ${adminUserId} AND ${adHocPutAways.shelfCode} = ${SHELF}`);
  await client.db.execute(sql`DELETE FROM inventory_transactions WHERE shelf_code = ${SHELF}`);
  await client.db.delete(inventoryLots).where(sql`wcl_item_no = ${WCL}`);
  await client.db.delete(shelves).where(eq(shelves.code, SHELF));
  await client.db.delete(subInventories).where(sql`${subInventories.secondaryInventoryName} = ${SUB}`);
  await client.db.delete(parts).where(sql`${parts.wclItemNo} = ${WCL}`);
  await client.sql.end();
});

async function buildXlsx(rows: Record<string, string | number | null>[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Inventory Import");
  ws.addRow(["Shelf", "WCL Item No", "QTY", "LotNo", "Date Code", "COO", "COW", "Drawing No", "Operator", "From Sub Inventory", "To Sub Inventory"]);
  for (const r of rows)
    ws.addRow([r.Shelf ?? null, r["WCL Item No"] ?? null, r.QTY ?? null, r.LotNo ?? null, r["Date Code"] ?? null, r.COO ?? null, r.COW ?? null, null, null, r["From Sub Inventory"] ?? null, null]);
  return Buffer.from(await wb.xlsx.writeBuffer()) as unknown as Buffer;
}

async function postImport(buf: Buffer) {
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array(buf)], "inventory-import.xlsx"));
  return app.request("/admin/ad-hoc-put-aways/import", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  });
}

test("import: multipart xlsx → batches + stock, template endpoint emits header-only", async () => {
  await reseed(client);
  await client.db.insert(shelves).values({ id: newId(), code: SHELF, zone: run });
  await client.db.insert(subInventories).values({ id: newId(), orgId: 2, secondaryInventoryName: SUB });
  await client.db.insert(parts).values({ id: newId(), partNo: `${run}-P1`, wclItemNo: WCL, brand: "KOA" });

  // Template endpoint: header-only workbook
  const tpl = await app.request("/admin/ad-hoc-put-aways/export?template=1", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(tpl.status, 200);
  const tplWb = new ExcelJS.Workbook();
  await tplWb.xlsx.load(Buffer.from(await tpl.arrayBuffer()) as unknown as Buffer);
  const tplWs = tplWb.worksheets[0];
  assert.equal(tplWs.rowCount, 1); // header only
  assert.equal(tplWs.getRow(1).getCell(1).value, "Shelf");

  // Import: one valid row (MMYY date code converts), one garbage row
  const res = await postImport(await buildXlsx([
    { Shelf: SHELF, "WCL Item No": WCL, QTY: 25, "Date Code": "0425", "From Sub Inventory": SUB },
    { Shelf: SHELF, "WCL Item No": WCL, QTY: 7, "Date Code": "9999", "From Sub Inventory": SUB },
  ]));
  assert.equal(res.status, 201);
  const report = (await res.json()) as {
    batches: number;
    importedRows: number;
    importedQty: number;
    rejected: { rowNumber: number; reason: string }[];
  };
  assert.equal(report.batches, 1);
  assert.equal(report.importedRows, 1);
  assert.equal(report.importedQty, 25);
  assert.equal(report.rejected.length, 1);
  assert.equal(report.rejected[0].rowNumber, 3);
  assert.match(report.rejected[0].reason, /^invalid_date_code:9999$/);

  // Stock credited through the batch path: lot exists with the converted code
  const lots = await client.db.select().from(inventoryLots).where(eq(inventoryLots.wclItemNo, WCL));
  assert.equal(lots.length, 1);
  assert.equal(lots[0].totalQty, 25);
  assert.equal(lots[0].dateCode, "2516"); // 0425 → week 16 of 2025 (15th anchor)

  // One audit row, batch-level brand from the master
  const audits = await client.db.select().from(adHocPutAways).where(eq(adHocPutAways.actorId, adminUserId));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].brand, "KOA");
  assert.equal(audits[0].shelfCode, SHELF);

  // DELETE the batch → stock + audit row gone
  const del = await app.request(`/admin/ad-hoc-put-aways/${audits[0].id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(del.status, 200);
  const body = (await del.json()) as { lotsDeleted: number; deductedQty: number };
  assert.equal(body.lotsDeleted, 1);
  assert.equal(body.deductedQty, 25);
  const after = await client.db.select().from(inventoryLots).where(eq(inventoryLots.wclItemNo, WCL));
  assert.equal(after.length, 0);
});

test("import: unauthenticated → 401; missing file → 400; wrong extension → 400", async () => {
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array(await buildXlsx([]))], "x.xlsx"));
  const noAuth = await app.request("/admin/ad-hoc-put-aways/import", { method: "POST", body: fd });
  assert.equal(noAuth.status, 401);

  const noFile = await app.request("/admin/ad-hoc-put-aways/import", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: new FormData(),
  });
  assert.equal(noFile.status, 400);

  const badFd = new FormData();
  badFd.append("file", new File([new Uint8Array([1, 2, 3])], "x.csv"));
  const badExt = await app.request("/admin/ad-hoc-put-aways/import", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: badFd,
  });
  assert.equal(badExt.status, 400);
});

test("delete: unknown batch id → 404", async () => {
  const res = await app.request("/admin/ad-hoc-put-aways/does-not-exist", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 404);
});
