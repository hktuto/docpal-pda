// Route-level tests for GET /admin/picking-orders/:id/picking-list (spec
// 2026-09-14-admin-picking-list-download-design.md): a flat one-row-per-allocation
// xlsx — order-info block, lot-sourced rows with shelf/box/date-code/qty,
// receiving-sourced rows as `Receiving {batchNo}` / `(dock)`, an UNALLOCATED
// shortfall row, and a `(no allocation)` row for items with no allocations.
// Read-only: no in-request recompute. Dynamic app import so DATABASE_URL
// points at the test DB first (same pattern as receivingShipper.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import ExcelJS from "exceljs";
import { unzipSync } from "fflate";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { queryGet } from "../../db/query.js";
import { confirmReceivingArrival } from "../../db/receiving.js";
import { insertReceivingOrder, insertPickingOrder } from "../../db/test-fixtures.js";
import { allocateAll } from "../../db/allocate.js";
import { _setPickingListForTests, _setPickingShelfScanForTests, loadBrandDateCodeFormats } from "../../config.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));


process.env.DATABASE_URL = TEST_DATABASE_URL;
// Deterministic warehouse for the HK-layout assertions: a developer's
// .env may set WAREHOUSE_CODE (e.g. "sz" while testing the SZ layout) and
// the app loads .env at import time — pin it here; the SZ test overrides.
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

// Scenario: one picking order SO-PLIST-001 with three items:
//   RK73H2ATTD1372F ×300 — split across two shelf lots (LOT-PL-01 has 200,
//     LOT-PL-02 supplies the remaining 100) → second row carries only the
//     allocation info (blank item columns);
//   RK73H1JTTD3302F ×700 — receiving order PLIST-01 supplies 500 (dock pick),
//     leaving a 200 UNALLOCATED shortfall;
//   RK73H2BTTD1004F  ×100 — no stock at all → `(no allocation)` row.
async function seedScenario(): Promise<string> {
  // Hermetic: the demo seed's picking orders would also draw on this stock.
  await client.db.execute(sql`DELETE FROM picking_orders`);

  // LOT-PL-02's shelf is outside the demo layout — the lot FK requires it.
  await client.db.execute(sql`
    INSERT INTO shelves (id, code, created_date, last_update_date)
    VALUES ('SHELF-PL-02', 'W-01-01', now(), now())
    ON CONFLICT (code) DO NOTHING
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, date_code, lot_code, coo, cow, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-PL-01', 'RK73H2ATTD1372F', 'A0405', 'BOX-PL-1', '2601', 'LOT-X', 'HK', 'CN', 2, 'STORE1', 200, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, date_code, lot_code, coo, cow, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-PL-02', 'RK73H2ATTD1372F', 'W-01-01', 'BOX-PL-2', '2602', 'LOT-Y', 'HK', 'CN', 2, 'STORE1', 500, now(), now())
  `);
  await insertReceivingOrder(client.db, "PLIST-01", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-09-14" },
    invoices: [
      {
        invoiceNo: "INV-PLIST-01",
        totalCtn: 1,
        items: [
          { partNo: "RK73H1JTTD3302F", poNo: "PO-1", poLine: "1", lineQty: 500, ctnNo: "8001", orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const receivingId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM receiving_orders WHERE batch_no = 'PLIST-01'`)
  )!.id;
  const actorId = (
    await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`)
  )!.id;
  await confirmReceivingArrival(client.db, receivingId, actorId);

  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-001", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H2ATTD1372F", qty: 300 },
      { partNo: "RK73H1JTTD3302F", qty: 700 },
      { partNo: "RK73H2BTTD1004F", qty: 100 },
    ],
  });
  await allocateAll(client.db);
  await client.db.execute(sql`UPDATE picking_orders SET remark = 'Handle with care' WHERE id = ${orderId}`);
  return orderId;
}

test("GET picking-list: embeds an order-link QR image and caption in the header", async () => {
  await reseed(client);
  // Hermetic, allocation-free: the QR header depends only on the order head.
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-QR", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 10 }],
  });

  const res = await req(`/admin/picking-orders/${orderId}/picking-list`);
  assert.equal(res.status, 200);
  const buf = await res.arrayBuffer();
  const entries = Object.keys(unzipSync(new Uint8Array(buf)));
  assert.ok(entries.some((e) => e.startsWith("xl/media/")), "xlsx contains an embedded image");
  // Content-based: the caption row must exist somewhere on the sheet.
  assert.ok(
    (await sheetRows(buf)).some((r) => r[0] === "Scan to open in PDA"),
    "picking list carries the Scan-to-open caption"
  );
});

