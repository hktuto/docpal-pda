import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { allocateAll, allocateForPickingOrder, allocateForReceivingOrder, awaitAllocateAll, parseDateCodeRule, resolveDemandLocation, scheduleAllocateAll, type DemandRow } from "./allocate.js";
import { confirmReceivingArrival } from "./receiving.js";
import {
  _setPickingAllocationForTests,
  _setPickingFromSubinventoryOrgsForTests,
  _setReceivingSubInventoryRulesForTests,
} from "../config.js";

let client: TestDb;

// Seed ids (see seed-demo-scenario.ts — resolved by business key, never a
// hardcoded UUID; the seed's deterministic ids keep them valid across reseeds)
let PO_22: string; // picking order SO-DEMO-0001 (ACME, org 2 / STORE1)
let ITEM_23: string; // SO-DEMO-0001 item — part RK73H1JTTD1002F, qty 1000
let ITEM_24: string; // SO-DEMO-0001 item — part RK73H1JTTD2202F, qty 500
let ITEM_25: string; // SO-DEMO-0001 item — part RK73B1JTTD181G, qty 300
let LOT_18: string; // BOX-H-20260701-0001 lot — part RK73H1JTTD1002F, dc 2603, 1000
let LOT_19: string; // BOX-H-20260701-0001 lot — part RK73H1JTTD2202F, dc 2603, 500
let LOT_28: string; // BOX-H-20260701-0002 lot — part RK73B1JTTD181G, dc 2604, 700
let LOT_29: string; // BOX-H-20260701-0002 lot — part RK73H1JTTD4702F, dc 2604, 200
let LOT_30: string; // BOX-H-20260701-0003 lot — part RK73H1JTTD5602F, dc 2609, 1000
let LOT_31: string; // BOX-H-20260701-0003 lot — part RK73H2ATTD2212F, dc 2609, 400

async function idOf(q: ReturnType<typeof sql>): Promise<string> {
  const rows = await client.db.execute(q);
  return (rows[0] as any).id as string;
}

before(async () => {
  client = await setupTestDb();
  PO_22 = await idOf(sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0001'`);
  ITEM_23 = await idOf(sql`SELECT id FROM picking_items WHERE picking_order_id = ${PO_22} AND part_no = 'RK73H1JTTD1002F'`);
  ITEM_24 = await idOf(sql`SELECT id FROM picking_items WHERE picking_order_id = ${PO_22} AND part_no = 'RK73H1JTTD2202F'`);
  ITEM_25 = await idOf(sql`SELECT id FROM picking_items WHERE picking_order_id = ${PO_22} AND part_no = 'RK73B1JTTD181G'`);
  LOT_18 = await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0001' AND part_no = 'RK73H1JTTD1002F'`);
  LOT_19 = await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0001' AND part_no = 'RK73H1JTTD2202F'`);
  LOT_28 = await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002' AND part_no = 'RK73B1JTTD181G'`);
  LOT_29 = await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0002' AND part_no = 'RK73H1JTTD4702F'`);
  LOT_30 = await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0003' AND part_no = 'RK73H1JTTD5602F'`);
  LOT_31 = await idOf(sql`SELECT id FROM inventory_lots WHERE box_id = 'BOX-H-20260701-0003' AND part_no = 'RK73H2ATTD2212F'`);
});

test("parseDateCodeRule: exact / + / - / year-relative", () => {
  const ref = new Date("2026-07-17T00:00:00Z");
  assert.equal(parseDateCodeRule("2601")!("2601"), true);
  assert.equal(parseDateCodeRule("2601")!("2602"), false);
  assert.equal(parseDateCodeRule("DC 2601+")!("2602"), true);
  assert.equal(parseDateCodeRule("DC 2601+")!("2512"), false);
  assert.equal(parseDateCodeRule("2601-")!("2512"), true);
  assert.equal(parseDateCodeRule("2601-")!("2602"), false);
  // within 2 years of 2026-07 → threshold 2407
  assert.equal(parseDateCodeRule("less than 2 years", ref)!("2407"), true);
  assert.equal(parseDateCodeRule("less than 2 years", ref)!("2406"), false);
  assert.equal(parseDateCodeRule("more than 2 years", ref)!("2406"), true);
  assert.equal(parseDateCodeRule("more than 2 years", ref)!("2407"), false);
  assert.equal(parseDateCodeRule(null), null);
  assert.equal(parseDateCodeRule("no rule here"), null);
});

test("allocateAll: FIFO from shelf lots, updates lots + picking items", async () => {
  await reseed(client);
  // keep the demo world hermetic: drop the second demo order (SO-DEMO-0002)
  // so allocateAll only sees SO-DEMO-0001's three demands
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  const s = await allocateAll(client.db);
  assert.equal(s.demands, 3);
  assert.equal(s.fullyAllocated, 3);
  assert.equal(s.allocationsCreated, 3);

  const rows = await client.db.execute(sql`
    SELECT a.picking_item_id AS item, a.inventory_lot_id AS lot, a.qty
    FROM allocations a ORDER BY a.picking_item_id`);
  assert.deepEqual(
    rows.map((r: any) => [r.item, r.lot, r.qty]),
    [
      [ITEM_23, LOT_18, 1000],
      [ITEM_24, LOT_19, 500],
      [ITEM_25, LOT_28, 300],
    ]
  );

  const lots = await client.db.execute(sql`
    SELECT id, allocated_qty, available_qty FROM inventory_lots ORDER BY id`);
  assert.deepEqual(
    lots.map((r: any) => [r.id, r.allocated_qty, r.available_qty]),
    [
      [LOT_18, 1000, 0],
      [LOT_19, 500, 0],
      [LOT_28, 300, 400],
      [LOT_29, 0, 200],
      [LOT_30, 0, 1000],
      [LOT_31, 0, 400],
    ]
  );

  const items = await client.db.execute(sql`
    SELECT id, allocated_qty FROM picking_items ORDER BY id`);
  assert.deepEqual(
    items.map((r: any) => [r.id, r.allocated_qty]),
    [
      [ITEM_23, 1000],
      [ITEM_24, 500],
      [ITEM_25, 300],
    ]
  );
});

test("allocateAll: lots with a shelf_code missing from shelves are skipped as sources", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // Simulate an upstream-sync write that bypassed the shelf FK (replication
  // role): LOT_18 — the only source for ITEM_23's part — points at a shelf
  // that does not exist. Any UPDATE on that row fails the FK check, so the
  // engine must skip it instead of dying.
  await client.sql.unsafe(
    `SET session_replication_role = replica;
     UPDATE inventory_lots SET shelf_code = 'NO-SUCH-SHELF' WHERE id = '${LOT_18}';
     RESET session_replication_role;`
  );
  const s = await allocateAll(client.db);
  // The other two items still allocate; ITEM_23 is left unallocated and the
  // run completes.
  assert.equal(s.fullyAllocated, 2);
  const orphans = await client.db.execute(sql`SELECT COUNT(*)::int AS n FROM allocations WHERE picking_item_id = ${ITEM_23}`);
  assert.equal(Number((orphans[0] as any).n), 0);
  const item = await client.db.execute(sql`SELECT allocated_qty FROM picking_items WHERE id = ${ITEM_23}`);
  assert.equal(Number((item[0] as any).allocated_qty), 0);
});

test("allocateAll: pair-less demand is org-agnostic — lots in any org match by part_no", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // strip the demand's location pair and move lot 18 into a different org —
  // allocation must still find it (a demand without the pair matches anything)
  await client.db.execute(sql`UPDATE picking_orders SET org_id = NULL, sub_inventory_code = NULL WHERE id = ${PO_22}`);
  await client.db.execute(sql`UPDATE inventory_lots SET org_id = 3, sub_inventory_code = NULL WHERE id = ${LOT_18}`);
  const s = await allocateAll(client.db);
  assert.equal(s.fullyAllocated, 3);
  const a23 = await client.db.execute(sql`SELECT qty FROM allocations WHERE picking_item_id = ${ITEM_23}`);
  assert.equal(Number((a23[0] as any).qty), 1000);
});

