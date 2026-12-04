import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryAll, queryGet, queryRun } from "./query.js";
import { searchStock, stockSearchOptions, stockSearchSummary } from "./stocksearch.js";
import { _resetFlowConfigForTests, _setOutdatedStockYearsForTests } from "../config.js";

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

// --- business-key lookups (never hardcode seed UUIDs) ------------------------

async function partIdOf(partNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM parts WHERE part_no = ${partNo}`);
  return row!.id;
}

// --- lot-source setup -----------------------------------------------------------

// The seed creates no inventory_lot_sources (derived rows come from business
// logic), so tests that exercise the supplierCode filter link the two
// BOX-H-20260701-0001 lots to KOA order 100001's matching invoice items —
// mirroring a receive → put-away of that order. DAITO has no receiving
// orders at all, so nothing traces to it.
async function linkBoxLotsToKoaOrder(): Promise<void> {
  await queryRun(
    client.db,
    sql`INSERT INTO inventory_lot_sources (id, inventory_lot_id, receiving_invoice_item_id, qty, created_date, last_update_date)
        SELECT gen_random_uuid()::text, il.id, rii.id, il.total_qty, now(), now()
        FROM inventory_lots il
        JOIN receiving_invoice_items rii ON rii.part_no = il.part_no
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
        WHERE il.box_id = 'BOX-H-20260701-0001' AND ro.batch_no = '100001'`
  );
}

// --- no filters ---------------------------------------------------------------

test("no filters: returns the seeded lots and parts with onHandQty sums", async () => {
  await reseed(client);
  const { parts, lots: rawLots } = await searchStock(client.db, {});
  // lotId is the lot PK (surfaced for the admin lot-history drill-down);
  // strip it from the deep-equals below and assert its shape once.
  assert.ok(rawLots.every((l) => typeof l.lotId === "string" && l.lotId.length > 0));
  const lots = rawLots.map(({ lotId: _lotId, ...rest }) => rest);

  assert.equal(lots.length, 6);
  // ordered by part_no: ...181G, ...1002F, ...2202F, ...4702F, ...5602F, ...2212F
  const id181 = await partIdOf("RK73B1JTTD181G");
  const id1002 = await partIdOf("RK73H1JTTD1002F");
  const id2202 = await partIdOf("RK73H1JTTD2202F");
  const id4702 = await partIdOf("RK73H1JTTD4702F");
  const id5602 = await partIdOf("RK73H1JTTD5602F");
  const id2212 = await partIdOf("RK73H2ATTD2212F");

  assert.deepEqual(lots[0], {
    partNo: "RK73B1JTTD181G",
    wclItemNo: "RK73B1JTTD181G",
    description: "RES 180 OHM 5% 1/10W 0603",
    brand: "KOA",
    zone: "A",
    dateCode: "0426",
    dateCodeExact: null,
    lotCode: "L2604A",
    coo: "JP",
    cow: "JP",
    drawingNo: null,
    shelfCode: "A0102",
    shelfDisplayName: "A-0102",
    boxId: "BOX-H-20260701-0002",
    orgId: 2,
    subInventoryCode: "STORE1",
    officeCode: null,
    totalQty: 700,
    allocatedQty: 0,
    availableQty: 700,
  });
  assert.deepEqual(lots[1], {
    partNo: "RK73H1JTTD1002F",
    wclItemNo: "RK73H1JTTD1002F",
    description: "RES 10K OHM 1% 1/10W 0603",
    brand: "KOA",
    zone: "A",
    dateCode: "0326",
    dateCodeExact: null,
    lotCode: "L2603A",
    coo: "JP",
    cow: "JP",
    drawingNo: null,
    shelfCode: "A0101",
    shelfDisplayName: "A-0101",
    boxId: "BOX-H-20260701-0001",
    orgId: 2,
    subInventoryCode: "STORE1",
    officeCode: null,
    totalQty: 1000,
    allocatedQty: 0,
    availableQty: 1000,
  });
  assert.deepEqual(lots[2], {
    partNo: "RK73H1JTTD2202F",
    wclItemNo: "RK73H1JTTD2202F",
    description: "RES 22K OHM 1% 1/10W 0603",
    brand: "KOA",
    zone: "A",
    dateCode: "0326",
    dateCodeExact: null,
    lotCode: "L2603B",
    coo: "JP",
    cow: "JP",
    drawingNo: null,
    shelfCode: "A0101",
    shelfDisplayName: "A-0101",
    boxId: "BOX-H-20260701-0001",
    orgId: 2,
    subInventoryCode: "STORE1",
    officeCode: null,
    totalQty: 500,
    allocatedQty: 0,
    availableQty: 500,
  });
  assert.deepEqual(lots[3], {
    partNo: "RK73H1JTTD4702F",
    wclItemNo: "RK73H1JTTD4702F",
    description: "RES 47K OHM 1% 1/10W 0603",
    brand: "KOA",
    zone: "A",
    dateCode: "0426",
    dateCodeExact: null,
    lotCode: "L2604B",
    coo: "JP",
    cow: "JP",
    drawingNo: null,
    shelfCode: "A0102",
    shelfDisplayName: "A-0102",
    boxId: "BOX-H-20260701-0002",
    orgId: 2,
    subInventoryCode: "STORE1",
    officeCode: null,
    totalQty: 200,
    allocatedQty: 0,
    availableQty: 200,
  });
  assert.deepEqual(lots[4], {
    partNo: "RK73H1JTTD5602F",
    wclItemNo: "RK73H1JTTD5602F",
    description: null,
    brand: "KOA",
    zone: "A",
    dateCode: "0926",
    dateCodeExact: null,
    lotCode: "L2609A",
    coo: "JP",
    cow: "JP",
    drawingNo: null,
    shelfCode: "A0201",
    shelfDisplayName: "A-0201",
    boxId: "BOX-H-20260701-0003",
    orgId: 2,
    subInventoryCode: "STORE1",
    officeCode: null,
    totalQty: 1000,
    allocatedQty: 0,
    availableQty: 1000,
  });
  assert.deepEqual(lots[5], {
    partNo: "RK73H2ATTD2212F",
    wclItemNo: "RK73H2ATTD2212F",
    description: null,
    brand: "KOA",
    zone: "A",
    dateCode: "0926",
    dateCodeExact: null,
    lotCode: "L2609B",
    coo: "JP",
    cow: "JP",
    drawingNo: null,
    shelfCode: "A0201",
    shelfDisplayName: "A-0201",
    boxId: "BOX-H-20260701-0003",
    orgId: 2,
    subInventoryCode: "STORE1",
    officeCode: null,
    totalQty: 400,
    allocatedQty: 0,
    availableQty: 400,
  });

  assert.equal(parts.length, 6);
  assert.deepEqual(parts[0], {
    id: id181,
    partNo: "RK73B1JTTD181G",
    wclItemNo: "RK73B1JTTD181G",
    description: "RES 180 OHM 5% 1/10W 0603",
    onHandQty: 700,
  });
  assert.deepEqual(parts[1], {
    id: id1002,
    partNo: "RK73H1JTTD1002F",
    wclItemNo: "RK73H1JTTD1002F",
    description: "RES 10K OHM 1% 1/10W 0603",
    onHandQty: 1000,
  });
  assert.deepEqual(parts[2], {
    id: id2202,
    partNo: "RK73H1JTTD2202F",
    wclItemNo: "RK73H1JTTD2202F",
    description: "RES 22K OHM 1% 1/10W 0603",
    onHandQty: 500,
  });
  assert.deepEqual(parts[3], {
    id: id4702,
    partNo: "RK73H1JTTD4702F",
    wclItemNo: "RK73H1JTTD4702F",
    description: "RES 47K OHM 1% 1/10W 0603",
    onHandQty: 200,
  });
  assert.deepEqual(parts[4], {
    id: id5602,
    partNo: "RK73H1JTTD5602F",
    wclItemNo: "RK73H1JTTD5602F",
    description: null,
    onHandQty: 1000,
  });
  assert.deepEqual(parts[5], {
    id: id2212,
    partNo: "RK73H2ATTD2212F",
    wclItemNo: "RK73H2ATTD2212F",
    description: null,
    onHandQty: 400,
  });
});

// --- partNo filter --------------------------------------------------------------

test("partNo: case-insensitive substring, whitespace-normalized like scan matching", async () => {
  await reseed(client);

  // lowercase substring
  let r = await searchStock(client.db, { partNo: "rk73h1jttd1002" });
  assert.equal(r.lots.length, 1);
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].partNo, "RK73H1JTTD1002F");

  // shared substring matches all six stocked RK73 parts, order by part_no
  r = await searchStock(client.db, { partNo: "RK73" });
  assert.equal(r.lots.length, 6);
  assert.deepEqual(r.parts.map((p) => p.partNo), ["RK73B1JTTD181G", "RK73H1JTTD1002F", "RK73H1JTTD2202F", "RK73H1JTTD4702F", "RK73H1JTTD5602F", "RK73H2ATTD2212F"]);

  // whitespace in the query is stripped (normalizePartNo), so a spaced
  // fragment still matches the continuous part_no
  r = await searchStock(client.db, { partNo: " rk73h 1jttd2202 " });
  assert.equal(r.lots.length, 1);
  assert.equal(r.parts[0].partNo, "RK73H1JTTD2202F");
});

test("partNo: no match returns empty parts and lots", async () => {
  await reseed(client);
  const r = await searchStock(client.db, { partNo: "DOES-NOT-EXIST" });
  assert.deepEqual(r, { parts: [], lots: [], internalTransfers: [] });
});

test("partNo: also matches wcl_item_no (substring with '/', full match)", async () => {
  await reseed(client);
  // Give one part a distinct supplier-style wcl_item_no (lots follow to keep
  // the join), then search by a keyword no part_no contains.
  await queryRun(client.db, sql`UPDATE parts SET wcl_item_no = 'KOA/RK73H-22K' WHERE part_no = 'RK73H1JTTD2202F'`);
  await queryRun(client.db, sql`UPDATE inventory_lots SET wcl_item_no = 'KOA/RK73H-22K' WHERE part_no = 'RK73H1JTTD2202F'`);

  let r = await searchStock(client.db, { partNo: "koa/" });
  assert.equal(r.lots.length, 1);
  assert.equal(r.lots[0].partNo, "RK73H1JTTD2202F");
  assert.equal(r.lots[0].wclItemNo, "KOA/RK73H-22K");

  r = await searchStock(client.db, { partNo: "KOA/RK73H-22K" }); // full match
  assert.equal(r.lots.length, 1);
  assert.equal(r.parts.length, 1);

  // part_no matches still work identically
  r = await searchStock(client.db, { partNo: "RK73H1JTTD2202F" });
  assert.equal(r.lots.length, 1);
});

// --- drawingNo filter --------------------------------------------------------------

test("drawingNo: case-insensitive substring on inventory_lots.drawing_no, whitespace-normalized", async () => {
  await reseed(client);
  await queryRun(client.db, sql`UPDATE inventory_lots SET drawing_no = 'DWG-1002 rev A' WHERE part_no = 'RK73H1JTTD1002F'`);

  // lowercase substring
  let r = await searchStock(client.db, { drawingNo: "dwg-1002" });
  assert.equal(r.lots.length, 1);
  assert.equal(r.lots[0].partNo, "RK73H1JTTD1002F");
  assert.equal(r.lots[0].drawingNo, "DWG-1002 rev A");

  // whitespace in the query is stripped (normalizePartNo), so a spaced
  // fragment still matches the continuous drawing_no
  r = await searchStock(client.db, { drawingNo: " dwg-1002 rev a " });
  assert.equal(r.lots.length, 1);
  assert.equal(r.lots[0].partNo, "RK73H1JTTD1002F");

  // non-matching keyword → empty
  r = await searchStock(client.db, { drawingNo: "NO-SUCH-DRAWING" });
  assert.deepEqual(r, { parts: [], lots: [], internalTransfers: [] });
});

// --- paging / sorting (opt-in { rows, total } mode) --------------------------------

test("paging: LIMIT/OFFSET + total over the same filters; sort whitelist with default-order tiebreakers", async () => {
  await reseed(client);

  let p = await searchStock(client.db, {}, { page: 1, pageSize: 2 });
  assert.equal(p.total, 6);
  assert.equal(p.rows.length, 2);
  assert.deepEqual(p.rows.map((l) => l.partNo), ["RK73B1JTTD181G", "RK73H1JTTD1002F"]);

  p = await searchStock(client.db, {}, { page: 3, pageSize: 2 });
  assert.equal(p.rows.length, 2);

  // past the last page: no rows, total unchanged
  p = await searchStock(client.db, {}, { page: 4, pageSize: 2 });
  assert.equal(p.rows.length, 0);
  assert.equal(p.total, 6);

  // paged rows carry drawingNo (null in the seed)
  const one = await searchStock(client.db, {}, { page: 1, pageSize: 1 });
  assert.equal(one.rows[0].drawingNo, null);

  // sort desc by totalQty; the 1000-tie breaks by part_no (1002F before 5602F)
  p = await searchStock(client.db, {}, { page: 1, pageSize: 6, sort: "totalQty", dir: "desc" });
  assert.deepEqual(p.rows.map((l) => l.totalQty), [1000, 1000, 700, 500, 400, 200]);
  assert.deepEqual(p.rows.slice(0, 2).map((l) => l.partNo), ["RK73H1JTTD1002F", "RK73H1JTTD5602F"]);

  // unknown sort key falls back to the default part_no order
  p = await searchStock(client.db, {}, { page: 1, pageSize: 6, sort: "bogus" });
  assert.deepEqual(p.rows.map((l) => l.partNo), ["RK73B1JTTD181G", "RK73H1JTTD1002F", "RK73H1JTTD2202F", "RK73H1JTTD4702F", "RK73H1JTTD5602F", "RK73H2ATTD2212F"]);
});

// --- shelfCode filter -----------------------------------------------------------

test("shelfCode: any-of match", async () => {
  await reseed(client);

  let r = await searchStock(client.db, { shelfCode: ["A0101"] });
  assert.equal(r.lots.length, 2);
  assert.ok(r.lots.every((l) => l.shelfCode === "A0101"));
  assert.deepEqual(r.parts.map((p) => p.partNo), ["RK73H1JTTD1002F", "RK73H1JTTD2202F"]);
  assert.equal(r.parts[0].onHandQty, 1000);
  assert.equal(r.parts[1].onHandQty, 500);

  // multi-value: union of both shelves
  r = await searchStock(client.db, { shelfCode: ["A0101", "A0201"] });
  assert.equal(r.lots.length, 4);
  assert.ok(r.lots.every((l) => ["A0101", "A0201"].includes(l.shelfCode!)));

  // prefix is not a match — the filter is exact
  r = await searchStock(client.db, { shelfCode: ["A-01"] });
  assert.deepEqual(r, { parts: [], lots: [], internalTransfers: [] });

  // a seeded shelf with no stock
  r = await searchStock(client.db, { shelfCode: ["A0103"] });
  assert.deepEqual(r, { parts: [], lots: [], internalTransfers: [] });
});

// --- supplierCode filter --------------------------------------------------------

test("supplierCode: lot traces via lot sources to the receiving order's supplier", async () => {
  await reseed(client);
  await linkBoxLotsToKoaOrder();

  const r = await searchStock(client.db, { supplierCode: ["KOA"] });
  assert.equal(r.lots.length, 2);
  assert.deepEqual(r.parts.map((p) => p.partNo), ["RK73H1JTTD1002F", "RK73H1JTTD2202F"]);

  // DAITO has no receiving orders — no lots trace to it
  const empty = await searchStock(client.db, { supplierCode: ["DAITO"] });
  assert.deepEqual(empty, { parts: [], lots: [], internalTransfers: [] });
});

// --- combined filters -----------------------------------------------------------

test("combined: all provided filters must match (AND)", async () => {
  await reseed(client);
  await linkBoxLotsToKoaOrder();

  const r = await searchStock(client.db, { partNo: "1002", shelfCode: ["A0101"], supplierCode: ["KOA"] });
  assert.equal(r.lots.length, 1);
  assert.equal(r.lots[0].shelfCode, "A0101");
  assert.deepEqual(r.parts.map((p) => p.partNo), ["RK73H1JTTD1002F"]);
  assert.equal(r.parts[0].onHandQty, 1000);

  // same supplier, but the part is on a different shelf → empty
  const conflict = await searchStock(client.db, { partNo: "1002", shelfCode: ["A0102"], supplierCode: ["KOA"] });
  assert.deepEqual(conflict, { parts: [], lots: [], internalTransfers: [] });
});

// --- brand / zone / location filters ----------------------------------------------

test("brand: any-of match on the part's brand", async () => {
  await reseed(client);

  const r = await searchStock(client.db, { brand: ["KOA"] });
  assert.equal(r.lots.length, 6);
  assert.ok(r.lots.every((l) => l.brand === "KOA"));

  // multi-value: same result when adding a brand with no stock
  const multi = await searchStock(client.db, { brand: ["KOA", "DAITO"] });
  assert.equal(multi.lots.length, 6);

  // a seeded supplier/brand with no stocked parts
  const empty = await searchStock(client.db, { brand: ["DAITO"] });
  assert.deepEqual(empty, { parts: [], lots: [], internalTransfers: [] });
});

test("zone: any-of match on the shelf's zone", async () => {
  await reseed(client);

  const r = await searchStock(client.db, { zone: ["A"] });
  assert.equal(r.lots.length, 6);
  assert.ok(r.lots.every((l) => l.zone === "A"));

  // multi-value: adding an unstocked zone changes nothing
  const multi = await searchStock(client.db, { zone: ["A", "GZ"] });
  assert.equal(multi.lots.length, 6);

  // seeded zone with no stock
  const empty = await searchStock(client.db, { zone: ["GZ"] });
  assert.deepEqual(empty, { parts: [], lots: [], internalTransfers: [] });
});

test("orgId/subInventoryCode: any-of match on the lot's location pair", async () => {
  await reseed(client);

  let r = await searchStock(client.db, { orgId: [2] });
  assert.equal(r.lots.length, 6);
  assert.ok(r.lots.every((l) => l.orgId === 2));

  r = await searchStock(client.db, { subInventoryCode: ["STORE1"] });
  assert.equal(r.lots.length, 6);
  assert.ok(r.lots.every((l) => l.subInventoryCode === "STORE1"));

  // multi-value: union with an unstocked org/sub-inventory
  assert.equal((await searchStock(client.db, { orgId: [2, 140] })).lots.length, 6);
  assert.equal((await searchStock(client.db, { subInventoryCode: ["STORE1", "WSTORE1"] })).lots.length, 6);

  // seeded org/sub-inventory with no stock
  assert.deepEqual(await searchStock(client.db, { orgId: [140] }), { parts: [], lots: [], internalTransfers: [] });
  assert.deepEqual(await searchStock(client.db, { orgId: [2], subInventoryCode: ["WSTORE1"] }), { parts: [], lots: [], internalTransfers: [] });
});

test("location: exact (org, sub-inventory) pairs, no cross-product", async () => {
  await reseed(client);
  // A second stocked location: same part, org 5 / CHECKING (the 6 seed lots
  // are all org 2 / STORE1).
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, part_no, wcl_item_no, shelf_code, box_id, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES ('LOT-LOC-PAIR-1', 'RK73B1JTTD181G', 'RK73B1JTTD181G', 'A0101', 'BOX-LOC-PAIR-1', 5, 'CHECKING', 100, now(), now())
  `);

  assert.equal((await searchStock(client.db, { location: [{ orgId: 2, code: "STORE1" }] })).lots.length, 6);
  assert.equal((await searchStock(client.db, { location: [{ orgId: 5, code: "CHECKING" }] })).lots.length, 1);
  assert.equal(
    (await searchStock(client.db, { location: [{ orgId: 2, code: "STORE1" }, { orgId: 5, code: "CHECKING" }] })).lots.length,
    7
  );
  // Cross pairs have no stock — a cross-product org × sub-inventory match
  // would return rows here.
  assert.deepEqual(await searchStock(client.db, { location: [{ orgId: 2, code: "CHECKING" }] }), { parts: [], lots: [], internalTransfers: [] });
  assert.deepEqual(await searchStock(client.db, { location: [{ orgId: 5, code: "STORE1" }] }), { parts: [], lots: [], internalTransfers: [] });

  // The summary follows the same filter.
  assert.equal((await stockSearchSummary(client.db, { location: [{ orgId: 5, code: "CHECKING" }] })).lotCount, 1);
  assert.equal((await stockSearchSummary(client.db, { location: [{ orgId: 2, code: "CHECKING" }] })).lotCount, 0);
});

