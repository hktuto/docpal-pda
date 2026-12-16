// Route-level tests for POST /admin/inventory-lots/delete-stock: whole-lot
// delete + partial qty deduct (spec
// docs/superpowers/specs/2026-12-18-stock-search-delete-stock.md) — ledger
// trail, emptied-lot delete with ledger detach, allocation guards, per-item
// results for mixed batches. Same auth/fixture pattern as
// receivingStatusOverride.test.ts; lots are inserted directly like
// shelfExchange.test.ts (the state under test is the delete, not put-away).

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { sql, eq } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { inventoryLots, inventoryTransactions } from "../../db/schema/index.js";
import { shelfExchanges } from "../../db/schema/shelfExchange.js";
import { shelves, parts, subInventories } from "../../db/schema/master.js";
import { newId } from "../../db/id.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

const SHELF = "DS-A-01";
const PART_NO = "PART-DS-001";
const WCL_ITEM_NO = "WCL-DS-001";

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token as string;
});

beforeEach(async () => {
  await reseed(client);
  await client.db.delete(inventoryTransactions).where(eq(inventoryTransactions.referenceType, "admin_stock_delete"));
  await client.db.delete(shelfExchanges);
  await client.db.delete(inventoryLots).where(eq(inventoryLots.partNo, PART_NO));
  await client.db
    .insert(shelves)
    .values({ id: `shelf-${SHELF}`, code: SHELF, zone: "DS" })
    .onConflictDoNothing();
  await client.db
    .insert(parts)
    .values({
      id: "part-ds-001",
      brand: "TEST",
      partNo: PART_NO,
      wclItemNo: WCL_ITEM_NO,
      description: "Delete-stock test part",
    })
    .onConflictDoNothing();
  await client.db
    .insert(subInventories)
    .values({ id: "org-ds-001", orgId: 2, secondaryInventoryName: "MAIN" })
    .onConflictDoNothing();
});

function postDelete(body: unknown) {
  return app.request("/admin/inventory-lots/delete-stock", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function insertLot(opts: {
  id: string;
  totalQty: number;
  allocatedQty?: number;
  shelfCode?: string | null;
}): Promise<void> {
  await client.db.insert(inventoryLots).values({
    id: opts.id,
    partNo: PART_NO,
    wclItemNo: WCL_ITEM_NO,
    dateCode: "4026",
    lotCode: "LOT-DS",
    coo: "CN",
    cow: "CN",
    shelfCode: opts.shelfCode ?? SHELF,
    orgId: 2,
    subInventoryCode: "MAIN",
    totalQty: opts.totalQty,
    allocatedQty: opts.allocatedQty ?? 0,
  });
}

async function getLot(id: string): Promise<{ totalQty: number; allocatedQty: number } | null> {
  const rows = await client.db.execute<{ totalQty: number; allocatedQty: number }>(
    sql`SELECT total_qty AS "totalQty", allocated_qty AS "allocatedQty" FROM inventory_lots WHERE id = ${id}`
  );
  return Array.from(rows as Iterable<{ totalQty: number; allocatedQty: number }>)[0] ?? null;
}

async function deleteLedgerRows(lotId: string | null): Promise<{ qtyDelta: number }[]> {
  const rows = await client.db.execute<{ qtyDelta: number }>(
    sql`SELECT qty_delta AS "qtyDelta" FROM inventory_transactions
        WHERE reference_type = 'admin_stock_delete' AND part_no = ${PART_NO}
          AND inventory_lot_id ${lotId === null ? sql`IS NULL` : sql`= ${lotId}`}`
  );
  return Array.from(rows as Iterable<{ qtyDelta: number }>);
}

test("whole-lot delete: removes the lot, writes a negative ADJUST ledger row", async () => {
  await insertLot({ id: "lot-ds-1", totalQty: 100 });
  const res = await postDelete({ items: [{ lotId: "lot-ds-1" }] });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    results: { lotId: string; ok: boolean; deletedQty: number; lotDeleted: boolean; remainingTotal: number }[];
  };
  assert.deepEqual(body.results, [
    { lotId: "lot-ds-1", ok: true, deletedQty: 100, lotDeleted: true, remainingTotal: 0, remainingAvailable: 0 },
  ]);
  assert.equal(await getLot("lot-ds-1"), null);
  const ledger = await deleteLedgerRows(null);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].qtyDelta, -100);
});

