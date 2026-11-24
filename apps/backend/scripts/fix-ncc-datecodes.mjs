#!/usr/bin/env node
// fix-ncc-datecodes.mjs — one-off data migration (2026-11-24).
//
// Upstream-synced NCC stock carries date_code in YYMM format ("2611" =
// Nov 2026), while canonical storage everywhere downstream of receiving is
// YYWW ("2646" = ISO week 46 of 2026). The batch-field rules (picking scan,
// shelf-exchange preview) compare canonical YYWW codes lexicographically, so
// YYMM rows block scans of physical reels whose labels are newer (observed:
// NCC-EKXJ401ELL560MU25S on E02 — label 4526/WWYY = week 45 2026 vs record
// "2611" treated as week 11).
//
// This script rewrites every NCC-brand row's 4-digit date_code from YYMM to
// canonical YYWW (day = 15th of the month, same convention as the
// yyyymm_midmonth decoder). Rows already canonical (month digits > 12) or
// already journaled are left alone, so the script is safe to re-run.
//
// Tables covered (per-part stock/document data, NOT label-scan truth):
//   inventory_lots            (part_no)
//   receiving_invoice_items   (part_no)
//   receiving_orders          (order-level date_code — only when EVERY
//                              invoice item of the order is an NCC part,
//                              since orders may mix suppliers)
//   picking_packages          (picking_part_no — pick-time source snapshot)
//   pack_scans                (part_no — decoded-label snapshot)
//   internal_transfer_packages(join transfer_item_id → part_no)
// Deliberately untouched: ledger/audit history (inventory_transactions,
// shelf_exchanges), label-scan truth (picking_packages.scanned_*,
// pack_scans raw scans, scanned date codes), and receiving_scan_labels.
//
// Usage (from apps/backend, needs DATABASE_URL):
//   node scripts/fix-ncc-datecodes.mjs            # dry run — prints every change
//   node scripts/fix-ncc-datecodes.mjs --apply    # writes + journals
//
// Every applied change is recorded in the `ncc_datecode_fix` journal table
// (table_name, row_id, old_value, new_value) and re-runs skip journaled rows.

import postgres from "postgres";
import { randomUUID } from "node:crypto";

const APPLY = process.argv.includes("--apply");
const url =
  process.env.DATABASE_URL ??
  "postgresql://warehouse:warehouse@localhost:5432/warehouse_backend";
const sql = postgres(url, { max: 4 });

const JOURNAL_TABLE = "ncc_datecode_fix";

// ISO-8601 week → canonical YYWW — same algorithm as src/db/dateCode.ts
// dateToDateCode (UTC-based).
function dateToDateCode(date) {
  const thursday = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
  const day = (thursday.getUTCDay() + 6) % 7; // Monday = 0
  thursday.setUTCDate(thursday.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const firstDay = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDay + 3);
  const week =
    1 +
    Math.round(
      (thursday.getTime() - firstThursday.getTime()) / (7 * 24 * 3600 * 1000)
    );
  return `${String(thursday.getUTCFullYear() % 100).padStart(2, "0")}${String(week).padStart(2, "0")}`;
}

// YYMM → canonical YYWW. Null when the value is not a 4-digit YYMM code.
// Year window mirrors dateCodeRank: 2000+YY, minus 100 when more than a year
// in the future (date codes never come from the future).
function yymmToYyww(code, now = new Date()) {
  if (!code || !/^\d{4}$/.test(code)) return null;
  const month = Number(code.slice(2, 4));
  if (month < 1 || month > 12) return null; // already a canonical week (>12) — skip
  let year = 2000 + Number(code.slice(0, 2));
  if (year > now.getUTCFullYear() + 1) year -= 100;
  return dateToDateCode(new Date(Date.UTC(year, month - 1, 15)));
}

const norm = (v) => (v ?? "").toUpperCase().replace(/\s+/g, "");