test("GET picking-list: 404 for an unknown picking order", async () => {
  await reseed(client);
  const res = await req(`/admin/picking-orders/${randomUUID()}/picking-list`);
  assert.equal(res.status, 404);
});

test("GET picking-list: items sharing a part number merge into one block", async () => {
  await reseed(client);
  // Hermetic: the demo seed's picking orders would also draw on this stock.
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, date_code, lot_code, coo, cow, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-PL-G1', 'RK73H2ATTD1372F', 'A0405', 'BOX-PL-G1', '2601', 'LOT-G', 'HK', 'CN', 2, 'STORE1', 300, now(), now())
  `);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-G1", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H2ATTD1372F", qty: 100, lineNumber: 1 },
      { partNo: "RK73H2BTTD1004F", qty: 50, lineNumber: 2 },
      { partNo: "RK73H2ATTD1372F", qty: 150, lineNumber: 3 },
    ],
  });
  await allocateAll(client.db);

  const res = await req(`/admin/picking-orders/${orderId}/picking-list`);
  assert.equal(res.status, 200);
  const rows = await sheetRows(await res.arrayBuffer());

  // Two part blocks only: one blank separator between them. The header row
  // sits right above the data — locate it by content so row-offset changes
  // in the header block do not desync the test.
  const headerIdx = rows.findIndex((r) => r[0] === "Item Qty");
  assert.notEqual(headerIdx, -1, "header row");
  const data = rows.slice(headerIdx + 1);
  const isBlank = (r: (string | number)[]) => r.every((cell) => cell === "");
  // 2 blank rows: the between-block separator + the blank before Generated At.
  assert.equal(data.filter(isBlank).length, 2);
  // The shared part merges both lines into ONE item row: the summed qty 250
  // (100 + 150), allocated from the same lot in one merged allocation row.
  // (Slim layout since UAT 2026-11-23: the xlsx prints qty columns only, no
  // part-number column — identification here is by the summed qty.)
  const itemBlock = (qty: number) => {
    const i = data.findIndex((r) => r[0] === qty);
    assert.notEqual(i, -1, `item row for qty ${qty}`);
    const block = [data[i]!];
    while (
      i + block.length < data.length &&
      data[i + block.length]![0] === "" &&
      !isBlank(data[i + block.length]!)
    ) {
      block.push(data[i + block.length]!);
    }
    return block;
  };
  assert.deepEqual(itemBlock(250), [
    [250, 250, 0, "Shelf", "A0405", "0126", "LOT-G", "HK / CN"],
  ]);

  // The other part is a regular single-line block.
  assert.deepEqual(itemBlock(50), [
    [50, 0, 0, "(no allocation)", "", "", "", ""],
  ]);
});

test("GET picking-list-document: 401 without a bearer token", async () => {
  const res = await app.request(`/admin/picking-orders/${randomUUID()}/picking-list-document`);
  assert.equal(res.status, 401);
});

test("GET picking-list-document: 404 for an unknown picking order", async () => {
  await reseed(client);
  const res = await req(`/admin/picking-orders/${randomUUID()}/picking-list-document`);
  assert.equal(res.status, 404);
});

test("GET picking-list-document: returns the PickingListDocument as JSON", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  const res = await req(`/admin/picking-orders/${orderId}/picking-list-document`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") ?? "", /application\/json/);

  const doc = await res.json();
  assert.equal(doc.head.orderNo, "SO-PLIST-001");
  assert.equal(doc.head.orderId, orderId);
  assert.equal(typeof doc.generatedAt, "string");
  assert.ok(Array.isArray(doc.groups));

  // Three part blocks, merged by part number (same rule as the xlsx).
  assert.equal(doc.groups.length, 3);
  const groupOf = (partNo: string) => {
    const g = doc.groups.find((x: { partNo: string }) => x.partNo === partNo);
    assert.ok(g, `group for ${partNo}`);
    return g;
  };

  // Item 1: two shelf-lot allocation rows.
  const g1 = groupOf("RK73H2ATTD1372F");
  assert.equal(g1.qty, 300);
  assert.equal(g1.allocatedQty, 300);
  assert.deepEqual(
    g1.allocs.map((a: Record<string, unknown>) => [a.kind, a.shelfCode, a.qty]),
    [
      ["lot", "A0405", 200],
      ["lot", "W-01-01", 100],
    ]
  );

  // Item 2: one receiving (dock) allocation; the shortfall is NOT pre-baked
  // into the document (the renderer derives it).
  const g2 = groupOf("RK73H1JTTD3302F");
  assert.equal(g2.qty, 700);
  assert.deepEqual(
    g2.allocs.map((a: Record<string, unknown>) => [a.kind, a.receivingBatchNo, a.qty]),
    [["receiving", "PLIST-01", 500]]
  );

  // Item 3: no allocations at all.
  const g3 = groupOf("RK73H2BTTD1004F");
  assert.equal(g3.qty, 100);
  assert.equal(g3.allocatedQty, 0);
  assert.deepEqual(g3.allocs, []);
});

test("GET picking-list: order-info block and flat allocation rows", async () => {
  await reseed(client);
  const orderId = await seedScenario();

  const res = await req(`/admin/picking-orders/${orderId}/picking-list`);
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("Content-Type"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  assert.match(res.headers.get("Content-Disposition") ?? "", /picking-list-SO-PLIST-001\.xlsx/);

  const rows = await sheetRows(await res.arrayBuffer());

  // Title + order-info block (label / value pairs; defval pads rows to full width).
  assert.equal(rows[0]![0], "Picking List — SO-PLIST-001");
  assert.deepEqual(rows[1]!.slice(0, 2), ["Order No", "SO-PLIST-001"]);
  assert.deepEqual(rows[2]!.slice(0, 2), ["Customer", "ACME"]);
  // No delivery_date on the seeded order — the header falls back to the
  // order created date (YYYY-MM-DD), never blank.
  assert.match(rows[3]![0], /Delivery Date/);
  assert.match(String(rows[3]![1]), /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(rows[4]!.slice(0, 2), ["Ship To", ""]);
  assert.deepEqual(rows[5]!.slice(0, 2), ["Remark", "Handle with care"]);

  // Header row after the blank separator.
  assert.deepEqual(rows[7], [
    "Item Qty", "Allocated Qty", "Picked Qty", "Source",
    "Location (Shelf)", "Date Code", "Lot Code", "COO / COW",
  ]);

  // Data rows (item order is created_date/id-based, so locate each item's
  // block by its first row rather than assuming a fixed order). Item blocks
  // are separated by a fully blank row; continuation rows have blank item
  // columns but non-empty allocation columns. The trailing "Generated At"
  // row sits below the table.
  const data = rows.slice(8);
  assert.equal(data.length, 9); // 5 data rows + 3 blank rows (2 separators + 1 before Generated At)
  const isBlank = (r: (string | number)[]) => r.every((cell) => cell === "");
  assert.equal(data.filter(isBlank).length, 3);
  assert.equal(data[data.length - 1]![0], "Generated At");
  const body = data.slice(0, -1);
  const itemBlock = (qty: number) => {
    const i = body.findIndex((r) => r[0] === qty);
    assert.notEqual(i, -1, `item row for qty ${qty}`);
    const block = [body[i]!];
    while (
      i + block.length < body.length &&
      body[i + block.length]![0] === "" &&
      !isBlank(body[i + block.length]!)
    ) {
      block.push(body[i + block.length]!);
    }
    // Every non-last block — including a `(no allocation)` one — is followed
    // by a blank separator row.
    const next = body[i + block.length];
    if (next !== undefined) assert.ok(isBlank(next), `blank separator after qty ${qty}`);
    return block;
  };

  // Item 1: two lot-sourced allocation rows; item columns only on the first.
  assert.deepEqual(itemBlock(300), [
    [300, 300, 0, "Shelf", "A0405", "0126", "LOT-X", "HK / CN"],
    ["", "", "", "Shelf", "W-01-01", "0226", "LOT-Y", "HK / CN"],
  ]);

  // Item 2: receiving-sourced dock row plus the UNALLOCATED shortfall
  // (blank item columns on the footer).
  assert.deepEqual(itemBlock(700), [
    [700, 500, 0, "Receiving PLIST-01", "(dock)", "", "", ""],
    ["", "", "", "UNALLOCATED (200)", "", "", "", ""],
  ]);

  // Item 3: no allocations at all (single row keeps the item columns).
  assert.deepEqual(itemBlock(100), [
    [100, 0, 0, "(no allocation)", "", "", "", ""],
  ]);

  // Generated At sits below the table (already asserted as data's last row).
});

test("GET picking-list-document: per-line rows carry upstream order_no and line_number", async () => {
  await reseed(client);
  // Hermetic: the demo seed's picking orders would also draw on this stock.
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-LINES", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H2ATTD1372F", qty: 100, lineNumber: 3 },
      { partNo: "RK73H2ATTD1372F", qty: 150, lineNumber: 7 },
    ],
  });
  await client.db.execute(sql`
    UPDATE picking_items SET additional_data = jsonb_build_object('order_no', 'CUST-ORD-42')
    WHERE picking_order_id = ${orderId} AND line_number = 3
  `);
  // Manufacturer part_no distinct from the wcl_item_no (MIN() has only this
  // one row for the key after the UPDATE). The demo row for this key is
  // re-seeded every run, so an in-place UPDATE is run-to-run safe; a second
  // INSERT would violate parts_wcl_item_no_unique.
  await client.db.execute(sql`
    UPDATE parts SET part_no = 'MFR-XXX-1372' WHERE wcl_item_no = 'RK73H2ATTD1372F'
  `);

  const res = await req(`/admin/picking-orders/${orderId}/picking-list-document`);
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.equal(doc.groups.length, 1); // merged block (HK default ignores lines)
  assert.equal(doc.groups[0].mfrPartNo, "MFR-XXX-1372");

  // The merged block still carries both unmerged lines, each with its own
  // order_no / line_number / qty.
  const lines = doc.groups[0].lines;
  assert.deepEqual(
    // Line order is created_date/id-based (same-transaction inserts share a
    // timestamp) — assert per-line content regardless of order.
    lines
      .map((l: Record<string, unknown>) => [l.mfrPartNo, l.orderNo, l.lineNumber, l.qty])
      .sort((a: unknown[], b: unknown[]) => Number(a[2]) - Number(b[2])),
    [
      ["MFR-XXX-1372", "CUST-ORD-42", 3, 100],
      ["MFR-XXX-1372", null, 7, 150],
    ]
  );
});

test("GET picking-list: WAREHOUSE_CODE=sz renders the per-line SZ layout", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-SZ", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H2ATTD1372F", qty: 100, lineNumber: 1 },
      { partNo: "RK73H2ATTD1372F", qty: 150, lineNumber: 2 },
    ],
  });
  await client.db.execute(sql`
    UPDATE picking_items SET additional_data = jsonb_build_object('order_no', 'CUST-ORD-7')
    WHERE picking_order_id = ${orderId} AND line_number = 1
  `);
  // Distinct manufacturer part_no on the demo seed's row (unique
  // wcl_item_no — see the document-JSON test above).
  await client.db.execute(sql`
    UPDATE parts SET part_no = 'MFR-XXX-1372' WHERE wcl_item_no = 'RK73H2ATTD1372F'
  `);

  process.env.WAREHOUSE_CODE = "sz";
  try {
    const res = await req(`/admin/picking-orders/${orderId}/picking-list`);
    assert.equal(res.status, 200);
    const rows = await sheetRows(await res.arrayBuffer());

    // SZ header: the wcl_item_no plus Order No / Line No / customer-ref
    // columns (cust refs come from the fake DocPal order-item-refs endpoint
    // — PO-… / CP-… derivations).
    assert.deepEqual(rows[7]!.slice(0, 8), [
      "WCL Item No", "Order No", "Line No",
      "Cust PO No", "Cust Part No", "Item Qty", "Allocated Qty", "Picked Qty",
    ]);

    // Lines are NOT merged: one row per line, each carrying its own
    // wcl_item_no / order_no / line_number / cust refs. Row order is
    // created_date/id-based (racy within one transaction) — sort by the
    // printed line number before comparing.
    const data = rows
      .slice(8)
      .filter((r) => r[0] !== "Generated At" && !r.every((c) => c === "")); // drop trailing blank + Generated At
    assert.deepEqual(
      data.map((r) => r.slice(0, 6)).sort((a, b) => Number(a[2]) - Number(b[2])),
      [
        ["RK73H2ATTD1372F", "CUST-ORD-7", 1, "PO-CUST-ORD-7", "CP-RK73H2ATTD1372F", 100],
        ["RK73H2ATTD1372F", "", 2, "", "", 150],
      ]
    );
  } finally {
    process.env.WAREHOUSE_CODE = "hk";
  }
});

// VMI orders on the SZ layout print the UPLOAD-sourced customer refs: the
// per-line Order No stays blank (no real order no) while Cust PO No carries
// the per-row Customer PO (additional_data.customer_po, legacy rows fall back
// to the order-level po_no) and Cust Part No carries picking_items.cust_part_no
// (additional_data.customerItem passthrough for pre-column rows). Also covers
// the delivery-date source: the header prints picking_orders.delivery_date as
// updated through PATCH /admin/picking-orders/:id (the admin auto-saves it).
test("GET picking-list: SZ VMI lines print upload cust refs and the updated delivery date", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "VMI-58051", customerCode: "华为技术有限公司", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H2ATTD1372F", qty: 2000, lineNumber: 1 },
      { partNo: "RK73H2ATTD1372F", qty: 4000, lineNumber: 2 },
      { partNo: "RK73H2ATTD1372F", qty: 100, lineNumber: 3 },
    ],
  });
  // VMI order shape: type + order-level Customer PO + an admin-set delivery
  // date (the value PATCH would persist).
  await client.db.execute(sql`
    UPDATE picking_orders SET picking_order_type = 'vmi', po_no = 'VHWH00022045',
      delivery_date = '2026-12-25 00:00:00+08'
    WHERE id = ${orderId}
  `);
  // Line 1: full new-shape upload data (column + per-row Customer PO).
  await client.db.execute(sql`
    UPDATE picking_items SET cust_part_no = '07092612',
      additional_data = jsonb_build_object('customer_po', 'PO-4501888')
    WHERE picking_order_id = ${orderId} AND line_number = 1
  `);
  // Line 2: legacy row — no per-row PO → falls back to the order-level po_no.
  // Line 3: pre-column Customer Item rides additional_data.customerItem only.
  await client.db.execute(sql`
    UPDATE picking_items SET additional_data = jsonb_build_object('customerItem', '07092613')
    WHERE picking_order_id = ${orderId} AND line_number = 3
  `);

  process.env.WAREHOUSE_CODE = "sz";
  try {
    // The delivery date the admin sets through the info editor must be what
    // the download prints (source: picking_orders.delivery_date).
    const patch = await req(`/admin/picking-orders/${orderId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deliveryDate: "2026-12-31" }),
    });
    assert.equal(patch.status, 200);

    const res = await req(`/admin/picking-orders/${orderId}/picking-list`);
    assert.equal(res.status, 200);
    const rows = await sheetRows(await res.arrayBuffer());
    assert.deepEqual(rows[3]!.slice(0, 2), ["Delivery Date", "2026-12-31"]);

    const data = rows
      .slice(8)
      .filter((r) => r[0] !== "Generated At" && !r.every((c) => c === ""));
    assert.deepEqual(
      data.map((r) => r.slice(0, 5)).sort((a, b) => Number(a[2]) - Number(b[2])),
      [
        ["RK73H2ATTD1372F", "", 1, "PO-4501888", "07092612"],
        ["RK73H2ATTD1372F", "", 2, "VHWH00022045", ""],
        ["RK73H2ATTD1372F", "", 3, "VHWH00022045", "07092613"],
      ]
    );
  } finally {
    process.env.WAREHOUSE_CODE = "hk";
  }
});

