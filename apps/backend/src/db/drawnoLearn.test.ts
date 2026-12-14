// learnDrawnoPart tests (owner request 2026-12-11, NCC drawno fallback
// learning): the wcl_part_drawno table is created by the test itself (same
// provisioning as partDrawno.test.ts — reseed() never truncates it) and
// cleared per test. Cases: master match records the association (and the
// normal lookup then resolves the drawing code), truncated-name substring
// match, master-less scans record nothing, ambiguity needs a target
// disambiguation, and a resolved part outside the given targets is rejected.

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, ensureWclPartDrawnoTable, type TestDb } from "./test-helper.js";
import { learnDrawnoPart } from "./drawnoLearn.js";
import { lookupPartsByDrawingNo } from "./partDrawno.js";
import { queryAll } from "./query.js";

let client: TestDb;

before(async () => {
  client = await setupTestDb();
  // Remote-shaped fixture (owner 2026-12-16 regression): the real table
  // carries a NOT NULL inventory_item_id — the learned-row INSERT (with its
  // -1 sentinel) must survive it.
  await ensureWclPartDrawnoTable(client);
});

beforeEach(async () => {
  await client.db.execute(sql`DELETE FROM wcl_part_drawno`);
});

async function drawnoRowCount(drawno: string): Promise<number> {
  const rows = await queryAll<{ n: number }>(
    client.db,
    sql`SELECT count(*)::int AS n FROM wcl_part_drawno WHERE drawno = ${drawno}`
  );
  return rows[0]?.n ?? 0;
}

async function insertPart(partNo: string, wclItemNo: string): Promise<void> {
  await client.db.execute(
    sql`INSERT INTO parts (id, brand, part_no, wcl_item_no) VALUES (${randomUUID()}, 'NCC', ${partNo}, ${wclItemNo}) ON CONFLICT (wcl_item_no) DO NOTHING`
  );
}

test("master match records the association and the drawing code then resolves", async () => {
  await insertPart("EKLJ401ELL470MM20S", "NCC-EKLJ401ELL470MM20S");
  assert.equal(await drawnoRowCount("424307"), 0);

  const result = await learnDrawnoPart(client.db, {
    drawno: "424307",
    partName: "EKLJ401ELL470MM20S",
    targets: ["NCC-EKLJ401ELL470MM20S"],
  });
  assert.equal(result.learned, true);
  if (!result.learned) return;
  assert.equal(result.partNo, "EKLJ401ELL470MM20S");
  assert.equal(result.wclItemNo, "NCC-EKLJ401ELL470MM20S");
  assert.equal(result.recorded, true);
  assert.equal(await drawnoRowCount("424307"), 1);

  // Owner 2026-12-16 regression (POST /scan/drawno-learn 500): the NOT NULL
  // inventory_item_id column must be filled — the learned row carries the
  // fixed -1 sentinel (no consumer reads it; never collides with real
  // upstream ids, self-heals through re-learning after a re-sync).
  const stored = await queryAll<{ inventoryItemId: string }>(
    client.db,
    sql`SELECT inventory_item_id AS "inventoryItemId" FROM wcl_part_drawno WHERE drawno = '424307'`
  );
  assert.deepEqual(stored.map((r) => r.inventoryItemId), ["-1"]);

  // The whole point: the normal drawno lookup (the NCC resolver's path)
  // resolves the learned drawing code from now on.
  assert.deepEqual(await lookupPartsByDrawingNo(client.db, "424307"), [
    { wclItemNo: "NCC-EKLJ401ELL470MM20S", partNo: "EKLJ401ELL470MM20S" },
  ]);
});

test("re-learning the same association stays one row (idempotent)", async () => {
  await insertPart("EKLJ401ELL470MM20S", "NCC-EKLJ401ELL470MM20S");
  for (let i = 0; i < 2; i++) {
    const result = await learnDrawnoPart(client.db, { drawno: "424308", partName: "EKLJ401ELL470MM20S" });
    assert.equal(result.learned, true);
  }
  assert.equal(await drawnoRowCount("424308"), 1);
});

