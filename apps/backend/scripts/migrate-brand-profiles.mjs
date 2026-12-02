// One-time data migration for spec docs/superpowers/specs/2026-12-02-brand-
// config-qr-profiles-design.md: group supplier_profiles' QR columns by brand,
// create brand_config + qr_code_profiles rows, and move barcode_types /
// outdated_limit_months up to brand_config. Also imports flow config
// dateCodeBrandFormats entries into brand_config.date_code_format.
//
// Idempotent: brands/profiles are matched on (brand, qr_template) /
// brand uniqueness; re-running reports "already migrated" and exits 0.
//
// Conflicts (brands whose suppliers disagree on a value, or barcode_types /
// date_code_format mismatches) are REPORTED, never auto-resolved — the brand
// row gets the majority value or the first supplier's value for QR fields
// (identical templates merge; differing templates for one brand become
// separate qr_code_profiles rows with priority 1..N).
//
// Usage (DATABASE_URL points at the target DB):
//   node apps/backend/scripts/migrate-brand-profiles.mjs
//   node apps/backend/scripts/migrate-brand-profiles.mjs --clear-supplier-qr
//
// --clear-supplier-qr (2026-12 second-wave cleanup): after migrating, NULLs
// the legacy supplier_profiles QR columns (qr_template, qr_template_config,
// qr_type, qty_encoding, date_code_encoding) — decode falls back to the brand
// profiles (or a qr_profile_id pin). barcode_types/brands/remark stay: they
// remain meaningful supplier-level fields. Only run this once decode has been
// verified working off the brand rows on this database.

import postgres from "postgres";
import "dotenv/config";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const sql = postgres(process.env.DATABASE_URL);

const randomId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 24);

// ---- load supplier profiles + their brand coverage -------------------------
const profiles = await sql`
  SELECT sp.id, sp.supplier_code, sp.qr_template, sp.qr_template_config,
         sp.qr_type, sp.qty_encoding, sp.date_code_encoding,
         sp.barcode_types, sp.brands, sp.outdated_limit_months
  FROM supplier_profiles sp ORDER BY sp.supplier_code`;

const flowRow = await sql`
  SELECT value FROM warehouse_config WHERE key = 'flow'`;
const flowFormats = flowRow[0]?.value?.dateCodeBrandFormats ?? {};

if (profiles.length === 0 && Object.keys(flowFormats).length === 0) {
  console.log("nothing to migrate (no supplier_profiles rows, no dateCodeBrandFormats)");
  await sql.end();
  process.exit(0);
}

// ---- group QR-bearing profiles by brand ------------------------------------
const byBrand = new Map(); // brand -> { profiles: [...], barcodeTypes, outdated, conflicts }
for (const p of profiles) {
  const brands = p.brands ?? [];
  if (!p.qr_template && brands.length === 0) continue;
  const keys = brands.length ? brands : ["(no-brand)"];
  for (const brand of keys) {
    if (!byBrand.has(brand)) {
      byBrand.set(brand, { profiles: [], barcodeTypes: [], outdated: new Set(), conflicts: [] });
    }
    const g = byBrand.get(brand);
    if (p.qr_template) g.profiles.push(p);
    if (p.barcode_types) g.barcodeTypes.push(p.barcode_types);
    if (p.outdated_limit_months != null) g.outdated.add(p.outdated_limit_months);
  }
}

// ---- create brand_config + qr_code_profiles --------------------------------
let brandsCreated = 0, brandsUpdated = 0, profilesCreated = 0;

