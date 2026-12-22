import { HTTPException } from "hono/http-exception";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { inventoryTransactions, transactionLogs } from "./schema/index.js";
import { inventoryLots } from "./schema/inventory.js";
import { shelves } from "./schema/master.js";
import { creditLotTx } from "./adhocPutaway.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import type { DbOrTx } from "./query.js";

// ---------------------------------------------------------------------------
// Admin ad-hoc put-away batch maintenance (owner request 2026-12-23):
//   • move a whole batch to another shelf,
//   • delete one item of a batch,
//   • edit one item of a batch (qty / dateCode / lotCode / coo / cow —
//     part/wcl identity and the org/sub pair are fixed).
// All three share ONE reverse & re-apply core: the batch's ledger credits
// (reference_type='ad_hoc_put_away' + reference_id=batch id) are the single
// source of what stock the batch put where. An op reverses the affected
// credits with negative ADJUST rows (reference_type='ad_hoc_edit',
// metadata.batchId + metadata.reversedRows) exactly like the batch delete
// (adhocDelete.ts), then re-credits the new values through creditLotTx (the
// ONE find-or-create lot path shared with the PDA commit — new identities
// merge into existing lots at the target shelf). Lot columns are NEVER
// updated in place: dateCode/coo/cow are lot identity fields and merged lots
// carry several batches' stock.
//
// Ledger accounting invariants (why reversed positive rows stay):
//   • adhocDelete's batch delete nets per lot — positive rows SUM minus the
//     ad_hoc_edit reversal rows keyed to the batch (metadata->>'batchId') —
//     so an edited batch deletes the right qty afterwards.
//   • item→ledger matching EXCLUDES rows already reversed (tracked via
//     metadata.reversedRows on surviving reversal rows), so a reversed row
//     is never reversed twice.
//   • the replay dedup key (reference_type='ad_hoc_put_away' +
//     reference_id=batch id) keeps matching — re-apply writes new positive
//     rows under the SAME batch id.
//
// Every op: single tx, FOR UPDATE on the batch row (optimistic guard on the
// lastUpdateDate the admin page saw → 409 batch_modified), transaction_logs
// audit row, ledger rows, emitEvent, allocation guard (a lot with
// picking/transfer reservations → 409 lot_has_allocations:<lotId>, same as
// the batch delete).
//
// Date codes are stored as-submitted (trimmed; empty → null) — the admin
// edits read back the stored canonical value, same policy as the
// stock-search lot identity edit (adminedits.updateInventoryLotFields).
// ---------------------------------------------------------------------------

export const ADHOC_EDIT_REF_TYPE = "ad_hoc_edit";

export interface AdHocPutAwayItemSnapshot {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  serialNo?: string | null;
}

/** One batch row as locked inside the ops (drizzle camelCase shape). */
interface BatchRow {
  id: string;
  brand: string;
  shelfCode: string;
  orgId: number;
  subInventoryCode: string;
  totalQty: number;
  itemCount: number;
  items: AdHocPutAwayItemSnapshot[];
  actorId: string;
  lastUpdateDate: Date;
}

/** Lock the batch row and run the optimistic guard. */
async function lockBatch(
  tx: DbOrTx,
  id: string,
  expectedLastUpdate: string | undefined
): Promise<BatchRow> {
  const rows = await tx
    .select()
    .from(adHocPutAways)
    .where(eq(adHocPutAways.id, id))
    .for("update");
  const batch = rows[0];
  if (!batch) throw new HTTPException(404, { message: "ad_hoc_put_away_not_found" });
  if (expectedLastUpdate) {
    const seen = new Date(expectedLastUpdate).getTime();
    const stored = new Date(batch.lastUpdateDate).getTime();
    if (Number.isNaN(seen) || seen !== stored) {
      throw new HTTPException(409, { message: "batch_modified" });
    }
  }
  return { ...(batch as BatchRow), items: (batch.items as AdHocPutAwayItemSnapshot[]) ?? [] };
}

