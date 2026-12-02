import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "./test-helper.js";
import { listScanTemplates } from "./scantemplates.js";

// optJson lives in routes/admin/crud.js, which pulls in the module-level db
// (src/db.ts — connects + migrates at import). DATABASE_URL must point at the
// test database before that import happens — hence the dynamic import below
// (same pattern as auth.test.ts).
process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let optJson: (typeof import("../routes/admin/crud.js"))["optJson"];

before(async () => {
  client = await setupTestDb();
  ({ optJson } = await import("../routes/admin/crud.js"));
});

test("scan-templates: every supplier profile, ordered by supplier_code (null templates included)", async () => {
  await reseed(client);

  // seed: the KOA and KOA+TCG profiles. Since the 2026-12 cleanup the seeded
  // supplier rows carry NO QR columns (the templates live in the brand tables,
  // seeded brand rows merge with source "brand") — the supplier rows are
  // null-template entries that clients filter out when parsing.
  let rows = (await listScanTemplates(client.db)).filter((r) => r.source !== "brand");
  assert.deepEqual(rows, [
    { supplierCode: "KOA", qrTemplate: null, qtyEncoding: null, dateCodeEncoding: null, barcodeTypes: null, brands: ["KOA"] },
    { supplierCode: "KOA+TCG", qrTemplate: null, qtyEncoding: null, dateCodeEncoding: null, barcodeTypes: null, brands: ["KOA"] },
  ]);

  // a profile without a template is returned too (clients filter nulls)
  await client.db.execute(
    sql`INSERT INTO suppliers (id, code, name) VALUES (${randomUUID()}, 'ACME', 'ACME')`
  );
  await client.db.execute(
    sql`INSERT INTO supplier_profiles (id, supplier_code, barcode_types, creation_date, last_update_date)
        VALUES (${randomUUID()}, 'ACME', ARRAY['code128', 'qr']::text[], now(), now())`
  );
  rows = (await listScanTemplates(client.db)).filter((r) => r.source !== "brand");
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { supplierCode: "ACME", qrTemplate: null, qtyEncoding: null, dateCodeEncoding: null, barcodeTypes: ["code128", "qr"], brands: null });
  assert.equal(rows[1].supplierCode, "KOA");
  assert.equal(rows[2].supplierCode, "KOA+TCG");
});

test("supplier_profiles: qr_template_config jsonb round-trips (seed + update)", async () => {
  await reseed(client);

  // seed: the KOA brand profile carries the editor config since the 2026-12
  // cleanup (supplier_profiles QR columns are no longer seeded)
  const seeded = await client.db.execute(
    sql`SELECT p.qr_template_config AS config
        FROM qr_code_profiles p JOIN brand_config bc ON bc.id = p.brand_config_id
        WHERE bc.brand = 'KOA'`
  );
  assert.deepEqual(seeded[0]!.config, {
    version: 1,
    mode: "delimited",
    delimiter: ":",
    fields: [
      { role: "ignore" },
      { role: "itemId" },
      { role: "ignore" },
      { role: "qty" },
      { role: "ignore" },
      { role: "lotCode" },
      { role: "serialNo" },
      { role: "wclItemNo" },
    ],
  });

  // update round-trips a fixed-mode config verbatim (admin CRUD path)
  const fixed = { version: 1, mode: "fixed", fields: [{ role: "itemId", start: 0, length: 14 }] };
  const brandProfile = await client.db.execute(
    sql`SELECT p.id FROM qr_code_profiles p JOIN brand_config bc ON bc.id = p.brand_config_id WHERE bc.brand = 'KOA'`
  );
  await client.db.execute(
    sql`UPDATE qr_code_profiles SET qr_template_config = ${JSON.stringify(fixed)}::jsonb
        WHERE id = ${brandProfile[0]!.id}`
  );
  const updated = await client.db.execute(
    sql`SELECT p.qr_template_config AS config
        FROM qr_code_profiles p JOIN brand_config bc ON bc.id = p.brand_config_id
        WHERE bc.brand = 'KOA'`
  );
  assert.deepEqual(updated[0]!.config, fixed);
});

test("optJson: object passes, null clears, non-object rejected", () => {
  assert.deepEqual(optJson({ qrTemplateConfig: { a: 1 } }, "qrTemplateConfig"), { a: 1 });
  assert.equal(optJson({ qrTemplateConfig: null }, "qrTemplateConfig"), null);
  assert.equal(optJson({}, "qrTemplateConfig"), null);
  assert.throws(() => optJson({ qrTemplateConfig: "nope" }, "qrTemplateConfig"), /must be an object/);
});
