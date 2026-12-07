// Customer-printed label rules + scan decode templates (2026-12): 美的 /
// 中車 / 威邁斯. Three external label_print_rules (label_source='external',
// manual verify_config templates — the customer prints the label, the PDA
// verifies it by reverse-parsing the scanned QR) plus three brand-level
// qr_code_profiles for /scan/decode.
//
// Idempotent — re-running is a no-op (rules matched by name, brand rows by
// brand, profiles by brand's active profile). Follows the OKAYA pattern
// (scripts/add-okaya-brand-profile.mjs).
//
// Rule matching dimension: conditions match po.customer_code (glob, `*` =
// any run) — same as the existing 广东汉立 external rule. Simplified AND
// traditional variants are listed with combinator "or" (the SZ DB stores
// simplified 中车/威迈斯; HK-style data may carry 中車/威邁斯).
//
// NOTE (differences flagged to the owner, NOT silently changed):
// - 美的 template: [UIS] and [Vendar] (vendor name typo?) are kept as
//   custom verify fields `uis` / `vendar` — parsed + displayed, never
//   compared. Confirm the real meaning before relying on them.
// - [cust_item_no] → the field catalog's `cus_item_no`; [datecode] →
//   `date_code`; [delivery date] → `delivery_date` (print column only —
//   external rules never print, so it does not appear in the QR).
//
// Usage (DATABASE_URL points at the target DB):
//   node apps/backend/scripts/add-customer-printed-label-rules.mjs
//
// After running: restart the backend (decode template cache,
// src/decode/cache.ts).

import crypto from "node:crypto";
import postgres from "postgres";
import "dotenv/config";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const sql = postgres(process.env.DATABASE_URL);
const randomId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 24);

// ---------------------------------------------------------------------------
// 1. Brand decode profiles (/scan/decode)
// ---------------------------------------------------------------------------
// parseQrRaw requires the itemId group. 中車 / 威邁斯 QRs carry the WCL item
// no as the identity — captured into itemId (the targets gate compares
// part_no OR wcl_item_no, so WCL keys match).
// 美的 datecode is YYMMDD — passthrough (no date_code_encoding).

const BRANDS = [
  {
    brand: "MIDEA",
    profile: "MIDEA-CP",
    template: "^@U[^@]+@V[^@]+@M(?<itemId>[^@]+)@Q(?<qty>\\d+)@L(?<lotCode>[^@]+)@D(?<dateCode>\\d{6})@$",
    remark:
      "美的 customer-printed QR (2026-12). @U=vendor code, @V=vendor name (owner spec [UIS]/[Vendar] — meaning unconfirmed), @M=customer item no (identity), @Q=qty, @L=lot, @D=YYMMDD datecode.",
  },
  {
    brand: "CRRC",
    profile: "CRRC-CP",
    template: "^\\|(?<dateCode>[^|]+)\\|(?<orderNo>[^|]+)\\|(?<itemId>[^|]+)\\|(?<qty>\\d+)\\|$",
    remark:
      "中車 customer-printed QR (2026-12). |datecode|order_no|wcl_item_no|qty| — the WCL item no is the identity (captured as itemId).",
  },
  {
    brand: "WEIMAES",
    profile: "WEIMAES-CP",
    template: "^(?<orderNo>[^;]+);(?<itemId>[^;]+);(?<qty>\\d+);[^;]+;(?<dateCode>[^;]+)$",
    remark:
      "威邁斯 customer-printed QR (2026-12). order_no;wcl_item_no;qty;cust_item_no;datecode — the WCL item no is the identity (captured as itemId); the 4th segment (customer item no) is not decoded.",
  },
];