// --- options (distinct filter values in stock) -------------------------------------

test("options: distinct brands/zones in stock, shelves = full master incl. empty; locations = all org_info pairs", async () => {
  await reseed(client);
  const opts = await stockSearchOptions(client.db);

  assert.deepEqual(opts.brands, ["KOA"]);
  assert.deepEqual(opts.zones, ["A"]);
  // Shelves come from the shelves MASTER — every shelf in the warehouse
  // layout, including ones with no stock rows (2026-12-01 fix; the previous
  // lot-derived list hid empty shelves from the filter + move dialogs).
  assert.deepEqual(opts.shelves, await queryAll(
    client.db,
    sql`SELECT code, display_name AS "displayName", zone FROM shelves ORDER BY code`
  ));
  // Sanity: the seeded layout really does contain empty shelves that the
  // old lot-derived list would have hidden.
  assert.ok(opts.shelves.length > 3);
  // Every org_info pair (stocked or not — the seed's real sub-inventory
  // master mostly holds no demo stock), same order as org_info sorted by
  // (org_id, secondary_inventory_name).
  const expected = await queryAll<{ orgId: number; subInventoryCode: string; description: string | null; officeCode: string | null; label: string | null }>(
    client.db,
    sql`SELECT oi.org_id AS "orgId", oi.secondary_inventory_name AS "subInventoryCode",
               oi.subinv_description AS "description", oi.office_code AS "officeCode",
               il.label AS "label"
        FROM org_info oi
        LEFT JOIN inventory_labels il ON il.org_id = oi.org_id AND il.sub_inventory_code = oi.secondary_inventory_name AND il.is_active = true
        ORDER BY oi.org_id, oi.secondary_inventory_name`
  );
  assert.deepEqual(opts.locations, expected);
});

