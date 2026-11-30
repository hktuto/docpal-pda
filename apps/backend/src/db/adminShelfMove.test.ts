import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sql, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { moveLotShelf } from "./adminShelfMove.js";
import { commitShelfExchange } from "./shelfExchange.js";
import { inventoryLots } from "./schema/inventory.js";
import { inventoryTransactions } from "./schema/audit.js";
import { shelfExchanges } from "./schema/shelfExchange.js";
import { allocations } from "./schema/allocation.js";
import { shelves, parts, subInventories, users } from "./schema/master.js";
import { receivingInvoiceItems } from "./schema/receiving.js";

// Admin stock-search shelf move tests: whole-lot move (incl. allocated qty,
// merge into an existing same-identity lot) + split via commitShelfExchange.

const SOURCE_SHELF = "SM-A-01";
const TARGET_SHELF = "SM-B-01";
const TEST_PART_NO = "PART-SM-001";
const TEST_WCL_ITEM_NO = "WCL-SM-001";
const TEST_ORG_ID = 2;
const TEST_SUB_INVENTORY = "MAIN";
let ACTOR = "test-actor";

let client: TestDb;
let db: TestDb["db"];

async function insertLot(opts: {
  id: string;
  shelfCode: string;
  qty: number;
  allocatedQty?: number;
}): Promise<void> {
  await db.insert(inventoryLots).values({
    id: opts.id,
    partNo: TEST_PART_NO,
    wclItemNo: TEST_WCL_ITEM_NO,
    dateCode: "4026",
    lotCode: "LOT-A",
    coo: "CN",
    cow: "CN",
    shelfCode: opts.shelfCode,
    orgId: TEST_ORG_ID,
    subInventoryCode: TEST_SUB_INVENTORY,
    totalQty: opts.qty,
    allocatedQty: opts.allocatedQty ?? 0,
  });
}

