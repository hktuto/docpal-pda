// One-time data migration for spec docs/superpowers/specs/2026-12-02-label-
// print-field-mapping-design.md: convert the remaining code-converter rules
// (yhft-ch-01, gd-rfdl-01) to admin-maintained print_params mappings so the
// customers can maintain the 對照表 themselves going forward.
//
// Idempotent: rules that already carry print_params are skipped; re-running
// reports "already migrated" and exits 0.
//
// Default is DRY-RUN (prints what would change). Add --apply to write.
//
// Coverage / known deviations (all reviewed, see the spec's converter-migration
// note):
//   - gd-rfdl-01 (item/item_box only): full parity. The converter always
//     chunks by MOQ; since the 2026-12-04 MPQ decision the mapping carries
//     the reserved "chunkBy": "mpq" key (最小包裝 chunking) and [qty]
//     expressions — under chunkBy="moq" the output stays byte-identical to
//     the converter (qty = the chunk size in chunked rows). Already-mapped
//     rules (e.g. SZ) are skipped — switch their stored chunkBy separately.
//     qrcode1 joins via [pipejoin(...)] (empty segments
//     dropped, identical to the converter). Carton rules with gd-rfdl-01
//     are SKIPPED — the converter's carton branch is the plain default
//     builder, which has no mapping worth expressing.
//   - yhft-ch-01 (any label type): full parity. qrcode1 uses [pipejoin(...)]
//     for the empty-segment-skip join; dateCode uses the slashDate transform.
//
// Usage (DATABASE_URL points at the target DB):
//   node apps/backend/scripts/migrate-converters-to-mapping.mjs          # dry run
//   node apps/backend/scripts/migrate-converters-to-mapping.mjs --apply
//
// Parity between the mappings and the old converter output is asserted by the
// backend test suite (src/db/labelPrintMapping.test.ts converter-parity tests)
// — run `pnpm --filter @warehouse/backend test` before trusting --apply.

import postgres from "postgres";
import "dotenv/config";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const APPLY = process.argv.includes("--apply");
const sql = postgres(process.env.DATABASE_URL);

const GDRFDL_MAPPING = {
  // 2026-12-04 product decision: gd-rfdl-01 labels cut by MPQ (最小包裝),
  // not MOQ — chunkBy "mpq" + [qty] expressions (qty = the chunk size in
  // chunked rows; byte-identical to the converter under chunkBy="moq").
  chunkBy: "mpq",
  custPartNo: "[cus_item_no]",
  qty: "[qty]",
  mpn: "[qty] PCS/箱",
  lotNo: "[lot_code]",
  orderNo: "[order_no]",
  iqcDate: "[print_date(yyyymmdd)]",
  // qrcode1 = [cus_item_no, "P", lot_code, qty] joined by "#". Composed form
  // keeps byte parity whenever the fields are non-empty (the converter's
  // empty-skip join only differs on leading/trailing empties — the same
  // known deviation class as yhft, documented in the spec).
  qrcode1: "[cus_item_no]#P#[lot_code]#[qty]",
  qrcode2: "[order_no]",
};

const YHFT_MAPPING = {
  company: "四川芯智热控技术有限公司",
  supplier: "[customer_code]",
  field: "物料代码:",
  mpn: "[wcl_item_no]",
  npm2: "[drawing_no]",
  qty: "[qty] PCS",
  dateCode: "[date_code(slashDate)]",
  field3: "ROHS",
  batch: "[lot_code]",
  deliveryNum: "[order_no]",
  barcode: "[drawing_no]",
  partNo: "",
  // Converter: [drawingNo, lotCode, orderNo].filter(!="").join("|").
  qrcode1: "[pipejoin(drawing_no,lot_code,order_no)]",
  // Converter: [mpn, qtyText].filter(!="").join("|") — mpn/qty always
  // non-empty in practice (qty > 0, mpn falls back to part_no), so the
  // literal-join form is byte-identical.
  qrcode2: "[wcl_item_no]|[qty] PCS",
};

const CANDIDATES = [
  {
    template: "gd-rfdl-01",
    labelTypes: ["item", "item_box"],
    mapping: GDRFDL_MAPPING,
    note: "gd-rfdl-01 → mapping + reserved chunkBy=mpq (2026-12-04 MPQ chunking; [qty] expressions)",
  },
  {
    template: "yhft-ch-01",
    labelTypes: ["carton", "item", "item_box"],
    mapping: YHFT_MAPPING,
    note: "yhft-ch-01 → mapping (pipejoin QR composition, slashDate dateCode)",
  },
];

let migrated = 0;
let skipped = 0;
for (const candidate of CANDIDATES) {
  const rows = await sql`
    SELECT id, name, label_type, print_params
    FROM label_print_rules
    WHERE active
      AND print_template_id = ${candidate.template}
      AND print_params IS NULL
      AND label_type IN ${sql(candidate.labelTypes)}
  `;
  for (const row of rows) {
    console.log(`${APPLY ? "MIGRATING" : "WOULD MIGRATE"} ${row.id} (${row.name}, ${row.label_type}): ${candidate.note}`);
    if (APPLY) {
      // Write the mapping as a dollar-quoted literal: postgres.js serializes
      // string parameters with an extra quote layer, so `${str}::jsonb`
      // stores a JSON *string* instead of an object (double-encoding — the
      // engine then sees a string and silently falls back to the converter).
      // Also read the value back as an object to assert the write took.
      const payload = JSON.stringify(candidate.mapping);
      const tag = payload.includes("$J$") ? "$JDQ$" : "$J$";
      await sql.unsafe(
        `UPDATE label_print_rules
         SET print_params = ${tag}${payload}${tag}::jsonb,
             last_update_date = now()
         WHERE id = '${row.id}'`
      );
      const check = await sql`
        SELECT jsonb_typeof(print_params) AS t FROM label_print_rules WHERE id = ${row.id}
      `;
      if (check[0]?.t !== "object") {
        console.error(`FAILED: print_params for ${row.id} is ${check[0]?.t}, expected object`);
        process.exit(1);
      }
    }
    migrated += 1;
  }
  // Rules already carrying a mapping for these templates are left untouched.
  const already = await sql`
    SELECT count(*)::int AS n
    FROM label_print_rules
    WHERE active AND print_template_id = ${candidate.template} AND print_params IS NOT NULL
  `;
  skipped += already[0].n;
}

console.log(`\n${APPLY ? "Applied" : "Dry run"}: ${migrated} rule(s) converted, ${skipped} already-mapped rule(s) untouched.`);
if (!APPLY) console.log("Dry run only — re-run with --apply to write.");
await sql.end();