test("allocateAll: sources must match the picking order's location pair", async () => {
  await reseed(client);
  // hermetic world: only SO-DEMO-0001 demands (SO-DEMO-0002 would still
  // allocate from the seeded STORE1 shelf lots)
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // seeded demand is (org 2, STORE1); a sub-inventory outside its share
  // group finds nothing (STORE1/WSTORE1 share via the demo group — see the
  // share-group test below — so the mismatch case uses OSWF (HK))
  await client.db.execute(sql`UPDATE picking_orders SET sub_inventory_code = 'OSWF (HK)' WHERE id = ${PO_22}`);
  let s = await allocateAll(client.db);
  assert.equal(s.allocationsCreated, 0);
  let c = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations`);
  assert.equal(Number((c[0] as any).c), 0);

  // a different org finds nothing either
  await client.db.execute(sql`UPDATE picking_orders SET sub_inventory_code = 'store1', org_id = 143 WHERE id = ${PO_22}`);
  s = await allocateAll(client.db);
  assert.equal(s.allocationsCreated, 0);
  c = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations`);
  assert.equal(Number((c[0] as any).c), 0);
});

test("allocateAll: share group widens the sub-inventory match", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // demo seed puts org-2 STORE1 + WSTORE1 in share group HK; the lots live in
  // STORE1. A WSTORE1 demand allocates from the shared STORE1 stock.
  await client.db.execute(sql`UPDATE picking_orders SET sub_inventory_code = 'WSTORE1' WHERE id = ${PO_22}`);
  let s = await allocateAll(client.db);
  assert.equal(s.fullyAllocated, 3);
  let rows = await client.db.execute(sql`
    SELECT picking_item_id AS item, inventory_lot_id AS lot, qty FROM allocations ORDER BY picking_item_id`);
  assert.deepEqual(
    rows.map((r: any) => [r.item, r.lot, Number(r.qty)]),
    [
      [ITEM_23, LOT_18, 1000],
      [ITEM_24, LOT_19, 500],
      [ITEM_25, LOT_28, 300],
    ]
  );

  // removing WSTORE1 from the group cuts the sharing off again
  await client.db.execute(sql`DELETE FROM sub_inventory_share_members WHERE org_id = 2 AND code = 'WSTORE1'`);
  s = await allocateAll(client.db);
  assert.equal(s.allocationsCreated, 0);
  const c = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations`);
  assert.equal(Number((c[0] as any).c), 0);
});

test("allocateAll: sub-inventory code match is case-insensitive", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // upstream-synced lots can carry a differently-cased code than org_info /
  // share members — simulate by moving the lots onto a lowercase 'store1'
  // org_info row (a distinct value under the DB's case-sensitive collation)
  await client.db.execute(sql`INSERT INTO org_info (id, org_id, secondary_inventory_name) VALUES ('test-store1-lc', 2, 'store1')`);
  await client.db.execute(sql`UPDATE inventory_lots SET sub_inventory_code = 'store1' WHERE org_id = 2`);
  // direct match: "STORE1" demand, "store1" lots
  let s = await allocateAll(client.db);
  assert.equal(s.fullyAllocated, 3);

  // same through the share group: WSTORE1 demand, "STORE1" member, "store1" lots
  await client.db.execute(sql`UPDATE picking_orders SET sub_inventory_code = 'WSTORE1' WHERE id = ${PO_22}`);
  s = await allocateAll(client.db);
  assert.equal(s.fullyAllocated, 3);
});

test("allocateAll: idempotent recompute, ledger stays consistent", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  await allocateAll(client.db);
  const second = await allocateAll(client.db);
  assert.equal(second.allocationsRemoved, 3);
  assert.equal(second.allocationsCreated, 3);

  const lots = await client.db.execute(sql`
    SELECT id, allocated_qty FROM inventory_lots ORDER BY id`);
  assert.deepEqual(
    lots.map((r: any) => [r.id, r.allocated_qty]),
    [
      [LOT_18, 1000],
      [LOT_19, 500],
      [LOT_28, 300],
      [LOT_29, 0],
      [LOT_30, 0],
      [LOT_31, 0],
    ]
  );

  // Σ reserved deltas per lot equals the lot's allocated_qty
  const deltas = await client.db.execute(sql`
    SELECT inventory_lot_id AS lot, COALESCE(SUM(qty_delta), 0)::int AS delta
    FROM inventory_transactions
    WHERE txn_type = 'RESERVE' AND inventory_lot_id IS NOT NULL
    GROUP BY inventory_lot_id ORDER BY inventory_lot_id`);
  assert.deepEqual(
    deltas.map((r: any) => [r.lot, r.delta]),
    [
      [LOT_18, 1000],
      [LOT_19, 500],
      [LOT_28, 300],
    ]
  );
});

test("allocateAll: priority_seq decides who wins scarce stock", async () => {
  await reseed(client);
  // the seeded lot holds only 1000 (SO-DEMO-0001's full 1002F demand) — restock
  // it to 10000 so the scarcity split leaves something for both orders
  await client.db.execute(sql`UPDATE inventory_lots SET total_qty = 10000 WHERE id = ${LOT_18}`);
  // order B wants 9000 of the same part as ITEM_23; lot 18 holds 10000.
  const ORDER_B = "00000000-0000-4000-8000-0000000000b1";
  const ITEM_B = "00000000-0000-4000-8000-0000000000b2";
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, customer_code, org_id, sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${ORDER_B}, 'TEST-PRIO', 'ACME', 2, 'STORE1', 'pending', 1, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, created_date, last_update_date)
    VALUES (${ITEM_B}, ${ORDER_B}, 'RK73H1JTTD1002F', 9000, 9001, 1, 1, now(), now())`);
  await client.db.execute(sql`UPDATE picking_orders SET priority_seq = 2 WHERE id = ${PO_22}`);

  // B (seq 1) takes 9000 first; ITEM_23 gets the remaining 1000.
  await allocateAll(client.db);
  let rows = await client.db.execute(sql`
    SELECT picking_item_id AS item, qty FROM allocations WHERE inventory_lot_id = ${LOT_18}`);
  const byItem = new Map(rows.map((r: any) => [r.item, Number(r.qty)]));
  assert.equal(byItem.get(ITEM_B), 9000);
  assert.equal(byItem.get(ITEM_23), 1000);

  // swap priorities → the recompute flips the split
  await client.db.execute(sql`UPDATE picking_orders SET priority_seq = 1 WHERE id = ${PO_22}`);
  await client.db.execute(sql`UPDATE picking_orders SET priority_seq = 2 WHERE id = ${ORDER_B}`);
  await allocateAll(client.db);
  rows = await client.db.execute(sql`
    SELECT picking_item_id AS item, qty FROM allocations WHERE inventory_lot_id = ${LOT_18}`);
  const flipped = new Map(rows.map((r: any) => [r.item, Number(r.qty)]));
  assert.equal(flipped.get(ITEM_23), 1000);
  assert.equal(flipped.get(ITEM_B), 9000);
});

