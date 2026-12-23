// Internal transfer allocation engine + assignment (spec
// 2026-11-10-internal-transfer-admin-allocate-design.md). Fixtures build on
// the demo world (reseed per test) + direct inserts into the
// internal_transfer_* tables (created by migration 0017; not in the seed
// ALL_TABLES wipe, so they are cleared per test — same pattern as
// internalTransfer.test.ts).

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { HTTPException } from "hono/http-exception";
import {
  allocateForInternalTransferOrder,
  addManualInternalTransferAllocation,
  addManualInternalTransferAllocations,
  removeInternalTransferAllocation,
  refreshTransferAllocationStatus,
  recomputeTransferItem,
  listPickablePickingOrders,
  addManualTransferPromise,
  removeManualTransferPromise,
} from "./internalTransferAllocate.js";
import { listInternalTransferOrderLogs } from "./internalTransfer.js";
import { listInternalTransferQueue } from "./internalTransferPicking.js";
import { allocateForPickingOrder, removePickingAllocation, addManualPickingAllocation } from "./allocate.js";
import { syncTransferPutAwayTask } from "./internalTransferPutAway.js";
import { confirmReceivingArrival } from "./receiving.js";
import {
  _setPickingFromSubinventoryOrgsForTests,
  _setReceivingSubInventoryRulesForTests,
  _resetFlowConfigForTests,
} from "../config.js";

let client: TestDb;
let ACTOR: string;
let LOT_18: string; // demo lot — part RK73H1JTTD1002F, dc 2603, 1000, org 2/STORE1

async function idOf(q: ReturnType<typeof sql>): Promise<string> {
  const rows = await client.db.execute(q);
  return (rows[0] as any).id as string;
}

before(async () => {
  client = await setupTestDb();
  ACTOR = await idOf(sql`SELECT id FROM users WHERE username = 'operator'`);
  LOT_18 = await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0001' AND part_no = 'RK73H1JTTD1002F'`);
});

beforeEach(async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM internal_transfer_allocations`);
  await client.db.execute(sql`DELETE FROM internal_transfer_items`);
  await client.db.execute(sql`DELETE FROM internal_transfer_orders`);
  // hermetic world: no demo picking demand competing for the lots
  await client.db.execute(sql`DELETE FROM picking_orders`);
});

async function insertTransfer(
  orderNo: string,
  opts: { fromOrgId?: number; fromSub?: string; toOrgId?: number; toSub?: string; status?: string } = {}
): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_orders (id, order_no, from_org_id, from_sub_inventory_code, to_org_id, to_sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${id}, ${orderNo}, ${opts.fromOrgId ?? 2}, ${opts.fromSub ?? "STORE1"}, ${opts.toOrgId ?? 5}, ${opts.toSub ?? null}, ${opts.status ?? "pending"}, 1, now(), now())`);
  return id;
}

async function insertTransferItem(
  transferOrderId: string,
  partNo: string,
  qty: number,
  poNo: string | null = null
): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_items (id, transfer_order_id, part_no, qty, po_no, line_number, created_date, last_update_date)
    VALUES (${id}, ${transferOrderId}, ${partNo}, ${qty}, ${poNo}, 1, now(), now())`);
  return id;
}

async function insertPickingOrder(
  orderNo: string,
  orgId: number,
  partNo: string,
  qty: number,
  status = "pending",
  sub = "STORE1"
): Promise<{ orderId: string; itemId: string }> {
  const orderId = randomUUID();
  const itemId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, customer_code, org_id, sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${orderId}, ${orderNo}, 'ACME', ${orgId}, ${sub}, ${status}, 1, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, created_date, last_update_date)
    VALUES (${itemId}, ${orderId}, ${partNo}, ${qty}, 1, 1, 1, now(), now())`);
  return { orderId, itemId };
}

async function rejects(fn: () => Promise<unknown>, message: string): Promise<void> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof HTTPException, `expected HTTPException, got ${err}`);
    assert.equal(err.message, message);
    return;
  }
  assert.fail(`expected HTTPException ${message}`);
}

test("reallocate: shelf FIFO from the from_ partition, counters + status maintained, idempotent", async () => {
  const transferId = await insertTransfer("ITO-A1");
  const item1 = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);
  const item2 = await insertTransferItem(transferId, "RK73H1JTTD4702F", 250); // only 200 on shelf (LOT_29)

  const s = await allocateForInternalTransferOrder(client.db, transferId);
  assert.equal(s.demands, 2);
  assert.equal(s.fullyAllocated, 1);
  assert.equal(s.partiallyAllocated, 1);
  assert.equal(s.allocationsCreated, 2);
  assert.equal(s.changed, true);

  const rows = await client.db.execute(sql`
    SELECT transfer_item_id AS item, inventory_lot_id AS lot, qty FROM internal_transfer_allocations
    WHERE transfer_item_id IN (${item1}, ${item2}) ORDER BY qty DESC`);
  assert.deepEqual(
    rows.map((r: any) => [r.item, r.lot, Number(r.qty)]),
    [
      [item1, LOT_18, 600],
      [item2, await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002' AND part_no = 'RK73H1JTTD4702F'`), 200],
    ]
  );

  const lot = await client.db.execute(sql`SELECT allocated_qty FROM inventory_lots WHERE id = ${LOT_18}`);
  assert.equal(Number((lot[0] as any).allocated_qty), 600);

  const items = await client.db.execute(sql`
    SELECT id, allocated_qty FROM internal_transfer_items WHERE transfer_order_id = ${transferId}`);
  const byId = new Map(items.map((r: any) => [r.id, Number(r.allocated_qty)]));
  assert.equal(byId.get(item1), 600);
  assert.equal(byId.get(item2), 200);

  const order = await client.db.execute(sql`
    SELECT status, allocation_status FROM internal_transfer_orders WHERE id = ${transferId}`);
  assert.equal((order[0] as any).status, "pending"); // stage 1 never touches order status
  assert.equal((order[0] as any).allocation_status, "partial");

  const ledger = await client.db.execute(sql`
    SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE reference_type = 'internal_transfer_allocation' AND txn_reason = 'recompute: reserve'`);
  assert.equal(Number((ledger[0] as any).n), 2);

  // idempotent re-run: same auto rows rebuilt → changed = false
  const s2 = await allocateForInternalTransferOrder(client.db, transferId);
  assert.equal(s2.changed, false);
  assert.equal(s2.allocationsRemoved, 2);
  assert.equal(s2.allocationsCreated, 2);
});