// --- itemOrder + dateCodes options (spec
// 2026-12-03-sz-picking-per-line-and-picking-list-options-design.md) ---------

test("GET picking-list: itemOrder=partNo orders rows like the admin detail flat view", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  // Insert alphabetically DESCENDING part nos (created_date order would keep
  // this order) — the partNo ordering must reverse them.
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-ORDER", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H2BTTD1004F", qty: 10 },
      { partNo: "RK73H1JTTD3302F", qty: 20 },
      { partNo: "RK73H2ATTD1372F", qty: 30 },
    ],
  });
  // Same-transaction items share created_date, and the uuidv7 tie-break is
  // arbitrary within one millisecond — stamp distinct created_dates so the
  // line-order assertion is deterministic.
  await client.db.execute(sql`
    UPDATE picking_items SET created_date = '2026-12-03 10:00:00+08'
    WHERE picking_order_id = ${orderId} AND part_no = 'RK73H2BTTD1004F'
  `);
  await client.db.execute(sql`
    UPDATE picking_items SET created_date = '2026-12-03 10:01:00+08'
    WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD3302F'
  `);
  await client.db.execute(sql`
    UPDATE picking_items SET created_date = '2026-12-03 10:02:00+08'
    WHERE picking_order_id = ${orderId} AND part_no = 'RK73H2ATTD1372F'
  `);
  _setPickingListForTests({ itemOrder: "partNo" });
  try {
    const res = await req(`/admin/picking-orders/${orderId}/picking-list-document`);
    assert.equal(res.status, 200);
    const doc = await res.json();
    assert.deepEqual(
      doc.groups.map((g: { partNo: string }) => g.partNo),
      ["RK73H1JTTD3302F", "RK73H2ATTD1372F", "RK73H2BTTD1004F"]
    );
  } finally {
    _setPickingListForTests({ itemOrder: "line" });
  }

  // Default (line order) keeps the created-date sequence.
  const res2 = await req(`/admin/picking-orders/${orderId}/picking-list-document`);
  const doc2 = await res2.json();
  assert.deepEqual(
    doc2.groups.map((g: { partNo: string }) => g.partNo),
    ["RK73H2BTTD1004F", "RK73H1JTTD3302F", "RK73H2ATTD1372F"]
  );
});

