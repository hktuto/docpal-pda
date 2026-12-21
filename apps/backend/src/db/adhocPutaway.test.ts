import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { commitAdHocPutAway, listAdHocPutAwayLocations, lookupAdHocPutAwayPart, exportAdHocPutAways } from "./adhocPutaway.js";
import { inventoryLots } from "./schema/inventory.js";
import { inventoryTransactions } from "./schema/audit.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { shelves, parts, subInventories } from "./schema/master.js";
import { and, eq } from "drizzle-orm";

// Ad-hoc put-away tests (spec 2026-10-07-ad-hoc-put-away-design.md).

const TEST_BRAND = "TEST";
const TEST_SHELF_CODE = "A-01-01";
const TEST_PART_NO = "PART-TEST-001";
const TEST_ORG_ID = 2;
const TEST_SUB_INVENTORY = "MAIN";
// NCC-style part for the drawing-code fallback case: the numeric drawing code
// (what the PDA sends as partNo) exists only in wcl_part_drawno, not in parts.
const NCC_DRAWING_CODE = "8842112";
const NCC_MASTER_PART_NO = "EMVY-TEST-500ARA";
const NCC_MASTER_WCL_ITEM_NO = "NCC+EMVY-TEST-500ARA";

test("ad-hoc put-away", async () => {
  let client: TestDb;
  let db: TestDb["db"];

  before(async () => {
    client = await setupTestDb();
    db = client.db;
  });

  beforeEach(async () => {
    await reseed(client);

    // Clean up any existing test data
    await db.delete(inventoryTransactions).where(
      eq(inventoryTransactions.referenceType, "ad_hoc_put_away")
    );
    await db.delete(adHocPutAways);
    await db.delete(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));

    // Ensure test shelf exists
    await db.insert(shelves).values({
      id: "shelf-test-001",
      code: TEST_SHELF_CODE,
      zone: "TEST",
    }).onConflictDoNothing();

    // Ensure test part exists (parts.brand is required in seed)
    await db.insert(parts).values({
      id: "part-test-001",
      brand: "TEST",
      partNo: TEST_PART_NO,
      wclItemNo: "WCL-TEST-001",
      description: "Test part",
    }).onConflictDoNothing();

    // Ensure test sub-inventory exists
    await db.insert(subInventories).values({
      id: "org-test-001",
      orgId: TEST_ORG_ID,
      secondaryInventoryName: TEST_SUB_INVENTORY,
    }).onConflictDoNothing();
  });

  afterEach(async () => {
    // Clean up test data
    await db.delete(inventoryTransactions).where(
      eq(inventoryTransactions.referenceType, "ad_hoc_put_away")
    );
    await db.delete(adHocPutAways);
    await db.delete(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
    await db.delete(inventoryLots).where(eq(inventoryLots.partNo, NCC_MASTER_PART_NO));
  });

  async function actorId(): Promise<string> {
    const user = await db.execute<{ id: string }>(sql`SELECT id FROM users WHERE username = 'operator'`);
    return Array.from(user)[0]?.id ?? "test-actor";
  }

  await test("commits a single item: creates lot + ledger + audit row", async () => {
    const result = await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [{
        partNo: TEST_PART_NO,
        wclItemNo: "WCL-TEST-001",
        qty: 100,
        dateCode: "2640",
        lotCode: "LOT-A",
        coo: "CN",
        cow: "CN",
        serialNo: null,
        orgId: TEST_ORG_ID,
        subInventoryCode: TEST_SUB_INVENTORY,
      }],
      actorId: await actorId(),
    });

    assert.equal(result.itemCount, 1);
    assert.equal(result.totalQty, 100);
    assert.equal(result.shelfCode, TEST_SHELF_CODE);

    // Check lot was created
    const lots = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
    assert.equal(lots.length, 1);
    assert.equal(lots[0].totalQty, 100);
    assert.equal(lots[0].shelfCode, TEST_SHELF_CODE);
    // canonical YYWW stored from the label-format scan input ("2640" → "4026";
    // spec 2026-10-22-datecode-format-config-design.md)
    assert.equal(lots[0].dateCode, "4026");

    // Check ledger row was created
    const txns = await db.select().from(inventoryTransactions).where(
      eq(inventoryTransactions.referenceType, "ad_hoc_put_away")
    );
    assert.equal(txns.length, 1);
    assert.equal(txns[0].qtyDelta, 100);
    assert.equal(txns[0].txnType, "ADJUST");

    // Check audit row was created
    const audits = await db.select().from(adHocPutAways).where(eq(adHocPutAways.id, result.id));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].itemCount, 1);
    assert.equal(audits[0].totalQty, 100);
  });

  await test("export excludes items whose stock no longer exists (owner 2026-12-18)", async () => {
    // Two items on the same shelf; the export is the inventory re-import
    // source, so a deleted lot's row must disappear (re-import must not
    // resurrect deleted stock).
    const result = await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [
        { partNo: TEST_PART_NO, wclItemNo: "WCL-TEST-001", qty: 100, dateCode: "2640", lotCode: "LOT-A", coo: "CN", cow: "CN", serialNo: null, orgId: TEST_ORG_ID, subInventoryCode: TEST_SUB_INVENTORY },
        { partNo: TEST_PART_NO, wclItemNo: "WCL-TEST-001", qty: 50, dateCode: "2641", lotCode: "LOT-B", coo: "CN", cow: "CN", serialNo: null, orgId: TEST_ORG_ID, subInventoryCode: TEST_SUB_INVENTORY },
      ],
      actorId: await actorId(),
    });
    assert.equal(result.itemCount, 2);

    // Both rows present while both lots exist.
    let rows = await exportAdHocPutAways(db, { shelfCode: TEST_SHELF_CODE });
    assert.equal(rows.length, 2);

    // Delete LOT-A's lot only (as admin stock-search delete-stock does;
    // the production flow detaches the old ledger rows first).
    await db.delete(inventoryTransactions).where(eq(inventoryTransactions.referenceType, "ad_hoc_put_away"));
    await db.delete(inventoryLots).where(and(
      eq(inventoryLots.partNo, TEST_PART_NO),
      eq(inventoryLots.lotCode, "LOT-A"),
    ));
    const survivors = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
    assert.equal(survivors.length, 1);
    assert.equal(survivors[0].lotCode, "LOT-B");

    rows = await exportAdHocPutAways(db, { shelfCode: TEST_SHELF_CODE });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].lotCode, "LOT-B");
    assert.equal(rows[0].qty, 50);

    // Delete the last lot too → export empty.
    await db.delete(inventoryLots);
    rows = await exportAdHocPutAways(db, { shelfCode: TEST_SHELF_CODE });
    assert.equal(rows.length, 0);
  });

  await test("merges items with same part+shelf+batch into one lot", async () => {
    const result = await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [
        {
          partNo: TEST_PART_NO,
          wclItemNo: "WCL-TEST-001",
          qty: 50,
          dateCode: "2640",
          lotCode: "LOT-A",
          coo: "CN",
          cow: "CN",
          serialNo: null,
          orgId: TEST_ORG_ID,
          subInventoryCode: TEST_SUB_INVENTORY,
        },
        {
          partNo: TEST_PART_NO,
          wclItemNo: "WCL-TEST-001",
          qty: 30,
          dateCode: "2640",
          lotCode: "LOT-A",
          coo: "CN",
          cow: "CN",
          serialNo: null,
          orgId: TEST_ORG_ID,
          subInventoryCode: TEST_SUB_INVENTORY,
        },
      ],
      actorId: await actorId(),
    });

    assert.equal(result.itemCount, 2);
    assert.equal(result.totalQty, 80);

    // Should be one lot with combined qty
    const lots = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
    assert.equal(lots.length, 1);
    assert.equal(lots[0].totalQty, 80);
  });

  await test("creates separate lots for different batch attributes", async () => {
    const result = await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [
        {
          partNo: TEST_PART_NO,
          wclItemNo: "WCL-TEST-001",
          qty: 50,
          dateCode: "2640",
          lotCode: "LOT-A",
          coo: "CN",
          cow: "CN",
          serialNo: null,
          orgId: TEST_ORG_ID,
          subInventoryCode: TEST_SUB_INVENTORY,
        },
        {
          partNo: TEST_PART_NO,
          wclItemNo: "WCL-TEST-001",
          qty: 30,
          dateCode: "2641",
          lotCode: "LOT-B",
          coo: "CN",
          cow: "CN",
          serialNo: null,
          orgId: TEST_ORG_ID,
          subInventoryCode: TEST_SUB_INVENTORY,
        },
      ],
      actorId: await actorId(),
    });

    assert.equal(result.itemCount, 2);

    // Should be two lots
    const lots = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
    assert.equal(lots.length, 2);
  });

  await test("master wcl_item_no overrides a wrong client-derived value", async () => {
    // Client-side single-brand derivation (<brand>/<mpn>) is wrong for brands
    // whose wcl key has a different shape (TE-AMP(<pn>) / TE+<pn>) — the
    // master is authoritative once the part matches.
    const result = await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [{
        partNo: TEST_PART_NO,
        wclItemNo: "TEST/WRONG-DERIVED",
        qty: 10,
        dateCode: null,
        lotCode: null,
        coo: null,
        cow: null,
        serialNo: null,
        orgId: TEST_ORG_ID,
        subInventoryCode: TEST_SUB_INVENTORY,
      }],
      actorId: await actorId(),
    });

    assert.equal(result.itemCount, 1);
    const lots = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, TEST_PART_NO));
    assert.equal(lots.length, 1);
    assert.equal(lots[0].wclItemNo, "WCL-TEST-001");
  });

  await test("part lookup resolves canonical master keys", async () => {
    assert.deepEqual(await lookupAdHocPutAwayPart(db, TEST_PART_NO), {
      partNo: TEST_PART_NO,
      wclItemNo: "WCL-TEST-001",
      brand: "TEST",
    });
    // matched via the wcl_item_no key too (space/case-insensitive)
    assert.deepEqual(await lookupAdHocPutAwayPart(db, " wcl-test-001 "), {
      partNo: TEST_PART_NO,
      wclItemNo: "WCL-TEST-001",
      brand: "TEST",
    });
    assert.equal(await lookupAdHocPutAwayPart(db, "NOPE-UNKNOWN"), null);
  });

  await test("commit resolves a normalized wcl_item_no key", async () => {
    const result = await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [{
        partNo: " wcl-test-001 ",
        wclItemNo: null,
        qty: 10,
        dateCode: null,
        lotCode: null,
        coo: null,
        cow: null,
        serialNo: null,
        orgId: TEST_ORG_ID,
        subInventoryCode: TEST_SUB_INVENTORY,
      }],
      actorId: await actorId(),
    });

    assert.equal(result.itemCount, 1);
    const audits = await db.select().from(adHocPutAways).where(eq(adHocPutAways.id, result.id));
    assert.deepEqual(audits[0].items[0], {
      partNo: TEST_PART_NO,
      wclItemNo: "WCL-TEST-001",
      qty: 10,
      dateCode: null,
      lotCode: null,
      coo: null,
      cow: null,
      serialNo: null,
    });
  });

  await test("NCC drawing-code item matches via its resolved wcl_item_no key", async () => {
    // NCC labels carry the numeric drawing code as the identity (PDA sends it
    // as partNo) while wclItemNo is already resolved client-side via
    // wcl_part_drawno. The drawing code itself does not exist in parts, so the
    // commit must fall back to the wcl_item_no key to find the master row and
    // backfill the canonical keys (remote SH 2026-12-18).
    await db.insert(parts).values({
      id: "part-test-ncc-001",
      brand: "NCC",
      partNo: NCC_MASTER_PART_NO,
      wclItemNo: NCC_MASTER_WCL_ITEM_NO,
      description: "NCC test part",
    }).onConflictDoNothing();

    const result = await commitAdHocPutAway(db, {
      brand: "NCC",
      shelfCode: TEST_SHELF_CODE,
      items: [{
        partNo: NCC_DRAWING_CODE,
        wclItemNo: NCC_MASTER_WCL_ITEM_NO,
        qty: 25,
        dateCode: null,
        lotCode: "LOT-NCC",
        coo: "JP",
        cow: null,
        serialNo: null,
        orgId: TEST_ORG_ID,
        subInventoryCode: TEST_SUB_INVENTORY,
      }],
      actorId: await actorId(),
    });

    assert.equal(result.itemCount, 1);
    assert.equal(result.totalQty, 25);
    // Lot lands under the canonical master part_no, not the drawing code
    const lots = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, NCC_MASTER_PART_NO));
    assert.equal(lots.length, 1);
    assert.equal(lots[0].totalQty, 25);
    assert.equal(lots[0].wclItemNo, NCC_MASTER_WCL_ITEM_NO);
    assert.equal(lots[0].lotCode, "LOT-NCC");
    assert.equal(lots[0].shelfCode, TEST_SHELF_CODE);
    // Audit snapshot also carries the backfilled canonical keys
    const audits = await db.select().from(adHocPutAways).where(eq(adHocPutAways.id, result.id));
    assert.equal(audits[0].items[0].partNo, NCC_MASTER_PART_NO);
    assert.equal(audits[0].items[0].wclItemNo, NCC_MASTER_WCL_ITEM_NO);
  });

  await test("NCC drawing-code item with no matching key still throws part_not_found", async () => {
    await assert.rejects(
      commitAdHocPutAway(db, {
        brand: "NCC",
        shelfCode: TEST_SHELF_CODE,
        items: [{
          partNo: "9999999",
          wclItemNo: "NCC+NO-SUCH-PART",
          qty: 5,
          dateCode: null,
          lotCode: null,
          coo: null,
          cow: null,
          serialNo: null,
          orgId: TEST_ORG_ID,
          subInventoryCode: TEST_SUB_INVENTORY,
        }],
        actorId: await actorId(),
      }),
      { message: /part_not_found:9999999/ }
    );
  });

  await test("throws on unknown part", async () => {
    await assert.rejects(
      commitAdHocPutAway(db, {
        brand: TEST_BRAND,
        shelfCode: TEST_SHELF_CODE,
        items: [{
          partNo: "NONEXISTENT-PART",
          wclItemNo: null,
          qty: 10,
          dateCode: null,
          lotCode: null,
          coo: null,
          cow: null,
          serialNo: null,
          orgId: TEST_ORG_ID,
          subInventoryCode: TEST_SUB_INVENTORY,
        }],
        actorId: await actorId(),
      }),
      { message: /part_not_found:NONEXISTENT-PART/ }
    );
  });

  await test("wcl-first part matching + part_ambiguous flag (owner 2026-12-21)", async () => {
    // parts.part_no is NOT unique: the same MPN sits under two WCL keys.
    const SHARED_PART_NO = "SHARED-PART-001";
    await db.insert(parts).values([
      {
        id: "part-test-shared-a",
        brand: TEST_BRAND,
        partNo: SHARED_PART_NO,
        wclItemNo: "WCL-SHARED-A",
        description: "Shared part sibling A",
      },
      {
        id: "part-test-shared-b",
        brand: TEST_BRAND,
        partNo: SHARED_PART_NO,
        wclItemNo: "WCL-SHARED-B",
        description: "Shared part sibling B",
      },
    ]).onConflictDoNothing();
    const item = (wclItemNo: string | null, partNo = SHARED_PART_NO) => ({
      partNo,
      wclItemNo,
      qty: 5,
      dateCode: null,
      lotCode: null,
      coo: null,
      cow: null,
      serialNo: null,
      orgId: TEST_ORG_ID,
      subInventoryCode: TEST_SUB_INVENTORY,
    });

    // ① scan carries the wcl key → must match THAT wcl row. The old
    // part_no-first normalizedMap let the later sibling overwrite the
    // shared part_no entry, backfilling the WRONG wcl_item_no.
    const result = await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [item("WCL-SHARED-A")],
      actorId: await actorId(),
    });
    const lots = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, SHARED_PART_NO));
    assert.equal(lots.length, 1);
    assert.equal(lots[0].wclItemNo, "WCL-SHARED-A");
    const audits = await db.select().from(adHocPutAways).where(eq(adHocPutAways.id, result.id));
    assert.equal(audits[0].items[0].wclItemNo, "WCL-SHARED-A");
    assert.equal(audits[0].items[0].partNo, SHARED_PART_NO);

    // ② bare part_no that hits BOTH siblings → part_ambiguous flag (with
    // the candidate wcl keys), nothing commits.
    await assert.rejects(
      commitAdHocPutAway(db, {
        brand: TEST_BRAND,
        shelfCode: TEST_SHELF_CODE,
        items: [item(null)],
        actorId: await actorId(),
      }),
      (err: Error) => {
        assert.match(err.message, /part_ambiguous:SHARED-PART-001/);
        assert.match(err.message, /WCL-SHARED-A/);
        assert.match(err.message, /WCL-SHARED-B/);
        return true;
      }
    );
    const lotsAfterReject = await db.select().from(inventoryLots).where(eq(inventoryLots.partNo, SHARED_PART_NO));
    assert.equal(lotsAfterReject.length, 1); // only ①'s lot — the flagged commit wrote nothing
    const auditsAfterReject = await db.select().from(adHocPutAways);
    assert.equal(auditsAfterReject.length, 1); // only ①'s audit row

    // ③ bare part_no that is unique → the part_no fallback still commits.
    await db.insert(parts).values({
      id: "part-test-unique-fallback",
      brand: TEST_BRAND,
      partNo: "UNIQUE-FALLBACK-001",
      wclItemNo: "WCL-UNIQUE-FALLBACK",
      description: "Unique fallback part",
    }).onConflictDoNothing();
    await commitAdHocPutAway(db, {
      brand: TEST_BRAND,
      shelfCode: TEST_SHELF_CODE,
      items: [item(null, "UNIQUE-FALLBACK-001")],
      actorId: await actorId(),
    });
    const fallbackLots = await db
      .select()
      .from(inventoryLots)
      .where(eq(inventoryLots.partNo, "UNIQUE-FALLBACK-001"));
    assert.equal(fallbackLots.length, 1);
    // Backfilled from the master: the lot carries the canonical wcl key.
    assert.equal(fallbackLots[0].wclItemNo, "WCL-UNIQUE-FALLBACK");
  });

  await test("throws on unknown shelf", async () => {
    await assert.rejects(
      commitAdHocPutAway(db, {
        brand: TEST_BRAND,
        shelfCode: "NONEXISTENT-SHELF",
        items: [{
          partNo: TEST_PART_NO,
          wclItemNo: null,
          qty: 10,
          dateCode: null,
          lotCode: null,
          coo: null,
          cow: null,
          serialNo: null,
          orgId: TEST_ORG_ID,
          subInventoryCode: TEST_SUB_INVENTORY,
        }],
        actorId: await actorId(),
      }),
      { message: /shelf_not_found:NONEXISTENT-SHELF/ }
    );
  });

  await test("lists valid locations from org_info", async () => {
    const result = await listAdHocPutAwayLocations(db);
    assert.ok(result.locations.length > 0);
    assert.ok("orgId" in result.locations[0]);
    assert.ok("subInventoryCode" in result.locations[0]);
    assert.ok("label" in result.locations[0]);
    assert.equal(result.defaultLocation, null);
  });

  await test("ADHOC_PUTAWAY_DEFAULT_SUB pre-selects the location", async () => {
    // "orgId:code" — unambiguous form.
    process.env.ADHOC_PUTAWAY_DEFAULT_SUB = `${TEST_ORG_ID}:${TEST_SUB_INVENTORY}`;
    try {
      const result = await listAdHocPutAwayLocations(db);
      assert.deepEqual(result.defaultLocation, { orgId: TEST_ORG_ID, subInventoryCode: TEST_SUB_INVENTORY });
    } finally {
      delete process.env.ADHOC_PUTAWAY_DEFAULT_SUB;
    }
  });

  await test("ADHOC_PUTAWAY_DEFAULT_SUB bare code + invalid values", async () => {
    // Bare code matches the single seeded pair.
    process.env.ADHOC_PUTAWAY_DEFAULT_SUB = TEST_SUB_INVENTORY;
    let result = await listAdHocPutAwayLocations(db);
    assert.deepEqual(result.defaultLocation, { orgId: TEST_ORG_ID, subInventoryCode: TEST_SUB_INVENTORY });
    delete process.env.ADHOC_PUTAWAY_DEFAULT_SUB;

    // Unknown code / bad orgId → null (never an uncommitable pair).
    process.env.ADHOC_PUTAWAY_DEFAULT_SUB = "NO-SUCH-SUB";
    result = await listAdHocPutAwayLocations(db);
    assert.equal(result.defaultLocation, null);
    delete process.env.ADHOC_PUTAWAY_DEFAULT_SUB;

    process.env.ADHOC_PUTAWAY_DEFAULT_SUB = "x:MAIN";
    result = await listAdHocPutAwayLocations(db);
    assert.equal(result.defaultLocation, null);
    delete process.env.ADHOC_PUTAWAY_DEFAULT_SUB;
  });
});