for (const b of BRANDS) {
  const brandRows = await sql`
    SELECT id FROM brand_config WHERE brand = ${b.brand}`;
  let brandId;
  if (brandRows.length === 0) {
    const inserted = await sql`
      INSERT INTO brand_config (id, brand, barcode_types, remark, creation_date, last_update_date)
      VALUES (${randomId()}, ${b.brand}, ARRAY['QR CODE']::text[], ${b.remark}, now(), now())
      RETURNING id`;
    brandId = inserted[0].id;
    console.log(`brand_config: created ${b.brand}`);
  } else {
    brandId = brandRows[0].id;
    console.log(`brand_config: ${b.brand} already exists — left untouched`);
  }

  const profileRows = await sql`
    SELECT id FROM qr_code_profiles WHERE brand_config_id = ${brandId} AND active = true`;
  if (profileRows.length === 0) {
    await sql`
      INSERT INTO qr_code_profiles (id, brand_config_id, name, qr_template, qr_type,
        date_code_encoding, priority, active, creation_date, last_update_date)
      VALUES (${randomId()}, ${brandId}, ${b.profile}, ${b.template}, 'qrcode',
        NULL, 1, true, now(), now())`;
    console.log(`qr_code_profiles: inserted ${b.profile} (priority 1)`);
  } else {
    console.log(`qr_code_profiles: ${b.brand} already has ${profileRows.length} active profile(s) — nothing inserted`);
  }
}

// ---------------------------------------------------------------------------
// 2. External label_print_rules (customer-printed verify)
// ---------------------------------------------------------------------------
// Manual verify templates (no derive — there is no print_params mapping on an
// external rule). Templates deliberately do NOT end with a field followed by
// text the capture could swallow; trailing delimiters ARE supported (the
// engine stops the last capture at the trailing literal, fixed 2026-12).

const RULES = [
  {
    name: "美的 customer-printed",
    labelType: "item",
    conditions: { combinator: "and", conditions: [{ field: "customer", operator: "match", value: "*美的*" }] },
    verifyConfig: {
      fields: [
        { key: "uis", role: "custom" },
        { key: "vendar", role: "custom" },
        { key: "cus_item_no" },
        { key: "qty" },
        { key: "lot_code" },
        { key: "date_code" },
      ],
      template: "@U[uis]@V[vendar]@M[cus_item_no]@Q[qty]@L[lot_code]@D[date_code(yymmdd)]@",
      codeField: null,
      codeType: "qr",
    },
    remark:
      "美的 (MIDEA) customer-printed QR verify. [UIS]/[Vendar] kept as custom fields (owner-spec wording; confirm meaning). 2026-12.",
  },
  {
    name: "中車 customer-printed",
    labelType: "item",
    conditions: {
      combinator: "or",
      conditions: [
        { field: "customer", operator: "match", value: "*中车*" },
        { field: "customer", operator: "match", value: "*中車*" },
      ],
    },
    verifyConfig: {
      fields: [
        { key: "date_code" },
        { key: "order_no", role: "custom" },
        { key: "wcl_item_no" },
        { key: "qty" },
      ],
      template: "|[date_code]?|[order_no]?|[wcl_item_no]|[qty]|",
      codeField: null,
      codeType: "qr",
    },
    remark:
      "中車 (CRRC) customer-printed QR verify. datecode raw (format not specified by the owner — soft compare only). 2026-12.",
  },
  {
    name: "威邁斯 customer-printed",
    labelType: "item",
    conditions: {
      combinator: "or",
      conditions: [
        { field: "customer", operator: "match", value: "*威迈斯*" },
        { field: "customer", operator: "match", value: "*威邁斯*" },
      ],
    },
    verifyConfig: {
      fields: [
        { key: "order_no", role: "custom" },
        { key: "wcl_item_no" },
        { key: "qty" },
        { key: "cus_item_no" },
        { key: "date_code" },
      ],
      template: "[order_no];[wcl_item_no];[qty];[cus_item_no];[date_code]",
      codeField: null,
      codeType: "qr",
    },
    remark:
      "威邁斯 (WEIMAES) customer-printed QR verify. [delivery date] is a print column only (external rules never print). 2026-12.",
  },
];

for (const r of RULES) {
  const existing = await sql`
    SELECT id FROM label_print_rules WHERE name = ${r.name}`;
  if (existing.length > 0) {
    console.log(`label_print_rules: ${r.name} already exists — left untouched`);
    continue;
  }
  await sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, label_source, verify_config,
       priority, active, remark, created_date, last_update_date)
    VALUES
      (${randomId()}, ${r.name}, ${r.labelType}, ${sql.json(r.conditions)}::jsonb,
       'external-customer-printed', 'external', ${sql.json(r.verifyConfig)}::jsonb,
       100, true, ${r.remark}, now(), now())`;
  console.log(`label_print_rules: inserted ${r.name} (external, item)`);
}

await sql.end();
console.log("done — restart the backend to drop the decode template cache");
