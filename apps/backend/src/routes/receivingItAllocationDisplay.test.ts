// Regression tests for the internal-transfer allocation display on the
// receiving order (owner bug 2026-12-17): the receiving detail allocation
// tooltip and the live shipper download only joined `allocations`
// (picking), so internal_transfer_allocations (ita) reservations were
// invisible. Display spec:
//   - transfer item promised to a picking order (allocations.
//     internal_transfer_item_id — divert) → show the PICKING order's number;
//   - pure transfer reservation → show the TRANSFER order's own number.
// Pattern follows receivingDetail.test.ts / receivingShipper.test.ts:
// DATABASE_URL points at the test database before src/index.js is imported.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import ExcelJS from "exceljs";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { queryGet, queryRun } from "../db/query.js";
import { insertReceivingOrder, insertPickingOrder } from "../db/test-fixtures.js";
import { newId } from "../db/id.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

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

async function insertTransferOrder(orderNo: string): Promise<string> {
  const id = randomUUID();
  await queryRun(
    client.db,
    sql`INSERT INTO internal_transfer_orders (id, order_no, from_org_id, from_sub_inventory_code, to_org_id, to_sub_inventory_code, status, priority_seq, created_date, last_update_date)
        VALUES (${id}, ${orderNo}, 2, 'STORE1', 5, NULL, 'allocated', 0, now(), now())`
  );
  return id;
}

async function insertTransferItem(transferOrderId: string, partNo: string, qty: number): Promise<string> {
  const id = randomUUID();
  await queryRun(
    client.db,
    sql`INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, line_number, created_date, last_update_date)
        VALUES (${id}, ${transferOrderId}, ${partNo}, ${qty}, 1, now(), now())`
  );
  return id;
}

async function insertIta(
  transferItemId: string,
  qty: number,
  source: { receivingInvoiceItemId?: string; receivingOrderId?: string }
) {
  await queryRun(
    client.db,
    sql`INSERT INTO internal_transfer_allocations (id, transfer_item_id, receiving_invoice_item_id, receiving_order_id, qty, manual, created_date, last_update_date)
        VALUES (${newId()}, ${transferItemId}, ${source.receivingInvoiceItemId ?? null}, ${source.receivingOrderId ?? null}, ${qty}, false, now(), now())`
  );
}

async function insertDivertAllocation(pickingItemId: string, transferItemId: string, qty: number) {
  await queryRun(
    client.db,
    sql`INSERT INTO allocations (id, picking_item_id, internal_transfer_item_id, qty, created_date, last_update_date)
        VALUES (${newId()}, ${pickingItemId}, ${transferItemId}, ${qty}, now(), now())`
  );
}

interface DetailAllocRow {
  id: string;
  qty: number;
  pickingOrderId: string | null;
  orderNo: string;
  orderStatus: string;
  transfer: { orderId: string; orderNo: string; status: string } | null;
}

async function detailItems(roId: string) {
  const res = await req(`/receiving-orders/${roId}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  return body.invoices.flatMap((inv: { items: unknown[] }) => inv.items) as {
    id: string;
    partNo: string;
    allocatedQty: number;
    allocations: DetailAllocRow[];
  }[];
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

// World: receiving order RO-IT-1 with
//   item A (RK73H1JTTD1002F, ctn C1) — ita 60, transfer item diverted to
//     picking order SO-DIVERT-1 (60) → tooltip shows the PICKING order no;
//   item B (RK73H1JTTD4701F, no ctn) — whole-order (dock) ita 80, no divert
//     → tooltip shows the TRANSFER order's own no.
async function seedItWorld(): Promise<{ roId: string; itemA: string; itemB: string; poId: string }> {
  const roId = await insertReceivingOrder(client.db, "RO-IT-1", {
    order: { supplierCode: "KOA", orgId: 2 },
    invoices: [
      {
        invoiceNo: "INV-IT-1",
        items: [
          { partNo: "RK73H1JTTD1002F", wclItemNo: "RK73H1JTTD1002F", lineQty: 100, ctnNo: "C1" },
          { partNo: "RK73H1JTTD4701F", wclItemNo: "RK73H1JTTD4701F", lineQty: 200 },
        ],
      },
    ],
  });
  const rows = await queryGet<{ a: string; b: string }>(
    client.db,
    sql`SELECT
          (SELECT rii.id FROM receiving_invoice_items rii JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            WHERE ri.receiving_order_id = ${roId} AND rii.ctn_no = 'C1') AS a,
          (SELECT rii.id FROM receiving_invoice_items rii JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            WHERE ri.receiving_order_id = ${roId} AND rii.ctn_no IS NULL) AS b`
  );
  const itemA = rows!.a;
  const itemB = rows!.b;

  const itoId = await insertTransferOrder("IT-001");
  const itiA = await insertTransferItem(itoId, "RK73H1JTTD1002F", 60);
  const itiB = await insertTransferItem(itoId, "RK73H1JTTD4701F", 80);
  await insertIta(itiA, 60, { receivingInvoiceItemId: itemA });
  await insertIta(itiB, 80, { receivingOrderId: roId });

  const poId = randomUUID();
  await insertPickingOrder(client.db, poId, {
    order: { orderNo: "SO-DIVERT-1", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H1JTTD1002F", qty: 60 }],
  });
  const piA = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_items WHERE picking_order_id = ${poId}`)
  )!.id;
  await insertDivertAllocation(piA, itiA, 60);
  return { roId, itemA, itemB, poId };
}