/** Normalize '' → null so stored snapshots and ledger rows compare equal. */
function normNullable(v: string | null | undefined): string | null {
  const s = v ?? null;
  return s === "" ? null : s;
}

/** Identity key of an item / ledger row for the item→credit match
 *  (partNo + dateCode + lotCode + coo + cow — wcl is display-only, the
 *  ledger carries part_no). */
function identityKey(partNo: string, dateCode: string | null, lotCode: string | null, coo: string | null, cow: string | null): string {
  return [partNo, dateCode, lotCode, coo, cow].map((v) => normNullable(v) ?? "").join("\u0000");
}

interface LedgerCreditRow {
  id: string;
  lotId: string;
  qtyDelta: number;
  partNo: string;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

/**
 * Load the batch's STILL-LIVE positive credit rows (reversed rows excluded)
 * and consume them per item. All live rows carry shelfCode = the batch's
 * CURRENT shelf (an earlier shelf move re-applies under the new shelf), so
 * the shelf filter keeps historical (old-shelf) rows out of the match.
 */
async function loadLiveCredits(
  tx: DbOrTx,
  batchId: string,
  shelfCode: string
): Promise<LedgerCreditRow[]> {
  const rows = await tx
    .select({
      id: inventoryTransactions.id,
      lotId: inventoryTransactions.inventoryLotId,
      qtyDelta: inventoryTransactions.qtyDelta,
      partNo: inventoryTransactions.partNo,
      dateCode: inventoryTransactions.dateCode,
      lotCode: inventoryTransactions.lotCode,
      coo: inventoryTransactions.coo,
      cow: inventoryTransactions.cow,
    })
    .from(inventoryTransactions)
    .where(
      and(
        eq(inventoryTransactions.referenceType, "ad_hoc_put_away"),
        eq(inventoryTransactions.referenceId, batchId),
        eq(inventoryTransactions.shelfCode, shelfCode),
        sql`${inventoryTransactions.inventoryLotId} IS NOT NULL`
      )
    );
  const reversed = new Set<string>();
  const reversalRows = await tx
    .select({ metadata: inventoryTransactions.metadata })
    .from(inventoryTransactions)
    .where(
      and(
        eq(inventoryTransactions.referenceType, ADHOC_EDIT_REF_TYPE),
        sql`${inventoryTransactions.metadata}->>'batchId' = ${batchId}`
      )
    );
  for (const r of reversalRows) {
    const ids = (r.metadata as { reversedRows?: string[] } | null)?.reversedRows ?? [];
    for (const id of ids) reversed.add(id);
  }
  return rows
    .filter((r) => r.lotId !== null && !reversed.has(r.id))
    .map((r) => ({ ...r, lotId: r.lotId as string }));
}

/** Greedily match one item's credit rows among the live rows (exact qty
 *  match preferred); consumed rows are removed so each row reverses once. */
function takeItemCredits(
  live: LedgerCreditRow[],
  item: AdHocPutAwayItemSnapshot
): LedgerCreditRow[] {
  const key = identityKey(item.partNo, item.dateCode, item.lotCode, item.coo, item.cow);
  const matches = live.filter(
    (r) => identityKey(r.partNo, r.dateCode, r.lotCode, r.coo, r.cow) === key
  );
  const exact = matches.find((r) => r.qtyDelta === item.qty) ?? matches[0];
  if (!exact) return [];
  live.splice(live.indexOf(exact), 1);
  return [exact];
}

/** Per-lot reversal unit (several items of one batch may share a lot). */
interface ReversalUnit {
  lotId: string;
  qty: number;
  rowIds: string[];
  itemIndexes: number[];
}

/** Group the matched rows per lot — one lock/guard/negative-row per lot. */
function groupReversals(
  matched: { itemIndex: number; rows: LedgerCreditRow[] }[]
): ReversalUnit[] {
  const byLot = new Map<string, ReversalUnit>();
  for (const { itemIndex, rows } of matched) {
    for (const row of rows) {
      let unit = byLot.get(row.lotId);
      if (!unit) {
        unit = { lotId: row.lotId, qty: 0, rowIds: [], itemIndexes: [] };
        byLot.set(row.lotId, unit);
      }
      unit.qty += row.qtyDelta;
      unit.rowIds.push(row.id);
      if (!unit.itemIndexes.includes(itemIndex)) unit.itemIndexes.push(itemIndex);
    }
  }
  return [...byLot.values()];
}

/**
 * Reverse the given per-lot credits (adhocDelete mechanics): lock the lot,
 * allocation guard, subtract (zero → detach its ledger rows + drop
 * shelf_exchanges refs + delete the lot), then one negative ADJUST row per
 * lot with metadata.batchId + metadata.reversedRows. Returns the reversed
 * totals.
 */
async function reverseCreditsTx(
  tx: DbOrTx,
  input: {
    batchId: string;
    action: "shelf_move" | "item_delete" | "item_edit";
    actionRefId: string;
    actorId: string;
    txnReason: string;
    units: ReversalUnit[];
  }
): Promise<{ lotsAffected: number; lotsDeleted: number; deductedQty: number }> {
  const { batchId, action, actionRefId, actorId, txnReason, units } = input;
  const at = now();
  let lotsDeleted = 0;
  let deductedQty = 0;
  for (const unit of units) {
    const lotRows = await tx
      .select({
        id: inventoryLots.id,
        partNo: inventoryLots.partNo,
        wclItemNo: inventoryLots.wclItemNo,
        dateCode: inventoryLots.dateCode,
        lotCode: inventoryLots.lotCode,
        coo: inventoryLots.coo,
        cow: inventoryLots.cow,
        shelfCode: inventoryLots.shelfCode,
        boxId: inventoryLots.boxId,
        totalQty: inventoryLots.totalQty,
        allocatedQty: inventoryLots.allocatedQty,
      })
      .from(inventoryLots)
      .where(eq(inventoryLots.id, unit.lotId))
      .for("update");
    const lot = lotRows[0];
    if (!lot) continue; // lot deleted concurrently — its rows are detached

    // Work-lock guard (same as the batch delete): reservations must never
    // be removed underneath an open order.
    const allocRows = await tx.execute<{ n: number }>(
      sql`SELECT (SELECT COUNT(*)::int FROM allocations WHERE inventory_lot_id = ${unit.lotId})
               + (SELECT COUNT(*)::int FROM internal_transfer_allocations WHERE inventory_lot_id = ${unit.lotId}) AS n`
    );
    const allocCount = Array.from(allocRows as Iterable<{ n: number }>)[0]?.n ?? 0;
    if (lot.allocatedQty > 0 || allocCount > 0) {
      throw new HTTPException(409, { message: `lot_has_allocations:${unit.lotId}` });
    }

    const remaining = lot.totalQty - unit.qty;
    const lotDeleted = remaining <= 0;
    if (lotDeleted) {
      await tx.execute(
        sql`UPDATE inventory_transactions SET inventory_lot_id = NULL WHERE inventory_lot_id = ${unit.lotId}`
      );
      await tx.execute(
        sql`DELETE FROM shelf_exchanges WHERE source_lot_id = ${unit.lotId} OR target_lot_id = ${unit.lotId}`
      );
      await tx.execute(sql`DELETE FROM inventory_lots WHERE id = ${unit.lotId}`);
      lotsDeleted++;
    } else {
      await tx.execute(
        sql`UPDATE inventory_lots SET total_qty = total_qty - ${unit.qty}, last_update_date = ${at}
            WHERE id = ${unit.lotId}`
      );
    }
    deductedQty += unit.qty;

    const meta: Record<string, unknown> = {
      batchId,
      action,
      itemIndexes: unit.itemIndexes,
      lotTotalBefore: lot.totalQty,
      deductedQty: unit.qty,
      lotDeleted,
      reversedRows: unit.rowIds,
    };
    if (lot.wclItemNo) meta.wclItemNo = lot.wclItemNo;
    await tx.insert(inventoryTransactions).values({
      id: newId(),
      inventoryLotId: lotDeleted ? null : unit.lotId,
      partNo: lot.partNo,
      shelfCode: lot.shelfCode,
      boxId: lot.boxId,
      txnType: "ADJUST",
      qtyType: "on_hand",
      qtyDelta: -unit.qty,
      dateCode: lot.dateCode,
      lotCode: lot.lotCode,
      coo: lot.coo,
      cow: lot.cow,
      referenceType: ADHOC_EDIT_REF_TYPE,
      referenceId: actionRefId,
      actorId,
      txnReason,
      metadata: meta,
      txnAt: at,
    });
  }
  return { lotsAffected: units.length, lotsDeleted, deductedQty };
}

/** Positive re-credit ledger row (same shape as the commit's). */
async function writeCreditLedgerRow(
  tx: DbOrTx,
  input: {
    batchId: string;
    lotId: string;
    item: AdHocPutAwayItemSnapshot;
    shelfCode: string;
    actorId: string;
    txnReason: string;
  }
): Promise<void> {
  const at = now();
  await tx.insert(inventoryTransactions).values({
    id: newId(),
    inventoryLotId: input.lotId,
    partNo: input.item.partNo,
    shelfCode: input.shelfCode,
    txnType: "ADJUST",
    qtyType: "on_hand",
    qtyDelta: input.item.qty,
    dateCode: normNullable(input.item.dateCode),
    lotCode: normNullable(input.item.lotCode),
    coo: normNullable(input.item.coo),
    cow: normNullable(input.item.cow),
    referenceType: "ad_hoc_put_away",
    referenceId: input.batchId,
    actorId: input.actorId,
    txnReason: input.txnReason,
    txnAt: at,
  });
}

/** transaction_logs audit row for one admin edit op. */
async function auditOp(
  tx: DbOrTx,
  input: {
    batchId: string;
    toState: string;
    fromState?: string | null;
    actorId: string;
    metadata: Record<string, unknown>;
  }
): Promise<void> {
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "ad_hoc_put_away",
    entityId: input.batchId,
    fromState: input.fromState ?? null,
    toState: input.toState,
    actorId: input.actorId,
    metadata: input.metadata,
    createdDate: now(),
  });
}

