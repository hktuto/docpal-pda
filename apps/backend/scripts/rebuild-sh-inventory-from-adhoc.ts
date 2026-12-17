// rebuild-sh-inventory-from-adhoc.ts — SH inventory rebuild from the
// ad_hoc_put_aways audit (owner-approved 2026-12-18).
//
// SH remote (192.168.36.99/warehouse_backend) had its inventory layer wiped
// externally (lots / ledger / allocations all empty) while the order layer
// stayed intact, and upstream confirmed it will NOT re-push SH inventory.
// The only intact rebuild source is the ad_hoc_put_aways audit: 80 batches /
// 1636 items (2026-12-02 → 2026-12-16), Σ total_qty = 10,213,598.
//
// The replay uses the REAL credit logic (src/db/adhocReplay.ts over
// creditLotTx) — see that module's doc for why it does not call
// commitAdHocPutAway itself. Idempotent: a batch whose ledger key
// (inventory_transactions.reference_type='ad_hoc_put_away' +
// reference_id=<original batch id>) already exists is SKIPPED, so a re-run
// never double-credits. One transaction per batch.
//
// Usage (from apps/backend):
//   node_modules/.bin/tsx scripts/rebuild-sh-inventory-from-adhoc.ts          # dry run
//   node_modules/.bin/tsx scripts/rebuild-sh-inventory-from-adhoc.ts --apply  # write
//   --warehouse sh (default) | --url <conn> | DATABASE_URL env
//   --limit <n> / --batch-id <id>  subset the batches (dry-run / spot checks)
//
// Dry-run exits non-zero (code 4) when the snapshot numbers do not reconcile
// (per-batch item_count/total_qty mismatches, Σ item qty ≠ Σ total_qty, or
// parts/shelves/actors missing) — nothing is written either way.

import { createDb } from "../src/db/client.js";
import {
  inventoryLotTotals,
  loadReplayBatches,
  matchSnapshotParts,
  missingActorIds,
  replayBatch,
  replayedLedgerCount,
  type AdHocReplayBatch,
} from "../src/db/adhocReplay.js";
import { shelves } from "../src/db/schema/master.js";
import { sql } from "drizzle-orm";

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
const warehouse = argVal("warehouse") ?? "sh";
const url = process.env.DATABASE_URL ?? argVal("url") ?? WAREHOUSE_URLS[warehouse];
const limit = argVal("limit") ? Number(argVal("limit")) : undefined;
const batchId = argVal("batch-id");
// Owner cutoff (2026-12-18, SH amendment): only batches whose created_date
// falls AFTER this instant are replenished — everything earlier stays out
// (owner: 「只要補 HKT 2026/12/15 14:37 後的庫存，其它都不用補回」). Optional
// --after <ISO> overrides; HKT = UTC+8 so 14:37 HKT = 06:37Z.
const afterRaw = argVal("after");
const after = afterRaw ? new Date(afterRaw) : undefined;

if (!url || !WAREHOUSE_URLS[warehouse]) {
  console.error(`ERROR: unknown warehouse '${warehouse}' and no --url/DATABASE_URL`);
  process.exit(2);
}
if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
  console.error(`ERROR: --limit must be a positive number`);
  process.exit(2);
}
if (afterRaw !== undefined && (Number.isNaN(after!.getTime()))) {
  console.error(`ERROR: --after is not a valid ISO timestamp: ${afterRaw}`);
  process.exit(2);
}

const { sql: pg, db } = createDb(url);
const redacted = url.replace(/:\/\/([^:]+):[^@]+@/, "://$1:***@");
console.log(`target: ${redacted}`);
console.log(`mode  : ${APPLY ? "APPLY" : "DRY RUN"}\n`);