test("allocateAll: live work lock protects the order; expired lock is rebuilt", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  const first = await allocateAll(client.db);
  assert.equal(first.allocationsCreated, 3);

  const operator = await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`);
  const operatorId = (operator[0] as any).id as string;
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${operatorId}, working_at = now() WHERE id = ${PO_22}`
  );

  // live lock → the order is not a demand and its allocations stay
  const locked = await allocateAll(client.db);
  assert.equal(locked.demands, 0);
  assert.equal(locked.allocationsRemoved, 0);
  const kept = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations`);
  assert.equal(Number((kept[0] as any).c), 3);

  // expired lock (> 10 min) → wiped and rebuilt like any other order
  await client.db.execute(
    sql`UPDATE picking_orders SET working_at = now() - interval '20 minutes' WHERE id = ${PO_22}`
  );
  const expired = await allocateAll(client.db);
  assert.equal(expired.demands, 3);
  assert.equal(expired.allocationsRemoved, 3);
  assert.equal(expired.allocationsCreated, 3);
});

test("allocateAll: open qty subtracts unboxed packages (no double reserve)", async () => {
  await reseed(client);
  await allocateAll(client.db);
  // simulate a scan: 500 of ITEM_23's 1000 consumed into an UNBOXED package
  // (picked_qty stays 0 — the old picked_qty-based guard would re-reserve it)
  await client.db.execute(sql`
    INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
    VALUES ('00000000-0000-4000-8000-0000000000c1', ${ITEM_23}, (SELECT part_no FROM picking_items WHERE id = ${ITEM_23}), ${PO_22}, 'inventory_lot', ${LOT_18}, 500, now(), now())`);
  await client.db.execute(sql`UPDATE allocations SET qty = 500 WHERE picking_item_id = ${ITEM_23}`);

  await allocateAll(client.db);
  const a = await client.db.execute(sql`SELECT qty FROM allocations WHERE picking_item_id = ${ITEM_23}`);
  assert.equal(a.length, 1);
  assert.equal(Number((a[0] as any).qty), 500);
});

test("allocateAll: sources match by wcl_item_no when part_no is the supplier number", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // real-data shape: picking items carry the WCL key (RK73H1JTTD1002F), the
  // shelf lot stores the supplier part number with the WCL key in wcl_item_no
  await client.db.execute(
    sql`UPDATE inventory_lots SET part_no = 'SUPPLIER-1002F', wcl_item_no = 'RK73H1JTTD1002F' WHERE id = ${LOT_18}`
  );
  const s = await allocateAll(client.db);
  assert.equal(s.fullyAllocated, 3);
  const a23 = await client.db.execute(
    sql`SELECT inventory_lot_id AS lot, qty FROM allocations WHERE picking_item_id = ${ITEM_23}`
  );
  assert.deepEqual(a23.map((r: any) => [r.lot, Number(r.qty)]), [[LOT_18, 1000]]);
});

test("allocateAll: receiving source matches by wcl_item_no when part_no is the supplier number", async () => {
  await reseed(client);
  const operator = await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`);
  const actorId = (operator[0] as any).id as string;
  const receivingOrderId = await idOf(sql`SELECT id FROM receiving_orders WHERE batch_no = '100003'`);
  // same real-data shape on the dock stock: supplier part_no, WCL key in
  // wcl_item_no — the demand is SO-DEMO-0003's RK73H1JTTD3302F line
  await client.db.execute(sql`
    UPDATE receiving_invoice_items rii
    SET part_no = 'SUPPLIER-3302F', wcl_item_no = 'RK73H1JTTD3302F'
    FROM receiving_invoices ri
    WHERE ri.id = rii.receiving_invoice_id
      AND ri.receiving_order_id = ${receivingOrderId}
      AND rii.part_no = 'RK73H1JTTD3302F'`);
  await confirmReceivingArrival(client.db, receivingOrderId, actorId);

  const orderId = await idOf(sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0003'`);
  const itemId = await idOf(
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD3302F'`
  );
  await allocateAll(client.db);
  const alloc = await client.db.execute(
    sql`SELECT receiving_invoice_item_id AS rii FROM allocations WHERE picking_item_id = ${itemId}`
  );
  assert.equal(alloc.length, 1);
  assert.ok((alloc[0] as any).rii, "should allocate from the receiving line");
});

test("allocateForReceivingOrder: scoped recompute touches only the order's part keys", async () => {
  await reseed(client);
  const operator = await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`);
  const actorId = (operator[0] as any).id as string;
  const receivingOrderId = await idOf(sql`SELECT id FROM receiving_orders WHERE batch_no = '100003'`);
  await confirmReceivingArrival(client.db, receivingOrderId, actorId);

  const order3 = await idOf(sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0003'`);
  const item3302 = await idOf(
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${order3} AND part_no = 'RK73H1JTTD3302F'`
  );

  const s = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.ok(s.partKeys.includes("RK73H1JTTD3302F"));
  assert.ok(s.durationMs >= 0);
  assert.equal(s.changed, true);
  // only the 100003 part's demand was recomputed
  assert.ok(s.demands >= 1);
  const alloc = await client.db.execute(
    sql`SELECT receiving_invoice_item_id AS rii FROM allocations WHERE picking_item_id = ${item3302}`
  );
  assert.equal(alloc.length, 1);
  assert.ok((alloc[0] as any).rii, "should allocate from the receiving line");
  // unrelated demand (RK73H1JTTD1002F has shelf stock, but a different part
  // key) is untouched by the scoped run
  const item23 = await client.db.execute(
    sql`SELECT allocated_qty FROM picking_items WHERE id = ${ITEM_23}`
  );
  assert.equal(Number((item23[0] as any).allocated_qty), 0);
  assert.equal(
    (await client.db.execute(sql`SELECT id FROM allocations WHERE picking_item_id = ${ITEM_23}`)).length,
    0
  );

  // idempotent re-run: the exact-fit lines (500==500, 800==800) are now
  // pinned manual rows that survive the wipe, the auto rows rebuild to the
  // same set → changed = false, and no new perfect-match pins are created
  const s2 = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.equal(s2.changed, false);
  assert.equal(s2.perfectMatched, 0);
});

// --- dock pre-passes (scoped runs only; spec
// docs/superpowers/specs/2026-11-05-allocation-dock-match-ordering-design.md) ---

const PM_PART = "PERFECT-MATCH-PART";
const PM_HI1_ORDER = "00000000-0000-4000-8000-000000000101";
const PM_HI1_ITEM = "00000000-0000-4000-8000-000000000102";
const PM_HI2_ORDER = "00000000-0000-4000-8000-000000000103";
const PM_HI2_ITEM = "00000000-0000-4000-8000-000000000104";
const PM_LO_ORDER = "00000000-0000-4000-8000-000000000105";
const PM_LO_ITEM = "00000000-0000-4000-8000-000000000106";

async function insertPickingDemand(
  orderId: string,
  itemId: string,
  orderNo: string,
  seq: number,
  partNo: string,
  qty: number,
  lineId: number,
  po?: { itemPoNo?: string; orderPoNo?: string }
) {
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, po_no, customer_code, org_id, sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${orderId}, ${orderNo}, ${po?.orderPoNo ?? null}, 'ACME', 2, 'STORE1', 'pending', ${seq}, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, additional_data, created_date, last_update_date)
    VALUES (${itemId}, ${orderId}, ${partNo}, ${qty}, ${lineId}, 1, 1, ${po?.itemPoNo ? JSON.stringify({ po_no: po.itemPoNo }) : null}::jsonb, now(), now())`);
}

// 4 boxes × 2500 of PM_PART in receiving order 100003 (nothing else stocks
// the part); demands 4000 (seq 1) / 6000 (seq 2) / exactly 10000 (seq 3).
async function setupPerfectMatchWorld(): Promise<{ receivingOrderId: string }> {
  await reseed(client);
  const receivingOrderId = await idOf(sql`SELECT id FROM receiving_orders WHERE batch_no = '100003'`);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const invoiceId = await idOf(sql`SELECT id FROM receiving_invoices WHERE receiving_order_id = ${receivingOrderId}`);
  for (let i = 1; i <= 4; i++) {
    await client.db.execute(sql`
      INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, wcl_item_no, po_no, po_line, line_qty, ctn_no, date_code, org_id, sub_inventory_code)
      VALUES (${`00000000-0000-4000-8000-0000000002${String(i).padStart(2, "0")}`}, ${invoiceId}, ${PM_PART}, ${PM_PART}, 'PO-PM-1', ${String(i)}, 2500, ${`PM-B${i}`}, '2610', 2, 'STORE1')`);
  }
  await insertPickingDemand(PM_HI1_ORDER, PM_HI1_ITEM, "TEST-PM-HI1", 1, PM_PART, 4000, 9101);
  await insertPickingDemand(PM_HI2_ORDER, PM_HI2_ITEM, "TEST-PM-HI2", 2, PM_PART, 6000, 9102);
  await insertPickingDemand(PM_LO_ORDER, PM_LO_ITEM, "TEST-PM-LO", 3, PM_PART, 10000, 9103);
  const operator = await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`);
  await confirmReceivingArrival(client.db, receivingOrderId, (operator[0] as any).id as string);
  return { receivingOrderId };
}

test("runScopedAllocation: whole-order group match pins all boxes to the exact-fit demand", async () => {
  const { receivingOrderId } = await setupPerfectMatchWorld();
  const s = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.equal(s.perfectMatched, 1);

  // the exact-fit (lowest-priority) demand got all 4 boxes as pinned rows
  const lo = await client.db.execute(
    sql`SELECT qty, manual, receiving_invoice_item_id AS rii FROM allocations WHERE picking_item_id = ${PM_LO_ITEM}`
  );
  assert.equal(lo.length, 4);
  assert.ok(lo.every((r: any) => r.manual === true && Number(r.qty) === 2500 && r.rii));
  const loItem = await client.db.execute(sql`SELECT allocated_qty FROM picking_items WHERE id = ${PM_LO_ITEM}`);
  assert.equal(Number((loItem[0] as any).allocated_qty), 10000);

  // the higher-priority partial demands got nothing from the exact-fit source
  for (const itemId of [PM_HI1_ITEM, PM_HI2_ITEM]) {
    const n = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations WHERE picking_item_id = ${itemId}`);
    assert.equal(Number((n[0] as any).c), 0);
  }

  // idempotent re-run: the pins already cover the demand → no new rows, no change
  const s2 = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.equal(s2.changed, false);
  assert.equal(s2.allocationsCreated, 0);
});

