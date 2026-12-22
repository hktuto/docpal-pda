// internalTransfer read queries — fixtures insert into the real
// internal_transfer_orders/items tables (created by migration 0017; upstream
// sync fills them on deployed instances). The tables are not in the seed
// ALL_TABLES wipe, so the fixtures are cleared per test.

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, type TestDb } from "./test-helper.js";
import { listInternalTransferOrders, getInternalTransferOrder, TRANSFER_ITEM_SORT_KEYS } from "./internalTransfer.js";

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

beforeEach(async () => {
  await client.db.execute(sql`DELETE FROM internal_transfer_items`);
  await client.db.execute(sql`DELETE FROM internal_transfer_orders`);
});

async function insertOrder(
  orderNo: string,
  status = "pending",
  customerName: string | null = null
): Promise<string> {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO internal_transfer_orders (id, order_no, status, customer_name)
        VALUES (${id}, ${orderNo}, ${status}, ${customerName})`
  );
  return id;
}

async function insertItem(
  transferOrderId: string,
  partNo: string,
  qty: number,
  pickedQty = 0,
  allocatedQty = 0,
  extra: Partial<{ lineNo: number | null; wclItemNo: string | null; poNo: string | null; status: string }> = {}
): Promise<string> {
  const id = randomUUID();
  await client.db.execute(
    sql`INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, picked_qty, allocated_qty,
                                           line_number, wcl_item_no, po_no, status)
        VALUES (${id}, ${transferOrderId}, ${partNo}, ${qty}, ${pickedQty}, ${allocatedQty},
                ${extra.lineNo ?? null}, ${extra.wclItemNo ?? null}, ${extra.poNo ?? null}, ${extra.status ?? "pending"})`
  );
  return id;
}

type ListRow = {
  id: string;
  orderNo: string;
  status: string;
  itemCount: number;
  totalQty: number;
  pickedQty: number;
  allocatedQty: number;
};

test("list returns per-order item aggregates, newest first", async () => {
  const old = await insertOrder("ITO-OLD");
  await insertItem(old, "PART-A", 10, 4, 6);
  await insertItem(old, "PART-B", 5);
  const fresh = await insertOrder("ITO-NEW", "allocated");
  await insertItem(fresh, "PART-C", 100, 0, 40);

  const page = await listInternalTransferOrders(client.db);
  const rows = page.rows as ListRow[];
  assert.equal(page.total, 2);
  assert.deepEqual(rows.map((r) => r.orderNo), ["ITO-NEW", "ITO-OLD"]);
  assert.deepEqual(
    { itemCount: rows[0].itemCount, totalQty: rows[0].totalQty, allocatedQty: rows[0].allocatedQty },
    { itemCount: 1, totalQty: 100, allocatedQty: 40 }
  );
  assert.deepEqual(
    { itemCount: rows[1].itemCount, totalQty: rows[1].totalQty, pickedQty: rows[1].pickedQty },
    { itemCount: 2, totalQty: 15, pickedQty: 4 }
  );
});

test("status filter and order-no/customer search", async () => {
  const a = await insertOrder("ITO-100", "pending", "创能电子(深圳)有限公司");
  await insertOrder("ITO-200", "allocated");
  await insertItem(a, "PART-A", 1);

  const allocated = (await listInternalTransferOrders(client.db, { status: "allocated" })).rows as ListRow[];
  assert.deepEqual(allocated.map((r) => r.orderNo), ["ITO-200"]);
  const byNo = (await listInternalTransferOrders(client.db, { search: "ito-10" })).rows as ListRow[];
  assert.deepEqual(byNo.map((r) => r.orderNo), ["ITO-100"]); // ILIKE, case-insensitive
  const byCustomer = (await listInternalTransferOrders(client.db, { search: "创能" })).rows as ListRow[];
  assert.deepEqual(byCustomer.map((r) => r.orderNo), ["ITO-100"]);
});

test("server paging: page size caps the rows, total counts the whole set", async () => {
  await insertOrder("ITO-P1");
  await insertOrder("ITO-P2");
  await insertOrder("ITO-P3");

  const p1 = await listInternalTransferOrders(client.db, { page: 1, pageSize: 2 });
  assert.equal(p1.rows.length, 2);
  assert.equal(p1.total, 3);
  const p2 = await listInternalTransferOrders(client.db, { page: 2, pageSize: 2 });
  assert.equal(p2.rows.length, 1);
  assert.equal(p2.total, 3);
  assert.equal(((p2.rows as ListRow[])[0]).orderNo, "ITO-P1"); // oldest on the last page
});

test("detail returns the order with its items ordered by line; unknown id → null", async () => {
  const id = await insertOrder("ITO-300");
  await insertItem(id, "PART-B", 2);
  await insertItem(id, "PART-A", 3);

  const detail = await getInternalTransferOrder(client.db, id);
  assert.ok(detail);
  assert.equal(detail.order.orderNo, "ITO-300");
  const items = detail.items as { partNo: string }[];
  assert.deepEqual(items.map((i) => i.partNo), ["PART-A", "PART-B"]);

  assert.equal(await getInternalTransferOrder(client.db, randomUUID()), null);
});

// --- detail ?sort= override (owner 2026-12-23): the admin page's column
// sort moved server-side — a JS localeCompare disagreed with the DB
// collation. Whitelist lives in TRANSFER_ITEM_SORT_KEYS; the route 400s
// the rest. NULLS LAST both directions, matching the default order.

test("detail sort: no param keeps the payload default order (line_number NULLS LAST, part_no)", async () => {
  const id = await insertOrder("ITO-SORT0");
  await insertItem(id, "PART-B", 2, 0, 0, { lineNo: null });
  await insertItem(id, "PART-A", 1, 0, 0, { lineNo: 2 });
  await insertItem(id, "PART-A", 9, 0, 0, { lineNo: 1 });
  await insertItem(id, "PART-C", 1, 0, 0, { lineNo: null });

  const detail = await getInternalTransferOrder(client.db, id);
  assert.deepEqual(
    (detail!.items as { partNo: string; lineNumber: number | null }[]).map((i) => [i.lineNumber, i.partNo]),
    [
      [1, "PART-A"],
      [2, "PART-A"],
      [null, "PART-B"],
      [null, "PART-C"],
    ]
  );
});

test("detail sort: line asc/desc, numeric by value, NULLS LAST both directions", async () => {
  const id = await insertOrder("ITO-SORT1");
  await insertItem(id, "PART-A", 1, 0, 0, { lineNo: 10 });
  await insertItem(id, "PART-B", 1, 0, 0, { lineNo: 2 });
  await insertItem(id, "PART-C", 1, 0, 0, { lineNo: 1 });
  await insertItem(id, "PART-D", 1, 0, 0, { lineNo: null });

  const asc = await getInternalTransferOrder(client.db, id, { key: "lineNumber", dir: "asc" });
  assert.deepEqual(
    (asc!.items as { lineNumber: number | null; partNo: string }[]).map((i) => i.partNo),
    ["PART-C", "PART-B", "PART-A", "PART-D"]
  );
  const desc = await getInternalTransferOrder(client.db, id, { key: "lineNumber", dir: "desc" });
  assert.deepEqual(
    (desc!.items as { lineNumber: number | null; partNo: string }[]).map((i) => i.partNo),
    ["PART-A", "PART-B", "PART-C", "PART-D"] // 10 > 2 > 1 numerically, blanks still last
  );
});

test("detail sort: qty numeric value order (not lexicographic), asc then desc", async () => {
  const id = await insertOrder("ITO-SORT2");
  await insertItem(id, "PART-A", 790000);
  await insertItem(id, "PART-B", 20000);
  await insertItem(id, "PART-C", 100000);

  const asc = await getInternalTransferOrder(client.db, id, { key: "qty", dir: "asc" });
  assert.deepEqual((asc!.items as { partNo: string }[]).map((i) => i.partNo), ["PART-B", "PART-C", "PART-A"]);
  const desc = await getInternalTransferOrder(client.db, id, { key: "qty", dir: "desc" });
  assert.deepEqual((desc!.items as { partNo: string }[]).map((i) => i.partNo), ["PART-A", "PART-C", "PART-B"]);
});

test("detail sort: text keys on the DB collation with blank columns last (wclItemNo, poNo)", async () => {
  const id = await insertOrder("ITO-SORT3");
  await insertItem(id, "PART-A", 1, 0, 0, { wclItemNo: "WCL-B", poNo: "PO-2" });
  await insertItem(id, "PART-B", 1, 0, 0, { wclItemNo: "WCL-A", poNo: "PO-1" });
  await insertItem(id, "PART-C", 1, 0, 0, { wclItemNo: null, poNo: null });

  const wcl = await getInternalTransferOrder(client.db, id, { key: "wclItemNo", dir: "asc" });
  assert.deepEqual((wcl!.items as { partNo: string }[]).map((i) => i.partNo), ["PART-B", "PART-A", "PART-C"]);
  const po = await getInternalTransferOrder(client.db, id, { key: "poNo", dir: "desc" });
  // PO-2 > PO-1 desc, the blank poNo row stays last in both directions.
  assert.deepEqual((po!.items as { partNo: string }[]).map((i) => i.partNo), ["PART-A", "PART-B", "PART-C"]);
});

test("detail sort: status text groups picked over pending", async () => {
  const id = await insertOrder("ITO-SORT4");
  await insertItem(id, "PART-A", 1, 0, 0, { status: "pending" });
  await insertItem(id, "PART-B", 1, 0, 0, { status: "picked" });

  const asc = await getInternalTransferOrder(client.db, id, { key: "status", dir: "asc" });
  // pe < pi — pending before picked (DB collation, same as JS here).
  assert.deepEqual((asc!.items as { partNo: string }[]).map((i) => i.partNo), ["PART-A", "PART-B"]);
  const desc = await getInternalTransferOrder(client.db, id, { key: "status", dir: "desc" });
  assert.deepEqual((desc!.items as { partNo: string }[]).map((i) => i.partNo), ["PART-B", "PART-A"]);
});

test("detail sort: every whitelisted key accepts asc and desc without error", async () => {
  const id = await insertOrder("ITO-SORT5");
  await insertItem(id, "PART-A", 1, 1, 1, { lineNo: 1, wclItemNo: "WCL-A", poNo: "PO-1", status: "picked" });
  await insertItem(id, "PART-B", 2, 0, 0, { lineNo: 2, wclItemNo: "WCL-B", poNo: "PO-2", status: "pending" });

  for (const key of TRANSFER_ITEM_SORT_KEYS) {
    for (const dir of ["asc", "desc"] as const) {
      const detail = await getInternalTransferOrder(client.db, id, { key, dir });
      assert.equal((detail!.items as unknown[]).length, 2, `${key}/${dir}`);
    }
  }
});