async function main() {
  // NCC brand membership by part keys.
  const nccRows = await sql`SELECT part_no, wcl_item_no FROM parts WHERE brand = 'NCC'`;
  const nccParts = new Set(nccRows.map((r) => norm(r.part_no)));
  const nccWcl = new Set(nccRows.map((r) => norm(r.wcl_item_no)));
  console.log(
    `NCC master parts: ${nccRows.length} rows (${nccParts.size} part_no / ${nccWcl.size} wcl_item_no keys)`
  );
  const isNcc = (partNo, wcl) =>
    (partNo && nccParts.has(norm(partNo))) || (wcl && nccWcl.has(norm(wcl)));

  await sql`CREATE TABLE IF NOT EXISTS ${sql(JOURNAL_TABLE)} (
    id text PRIMARY KEY,
    table_name text NOT NULL,
    row_id text NOT NULL,
    old_value text,
    new_value text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`;
  const journaled = new Set(
    (await sql`SELECT table_name, row_id FROM ${sql(JOURNAL_TABLE)}`).map(
      (j) => `${j.table_name}:${j.row_id}`
    )
  );
  console.log(`Journal rows already applied: ${journaled.size}`);

  // Per-table fetchers return [{table, id, partNo, wcl, dateCode}] candidates.
  const sources = [
    {
      table: "inventory_lots",
      rows: await sql`
        SELECT id, part_no AS "partNo", wcl_item_no AS wcl, date_code AS "dateCode"
        FROM inventory_lots WHERE date_code IS NOT NULL`,
      partOf: (r) => [r.partNo, r.wcl],
    },
    {
      table: "receiving_invoice_items",
      rows: await sql`
        SELECT id, part_no AS "partNo", wcl_item_no AS wcl, date_code AS "dateCode"
        FROM receiving_invoice_items WHERE date_code IS NOT NULL`,
      partOf: (r) => [r.partNo, r.wcl],
    },
    {
      // Order-level date_code — only when EVERY invoice item of the order is
      // an NCC part (orders may mix suppliers; never touch mixed ones).
      table: "receiving_orders",
      rows: await sql`
        SELECT ro.id, ro.date_code AS "dateCode",
               bool_and(replace(upper(rii.part_no), ' ', '') = ANY(${sql.array([...nccParts])})
                        OR replace(upper(rii.wcl_item_no), ' ', '') = ANY(${sql.array([...nccWcl])})) AS "allNcc",
               count(rii.id) AS items
        FROM receiving_orders ro
        JOIN receiving_invoices ri ON ri.receiving_order_id = ro.id
        LEFT JOIN receiving_invoice_items rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.date_code IS NOT NULL
        GROUP BY ro.id, ro.date_code`,
      isCandidate: (r) => Number(r.items) > 0 && r.allNcc === true,
      partOf: () => ["NCC"],
    },
    {
      table: "picking_packages",
      rows: await sql`
        SELECT id, picking_part_no AS "partNo", NULL AS wcl, date_code AS "dateCode"
        FROM picking_packages WHERE date_code IS NOT NULL`,
      partOf: (r) => [r.partNo],
    },
    {
      table: "pack_scans",
      rows: await sql`
        SELECT id, part_no AS "partNo", wcl_item_no AS wcl, date_code AS "dateCode"
        FROM pack_scans WHERE date_code IS NOT NULL`,
      partOf: (r) => [r.partNo, r.wcl],
    },
    {
      table: "internal_transfer_packages",
      rows: await sql`
        SELECT p.id, i.part_no AS "partNo", i.wcl_item_no AS wcl, p.date_code AS "dateCode"
        FROM internal_transfer_packages p
        JOIN internal_transfer_items i ON i.id = p.transfer_item_id
        WHERE p.date_code IS NOT NULL`,
      partOf: (r) => [r.partNo, r.wcl],
    },
  ];

  const changes = [];
  const skippedFuture = [];
  for (const src of sources) {
    for (const r of src.rows) {
      if (src.isCandidate && !src.isCandidate(r)) continue;
      const [partNo, wcl] = src.partOf(r);
      if (src.isCandidate ? false : !isNcc(partNo, wcl)) continue;
      if (journaled.has(`${src.table}:${r.id}`)) continue;
      const next = yymmToYyww(r.dateCode);
      if (next === null) continue; // not a YYMM value (already canonical / non-numeric)
      if (next === r.dateCode) continue;
      changes.push({ table: src.table, id: r.id, old: r.dateCode, next });
    }
  }

  if (!changes.length) {
    console.log("Nothing to change.");
    await sql.end();
    return;
  }
  console.log(`\n${APPLY ? "APPLY" : "DRY RUN"} — ${changes.length} row(s):\n`);
  const byTable = {};
  for (const c of changes) {
    (byTable[c.table] ??= []).push(c);
    console.log(`  ${c.table} ${c.id}: ${c.old} -> ${c.next}`);
  }
  console.log(
    `\nTotals: ${Object.entries(byTable)
      .map(([t, list]) => `${t}=${list.length}`)
      .join(", ")}`
  );

  if (!APPLY) {
    console.log("\nDry run only — re-run with --apply to write.");
    await sql.end();
    return;
  }

  await sql.begin(async (tx) => {
    for (const c of changes) {
      await tx`UPDATE ${tx(c.table)} SET date_code = ${c.next}, last_update_date = now()
                WHERE id = ${c.id}`;
      await tx`INSERT INTO ${tx(JOURNAL_TABLE)} (id, table_name, row_id, old_value, new_value)
              VALUES (${randomUUID()}, ${c.table}, ${c.id}, ${c.old}, ${c.next})`;
    }
  });
  console.log("Applied + journaled.");
  await sql.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
