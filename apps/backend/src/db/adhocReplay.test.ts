// Tests for src/db/adhocReplay.ts — the ad_hoc_put_aways → inventory replay
// used by scripts/rebuild-sh-inventory-from-adhoc.ts to rebuild a wiped
// inventory layer (SH 2026-12-18). Covers, against TEST_DATABASE_URL:
//   1. a replayed batch credits lots exactly once and writes ledger rows
//      keyed to the ORIGINAL batch id (the dedup key);
//   2. re-running the same batch is skipped (idempotent — no double credit);
//   3. a mixed scenario: two batches sharing a lot key merge into one lot;
//   4. validation: unknown part / unknown shelf abort with nothing written;
//   5. the reconcile helper reports Σ mismatches.
// Uses its own fixture rows (unique codes) and cleans up after itself so the
// shared serial test database stays usable.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, type TestDb } from "./test-helper.js";
import { inventoryLots } from "./schema/inventory.js";
import { inventoryTransactions } from "./schema/audit.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { parts, shelves, users } from "./schema/master.js";
import {
  inventoryLotTotals,
  loadReplayBatches,
  replayBatch,
  replayedLedgerCount,
} from "./adhocReplay.js";
import { newId } from "./id.js";

let client: TestDb;
const run = `replay-test-${Date.now().toString(36)}`;
const actorId = `${run}-user`;
const shelfA = `${run}-A`;
const shelfB = `${run}-B`;
const pn1 = `${run}-PN1`;
const pn2 = `${run}-PN2`;

before(async () => {
  client = await setupTestDb();
  await client.db.insert(users).values({
    id: actorId,
    username: actorId,
    passwordHash: "x",
    displayName: "Replay Test User",
  });
  await client.db.insert(shelves).values([
    { id: newId(), code: shelfA, zone: run },
    { id: newId(), code: shelfB, zone: run },
  ]);
  await client.db.insert(parts).values([
    { id: newId(), partNo: pn1, wclItemNo: `${run}-W1`, brand: "TEST" },
    { id: newId(), partNo: pn2, wclItemNo: `${run}-W2`, brand: "TEST" },
  ]);
});

after(async () => {
  if (!client) return;
  // Fixture rows only — the seeded demo world is reset by the next suite anyway.
  await client.db.delete(inventoryTransactions).where(sql`part_no IN (${pn1}, ${pn2})`);
  await client.db.delete(inventoryLots).where(sql`part_no IN (${pn1}, ${pn2})`);
  await client.db.delete(adHocPutAways).where(sql`${adHocPutAways.brand} = ${run}`);
  await client.db.delete(shelves).where(sql`code IN (${shelfA}, ${shelfB})`);
  await client.db.delete(parts).where(sql`part_no IN (${pn1}, ${pn2})`);
  await client.db.delete(users).where(sql`${users.id} = ${actorId}`);
  await client.sql.end();
});

function batchRow(id: string, shelfCode: string, items: Array<{ pn: string; qty: number; dc?: string }>): {
  id: string;
  brand: string;
  shelfCode: string;
  orgId: number;
  subInventoryCode: string;
  totalQty: number;
  itemCount: number;
  items: Array<{ partNo: string; wclItemNo: string | null; qty: number; dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null }>;
  actorId: string;
  createdDate: Date;
} {
  const full = items.map((i) => ({
    partNo: i.pn,
    wclItemNo: null,
    qty: i.qty,
    dateCode: i.dc ?? "2602",
    lotCode: null,
    coo: null,
    cow: null,
  }));
  return {
    id,
    brand: run,
    shelfCode,
    orgId: 2,
    subInventoryCode: "STORE1",
    totalQty: full.reduce((s, i) => s + i.qty, 0),
    itemCount: full.length,
    items: full,
    actorId,
    createdDate: new Date("2026-12-10T08:00:00.000Z"),
  };
}

