// convert-ncc-datecodes-after-restore.ts — nightly post-restore NCC date-code
// conversion (owner request 2026-12-17).
//
// The upstream stock re-import writes NCC lots (wcl_item_no LIKE 'NCC%' —
// covers NCC+/NCC- variants) with MMYY date codes ("0425" = April 2025),
// while canonical storage everywhere downstream of receiving is YYWW
// ("2514" = ISO week 14 of 2025). Every other brand arrives canonical. The
// nightly wipe/restore automation therefore needs one more step AFTER the
// restore: rewrite NCC MMYY rows to canonical YYWW (day = 15th of the month —
// owner decision 2026-12-17: the yymm render maps week→month via the week's
// Monday, so a 1st-of-month anchor rendered Thu–Sun 1sts as the previous
// month; the 15th's week is always Mon 9–15 inside the month, verified
// 12/12 months for 2026).
//
// Detection (owner rule, no ambiguity in the observed data — see
// src/db/nccDateCodeConvert.ts, the tested implementation):
//   MMYY      first pair 01–12 (month) AND second pair 13–32 (year 2013–2032)
//             → convert to that month's 15th → YYWW via the PRODUCTION helper
//             dateToDateCode (src/db/dateCode.ts — no week math copied here).
//   YYWW      first pair 13–99 (existing data's YYWW years are ≥14) with
//             week digits 01–53 → already canonical, skipped.
//   unparseable  anything else (e.g. "1111": month 11 but year 11 < 13) is
//             LISTED and left untouched — never guessed.
// Idempotent: a converted row is YYWW, so a re-run classifies it as yyww and
// skips it — no journal table needed (unlike the one-off fix-ncc-datecodes.mjs).
//
// UPSTREAM-SYNC GATE (owner condition) — the conversion only runs when the
// upstream actually synced something after our pre-wipe backup:
//   SELECT max(last_update_date) FROM inventory_lots
//   + count(*) of rows with last_update_date > --after (the backup instant
//   the GPD schedule passes, e.g. the same day's 20:30 HKT backup time).
// If no row is newer than the backup instant the upstream did not sync new
// data: the script prints「upstream 沒有 sync 新數據」and exits with code 3 —
// it does NOT notify anyone itself; the scheduler layer turns the non-zero
// exit into the owner notification. Rows skipped as unchanged do not fail.
//
// Nightly order (HKT): 20:30 reconcile backup → 21:00 upstream wipe/re-import
// → 21:30 reconcile restore → LAST this conversion. It must run AFTER the
// restore: both restore scripts match lots by business key, which includes
// date_code — converting earlier would orphan the pre-wipe snapshot keys.
// Caveat on the gate: the restore itself stamps last_update_date = now() on
// the rows it writes, so a restore with writes satisfies the gate even on a
// night the upstream pushed nothing new. The report prints both the count and
// max(last_update_date) so the scheduler log always shows what the gate saw.
//
// Scope (owner): inventory_lots only. scanned_date_code is NOT touched: the
// column the restore flow stamps lives on picking_packages (label scan truth,
// deliberately left as-scanned by fix-ncc-datecodes.mjs) — verified on the
// remotes 2026-12-17 that every NCC value there is already canonical YYWW
// (plus a few garbage scans like '0'/'50207' that are not date codes at all),
// and inventory_lot_sources carries no date-code column and no NCC rows.
//
// Usage (from apps/backend):
//   node_modules/.bin/tsx scripts/convert-ncc-datecodes-after-restore.ts \
//     --warehouse hk --after 2026-12-17T12:30:00Z            # dry run
//   ... --apply                                              # write
//
//   --warehouse hk|sz|sh   target the warehouse's remote DB (endpoint map
//                          below; DATABASE_URL env or --url wins)
//   --after <ISO>          backup instant for the sync gate (required for
//                          scheduled runs; invalid/missing → exit 2)
//   --skip-sync-check      manual data-state runs only — bypasses the gate
//                          (scheduled runs must always pass --after)
//   --apply                write (default is dry run; dry run only SELECTs)
//
// Exit codes: 0 converted / nothing to do · 1 unexpected error ·
//             2 usage error · 3 upstream did not sync (notify owner).
// Targeted tests: src/db/nccDateCodeConvert.test.ts.

import postgres from "postgres";
import {
  classifyDateCode,
  mmyyToYyww,
  syncGateDecision,
} from "../src/db/nccDateCodeConvert.js";

const WAREHOUSE_URLS: Record<string, string> = {
  hk: "postgresql://warehouse:warehouse@192.168.3.99:5432/warehouse_backend",
  sz: "postgresql://warehouse:warehouse@192.168.6.99:5432/warehouse_backend",
  sh: "postgresql://warehouse:warehouse@192.168.36.99:5432/warehouse_backend",
};

const argVal = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

const APPLY = hasFlag("apply");
const SKIP_GATE = hasFlag("skip-sync-check");
const warehouse = argVal("warehouse");
const afterRaw = argVal("after");
const url =
  process.env.DATABASE_URL ?? argVal("url") ?? (warehouse && WAREHOUSE_URLS[warehouse]) ?? undefined;

function usage(message?: string): never {
  if (message) console.error(`ERROR: ${message}`);
  console.error(
    `usage: tsx scripts/convert-ncc-datecodes-after-restore.ts [--warehouse hk|sz|sh | --url <conn>] [--after <ISO>] [--skip-sync-check] [--apply]`
  );
  process.exit(2);
}

