// Route-level tests for the put-away records (上貨記錄) xlsx downloads
// (owner 2026-12-11): GET /admin/receiving-orders/:id/putaway-records and
// GET /admin/receiving-cn/orders/:batchNo/putaway-records — one flat Sheet1,
// one row per (put-away lot × source invoice), header + rows + Batch No
// constant; 404s for unknown orders; the CN gate 404s while receiving-cn is
// off. The lot↔invoice linkage is faked with direct PUT_AWAY ledger inserts
// (the same source the export reads).
// Dynamic app import so DATABASE_URL points at the test DB first (same
// pattern as receivingShipper.test.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import ExcelJS from "exceljs";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { queryGet } from "../../db/query.js";
import { insertReceivingOrder } from "../../db/test-fixtures.js";
import { _setCnReceivingForTests, _resetFlowConfigForTests } from "../../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;
// dotenv (via seed.ts) loads the local apps/backend/.env — stamp the HK
// default explicitly (pattern of receivingCn.test.ts).
process.env.WAREHOUSE_CODE = "hk";

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  _setCnReceivingForTests(true);
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
});

after(() => {
  _resetFlowConfigForTests();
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

const actorId = () => queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`).then((r) => r!.id);

/** Fake one put-away: an inventory lot + one PUT_AWAY on_hand ledger row
 *  crediting the receiving invoice item (HK) — the shape the export reads. */
async function putAwayLot(input: {
  lotId: string;
  partNo: string;
  wclItemNo?: string | null;
  dateCode?: string | null;
  shelfCode: string;
  itemId: string;
  qty: number;
  actor: string;
}) {
  // ON CONFLICT: repeated scans of the same lot merge into one row (the
  // total_qty stays wrong on merges — irrelevant, the export reads the ledger).
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES (${input.lotId}, ${input.partNo}, ${input.wclItemNo ?? null}, ${input.dateCode ?? null}, ${input.shelfCode},
            ${input.lotId + "-BOX"}, 2, 'STORE1', ${input.qty}, now(), now())
    ON CONFLICT (id) DO NOTHING
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_transactions (id, inventory_lot_id, part_no, shelf_code, txn_type, qty_type, qty_delta,
                                        date_code, reference_type, reference_id, receiving_invoice_item_id, actor_id, txn_reason, txn_at, created_date, last_update_date)
    VALUES (${randomUUID()}, ${input.lotId}, ${input.partNo}, ${input.shelfCode}, 'PUT_AWAY', 'on_hand', ${input.qty},
            ${input.dateCode ?? null}, 'shelf_box', ${input.lotId + "-BOX"}, ${input.itemId}, ${input.actor}, 'put away', now(), now(), now())
  `);
}

/** Fake one CN put-away: lot + PUT_AWAY ledger row with the CN item id in
 *  metadata (receivingInvoiceItemCnId) — the completeCnPutAwayTx shape. */
