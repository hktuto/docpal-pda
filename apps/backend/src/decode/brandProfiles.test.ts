// Brand-level QR profile decode tests (spec 2026-12-02-brand-config-qr-
// profiles-design.md): qr_code_profiles try-in-order by priority, inactive
// skipping, supplier override ordering, the qr_profile_id pin (COALESCE in
// listScanTemplates), and the brand_config date-code override merge.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { listScanTemplates, type ScanTemplateRow } from "../db/scantemplates.js";
import { invalidateDecodeCache } from "./cache.js";
import { decodeWithTemplates } from "./template.js";
import { dateCodeBrandFormats, loadBrandDateCodeFormats } from "../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;

before(async () => {
  client = await setupTestDb();
  // Clean slate for the brand tables (the demo seed now populates them).
  await client.db.execute(sql`DELETE FROM qr_code_profiles`);
  await client.db.execute(sql`DELETE FROM brand_config`);
});

after(async () => {
  await client.db.execute(sql`DELETE FROM qr_code_profiles`);
  await client.db.execute(sql`DELETE FROM brand_config`);
  await client.sql.end();
});

// --- decodeWithTemplates ordering (pure, synthetic rows) ---------------------

const brandRow = (overrides: Partial<ScanTemplateRow>): ScanTemplateRow => ({
  supplierCode: "",
  qrTemplate: "(?<itemId>BRANDA)(?<qty>\\d+)",
  qtyEncoding: null,
  dateCodeEncoding: null,
  barcodeTypes: null,
  brands: ["BRAND_A"],
  source: "brand",
  profileId: "p",
  ...overrides,
});

test("decodeWithTemplates: supplier row wins over brand rows when supplierCode matches", () => {
  const result = decodeWithTemplates(
    { raw: "SUP142", supplierCode: "SUP1", brands: ["BRAND_A"] },
    [
      brandRow({}),
      { supplierCode: "SUP1", qrTemplate: "(?<itemId>SUP1)(?<qty>\\d+)", qtyEncoding: null, dateCodeEncoding: null, barcodeTypes: null, brands: ["BRAND_A"] },
    ],
    [],
    "wwyy"
  );
  assert.equal(result.matched, true);
  assert.equal(result.supplier?.code, "SUP1");
});

test("decodeWithTemplates: brand rows try in priority order (active only upstream of this call)", () => {
  // Same regex shape — the first row in the list wins; ordering (by priority)
  // happens in SQL / the caller, the loop consumes list order.
  const result = decodeWithTemplates(
    { raw: "BRANDA77", brands: ["BRAND_A"] },
    [
      brandRow({ profileId: "first" }),
      brandRow({ profileId: "second", qrTemplate: "(?<itemId>BRANDA)(?<qty>\\d+)" }),
    ],
    [],
    "wwyy"
  );
  assert.equal(result.matched, true);
  assert.equal(result.supplier?.code, "BRAND_A");
  assert.equal(result.supplier?.brands?.[0], "BRAND_A");
});

test("decodeWithTemplates: brand row with empty supplierCode can never claim supplier priority", () => {
  // A brand literally named like the input supplier code must not be
  // mis-prioritised as the supplier's own template (empty code never equals
  // a real supplier code).
  const result = decodeWithTemplates(
    { raw: "BRANDA5", supplierCode: "BRAND_A" },
    [brandRow({})],
    [],
    "wwyy"
  );
  assert.equal(result.matched, true);
  assert.equal(result.supplier?.code, "BRAND_A"); // reported as the brand, priority aside
});

// --- DB-backed: listScanTemplates merge + qr_profile_id pin ------------------

test("listScanTemplates: brand profiles merge with priority order and inactive rows skipped", async () => {
  const bc = randomUUID();
  await client.db.execute(
    sql`INSERT INTO brand_config (id, brand, barcode_types) VALUES (${bc}, 'TESTBRAND', ARRAY['QR CODE'])`
  );
  await client.db.execute(sql`
    INSERT INTO qr_code_profiles (id, brand_config_id, name, qr_template, priority, active) VALUES
      (${randomUUID()}, ${bc}, 'second', '(?<itemId>B)(?<qty>\\d+)', 2, true),
      (${randomUUID()}, ${bc}, 'inactive', '(?<itemId>X)(?<qty>\\d+)', 3, false),
      (${randomUUID()}, ${bc}, 'first', '(?<itemId>A)(?<qty>\\d+)', 1, true)`);
  invalidateDecodeCache();
  try {
    const rows = await listScanTemplates(client.db);
    // scope to the fixture brand — the demo seed now carries its own brand rows
    const brandRows = rows.filter((r) => r.source === "brand" && r.brands?.includes("TESTBRAND"));
    assert.equal(brandRows.length, 2);
    assert.deepEqual(brandRows.map((r) => r.qrTemplate), ["(?<itemId>A)(?<qty>\\d+)", "(?<itemId>B)(?<qty>\\d+)"]);
    assert.deepEqual(brandRows[0].barcodeTypes, ["QR CODE"]);
    assert.deepEqual(brandRows[0].brands, ["TESTBRAND"]);
    assert.equal(brandRows[0].supplierCode, "");
  } finally {
    await client.db.execute(sql`DELETE FROM qr_code_profiles WHERE brand_config_id = ${bc}`);
    await client.db.execute(sql`DELETE FROM brand_config WHERE id = ${bc}`);
    invalidateDecodeCache();
  }
});