test("perfect-match pins survive allocateAll", async () => {
  const { receivingOrderId } = await setupPerfectMatchWorld();
  await allocateForReceivingOrder(client.db, receivingOrderId);

  // the full-fleet recompute preserves the pinned rows and cannot hand the
  // pinned stock to the higher-priority demands
  const s = await allocateAll(client.db);
  assert.equal(s.perfectMatched, 0);
  const lo = await client.db.execute(sql`SELECT qty, manual FROM allocations WHERE picking_item_id = ${PM_LO_ITEM}`);
  assert.equal(lo.length, 4);
  assert.ok(lo.every((r: any) => r.manual === true && Number(r.qty) === 2500));
  for (const itemId of [PM_HI1_ITEM, PM_HI2_ITEM]) {
    const n = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations WHERE picking_item_id = ${itemId}`);
    assert.equal(Number((n[0] as any).c), 0);
  }
});

test("allocateForPickingOrder: re-allocate rebuilds ONLY the selected order", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const ORDER_HI = "00000000-0000-4000-8000-000000000111";
  const ITEM_HI = "00000000-0000-4000-8000-000000000112";
  const ORDER_LO = "00000000-0000-4000-8000-000000000113";
  const ITEM_LO = "00000000-0000-4000-8000-000000000114";
  // LOT_18 holds exactly 1000 of RK73H1JTTD1002F; HI outranks LO.
  await insertPickingDemand(ORDER_HI, ITEM_HI, "TEST-PM-HI", 1, "RK73H1JTTD1002F", 600, 9201);
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-PM-LO", 2, "RK73H1JTTD1002F", 1000, 9202);

  // fleet split: HI 600 / LO 400
  await allocateAll(client.db);
  const hiBefore = await client.db.execute(
    sql`SELECT id, qty FROM allocations WHERE picking_item_id = ${ITEM_HI} ORDER BY id`
  );

  // re-allocating LO rebuilds LO against stock NET of HI's surviving rows
  // and must not touch HI's rows at all (spec
  // docs/superpowers/specs/2026-11-05-picking-reallocate-single-order-design.md)
  const s = await allocateForPickingOrder(client.db, ORDER_LO);
  assert.equal(s.demands, 1);
  assert.equal(s.perfectMatched, 0);
  assert.equal(s.poMatched, 0);
  const hiAfter = await client.db.execute(
    sql`SELECT id, qty FROM allocations WHERE picking_item_id = ${ITEM_HI} ORDER BY id`
  );
  assert.deepEqual(hiAfter, hiBefore);
  const lo = await client.db.execute(sql`SELECT qty FROM allocations WHERE picking_item_id = ${ITEM_LO}`);
  assert.equal(lo.reduce((n, r: any) => n + Number(r.qty), 0), 400);

  // restock → only LO's share grows to its full open qty; HI still untouched
  await client.db.execute(sql`UPDATE inventory_lots SET total_qty = 12000 WHERE id = ${LOT_18}`);
  await allocateForPickingOrder(client.db, ORDER_LO);
  const hiFinal = await client.db.execute(
    sql`SELECT id, qty FROM allocations WHERE picking_item_id = ${ITEM_HI} ORDER BY id`
  );
  assert.deepEqual(hiFinal, hiBefore);
  const loFinal = await client.db.execute(sql`SELECT qty FROM allocations WHERE picking_item_id = ${ITEM_LO}`);
  assert.equal(loFinal.reduce((n, r: any) => n + Number(r.qty), 0), 1000);
});

test("allocateForPickingOrder: fresh re-allocate takes what is available — other orders' demand is not rebalanced", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const ORDER_HI = "00000000-0000-4000-8000-000000000121";
  const ITEM_HI = "00000000-0000-4000-8000-000000000122";
  const ORDER_LO = "00000000-0000-4000-8000-000000000123";
  const ITEM_LO = "00000000-0000-4000-8000-000000000124";
  await insertPickingDemand(ORDER_HI, ITEM_HI, "TEST-FRESH-HI", 1, "RK73H1JTTD1002F", 400, 9301);
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-FRESH-LO", 2, "RK73H1JTTD1002F", 1000, 9302);

  // no fleet run ever happened: LO's single-order re-allocate sees the whole
  // lot and takes all of it — HI's higher priority is NOT honored outside a
  // fleet/part-key recompute (accepted trade-off, spec
  // docs/superpowers/specs/2026-11-05-picking-reallocate-single-order-design.md)
  const s = await allocateForPickingOrder(client.db, ORDER_LO);
  assert.equal(s.demands, 1);
  assert.equal(s.perfectMatched, 0);
  const rows = await client.db.execute(
    sql`SELECT picking_item_id AS item, qty, manual FROM allocations WHERE inventory_lot_id = ${LOT_18} ORDER BY qty`
  );
  assert.deepEqual(
    rows.map((r: any) => [r.item, Number(r.qty), r.manual]),
    [[ITEM_LO, 1000, false]]
  );
  const hi = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations WHERE picking_item_id = ${ITEM_HI}`);
  assert.equal(Number((hi[0] as any).c), 0);
  // the lot's allocated_qty reflects the full reservation
  const lot = await client.db.execute(sql`SELECT allocated_qty FROM inventory_lots WHERE id = ${LOT_18}`);
  assert.equal(Number((lot[0] as any).allocated_qty), 1000);
});