// ---------------------------------------------------------------------------
// #2 Move a whole batch to another shelf
// ---------------------------------------------------------------------------

export interface AdHocMoveShelfResult {
  batchId: string;
  fromShelfCode: string;
  toShelfCode: string;
  itemsMoved: number;
  itemsWithoutStock: number;
  lotsAffected: number;
  lotsDeleted: number;
}

/**
 * Reverse & re-apply the WHOLE batch on the new shelf: each item's live
 * credit is reversed at the old shelf and re-credited at the target shelf
 * through creditLotTx (merges into an existing same-identity lot there).
 * Items whose stock is already gone (externally deleted lot) move nothing —
 * gone stays gone. The batch row's shelf_code updates in the same tx.
 */
export async function moveAdHocPutAwayShelf(
  db: AppDb,
  input: {
    id: string;
    targetShelfCode: string;
    expectedLastUpdate?: string;
    actorId: string;
  }
): Promise<AdHocMoveShelfResult> {
  const targetShelfCode = (input.targetShelfCode ?? "").trim();
  if (!targetShelfCode) throw new HTTPException(400, { message: "target_shelf_code_required" });

  return db.transaction(async (tx): Promise<AdHocMoveShelfResult> => {
    const batch = await lockBatch(tx, input.id, input.expectedLastUpdate);
    if (batch.shelfCode === targetShelfCode) {
      throw new HTTPException(400, { message: "same_shelf" });
    }
    const shelf = await tx.select({ code: shelves.code }).from(shelves).where(eq(shelves.code, targetShelfCode));
    if (!shelf.length) throw new HTTPException(404, { message: "shelf_not_found" });

    const actionRefId = newId();
    const live = await loadLiveCredits(tx, batch.id, batch.shelfCode);
    const matched: { itemIndex: number; rows: LedgerCreditRow[] }[] = [];
    for (let i = 0; i < batch.items.length; i++) {
      const rows = takeItemCredits(live, batch.items[i]);
      if (rows.length) matched.push({ itemIndex: i, rows });
    }

    const reversal = await reverseCreditsTx(tx, {
      batchId: batch.id,
      action: "shelf_move",
      actionRefId,
      actorId: input.actorId,
      txnReason: "ad-hoc put-away admin shelf move (reverse)",
      units: groupReversals(matched),
    });

    // Re-apply every item that still had stock, at the new shelf.
    const lotCache = new Map<string, string>();
    let itemsMoved = 0;
    for (const { itemIndex } of matched) {
      const item = batch.items[itemIndex];
      const { lotId } = await creditLotTx(tx, {
        partNo: item.partNo,
        wclItemNo: item.wclItemNo,
        qty: item.qty,
        dateCode: normNullable(item.dateCode),
        lotCode: normNullable(item.lotCode),
        coo: normNullable(item.coo),
        cow: normNullable(item.cow),
        orgId: batch.orgId,
        subInventoryCode: batch.subInventoryCode,
        shelfCode: targetShelfCode,
      }, lotCache);
      await writeCreditLedgerRow(tx, {
        batchId: batch.id,
        lotId,
        item,
        shelfCode: targetShelfCode,
        actorId: input.actorId,
        txnReason: "ad-hoc put-away (admin shelf move)",
      });
      itemsMoved++;
    }

    await tx
      .update(adHocPutAways)
      .set({ shelfCode: targetShelfCode, lastUpdateDate: now() })
      .where(eq(adHocPutAways.id, batch.id));

    const metadata = {
      action: "shelf_move",
      fromShelfCode: batch.shelfCode,
      toShelfCode: targetShelfCode,
      itemsMoved,
      itemsWithoutStock: batch.items.length - itemsMoved,
      lotsAffected: reversal.lotsAffected,
      lotsDeleted: reversal.lotsDeleted,
      deductedQty: reversal.deductedQty,
    };
    await auditOp(tx, {
      batchId: batch.id,
      fromState: batch.shelfCode,
      toState: targetShelfCode,
      actorId: input.actorId,
      metadata,
    });
    await emitEvent(tx, {
      type: "ad_hoc_put_away.shelf_moved",
      topics: ["/ad-hoc-put-aways"],
      data: { batchId: batch.id, ...metadata },
    });

    return {
      batchId: batch.id,
      fromShelfCode: batch.shelfCode,
      toShelfCode: targetShelfCode,
      itemsMoved,
      itemsWithoutStock: metadata.itemsWithoutStock,
      lotsAffected: reversal.lotsAffected,
      lotsDeleted: reversal.lotsDeleted,
    };
  });
}