async function putAwayCnLot(input: {
  lotId: string;
  partNo: string;
  wclItemNo?: string | null;
  dateCode?: string | null;
  shelfCode: string;
  cnOrderId: string;
  cnItemId: string;
  qty: number;
  actor: string;
}) {
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES (${input.lotId}, ${input.partNo}, ${input.wclItemNo ?? null}, ${input.dateCode ?? null}, ${input.shelfCode},
            NULL, 2, 'STORE1', ${input.qty}, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_transactions (id, inventory_lot_id, part_no, shelf_code, txn_type, qty_type, qty_delta,
                                        date_code, reference_type, reference_id, metadata, actor_id, txn_reason, txn_at, created_date, last_update_date)
    VALUES (${randomUUID()}, ${input.lotId}, ${input.partNo}, ${input.shelfCode}, 'PUT_AWAY', 'on_hand', ${input.qty},
            ${input.dateCode ?? null}, 'receiving_order_cn', ${input.cnOrderId},
            ${JSON.stringify({ receivingInvoiceItemCnId: input.cnItemId })}::jsonb,
            ${input.actor}, 'put away (cn)', now(), now(), now())
  `);
}

// HK scenario: one order, two invoices. LOT-1 (partA) is sourced by TWO items
// of INV-PA-1 (two ledger rows, aggregated into ONE export row); LOT-2
// (partB, same invoice); LOT-3 (partA again) from INV-PA-2 → a second row
// with the same wcl but a different invoice. A dock ledger row and an
// unrelated order's put-away must not appear.
async function seedHkScenario(): Promise<string> {
  const orderId = await insertReceivingOrder(client.db, "PL-PA-01", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-12-10" },
    invoices: [
      {
        invoiceNo: "INV-PA-1",
        items: [
          { partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", lineQty: 1500, orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", lineQty: 500, orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "RK73H1JTTD3302F", wclItemNo: "KOA/RK73H1JTTD 3302F", lineQty: 500, orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
      {
        invoiceNo: "INV-PA-2",
        items: [
          { partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", lineQty: 800, orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const itemId = async (invoiceNo: string, partNo: string, idx: number) =>
    (
      await queryGet<{ id: string }>(
        client.db,
        sql`SELECT rii.id FROM receiving_invoice_items rii
            JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
            WHERE ro.batch_no = 'PL-PA-01' AND ri.invoice_no = ${invoiceNo} AND rii.part_no = ${partNo}
            ORDER BY rii.created_date, rii.id OFFSET ${idx} LIMIT 1`
      )
    )!.id;
  const actor = await actorId();

  const itemA1 = await itemId("INV-PA-1", "RK73H2ATTD1372F", 0);
  const itemA2 = await itemId("INV-PA-1", "RK73H2ATTD1372F", 1);
  const itemB = await itemId("INV-PA-1", "RK73H1JTTD3302F", 0);
  const itemA3 = await itemId("INV-PA-2", "RK73H2ATTD1372F", 0);

  // LOT-1: two scans of itemA1 (400 + 600) and one of itemA2 (500) — all
  // INV-PA-1 → ONE export row, qty 1500.
  await putAwayLot({ lotId: "LOT-PA-1", partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", dateCode: "2647", shelfCode: "A0405", itemId: itemA1, qty: 400, actor });
  await putAwayLot({ lotId: "LOT-PA-1", partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", dateCode: "2647", shelfCode: "A0405", itemId: itemA1, qty: 600, actor });
  await putAwayLot({ lotId: "LOT-PA-1", partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", dateCode: "2647", shelfCode: "A0405", itemId: itemA2, qty: 500, actor });
  // LOT-2: partB on the same invoice.
  await putAwayLot({ lotId: "LOT-PA-2", partNo: "RK73H1JTTD3302F", wclItemNo: "KOA/RK73H1JTTD 3302F", dateCode: "2647", shelfCode: "A0405", itemId: itemB, qty: 500, actor });
  // LOT-3: same part as LOT-1 but the OTHER invoice → its own row.
  await putAwayLot({ lotId: "LOT-PA-3", partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", dateCode: "2648", shelfCode: "A0101", itemId: itemA3, qty: 800, actor });

  // Noise 1: the matching dock −qty row (qty_type dock) — excluded.
  await client.db.execute(sql`
    INSERT INTO inventory_transactions (id, inventory_lot_id, part_no, shelf_code, txn_type, qty_type, qty_delta,
                                        receiving_invoice_item_id, actor_id, txn_at, created_date, last_update_date)
    VALUES (${randomUUID()}, 'LOT-PA-1', 'RK73H2ATTD1372F', 'A0405', 'PUT_AWAY', 'dock', -400,
            ${itemA1}, ${actor}, now(), now(), now())
  `);
  // Noise 2: another order putting away onto LOT-2 (shared lot) — excluded.
  const otherOrderId = await insertReceivingOrder(client.db, "PL-PA-OTHER", {
    order: { deliveryDate: "2026-12-10" },
    invoices: [{ invoiceNo: "INV-PA-OTH", items: [{ partNo: "RK73H1JTTD3302F", lineQty: 100, orgId: 2, subInventoryCode: "STORE1" }] }],
  });
  const otherItemId = (
    await queryGet<{ id: string }>(
      client.db,
      sql`SELECT rii.id FROM receiving_invoice_items rii JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${otherOrderId}`
    )
  )!.id;
  await client.db.execute(sql`
    INSERT INTO inventory_transactions (id, inventory_lot_id, part_no, shelf_code, txn_type, qty_type, qty_delta,
                                        receiving_invoice_item_id, actor_id, txn_at, created_date, last_update_date)
    VALUES (${randomUUID()}, 'LOT-PA-2', 'RK73H1JTTD3302F', 'A0405', 'PUT_AWAY', 'on_hand', 100,
            ${otherItemId}, ${actor}, now(), now(), now())
  `);
  return orderId;
}

test("GET receiving putaway-records: header + rows aggregated per (lot × invoice), sorted by wcl/shelf/date/invoice", async () => {
  await reseed(client);
  const orderId = await seedHkScenario();

  const res = await req(`/admin/receiving-orders/${orderId}/putaway-records`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(res.headers.get("Content-Disposition") ?? "", /putaway-records-PL-PA-01\.xlsx/);

  const rows = await sheetRows(await res.arrayBuffer());
  assert.deepEqual(rows[0], ["WCL Item No", "Shelf-date code", "qty", "invoice No", "Batch No"]);
  assert.equal(rows.length, 4); // header + 3 data rows
  // Sorted by wcl asc (H1 < H2), then shelf asc (A0101 < A0405) for the two
  // RK73H2 rows — one per source invoice.
  assert.deepEqual(rows[1], ["KOA/RK73H1JTTD 3302F", "A0405-2647", 500, "INV-PA-1", "PL-PA-01"]);
  assert.deepEqual(rows[2], ["KOA/RK73H2ATTD 1372F", "A0101-2648", 800, "INV-PA-2", "PL-PA-01"]);
  assert.deepEqual(rows[3], ["KOA/RK73H2ATTD 1372F", "A0405-2647", 1500, "INV-PA-1", "PL-PA-01"]);
});

test("GET receiving putaway-records: 404 for an unknown receiving order", async () => {
  await reseed(client);
  const res = await req(`/admin/receiving-orders/${randomUUID()}/putaway-records`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /receiving_order_not_found/);
});

test("GET receiving putaway-records: an order with no put-away yet exports just the header", async () => {
  await reseed(client);
  const orderId = await insertReceivingOrder(client.db, "PL-PA-EMPTY", {
    order: { deliveryDate: "2026-12-10" },
    invoices: [{ invoiceNo: "INV-PA-E", items: [{ partNo: "RK73H2ATTD1372F", lineQty: 10, orgId: 2, subInventoryCode: "STORE1" }] }],
  });
  const res = await req(`/admin/receiving-orders/${orderId}/putaway-records`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], ["WCL Item No", "Shelf-date code", "qty", "invoice No", "Batch No"]);
});

// --- CN endpoint ---------------------------------------------------------------

async function seedCnScenario(): Promise<string> {
  const actor = await actorId();
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO receiving_orders_cn (id, batch_no, status, created_date, last_update_date)
    VALUES (${orderId}, 'CN-PA-01', 'in_hand', now(), now())
  `);
  const invoiceId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id, created_date, last_update_date)
    VALUES (${invoiceId}, ${orderId}, 'SZ-26120099', 2, now(), now())
  `);
  const itemId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, line_qty, received_qty,
                                            org_id, sub_inventory_code, created_date, last_update_date)
    VALUES (${itemId}, ${invoiceId}, 'RK73H2ATTD1372F', 'KOA/RK73H2ATTD 1372F', 2000, 2000, 2, 'STORE1', now(), now())
  `);
  await putAwayCnLot({ lotId: "LOT-PA-CN-1", partNo: "RK73H2ATTD1372F", wclItemNo: "KOA/RK73H2ATTD 1372F", dateCode: "2647", shelfCode: "A0405", cnOrderId: orderId, cnItemId: itemId, qty: 2000, actor });
  return orderId;
}