try {
  const all = await loadReplayBatches(db);
  let batches = all;
  const excludedByCutoff = after ? all.filter((b) => b.createdDate <= after!).length : 0;
  if (after) batches = batches.filter((b) => b.createdDate > after!);
  if (batchId) batches = batches.filter((b) => b.id === batchId);
  if (limit !== undefined) batches = batches.slice(0, limit);
  if (after)
    console.log(
      `cutoff : created_date > ${after.toISOString()} — ${excludedByCutoff} batch(es) EXCLUDED (owner: 補 cutoff 後庫存)`
    );

  const already = new Map<string, number>(); // batch id → replayed ledger rows
  for (const b of batches) already.set(b.id, await replayedLedgerCount(db, b.id));
  const todo = batches.filter((b) => (already.get(b.id) ?? 0) === 0);
  const done = batches.filter((b) => (already.get(b.id) ?? 0) > 0);

  // ---- reconciliation -------------------------------------------------------
  const problems: string[] = [];
  const sumItemsLen = batches.reduce((s, b) => s + b.items.length, 0);
  const sumItemCount = batches.reduce((s, b) => s + b.itemCount, 0);
  const sumBatchQty = batches.reduce((s, b) => s + b.totalQty, 0);
  const sumItemQty = batches.reduce((s, b) => s + b.items.reduce((s2, i) => s2 + (i.qty ?? 0), 0), 0);
  for (const b of batches) {
    if (b.itemCount !== b.items.length)
      problems.push(`batch ${b.id}: item_count=${b.itemCount} but ${b.items.length} items stored`);
    if (b.totalQty !== b.items.reduce((s, i) => s + (i.qty ?? 0), 0))
      problems.push(`batch ${b.id}: total_qty=${b.totalQty} but items sum to ${b.items.reduce((s, i) => s + (i.qty ?? 0), 0)}`);
  }
  if (sumItemCount !== sumItemsLen) problems.push(`Σ item_count=${sumItemCount} ≠ Σ stored items=${sumItemsLen}`);
  if (sumBatchQty !== sumItemQty) problems.push(`Σ total_qty=${sumBatchQty} ≠ Σ item qty=${sumItemQty}`);

  const missingShelves: string[] = [];
  const shelfCodes = [...new Set(batches.map((b) => b.shelfCode))];
  for (const code of shelfCodes) {
    const hit = await db.select({ code: shelves.code }).from(shelves).where(sql`${shelves.code} = ${code}`).limit(1);
    if (!hit.length) missingShelves.push(code);
  }
  if (missingShelves.length) problems.push(`shelves missing: ${missingShelves.join(", ")}`);

  const actorIds = [...new Set(batches.map((b) => b.actorId))];
  const badActors = await missingActorIds(db, actorIds);
  if (badActors.length) problems.push(`actors missing from users: ${badActors.join(", ")}`);

  // Same identity rule as the original commit (matchSnapshotParts): a snapshot
  // key that matches no parts-master row would have failed part_not_found on
  // the original commit — list any that no longer resolve.
  const missingParts: { key: string; batchId: string }[] = [];
  for (const b of batches) {
    const matchedNorm = new Set(
      (await matchSnapshotParts(db, b.items)).flatMap((p) => [p.partNo, p.wclItemNo])
    );
    for (const it of b.items) {
      const hit = matchedNorm.has(it.partNo) || (it.wclItemNo ? matchedNorm.has(it.wclItemNo) : false);
      if (!hit) missingParts.push({ key: it.partNo, batchId: b.id });
    }
  }
  if (missingParts.length)
    problems.push(`items whose part identity matches no parts-master row: ${missingParts.length}`);

  const lotKeys = new Set<string>();
  for (const b of batches)
    for (const it of b.items)
      lotKeys.add(JSON.stringify([it.partNo, b.shelfCode, it.dateCode, it.lotCode, it.coo, it.cow, b.orgId, b.subInventoryCode]));

  console.log(`batches read        : ${batches.length}${batchId ? ` (filtered by --batch-id)` : ""}${limit ? ` (limit ${limit})` : ""}${after ? ` (created_date > ${after.toISOString()})` : ""}`);
  console.log(`  already replayed  : ${done.length} (ledger rows present — will be skipped)`);
  console.log(`  to replay         : ${todo.length}`);
  console.log(`items               : ${sumItemsLen} stored (item_count Σ ${sumItemCount})`);
  console.log(`Σ total_qty         : ${sumBatchQty}`);
  console.log(`Σ item qty          : ${sumItemQty}`);
  console.log(`distinct lot keys   : ${lotKeys.size} → inventory_lots rows after replay (minus merges with pre-existing lots: ${JSON.stringify(await inventoryLotTotals(db))})`);
  console.log(`distinct shelves    : ${shelfCodes.length} (${shelfCodes.sort().join(", ")})`);
  console.log(`distinct actors     : ${actorIds.length}`);

  // per-brand split
  const byBrand = new Map<string, { batches: number; items: number; qty: number }>();
  for (const b of batches) {
    const e = byBrand.get(b.brand) ?? { batches: 0, items: 0, qty: 0 };
    e.batches++; e.items += b.items.length; e.qty += b.totalQty;
    byBrand.set(b.brand, e);
  }
  console.log("\nby brand:");
  for (const [brand, e] of [...byBrand.entries()].sort())
    console.log(`  ${brand.padEnd(10)} batches=${String(e.batches).padStart(3)} items=${String(e.items).padStart(5)} qty=${e.qty}`);

  // date-code sanity (informational — stored as-is, never re-transformed)
  const badLen = batches.flatMap((b) => b.items).filter((i) => i.dateCode && !/^\d{4}$/.test(i.dateCode));
  const nullDc = batches.flatMap((b) => b.items).filter((i) => !i.dateCode);
  console.log(`\ndate codes: ${nullDc.length} null, ${badLen.length} non-4-digit (TE YYDDD etc. — stored as-is per snapshot)`);

  // ---- samples --------------------------------------------------------------
  console.log("\nsample batches (first 3 + last 3):");
  const sampleBatches = [...batches.slice(0, 3), ...batches.slice(-3)];
  for (const b of sampleBatches) {
    console.log(`  ${b.createdDate.toISOString().slice(0, 16).replace("T", " ")} ${b.id} ${b.brand.padEnd(8)} shelf=${b.shelfCode} org=${b.orgId}/${b.subInventoryCode} items=${b.itemCount} qty=${b.totalQty} actor=${b.actorId} ledger=${already.get(b.id)}`);
    for (const it of b.items.slice(0, 3))
      console.log(`      ${it.partNo} / ${it.wclItemNo ?? "-"} qty=${it.qty} dc=${it.dateCode ?? "-"} lot=${it.lotCode ?? "-"} coo=${it.coo ?? "-"}`);
  }

  // per-shelf cross-check sample
  console.log("\nsample shelves (3 largest by qty):");
  const byShelf = new Map<string, { batches: number; qty: number }>();
  for (const b of batches) {
    const e = byShelf.get(b.shelfCode) ?? { batches: 0, qty: 0 };
    e.batches++; e.qty += b.totalQty;
    byShelf.set(b.shelfCode, e);
  }
  for (const [shelf, e] of [...byShelf.entries()].sort((a, b) => b[1].qty - a[1].qty).slice(0, 3))
    console.log(`  ${shelf.padEnd(6)} batches=${String(e.batches).padStart(3)} qty=${e.qty}`);

  // ---- verdict --------------------------------------------------------------
  if (problems.length) {
    console.error(`\nRECONCILIATION FAILED — ${problems.length} problem(s), nothing written:`);
    for (const p of problems) console.error(`  - ${p}`);
    if (missingParts.length) {
      for (const m of missingParts.slice(0, 20)) console.error(`    part_not_found candidate: ${m.key} (batch ${m.batchId})`);
      if (missingParts.length > 20) console.error(`    … and ${missingParts.length - 20} more`);
    }
    await pg.end();
    process.exit(4);
  }

  console.log("\nreconciliation: OK");

  if (!APPLY) {
    console.log(`\nDRY RUN — nothing written. Expected after --apply: ${todo.length} batch(es) applied, ${done.length} already done.`);
    console.log(`Expected inventory_lots: ~${lotKeys.size} rows (only where no pre-existing lot merges), Σ total_qty ${sumBatchQty}.`);
    await pg.end();
    process.exit(0);
  }

  // ---- apply ----------------------------------------------------------------
  let applied = 0, skipped = 0, creditedQty = 0;
  const failures: { batchId: string; error: string }[] = [];
  for (const b of todo) {
    try {
      const res = await replayBatch(db, b as AdHocReplayBatch);
      if (res.status === "applied") { applied++; creditedQty += res.totalQty; }
      else skipped++;
    } catch (err) {
      failures.push({ batchId: b.id, error: (err as Error).message ?? String(err) });
      break; // stop on first failure — dry-run pre-checks should make this unreachable
    }
  }

  const totals = await inventoryLotTotals(db);

  console.log(`\nAPPLY DONE — applied=${applied} skipped(dup)=${skipped} failures=${failures.length}`);
  if (failures.length)
    for (const f of failures) console.error(`  FAILED batch ${f.batchId}: ${f.error}`);

  console.log(`inventory_lots now : ${totals.lots} rows, Σ total_qty ${totals.qty}`);
  if (totals.qty !== sumBatchQty)
    console.error(`  WARNING: Σ total_qty mismatch — expected ${sumBatchQty}, actual ${totals.qty}`);

  // ---- post-apply verification (owner request 2026-12-18) -----------------
  // 1. Idempotency: re-running every batch must SKIP (no double credit).
  // 2. Lot timestamps: created_date = the batch's first credit (min ledger
  //    txn_at), last_update_date = the last credit (max ledger txn_at) —
  //    for lots fully built by this replay (a fresh wipe rebuild). Run the
  //    NCC date-code conversion AFTER this check — it intentionally moves
  //    last_update_date on the rows it converts.
  let idemFail = 0;
  for (const b of batches) {
    const res = await replayBatch(db, b as AdHocReplayBatch);
    if (res.status !== "skipped") idemFail++;
  }
  const tsRows = await pg<{ id: string; created: Date; lud: Date; mn: Date; mx: Date }[]>`
    SELECT il.id, il.created_date AS created, il.last_update_date AS lud,
           MIN(t.txn_at) AS mn, MAX(t.txn_at) AS mx
    FROM inventory_lots il
    JOIN inventory_transactions t
      ON t.inventory_lot_id = il.id AND t.reference_type = 'ad_hoc_put_away'
    GROUP BY il.id, il.created_date, il.last_update_date`;
  const tsBad = tsRows.filter(
    (r) => r.created.getTime() !== r.mn.getTime() || r.lud.getTime() !== r.mx.getTime()
  );
  console.log(`\nVERIFY idempotent re-run : ${idemFail === 0 ? "OK (all batches skipped)" : `${idemFail} batch(es) re-credited!`}`);
  console.log(`VERIFY lot timestamps    : ${tsRows.length} replay-built lots, ${tsBad.length} timestamp mismatch(es)`);
  for (const r of tsBad.slice(0, 10))
    console.error(`  MISMATCH ${r.id}: created ${r.created.toISOString()} vs min txn_at ${r.mn.toISOString()}; lud ${r.lud.toISOString()} vs max txn_at ${r.mx.toISOString()}`);

  await pg.end();
  process.exit(
    failures.length || totals.qty !== sumBatchQty || idemFail > 0 || tsBad.length > 0 ? 5 : 0
  );
} catch (err) {
  console.error(`FAILED — nothing committed: ${(err as Error).message ?? err}`);
  await pg.end();
  process.exit(1);
}