test("receiving detail: IT reservation diverted to picking shows the PICKING order number", async () => {
  await reseed(client);
  const { roId, itemA, poId } = await seedItWorld();

  const items = await detailItems(roId);
  const a = items.find((i) => i.id === itemA)!;
  assert.equal(a.allocations.length, 1);
  const row = a.allocations[0]!;
  assert.equal(row.orderNo, "SO-DIVERT-1");
  assert.equal(row.pickingOrderId, poId);
  assert.equal(row.orderStatus, "pending");
  assert.equal(row.transfer?.orderNo, "IT-001");
  // the reservation counts into the line's allocated qty
  assert.equal(a.allocatedQty, 60);
});

test("receiving detail: pure IT reservation shows the TRANSFER order number (dock-level row)", async () => {
  await reseed(client);
  const { roId, itemB } = await seedItWorld();

  const items = await detailItems(roId);
  const b = items.find((i) => i.id === itemB)!;
  assert.equal(b.allocations.length, 1);
  const row = b.allocations[0]!;
  assert.equal(row.orderNo, "IT-001");
  assert.equal(row.pickingOrderId, null);
  assert.equal(row.transfer?.orderNo, "IT-001");
  assert.equal(row.transfer?.status, "allocated");
  assert.equal(b.allocatedQty, 80);
});

test("receiving detail: partial divert splits the reservation — picking slice + transfer remainder", async () => {
  await reseed(client);
  const roId = await insertReceivingOrder(client.db, "RO-IT-2", {
    order: { supplierCode: "KOA", orgId: 2 },
    invoices: [
      {
        invoiceNo: "INV-IT-2",
        items: [{ partNo: "RK73H1JTTD1002F", wclItemNo: "RK73H1JTTD1002F", lineQty: 150, ctnNo: "C9" }],
      },
    ],
  });
  const itemId = (
    await queryGet<{ id: string }>(
      client.db,
      sql`SELECT rii.id FROM receiving_invoice_items rii JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${roId}`
    )
  )!.id;
  const itoId = await insertTransferOrder("IT-002");
  const itiId = await insertTransferItem(itoId, "RK73H1JTTD1002F", 100);
  await insertIta(itiId, 100, { receivingInvoiceItemId: itemId });

  const poId = randomUUID();
  await insertPickingOrder(client.db, poId, {
    order: { orderNo: "SO-DIVERT-2", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H1JTTD1002F", qty: 40 }],
  });
  const piId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_items WHERE picking_order_id = ${poId}`)
  )!.id;
  await insertDivertAllocation(piId, itiId, 40);

  const items = await detailItems(roId);
  const item = items.find((i) => i.id === itemId)!;
  assert.equal(item.allocatedQty, 100);
  const byOrderNo = new Map(item.allocations.map((a) => [a.orderNo, a]));
  assert.equal(byOrderNo.get("SO-DIVERT-2")?.qty, 40);
  assert.equal(byOrderNo.get("SO-DIVERT-2")?.pickingOrderId, poId);
  assert.equal(byOrderNo.get("IT-002")?.qty, 60);
  assert.equal(byOrderNo.get("IT-002")?.pickingOrderId, null);
});

test("live shipper: IT reservations appear as slots — divert under the picking order, standalone under the transfer order", async () => {
  await reseed(client);
  const { roId } = await seedItWorld();

  const res = await req(`/admin/receiving-orders/${roId}/shipper`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());
  const findCell = (text: string): [number, number] | null => {
    for (let r = 0; r < rows.length; r++) {
      const c = rows[r]!.indexOf(text);
      if (c >= 0) return [r, c];
    }
    return null;
  };

  // Divert: the picking order heads a slot column; its qty lands below.
  const po = findCell("SO-DIVERT-1");
  assert.ok(po, "shipper shows the diverting picking order number");
  assert.ok(
    rows.slice(po[0] + 1).some((r) => r[po[1]] === 60),
    "diverted qty lands in the picking order's column"
  );

  // Standalone: the transfer order heads its own slot column; its qty lands
  // below (customer row falls back to the order number too, so scan down).
  const it = findCell("IT-001");
  assert.ok(it, "shipper shows the standalone transfer order number");
  assert.ok(
    rows.slice(it[0] + 1).some((r) => r[it[1]] === 80),
    "standalone transfer reservation qty lands in the transfer order's column"
  );
});