test("GET CN putaway-records: rows via the ledger metadata item id", async () => {
  await reseed(client);
  await seedCnScenario();

  const res = await req(`/admin/receiving-cn/orders/CN-PA-01/putaway-records`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Disposition") ?? "", /putaway-records-CN-PA-01\.xlsx/);
  const rows = await sheetRows(await res.arrayBuffer());
  assert.deepEqual(rows[0], ["WCL Item No", "Shelf-date code", "qty", "invoice No", "Batch No"]);
  assert.deepEqual(rows[1], ["KOA/RK73H2ATTD 1372F", "A0405-2647", 2000, "SZ-26120099", "CN-PA-01"]);
});

test("GET CN putaway-records: 404 for an unknown batch no", async () => {
  await reseed(client);
  const res = await req(`/admin/receiving-cn/orders/CN-UNKNOWN/putaway-records`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /receiving_cn_order_not_found/);
});

test("GET CN putaway-records: 404 while the receiving-cn flow step is off", async () => {
  await reseed(client);
  await seedCnScenario();
  _setCnReceivingForTests(false);
  try {
    const res = await req(`/admin/receiving-cn/orders/CN-PA-01/putaway-records`);
    assert.equal(res.status, 404);
    assert.match(await res.text(), /not_found/);
  } finally {
    _setCnReceivingForTests(true);
  }
});
