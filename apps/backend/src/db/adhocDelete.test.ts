// Tests for src/db/adhocDelete.ts — the admin ad-hoc batch delete (owner
// request 2026-12-18): deleting an ad_hoc_put_aways audit row also reverses
// the stock the batch credited, driven by the ledger rows keyed to the batch
// id (covers replay-built AND admin-import batches). Covers:
//   1. deleting one of two batches sharing a lot only removes its own share;
//   2. deleting the last batch removes the lot (ledger rows detach);
//   3. the audit row is gone and a replay of the deleted batch skips;
//   4. a lot with allocations blocks the whole delete (409, nothing removed);
//   5. an unknown batch → 404.
// Uses its own fixture rows (unique codes) and cleans up after itself so the
// shared serial test database stays usable.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { HTTPException } from "hono/http-exception";
import { sql, eq } from "drizzle-orm";
import { setupTestDb, type TestDb } from "./test-helper.js";
import { inventoryLots } from "./schema/inventory.js";
import { inventoryTransactions } from "./schema/audit.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { allocations } from "./schema/allocation.js";
import { parts, shelves, users } from "./schema/master.js";
import { replayBatch, replayedLedgerCount } from "./adhocReplay.js";
import { deleteAdHocPutAwayBatch } from "./adhocDelete.js";
import { newId } from "./id.js";

let client: TestDb;
const run = `adhocdel-test-${Date.now().toString(36)}`;
const actorId = `${run}-user`;
const shelfA = `${run}-A`;
const pn1 = `${run}-PN1`;

before(async () => {
  client = await setupTestDb();
  await client.db.insert(users).values({
    id: actorId,
    username: actorId,
    passwordHash: "x",
    displayName: "Adhoc Delete Test User",
  });
  await client.db.insert(shelves).values({ id: newId(), code: shelfA, zone: run });
  await client.db.insert(parts).values({
    id: newId(),
    partNo: pn1,
    wclItemNo: `${run}-W1`,
    brand: "TEST",
  });
});

after(async () => {
  if (!client) return;
  await client.db.delete(allocations).where(
    sql`${allocations.inventoryLotId} IN (SELECT id FROM inventory_lots WHERE part_no = ${pn1})`
  );
  await client.db.delete(inventoryTransactions).where(sql`part_no IN (${pn1})`);
  await client.db.delete(inventoryLots).where(sql`part_no IN (${pn1})`);
  await client.db.delete(adHocPutAways).where(sql`${adHocPutAways.brand} = ${run}`);
  await client.db.delete(shelves).where(sql`${shelves.code} = ${shelfA}`);
  await client.db.delete(parts).where(sql`${parts.partNo} = ${pn1}`);
  await client.db.delete(users).where(eq(users.id, actorId));
  await client.sql.end();
});

function batchRow(id: string, qty: number) {
  return {
    id,
    brand: run,
    shelfCode: shelfA,
    orgId: 2,
    subInventoryCode: "STORE1",
    totalQty: qty,
    itemCount: 1,
    items: [{ partNo: pn1, wclItemNo: null, qty, dateCode: "2602", lotCode: null, coo: null, cow: null }],
    actorId,
    createdDate: new Date("2026-12-10T08:00:00.000Z"),
  };
}

async function seedBatch(id: string, qty: number) {
  // Replay credits the stock + ledger; the audit row is written separately
  // (same as the real flow — commitAdHocPutAway / the admin import).
  await replayBatch(client.db, batchRow(id, qty));
  await client.db.insert(adHocPutAways).values({
    id,
    brand: run,
    shelfCode: shelfA,
    orgId: 2,
    subInventoryCode: "STORE1",
    totalQty: qty,
    itemCount: 1,
    items: batchRow(id, qty).items,
    actorId,
  });
}

async function lotRow() {
  const lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1}`);
  return lots[0] ?? null;
}

test("deleting one batch of two merged into one lot removes only its own share", async () => {
  const b1 = `${run}-b1`, b2 = `${run}-b2`;
  await seedBatch(b1, 150);
  await seedBatch(b2, 50);
  const lot = await lotRow();
  assert.equal(lot?.totalQty, 200); // merged

  const res = await deleteAdHocPutAwayBatch(client.db, { id: b2, actorId });
  assert.equal(res.deductedQty, 50);
  assert.equal(res.lotsDeleted, 0);

  const after = await lotRow();
  assert.equal(after?.totalQty, 150); // b1's share survives
  assert.equal(after?.id, lot?.id); // same lot, not re-created

  // Negative reversal ledger row (audit trail)
  const negatives = await client.db
    .select()
    .from(inventoryTransactions)
    .where(sql`${inventoryTransactions.referenceType} = 'ad_hoc_delete' AND ${inventoryTransactions.partNo} = ${pn1}`);
  assert.equal(negatives.length, 1);
  assert.equal(negatives[0].qtyDelta, -50);
  assert.equal(negatives[0].actorId, actorId);

  // The batch audit row is gone
  const audit = await client.db.select().from(adHocPutAways).where(eq(adHocPutAways.id, b2));
  assert.equal(audit.length, 0);
});

test("deleting the last batch deletes the emptied lot and detaches its ledger rows", async () => {
  const b1 = `${run}-b1`;
  const lot = await lotRow();
  assert.ok(lot);
  const res = await deleteAdHocPutAwayBatch(client.db, { id: b1, actorId });
  assert.equal(res.lotsDeleted, 1);
  assert.equal(res.deductedQty, 150);

  const after = await lotRow();
  assert.equal(after, null);

  // This lot's ledger rows (positives + negatives) detached — audit trail kept
  const rows = await client.db
    .select()
    .from(inventoryTransactions)
    .where(sql`${inventoryTransactions.partNo} = ${pn1}`);
  assert.ok(rows.length >= 3); // +150, +50, -50, -150
  assert.ok(rows.every((r) => r.inventoryLotId === null));

  // A replay of the deleted batch SKIPS (positive ledger rows survive as the
  // dedup key) — deleted batches are never re-credited by a replay re-run.
  assert.equal(await replayedLedgerCount(client.db, b1), 1);
  const rerun = await replayBatch(client.db, batchRow(b1, 150));
  assert.equal(rerun.status, "skipped");
  assert.equal(await lotRow(), null);
});

test("a lot with allocations blocks the whole delete (409, nothing removed)", async () => {
  const b3 = `${run}-b3`;
  await seedBatch(b3, 77);
  const lot = await lotRow();
  assert.ok(lot);
  await client.db
    .update(inventoryLots)
    .set({ allocatedQty: 10 })
    .where(eq(inventoryLots.id, lot.id));

  await assert.rejects(
    () => deleteAdHocPutAwayBatch(client.db, { id: b3, actorId }),
    (err: unknown) =>
      err instanceof HTTPException &&
      err.status === 409 &&
      (err.message ?? "").startsWith("lot_has_allocations")
  );

  // Nothing removed
  const still = await lotRow();
  assert.equal(still?.totalQty, 77);
  const audit = await client.db.select().from(adHocPutAways).where(eq(adHocPutAways.id, b3));
  assert.equal(audit.length, 1);
});

test("unknown batch id → 404", async () => {
  await assert.rejects(
    () => deleteAdHocPutAwayBatch(client.db, { id: `${run}-ghost`, actorId }),
    (err: unknown) => err instanceof HTTPException && err.status === 404
  );
});