// --- sort-param pass-through (owner request 2026-12-21): the admin detail
// page's current TanStack column sort rides ?sort=&dir= on the xlsx +
// document endpoints so the downloads follow the page order -----------------

/** Three single-line parts, created in line order 1/2/3 with qty 100/300/200
 *  and alphabetically ordered part nos — so every sort key orders the rows
 *  differently and no tie-break matters. */
async function seedSortScenario(): Promise<string> {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-SORT", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [
      { partNo: "RK73H1JTTD3302F", qty: 100, lineNumber: 1 },
      { partNo: "RK73H2ATTD1372F", qty: 300, lineNumber: 2 },
      { partNo: "RK73H2BTTD1004F", qty: 200, lineNumber: 3 },
    ],
  });
  // Same-transaction inserts share created_date and the uuidv7 tie-break is
  // arbitrary within one millisecond — stamp distinct created_dates so the
  // no-sort (line/created_date) assertion is deterministic.
  for (const [part, minute] of [
    ["RK73H1JTTD3302F", 0],
    ["RK73H2ATTD1372F", 1],
    ["RK73H2BTTD1004F", 2],
  ] as const) {
    await client.db.execute(sql`
      UPDATE picking_items SET created_date = ${`2026-12-21 10:0${minute}:00+08`}
      WHERE picking_order_id = ${orderId} AND part_no = ${part}
    `);
  }
  return orderId;
}

