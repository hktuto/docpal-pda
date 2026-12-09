// Route-level tests for POST /admin/picking-orders/vmi-create (spec
// 2026-11-09-vmi-picking-excel-upload-design.md): batch-create one picking
// order per VMI Ref.No — type 'vmi', pending/unallocated, PO Line →
// line_number, Customer Item → cust_part_no (+ additional_data passthrough),
// Customer PO → additional_data.customer_po, batch duplicate-order_no 409,
// invalid org+sub-inventory pair 400. Same auth/fixture pattern as
// pickingStatusOverride.test.ts.

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { queryAll, queryGet } from "../../db/query.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const login = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await login.json()).token as string;
});

beforeEach(async () => {
  await reseed(client);
});

function create(orders: unknown[]) {
  return app.request("/admin/picking-orders/vmi-create", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ orders }),
  });
}

const vmiOrder = (orderNo: string, extra: Record<string, unknown> = {}) => ({
  orderNo,
  customerCode: "SZ-HUAWEI-02",
  orgId: 2,
  subInventoryCode: "STORE1",
  shipTo: "Huawei Technologies Co.,Ltd.",
  poNo: "VHWH00022045",
  items: [
    { partNo: "VMI-TEST-PART", qty: 2000, lineNumber: 1, customerItem: "07092612", customerPo: "PO-4501888" },
    { partNo: "VMI-TEST-PART", qty: 4000, lineNumber: 2 },
  ],
  ...extra,
});

test("creates one order per VMI group with type vmi and item passthrough", async () => {
  const res = await create([vmiOrder("VMI-58051"), vmiOrder("VMI-58052")]);
  assert.equal(res.status, 200);
  const body = await res.json<{ created: { id: string; orderNo: string }[] }>();
  assert.deepEqual(body.created.map((o) => o.orderNo), ["VMI-58051", "VMI-58052"]);

  const row = await queryGet<{ type: string; status: string; alloc: string }>(
    client.db,
    sql`SELECT picking_order_type AS type, status, allocation_status AS alloc FROM picking_orders WHERE order_no = 'VMI-58051'`
  );
  assert.equal(row!.type, "vmi");
  assert.equal(row!.status, "pending");

  const items = await queryAll<{
    line: number | null;
    qty: number;
    custPartNo: string | null;
    extra: { customerItem?: string; customer_po?: string } | null;
  }>(
    client.db,
    sql`SELECT pi.line_number AS line, pi.qty, pi.cust_part_no AS "custPartNo", pi.additional_data AS extra
        FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'VMI-58051' ORDER BY pi.line_number`
  );
  assert.equal(items.length, 2);
  assert.equal(items[0]!.line, 1);
  assert.equal(items[0]!.qty, 2000);
  assert.equal(items[0]!.custPartNo, "07092612"); // Customer Item → the column
  assert.equal(items[0]!.extra?.customerItem, "07092612"); // legacy passthrough kept
  assert.equal(items[0]!.extra?.customer_po, "PO-4501888"); // Customer PO per row
  assert.equal(items[1]!.custPartNo, null);
  assert.equal(items[1]!.extra, null);
});

test("keeps a non-integer PO Line as additional_data.poLine; line_number falls back to sequence", async () => {
  const res = await create([
    vmiOrder("VMI-58057", {
      items: [
        { partNo: "VMI-TEST-PART", qty: 2000, poLine: "18/1" },
        { partNo: "VMI-TEST-PART", qty: 4000, poLine: "1.1", lineNumber: 7 },
      ],
    }),
  ]);
  assert.equal(res.status, 200);
  const items = await queryAll<{ line: number | null; extra: { poLine?: string } | null }>(
    client.db,
    sql`SELECT pi.line_number AS line, pi.additional_data AS extra
        FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
        WHERE po.order_no = 'VMI-58057' ORDER BY pi.id`
  );
  assert.equal(items.length, 2);
  assert.equal(items[0]!.line, 1); // sequence fallback
  assert.equal(items[0]!.extra?.poLine, "18/1");
  assert.equal(items[1]!.line, 7); // explicit integer still wins
  assert.equal(items[1]!.extra?.poLine, "1.1");
});

