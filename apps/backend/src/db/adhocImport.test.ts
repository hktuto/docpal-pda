// Tests for src/db/adhocImport.ts — the admin ad-hoc put-away import
// (owner request 2026-12-18): inventory-import template rows read IN and
// credit stock through the ad-hoc batch semantics (one audit row per
// shelf/sub group, ledger rows keyed to the batch id). Covers:
//   1. a valid file → lots created, audit row(s) created, ledger rows keyed
//      to the batch id, replay-style dedup count matches;
//   2. date-code classify: MMYY → 15th-anchor YYWW, YYWW kept as-is, empty →
//      NULL, garbage → the row rejected (listed, never guessed);
//   3. per-row rejects: part_not_found / invalid_qty / shelf_not_found /
//      sub_inventory_not_found — valid rows in the same file still import;
//   4. export→delete compatibility: deleting an imported batch removes its
//      stock (the import's ledger key is the same as replay's).
// Uses its own fixture rows (unique codes) and cleans up after itself so the
// shared serial test database stays usable.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import { setupTestDb, type TestDb } from "./test-helper.js";
import { inventoryLots } from "./schema/inventory.js";
import { inventoryTransactions } from "./schema/audit.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { parts, shelves, subInventories, users } from "./schema/master.js";
import { importAdHocPutAwayRows, type AdHocImportRowInput } from "./adhocImport.js";
import { deleteAdHocPutAwayBatch } from "./adhocDelete.js";
import { replayedLedgerCount } from "./adhocReplay.js";
import { newId } from "./id.js";

let client: TestDb;
const run = `adhocimp-test-${Date.now().toString(36)}`;
const actorId = `${run}-user`;
const shelfA = `${run}-A`;
const shelfB = `${run}-B`;
const pn1 = `${run}-PN1`;

before(async () => {
  client = await setupTestDb();
  await client.db.insert(users).values({
    id: actorId,
    username: actorId,
    passwordHash: "x",
    displayName: "Adhoc Import Test User",
  });
  await client.db.insert(shelves).values([
    { id: newId(), code: shelfA, zone: run },
    { id: newId(), code: shelfB, zone: run },
  ]);
  await client.db.insert(parts).values({
    id: newId(),
    partNo: pn1,
    wclItemNo: `${run}-W1`,
    brand: "KOA",
  });
  await client.db.insert(subInventories).values({
    id: newId(),
    orgId: 2,
    secondaryInventoryName: `${run}-SUB`,
    officeCode: run,
  });
});

after(async () => {
  if (!client) return;
  await client.db.delete(inventoryTransactions).where(sql`part_no = ${pn1}`);
  await client.db.delete(inventoryLots).where(sql`part_no = ${pn1}`);
  await client.db.delete(adHocPutAways).where(sql`${adHocPutAways.brand} IN ('KOA', 'IMPORT') AND ${adHocPutAways.actorId} = ${actorId}`);
  await client.db.delete(shelves).where(sql`${shelves.code} IN (${shelfA}, ${shelfB})`);
  await client.db.delete(subInventories).where(sql`${subInventories.secondaryInventoryName} = ${`${run}-SUB`}`);
  await client.db.delete(parts).where(sql`${parts.partNo} = ${pn1}`);
  await client.db.delete(users).where(eq(users.id, actorId));
  await client.sql.end();
});

function row(overrides: Partial<AdHocImportRowInput> = {}): AdHocImportRowInput {
  return {
    rowNumber: 2,
    shelfCode: shelfA,
    wclItemNo: `${run}-W1`,
    qty: 10,
    lotCode: null,
    dateCode: "2650",
    coo: "JP",
    cow: null,
    subInventoryCode: `${run}-SUB`,
    ...overrides,
  };
}

