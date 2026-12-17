#!/usr/bin/env node
// BUG-077 one-off data repair (2026-12-17 manual date-code report).
//
// picking_packages rows sourced from the receiving enclave used to copy the
// receiving line's RAW label-format date code (HK wwyy "5026") into
// date_code — a column every reader treats as canonical YYWW. The admin
// picking records then rendered the flipped reading ("2650"). New writes are
// canonicalized in code (picking.ts canonicalEnclaveDateCode); this script
// repairs the HISTORICAL rows.
//
// Safe rule: only rows whose date_code is an EXACT raw copy of the source
// receiving line's code are touched (case-C rows intentionally carry the
// scanned/older code and must not be rewritten), and the swap only applies
// when the swapped reading is a plausible canonical week code (year 15–27,
// week 01–53) — the same guard as backend canonicalEnclaveDateCode, so
// canonical-shaped legacy values pass through untouched.
//
// Usage:
//   node scripts/repair-package-enclave-datecode.mjs --database "<DATABASE_URL>" [--apply]
// Dry-run by default: prints the rows it would change. --apply performs the
// UPDATE (run on the warehouse instance / against the production DB URL).
import postgres from "postgres";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const dbUrl = args[args.indexOf("--database") + 1];
if (!dbUrl) {
  console.error("usage: node scripts/repair-package-enclave-datecode.mjs --database <DATABASE_URL> [--apply]");
  process.exit(1);
}
const sql = postgres(dbUrl, { max: 1 });

const rows = await sql`
  SELECT p.id, p.picking_order_id AS "orderId", p.picking_part_no AS "part",
         p.date_code AS dc, rii.date_code AS "riiDc",
         right(rii.date_code, 2) || left(rii.date_code, 2) AS canonical
  FROM picking_packages p
  JOIN receiving_invoice_items rii ON rii.id = p.source_id AND p.source_type = 'receiving_invoice_item'
  WHERE p.date_code ~ '^[0-9]{4}$'
    AND p.date_code = rii.date_code
    AND left(rii.date_code, 2) BETWEEN '01' AND '53'
    AND right(rii.date_code, 2) BETWEEN '15' AND '27'`;

if (rows.length === 0) {
  console.log("nothing to repair");
} else {
  console.log(JSON.stringify(rows, null, 1));
  if (apply) {
    const ids = rows.map((r) => r.id);
    const upd = await sql`
      UPDATE picking_packages SET date_code = (right(date_code, 2) || left(date_code, 2)),
             last_update_date = now()
      WHERE id IN ${sql(ids)}`;
    console.log(`updated ${upd.count} rows`);
  } else {
    console.log(`${rows.length} row(s) would be updated — rerun with --apply`);
  }
}
await sql.end();
