// OKAYA XT-tail identity rescue (owner-confirmed 2026-12-09): labels print
// "LE104      XT" (base MPN + padded XT token) which normalizePartNo
// collapses to "LE104XT" — matching no parts row. The targets-gate rerun
// resolves the bare base MPN through the parts master (brands/okaya.ts,
// KOA resolver pattern); exact XT parts ("LE104-M-C-XT", "RE474-L-XT")
// match the label's own values on the normal pass and are untouched; no
// master hit stays unmatched (manual flow). Mirrors resolve.test.ts.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { builtinSupplierProfiles } from "../db/seed-supplier-profiles.js";
import { decodeScan } from "./service.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Synthetic OKAYA-shaped supplier (brands ["OKAYA"] is the resolver guard)
// carrying the builtin OKAYA `!`-reel template (seed-supplier-profiles.ts
// supplierCode 47). Parts fixture: the owner-sample base part, two real XT
// part numbers, and nothing for the no-match sample.
const OKAYA_SUPPLIER = "471119";
const okayaBuiltin = builtinSupplierProfiles.find((p) => p.supplierCode === "47")!;

let client: TestDb;

before(async () => {
  client = await setupTestDb();
  // reseed truncates these tables — populate after setupTestDb (same pattern
  // as the TE fixtures in resolve.test.ts).
  await client.db.execute(
    sql`INSERT INTO suppliers (id, code, name) VALUES (${randomUUID()}, ${OKAYA_SUPPLIER}, 'OKAYA XT Fixture') ON CONFLICT (code) DO NOTHING`
  );
  await client.db.execute(
    sql`INSERT INTO supplier_profiles (id, supplier_code, qr_template, brands)
        VALUES (${randomUUID()}, ${OKAYA_SUPPLIER}, ${okayaBuiltin.qrTemplate}, '{OKAYA}')
        ON CONFLICT (supplier_code) DO NOTHING`
  );
  for (const [partNo, wclItemNo] of [
    ["LE104", "OKAYA-LE104"],
    ["LE104-M-C-XT", "OKAYA-LE104-M-C-XT"],
    ["RE474-L-XT", "OKAYA-RE474-L-XT"],
  ] as const) {
    await client.db.execute(
      sql`INSERT INTO parts (id, brand, part_no, wcl_item_no)
          VALUES (${randomUUID()}, 'OKAYA', ${partNo}, ${wclItemNo})
          ON CONFLICT (wcl_item_no) DO NOTHING`
    );
  }
});

after(async () => {
  await client.sql.end();
});

test("OKAYA XT-tail label resolves the base part (gated rerun, owner sample shape)", async () => {
  // Printed part "LE104      XT" → normalized "LE104XT" fails the gate
  // against target "LE104"; the resolver resolves the base through the
  // master and rewrites the identity.
  const result = await decodeScan(client.db, {
    raw: "C26X30-4476{02LE104XT[LE104      XT!4000^2026/12/1+0967058",
    targets: ["LE104"],
  });
  assert.equal(result.matched, true);
  assert.equal(result.parsed.itemId, "LE104");
  assert.equal(result.parsed.wclItemNo, "OKAYA-LE104");
  assert.equal(result.parsed.qty, 4000);
  assert.equal(result.parsed.serialNo, "0967058");
});

test("order targeted via the dash wcl key (OKAYA-<mpn>) also vouches", async () => {
  const result = await decodeScan(client.db, {
    raw: "C26X30-4477{02LE104XT[LE104      XT!50",
    targets: ["OKAYA-LE104"],
  });
  assert.equal(result.matched, true);
  assert.equal(result.parsed.itemId, "LE104");
  assert.equal(result.parsed.wclItemNo, "OKAYA-LE104");
});

test("real XT part numbers exact-match and are never rewritten", async () => {
  for (const partNo of ["RE474-L-XT", "LE104-M-C-XT"]) {
    const result = await decodeScan(client.db, {
      raw: `C26X30-4478{${partNo}!100`,
      targets: [partNo],
    });
    assert.equal(result.matched, true, partNo);
    assert.equal(result.parsed.itemId, partNo);
  }
});

test("no matching master row stays unmatched (manual flow, no fabrication)", async () => {
  const result = await decodeScan(client.db, {
    raw: "C26X30-4479{LE999      XT!10",
    targets: ["LE999"],
  });
  assert.equal(result.matched, false);
  assert.equal(result.parsed.itemId, null);
});