test("reallocate: FIFO prefers the oldest date code, partial across lots", async () => {
  // a second lot of the same part, older than LOT_18's 0326 (lexicographic FIFO)
  const oldLot = randomUUID();
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, org_id, sub_inventory_code, date_code, total_qty, allocated_qty, created_date, last_update_date)
    VALUES (${oldLot}, 'RK73H1JTTD1002F', 2, 'STORE1', '0111', 300, 0, now(), now())`);

  const transferId = await insertTransfer("ITO-FIFO");
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 700);

  await allocateForInternalTransferOrder(client.db, transferId);
  // FIFO semantics show up in WHICH lots get how much (old lot drained first,
  // LOT_18 partially) — not in row order: both rows share one tx and can land
  // on the same created_date millisecond, making ORDER BY tie-break on random
  // v7 bits. Compare as a sorted mapping instead.
  const rows = await client.db.execute(sql`
    SELECT inventory_lot_id AS lot, qty FROM internal_transfer_allocations
    WHERE transfer_item_id = ${item}`);
  assert.deepEqual(
    rows.map((r: any) => [r.lot, Number(r.qty)]).sort((a: any[], b: any[]) => (a[0] < b[0] ? -1 : 1)),
    [
      [oldLot, 300],
      [LOT_18, 400],
    ].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  );
});

test("reallocate: sources outside the from_ partition are never used", async () => {
  // from_ at a partition where RK73H1JTTD1002F has no stock (org 5/CHECKING
  // exists in org_info; the only lot sits at org 2/STORE1)
  const transferId = await insertTransfer("ITO-OTHER-ORG", { fromOrgId: 5, fromSub: "CHECKING" });
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100);

  const s = await allocateForInternalTransferOrder(client.db, transferId);
  assert.equal(s.demands, 1);
  assert.equal(s.allocationsCreated, 0);
  assert.equal(s.fullyAllocated, 0);
  const rows = await client.db.execute(sql`SELECT allocated_qty FROM internal_transfer_items WHERE id = ${item}`);
  assert.equal(Number((rows[0] as any).allocated_qty), 0);
  const order = await client.db.execute(sql`SELECT allocation_status FROM internal_transfer_orders WHERE id = ${transferId}`);
  assert.equal((order[0] as any).allocation_status, "unallocated");
});

test("reallocate: manual pins survive the wipe and pre-cover demand", async () => {
  const transferId = await insertTransfer("ITO-PIN");
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);
  const pinId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO internal_transfer_allocations (id, transfer_item_id, inventory_lot_id, qty, manual, created_date, last_update_date)
    VALUES (${pinId}, ${item}, ${LOT_18}, 100, true, now(), now())`);

  const s = await allocateForInternalTransferOrder(client.db, transferId);
  assert.equal(s.allocationsRemoved, 0); // the manual row is never wiped
  const rows = await client.db.execute(sql`
    SELECT id, qty, manual FROM internal_transfer_allocations WHERE transfer_item_id = ${item}`);
  assert.equal(rows.length, 2);
  const pinRow = rows.find((r: any) => r.id === pinId) as any;
  const autoRow = rows.find((r: any) => r.id !== pinId) as any;
  assert.equal(Number(pinRow.qty), 100);
  assert.equal(pinRow.manual, true);
  assert.equal(Number(autoRow.qty), 500); // demand pre-covered by the pin (600 − 100)
  assert.equal(autoRow.manual, false);
  const it = await client.db.execute(sql`SELECT allocated_qty FROM internal_transfer_items WHERE id = ${item}`);
  assert.equal(Number((it[0] as any).allocated_qty), 600);
});

test("reallocate: guards — unknown order, closed status, live work lock", async () => {
  await rejects(() => allocateForInternalTransferOrder(client.db, randomUUID()), "transfer_order_not_found");

  const closed = await insertTransfer("ITO-CLOSED", { status: "finished" });
  await insertTransferItem(closed, "RK73H1JTTD1002F", 10);
  await rejects(() => allocateForInternalTransferOrder(client.db, closed), "order_not_open");

  const locked = await insertTransfer("ITO-LOCKED");
  await insertTransferItem(locked, "RK73H1JTTD1002F", 10);
  await client.db.execute(sql`
    UPDATE internal_transfer_orders SET working_by = ${ACTOR}, working_at = now() WHERE id = ${locked}`);
  await rejects(() => allocateForInternalTransferOrder(client.db, locked), "lock_held");
});

test("shared pool: transfer reservations reduce picking availability and survive picking runs", async () => {
  const transferId = await insertTransfer("ITO-SHARED");
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);
  await allocateForInternalTransferOrder(client.db, transferId);

  // picking demand for the same part/partition: only 400 remain on the lot
  const p = await insertPickingOrder("SO-SHARED", 2, "RK73H1JTTD1002F", 1000);
  const s = await allocateForPickingOrder(client.db, p.orderId);
  assert.equal(s.fullyAllocated, 0);
  assert.equal(s.partiallyAllocated, 1);
  const pk = await client.db.execute(sql`
    SELECT COALESCE(SUM(qty), 0)::int AS q FROM allocations WHERE picking_item_id = ${p.itemId}`);
  assert.equal(Number((pk[0] as any).q), 400);
  // the transfer's rows were untouched by the picking run (separate table)
  const tr = await client.db.execute(sql`
    SELECT COALESCE(SUM(qty), 0)::int AS q FROM internal_transfer_allocations WHERE transfer_item_id = ${item}`);
  assert.equal(Number((tr[0] as any).q), 600);
});

test("shared pool: recomputeLot keeps the transfer's share after a picking-side remove", async () => {
  const p = await insertPickingOrder("SO-RM", 2, "RK73H1JTTD1002F", 400);
  await allocateForPickingOrder(client.db, p.orderId);

  const transferId = await insertTransfer("ITO-RM");
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);
  await allocateForInternalTransferOrder(client.db, transferId);

  let lot = await client.db.execute(sql`SELECT allocated_qty FROM inventory_lots WHERE id = ${LOT_18}`);
  assert.equal(Number((lot[0] as any).allocated_qty), 1000);

  const allocId = await idOf(sql`SELECT id FROM allocations WHERE picking_item_id = ${p.itemId}`);
  await removePickingAllocation(client.db, p.orderId, p.itemId, allocId, ACTOR);

  // the picking release recomputed the lot counter from BOTH tables — the
  // transfer's 600 must survive (was a Σ allocations-only recompute before)
  lot = await client.db.execute(sql`SELECT allocated_qty FROM inventory_lots WHERE id = ${LOT_18}`);
  assert.equal(Number((lot[0] as any).allocated_qty), 600);
});