if (!url) usage("no database target — pass --warehouse hk|sz|sh, --url, or set DATABASE_URL");
if (warehouse && !WAREHOUSE_URLS[warehouse]) usage(`unknown warehouse '${warehouse}' (hk|sz|sh)`);
if (warehouse) console.log(`warehouse: ${warehouse}`);

let after: Date | undefined;
if (afterRaw !== undefined) {
  after = new Date(afterRaw);
  if (Number.isNaN(after.getTime())) usage(`--after is not a valid ISO timestamp: ${afterRaw}`);
} else if (!SKIP_GATE) {
  usage("scheduled runs must pass --after <ISO> (the backup instant); use --skip-sync-check only for manual data-state runs");
}

const sql = postgres(url!, { max: 4 });
const redacted = url!.replace(/:\/\/([^:]+):[^@]+@/, "://$1:***@");
console.log(`target: ${redacted}`);
console.log(`mode  : ${APPLY ? "APPLY" : "DRY RUN"}\n`);

interface Candidate {
  id: string;
  part_no: string;
  wcl_item_no: string | null;
  date_code: string;
  shelf_code: string | null;
  lot_code: string | null;
}

function fail(code: number, message: string): never {
  console.error(`\n${message}`);
  void sql.end();
  process.exit(code);
}

try {
  // ---- upstream-sync gate (owner condition) --------------------------------
  if (!SKIP_GATE) {
    const [gate] = await sql<{ max_lud: Date | null; n_after: number }[]>`
      SELECT max(last_update_date) AS max_lud,
             count(*) FILTER (WHERE last_update_date > ${after!})::int AS n_after
      FROM inventory_lots`;
    const decision = syncGateDecision(gate.max_lud, gate.n_after, after!);
    console.log(`sync gate: ${decision.reason}`);
    if (!decision.proceed) {
      console.log(`\nNCC date-code conversion SKIPPED — notify owner: upstream 沒有 sync 新數據 (backup ${after!.toISOString()}).`);
      await sql.end();
      process.exit(3);
    }
  } else {
    console.log("sync gate: SKIPPED (--skip-sync-check)\n");
  }

  // ---- classify NCC lots ----------------------------------------------------
  const rows = await sql<Candidate[]>`
    SELECT id, part_no, wcl_item_no, date_code, shelf_code, lot_code
    FROM inventory_lots
    WHERE wcl_item_no LIKE 'NCC%' AND date_code IS NOT NULL
    ORDER BY id`;
  const nullCode = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM inventory_lots WHERE wcl_item_no LIKE 'NCC%' AND date_code IS NULL`;

  const changes: Candidate[] = [];
  const unparseable: Candidate[] = [];
  let yywwSkipped = 0;
  for (const r of rows) {
    const c = classifyDateCode(r.date_code);
    if (c.kind === "mmyy") changes.push(r);
    else if (c.kind === "unparseable") unparseable.push(r);
    else yywwSkipped++;
  }

  console.log(`NCC lots (wcl_item_no LIKE 'NCC%'): ${rows.length} with date_code, ${nullCode[0].n} NULL (skipped)`);
  console.log(`  MMYY → convert : ${changes.length}`);
  console.log(`  YYWW already   : ${yywwSkipped} (skipped)`);
  console.log(`  unparseable    : ${unparseable.length} (listed below, untouched)`);
  for (const r of changes)
    console.log(`  convert ${r.date_code} -> ${mmyyToYyww(r.date_code)}  lot ${r.id} ${r.part_no} shelf=${r.shelf_code ?? "-"} lot=${r.lot_code ?? "-"}`);
  for (const r of unparseable)
    console.log(`  UNPARSEABLE '${r.date_code}'  lot ${r.id} ${r.part_no} shelf=${r.shelf_code ?? "-"} lot=${r.lot_code ?? "-"} — left untouched, report to owner`);
  console.log(
    `\nTotals: convert=${changes.length}, alreadyYYWW=${yywwSkipped}, unparseable=${unparseable.length}, nullDateCode=${nullCode[0].n}`
  );

  if (!changes.length) {
    console.log("\nNothing to convert.");
    await sql.end();
    process.exit(0);
  }
  if (!APPLY) {
    console.log("\nDRY RUN — nothing written. Re-run with --apply to write.");
    await sql.end();
    process.exit(0);
  }

  // ---- apply: one transaction, guarded per-row ------------------------------
  await sql.begin(async (tx) => {
    let updated = 0;
    for (const r of changes) {
      const next = mmyyToYyww(r.date_code);
      const res = await tx`
        UPDATE inventory_lots SET date_code = ${next}, last_update_date = now()
        WHERE id = ${r.id} AND date_code = ${r.date_code}`;
      updated += res.count;
    }
    if (updated !== changes.length)
      throw new Error(`expected ${changes.length} updates, ${updated} applied — concurrent change, aborting`);
  });
  console.log(`\nAPPLIED — ${changes.length} NCC lot date code(s) converted MMYY -> YYWW.`);
  await sql.end();
  process.exit(0);
} catch (err) {
  fail(1, `FAILED — nothing committed: ${(err as Error).message ?? err}`);
}