// ---------------------------------------------------------------------------
// #3 Delete one item of a batch
// ---------------------------------------------------------------------------

export interface AdHocDeleteItemResult {
  batchId: string;
  itemIndex: number;
  reversedQty: number;
  lotDeleted: boolean;
  stockGone: boolean;
  itemCount: number;
  totalQty: number;
}

/**
 * Reverse one item's credit (the rest of the batch is untouched) and drop
 * the item from the batch's items jsonb (total_qty / item_count follow).
 * An item whose credit rows are all gone (externally deleted lot) is removed
 * from the snapshot with no stock side effect — gone stays gone.
 */
export async function deleteAdHocPutAwayItem(
  db: AppDb,
  input: {
    id: string;
    itemIndex: number;
    expectedLastUpdate?: string;
    actorId: string;
  }
): Promise<AdHocDeleteItemResult> {
  return db.transaction(async (tx): Promise<AdHocDeleteItemResult> => {
    const batch = await lockBatch(tx, input.id, input.expectedLastUpdate);
    const item = batch.items[input.itemIndex];
    if (!item) throw new HTTPException(404, { message: "ad_hoc_item_not_found" });

    const actionRefId = newId();
    const live = await loadLiveCredits(tx, batch.id, batch.shelfCode);
    const rows = takeItemCredits(live, item);
    const reversal = rows.length
      ? await reverseCreditsTx(tx, {
          batchId: batch.id,
          action: "item_delete",
          actionRefId,
          actorId: input.actorId,
          txnReason: "ad-hoc put-away admin item delete (reverse)",
          units: groupReversals([{ itemIndex: input.itemIndex, rows }]),
        })
      : { lotsAffected: 0, lotsDeleted: 0, deductedQty: 0 };

    const items = batch.items.filter((_, i) => i !== input.itemIndex);
    await tx
      .update(adHocPutAways)
      .set({
        items,
        totalQty: batch.totalQty - item.qty,
        itemCount: items.length,
        lastUpdateDate: now(),
      })
      .where(eq(adHocPutAways.id, batch.id));

    await auditOp(tx, {
      batchId: batch.id,
      toState: "item_removed",
      actorId: input.actorId,
      metadata: {
        action: "item_delete",
        itemIndex: input.itemIndex,
        item,
        reversedQty: reversal.deductedQty,
        lotsAffected: reversal.lotsAffected,
        lotDeleted: reversal.lotsDeleted > 0,
        stockGone: rows.length === 0,
        itemCount: items.length,
        totalQty: batch.totalQty - item.qty,
      },
    });
    await emitEvent(tx, {
      type: "ad_hoc_put_away.item_removed",
      topics: ["/ad-hoc-put-aways"],
      data: { batchId: batch.id, itemIndex: input.itemIndex },
    });

    return {
      batchId: batch.id,
      itemIndex: input.itemIndex,
      reversedQty: reversal.deductedQty,
      lotDeleted: reversal.lotsDeleted > 0,
      stockGone: rows.length === 0,
      itemCount: items.length,
      totalQty: batch.totalQty - item.qty,
    };
  });
}