// Insert dock rows for `partNo` into receiving order 100003's invoice and
// confirm arrival (the confirm itself runs a scoped recompute; tests re-run
// it after adding their demands).
async function setupDockWorld(
  partNo: string,
  rows: { ctnNo: string | null; qty: number; dateCode: string | null; poNo?: string | null }[]
): Promise<{ receivingOrderId: string }> {
  await reseed(client);
  const receivingOrderId = await idOf(sql`SELECT id FROM receiving_orders WHERE batch_no = '100003'`);
  await client.db.execute(sql`DELETE FROM picking_orders`);
  const invoiceId = await idOf(sql`SELECT id FROM receiving_invoices WHERE receiving_order_id = ${receivingOrderId}`);
  for (const r of rows) {
    await client.db.execute(sql`
      INSERT INTO receiving_invoice_items (id, receiving_invoice_id, part_no, wcl_item_no, po_no, po_line, line_qty, ctn_no, date_code, org_id, sub_inventory_code)
      VALUES (${randomUUID()}, ${invoiceId}, ${partNo}, ${partNo}, ${r.poNo ?? null}, '1', ${r.qty}, ${r.ctnNo}, ${r.dateCode}, 2, 'STORE1')`);
  }
  const operator = await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`);
  await confirmReceivingArrival(client.db, receivingOrderId, (operator[0] as any).id as string);
  return { receivingOrderId };
}

async function dockAllocs(itemId: string): Promise<[string, number, boolean][]> {
  const rows = await client.db.execute(sql`
    SELECT rii.ctn_no AS ctn, a.qty, a.manual
    FROM allocations a JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
    WHERE a.picking_item_id = ${itemId} ORDER BY rii.ctn_no`);
  return rows.map((r: any) => [r.ctn, Number(r.qty), r.manual]);
}

/** Order-level (receiving_order_id) dock allocations of one picking item — [batch_no, qty, manual]. */
async function dockOrderAllocs(itemId: string): Promise<[string, number, boolean][]> {
  const rows = await client.db.execute(sql`
    SELECT ro.batch_no AS batch, a.qty, a.manual
    FROM allocations a JOIN receiving_orders ro ON ro.id = a.receiving_order_id
    WHERE a.picking_item_id = ${itemId} ORDER BY a.created_date, a.id`);
  return rows.map((r: any) => [r.batch, Number(r.qty), r.manual]);
}

/** One picking order with SEVERAL lines of the SAME part (HK report shape,
 *  2026-12-19): the order-only re-allocate used to double-net the run's own
 *  in-run rows (SQL netAllRemaining AND the recvRowUsed tracker) and
 *  over-net order-level allocations per row — later same-part lines
 *  starved while dock stock stranded (allocation appeared on the first
 *  same-part line only). */
async function insertSamePartOrder(
  orderId: string,
  orderNo: string,
  partNo: string,
  qtys: number[]
): Promise<string[]> {
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, customer_code, org_id, sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${orderId}, ${orderNo}, 'ACME', 2, 'STORE1', 'pending', 1, now(), now())`);
  const itemIds: string[] = [];
  for (let i = 0; i < qtys.length; i++) {
    // Deterministic item ids: loadDemands orders same-order demands by pi.id,
    // so the line code rides chars 28-31 (ascending with the line) while the
    // order's own tail (chars 32-35) keeps ids unique across test orders.
    const itemId = orderId.slice(0, 28) + String(11 * (i + 1)).padStart(4, "0") + orderId.slice(32);
    await client.db.execute(sql`
      INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, created_date, last_update_date)
      VALUES (${itemId}, ${orderId}, ${partNo}, ${qtys[i]}, ${900 + i}, ${i + 1}, 1, now(), now())`);
    itemIds.push(itemId);
  }
  return itemIds;
}

test("allocateForPickingOrder: same-part lines split one dock box exactly (no in-run double netting)", async () => {
  const PART = "OO-ML-PART";
  await setupDockWorld(PART, [{ ctnNo: "ML-1", qty: 1200, dateCode: "2602" }]);
  const ORDER = "00000000-0000-4000-8000-000000002001";
  const [i1, i2] = await insertSamePartOrder(ORDER, "TEST-ML-1", PART, [500, 700]);
  const s = await allocateForPickingOrder(client.db, ORDER);
  assert.equal(s.demands, 2);
  assert.equal(s.fullyAllocated, 2);
  assert.deepEqual(await dockAllocs(i1), [["ML-1", 500, false]]);
  assert.deepEqual(await dockAllocs(i2), [["ML-1", 700, false]]);
});

test("allocateForPickingOrder: same-part lines split an order-level dock pool exactly", async () => {
  const PART = "OO-ML-POOL";
  await setupDockWorld(PART, [{ ctnNo: null, qty: 1200, dateCode: "2602" }]);
  const ORDER = "00000000-0000-4000-8000-000000002002";
  const [i1, i2] = await insertSamePartOrder(ORDER, "TEST-ML-2", PART, [500, 700]);
  const s = await allocateForPickingOrder(client.db, ORDER);
  assert.equal(s.fullyAllocated, 2);
  assert.deepEqual(await dockOrderAllocs(i1), [["100003", 500, false]]);
  assert.deepEqual(await dockOrderAllocs(i2), [["100003", 700, false]]);
});

test("allocateForPickingOrder: three same-part lines FIFO across two dock boxes, nothing stranded", async () => {
  const PART = "OO-ML-3L";
  await setupDockWorld(PART, [
    { ctnNo: "T-1", qty: 600, dateCode: "2602" },
    { ctnNo: "T-2", qty: 600, dateCode: "2603" },
  ]);
  const ORDER = "00000000-0000-4000-8000-000000002003";
  const [i1, i2, i3] = await insertSamePartOrder(ORDER, "TEST-ML-3", PART, [400, 400, 400]);
  const s = await allocateForPickingOrder(client.db, ORDER);
  assert.equal(s.fullyAllocated, 3);
  assert.deepEqual(await dockAllocs(i1), [["T-1", 400, false]]);
  assert.deepEqual(await dockAllocs(i2), [["T-1", 200, false], ["T-2", 200, false]]);
  assert.deepEqual(await dockAllocs(i3), [["T-2", 400, false]]);
});

test("allocateForPickingOrder: perfect-match pin on one pool line does not zero the RO's other pool lines", async () => {
  const PART = "OO-ML-PIN";
  await setupDockWorld(PART, [
    { ctnNo: null, qty: 700, dateCode: "2602" },
    { ctnNo: null, qty: 500, dateCode: "2603" },
  ]);
  const ORDER = "00000000-0000-4000-8000-000000002004";
  const [i1, i2] = await insertSamePartOrder(ORDER, "TEST-ML-4", PART, [700, 500]);
  const s = await allocateForPickingOrder(client.db, ORDER);
  assert.equal(s.perfectMatched, 2);
  assert.deepEqual(await dockOrderAllocs(i1), [["100003", 700, false]]);
  assert.deepEqual(await dockOrderAllocs(i2), [["100003", 500, false]]);
});

test("allocateForPickingOrder: another order's order-level dock pin nets ONCE against the RO pool", async () => {
  const PART = "OO-ML-XO";
  await setupDockWorld(PART, [
    { ctnNo: null, qty: 700, dateCode: "2602" },
    { ctnNo: null, qty: 500, dateCode: "2603" },
  ]);
  const ORDER_HI = "00000000-0000-4000-8000-000000002005";
  const ORDER_LO = "00000000-0000-4000-8000-000000002006";
  const [hi] = await insertSamePartOrder(ORDER_HI, "TEST-ML-5H", PART, [700]);
  const [lo] = await insertSamePartOrder(ORDER_LO, "TEST-ML-5L", PART, [500]);
  await allocateForPickingOrder(client.db, ORDER_HI);
  assert.deepEqual(await dockOrderAllocs(hi), [["100003", 700, false]]);
  // LO's re-allocate nets HI's surviving order-level pin once against the
  // RO pool: 1200 − 700 = 500 still available (the old per-row pooled
  // subtraction zeroed every pool row of the RO).
  const s = await allocateForPickingOrder(client.db, ORDER_LO);
  assert.equal(s.perfectMatched, 1);
  assert.deepEqual(await dockOrderAllocs(lo), [["100003", 500, false]]);
});

test("runScopedAllocation: dock perfect match is gated to the oldest dock date code", async () => {
  const PART = "PM-GATE-PART";
  const { receivingOrderId } = await setupDockWorld(PART, [
    { ctnNo: "G-OLD", qty: 40, dateCode: "2501" },
    { ctnNo: "G-NEW", qty: 100, dateCode: "2502" },
  ]);
  const ORDER_HI = "00000000-0000-4000-8000-000000000131";
  const ITEM_HI = "00000000-0000-4000-8000-000000000132";
  const ORDER_LO = "00000000-0000-4000-8000-000000000133";
  const ITEM_LO = "00000000-0000-4000-8000-000000000134";
  await insertPickingDemand(ORDER_HI, ITEM_HI, "TEST-GATE-HI", 1, PART, 30, 9301);
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-GATE-LO", 2, PART, 100, 9302);

  const s = await allocateForReceivingOrder(client.db, receivingOrderId);
  // G-NEW (100) exactly fits the low-priority demand but is NOT the oldest
  // date code → no pin; plain priority+FIFO split instead.
  assert.equal(s.perfectMatched, 0);
  assert.deepEqual(await dockAllocs(ITEM_HI), [["G-OLD", 30, false]]);
  assert.deepEqual(await dockAllocs(ITEM_LO), [
    ["G-NEW", 90, false],
    ["G-OLD", 10, false],
  ]);
});