async function assertHttpError(p: Promise<unknown>, status: number, message: string): Promise<void> {
  try {
    await p;
    assert.fail(`expected HTTPException ${status} ${message}`);
  } catch (err) {
    assert.ok(err instanceof HTTPException, `expected HTTPException, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.message, message);
  }
}

before(async () => {
  client = await setupTestDb();
  db = client.db;
  const user = await db.select().from(users).limit(1);
  if (user[0]) ACTOR = user[0].id;
});

beforeEach(async () => {
  await reseed(client);
  await db.delete(inventoryTransactions).where(eq(inventoryTransactions.referenceType, "shelf_exchange"));
  await db.delete(shelfExchanges);
  await db.delete(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
  for (const code of [SOURCE_SHELF, TARGET_SHELF]) {
    await db.insert(shelves).values({ id: `shelf-${code}`, code, zone: "SM" }).onConflictDoNothing();
  }
  await db.insert(parts).values({
    id: "part-sm-001",
    brand: "TEST",
    partNo: TEST_PART_NO,
    wclItemNo: TEST_WCL_ITEM_NO,
    description: "Admin shelf move test part",
  }).onConflictDoNothing();
  await db.insert(subInventories).values({
    id: "org-sm-001",
    orgId: TEST_ORG_ID,
    secondaryInventoryName: TEST_SUB_INVENTORY,
  }).onConflictDoNothing();
});

afterEach(async () => {
  await db.delete(inventoryTransactions).where(eq(inventoryTransactions.referenceType, "shelf_exchange"));
  await db.delete(shelfExchanges);
  await db.delete(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
});

test("moveLotShelf — same-id shelf update keeps the lot id, allocated qty and a ledger trail", async () => {
  await insertLot({ id: "lot-sm-1", shelfCode: SOURCE_SHELF, qty: 100, allocatedQty: 30 });
  const res = await moveLotShelf(db, { lotId: "lot-sm-1", targetShelfCode: TARGET_SHELF, actorId: ACTOR });
  assert.equal(res.merged, false);
  assert.equal(res.targetLotId, "lot-sm-1");
  const lot = (await db.select().from(inventoryLots).where(eq(inventoryLots.id, "lot-sm-1")))[0];
  assert.equal(lot.shelfCode, TARGET_SHELF);
  assert.equal(lot.totalQty, 100);
  assert.equal(lot.allocatedQty, 30);
  const ledger = await db
    .select()
    .from(inventoryTransactions)
    .where(eq(inventoryTransactions.referenceId, ""));
  void ledger; // referenceId checked below via the exchange id instead
  const exchanges = await db.select().from(shelfExchanges);
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0].sourceShelfCode, SOURCE_SHELF);
  assert.equal(exchanges[0].targetShelfCode, TARGET_SHELF);
  assert.equal(exchanges[0].qty, 100);
  const moves = await db
    .select()
    .from(inventoryTransactions)
    .where(eq(inventoryTransactions.referenceId, exchanges[0].id));
  assert.equal(moves.length, 2);
  assert.deepEqual(moves.map((m) => m.qtyDelta).sort(), [-100, 100]);
});

test("moveLotShelf — merges into an existing same-identity lot on the target shelf", async () => {
  await insertLot({ id: "lot-sm-src", shelfCode: SOURCE_SHELF, qty: 50, allocatedQty: 20 });
  await insertLot({ id: "lot-sm-dst", shelfCode: TARGET_SHELF, qty: 70, allocatedQty: 10 });
  // A receiving-origin row on each side with the same item → qty folds.
  const item = (
    await db.select().from(receivingInvoiceItems).limit(1)
  )[0];
  let withSources = false;
  if (item) {
    await db.execute(sql`
      INSERT INTO inventory_lot_sources (id, inventory_lot_id, receiving_invoice_item_id, qty)
      VALUES ('sm-src-1', 'lot-sm-src', ${item.id}, 50), ('sm-dst-1', 'lot-sm-dst', ${item.id}, 70)
      ON CONFLICT DO NOTHING`);
    withSources = true;
  }
  // An allocation pinned to the source lot must remap onto the survivor.
  const pickItem = (await db.select().from(sql`picking_items`).limit(1).catch(() => [])) as unknown[];
  void pickItem;
  const allocItem = await db.execute<{ id: string }>(sql`SELECT id FROM picking_items LIMIT 1`);
  const pickItemId = Array.from(allocItem as Iterable<{ id: string }>)[0]?.id;
  if (pickItemId) {
    await db.execute(sql`
      INSERT INTO allocations (id, picking_item_id, inventory_lot_id, qty)
      VALUES ('alloc-sm-1', ${pickItemId}, 'lot-sm-src', 20)
      ON CONFLICT DO NOTHING`);
  }
  const res = await moveLotShelf(db, { lotId: "lot-sm-src", targetShelfCode: TARGET_SHELF, actorId: ACTOR });
  assert.equal(res.merged, true);
  const survivor = (await db.select().from(inventoryLots).where(eq(inventoryLots.id, "lot-sm-dst")))[0];
  assert.equal(survivor.totalQty, 120);
  assert.equal(survivor.allocatedQty, 30);
  const gone = await db.select().from(inventoryLots).where(eq(inventoryLots.id, "lot-sm-src"));
  assert.equal(gone.length, 0);
  const remapped = await db.select().from(allocations).where(eq(allocations.inventoryLotId, "lot-sm-dst"));
  if (pickItemId) {
    assert.equal(remapped.filter((a) => a.id === "alloc-sm-1").length, 1);
  }
  if (withSources) {
    const sources = await db.execute<{ qty: number }>(
      sql`SELECT qty FROM inventory_lot_sources WHERE inventory_lot_id = 'lot-sm-dst'`
    );
    assert.equal(Array.from(sources)[0]?.qty, 120);
  }
});

test("moveLotShelf — rejects same shelf / unknown shelf / unknown lot", async () => {
  await insertLot({ id: "lot-sm-2", shelfCode: SOURCE_SHELF, qty: 10 });
  await assertHttpError(
    moveLotShelf(db, { lotId: "lot-sm-2", targetShelfCode: SOURCE_SHELF, actorId: ACTOR }),
    400,
    "same_shelf"
  );
  await assertHttpError(
    moveLotShelf(db, { lotId: "lot-sm-2", targetShelfCode: "SM-NOPE", actorId: ACTOR }),
    404,
    "shelf_not_found"
  );
  await assertHttpError(
    moveLotShelf(db, { lotId: "lot-sm-nope", targetShelfCode: TARGET_SHELF, actorId: ACTOR }),
    404,
    "inventory_lot_not_found"
  );
});

test("split-shelf via commitShelfExchange — partial unallocated qty only", async () => {
  await insertLot({ id: "lot-sm-3", shelfCode: SOURCE_SHELF, qty: 100, allocatedQty: 40 });
  await assertHttpError(
    commitShelfExchange(db, {
      sourceShelfCode: SOURCE_SHELF,
      targetShelfCode: TARGET_SHELF,
      lotId: "lot-sm-3",
      qty: 61,
      actorId: ACTOR,
    }),
    409,
    "insufficient_available_qty"
  );
  const res = await commitShelfExchange(db, {
    sourceShelfCode: SOURCE_SHELF,
    targetShelfCode: TARGET_SHELF,
    lotId: "lot-sm-3",
    qty: 60,
    actorId: ACTOR,
  });
  assert.equal(res.sourceRemaining, 40);
  assert.equal(res.targetTotal, 60);
  const src = (await db.select().from(inventoryLots).where(eq(inventoryLots.id, "lot-sm-3")))[0];
  assert.equal(src.totalQty, 40);
  assert.equal(src.allocatedQty, 40);
});
