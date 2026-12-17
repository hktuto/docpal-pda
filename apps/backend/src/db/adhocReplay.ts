// Ad-hoc put-away batch replay (SH inventory rebuild, 2026-12-18).
//
// The SH remote's inventory layer (inventory_lots / inventory_transactions /
// allocations) was wiped externally while the order layer stayed intact, and
// upstream confirmed it will NOT re-push SH inventory. The only intact
// rebuild source is the ad_hoc_put_aways audit (80 batches / 1636 items,
// 2026-12-02 → 2026-12-16) — each snapshot row carries the exact input
// commitAdHocPutAway received (items were master-backfilled and date-code
// canonicalized BEFORE the snapshot was written).
//
// Replay reuses the REAL credit logic — creditLotTx, the same find-or-create
// lot function commitAdHocPutAway and the cancel put-back completion call —
// and mirrors the real commit's ledger row shape. It deliberately does NOT
// call commitAdHocPutAway itself:
//   1. it inserts a NEW ad_hoc_put_aways audit row (the original audit rows
//      are the rebuild source and must stay the only ones — a replay copy
//      would double the admin list and the inventory-import export);
//   2. its ledger rows reference the new batch id, which breaks the batch-id
//      dedup key (inventory_transactions.reference_type='ad_hoc_put_away' +
//      reference_id=<original batch id>) used for idempotent re-runs;
//   3. its dateCodeFormat()/required-fields re-checks depend on boot-loaded
//      flow config and could re-transform (corrupt) already-canonical
//      snapshot values in a standalone script.
// Instead the ledger row is written here with reference_id = the ORIGINAL
// batch id and txn_reason marking the replay, so a re-run finds the key and
// skips the batch (no journal table needed — the ledger row IS the journal).
//
// txnAt is stamped with the batch's original created_date (business time):
// the daily stocktake ("昨天有出入紀錄") and lot-history views then show the
// movement on the days it physically happened. Ledger created_date/
// last_update_date stay at replay time (the historical timestamps are not
// recoverable).

import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { creditLotTx } from "./adhocPutaway.js";
import { inventoryTransactions } from "./schema/audit.js";
import { inventoryLots } from "./schema/inventory.js";
import { parts, shelves, users } from "./schema/master.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { newId } from "./id.js";
import type { DbOrTx } from "./query.js";
import { normPartExpr } from "./partIdentity.js";
import { normalizePartNo } from "../decode/codecs.js";
import { or } from "drizzle-orm";

/** One item of an ad_hoc_put_aways.items jsonb snapshot (stored shape of
 *  AdHocPutAwayItemInput after the original commit's master backfill). */
export interface AdHocReplayItem {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  serialNo?: string | null;
}

/** A batch row as read from ad_hoc_put_aways (drizzle camelCase shape). */
export interface AdHocReplayBatch {
  id: string;
  brand: string;
  shelfCode: string;
  orgId: number;
  subInventoryCode: string;
  totalQty: number;
  itemCount: number;
  items: AdHocReplayItem[];
  actorId: string;
  createdDate: Date;
}

export type ReplayStatus = "applied" | "skipped";

export interface ReplayBatchResult {
  batchId: string;
  status: ReplayStatus;
  items: number;
  totalQty: number;
}

/** The dedup key: ledger rows written by a previous replay of this batch.
 *  The ORIGINAL batch id is the reference — the source audit row was not
 *  wiped and is not touched by the replay. */
export async function replayedLedgerCount(dbOrTx: DbOrTx, batchId: string): Promise<number> {
  const rows = await dbOrTx
    .select({ n: sql<number>`count(*)::int` })
    .from(inventoryTransactions)
    .where(
      and(
        eq(inventoryTransactions.referenceType, "ad_hoc_put_away"),
        eq(inventoryTransactions.referenceId, batchId),
      )
    );
  return rows[0]?.n ?? 0;
}

/**
 * Distinct normalized part keys of a batch's items, matched against the
 * parts master with the SAME rule as commitAdHocPutAway (normalized equality
 * on part_no and wcl_item_no). Returns the master rows found — the caller
 * reports any snapshot key that matches nothing as part_not_found.
 */
export async function matchSnapshotParts(dbOrTx: DbOrTx, items: AdHocReplayItem[]) {
  const keys = [
    ...new Set(
      items
        .flatMap((it) => [normalizePartNo(it.partNo), normalizePartNo(it.wclItemNo ?? "")])
        .filter(Boolean)
    ),
  ];
  if (!keys.length) return [];
  return dbOrTx
    .select({ partNo: parts.partNo, wclItemNo: parts.wclItemNo, brand: parts.brand })
    .from(parts)
    .where(
      or(
        sql`${normPartExpr(parts.partNo)} IN (${sql.join(
          keys.map((k) => sql`${k}`),
          sql`, `
        )})`,
        sql`${normPartExpr(parts.wclItemNo)} IN (${sql.join(
          keys.map((k) => sql`${k}`),
          sql`, `
        )})`
      )
    );
}