const SORT_DOC_PARTS = (doc: { groups: { partNo: string }[] }) => doc.groups.map((g) => g.partNo);

test("GET picking-list-document: ?sort=qty&dir=desc/asc orders groups by that column", async () => {
  const orderId = await seedSortScenario();
  const desc = await (await req(`/admin/picking-orders/${orderId}/picking-list-document?sort=qty&dir=desc`)).json();
  assert.deepEqual(SORT_DOC_PARTS(desc), ["RK73H2ATTD1372F", "RK73H2BTTD1004F", "RK73H1JTTD3302F"]);
  const asc = await (await req(`/admin/picking-orders/${orderId}/picking-list-document?sort=qty`)).json();
  assert.deepEqual(SORT_DOC_PARTS(asc), ["RK73H1JTTD3302F", "RK73H2BTTD1004F", "RK73H2ATTD1372F"]);
});

test("GET picking-list-document: ?sort=line / ?sort=partNo follow the page columns", async () => {
  const orderId = await seedSortScenario();
  const lineDesc = await (await req(`/admin/picking-orders/${orderId}/picking-list-document?sort=line&dir=desc`)).json();
  assert.deepEqual(SORT_DOC_PARTS(lineDesc), ["RK73H2BTTD1004F", "RK73H2ATTD1372F", "RK73H1JTTD3302F"]);
  const partDesc = await (await req(`/admin/picking-orders/${orderId}/picking-list-document?sort=partNo&dir=desc`)).json();
  assert.deepEqual(SORT_DOC_PARTS(partDesc), ["RK73H2BTTD1004F", "RK73H2ATTD1372F", "RK73H1JTTD3302F"]);
  const custPartAsc = await (await req(`/admin/picking-orders/${orderId}/picking-list-document?sort=custPartNo`)).json();
  // No cust part numbers on any row — NULLS LAST keeps the deterministic
  // part_no/created_date/id tie-break, so the groups come out in part order.
  assert.deepEqual(SORT_DOC_PARTS(custPartAsc), ["RK73H1JTTD3302F", "RK73H2ATTD1372F", "RK73H2BTTD1004F"]);
});