// ---------------------------------------------------------------------------
// #4 Edit one item of a batch
// ---------------------------------------------------------------------------

export interface AdHocUpdateItemFields {
  qty?: number;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
}

export interface AdHocUpdateItemResult {
  batchId: string;
  itemIndex: number;
  changedFields: string[];
  reversedQty: number;
  creditedQty: number;
  oldLotDeleted: boolean;
  itemCount: number;
  totalQty: number;
}

/**
 * Reverse the item's current credit, then re-credit the item with the NEW
 * values through creditLotTx: a changed dateCode/lotCode/coo/cow is a new
 * lot identity (find-or-create / merge on the target shelf), a qty change
 * re-credits the new amount. part/wcl identity and the org/sub pair never
 * change. No-op when nothing actually changed.
 */
export async function updateAdHocPutAwayItem(
  db: AppDb,
  input: {
    id: string;
    itemIndex: number;
    fields: AdHocUpdateItemFields;
    expectedLastUpdate?: string;
    actorId: string;
  }
): Promise<AdHocUpdateItemResult> {
  const fields = input.fields ?? {};
  if (fields.qty !== undefined && (!Number.isInteger(fields.qty) || fields.qty < 1)) {
    throw new HTTPException(400, { message: "qty_must_be_positive_integer" });
  }

  return db.transaction(async (tx): Promise<AdHocUpdateItemResult> => {
    const batch = await lockBatch(tx, input.id, input.expectedLastUpdate);
    const item = batch.items[input.itemIndex];
    if (!item) throw new HTTPException(404, { message: "ad_hoc_item_not_found" });

    // Field-by-field diff (string fields trim; empty → null = clear).
    const newDateCode =
      fields.dateCode !== undefined ? normNullable((fields.dateCode ?? "").trim()) : undefined;
    const newLotCode =
      fields.lotCode !== undefined ? normNullable((fields.lotCode ?? "").trim()) : undefined;
    const newCoo = fields.coo !== undefined ? normNullable((fields.coo ?? "").trim()) : undefined;
    const newCow = fields.cow !== undefined ? normNullable((fields.cow ?? "").trim()) : undefined;
    const newQty = fields.qty !== undefined ? fields.qty : undefined;

    const changedFields: string[] = [];
    const target: AdHocPutAwayItemSnapshot = { ...item };
    if (newQty !== undefined && newQty !== item.qty) {
      target.qty = newQty;
      changedFields.push("qty");
    }
    if (newDateCode !== undefined && newDateCode !== normNullable(item.dateCode)) {
      target.dateCode = newDateCode;
      changedFields.push("dateCode");
    }
    if (newLotCode !== undefined && newLotCode !== normNullable(item.lotCode)) {
      target.lotCode = newLotCode;
      changedFields.push("lotCode");
    }
    if (newCoo !== undefined && newCoo !== normNullable(item.coo)) {
      target.coo = newCoo;
      changedFields.push("coo");
    }
    if (newCow !== undefined && newCow !== normNullable(item.cow)) {
      target.cow = newCow;
      changedFields.push("cow");
    }

    if (!changedFields.length) {
      // Nothing changed — no ledger movement, no audit noise.
      return {
        batchId: batch.id,
        itemIndex: input.itemIndex,
        changedFields: [],
        reversedQty: 0,
        creditedQty: 0,
        oldLotDeleted: false,
        itemCount: batch.itemCount,
        totalQty: batch.totalQty,
      };
    }

    const actionRefId = newId();
    const live = await loadLiveCredits(tx, batch.id, batch.shelfCode);
    const rows = takeItemCredits(live, item);
    if (!rows.length) {
      // The item's stock was already removed externally (e.g. admin
      // stock-search delete) — re-crediting here would resurrect stock.
      throw new HTTPException(409, { message: "item_credit_not_found" });
    }
    const reversal = await reverseCreditsTx(tx, {
      batchId: batch.id,
      action: "item_edit",
      actionRefId,
      actorId: input.actorId,
      txnReason: "ad-hoc put-away admin item edit (reverse)",
      units: groupReversals([{ itemIndex: input.itemIndex, rows }]),
    });

    // Re-apply with the new values (new identity → find-or-create / merge).
    const { lotId } = await creditLotTx(tx, {
      partNo: target.partNo,
      wclItemNo: target.wclItemNo,
      qty: target.qty,
      dateCode: normNullable(target.dateCode),
      lotCode: normNullable(target.lotCode),
      coo: normNullable(target.coo),
      cow: normNullable(target.cow),
      orgId: batch.orgId,
      subInventoryCode: batch.subInventoryCode,
      shelfCode: batch.shelfCode,
    });
    await writeCreditLedgerRow(tx, {
      batchId: batch.id,
      lotId,
      item: target,
      shelfCode: batch.shelfCode,
      actorId: input.actorId,
      txnReason: "ad-hoc put-away (admin item edit)",
    });

    const items = batch.items.map((it, i) => (i === input.itemIndex ? target : it));
    const totalQty = batch.totalQty - item.qty + target.qty;
    await tx
      .update(adHocPutAways)
      .set({ items, totalQty, lastUpdateDate: now() })
      .where(eq(adHocPutAways.id, batch.id));

    await auditOp(tx, {
      batchId: batch.id,
      toState: "item_updated",
      actorId: input.actorId,
      metadata: {
        action: "item_edit",
        itemIndex: input.itemIndex,
        partNo: item.partNo,
        ...(item.wclItemNo ? { wclItemNo: item.wclItemNo } : {}),
        changes: changedFields.map((field) => ({
          field,
          from: item[field as keyof AdHocPutAwayItemSnapshot] ?? null,
          to: target[field as keyof AdHocPutAwayItemSnapshot] ?? null,
        })),
        reversedQty: reversal.deductedQty,
        creditedQty: target.qty,
        oldLotDeleted: reversal.lotsDeleted > 0,
        totalQty,
      },
    });
    await emitEvent(tx, {
      type: "ad_hoc_put_away.item_updated",
      topics: ["/ad-hoc-put-aways"],
      data: { batchId: batch.id, itemIndex: input.itemIndex, changedFields },
    });

    return {
      batchId: batch.id,
      itemIndex: input.itemIndex,
      changedFields,
      reversedQty: reversal.deductedQty,
      creditedQty: target.qty,
      oldLotDeleted: reversal.lotsDeleted > 0,
      itemCount: batch.itemCount,
      totalQty,
    };
  });
}