test("whole-lot delete: detaches pre-existing ledger rows and drops shelf-exchange references", async () => {
  await insertLot({ id: "lot-ds-2", totalQty: 10 });
  // A pre-existing ledger row referencing the lot (FK has no ON DELETE).
  await client.db.execute(
    sql`INSERT INTO inventory_transactions (id, inventory_lot_id, part_no, shelf_code, txn_type, qty_type, qty_delta, txn_at, created_date)
        VALUES (${newId()}, 'lot-ds-2', ${PART_NO}, ${SHELF}, 'PUT_AWAY', 'on_hand', 10, now(), now())`
  );
  const adminUser = await client.db.execute<{ id: string }>(sql`SELECT id FROM users WHERE username = 'admin'`);
  await client.db.insert(shelfExchanges).values({
    id: "sx-ds-2",
    sourceShelfCode: SHELF,
    targetShelfCode: SHELF,
    sourceLotId: "lot-ds-2",
    targetLotId: "lot-ds-2",
    partNo: PART_NO,
    wclItemNo: WCL_ITEM_NO,
    qty: 10,
    actorId: Array.from(adminUser as Iterable<{ id: string }>)[0]!.id,
  });
  const res = await postDelete({ items: [{ lotId: "lot-ds-2" }] });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { results: { ok: boolean; lotDeleted: boolean }[] };
  assert.equal(body.results[0].ok, true);
  assert.equal(await getLot("lot-ds-2"), null);
  // The old ledger row survives, detached.
  const kept = await client.db.execute<{ n: number }>(
    sql`SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE inventory_lot_id = 'lot-ds-2'`
  );
  assert.equal(Array.from(kept as Iterable<{ n: number }>)[0]?.n, 0);
  const old = await client.db.execute<{ n: number }>(
    sql`SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE part_no = ${PART_NO} AND txn_type = 'PUT_AWAY'`
  );
  assert.equal(Array.from(old as Iterable<{ n: number }>)[0]?.n, 1);
  // shelf_exchanges rows referencing the deleted lot are gone.
  const sx = await client.db.execute<{ n: number }>(
    sql`SELECT COUNT(*)::int AS n FROM shelf_exchanges WHERE id = 'sx-ds-2'`
  );
  assert.equal(Array.from(sx as Iterable<{ n: number }>)[0]?.n, 0);
});

test("partial deduct: reduces total, keeps the lot, ledger row points at the lot", async () => {
  await insertLot({ id: "lot-ds-3", totalQty: 100 });
  const res = await postDelete({ items: [{ lotId: "lot-ds-3", qty: 30 }] });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    results: { ok: boolean; deletedQty: number; lotDeleted: boolean; remainingTotal: number; remainingAvailable: number }[];
  };
  assert.deepEqual(body.results, [
    { lotId: "lot-ds-3", ok: true, deletedQty: 30, lotDeleted: false, remainingTotal: 70, remainingAvailable: 70 },
  ]);
  assert.deepEqual(await getLot("lot-ds-3"), { totalQty: 70, allocatedQty: 0 });
  const ledger = await deleteLedgerRows("lot-ds-3");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].qtyDelta, -30);
});

test("partial deduct reaching 0 deletes the lot row", async () => {
  await insertLot({ id: "lot-ds-4", totalQty: 50 });
  const res = await postDelete({ items: [{ lotId: "lot-ds-4", qty: 50 }] });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { results: { ok: boolean; lotDeleted: boolean }[] };
  assert.equal(body.results[0].lotDeleted, true);
  assert.equal(await getLot("lot-ds-4"), null);
});

test("allocated stock is protected: whole-lot blocked, partial capped at available", async () => {
  await insertLot({ id: "lot-ds-5", totalQty: 100, allocatedQty: 30 });
  let res = await postDelete({ items: [{ lotId: "lot-ds-5" }] });
  let body = (await res.json()) as { results: { ok: boolean; error?: string }[] };
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].error, "lot_has_allocations");
  assert.deepEqual(await getLot("lot-ds-5"), { totalQty: 100, allocatedQty: 30 });

  res = await postDelete({ items: [{ lotId: "lot-ds-5", qty: 71 }] });
  body = (await res.json()) as { results: { ok: boolean; error?: string }[] };
  assert.equal(body.results[0].error, "insufficient_available");

  res = await postDelete({ items: [{ lotId: "lot-ds-5", qty: 70 }] });
  body = (await res.json()) as { results: { ok: boolean; deletedQty: number; remainingTotal: number }[] };
  assert.deepEqual(body.results[0], {
    lotId: "lot-ds-5",
    ok: true,
    deletedQty: 70,
    lotDeleted: false,
    remainingTotal: 30,
    remainingAvailable: 0,
  });
  assert.deepEqual(await getLot("lot-ds-5"), { totalQty: 30, allocatedQty: 30 });
});

test("mixed batch: per-item results — bad lots reported, good lots still deleted", async () => {
  await insertLot({ id: "lot-ds-6", totalQty: 10 });
  await insertLot({ id: "lot-ds-7", totalQty: 10, allocatedQty: 5 });
  const res = await postDelete({ items: [{ lotId: "lot-ds-x" }, { lotId: "lot-ds-6" }, { lotId: "lot-ds-7" }] });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { results: { lotId: string; ok: boolean; error?: string }[] };
  assert.equal(body.results.length, 3);
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].error, "inventory_lot_not_found");
  assert.equal(body.results[1].ok, true);
  assert.equal(body.results[2].ok, false);
  assert.equal(body.results[2].error, "lot_has_allocations");
  assert.equal(await getLot("lot-ds-6"), null);
  assert.deepEqual(await getLot("lot-ds-7"), { totalQty: 10, allocatedQty: 5 });
});

test("400 on an empty items list", async () => {
  const res = await postDelete({ items: [] });
  assert.equal(res.status, 400);
});