test("runScopedAllocation: dock single-row perfect match pins when it carries the oldest date code", async () => {
  const PART = "PM-OLDEST-PART";
  const { receivingOrderId } = await setupDockWorld(PART, [
    { ctnNo: "O-1", qty: 100, dateCode: "2501" },
    { ctnNo: "O-2", qty: 700, dateCode: "2502" },
  ]);
  const ORDER_HI = "00000000-0000-4000-8000-000000000141";
  const ITEM_HI = "00000000-0000-4000-8000-000000000142";
  const ORDER_LO = "00000000-0000-4000-8000-000000000143";
  const ITEM_LO = "00000000-0000-4000-8000-000000000144";
  await insertPickingDemand(ORDER_HI, ITEM_HI, "TEST-OLD-HI", 1, PART, 60, 9401);
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-OLD-LO", 2, PART, 100, 9402);

  const s = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.equal(s.perfectMatched, 1);
  // the exact-fit oldest box is pinned to the low-priority demand…
  assert.deepEqual(await dockAllocs(ITEM_LO), [["O-1", 100, true]]);
  // …and the higher-priority nibbler falls through to the next box
  assert.deepEqual(await dockAllocs(ITEM_HI), [["O-2", 60, false]]);
});

test("runScopedAllocation: po_no match pins dock rows, beats priority and ignores date code", async () => {
  const PART = "PM-PO-PART";
  const { receivingOrderId } = await setupDockWorld(PART, [
    { ctnNo: "P-A", qty: 60, dateCode: "2501", poNo: "PO-X" },
    { ctnNo: "P-B", qty: 100, dateCode: "2502", poNo: "PO-X" },
    { ctnNo: "P-C", qty: 500, dateCode: "2450", poNo: "PO-OTHER" },
  ]);
  const ORDER_HI = "00000000-0000-4000-8000-000000000151";
  const ITEM_HI = "00000000-0000-4000-8000-000000000152";
  const ORDER_LO = "00000000-0000-4000-8000-000000000153";
  const ITEM_LO = "00000000-0000-4000-8000-000000000154";
  await insertPickingDemand(ORDER_HI, ITEM_HI, "TEST-PO-HI", 1, PART, 50, 9501);
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-PO-LO", 2, PART, 120, 9502, { itemPoNo: "PO-X" });

  const s = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.equal(s.poMatched, 1);
  assert.equal(s.perfectMatched, 0);
  // P-A + 60 of P-B pinned to the PO-bound demand (FIFO within the matched
  // rows, partial take); P-C is older (2450) but not PO-bound → not taken.
  assert.deepEqual(await dockAllocs(ITEM_LO), [
    ["P-A", 60, true],
    ["P-B", 60, true],
  ]);
  // the higher-priority demand falls through to dock FIFO: P-C is the
  // oldest row still available.
  assert.deepEqual(await dockAllocs(ITEM_HI), [["P-C", 50, false]]);

  // PO pins survive the fleet-wide wipe/rebuild
  const s2 = await allocateAll(client.db);
  assert.equal(s2.poMatched, 0);
  assert.deepEqual(await dockAllocs(ITEM_LO), [
    ["P-A", 60, true],
    ["P-B", 60, true],
  ]);
});

test("runScopedAllocation: po_no match falls back to the order-level po_no (partial take)", async () => {
  const PART = "PM-POFB-PART";
  const { receivingOrderId } = await setupDockWorld(PART, [
    { ctnNo: "F-1", qty: 80, dateCode: "2501", poNo: "PO-Y" },
  ]);
  const ORDER_LO = "00000000-0000-4000-8000-000000000161";
  const ITEM_LO = "00000000-0000-4000-8000-000000000162";
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-POFB", 1, PART, 50, 9601, { orderPoNo: "PO-Y" });

  const s = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.equal(s.poMatched, 1);
  // partial take: 50 of the 80-pcs box, pinned
  assert.deepEqual(await dockAllocs(ITEM_LO), [["F-1", 50, true]]);
});

test("runScopedAllocation: PO pins cover only the remainder after shelf FIFO", async () => {
  // RK73H1JTTD1002F has LOT_18 on the shelf (1000 pcs, dc 2603); the dock
  // row is OLDER (dc 2601) but shelf stock still comes first.
  const PART = "RK73H1JTTD1002F";
  const { receivingOrderId } = await setupDockWorld(PART, [
    { ctnNo: "S-1", qty: 300, dateCode: "2601", poNo: "PO-SHELF" },
  ]);
  const ORDER_LO = "00000000-0000-4000-8000-000000000171";
  const ITEM_LO = "00000000-0000-4000-8000-000000000172";
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-SHELF", 1, PART, 1200, 9701, { itemPoNo: "PO-SHELF" });

  const s = await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.equal(s.poMatched, 1);
  // shelf FIFO covers 1000; the PO pin takes only the 200 remainder
  const lotRows = await client.db.execute(
    sql`SELECT inventory_lot_id AS lot, qty, manual FROM allocations WHERE picking_item_id = ${ITEM_LO} AND inventory_lot_id IS NOT NULL`
  );
  assert.deepEqual(lotRows.map((r: any) => [r.lot, Number(r.qty), r.manual]), [[LOT_18, 1000, false]]);
  assert.deepEqual(await dockAllocs(ITEM_LO), [["S-1", 200, true]]);
});

// --- order-only scope (admin picking Re-allocate; spec
// docs/superpowers/specs/2026-11-05-picking-reallocate-single-order-design.md) ---

test("allocateForPickingOrder: dock availability nets other orders' surviving rows (no double-book)", async () => {
  const PART = "OO-NET-PART";
  const { receivingOrderId } = await setupDockWorld(PART, [
    { ctnNo: "N-1", qty: 40, dateCode: "2501" },
    { ctnNo: "N-2", qty: 40, dateCode: "2502" },
  ]);
  const ORDER_HI = "00000000-0000-4000-8000-0000000001a1";
  const ITEM_HI = "00000000-0000-4000-8000-0000000001a2";
  const ORDER_LO = "00000000-0000-4000-8000-0000000001a3";
  const ITEM_LO = "00000000-0000-4000-8000-0000000001a4";
  await insertPickingDemand(ORDER_HI, ITEM_HI, "TEST-NET-HI", 1, PART, 30, 9801);
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-NET-LO", 2, PART, 50, 9802);

  // part-key run (confirm-arrival scope) splits the boxes across orders
  await allocateForReceivingOrder(client.db, receivingOrderId);
  assert.deepEqual(await dockAllocs(ITEM_HI), [["N-1", 30, false]]);

  // LO's single-order re-allocate must NOT see the full 80 pcs — HI's 30
  // survive the wipe and net out of dock availability
  const s = await allocateForPickingOrder(client.db, ORDER_LO);
  assert.equal(s.demands, 1);
  // box totals stay exact: N-1 30(HI)+10(LO)=40, N-2 40(LO)
  assert.deepEqual(await dockAllocs(ITEM_HI), [["N-1", 30, false]]);
  assert.deepEqual(await dockAllocs(ITEM_LO), [
    ["N-1", 10, false],
    ["N-2", 40, false],
  ]);
});