test("options: a user sub-inventory scope limits only the locations list", async () => {
  await reseed(client);
  const all = await stockSearchOptions(client.db);

  const scope = [{ orgId: 2, code: "STORE1" }];
  const scoped = await stockSearchOptions(client.db, scope);
  // NULL-coded org_info rows stay visible under a scope (same rule as the
  // PDA list reads); every other row must be a scoped pair.
  assert.deepEqual(
    scoped.locations,
    all.locations.filter((l) => l.subInventoryCode === null || (l.orgId === 2 && l.subInventoryCode === "STORE1"))
  );
  // brands/zones/shelves are not scope-filtered.
  assert.deepEqual(scoped.brands, all.brands);
  assert.deepEqual(scoped.zones, all.zones);
  assert.deepEqual(scoped.shelves, all.shelves);

  // null / empty scope = unrestricted.
  assert.deepEqual((await stockSearchOptions(client.db, null)).locations, all.locations);
  assert.deepEqual((await stockSearchOptions(client.db, [])).locations, all.locations);
});

// --- summary (overall totals) --------------------------------------------------

test("summary: overall totals across all lots", async () => {
  await reseed(client);
  const s = await stockSearchSummary(client.db);

  assert.equal(s.partCount, 6);
  assert.equal(s.lotCount, 6);
  assert.equal(s.totalQty, 3800); // 700 + 1000 + 500 + 200 + 1000 + 400
  assert.equal(s.allocatedQty, 0);
  assert.equal(s.availableQty, 3800);
  assert.equal(s.shelfCount, 3); // A0101, A0102, A0201
  assert.ok(s.lastUpdateDate);
  assert.ok(!Number.isNaN(Date.parse(s.lastUpdateDate!)));
});