test("GET picking-list: ?sort overrides the flow-config itemOrder and reaches the xlsx", async () => {
  const orderId = await seedSortScenario();
  _setPickingListForTests({ itemOrder: "partNo" });
  try {
    // Explicit sort wins over itemOrder even when partNo is configured.
    const doc = await (await req(`/admin/picking-orders/${orderId}/picking-list-document?sort=line&dir=desc`)).json();
    assert.deepEqual(SORT_DOC_PARTS(doc), ["RK73H2BTTD1004F", "RK73H2ATTD1372F", "RK73H1JTTD3302F"]);
    // The xlsx endpoint prints the same sorted group order. The HK slim
    // layout has no part-number column — col 0 is Item Qty, so the line-desc
    // order (line 3 → 200 first) reads as the qty sequence.
    const res = await req(`/admin/picking-orders/${orderId}/picking-list?sort=line&dir=desc`);
    assert.equal(res.status, 200);
    const rows = await sheetRows(await res.arrayBuffer());
    const firstCol = rows.slice(8).map((r) => r[0]).filter((v) => v !== "" && v !== "Generated At");
    assert.deepEqual(firstCol, [200, 300, 100]);
  } finally {
    _setPickingListForTests({ itemOrder: "line" });
  }
  // No sort params → the config default (partNo set above is reset) keeps
  // the line/created_date order.
  const doc2 = await (await req(`/admin/picking-orders/${orderId}/picking-list-document`)).json();
  assert.deepEqual(SORT_DOC_PARTS(doc2), ["RK73H1JTTD3302F", "RK73H2ATTD1372F", "RK73H2BTTD1004F"]);
});