for (const [brand, g] of byBrand) {
  // barcode_types: majority value, else the first supplier's — report disagreement
  let barcodeTypes = null;
  if (g.barcodeTypes.length) {
    const counts = new Map();
    for (const bt of g.barcodeTypes) counts.set(JSON.stringify(bt), (counts.get(JSON.stringify(bt)) ?? 0) + 1);
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    barcodeTypes = JSON.parse(sorted[0][0]);
    if (counts.size > 1) {
      g.conflicts.push(`barcode_types: suppliers disagree (${counts.size} variants) — picked the majority`);
    }
  }
  // outdated_limit_months: majority, else null; report disagreement
  let outdated = null;
  if (g.outdated.size > 0) {
    if (g.outdated.size === 1) outdated = [...g.outdated][0];
    else g.conflicts.push(`outdated_limit_months: suppliers disagree (${[...g.outdated].join(", ")}) — left NULL on brand_config`);
  }

  const existing = await sql`SELECT id FROM brand_config WHERE brand = ${brand}`;
  let brandConfigId;
  if (existing.length) {
    // Idempotent re-run: existing brand rows are left untouched — the first
    // run's values stand; only QR profiles still get merged below.
    brandConfigId = existing[0].id;
    brandsUpdated++;
  } else {
    brandConfigId = randomId();
    await sql`
      INSERT INTO brand_config (id, brand, barcode_types, outdated_limit_months, date_code_format)
      VALUES (${brandConfigId}, ${brand}, ${barcodeTypes}, ${outdated}, ${flowFormats[brand] ?? null})`;
    brandsCreated++;
  }

  // distinct QR templates for the brand → separate profiles, priority = appearance order
  const seenTemplates = new Set();
  let priority = 1;
  for (const p of g.profiles) {
    if (seenTemplates.has(p.qr_template)) continue;
    seenTemplates.add(p.qr_template);
    const dup = await sql`
      SELECT p.id FROM qr_code_profiles p JOIN brand_config bc ON bc.id = p.brand_config_id
      WHERE bc.brand = ${brand} AND p.qr_template = ${p.qr_template}`;
    if (dup.length) continue; // idempotent re-run
    await sql`
      INSERT INTO qr_code_profiles
        (id, brand_config_id, name, qr_template, qr_template_config, qr_type, qty_encoding, date_code_encoding, priority, active)
      VALUES (${randomId()}, ${brandConfigId}, ${`${brand}-${p.supplier_code}`},
              ${p.qr_template}, ${p.qr_template_config ? sql.json(p.qr_template_config) : null},
              ${p.qr_type}, ${p.qty_encoding}, ${p.date_code_encoding}, ${priority++}, true)`;
    profilesCreated++;
  }
  if (g.conflicts.length) {
    console.warn(`[conflict] ${brand}: ${g.conflicts.join("; ")}`);
  }
}

// flow dateCodeBrandFormats for brands with no supplier profile — still create the config row
for (const [brand, fmt] of Object.entries(flowFormats)) {
  const existing = await sql`SELECT id, date_code_format FROM brand_config WHERE brand = ${brand}`;
  if (!existing.length) {
    await sql`
      INSERT INTO brand_config (id, brand, date_code_format) VALUES (${randomId()}, ${brand}, ${fmt})`;
    brandsCreated++;
  } else if (existing[0].date_code_format == null) {
    await sql`UPDATE brand_config SET date_code_format = ${fmt}, last_update_date = now() WHERE id = ${existing[0].id}`;
  }
}

console.log(
  `migrate-brand-profiles done: brand_config +${brandsCreated} created /${brandsUpdated} existing, qr_code_profiles +${profilesCreated}`
);

if (process.argv.includes("--clear-supplier-qr")) {
  const cleared = await sql`
    UPDATE supplier_profiles
    SET qr_template = NULL, qr_template_config = NULL, qr_type = NULL,
        qty_encoding = NULL, date_code_encoding = NULL, last_update_date = now()
    WHERE qr_template IS NOT NULL OR qr_template_config IS NOT NULL
       OR qr_type IS NOT NULL OR qty_encoding IS NOT NULL OR date_code_encoding IS NOT NULL`;
  console.log(`--clear-supplier-qr: cleared legacy QR columns on ${cleared.count} supplier_profiles rows`);
} else {
  console.log("supplier_profiles QR columns left in place (re-run with --clear-supplier-qr for the cleanup pass)");
}
await sql.end();
