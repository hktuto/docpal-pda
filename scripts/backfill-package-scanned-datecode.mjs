#!/usr/bin/env node
// One-off batch backfill (owner-approved 2026-12-11): stamp scanned_date_code
// on existing KOA-type picking_packages. New scans already stamp it via
// scannedFieldsWithLotDate (picking.ts, commit 16092945 / SZ2612-0152 scan-
// truth fix) — but packages scanned BEFORE that fix have scanned_date_code
// NULL while scanned_lot_code landed, so the scan truth is incomplete for the
// consumers that prefer scanned_date_code (pack, label-apply, cancel, Excel).
//
// Target rows: picking_packages WHERE scanned_date_code IS NULL AND
// scanned_lot_code IS NOT NULL — the brand is resolved from parts
// (wcl_item_no = picking_part_no, the SAME lookup scannedFieldsWithLotDate
// uses at scan time) and the exact date decoded with the PRODUCTION
// resolvers (lotExactDate: KOA month counter + day, NCC/COPAL/NIDEC ymmdd —
// via apps/backend/scripts/backfill-scanned-datecode-decode.ts through tsx),
// then converted to canonical YYWW like the scan boundary does.
//
// Cautious pattern (mirrors scripts/retry-receiving-order-clear.mjs):
//   --detect  dry-run — list the rows that WOULD change + the resolved date,
//             and every skipped row with its reason (brand unknown / lot not
//             decodable / not a lot-decodable brand). No writes.
//   run mode  backs up the full target rows to a JSON dump in the gitignored
//             backups dir, then updates per row (guarded by
//             `scanned_date_code IS NULL` — never overwrites a value), and
//             verifies the remaining-NULL count afterwards.
//
// Usage:
//   node scripts/backfill-package-scanned-datecode.mjs <DATABASE_URL> --detect [--limit N]
//   node scripts/backfill-package-scanned-datecode.mjs <DATABASE_URL> [--dry-run] [--limit N]
//   node scripts/backfill-package-scanned-datecode.mjs postgres://warehouse:warehouse@192.168.3.99:5432/warehouse_backend --detect
//
// Backups: apps/backend/scripts/allocation-backups/<timestamp>-backfill-scanned-datecode/packages.json
// (gitignored) — the full pre-change rows of everything this run updates.

import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const require = createRequire(new URL("../apps/backend/package.json", import.meta.url));
const postgres = require("postgres");

const ROOT = path.dirname(fileURLToPath(import.meta.url)); // repo-root scripts/
const BACKUP_DIR = path.join(ROOT, "../apps/backend/scripts/allocation-backups");

const args = process.argv.slice(2);
const detect = args.includes("--detect");
const dryRun = args.includes("--dry-run");
const limitFlag = args.indexOf("--limit");
const limit = limitFlag >= 0 ? Number(args[limitFlag + 1]) : undefined;
const [connectionString] = args.filter((a, i) => !a.startsWith("--") && (limitFlag < 0 || i !== limitFlag + 1));
if (!connectionString) {
  console.error(
    "Usage:\n" +
      "  node scripts/backfill-package-scanned-datecode.mjs <DATABASE_URL> --detect [--limit N]\n" +
      "  node scripts/backfill-package-scanned-datecode.mjs <DATABASE_URL> [--dry-run] [--limit N]"
  );
  process.exit(1);
}

const sql = postgres(connectionString, { max: 1 });

/** Target rows + brand (same brand lookup as scannedFieldsWithLotDate:
 *  MIN(brand) FROM parts WHERE wcl_item_no = the scanned part). */
async function loadTargets() {
  const rows = await sql`
    SELECT pp.id, pp.picking_order_id AS "pickingOrderId", pp.picking_item_id AS "pickingItemId",
           pp.picking_part_no AS "pickingPartNo", pp.source_type AS "sourceType", pp.source_id AS "sourceId",
           pp.qty, pp.date_code AS "dateCode", pp.lot_code AS "lotCode", pp.scanned_lot_code AS "scannedLotCode",
           pp.created_date AS "createdDate",
           (SELECT MIN(p.brand) FROM parts p WHERE p.wcl_item_no = pp.picking_part_no) AS brand
    FROM picking_packages pp
    WHERE pp.scanned_date_code IS NULL AND pp.scanned_lot_code IS NOT NULL AND pp.scanned_lot_code <> ''
    ORDER BY pp.created_date, pp.id
    ${limit && Number.isFinite(limit) && limit > 0 ? sql`LIMIT ${limit}` : sql``}`;
  return rows;
}

/** KOA month-counter periods from the DB (the decoder falls back to the
 *  built-in defaults when the table is empty). */
async function loadPeriods() {
  const rows = await sql`
    SELECT encoding, direction, counter_from AS "counterFrom", counter_to AS "counterTo",
           to_char(period_start, 'YYYY-MM-DD') AS "periodStart"
    FROM date_code_counter_periods ORDER BY period_start`;
  return rows;
}