test("allocateForPickingOrder: dock perfect-match pin is non-manual and idempotent", async () => {
  const PART = "OO-PIN-PART";
  const { receivingOrderId } = await setupDockWorld(PART, [{ ctnNo: "X-1", qty: 100, dateCode: "2501" }]);
  const ORDER_HI = "00000000-0000-4000-8000-0000000001b1";
  const ITEM_HI = "00000000-0000-4000-8000-0000000001b2";
  const ORDER_LO = "00000000-0000-4000-8000-0000000001b3";
  const ITEM_LO = "00000000-0000-4000-8000-0000000001b4";
  await insertPickingDemand(ORDER_HI, ITEM_HI, "TEST-PIN-HI", 1, PART, 30, 9901);
  await insertPickingDemand(ORDER_LO, ITEM_LO, "TEST-PIN-LO", 2, PART, 100, 9902);

  const s = await allocateForPickingOrder(client.db, ORDER_LO);
  assert.equal(s.perfectMatched, 1);
  // the whole box fits LO exactly → pinned within this order's scope only,
  // as a NON-manual row of LO (never wipes/leaks into other orders' runs)
  assert.deepEqual(await dockAllocs(ITEM_LO), [["X-1", 100, false]]);
  // HI is untouched: a single-order re-allocate never rebuilds other orders
  const hi = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations WHERE picking_item_id = ${ITEM_HI}`);
  assert.equal(Number((hi[0] as any).c), 0);

  // idempotent re-run: the non-manual pin rides LO's own wipe/rebuild and
  // the identical result reads changed = false
  const s2 = await allocateForPickingOrder(client.db, ORDER_LO);
  assert.equal(s2.changed, false);
  assert.equal(s2.perfectMatched, 1);
  assert.deepEqual(await dockAllocs(ITEM_LO), [["X-1", 100, false]]);
});

// --- allocation_status (maintained by allocateAll's aggregate refresh) ----------

async function allocationStatusOf(db: TestDb["db"], orderId: string): Promise<string> {
  const rows = await db.execute(sql`SELECT allocation_status AS s FROM picking_orders WHERE id = ${orderId}`);
  return (rows[0] as any).s as string;
}

test("allocation_status: unallocated until allocateAll, then allocated", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // fresh seed leaves the column at its default
  assert.equal(await allocationStatusOf(client.db, PO_22), "unallocated");

  await allocateAll(client.db);
  assert.equal(await allocationStatusOf(client.db, PO_22), "allocated");
});

test("allocation_status: scarce stock — priority winner allocated, loser partial; more stock → both allocated", async () => {
  await reseed(client);
  // the seeded lot holds only 1000 (SO-DEMO-0001's full 1002F demand) — restock
  // it to 10000 so the scarcity split leaves PO_22 short of its 1000
  await client.db.execute(sql`UPDATE inventory_lots SET total_qty = 10000 WHERE id = ${LOT_18}`);
  const ORDER_B = "00000000-0000-4000-8000-0000000000b1";
  const ITEM_B = "00000000-0000-4000-8000-0000000000b2";
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, customer_code, org_id, sub_inventory_code, status, priority_seq, created_date, last_update_date)
    VALUES (${ORDER_B}, 'TEST-PRIO', 'ACME', 2, 'STORE1', 'pending', 1, now(), now())`);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, line_id, line_number, shipment_number, created_date, last_update_date)
    VALUES (${ITEM_B}, ${ORDER_B}, 'RK73H1JTTD1002F', 9500, 9002, 1, 1, now(), now())`);
  await client.db.execute(sql`UPDATE picking_orders SET priority_seq = 2 WHERE id = ${PO_22}`);

  // lot 18 holds 10000: B takes 9500 first, PO_22 gets 500 of its 1000 (the
  // other items fully cover) → allocated vs partial
  await allocateAll(client.db);
  assert.equal(await allocationStatusOf(client.db, ORDER_B), "allocated");
  assert.equal(await allocationStatusOf(client.db, PO_22), "partial");

  // restock the lot → the recompute covers both orders fully
  await client.db.execute(sql`UPDATE inventory_lots SET total_qty = total_qty + 8000 WHERE id = ${LOT_18}`);
  await allocateAll(client.db);
  assert.equal(await allocationStatusOf(client.db, ORDER_B), "allocated");
  assert.equal(await allocationStatusOf(client.db, PO_22), "allocated");
});

test("allocation_status: an order with zero allocation coverage reads unallocated", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // no source can match this pair → nothing allocates
  await client.db.execute(sql`UPDATE picking_orders SET sub_inventory_code = 'OSWF (HK)' WHERE id = ${PO_22}`);
  await allocateAll(client.db);
  assert.equal(await allocationStatusOf(client.db, PO_22), "unallocated");
});

test("allocation_status: work-locked order keeps its status while locked", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  await allocateAll(client.db);
  assert.equal(await allocationStatusOf(client.db, PO_22), "allocated");

  const operator = await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`);
  const operatorId = (operator[0] as any).id as string;
  await client.db.execute(sql`UPDATE picking_orders SET working_by = ${operatorId}, working_at = now() WHERE id = ${PO_22}`);

  // move the lots out of reach: an unlocked recompute would wipe the
  // allocations (→ unallocated), but the live lock keeps the order out of the
  // demand set so its rows — and its status — survive
  await client.db.execute(sql`UPDATE inventory_lots SET org_id = 3, sub_inventory_code = NULL`);
  const s = await allocateAll(client.db);
  assert.equal(s.demands, 0);
  assert.equal(await allocationStatusOf(client.db, PO_22), "allocated");

  // lock expires → the recompute wipes the allocations and the status follows
  await client.db.execute(sql`UPDATE picking_orders SET working_at = now() - interval '20 minutes' WHERE id = ${PO_22}`);
  await allocateAll(client.db);
  assert.equal(await allocationStatusOf(client.db, PO_22), "unallocated");
});

test("allocation_status: fully-picked (Σ open = 0) order reads allocated", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  await allocateAll(client.db);

  // simulate all three items fully scanned (unboxed packages): the demand
  // filter sees no open qty, allocations are consumed down to 0
  await client.db.execute(sql`
    INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
    VALUES ('00000000-0000-4000-8000-0000000000d1', ${ITEM_23}, (SELECT part_no FROM picking_items WHERE id = ${ITEM_23}), ${PO_22}, 'inventory_lot', ${LOT_18}, 1000, now(), now()),
           ('00000000-0000-4000-8000-0000000000d2', ${ITEM_24}, (SELECT part_no FROM picking_items WHERE id = ${ITEM_24}), ${PO_22}, 'inventory_lot', ${LOT_19}, 500, now(), now()),
           ('00000000-0000-4000-8000-0000000000d3', ${ITEM_25}, (SELECT part_no FROM picking_items WHERE id = ${ITEM_25}), ${PO_22}, 'inventory_lot', ${LOT_28}, 300, now(), now())`);
  await client.db.execute(sql`UPDATE picking_items SET allocated_qty = 0 WHERE picking_order_id = ${PO_22}`);
  await client.db.execute(sql`UPDATE picking_orders SET status = 'picking' WHERE id = ${PO_22}`);

  // no demands at all → the refresh still runs and the 0 = 0 edge holds
  const s = await allocateAll(client.db);
  assert.equal(s.demands, 0);
  assert.equal(await allocationStatusOf(client.db, PO_22), "allocated");
});

// --- picking.allocation.allowDockStock gate (spec 2026-08-10-flow-config) ---