test("summary: outdated counts — seed codes are canonical YYWW weeks of 2003/2004/2009, all over 2y old", async () => {
  await reseed(client);
  _setOutdatedStockYearsForTests(2);
  try {
    const s = await stockSearchSummary(client.db);
    assert.equal(s.outdatedYears, 2);
    assert.equal(s.outdatedPartCount, 6);
    assert.equal(s.outdatedLotCount, 6);
    assert.equal(s.outdatedQty, 3800);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("summary: a larger outdated threshold un-flags the seed stock", async () => {
  await reseed(client);
  _setOutdatedStockYearsForTests(30); // seed codes are 2003–2009 → newer than 30y
  try {
    const s = await stockSearchSummary(client.db);
    assert.equal(s.outdatedYears, 30);
    assert.equal(s.outdatedPartCount, 0);
    assert.equal(s.outdatedLotCount, 0);
    assert.equal(s.outdatedQty, 0);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("summary: lots with NULL/invalid date codes are never outdated", async () => {
  await reseed(client);
  _setOutdatedStockYearsForTests(2);
  try {
    await queryRun(client.db, sql`UPDATE inventory_lots SET date_code = NULL WHERE part_no = 'RK73H1JTTD2202F'`);
    await queryRun(client.db, sql`UPDATE inventory_lots SET date_code = 'ABCD' WHERE part_no = 'RK73H1JTTD4702F'`);
    const s = await stockSearchSummary(client.db);
    assert.equal(s.outdatedLotCount, 4);
    assert.equal(s.outdatedPartCount, 4);
    assert.equal(s.outdatedQty, 700 + 1000 + 1000 + 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

// --- date-code range (canonical YYWW — plain string range is chronological) -------

test("dateCode range: canonical YYWW bounds, swapped bounds normalized", async () => {
  await reseed(client);

  // seed lot codes (canonical YYWW): 0326 = 2003w26 (2 lots), 0426 = 2004w26
  // (2 lots), 0926 = 2009w26 (2 lots)
  let r = await searchStock(client.db, { dateCodeFrom: "0426", dateCodeTo: "0426" });
  assert.deepEqual(r.lots.map((l) => l.partNo), ["RK73B1JTTD181G", "RK73H1JTTD4702F"]);

  r = await searchStock(client.db, { dateCodeFrom: "0926", dateCodeTo: "0426" }); // swapped
  assert.equal(r.lots.length, 4);
  assert.ok(r.lots.every((l) => l.dateCode === "0426" || l.dateCode === "0926"));

  // unbounded sides
  r = await searchStock(client.db, { dateCodeTo: "0326" });
  assert.deepEqual(r.lots.map((l) => l.partNo), ["RK73H1JTTD1002F", "RK73H1JTTD2202F"]);
  r = await searchStock(client.db, { dateCodeFrom: "2701" }); // 2027w01 — nothing this new
  assert.deepEqual(r, { parts: [], lots: [], internalTransfers: [] });
});

test("dateCode ordering: canonical YYWW lexicographic order is chronological across a year boundary", async () => {
  await reseed(client);
  // wk52/2026 ("2652") is chronologically BEFORE wk01/2027 ("2701") — and
  // under canonical YYWW the plain string order agrees (the old WWYY format
  // got this wrong for ~1 week every January).
  await queryRun(client.db, sql`UPDATE inventory_lots SET date_code = '2652' WHERE part_no = 'RK73H1JTTD2202F'`);
  await queryRun(client.db, sql`UPDATE inventory_lots SET date_code = '2701' WHERE part_no = 'RK73H1JTTD4702F'`);

  // ascending sort by dateCode puts 2026w52 before 2027w01
  const paged = await searchStock(client.db, {}, { page: 1, pageSize: 6, sort: "dateCode" });
  const dc = paged.rows.map((l) => l.dateCode!);
  assert.ok(dc.indexOf("2652") < dc.indexOf("2701"));

  const r = await searchStock(client.db, { dateCodeFrom: "2652", dateCodeTo: "2701" });
  // the 2003/2004/2009 seed lots fall below the range and stay excluded
  assert.deepEqual(
    r.lots.map((l) => l.dateCode).sort(),
    ["2652", "2701"]
  );

  // the upper bound excludes codes after 2027w01 even though "2701" < "0926"
  // is FALSE as strings — the window is chronological both ways
  const capped = await searchStock(client.db, { dateCodeTo: "2652" });
  assert.ok(capped.lots.every((l) => l.dateCode !== "2701"));
  assert.ok(capped.lots.some((l) => l.dateCode === "2652"));
});

test("dateCode range: NULL/invalid date codes never match once a bound is set", async () => {
  await reseed(client);
  await queryRun(client.db, sql`UPDATE inventory_lots SET date_code = NULL WHERE part_no = 'RK73H1JTTD2202F'`);
  await queryRun(client.db, sql`UPDATE inventory_lots SET date_code = 'ABCD' WHERE part_no = 'RK73H1JTTD4702F'`);

  const r = await searchStock(client.db, { dateCodeFrom: "0100", dateCodeTo: "5326" });
  assert.equal(r.lots.length, 4);
  assert.ok(r.lots.every((l) => l.partNo !== "RK73H1JTTD2202F" && l.partNo !== "RK73H1JTTD4702F"));
});

// --- zero-qty lots ----------------------------------------------------------------

test("zero-qty lots are returned (old /stock-search/parts/lots had no qty filter)", async () => {
  await reseed(client);
  await queryRun(
    client.db,
    sql`UPDATE inventory_lots SET total_qty = 0
        WHERE part_no = 'RK73H1JTTD2202F'`
  );

  const { parts, lots } = await searchStock(client.db, {});
  assert.equal(lots.length, 6); // the zero-qty lot is still there
  assert.equal(lots[2].totalQty, 0);
  assert.equal(lots[2].availableQty, 0);
  const p = parts.find((p) => p.partNo === "RK73H1JTTD2202F")!;
  assert.equal(p.onHandQty, 0);
});