test("shared pool: dock stock is never double-booked across the two engines", async () => {
  const receivingOrderId = await idOf(sql`SELECT id FROM receiving_orders WHERE batch_no = '100003'`);
  const invoiceId = await idOf(sql`SELECT id FROM receiving_invoices WHERE receiving_order_id = ${receivingOrderId}`);
  for (let i = 1; i <= 2; i++) {
    await client.db.execute(sql`
      INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, wcl_item_no, po_no, po_line, line_qty, ctn_no, date_code, org_id, sub_inventory_code)
      VALUES (${randomUUID()}, ${invoiceId}, 'IT-DOCK-PART', 'IT-DOCK-PART', 'PO-IT-1', ${String(i)}, 1000, ${`IT-B${i}`}, '2610', 2, 'STORE1')`);
  }
  // confirm with no picking demand alive → the dock stays free (the scoped
  // run only knows picking demand; transfer demand is not its concern)
  await confirmReceivingArrival(client.db, receivingOrderId, ACTOR);

  const transferId = await insertTransfer("ITO-DOCK");
  const item = await insertTransferItem(transferId, "IT-DOCK-PART", 1500);
  await allocateForInternalTransferOrder(client.db, transferId);
  const tr = await client.db.execute(sql`
    SELECT COALESCE(SUM(qty), 0)::int AS q, COUNT(*)::int AS n
    FROM internal_transfer_allocations WHERE transfer_item_id = ${item}`);
  assert.equal(Number((tr[0] as any).q), 1500);
  assert.equal(Number((tr[0] as any).n), 2); // box-level rows: 1000 + 500

  // picking demand on the same dock: only 500 remain — the picking run nets
  // the transfer's rows out of dock availability (loadReceivingSources union)
  const p = await insertPickingOrder("SO-DOCK", 2, "IT-DOCK-PART", 500);
  const s = await allocateForPickingOrder(client.db, p.orderId);
  assert.equal(s.fullyAllocated, 1);
  const perBox = await client.db.execute(sql`
    SELECT rii.ctn_no AS box,
           COALESCE((SELECT SUM(qty) FROM allocations a WHERE a.receiving_invoice_item_id = rii.id), 0)::int
             + COALESCE((SELECT SUM(qty) FROM internal_transfer_allocations ita WHERE ita.receiving_invoice_item_id = rii.id), 0)::int AS held
    FROM receiving_invoice_items rii WHERE rii.part_no = 'IT-DOCK-PART' ORDER BY rii.ctn_no`);
  assert.deepEqual(
    perBox.map((r: any) => [r.box, Number(r.held)]),
    [
      ["IT-B1", 1000],
      ["IT-B2", 1000],
    ]
  );
});

test("manual add/remove: pins, caps, ledger — and availability nets both engines", async () => {
  const transferId = await insertTransfer("ITO-MANUAL");
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);
  const item2 = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);

  const added = await addManualInternalTransferAllocation(client.db, transferId, item, { qty: 200, inventoryLotId: LOT_18 }, ACTOR);
  assert.equal(added.qty, 200);
  let it = await client.db.execute(sql`SELECT allocated_qty FROM internal_transfer_items WHERE id = ${item}`);
  assert.equal(Number((it[0] as any).allocated_qty), 200);
  let lot = await client.db.execute(sql`SELECT allocated_qty FROM inventory_lots WHERE id = ${LOT_18}`);
  assert.equal(Number((lot[0] as any).allocated_qty), 200);

  // over_allocation: Σ allocations would exceed the item's open qty (200 + 500 > 600)
  await rejects(
    () => addManualInternalTransferAllocation(client.db, transferId, item, { qty: 500, inventoryLotId: LOT_18 }, ACTOR),
    "over_allocation"
  );
  // insufficient_available: the lot only has 800 left, the pin asks 900
  await rejects(
    () => addManualInternalTransferAllocation(client.db, transferId, item2, { qty: 900, inventoryLotId: LOT_18 }, ACTOR),
    "insufficient_available"
  );
  // 400 / source_required mirror the picking action
  await rejects(
    () => addManualInternalTransferAllocation(client.db, transferId, item, { qty: 0, inventoryLotId: LOT_18 }, ACTOR),
    "invalid_qty"
  );

  const removed = await removeInternalTransferAllocation(client.db, transferId, item, added.allocationId, ACTOR);
  assert.deepEqual(removed, { removed: 1, qty: 200 });
  it = await client.db.execute(sql`SELECT allocated_qty FROM internal_transfer_items WHERE id = ${item}`);
  assert.equal(Number((it[0] as any).allocated_qty), 0);
  lot = await client.db.execute(sql`SELECT allocated_qty FROM inventory_lots WHERE id = ${LOT_18}`);
  assert.equal(Number((lot[0] as any).allocated_qty), 0);
  const ledger = await client.db.execute(sql`
    SELECT COUNT(*)::int AS n FROM inventory_transactions
    WHERE reference_type = 'internal_transfer_allocation' AND txn_reason = 'admin: manual allocation'`);
  assert.equal(Number((ledger[0] as any).n), 1);
});

test("manual batch: two pins succeed; over remaining rolls the whole set back", async () => {
  const transferId = await insertTransfer("ITO-BATCH");
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);

  const ok = await addManualInternalTransferAllocations(
    client.db,
    transferId,
    item,
    [
      { qty: 100, inventoryLotId: LOT_18 },
      { qty: 200, inventoryLotId: LOT_18 },
    ],
    ACTOR
  );
  assert.equal(ok.totalQty, 300);
  assert.equal(ok.allocations.length, 2);
  let it = await client.db.execute(sql`SELECT allocated_qty FROM internal_transfer_items WHERE id = ${item}`);
  assert.equal(Number((it[0] as any).allocated_qty), 300);
  let rows = await client.db.execute(sql`
    SELECT qty FROM internal_transfer_allocations WHERE transfer_item_id = ${item} ORDER BY qty`);
  assert.deepEqual(
    rows.map((r: any) => Number(r.qty)),
    [100, 200]
  );

  // wipe and prove all-or-nothing: second row would push past open qty
  await client.db.execute(sql`DELETE FROM internal_transfer_allocations WHERE transfer_item_id = ${item}`);
  await client.db.execute(sql`UPDATE internal_transfer_items SET allocated_qty = 0 WHERE id = ${item}`);
  await client.db.execute(sql`UPDATE inventory_lots SET allocated_qty = 0 WHERE id = ${LOT_18}`);

  await rejects(
    () =>
      addManualInternalTransferAllocations(
        client.db,
        transferId,
        item,
        [
          { qty: 400, inventoryLotId: LOT_18 },
          { qty: 400, inventoryLotId: LOT_18 },
        ],
        ACTOR
      ),
    "over_allocation"
  );
  it = await client.db.execute(sql`SELECT allocated_qty FROM internal_transfer_items WHERE id = ${item}`);
  assert.equal(Number((it[0] as any).allocated_qty), 0);
  rows = await client.db.execute(sql`
    SELECT COUNT(*)::int AS n FROM internal_transfer_allocations WHERE transfer_item_id = ${item}`);
  assert.equal(Number((rows[0] as any).n), 0);
});

test("picking re-allocate: confirmed transfer items are supply at the resolved pair; pending are not", async () => {
  const transferId = await insertTransfer("ITO-SUPPLY", { toOrgId: 5, toSub: "CHECKING" });
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100);
  // Picking demand at the transfer's resolved supply pair (rules off → sub
  // falls back to to_sub_inventory_code)
  const p = await insertPickingOrder("SO-SUPPLY", 5, "RK73H1JTTD1002F", 100, "pending", "CHECKING");

  // pending → no supply
  let s = await allocateForPickingOrder(client.db, p.orderId);
  assert.equal(s.fullyAllocated, 0);
  let rows = await client.db.execute(sql`
    SELECT COUNT(*)::int AS n FROM allocations WHERE picking_item_id = ${p.itemId}`);
  assert.equal(Number((rows[0] as any).n), 0);

  await client.db.execute(sql`UPDATE internal_transfer_orders SET status = 'allocated' WHERE id = ${transferId}`);
  s = await allocateForPickingOrder(client.db, p.orderId);
  assert.equal(s.fullyAllocated, 1);
  rows = await client.db.execute(sql`
    SELECT qty, internal_transfer_item_id AS tid FROM allocations WHERE picking_item_id = ${p.itemId}`);
  assert.equal(rows.length, 1);
  assert.equal(Number((rows[0] as any).qty), 100);
  assert.equal((rows[0] as any).tid, item);
});