test("rejects a batch whose refs already exist (409) without creating anything", async () => {
  const first = await create([vmiOrder("VMI-58051")]);
  assert.equal(first.status, 200);

  const dup = await create([vmiOrder("VMI-58053"), vmiOrder("VMI-58051")]);
  assert.equal(dup.status, 409);
  const n = await queryGet<{ n: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS n FROM picking_orders WHERE order_no = 'VMI-58053'`
  );
  assert.equal(n!.n, 0);
});

test("rejects an invalid org + sub-inventory pair (400)", async () => {
  const res = await create([vmiOrder("VMI-58054", { orgId: 999 })]);
  assert.equal(res.status, 400);
});

test("validates shape: empty items and bad qty (400)", async () => {
  assert.equal((await create([vmiOrder("VMI-58055", { items: [] })])).status, 400);
  assert.equal(
    (await create([vmiOrder("VMI-58056", { items: [{ partNo: "P", qty: 0 }] })])).status,
    400
  );
});

// ---- Cancel VMI order (DELETE /admin/picking-orders/:id/vmi, owner
// request 2026-12-09): fresh-order hard delete so the Ref.No re-uploads.

function cancelOrder(id: string) {
  return app.request(`/admin/picking-orders/${id}/vmi`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function createVmi(orderNo: string): Promise<string> {
  const res = await create([vmiOrder(orderNo)]);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { created: { id: string; orderNo: string }[] };
  return body.created[0]!.id;
}

/** The 409/4xx body is the raw snake-code message (plain text), not JSON. */
async function errorOf(res: Response): Promise<string> {
  return ((await res.text()) as string).trim();
}

async function firstItemId(orderId: string): Promise<string> {
  const item = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} ORDER BY id LIMIT 1`
  );
  return item!.id;
}

test("cancel: hard-deletes a fresh VMI order and the Ref.No re-uploads", async () => {
  const orderId = await createVmi("CXL-VMI-58101");
  const res = await cancelOrder(orderId);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: orderId, orderNo: "CXL-VMI-58101", deleted: true });

  // Hard delete: order + items gone (allocations cascade via items).
  const order = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE id = ${orderId}`);
  assert.equal(order, undefined);
  const items = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId}`
  );
  assert.equal(items.length, 0);

  // Audit trail + SSE notice survive the delete.
  const log = await queryGet<{ to_state: string }>(
    client.db,
    sql`SELECT to_state FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId} ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(log!.to_state, "deleted");
  const evt = await queryGet<{ type: string }>(
    client.db,
    sql`SELECT type FROM app_events WHERE data->>'id' = ${orderId} ORDER BY id DESC LIMIT 1`
  );
  assert.equal(evt!.type, "picking_order.deleted");

  // The point of the feature: the same VMI Ref.No uploads again.
  assert.equal((await create([vmiOrder("CXL-VMI-58101")])).status, 200);
});

test("cancel: 404 on an unknown order", async () => {
  assert.equal((await cancelOrder("CXL-NO-SUCH-ORDER")).status, 404);
});

test("cancel: rejects non-VMI orders (409)", async () => {
  const seeded = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`
  );
  assert.ok(seeded);
  const res = await cancelOrder(seeded!.id);
  assert.equal(res.status, 409);
  assert.equal(await errorOf(res), "not_vmi_picking_order");
});

test("cancel: an allocated order releases allocations (ledger + freed lot) and deletes", async () => {
  const orderId = await createVmi("CXL-VMI-58102");
  const itemId = await firstItemId(orderId);
  const lot = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM inventory_lots LIMIT 1`);
  assert.ok(lot);
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty, created_date, last_update_date)
        VALUES ('CXL-ALLOC-58102', ${itemId}, ${lot!.id}, 1, now(), now())`
  );
  // The reservation shows in the lot counter — cancel must give it back.
  await client.db.execute(sql`UPDATE inventory_lots SET allocated_qty = 1 WHERE id = ${lot!.id}`);
  await client.db.execute(
    sql`UPDATE picking_orders SET status = 'allocated', allocation_status = 'allocated' WHERE id = ${orderId}`
  );

  const res = await cancelOrder(orderId);
  assert.equal(res.status, 200);

  // Allocation rows + order + items are gone.
  const allocs = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE picking_item_id = ${itemId}`
  );
  assert.equal(allocs.length, 0);
  const order = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE id = ${orderId}`);
  assert.equal(order, undefined);

  // RESERVE-release ledger row naming the released allocation.
  const ledger = await queryGet<{ delta: number; reason: string; actorId: string | null }>(
    client.db,
    sql`SELECT qty_delta AS delta, txn_reason AS reason, actor_id AS "actorId"
        FROM inventory_transactions
        WHERE txn_type = 'RESERVE' AND qty_type = 'reserved' AND inventory_lot_id = ${lot!.id}
          AND reference_type = 'allocation' AND reference_id = 'CXL-ALLOC-58102'`
  );
  assert.ok(ledger);
  assert.equal(ledger!.delta, -1);
  assert.equal(ledger!.reason, "vmi order cancel: release allocation");
  assert.ok(ledger!.actorId);

  // The lot counter is back → available stock restored.
  const lotRow = await queryGet<{ allocated: number; available: number; total: number }>(
    client.db,
    sql`SELECT allocated_qty AS allocated, available_qty AS available, total_qty AS total
        FROM inventory_lots WHERE id = ${lot!.id}`
  );
  assert.equal(lotRow!.allocated, 0);
  assert.equal(lotRow!.available, lotRow!.total);

  // The Ref.No re-uploads even though the cancelled order was allocated.
  assert.equal((await create([vmiOrder("CXL-VMI-58102")])).status, 200);
});