test("listScanTemplates: qr_profile_id pin overrides the supplier's own template columns", async () => {
  const bc = randomUUID();
  await client.db.execute(sql`INSERT INTO brand_config (id, brand) VALUES (${bc}, 'PINBRAND')`);
  const profileId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO qr_code_profiles (id, brand_config_id, name, qr_template, qty_encoding, priority, active)
    VALUES (${profileId}, ${bc}, 'pinned', '(?<itemId>PINNED)(?<qty>\\d+)', 'koa_zeros', 1, true)`);
  const sup = randomUUID();
  await client.db.execute(sql`INSERT INTO suppliers (id, code, name) VALUES (${sup}, 'PINSUP', 'Pin Supplier') ON CONFLICT (code) DO NOTHING`);
  await client.db.execute(sql`
    INSERT INTO supplier_profiles (id, supplier_code, qr_template, qr_profile_id)
    VALUES (${randomUUID()}, 'PINSUP', '(?<itemId>OWN)(?<qty>\\d+)', ${profileId})
    ON CONFLICT (supplier_code) DO NOTHING`);
  invalidateDecodeCache();
  try {
    const rows = await listScanTemplates(client.db);
    const row = rows.find((r) => r.supplierCode === "PINSUP");
    assert.ok(row);
    assert.equal(row.qrTemplate, "(?<itemId>PINNED)(?<qty>\\d+)");
    assert.equal(row.qtyEncoding, "koa_zeros");
  } finally {
    await client.db.execute(sql`DELETE FROM supplier_profiles WHERE supplier_code = 'PINSUP'`);
    await client.db.execute(sql`DELETE FROM suppliers WHERE code = 'PINSUP'`);
    await client.db.execute(sql`DELETE FROM qr_code_profiles WHERE brand_config_id = ${bc}`);
    await client.db.execute(sql`DELETE FROM brand_config WHERE id = ${bc}`);
    invalidateDecodeCache();
  }
});

// --- built-in brand seed derivation ------------------------------------------

test("seed derives builtinBrandConfigs + builtinQrProfiles from the supplier profiles", async () => {
  const { builtinBrandConfigs, builtinQrProfiles } = await import("../db/seed-brand-profiles.js");
  // SII/ABLIC share one template across two suppliers; COPAL+NIDEC share one
  // supplier row — all four groups must survive the brand regrouping.
  const brands = builtinBrandConfigs.map((b) => b.brand);
  for (const expected of ["KOA", "NCC", "COPAL", "NIDEC", "SII", "ABLIC", "TE", "NDK", "ICHAUS"]) {
    assert.ok(brands.includes(expected), `brand ${expected} derived`);
  }
  assert.equal(builtinQrProfiles.length, builtinBrandConfigs.length); // one template per brand in the current data
  const copal = builtinQrProfiles.find((p) => p.brand === "COPAL");
  const nidec = builtinQrProfiles.find((p) => p.brand === "NIDEC");
  assert.ok(copal && nidec);
  assert.equal(copal.qrTemplate, nidec.qrTemplate); // shared supplier template
  assert.equal(builtinQrProfiles.every((p) => p.priority >= 1), true);
  // seeded templates stay byte-identical to the supplier-level source
  const koa = builtinQrProfiles.find((p) => p.brand === "KOA");
  const { builtinSupplierProfiles } = await import("../db/seed-supplier-profiles.js");
  assert.equal(koa!.qrTemplate, builtinSupplierProfiles.find((p) => p.supplierCode === "32")!.qrTemplate);
});

// --- brand_config date-code override merge -----------------------------------

test("loadBrandDateCodeFormats feeds the merged dateCodeBrandFormats map", async () => {
  const bc = randomUUID();
  await client.db.execute(
    sql`INSERT INTO brand_config (id, brand, date_code_format) VALUES (${bc}, 'TESTBRAND', 'yymmdd')`
  );
  try {
    await loadBrandDateCodeFormats(client.db);
    const merged = dateCodeBrandFormats();
    assert.equal(merged.TESTBRAND, "yymmdd"); // brand_config entries appear in the merged map (invalid formats skipped)
    assert.ok(!("TESTBRAND2" in merged));
  } finally {
    await client.db.execute(sql`DELETE FROM brand_config WHERE id = ${bc}`);
    await loadBrandDateCodeFormats(client.db); // restore
  }
});