test("truncated / differently-normalized name resolves via the substring fallback", async () => {
  await insertPart("EKLJ401ELL470MM20S", "NCC-EKLJ401ELL470MM20S");
  const result = await learnDrawnoPart(client.db, { drawno: "424309", partName: "401ell470mm20s" });
  assert.equal(result.learned, true);
  assert.equal(await drawnoRowCount("424309"), 1);
});

test("name matching a part stored under several wcl keys records every key", async () => {
  await insertPart("EKLJ401ELL470MM20S", "NCC-EKLJ401ELL470MM20S");
  await insertPart("EKLJ401ELL470MM20S", "NCC-EKLJ401ELL470MM20S-B");
  const result = await learnDrawnoPart(client.db, { drawno: "424310", partName: "EKLJ401ELL470MM20S" });
  assert.equal(result.learned, true);
  assert.equal(await drawnoRowCount("424310"), 2);
});

test("NCC +suffix barcode → strip the + tail, unique hit learns (owner fix 2026-12-14)", async () => {
  // The NCC name barcode appends "+xxx" after the part no — e.g.
  // "RK73H1EKTTP 1202F+ABC" with master part_no "RK73H1EKTTP 1202F". The
  // first pass misses (the stripped needle even differs in spaces vs the
  // column), so drawnoLearn strips "+" and everything after and retries;
  // the stored association must be the MASTER keys, not the raw scan.
  await insertPart("RK73H1EKTTP 1202F", "KOA-RK73H1EKTTP1202F");
  const result = await learnDrawnoPart(client.db, {
    drawno: "424314",
    partName: "RK73H1EKTTP 1202F+ABC",
  });
  assert.equal(result.learned, true);
  if (!result.learned) return;
  assert.equal(result.partNo, "RK73H1EKTTP 1202F");
  assert.equal(result.wclItemNo, "KOA-RK73H1EKTTP1202F");
  assert.equal(await drawnoRowCount("424314"), 1);

  // Stripping alone must not invent a match: no candidate for the stripped
  // value stays part_not_found.
  const miss = await learnDrawnoPart(client.db, {
    drawno: "424315",
    partName: "NOSUCHPART+TAIL",
  });
  assert.deepEqual(miss, { learned: false, reason: "part_not_found" });
  assert.equal(await drawnoRowCount("424315"), 0);
});

test("stripped +suffix tail that still matches several parts → ambiguous_part_name", async () => {
  await insertPart("1-1571983-1", "AMP(1-1571983-1)");
  await insertPart("1-1571983-11", "AMP(1-1571983-11)");
  // "1571983-1+TAIL" strips to "1571983-1" — substring siblings stay
  // ambiguous exactly as a plain scan would.
  const result = await learnDrawnoPart(client.db, {
    drawno: "424316",
    partName: "1571983-1+TAIL",
  });
  assert.deepEqual(result, { learned: false, reason: "ambiguous_part_name" });
  assert.equal(await drawnoRowCount("424316"), 0);

  // Targets disambiguate through the strip retry too.
  const resolved = await learnDrawnoPart(client.db, {
    drawno: "424316",
    partName: "1571983-1+TAIL",
    targets: ["AMP(1-1571983-11)"],
  });
  assert.equal(resolved.learned, true);
  if (!resolved.learned) return;
  assert.equal(resolved.wclItemNo, "AMP(1-1571983-11)");
  assert.equal(await drawnoRowCount("424316"), 1);
});