test("cancel: a transfer-promise allocation re-opens the transfer put-away task", async () => {
  const orderId = await createVmi("CXL-VMI-58107");
  const itemId = await firstItemId(orderId);
  // Transfer order finished with an unshelved physical remainder — the
  // picking promise covered it (no task yet); releasing the promise must
  // restore a put-away task (syncTransferPutAwayTask contract).
  await client.db.execute(
    sql`INSERT INTO internal_transfer_orders (id, order_no, status) VALUES ('CXL-ITO-58107', 'ITO-CXL-58107', 'finished')`
  );
  await client.db.execute(
    sql`INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty)
        VALUES ('CXL-ITI-58107', 'CXL-ITO-58107', 'VMI-TEST-PART', 5)`
  );
  await client.db.execute(
    sql`INSERT INTO internal_transfer_packages (id, transfer_item_id, transfer_order_id, source_type, source_id, qty)
        VALUES ('CXL-ITP-58107', 'CXL-ITI-58107', 'CXL-ITO-58107', 'inventory_lot', 'CXL-LOT-X', 3)`
  );
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, internal_transfer_item_id, qty, created_date, last_update_date)
        VALUES ('CXL-ALLOC-58107', ${itemId}, 'CXL-ITI-58107', 2, now(), now())`
  );
  await client.db.execute(sql`UPDATE picking_orders SET status = 'allocated' WHERE id = ${orderId}`);

  const res = await cancelOrder(orderId);
  assert.equal(res.status, 200);

  // Promise allocation released — ledger row without a lot (part_no from the item).
  const allocs = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM allocations WHERE picking_item_id = ${itemId}`
  );
  assert.equal(allocs.length, 0);
  const ledger = await queryGet<{ delta: number; lotId: string | null; partNo: string }>(
    client.db,
    sql`SELECT qty_delta AS delta, inventory_lot_id AS "lotId", part_no AS "partNo"
        FROM inventory_transactions
        WHERE txn_type = 'RESERVE' AND qty_type = 'reserved' AND reference_id = 'CXL-ALLOC-58107'`
  );
  assert.ok(ledger);
  assert.equal(ledger!.delta, -2);
  assert.equal(ledger!.lotId, null);
  assert.equal(ledger!.partNo, "VMI-TEST-PART");

  // The transfer's put-away task came back for the unshelved remainder.
  const task = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM put_away_tasks WHERE internal_transfer_order_id = 'CXL-ITO-58107'`
  );
  assert.equal(task!.status, "pending");
});

test("cancel: rejects an order with a package scan trace (409)", async () => {
  const orderId = await createVmi("CXL-VMI-58103");
  await client.db.execute(
    sql`INSERT INTO picking_packages (id, picking_order_id, picking_part_no, source_type, source_id, qty, created_date, last_update_date)
        VALUES (gen_random_uuid()::text, ${orderId}, 'CXL-TEST-PART', 'inventory_lot', 'CXL-TEST-SRC', 1, now(), now())`
  );
  const res = await cancelOrder(orderId);
  assert.equal(res.status, 409);
  assert.equal(await errorOf(res), "picking_order_has_scans");
});

test("cancel: rejects an order with shipping boxes (409)", async () => {
  const orderId = await createVmi("CXL-VMI-58104");
  await client.db.execute(
    sql`INSERT INTO shipping_boxes (id, picking_order_id, created_date, last_update_date)
        VALUES ('BOX-CXL-58104', ${orderId}, now(), now())`
  );
  const res = await cancelOrder(orderId);
  assert.equal(res.status, 409);
  assert.equal(await errorOf(res), "picking_order_has_boxes");
});

test("cancel: rejects a status past allocated (409) and a live PDA work lock (409)", async () => {
  // 'allocated' is now cancellable (release case above); 'picking' is not.
  const started = await createVmi("CXL-VMI-58105");
  await client.db.execute(sql`UPDATE picking_orders SET status = 'picking' WHERE id = ${started}`);
  const res = await cancelOrder(started);
  assert.equal(res.status, 409);
  assert.equal(await errorOf(res), "picking_order_not_pending");

  const locked = await createVmi("CXL-VMI-58106");
  const user = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator' LIMIT 1`);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${user!.id}, working_at = now() WHERE id = ${locked}`
  );
  const res2 = await cancelOrder(locked);
  assert.equal(res2.status, 409);
  assert.equal(await errorOf(res2), "picking_order_locked");
});