test("allowDockStock=false: dock stock is held until put-away", async () => {
  await reseed(client);
  // demo world: receiving 100003's carton C3001 exactly covers SO-DEMO-0003
  // (parts RK73H1JTTD3302F 500 / RK73H1JTTD6802F 800, no shelf stock).
  const operator = await client.db.execute(sql`SELECT id FROM users WHERE username = 'operator'`);
  const actorId = (operator[0] as any).id as string;
  const receivingOrderId = await idOf(sql`SELECT id FROM receiving_orders WHERE batch_no = '100003'`);
  await confirmReceivingArrival(client.db, receivingOrderId, actorId);

  const orderId = await idOf(sql`SELECT id FROM picking_orders WHERE order_no = 'SO-DEMO-0003'`);
  const itemId = await idOf(
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND part_no = 'RK73H1JTTD3302F'`
  );

  _setPickingAllocationForTests({ allowDockStock: false });
  try {
    await allocateAll(client.db);
    const held = await client.db.execute(sql`SELECT id FROM allocations WHERE picking_item_id = ${itemId}`);
    assert.equal(held.length, 0);
    assert.equal(await allocationStatusOf(client.db, orderId), "unallocated");
  } finally {
    _setPickingAllocationForTests({ allowDockStock: true });
  }

  // default mode: the same world allocates straight from the receiving line
  await allocateAll(client.db);
  const alloc = await client.db.execute(
    sql`SELECT receiving_invoice_item_id AS rii FROM allocations WHERE picking_item_id = ${itemId}`
  );
  assert.equal(alloc.length, 1);
  assert.ok((alloc[0] as any).rii, "should allocate from the receiving line");
  assert.equal(await allocationStatusOf(client.db, orderId), "allocated");
});

// --- scheduleAllocateAll (background runner used by mutation routes) --------

test("scheduleAllocateAll: one run at a time, triggers during a run coalesce into one follow-up", async () => {
  let calls = 0;
  let resolveFirst!: () => void;
  const firstGate = new Promise<void>((r) => (resolveFirst = r));
  const run = async () => {
    calls++;
    if (calls === 1) await firstGate;
  };

  scheduleAllocateAll(client.db, "test", run);
  scheduleAllocateAll(client.db, "test", run);
  scheduleAllocateAll(client.db, "test", run);
  // the runner emits allocation.started before each run, so run 1 starts
  // asynchronously — wait for it instead of asserting synchronously
  const deadline = Date.now() + 5000;
  while (calls < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls, 1); // run 1 in flight, triggers coalesced

  resolveFirst();
  while (calls < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 50)); // let the queue drain fully
  assert.equal(calls, 2); // one coalesced follow-up, not three

  // after the queue drains, a new trigger starts a fresh run
  scheduleAllocateAll(client.db, "test", run);
  while (calls < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls, 3);
});

test("awaitAllocateAll: resolves with the last run summary once the runner settles (coalesced triggers included)", async () => {
  let calls = 0;
  let resolveFirst!: () => void;
  const firstGate = new Promise<void>((r) => (resolveFirst = r));
  const run = async () => {
    calls++;
    if (calls === 1) await firstGate;
  };

  // Order matters: the runner executes the FIRST trigger's run fn for every
  // pass (coalesced triggers only queue a follow-up). The custom gated run
  // must therefore be scheduled before awaitAllocateAll's own default-run
  // trigger, or the first pass would run allocateAll and `calls` would never
  // move.
  scheduleAllocateAll(client.db, "test-await", run);
  const settled = awaitAllocateAll(client.db, "test-await");
  scheduleAllocateAll(client.db, "test-await", run);
  const deadline = Date.now() + 5000;
  while (calls < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls, 1);

  resolveFirst();
  const lastRun = await settled;
  // the mid-run trigger coalesced into a follow-up pass before settling
  assert.equal(calls, 2);
  assert.ok(lastRun);
  assert.equal(lastRun.trigger, "test-await");
});

// --- transfer orders: additional_data.from_subinventory conversion ---------

test("resolveDemandLocation: org group + receiving-rule sub-inventory via item order_no/po_no", () => {
  _setPickingFromSubinventoryOrgsForTests([
    { orgId: 143, fromSubinventories: ["SZHK2", "GZHK2", "SHHK2", "BJHK2"] },
    { orgId: 220, fromSubinventories: ["THHK2"] },
  ]);
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [143], patterns: [{ poNoPattern: "329*", subInventoryCode: "GZHK2" }], default: null },
  ]);
  try {
    const base: DemandRow = {
      pickingItemId: "i1",
      partNo: "P1",
      openQty: 5,
      customerCode: null,
      orgId: 14, // destination org on the transfer order
      subInventoryCode: "GZSZ", // destination sub-inventory
      orderNo: "32900123",
      itemPoNo: null,
      fromSubinventory: "GZHK2",
    };
    // group match + receiving-rule match on order_no → converted pair
    assert.deepEqual(resolveDemandLocation(base), { ...base, orgId: 143, subInventoryCode: "GZHK2" });
    // order_no wins over po_no: po_no matches no pattern but order_no does
    assert.deepEqual(resolveDemandLocation({ ...base, itemPoNo: "999" }), { ...base, itemPoNo: "999", orgId: 143, subInventoryCode: "GZHK2" });
    // order_no empty → po_no is the rule input
    assert.deepEqual(
      resolveDemandLocation({ ...base, orderNo: "  ", itemPoNo: "32900456" }),
      { ...base, orderNo: "  ", itemPoNo: "32900456", orgId: 143, subInventoryCode: "GZHK2" }
    );
    // group match but no receiving-rule match → from_subinventory code itself
    assert.deepEqual(resolveDemandLocation({ ...base, orderNo: "999" }), { ...base, orderNo: "999", orgId: 143, subInventoryCode: "GZHK2" });
    // both empty → no pattern matches an empty ref → group default (null) → from_subinventory
    assert.deepEqual(
      resolveDemandLocation({ ...base, orderNo: null, itemPoNo: "" }),
      { ...base, orderNo: null, itemPoNo: "", orgId: 143, subInventoryCode: "GZHK2" }
    );
    // both empty + a group default → the default sub-inventory
    _setReceivingSubInventoryRulesForTests([
      { orgIds: [143], patterns: [{ poNoPattern: "329*", subInventoryCode: "SHHK2" }], default: "BJHK2" },
    ]);
    assert.deepEqual(
      resolveDemandLocation({ ...base, orderNo: null, itemPoNo: null }),
      { ...base, orderNo: null, itemPoNo: null, orgId: 143, subInventoryCode: "BJHK2" }
    );
    // code in no group → order pair unchanged
    assert.deepEqual(resolveDemandLocation({ ...base, fromSubinventory: "WSTORE1" }), { ...base, fromSubinventory: "WSTORE1" });
    // no transfer marker → unchanged
    assert.deepEqual(resolveDemandLocation({ ...base, fromSubinventory: null }), { ...base, fromSubinventory: null });
  } finally {
    _setPickingFromSubinventoryOrgsForTests([]);
    _setReceivingSubInventoryRulesForTests([]);
  }
});

test("allocateAll: transfer item allocates from the converted source location", async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM picking_orders WHERE id <> ${PO_22}`);
  // the transfer order's pair is the DESTINATION (no stock there);
  // the stock physically sits in the from_subinventory's org; the rule
  // reference comes from the item's additional_data (order_no / po_no)
  await client.db.execute(
    sql`UPDATE picking_orders SET org_id = 2, sub_inventory_code = 'ACME-S1', po_no = 'IGNORED-ORDER-PO' WHERE id = ${PO_22}`
  );
  await client.db.execute(
    sql`UPDATE picking_items SET additional_data = '{"from_subinventory":"SZHK1","to_subinventory":"GZSZ","order_no":"319-DEMO"}'::jsonb WHERE id = ${ITEM_23}`
  );
  await client.db.execute(
    sql`UPDATE inventory_lots SET org_id = 140, sub_inventory_code = 'SZHK1' WHERE id = ${LOT_18}`
  );

  _setPickingFromSubinventoryOrgsForTests([{ orgId: 140, fromSubinventories: ["SZHK1"] }]);
  _setReceivingSubInventoryRulesForTests([
    { orgIds: [140], patterns: [{ poNoPattern: "319*", subInventoryCode: "SZHK1" }], default: null },
  ]);
  try {
    const s = await allocateAll(client.db);
    assert.equal(s.allocationsCreated, 1);
    const a = await client.db.execute(
      sql`SELECT inventory_lot_id AS lot, qty FROM allocations WHERE picking_item_id = ${ITEM_23}`
    );
    assert.deepEqual(a.map((r: any) => [r.lot, Number(r.qty)]), [[LOT_18, 1000]]);

    // no receiving-rule match → the from_subinventory code itself is the sub-inventory
    _setReceivingSubInventoryRulesForTests([]);
    const s2 = await allocateAll(client.db);
    assert.equal(s2.allocationsCreated, 1);
  } finally {
    _setPickingFromSubinventoryOrgsForTests([]);
    _setReceivingSubInventoryRulesForTests([]);
  }

  // without the conversion rule the destination pair finds nothing
  const s3 = await allocateAll(client.db);
  assert.equal(s3.allocationsCreated, 0);
  const gone = await client.db.execute(sql`SELECT count(*)::int AS c FROM allocations`);
  assert.equal(Number((gone[0] as any).c), 0);
});