test("a valid file imports as batch semantics: lots + audit row + batch-id ledger", async () => {
  const res = await importAdHocPutAwayRows(
    client.db,
    [
      row({ rowNumber: 2, qty: 10 }),
      row({ rowNumber: 3, qty: 5, dateCode: "2650" }), // same key → same lot
      row({ rowNumber: 4, qty: 3, dateCode: "2603", lotCode: "L9", shelfCode: shelfB }),
    ],
    { actorId }
  );
  assert.equal(res.rejected.length, 0);
  assert.equal(res.importedRows, 3);
  assert.equal(res.importedQty, 18);
  assert.equal(res.batches, 2); // two (shelf, sub) groups
  assert.equal(res.batchIds.length, 2);

  const lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1}`);
  assert.equal(lots.length, 2);
  const shelfALot = lots.find((l) => l.shelfCode === shelfA)!;
  assert.equal(shelfALot.totalQty, 15);
  assert.equal(shelfALot.wclItemNo, `${run}-W1`);
  const shelfBLot = lots.find((l) => l.shelfCode === shelfB)!;
  assert.equal(shelfBLot.totalQty, 3);
  assert.equal(shelfBLot.dateCode, "2603");

  const audits = await client.db.select().from(adHocPutAways).where(eq(adHocPutAways.actorId, actorId));
  assert.equal(audits.length, 2);
  assert.ok(audits.every((a) => a.brand === "KOA"));
  assert.ok(res.batchIds.includes(audits[0].id));

  // Ledger rows keyed to the batch id (replay dedup compatible)
  for (const batchId of res.batchIds) {
    assert.equal(await replayedLedgerCount(client.db, batchId), audits.find((a) => a.id === batchId)!.itemCount);
  }
});

test("date-code classify: MMYY → 15th-anchor YYWW, YYWW kept, empty → NULL, garbage rejects the row", async () => {
  const res = await importAdHocPutAwayRows(
    client.db,
    [
      row({ rowNumber: 2, dateCode: "0425", qty: 1 }), // MMYY → 2516 (2026 reference map)
      row({ rowNumber: 3, dateCode: "2516", qty: 1 }), // YYWW kept
      row({ rowNumber: 4, dateCode: null, qty: 1 }), // empty → NULL
      row({ rowNumber: 5, dateCode: "1111", qty: 1 }), // unparseable → reject
      row({ rowNumber: 6, dateCode: "abc", qty: 1 }), // non-4-digit → reject
    ],
    { actorId }
  );
  assert.equal(res.importedRows, 3);
  assert.deepEqual(
    res.rejected.map((r) => [r.rowNumber, r.reason.split(":")[0]]),
    [
      [5, "invalid_date_code"],
      [6, "invalid_date_code"],
    ]
  );
  assert.equal(res.rejected[0].reason, "invalid_date_code:1111");

  const lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1}`);
  const dcs = new Set(lots.map((l) => l.dateCode));
  assert.ok(dcs.has("2516")); // 0425 converted to the same week → merged lot
  assert.ok(dcs.has(null));
  assert.ok(!dcs.has("0425"));
  assert.ok(!dcs.has("1111"));
});

test("per-row rejects: unknown part / bad qty / unknown shelf / unknown sub — valid rows still import", async () => {
  const res = await importAdHocPutAwayRows(
    client.db,
    [
      row({ rowNumber: 2, wclItemNo: "NOPE-404", qty: 5 }),
      row({ rowNumber: 3, qty: 0 }),
      row({ rowNumber: 4, qty: -3 }),
      row({ rowNumber: 5, shelfCode: "NOPE-SHELF" }),
      row({ rowNumber: 6, subInventoryCode: "NOPE-SUB" }),
      row({ rowNumber: 7, qty: 9 }), // valid
    ],
    { actorId }
  );
  assert.equal(res.importedRows, 1);
  assert.equal(res.importedQty, 9);
  assert.deepEqual(
    res.rejected.map((r) => [r.rowNumber, r.reason.split(":")[0]]),
    [
      [2, "part_not_found"],
      [3, "invalid_qty"],
      [4, "invalid_qty"],
      [5, "shelf_not_found"],
      [6, "sub_inventory_not_found"],
    ]
  );
});

test("deleting an imported batch removes its stock (same ledger key as replay)", async () => {
  const res = await importAdHocPutAwayRows(client.db, [row({ rowNumber: 2, qty: 42, dateCode: "2604" })], { actorId });
  assert.equal(res.batches, 1);
  const batchId = res.batchIds[0];
  const lots = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1} AND ${inventoryLots.dateCode} = '2604'`);
  assert.equal(lots.length, 1);
  assert.equal(lots[0].totalQty, 42);

  await deleteAdHocPutAwayBatch(client.db, { id: batchId, actorId });
  const after = await client.db.select().from(inventoryLots).where(sql`${inventoryLots.partNo} = ${pn1} AND ${inventoryLots.dateCode} = '2604'`);
  assert.equal(after.length, 0);
  const audit = await client.db.select().from(adHocPutAways).where(eq(adHocPutAways.id, batchId));
  assert.equal(audit.length, 0);
});