test("GET picking-list: ?sort/?dir whitelists reject unknown values on both endpoints", async () => {
  const orderId = await seedSortScenario();
  const badSort = await req(`/admin/picking-orders/${orderId}/picking-list?sort=bogus`);
  assert.equal(badSort.status, 400);
  assert.match(await badSort.text(), /invalid sort/);
  const badDir = await req(`/admin/picking-orders/${orderId}/picking-list?sort=qty&dir=sideways`);
  assert.equal(badDir.status, 400);
  assert.match(await badDir.text(), /invalid dir/);
  const badDocSort = await req(`/admin/picking-orders/${orderId}/picking-list-document?sort=pickedQtyX`);
  assert.equal(badDocSort.status, 400);
  const badDocDir = await req(`/admin/picking-orders/${orderId}/picking-list-document?dir=up`);
  assert.equal(badDocDir.status, 400);
});

test("GET picking-list: ?dateCodes=same-row collapses each SZ line into one row", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  // W-01-01 is outside the demo layout — the lot FK requires the shelf row.
  await client.db.execute(sql`
    INSERT INTO shelves (id, code, created_date, last_update_date)
    VALUES ('SHELF-SR-2', 'W-01-01', now(), now())
    ON CONFLICT (code) DO NOTHING
  `);
  // Two shelf lots on DIFFERENT shelves AND different date codes — per-row
  // mode prints one allocation row each; same-row mode joins them onto the
  // line's single product row.
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, date_code, lot_code, coo, cow, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SR-1', 'RK73H2ATTD1372F', 'A0405', 'BOX-SR-1', '2601', 'LOT-SRX', 'HK', 'CN', 2, 'STORE1', 100, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, date_code, lot_code, coo, cow, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SR-2', 'RK73H2ATTD1372F', 'W-01-01', 'BOX-SR-2', '2602', 'LOT-SRY', 'HK', 'CN', 2, 'STORE1', 100, now(), now())
  `);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-SR", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 150 }],
  });
  await allocateAll(client.db);

  process.env.WAREHOUSE_CODE = "sz";
  try {
    const res = await req(`/admin/picking-orders/${orderId}/picking-list?dateCodes=same-row`);
    assert.equal(res.status, 200);
    const rows = await sheetRows(await res.arrayBuffer());
    const data = rows
      .slice(8)
      .filter((r) => r[0] !== "Generated At" && !r.every((c) => c === ""));
    // ONE product row: the Allocation cell carries the tooltip-format
    // summaries ({shelf}{box}-{dc}{coo} x {qty}), comma-joined in allocation
    // order (shelf asc, so 2601 first); Lot Code / COO-COW join alongside.
    assert.equal(data.length, 1);
    assert.deepEqual(data[0]!.slice(0, 11), [
      "RK73H2ATTD1372F", "", "", "", "", 150, 150, 0,
      "A0405BOX-SR-1-0126HK x 100, W-01-01BOX-SR-2-0226HK x 50",
      "LOT-SRX, LOT-SRY",
      "HK / CN, HK / CN",
    ]);
  } finally {
    process.env.WAREHOUSE_CODE = "hk";
  }
});

test("GET picking-list: SZ per-row merges Source/Shelf/DateCode into a tooltip-format Allocation cell", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  await client.db.execute(sql`
    INSERT INTO shelves (id, code, created_date, last_update_date)
    VALUES ('SHELF-SR-2', 'W-01-01', now(), now())
    ON CONFLICT (code) DO NOTHING
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, date_code, lot_code, coo, cow, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SR-1', 'RK73H2ATTD1372F', 'A0405', 'BOX-SR-1', '2601', 'LOT-SRX', 'HK', 'CN', 2, 'STORE1', 100, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, shelf_code, box_id, date_code, lot_code, coo, cow, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-SR-2', 'RK73H2ATTD1372F', 'W-01-01', 'BOX-SR-2', '2602', 'LOT-SRY', 'HK', 'CN', 2, 'STORE1', 100, now(), now())
  `);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-PR", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 150 }],
  });
  await allocateAll(client.db);

  process.env.WAREHOUSE_CODE = "sz";
  try {
    const res = await req(`/admin/picking-orders/${orderId}/picking-list`);
    assert.equal(res.status, 200);
    const rows = await sheetRows(await res.arrayBuffer());
    // Merged header: Source / Location / Date Code collapse into Allocation.
    assert.deepEqual(rows[7]!.slice(8), ["Allocation", "Lot Code", "COO / COW"]);
    const data = rows
      .slice(8)
      .filter((r) => r[0] !== "Generated At" && !r.every((c) => c === ""));
    // One row per allocation: identity columns repeat, and there is NO
    // line-total row — every row's qty IS that allocation's qty (Allocated
    // Qty), Item/Picked stay blank — allocation order is shelf asc.
    assert.deepEqual(data.map((r) => r.slice(0, 11)), [
      ["RK73H2ATTD1372F", "", "", "", "", "", 100, "", "A0405BOX-SR-1-0126HK x 100", "LOT-SRX", "HK / CN"],
      ["RK73H2ATTD1372F", "", "", "", "", "", 50, "", "W-01-01BOX-SR-2-0226HK x 50", "LOT-SRY", "HK / CN"],
    ]);
  } finally {
    process.env.WAREHOUSE_CODE = "hk";
  }
});

test("GET picking-list: per-row stays the default and ?dateCodes=bogus is rejected", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const orderId = randomUUID();
  await insertPickingOrder(client.db, orderId, {
    order: { orderNo: "SO-PLIST-DC", customerCode: "ACME", orgId: 2, subInventoryCode: "STORE1" },
    items: [{ partNo: "RK73H2ATTD1372F", qty: 10 }],
  });

  const bad = await req(`/admin/picking-orders/${orderId}/picking-list?dateCodes=bogus`);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /invalid dateCodes/);
  const badDoc = await req(`/admin/picking-orders/${orderId}/picking-list-document?dateCodes=bogus`);
  assert.equal(badDoc.status, 400);

  // Default document stamps per-row.
  const res = await req(`/admin/picking-orders/${orderId}/picking-list-document`);
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.equal(doc.dateCodeLayout, "per-row");

  // Explicit same-row on the document endpoint stamps it through (the PNG
  // print renders client-side from this field).
  const res2 = await req(`/admin/picking-orders/${orderId}/picking-list-document?dateCodes=same-row`);
  assert.equal((await res2.json()).dateCodeLayout, "same-row");
});

// --- per-brand date-code display render (2026-12-19) -------------------------

test("GET picking-list: brand_config date_code_format drives the Date Code column (mmyy)", async () => {
  await reseed(client);
  const orderId = await seedScenario();
  // Brand_config override for KOA — MMYY (month first, year second; the
  // week's Thursday anchors the month, same as yymm). brand_config wins
  // over the warehouse dateCodeFormat in the render chain (display-only;
  // storage stays canonical). Move LOT-PL-02 into a distinct month:
  // 2601 → Thursday 2026-01-01 → "0126"; 2630 → Thursday 2026-07-23 → "0726".
  await client.db.execute(sql`UPDATE inventory_lots SET date_code = '2630' WHERE id = 'LOT-PL-02'`);
  // The seed already carries a KOA brand_config row — override its format.
  await client.db.execute(sql`
    INSERT INTO brand_config (id, brand, date_code_format, creation_date, last_update_date)
    VALUES (${randomUUID()}, 'KOA', 'mmyy', now(), now())
    ON CONFLICT (brand) DO UPDATE SET date_code_format = 'mmyy', last_update_date = now()
  `);
  try {
    await loadBrandDateCodeFormats(client.db);
    const res = await req(`/admin/picking-orders/${orderId}/picking-list`);
    assert.equal(res.status, 200);
    const rows = await sheetRows(await res.arrayBuffer());
    const data = rows
      .slice(8)
      .filter((r) => r[0] !== "Generated At" && !r.every((c) => c === ""));
    const rk73 = data.filter((r) => r[3] === "Shelf");
    assert.deepEqual(
      rk73.map((r) => [r[4], r[5]]),
      [
        ["A0405", "0126"],
        ["W-01-01", "0726"],
      ]
    );
    // The document JSON (admin PNG print) renders the same converted codes.
    const doc = await (await req(`/admin/picking-orders/${orderId}/picking-list-document`)).json();
    const docCodes = doc.groups
      .flatMap((g: { allocs: { kind: string; dateCode: string | null }[] }) => g.allocs)
      .filter((a: { kind: string }) => a.kind === "lot")
      .map((a: { dateCode: string | null }) => a.dateCode);
    assert.deepEqual(docCodes, ["0126", "0726"]);
  } finally {
    await client.db.execute(sql`UPDATE brand_config SET date_code_format = NULL WHERE brand = 'KOA'`);
    await loadBrandDateCodeFormats(client.db);
  }
});
