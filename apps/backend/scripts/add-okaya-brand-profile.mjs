// One-off profile add (2026-12-07): OKAYA reel QR decode. The builtin seed
// (seed-supplier-profiles.ts / seed-brand-profiles.ts) only writes brand
// rows on FRESH databases — existing warehouses (HK/SZ/SH prod + clones)
// already have brand_config rows, so OKAYA needs this upsert:
//   1. supplier_profiles row for supplier 47 (OKAYA HONG KONG TRADING
//      LIMITED) — brands coverage drives the receiving-commit brand fallback
//      and the PDA symbology whitelist (skipped when a row already exists).
//   2. brand_config 'OKAYA' row (skipped when it already exists).
//   3. qr_code_profiles row with the template (skipped when the brand
//      already carries an active profile).
// Re-running is a no-op. Template must stay byte-identical to
// OKAYA_TEMPLATE in src/db/seed-supplier-profiles.ts (the source of truth).
//
// Usage (DATABASE_URL points at the target DB):
//   node apps/backend/scripts/add-okaya-brand-profile.mjs
//
// The backend caches decode templates in-process (src/decode/cache.ts) —
// restart the backend (or save any admin supplier-profile) after running.

import crypto from "node:crypto";
import postgres from "postgres";
import "dotenv/config";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const sql = postgres(process.env.DATABASE_URL);
const randomId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 24);

const SUPPLIER_CODE = "47"; // OKAYA HONG KONG TRADING LIMITED
const BRAND = "OKAYA";
const PROFILE_NAME = "OKAYA-47";
// eslint-disable-next-line no-useless-escape
const TEMPLATE = String.raw`^(?<lotCode>[^{]+)\{(?:[^!\[]+\[)?(?<itemId>[^!\^]+?)!(?<qty>\d+)(?:\^(?<dateCode>\d{4}/\d{1,2}/\d{1,2})(?:\+(?<serialNo>\S+))?)?$`;
const REMARK =
  "Created 2026-12 from two owner-provided reel-QR samples (not in the BVS RegPattern backup). lot = left of '{'; the '[...]' printed (space-padded) part no wins as the identity when present, else the compact '{'-right part no; '!' = qty; the optional '^' tail is a YYYY/M/D date (+ optional serial) decoded to the week code by 'ymd_slash'.";

const supplier = await sql`
  SELECT code, name FROM suppliers WHERE code = ${SUPPLIER_CODE}`;
if (supplier.length === 0) {
  console.error(`supplier ${SUPPLIER_CODE} not found — sync suppliers first (supplier_profiles FKs suppliers.code)`);
  await sql.end();
  process.exit(1);
}
console.log(`supplier: ${supplier[0].code} ${supplier[0].name}`);

const spRows = await sql`
  SELECT id FROM supplier_profiles WHERE supplier_code = ${SUPPLIER_CODE}`;
if (spRows.length === 0) {
  await sql`
    INSERT INTO supplier_profiles (id, supplier_code, barcode_types, brands, remark, creation_date, last_update_date)
    VALUES (${randomId()}, ${SUPPLIER_CODE}, ARRAY['QR CODE']::text[], ARRAY[${BRAND}]::text[], ${REMARK}, now(), now())`;
  console.log(`supplier_profiles: inserted row for ${SUPPLIER_CODE} (brands ${BRAND})`);
} else {
  console.log(`supplier_profiles: row for ${SUPPLIER_CODE} already exists — left untouched`);
}

const brandRows = await sql`
  SELECT id FROM brand_config WHERE brand = ${BRAND}`;
let brandId;
if (brandRows.length === 0) {
  const inserted = await sql`
    INSERT INTO brand_config (id, brand, barcode_types, remark, creation_date, last_update_date)
    VALUES (${randomId()}, ${BRAND}, ARRAY['QR CODE']::text[],
      'OKAYA reel QR decode (scripts/add-okaya-brand-profile.mjs 2026-12-07).', now(), now())
    RETURNING id`;
  brandId = inserted[0].id;
  console.log(`brand_config: created ${BRAND}`);
} else {
  brandId = brandRows[0].id;
  console.log(`brand_config: ${BRAND} already exists — left untouched`);
}

const profileRows = await sql`
  SELECT id FROM qr_code_profiles WHERE brand_config_id = ${brandId} AND active = true`;
if (profileRows.length === 0) {
  await sql`
    INSERT INTO qr_code_profiles (id, brand_config_id, name, qr_template, qr_type,
      date_code_encoding, priority, active, creation_date, last_update_date)
    VALUES (${randomId()}, ${brandId}, ${PROFILE_NAME}, ${TEMPLATE}, 'qrcode',
      'ymd_slash', 1, true, now(), now())`;
  console.log(`qr_code_profiles: inserted ${PROFILE_NAME} (priority 1)`);
} else {
  console.log(`qr_code_profiles: ${BRAND} already has ${profileRows.length} active profile(s) — nothing inserted`);
}

await sql.end();
console.log("done — restart the backend to drop the decode template cache");