/** Decode through the production resolvers (tsx runner, stdin JSON). */
function decode(periods, targets) {
  const tsxCli = require.resolve("tsx/cli", { paths: [path.join(ROOT, "../apps/backend")] });
  const payload = JSON.stringify({
    periods,
    items: targets.map((t) => ({ id: t.id, brand: t.brand, lotCode: t.scannedLotCode })),
  });
  const res = spawnSync(process.execPath, [tsxCli, "scripts/backfill-scanned-datecode-decode.ts"], {
    cwd: path.join(ROOT, "../apps/backend"),
    input: payload,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: process.env,
  });
  if (res.status !== 0) {
    throw new Error(`decoder exited ${res.status}: ${(res.stderr || res.stdout || "").slice(0, 2000)}`);
  }
  const out = JSON.parse(res.stdout);
  const byId = new Map(out.results.map((r) => [r.id, r]));
  return targets.map((t) => ({ target: t, ...byId.get(t.id) }));
}

async function backupRows(rows, backupDir) {
  fs.mkdirSync(backupDir, { recursive: true });
  const ids = rows.map((r) => r.id);
  const full = await sql`SELECT * FROM picking_packages WHERE id IN ${sql(ids)}`;
  const file = path.join(backupDir, "packages.json");
  fs.writeFileSync(file, JSON.stringify({ savedAt: new Date().toISOString(), rows: full }, null, 2));
  return file;
}

try {
  const targets = await loadTargets();
  const periods = await loadPeriods();
  const decoded = targets.length ? decode(periods, targets) : [];

  const resolvable = decoded.filter((d) => d.canonical);
  const skipped = decoded.filter((d) => !d.canonical);

  console.log(
    `${targets.length} package(s) with a scanned lot but no explicit scanned_date_code — ` +
      `${resolvable.length} resolvable, ${skipped.length} skipped.`
  );

  if (detect) {
    if (resolvable.length) {
      console.log("\nWould stamp (scanned_date_code ← canonical YYWW from the scanned lot):");
      for (const d of resolvable) {
        const t = d.target;
        console.log(
          `  ${t.id}  part=${t.pickingPartNo}  brand=${t.brand}  lot=${t.scannedLotCode}` +
            `  date_code=${t.dateCode ?? "NULL"} → ${d.canonical}${t.dateCode && t.dateCode !== d.canonical ? "  (differs from stored date_code)" : ""}`
        );
      }
    }
    if (skipped.length) {
      const byReason = new Map();
      for (const d of skipped) {
        const key = d.error;
        if (!byReason.has(key)) byReason.set(key, []);
        byReason.get(key).push(d.target);
      }
      console.log("\nSkipped (reported, never forced):");
      for (const [reason, rows] of byReason) {
        console.log(`  ${reason}: ${rows.length} row(s)`);
        for (const t of rows.slice(0, 10)) {
          console.log(`    ${t.id}  part=${t.pickingPartNo}  brand=${t.brand ?? "NULL"}  lot=${t.scannedLotCode}`);
        }
        if (rows.length > 10) console.log(`    … ${rows.length - 10} more`);
      }
    }
    process.exit(0);
  }

  if (resolvable.length === 0) {
    console.log("\nNothing to backfill on this database.");
    process.exit(0);
  }

  const backupDir = path.join(BACKUP_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-backfill-scanned-datecode`);
  const backupFile = await backupRows(resolvable.map((d) => d.target), backupDir);
  console.log(`BACKUP ${resolvable.length} pre-change row(s) → ${path.relative(process.cwd(), backupFile)}`);

  if (dryRun) {
    console.log(`\nDry-run — would update ${resolvable.length} row(s) on this database.`);
    process.exit(0);
  }

  await sql.begin(async (tx) => {
    for (const d of resolvable) {
      await tx`
        UPDATE picking_packages
        SET scanned_date_code = ${d.canonical}, last_update_date = now()
        WHERE id = ${d.target.id} AND scanned_date_code IS NULL`;
    }
  });
  console.log(`UPDATED ${resolvable.length} row(s).`);

  // Verify: re-run the target query — only the unresolvable skips may remain.
  const remaining = await loadTargets();
  const stillResolvable = remaining.length ? decode(periods, remaining).filter((d) => d.canonical) : [];
  console.log(
    `VERIFY — remaining target rows: ${remaining.length}` +
      (stillResolvable.length ? ` ⚠ ${stillResolvable.length} still resolvable (should be 0)` : " — all resolvable rows stamped")
  );
  if (stillResolvable.length) process.exitCode = 1;
} catch (err) {
  console.error("Failed:", err.message);
  process.exitCode = 1;
} finally {
  await sql.end();
}