test("lowercase-suffix barcode → cut at the first lowercase, unique hit learns (owner fix 2026-12-14)", async () => {
  // Real case (owner 2026-12-14, HK remote): the NCC name barcode appends a
  // lowercase tail after the all-uppercase part no — "HHXJ350ARA331MJA0Gq0M"
  // with master part_no "HHXJ350ARA331MJA0G" (bare + -Q/-CAR variants). Cut
  // everything from the first lowercase char and retry; the stored
  // association must be the MASTER keys, not the raw scan.
  await insertPart("HHXJ350ARA331MJA0G", "NCC-HHXJ350ARA331MJA0G");
  const result = await learnDrawnoPart(client.db, {
    drawno: "424317",
    partName: "HHXJ350ARA331MJA0Gq0M",
  });
  assert.equal(result.learned, true);
  if (!result.learned) return;
  assert.equal(result.partNo, "HHXJ350ARA331MJA0G");
  assert.equal(result.wclItemNo, "NCC-HHXJ350ARA331MJA0G");
  assert.equal(await drawnoRowCount("424317"), 1);

  // A cut that leaves no match stays part_not_found (no invented rows).
  const miss = await learnDrawnoPart(client.db, {
    drawno: "424318",
    partName: "NOSUCHPARTzz",
  });
  assert.deepEqual(miss, { learned: false, reason: "part_not_found" });
  assert.equal(await drawnoRowCount("424318"), 0);
});

test("lowercase-cut name that still matches several parts → ambiguous_part_name", async () => {
  await insertPart("1-1571983-1", "AMP(1-1571983-1)");
  await insertPart("1-1571983-11", "AMP(1-1571983-11)");
  // "1571983-1tail" cuts to "1571983-1" — substring siblings stay ambiguous
  // exactly as a plain scan would.
  const result = await learnDrawnoPart(client.db, {
    drawno: "424319",
    partName: "1571983-1tail",
  });
  assert.deepEqual(result, { learned: false, reason: "ambiguous_part_name" });
  assert.equal(await drawnoRowCount("424319"), 0);

  // Targets disambiguate through the lowercase-cut retry too.
  const resolved = await learnDrawnoPart(client.db, {
    drawno: "424319",
    partName: "1571983-1tail",
    targets: ["AMP(1-1571983-11)"],
  });
  assert.equal(resolved.learned, true);
  if (!resolved.learned) return;
  assert.equal(resolved.wclItemNo, "AMP(1-1571983-11)");
  assert.equal(await drawnoRowCount("424319"), 1);
});

test("part not in the parts master → part_not_found, nothing recorded", async () => {
  const result = await learnDrawnoPart(client.db, { drawno: "424311", partName: "NOSUCHPART999" });
  assert.deepEqual(result, { learned: false, reason: "part_not_found" });
  assert.equal(await drawnoRowCount("424311"), 0);
});

test("ambiguous name (substring siblings) → ambiguous_part_name unless targets disambiguate", async () => {
  await insertPart("1-1571983-1", "AMP(1-1571983-1)");
  await insertPart("1-1571983-11", "AMP(1-1571983-11)");

  const ambiguous = await learnDrawnoPart(client.db, { drawno: "424312", partName: "1571983-1" });
  assert.deepEqual(ambiguous, { learned: false, reason: "ambiguous_part_name" });
  assert.equal(await drawnoRowCount("424312"), 0);

  const resolved = await learnDrawnoPart(client.db, {
    drawno: "424312",
    partName: "1571983-1",
    targets: ["AMP(1-1571983-11)"],
  });
  assert.equal(resolved.learned, true);
  if (!resolved.learned) return;
  assert.equal(resolved.wclItemNo, "AMP(1-1571983-11)");
  assert.equal(await drawnoRowCount("424312"), 1);
});

test("resolved part not among the given targets → part_not_on_order, nothing recorded", async () => {
  await insertPart("EKLJ401ELL470MM20S", "NCC-EKLJ401ELL470MM20S");
  const result = await learnDrawnoPart(client.db, {
    drawno: "424313",
    partName: "EKLJ401ELL470MM20S",
    targets: ["NCC-SOME-OTHER-PART"],
  });
  assert.deepEqual(result, { learned: false, reason: "part_not_on_order" });
  assert.equal(await drawnoRowCount("424313"), 0);
});