test("transfer supply pair precedence: an operator-set to_sub beats the receiving rule conversion", async () => {
  // 2026-12-16 owner report (HK transfer 23679144 → picking ME2612-0183/0172):
  // matchSubInventoryRule returns a value whenever to_org has a rule group
  // (pattern hit → pattern value, miss → group default), so the old
  // `rule ?? to_sub` fallback was dead code and silently overrode the
  // operator's explicit destination. org-140 rule "317*" → SZHK1, the item's
  // po_no '317A52712#NCI' hits it, but to_sub='HUAWEI-CAR' must win — the
  // put-away destination is stamped from the raw to_ columns, so matching the
  // rule value here would split supply pair vs physical destination.
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [140], patterns: [{ poNoPattern: "317*", subInventoryCode: "SZHK1" }], default: "STORE1" },
  ]);
  try {
    const transferId = await insertTransfer("ITO-TOSUB", { toOrgId: 140, toSub: "HUAWEI-CAR", status: "allocated" });
    const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100, "317A52712#NCI");
    const p = await insertPickingOrder("SO-TOSUB", 140, "RK73H1JTTD1002F", 100, "pending", "HUAWEI-CAR");
    const s = await allocateForPickingOrder(client.db, p.orderId);
    assert.equal(s.fullyAllocated, 1);
    const rows = await client.db.execute(sql`
      SELECT internal_transfer_item_id AS tid FROM allocations WHERE picking_item_id = ${p.itemId}`);
    assert.equal(rows.length, 1);
    assert.equal((rows[0] as any).tid, item);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("transfer supply pair precedence: empty to_sub still converts via the receiving rule", async () => {
  // to_sub empty (the common upstream case) → TN-style conversion unchanged:
  // po_no '317A52712#NCI' hits the org-140 "317*" rule → supply pair SZHK1.
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [140], patterns: [{ poNoPattern: "317*", subInventoryCode: "SZHK1" }], default: "STORE1" },
  ]);
  try {
    const transferId = await insertTransfer("ITO-RULE", { toOrgId: 140, status: "allocated" });
    const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100, "317A52712#NCI");
    const p = await insertPickingOrder("SO-RULE", 140, "RK73H1JTTD1002F", 100, "pending", "SZHK1");
    const s = await allocateForPickingOrder(client.db, p.orderId);
    assert.equal(s.fullyAllocated, 1);
    const rows = await client.db.execute(sql`
      SELECT internal_transfer_item_id AS tid FROM allocations WHERE picking_item_id = ${p.itemId}`);
    assert.equal(rows.length, 1);
    assert.equal((rows[0] as any).tid, item);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("picking re-allocate: supply netting — two orders share one transfer item", async () => {
  const transferId = await insertTransfer("ITO-NET", { toOrgId: 5, toSub: "CHECKING" });
  await insertTransferItem(transferId, "RK73H1JTTD1002F", 100);
  await client.db.execute(sql`UPDATE internal_transfer_orders SET status = 'allocated' WHERE id = ${transferId}`);
  const a = await insertPickingOrder("SO-NET-A", 5, "RK73H1JTTD1002F", 60, "pending", "CHECKING");
  const b = await insertPickingOrder("SO-NET-B", 5, "RK73H1JTTD1002F", 60, "pending", "CHECKING");

  const sa = await allocateForPickingOrder(client.db, a.orderId);
  assert.equal(sa.fullyAllocated, 1);
  // order B nets A's promise out of supply → only 40 left
  const sb = await allocateForPickingOrder(client.db, b.orderId);
  assert.equal(sb.partiallyAllocated, 1);
  const held = await client.db.execute(sql`
    SELECT COALESCE(SUM(qty), 0)::int AS q FROM allocations WHERE picking_item_id = ${b.itemId}`);
  assert.equal(Number((held[0] as any).q), 40);
  const total = await client.db.execute(sql`
    SELECT COALESCE(SUM(qty), 0)::int AS q FROM allocations
    WHERE internal_transfer_item_id IN (SELECT id FROM internal_transfer_items WHERE transfer_order_id = ${transferId})`);
  assert.equal(Number((total[0] as any).q), 100); // never over-promised
});

test("picking re-allocate: directly shelved transfer packages no longer count as future supply", async () => {
  const transferId = await insertTransfer("ITO-SUPPLY-SHELVED", { toOrgId: 5, toSub: "CHECKING" });
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100);
  await client.db.execute(sql`UPDATE internal_transfer_orders SET status = 'picking' WHERE id = ${transferId}`);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_packages
      (id, transfer_item_id, transfer_order_id, source_type, source_id, qty, shelf_code, created_date, last_update_date)
    VALUES (${randomUUID()}, ${item}, ${transferId}, 'inventory_lot', ${LOT_18}, 40, 'A0102', now(), now())`);
  const p = await insertPickingOrder("SO-SUPPLY-SHELVED", 5, "RK73H1JTTD1002F", 100, "pending", "CHECKING");

  const { searchStock } = await import("./stocksearch.js");
  const stock = await searchStock(client.db, { partNo: "RK73H1JTTD1002F" });
  assert.equal(stock.internalTransfers.length, 1);
  assert.equal(stock.internalTransfers[0]!.available, 60);

  const summary = await allocateForPickingOrder(client.db, p.orderId);
  assert.equal(summary.partiallyAllocated, 1);
  const rows = await client.db.execute(sql`
    SELECT qty FROM allocations WHERE picking_item_id = ${p.itemId}`);
  assert.equal(Number((rows[0] as any).qty), 60);
  const after = await searchStock(client.db, { partNo: "RK73H1JTTD1002F" });
  assert.equal(after.internalTransfers.length, 0);
});

async function insertPromise(pickingItemId: string, transferItemId: string, qty: number): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, internal_transfer_item_id, qty, manual, created_date, last_update_date)
    VALUES (${id}, ${pickingItemId}, ${transferItemId}, ${qty}, false, now(), now())`);
  return id;
}