/**
 * Replay ONE batch inside a single transaction:
 *   1. idempotency gate — skip when this batch's ledger key already exists
 *      (a previous replay run committed it);
 *   2. part validation — every snapshot identity must match the parts master
 *      (same rule as the original commit);
 *   3. shelf existence check (same as the original commit);
 *   4. per item: creditLotTx find-or-create lot + qty credit, then the
 *      mirrored ledger row (reference_id = original batch id).
 * Throws on validation failure; the transaction aborts — nothing partial.
 */
export async function replayBatch(db: AppDb, batch: AdHocReplayBatch): Promise<ReplayBatchResult> {
  if (!batch.items.length) throw new Error(`batch_empty:${batch.id}`);
  return db.transaction(async (tx) => {
    if ((await replayedLedgerCount(tx, batch.id)) > 0) {
      return { batchId: batch.id, status: "skipped" as const, items: 0, totalQty: 0 };
    }

    const shelf = await tx.select({ code: shelves.code }).from(shelves).where(eq(shelves.code, batch.shelfCode));
    if (!shelf.length) throw new Error(`shelf_not_found:${batch.shelfCode}`);

    const matched = await matchSnapshotParts(tx, batch.items);
    const needles = new Set(
      batch.items
        .flatMap((it) => [normalizePartNo(it.partNo), normalizePartNo(it.wclItemNo ?? "")])
        .filter(Boolean)
    );
    const normalizedMap = new Set<string>();
    for (const p of matched) {
      normalizedMap.add(normalizePartNo(p.partNo));
      normalizedMap.add(normalizePartNo(p.wclItemNo));
    }
    for (const needle of needles) {
      if (!normalizedMap.has(needle)) {
        throw new Error(`part_not_found:${needle}`);
      }
    }

    const lotCache = new Map<string, string>();
    const txnAt = batch.createdDate; // business time of the original movement
    for (const item of batch.items) {
      const { lotId } = await creditLotTx(tx, {
        partNo: item.partNo,
        wclItemNo: item.wclItemNo,
        qty: item.qty,
        dateCode: item.dateCode,
        lotCode: item.lotCode,
        coo: item.coo,
        cow: item.cow,
        orgId: batch.orgId,
        subInventoryCode: batch.subInventoryCode,
        shelfCode: batch.shelfCode,
        // Lot timestamps follow the batch's business time (owner request
        // 2026-12-18): created_date = the first crediting batch's
        // created_date (batches replay ascending, so insert-time stamps it),
        // last_update_date = the last crediting batch's (updates move it).
        at: batch.createdDate,
      }, lotCache);

      // Ledger row mirroring commitAdHocPutAway's, keyed to the ORIGINAL
      // batch id so a re-run dedups (see module doc).
      await tx.insert(inventoryTransactions).values({
        id: newId(),
        inventoryLotId: lotId,
        partNo: item.partNo,
        shelfCode: batch.shelfCode,
        txnType: "ADJUST",
        qtyType: "on_hand",
        qtyDelta: item.qty,
        dateCode: item.dateCode,
        lotCode: item.lotCode,
        coo: item.coo,
        cow: item.cow,
        referenceType: "ad_hoc_put_away",
        referenceId: batch.id,
        actorId: batch.actorId,
        txnReason: "ad-hoc put-away (inventory rebuild replay)",
        txnAt,
      });
    }

    return {
      batchId: batch.id,
      status: "applied" as const,
      items: batch.items.length,
      totalQty: batch.items.reduce((s, i) => s + i.qty, 0),
    };
  });
}

/** Load all batches ascending by created_date (the replay order). */
export async function loadReplayBatches(db: AppDb): Promise<AdHocReplayBatch[]> {
  const rows = await db
    .select()
    .from(adHocPutAways)
    .orderBy(sql`${adHocPutAways.createdDate} asc, ${adHocPutAways.id} asc`);
  return rows.map((r) => ({
    id: r.id,
    brand: r.brand,
    shelfCode: r.shelfCode,
    orgId: r.orgId,
    subInventoryCode: r.subInventoryCode,
    totalQty: r.totalQty,
    itemCount: r.itemCount,
    items: (r.items as AdHocReplayItem[]) ?? [],
    actorId: r.actorId,
    createdDate: r.createdDate,
  }));
}

/** Current inventory_lots aggregates (count / total qty) for verification. */
export async function inventoryLotTotals(dbOrTx: DbOrTx): Promise<{ lots: number; qty: number }> {
  const rows = await dbOrTx
    .select({ n: sql<number>`count(*)::int`, qty: sql<number>`coalesce(sum(${inventoryLots.totalQty}),0)::bigint` })
    .from(inventoryLots);
  return { lots: rows[0]?.n ?? 0, qty: Number(rows[0]?.qty ?? 0) };
}

/** Actors referenced by batches that are missing from users (FK would fail). */
export async function missingActorIds(db: AppDb, actorIds: string[]): Promise<string[]> {
  if (!actorIds.length) return [];
  const found = await db
    .select({ id: users.id })
    .from(users)
    .where(or(...actorIds.map((id) => eq(users.id, id))));
  const have = new Set(found.map((f) => f.id));
  return actorIds.filter((a) => !have.has(a));
}