test("replayBatch credits lots once and keys ledger rows to the original batch id", async () => {
  const id = `${run}-b1`;
  const res = await replayBatch(client.db, batchRow(id, shelfA, [{ pn: pn1, qty: 100 }, { pn: pn1, qty: 50 }]));
  assert.equal(res.status, "applied");
  assert.equal(res.totalQty, 150);

  const lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1}`);
  assert.equal(lots.length, 1); // same batch, same key → merged into ONE lot
  assert.equal(lots[0].totalQty, 150);
  assert.equal(lots[0].shelfCode, shelfA);
  assert.equal(lots[0].dateCode, "2602");

  const ledger = await client.db
    .select()
    .from(inventoryTransactions)
    .where(sql`${inventoryTransactions.referenceId} = ${id}`);
  assert.equal(ledger.length, 2);
  assert.ok(ledger.every((l) => l.referenceType === "ad_hoc_put_away"));
  assert.ok(ledger.every((l) => l.actorId === actorId));
  assert.ok(ledger.every((l) => l.txnReason === "ad-hoc put-away (inventory rebuild replay)"));
  assert.equal(ledger[0].txnAt.toISOString().slice(0, 10), "2026-12-10"); // business time preserved
  assert.equal(await replayedLedgerCount(client.db, id), 2);
});

test("re-running the same batch is skipped — no double credit (idempotency)", async () => {
  const id = `${run}-b1`;
  const res = await replayBatch(client.db, batchRow(id, shelfA, [{ pn: pn1, qty: 100 }, { pn: pn1, qty: 50 }]));
  assert.equal(res.status, "skipped");

  const lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1}`);
  assert.equal(lots.length, 1);
  assert.equal(lots[0].totalQty, 150); // unchanged — no double credit
  assert.equal(await replayedLedgerCount(client.db, id), 2);
});

test("two batches with the same lot key merge into one lot; distinct keys stay distinct", async () => {
  const b2 = `${run}-b2`, b3 = `${run}-b3`;
  await replayBatch(client.db, batchRow(b2, shelfB, [{ pn: pn1, qty: 20 }, { pn: pn2, qty: 7, dc: "2603" }]));
  await replayBatch(client.db, batchRow(b3, shelfB, [{ pn: pn1, qty: 30 }])); // same key as b2's pn1 row

  const pn1Lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1}`);
  assert.equal(pn1Lots.length, 2); // shelf A (150) + shelf B (20+30 merged)
  const shelfBLot = pn1Lots.find((l) => l.shelfCode === shelfB)!;
  assert.equal(shelfBLot.totalQty, 50);
  const pn2Lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn2}`);
  assert.equal(pn2Lots.length, 1);
  assert.equal(pn2Lots[0].dateCode, "2603");
  assert.equal(await replayedLedgerCount(client.db, b2), 2);
  assert.equal(await replayedLedgerCount(client.db, b3), 1);
});

test("unknown part aborts the batch with nothing written", async () => {
  const ghost = `${run}-GHOST`;
  const before = await inventoryLotTotals(client.db);
  await assert.rejects(
    () => replayBatch(client.db, batchRow(`${run}-b4`, shelfA, [{ pn: ghost, qty: 5 }])),
    (err: Error) => err.message.includes("part_not_found")
  );
  const afterRows = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${ghost}`);
  assert.equal(afterRows.length, 0);
  assert.equal((await inventoryLotTotals(client.db)).lots, before.lots);
  assert.equal(await replayedLedgerCount(client.db, `${run}-b4`), 0);
});

test("unknown shelf aborts the batch with nothing written", async () => {
  await assert.rejects(
    () => replayBatch(client.db, batchRow(`${run}-b5`, `${run}-NOPE`, [{ pn: pn1, qty: 5 }])),
    (err: Error) => err.message.includes("shelf_not_found")
  );
  assert.equal(await replayedLedgerCount(client.db, `${run}-b5`), 0);
});

test("loadReplayBatches returns snapshot items and totals reconcile", async () => {
  // Register the fixture batches as real audit rows so loadReplayBatches reads them.
  const b1 = batchRow(`${run}-b1`, shelfA, [{ pn: pn1, qty: 100 }, { pn: pn1, qty: 50 }]);
  const b2 = batchRow(`${run}-b2`, shelfB, [{ pn: pn1, qty: 20 }, { pn: pn2, qty: 7, dc: "2603" }]);
  const b3 = batchRow(`${run}-b3`, shelfB, [{ pn: pn1, qty: 30 }]);
  await client.db.insert(adHocPutAways).values([b1, b2, b3].map((b) => ({
    id: b.id, brand: run, shelfCode: b.shelfCode, orgId: 2, subInventoryCode: "STORE1",
    totalQty: b.totalQty, itemCount: b.items.length, items: b.items, actorId,
  })));
  const batches = (await loadReplayBatches(client.db)).filter((b) => b.brand === run);
  assert.equal(batches.length, 3);
  const sum = batches.reduce((s, b) => s + b.items.reduce((s2, i) => s2 + i.qty, 0), 0);
  assert.equal(sum, batches.reduce((s, b) => s + b.totalQty, 0));
  assert.equal(sum, 207);
});