async function insertPutAwayTask(transferOrderId: string): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO put_away_tasks (id, internal_transfer_order_id, org_id, sub_inventory_code, status, created_date, last_update_date)
    VALUES (${id}, ${transferOrderId}, 5, NULL, 'pending', now(), now())`);
  return id;
}

test("put-away task lifecycle follows actual unshelved packages, not stale promises", async () => {
  const transferId = await insertTransfer("ITO-TASK", { toOrgId: 5 });
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100);
  await client.db.execute(sql`UPDATE internal_transfer_orders SET status = 'finished' WHERE id = ${transferId}`);
  const p = await insertPickingOrder("SO-TASK", 5, "RK73H1JTTD1002F", 100, "pending", "CHECKING");

  // No actual remainder: a stale pending task is removed and is not recreated
  // merely by adding/removing a post-finish promise.
  await insertPutAwayTask(transferId);
  const promiseId = await insertPromise(p.itemId, item, 100);
  await syncTransferPutAwayTask(client.db, { transferOrderId: transferId });
  let task = await client.db.execute(sql`SELECT id FROM put_away_tasks WHERE internal_transfer_order_id = ${transferId}`);
  assert.equal(task.length, 0);
  await client.db.execute(sql`DELETE FROM allocations WHERE id = ${promiseId}`);
  await syncTransferPutAwayTask(client.db, { transferOrderId: transferId });
  task = await client.db.execute(sql`SELECT id FROM put_away_tasks WHERE internal_transfer_order_id = ${transferId}`);
  assert.equal(task.length, 0);

  // A real unshelved remainder creates pending work. Shelving it while leaving
  // no unshelved rows completes the task rather than deleting its history.
  await client.db.execute(sql`
    INSERT INTO internal_transfer_packages
      (id, transfer_item_id, transfer_order_id, source_type, source_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${item}, ${transferId}, 'inventory_lot', ${LOT_18}, 40, now(), now())`);
  await syncTransferPutAwayTask(client.db, { transferOrderId: transferId });
  task = await client.db.execute(sql`SELECT id, status FROM put_away_tasks WHERE internal_transfer_order_id = ${transferId}`);
  assert.equal(task.length, 1);
  assert.equal((task[0] as any).status, "pending");
  await client.db.execute(sql`
    UPDATE internal_transfer_packages SET shelf_code = 'A0102' WHERE transfer_order_id = ${transferId}`);
  await syncTransferPutAwayTask(client.db, { transferOrderId: transferId });
  task = await client.db.execute(sql`SELECT status FROM put_away_tasks WHERE internal_transfer_order_id = ${transferId}`);
  assert.equal((task[0] as any).status, "completed");
});

test("manual pin: picking supply pin on a transfer item, guards + lifecycle sync", async () => {
  const transferId = await insertTransfer("ITO-PIN-P", { toOrgId: 5 });
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100);
  await client.db.execute(sql`UPDATE internal_transfer_orders SET status = 'allocated' WHERE id = ${transferId}`);
  const p = await insertPickingOrder("SO-PIN-P", 5, "RK73H1JTTD1002F", 80, "pending", "CHECKING");

  // pending transfers are not pinnable
  const pendingId = (await insertTransfer("ITO-PIN-P2", { toOrgId: 5 })) ;
  const pendingItem = await insertTransferItem(pendingId, "RK73H1JTTD1002F", 100);
  await rejects(
    () => addManualPickingAllocation(client.db, p.orderId, p.itemId, { qty: 10, internalTransferItemId: pendingItem }, ACTOR),
    "transfer_not_confirmed"
  );

  const added = await addManualPickingAllocation(client.db, p.orderId, p.itemId, { qty: 60, internalTransferItemId: item }, ACTOR);
  assert.equal(added.qty, 60);
  let rows = await client.db.execute(sql`
    SELECT qty, manual FROM allocations WHERE picking_item_id = ${p.itemId}`);
  assert.equal(rows.length, 1);
  assert.equal(Number((rows[0] as any).qty), 60);
  assert.equal((rows[0] as any).manual, true);

  // over the item's supply (60 pinned + 60 more > 100)
  await rejects(
    () => addManualPickingAllocation(client.db, p.orderId, p.itemId, { qty: 60, internalTransferItemId: item }, ACTOR),
    "insufficient_available"
  );
  void transferId;
});

test("detail payload embeds item allocations and per-item picking promises", async () => {
  const transferId = await insertTransfer("ITO-DETAIL");
  const item = await insertTransferItem(transferId, "RK73H1JTTD1002F", 100);
  await client.db.execute(sql`
    INSERT INTO internal_transfer_allocations (id, transfer_item_id, inventory_lot_id, qty, created_date, last_update_date)
    VALUES (${randomUUID()}, ${item}, ${LOT_18}, 100, now(), now())`);
  const p = await insertPickingOrder("SO-DET", 5, "RK73H1JTTD1002F", 10, "pending", "CHECKING");
  await insertPromise(p.itemId, item, 40);

  const { getInternalTransferOrder } = await import("./internalTransfer.js");
  const detail = await getInternalTransferOrder(client.db, transferId);
  assert.ok(detail);
  assert.equal((detail.order as any).promisedItems, 1);
  const items = detail.items as any[];
  assert.equal(items.length, 1);
  assert.equal(items[0].promisedQty, 40);
  assert.equal(items[0].promisedOrders, "SO-DET");
  assert.equal(items[0].allocations.length, 1);
  const a = items[0].allocations[0];
  assert.equal(a.qty, 100);
  assert.equal(a.sourceType, "lot");
  // picking-shaped embeds: the items table reuses the shared Allocations*Row
  // + AllocationDetail components on these fields
  assert.equal(a.lot.totalQty, 1000);
  assert.equal(a.lot.shelfCode, "A0101");
  assert.equal(a.receiving, null);
  assert.equal(a.outdated, true); // LOT_18's dc 0326 is far past the 2-year threshold
});

test("source scope: a foreign from_org_id converts via the from_subinventory → Org rule (tn parity)", async () => {
  // The synced pair (7, SZHK2) holds no stock; SZHK2 is listed under the
  // org-143 group and org 143's receiving rule defaults to STORE1 — the
  // demand must search (143, STORE1), mirroring the picking-side tn lines
  // (resolveDemandLocation).
  _setPickingFromSubinventoryOrgsForTests([{ orgId: 143, fromSubinventories: ["SZHK2"] }]);
  _setReceivingSubInventoryRulesForTests([{ orgIds: [143], patterns: [], default: "STORE1" }]);
  try {
    await client.db.execute(sql`
      INSERT INTO org_info (id, org_id, secondary_inventory_name, creation_date, last_update_date)
      VALUES ('ORGINFO-7-SZHK2', 7, 'SZHK2', now(), now()),
             ('ORGINFO-143-STORE1', 143, 'STORE1', now(), now())
      ON CONFLICT (org_id, secondary_inventory_name) DO NOTHING`);
    const srcLot = randomUUID();
    await client.db.execute(sql`
      INSERT INTO inventory_lots (id, part_no, org_id, sub_inventory_code, date_code, total_qty, allocated_qty, created_date, last_update_date)
      VALUES (${srcLot}, 'RK73H1JTTD1002F', 143, 'STORE1', '0326', 400, 0, now(), now())`);
    const rawLot = randomUUID();
    await client.db.execute(sql`
      INSERT INTO inventory_lots (id, part_no, org_id, sub_inventory_code, date_code, total_qty, allocated_qty, created_date, last_update_date)
      VALUES (${rawLot}, 'RK73H1JTTD1002F', 7, 'SZHK2', '0111', 400, 0, now(), now())`);
    const transferId = await insertTransfer("ITO-SCOPE", { fromOrgId: 7, fromSub: "SZHK2" });
    const itemId = await insertTransferItem(transferId, "RK73H1JTTD1002F", 300);

    const res = await allocateForInternalTransferOrder(client.db, transferId);
    assert.equal(res.allocationsCreated, 1);
    const rows = await client.db.execute(sql`
      SELECT inventory_lot_id AS lot FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`);
    assert.equal((rows[0] as any).lot, srcLot); // converted partition, not the raw synced pair
  } finally {
    _resetFlowConfigForTests();
  }
});

test("source scope: a pair already at the rule's own org stays raw (local orders unaffected)", async () => {
  // (2, STORE1) is HK's own partition and STORE1 is listed under the org-2
  // group — org 2 has its own receiving-rule group, so the order keeps its
  // raw synced pair unconditionally (the old code resolved the group's
  // "DEFAULT" sentinel first and only fell back via the org_info check).
  _setPickingFromSubinventoryOrgsForTests([{ orgId: 2, fromSubinventories: ["STORE1"] }]);
  _setReceivingSubInventoryRulesForTests([{ orgIds: [2], patterns: [], default: "DEFAULT" }]);
  try {
    const transferId = await insertTransfer("ITO-LOCAL", { fromOrgId: 2, fromSub: "STORE1" });
    const itemId = await insertTransferItem(transferId, "RK73H1JTTD1002F", 300);
    const res = await allocateForInternalTransferOrder(client.db, transferId);
    assert.equal(res.allocationsCreated, 1);
    const rows = await client.db.execute(sql`
      SELECT inventory_lot_id AS lot FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`);
    assert.equal((rows[0] as any).lot, LOT_18);
  } finally {
    _resetFlowConfigForTests();
  }
});

// --- negative-qty auto-close (spec
// 2026-11-17-internal-transfer-negative-qty-autoclose-design.md) -------------

test("source scope: own-group orders keep the RAW from pair — order_no/po_no never re-resolve the sub (MC2612-0024)", async () => {
  // Owner rule 2026-12-23: an order whose from_org has its own rule group
  // keeps the raw synced pair — no matchSubInventoryRule over order_no/po_no.
  // Live HK order MC2612-0024 synced (140, HUAWEI): order_no matched no
  // pattern, the group default STORE1 won, and the 140/HUAWEI lot (200k) was
  // hidden. Here the po_no pattern even points at ZTE — it must be ignored.
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [140], patterns: [{ poNoPattern: "*ZTE", subInventoryCode: "ZTE" }], default: "STORE1" },
  ]);
  try {
    const hwLot = randomUUID();
    await client.db.execute(sql`
      INSERT INTO inventory_lots (id, part_no, org_id, sub_inventory_code, date_code, total_qty, allocated_qty, created_date, last_update_date)
      VALUES (${hwLot}, 'RK73H1JTTD1002F', 140, 'HUAWEI', '0326', 400, 0, now(), now())`);
    const transferId = await insertTransfer("MC2612-0024", { fromOrgId: 140, fromSub: "HUAWEI" });
    await client.db.execute(sql`
      UPDATE internal_transfer_orders SET additional_data = '{"po_no":"329066863#ZTE"}'::jsonb WHERE id = ${transferId}`);
    const itemId = await insertTransferItem(transferId, "RK73H1JTTD1002F", 300);

    const res = await allocateForInternalTransferOrder(client.db, transferId);
    assert.equal(res.allocationsCreated, 1);
    const rows = await client.db.execute(sql`
      SELECT inventory_lot_id AS lot FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`);
    assert.equal((rows[0] as any).lot, hwLot); // raw pair (140, HUAWEI), NOT the default/pattern sub
  } finally {
    _resetFlowConfigForTests();
  }
});

test("source scope: own-group raw pair still reaches sibling stock via share members", async () => {
  // The raw pair is exact-matched first, widened by
  // sub_inventory_share_members — the physical stock often sits at a sibling
  // sub (the widening is what replaces the old po_no re-resolution).
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [140], patterns: [], default: "STORE1" },
  ]);
  const zteLot = randomUUID();
  try {
    await client.db.execute(sql`
      INSERT INTO sub_inventory_share_members (id, org_id, code, share_group, created_date, last_update_date)
      VALUES ('SM-T-HUAWEI', 140, 'HUAWEI', 'HUAWEI', now(), now()),
             ('SM-T-HWCAR', 140, 'HUAWEI-CAR', 'HUAWEI', now(), now())`);
    await client.db.execute(sql`
      INSERT INTO inventory_lots (id, part_no, org_id, sub_inventory_code, date_code, total_qty, allocated_qty, created_date, last_update_date)
      VALUES (${zteLot}, 'RK73H1JTTD1002F', 140, 'HUAWEI-CAR', '0326', 400, 0, now(), now())`);
    const transferId = await insertTransfer("ITO-SHARE", { fromOrgId: 140, fromSub: "HUAWEI" });
    const itemId = await insertTransferItem(transferId, "RK73H1JTTD1002F", 300);

    const res = await allocateForInternalTransferOrder(client.db, transferId);
    assert.equal(res.allocationsCreated, 1);
    const rows = await client.db.execute(sql`
      SELECT inventory_lot_id AS lot FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`);
    assert.equal((rows[0] as any).lot, zteLot);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("source scope: the tn conversion (no own rule group) ignores the order's po_no too", async () => {
  // Owner rule 2026-12-23: ruleRef = null in the non-own-group branch — the
  // converted org's rule group DEFAULT applies (raw-code fallback), never a
  // po_no pattern. With the old ruleRef the pattern below would scope the
  // order to (143, SZHK2) and miss the STORE1 stock.
  _setPickingFromSubinventoryOrgsForTests([{ orgId: 143, fromSubinventories: ["SZHK2"] }]);
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [143], patterns: [{ poNoPattern: "319*", subInventoryCode: "SZHK2" }], default: "STORE1" },
  ]);
  try {
    const srcLot = randomUUID();
    await client.db.execute(sql`
      INSERT INTO inventory_lots (id, part_no, org_id, sub_inventory_code, date_code, total_qty, allocated_qty, created_date, last_update_date)
      VALUES (${srcLot}, 'RK73H1JTTD1002F', 143, 'STORE1', '0326', 400, 0, now(), now())`);
    const transferId = await insertTransfer("ITO-TN-NOPO", { fromOrgId: 7, fromSub: "SZHK2" });
    await client.db.execute(sql`
      UPDATE internal_transfer_orders SET additional_data = '{"po_no":"319000"}'::jsonb WHERE id = ${transferId}`);
    const itemId = await insertTransferItem(transferId, "RK73H1JTTD1002F", 300);

    const res = await allocateForInternalTransferOrder(client.db, transferId);
    assert.equal(res.allocationsCreated, 1);
    const rows = await client.db.execute(sql`
      SELECT inventory_lot_id AS lot FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`);
    assert.equal((rows[0] as any).lot, srcLot); // group default STORE1 — the po pattern was ignored
  } finally {
    _resetFlowConfigForTests();
  }
});

test("source scope: an office with its own rule group keeps its OWN partition even when another org lists the same sub code", async () => {
  // STORE1 exists under several orgs (2, 140, 143, 7) — the code-only tn
  // lookup re-scoped a 143/STORE1 order to the org-2 group's partition and
  // its "DEFAULT" rule default, finding no stock (live HK order 23678519).
  // Org 143 has its own receiving-rule group, so the demand must stay at
  // (143, STORE1) — the org_info-invalid "DEFAULT" would fall back to the
  // raw code the same way.
  _setPickingFromSubinventoryOrgsForTests([
    { orgId: 2, fromSubinventories: ["STORE1"] },
    { orgId: 143, fromSubinventories: ["SZHK2"] },
  ]);
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [2], patterns: [], default: "DEFAULT" },
    { orgIds: [143], patterns: [], default: "STORE1" },
  ]);
  try {
    await client.db.execute(sql`
      INSERT INTO org_info (id, org_id, secondary_inventory_name, creation_date, last_update_date)
      VALUES ('ORGINFO-143-STORE1B', 143, 'STORE1', now(), now())
      ON CONFLICT (org_id, secondary_inventory_name) DO NOTHING`);
    const srcLot = randomUUID();
    await client.db.execute(sql`
      INSERT INTO inventory_lots (id, part_no, org_id, sub_inventory_code, date_code, total_qty, allocated_qty, created_date, last_update_date)
      VALUES (${srcLot}, 'RK73H1JTTD1002F', 143, 'STORE1', '0326', 400, 0, now(), now())`);
    const transferId = await insertTransfer("ITO-MULTI-STORE1", { fromOrgId: 143, fromSub: "STORE1" });
    const itemId = await insertTransferItem(transferId, "RK73H1JTTD1002F", 300);

    const res = await allocateForInternalTransferOrder(client.db, transferId);
    assert.equal(res.allocationsCreated, 1);
    const rows = await client.db.execute(sql`
      SELECT inventory_lot_id AS lot FROM internal_transfer_allocations WHERE transfer_item_id = ${itemId}`);
    assert.equal((rows[0] as any).lot, srcLot); // own partition, NOT the org-2 group's
  } finally {
    _resetFlowConfigForTests();
  }
});

// --- negative-qty auto-close (spec
// 2026-11-17-internal-transfer-negative-qty-autoclose-design.md) -------------

test("auto-close: an order whose lines are all negative is finished with a system audit row", async () => {
  const transferId = await insertTransfer("ITO-NEG", { status: "allocated" });
  await insertTransferItem(transferId, "RK73H1JTTD1002F", -5);

  const res = await allocateForInternalTransferOrder(client.db, transferId);
  assert.equal(res.demands, 0);
  assert.equal(res.changed, false);

  const order = await client.db.execute(sql`SELECT status FROM internal_transfer_orders WHERE id = ${transferId}`);
  assert.equal((order[0] as any).status, "finished");

  const log = await client.db.execute(sql`
    SELECT from_state AS "fromState", to_state AS "toState", actor_id AS "actorId", metadata
    FROM transaction_logs
    WHERE entity_type = 'internal_transfer_order' AND entity_id = ${transferId}`);
  assert.equal((log[0] as any).fromState, "allocated");
  assert.equal((log[0] as any).toState, "finished");
  assert.equal((log[0] as any).actorId, null);
  assert.equal((log[0] as any).metadata.reason, "no_positive_qty");
});

test("auto-close: a mixed order stays open and only the positive line carries demand", async () => {
  const transferId = await insertTransfer("ITO-MIX");
  const posItem = await insertTransferItem(transferId, "RK73H1JTTD1002F", 600);
  const negItem = await insertTransferItem(transferId, "RK73H1JTTD4702F", -10);

  const res = await allocateForInternalTransferOrder(client.db, transferId);
  assert.equal(res.demands, 1);
  assert.equal(res.fullyAllocated, 1);

  const order = await client.db.execute(sql`SELECT status FROM internal_transfer_orders WHERE id = ${transferId}`);
  assert.equal((order[0] as any).status, "pending"); // open demand remains

  const pos = await client.db.execute(sql`
    SELECT allocated_qty AS "allocatedQty" FROM internal_transfer_items WHERE id = ${posItem}`);
  assert.equal(Number((pos[0] as any).allocatedQty), 600);

  // a negative line must not read as "picked" (0 >= -10 used to flip it)
  await recomputeTransferItem(client.db, negItem);
  const neg = await client.db.execute(sql`SELECT status FROM internal_transfer_items WHERE id = ${negItem}`);
  assert.equal((neg[0] as any).status, "pending");
});

test("auto-close: a header-only order is NOT closed (sync may add its lines later)", async () => {
  const transferId = await insertTransfer("ITO-EMPTY");
  await refreshTransferAllocationStatus(client.db);
  const order = await client.db.execute(sql`SELECT status FROM internal_transfer_orders WHERE id = ${transferId}`);
  assert.equal((order[0] as any).status, "pending");
});

test("auto-close: an all-negative allocated order never reaches the PDA queue", async () => {
  const negId = await insertTransfer("ITO-NEGQ", { status: "allocated" });
  await insertTransferItem(negId, "RK73H1JTTD1002F", -5);
  const okId = await insertTransfer("ITO-OKQ", { status: "allocated" });
  await insertTransferItem(okId, "RK73H1JTTD1002F", 5);

  const queue = await listInternalTransferQueue(client.db);
  assert.ok(!queue.some((q) => q.id === negId));
  assert.ok(queue.some((q) => q.id === okId));
});

// --- manual transfer promise (spec 2026-11-24-internal-transfer-admin-staged-views) ---

const PART = "RK73H1JTTD1002F";

test("promise link: pickable-orders search filters by pair, part, open status + live lock", async () => {
  const transferId = await insertTransfer("ITO-P1", { toOrgId: 140, toSub: "ZTE" });
  const item = await insertTransferItem(transferId, PART, 1000);

  const ok = await insertPickingOrder("TN-OK", 140, PART, 400, "pending", "ZTE");
  await insertPickingOrder("TN-LOCKED", 140, PART, 400, "picking", "ZTE");
  await client.db.execute(sql`UPDATE picking_orders SET working_by = ${ACTOR}, working_at = now() WHERE order_no = 'TN-LOCKED'`);
  await insertPickingOrder("TN-CLOSED", 140, PART, 400, "picking_finished", "ZTE");
  await insertPickingOrder("TN-OTHER-ORG", 2, PART, 400, "pending", "ZTE");
  await insertPickingOrder("TN-OTHER-PART", 140, "OTHER-PART-1", 400, "pending", "ZTE");

  const rows = await listPickablePickingOrders(client.db, transferId, item);
  assert.deepEqual(rows.map((r) => r.pickingOrderNo), ["TN-OK"]);
  assert.equal(rows[0].availableQty, 400);

  // ?q narrows by order no / po no; a non-matching q empties the list.
  assert.deepEqual((await listPickablePickingOrders(client.db, transferId, item, "TN-OK")).map((r) => r.pickingOrderNo), ["TN-OK"]);
  assert.deepEqual(await listPickablePickingOrders(client.db, transferId, item, "nothing"), []);

  await rejects(() => listPickablePickingOrders(client.db, transferId, randomUUID()), "transfer_item_not_found");
});

test("promise link: a tn picking order matches via its resolveDemandLocation pair, not the raw destination pair", async () => {
  // HK 2026-12-23: transfer to (143, '') resolves supply pair (143, STORE1)
  // (org-143 rule default); the linked tn picking order's RAW pair is the
  // destination (14, GZSZ) — matching the raw pair hid the order from the
  // link dialog. The dialog must resolve the item's demand pair exactly like
  // the engine (from_subinventory GZHK2 → group org 143 → rule default
  // STORE1).
  const transferId = await insertTransfer("ITO-P-TN", { toOrgId: 143, toSub: null });
  const item = await insertTransferItem(transferId, PART, 1000, "329066863#NCEZY");
  _setPickingFromSubinventoryOrgsForTests([{ orgId: 143, fromSubinventories: ["GZHK2"] }]);
  _setReceivingSubInventoryRulesForTests([{ orgIds: [143], patterns: [], default: "STORE1" }]);
  try {
    const tn = await insertPickingOrder("TN-TN", 14, PART, 400, "pending", "GZSZ");
    await client.db.execute(sql`
      UPDATE picking_items SET additional_data = '{"from_subinventory":"GZHK2","po_no":"329066863#NCEZY"}'::jsonb
      WHERE id = ${tn.itemId}`);
    // control: same raw destination pair but NO from_subinventory — the raw
    // pair never matches the supply pair, so it stays hidden
    await insertPickingOrder("TN-RAW", 14, PART, 400, "pending", "GZSZ");

    const rows = await listPickablePickingOrders(client.db, transferId, item);
    assert.deepEqual(rows.map((r) => r.pickingOrderNo), ["TN-TN"]);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("promise link: partial promises to two picking orders, caps, unlink restores", async () => {
  const transferId = await insertTransfer("ITO-P2", { toOrgId: 140, toSub: "ZTE" });
  const item = await insertTransferItem(transferId, PART, 1000);
  const a = await insertPickingOrder("TN-A", 140, PART, 400, "pending", "ZTE");
  const b = await insertPickingOrder("TN-B", 140, PART, 700, "pending", "ZTE");

  const r1 = await addManualTransferPromise(client.db, transferId, item, { pickingItemId: a.itemId, qty: 400 }, ACTOR);
  const r2 = await addManualTransferPromise(client.db, transferId, item, { pickingItemId: b.itemId, qty: 600 }, ACTOR);
  assert.equal(r1.qty, 400);
  assert.equal(r2.qty, 600);

  // Promise rows are manual allocations rows; picking side counters bumped.
  const counters = await client.db.execute(sql`
    SELECT allocated_qty FROM picking_items WHERE id IN (${a.itemId}, ${b.itemId}) ORDER BY allocated_qty`);
  assert.deepEqual(counters.map((r: any) => r.allocated_qty), [400, 600]);
  const itemRow = await client.db.execute(sql`
    SELECT (SELECT SUM(qty)::int FROM allocations WHERE internal_transfer_item_id = ${item}) AS promised`);
  assert.equal((itemRow[0] as any).promised, 1000);

  // Caps: transfer item fully promised; picking item open qty already allocated.
  await rejects(
    () => addManualTransferPromise(client.db, transferId, item, { pickingItemId: b.itemId, qty: 1 }, ACTOR),
    "over_promise"
  );
  const c = await insertPickingOrder("TN-C", 140, PART, 100, "pending", "ZTE");
  await rejects(
    () => addManualTransferPromise(client.db, transferId, item, { pickingItemId: c.itemId, qty: 101 }, ACTOR),
    "over_promise"
  );

  // Part mismatch + unknown picking item (fresh item so the transfer cap isn't hit first).
  const item2 = await insertTransferItem(transferId, PART, 100);
  const d = await insertPickingOrder("TN-D", 140, "OTHER-PART-1", 100, "pending", "ZTE");
  await rejects(
    () => addManualTransferPromise(client.db, transferId, item2, { pickingItemId: d.itemId, qty: 10 }, ACTOR),
    "part_mismatch"
  );
  await rejects(
    () => addManualTransferPromise(client.db, transferId, item2, { pickingItemId: randomUUID(), qty: 10 }, ACTOR),
    "order_not_open"
  );

  // Unlink restores the picking counter; audit trail logs both actions.
  const removed = await removeManualTransferPromise(client.db, transferId, item, r1.allocationId, ACTOR);
  assert.equal(removed.removedQty, 400);
  const after = await client.db.execute(sql`SELECT allocated_qty FROM picking_items WHERE id = ${a.itemId}`);
  assert.equal((after[0] as any).allocated_qty, 0);

  const logs = (await listInternalTransferOrderLogs(client.db, transferId)) as any[];
  const actions = logs.map((l) => l.metadata?.action);
  assert.deepEqual(actions, ["manual_promise_removed", "manual_promise", "manual_promise"]);
  const paged = (await listInternalTransferOrderLogs(client.db, transferId, { page: 1, pageSize: 2 })) as any;
  assert.equal(paged.total, 3);
  assert.equal(paged.rows.length, 2);

  // Non-manual (engine) promise rows are not unlinkable here.
  const engineRow = randomUUID();
  await client.db.execute(sql`
    INSERT INTO allocations (id, picking_item_id, internal_transfer_item_id, qty, manual)
    VALUES (${engineRow}, ${b.itemId}, ${item}, 10, false)`);
  await rejects(() => removeManualTransferPromise(client.db, transferId, item, engineRow, ACTOR), "engine_promise");
});

test("promise link: guards — closed transfer order and live work lock", async () => {
  const transferId = await insertTransfer("ITO-P3", { toOrgId: 140, toSub: "ZTE", status: "finished" });
  const item = await insertTransferItem(transferId, PART, 100);
  const a = await insertPickingOrder("TN-P3", 140, PART, 100, "pending", "ZTE");
  await rejects(
    () => addManualTransferPromise(client.db, transferId, item, { pickingItemId: a.itemId, qty: 10 }, ACTOR),
    "order_not_open"
  );

  const transfer2 = await insertTransfer("ITO-P4", { toOrgId: 140, toSub: "ZTE", status: "allocated" });
  const item2 = await insertTransferItem(transfer2, PART, 100);
  await client.db.execute(sql`
    UPDATE internal_transfer_orders SET working_by = ${ACTOR}, working_at = now() WHERE id = ${transfer2}`);
  await rejects(
    () => addManualTransferPromise(client.db, transfer2, item2, { pickingItemId: a.itemId, qty: 10 }, ACTOR),
    "lock_held"
  );
  await rejects(() => removeManualTransferPromise(client.db, transfer2, item2, randomUUID(), ACTOR), "lock_held");
});
