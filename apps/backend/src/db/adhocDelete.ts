import { HTTPException } from "hono/http-exception";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { inventoryTransactions } from "./schema/audit.js";
import { inventoryLots } from "./schema/inventory.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";

// ---------------------------------------------------------------------------
// Admin ad-hoc put-away batch delete (owner request 2026-12-18): deleting an
// ad_hoc_put_aways audit row must also remove the stock that batch credited,
// whether the batch was committed by the PDA flow or created by the admin
// import / the SH rebuild replay. The ledger is the single source of what a
// batch credited: rows with reference_type='ad_hoc_put_away' +
// reference_id=<batch id> carry the exact lot + qty deltas for BOTH origins
// (the replay and the admin import reuse the original batch id as the
// reference). Deleting reverses each affected lot by the batch's net credit
// (a merged lot only loses this batch's share) with a negative ADJUST row
// (reference_type='ad_hoc_delete', reference_id=batch id), and a lot whose
// total reaches 0 is deleted — same detach ledger + drop shelf_exchanges
// precedent as admin stock-search delete-stock.
//
// Guards mirror delete-stock: a lot with picking/transfer allocations is
// work-locked — the whole delete aborts with lot_has_allocations (409).
//
// The batch's positive ledger rows are NOT removed: they stay as the audit
// trail reversing against the negative rows (their inventory_lot_id detaches
// with the lot when the lot is deleted). A later replay of the deleted batch
// auto-skips — the replayedLedgerCount dedup key (reference_id=batch id)
// still matches the surviving positive rows.
// ---------------------------------------------------------------------------

export interface AdHocDeleteResult {
  batchId: string;
  /** Lots whose totals were reduced or deleted by this batch's credits. */
  lotsAffected: number;
  lotsDeleted: number;
  /** Total qty deducted across the affected lots (Σ of the batch's net credits). */
  deductedQty: number;
}

interface LotCredit {
  lotId: string;
  credit: number;
}

export async function deleteAdHocPutAwayBatch(
  db: AppDb,
  input: { id: string; actorId: string }
): Promise<AdHocDeleteResult> {
  const { id, actorId } = input;
  return db.transaction(async (tx) => {
    // Lock the audit row — concurrent deletes/imports of the same batch
    // serialize here.
    const batch = await tx
      .select({ id: adHocPutAways.id })
      .from(adHocPutAways)
      .where(eq(adHocPutAways.id, id))
      .for("update");
    if (!batch.length) {
      throw new HTTPException(404, { message: "ad_hoc_put_away_not_found" });
    }

    // What this batch credited, per lot (replay + original commit + admin
    // import all write the same ledger key). NULL lot ids = rows already
    // detached by an earlier lot deletion — that stock no longer exists.
    const creditRows = await tx
      .select({
        lotId: inventoryTransactions.inventoryLotId,
        credit: sql<number>`SUM(${inventoryTransactions.qtyDelta})::int`,
      })
      .from(inventoryTransactions)
      .where(
        and(
          eq(inventoryTransactions.referenceType, "ad_hoc_put_away"),
          eq(inventoryTransactions.referenceId, id),
          sql`${inventoryTransactions.inventoryLotId} IS NOT NULL`
        )
      )
      .groupBy(inventoryTransactions.inventoryLotId);
    const lotCredits: LotCredit[] = creditRows.map((r) => ({ lotId: r.lotId as string, credit: r.credit }));

    // Net against the admin-edit reversal rows keyed to this batch
    // (adhocAdminEdit.ts: shelf move / item delete / item edit reverse this
    // batch's credits with negative ADJUST rows, metadata.batchId = batch id).
    // Without this netting, an edited batch's surviving OLD positive rows
    // would double-count on delete (the edit already reversed them and
    // re-credited under the same batch id).
    const reversalRows = await tx
      .select({
        lotId: inventoryTransactions.inventoryLotId,
        credit: sql<number>`SUM(${inventoryTransactions.qtyDelta})::int`,
      })
      .from(inventoryTransactions)
      .where(
        and(
          eq(inventoryTransactions.referenceType, "ad_hoc_edit"),
          sql`${inventoryTransactions.metadata}->>'batchId' = ${id}`,
          sql`${inventoryTransactions.inventoryLotId} IS NOT NULL`
        )
      )
      .groupBy(inventoryTransactions.inventoryLotId);
    for (const r of reversalRows) {
      if (r.lotId === null) continue;
      const existing = lotCredits.find((c) => c.lotId === r.lotId);
      if (existing) existing.credit += r.credit;
      else lotCredits.push({ lotId: r.lotId, credit: r.credit });
    }

    const at = now();
    let lotsDeleted = 0;
    let deductedQty = 0;
    const deleteReferenceId = newId(); // one delete action id for all its rows

    for (const { lotId, credit } of lotCredits) {
      if (credit <= 0) continue; // defensive — ad-hoc credits are positive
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
        .where(eq(inventoryLots.id, lotId))
        .for("update");
      const lot = lotRows[0];
      if (!lot) continue; // lot already deleted elsewhere — its ledger rows are detached

      // Work-lock guard (same as delete-stock): reservations must never be
      // deleted underneath an open order. The whole batch delete aborts.
      const allocRows = await tx.execute<{ n: number }>(
        sql`SELECT (SELECT COUNT(*)::int FROM allocations WHERE inventory_lot_id = ${lotId})
                 + (SELECT COUNT(*)::int FROM internal_transfer_allocations WHERE inventory_lot_id = ${lotId}) AS n`
      );
      const allocCount = Array.from(allocRows as Iterable<{ n: number }>)[0]?.n ?? 0;
      if (lot.allocatedQty > 0 || allocCount > 0) {
        throw new HTTPException(409, {
          message: `lot_has_allocations:${lotId}`,
        });
      }

      const remaining = lot.totalQty - credit;
      const lotDeleted = remaining <= 0;

      if (lotDeleted) {
        // Detach the lot's ledger rows (FK has no ON DELETE — the rows keep
        // their part/shelf/qty snapshot for the audit trail), then drop the
        // lot. shelf_exchanges lot FKs are NOT NULL with no ON DELETE and
        // cannot be detached — audit-visibility-only table (same precedent
        // as admin stock-search delete-stock).
        await tx.execute(
          sql`UPDATE inventory_transactions SET inventory_lot_id = NULL WHERE inventory_lot_id = ${lotId}`
        );
        await tx.execute(
          sql`DELETE FROM shelf_exchanges WHERE source_lot_id = ${lotId} OR target_lot_id = ${lotId}`
        );
        await tx.execute(sql`DELETE FROM inventory_lots WHERE id = ${lotId}`);
        lotsDeleted++;
      } else {
        await tx.execute(
          sql`UPDATE inventory_lots SET total_qty = total_qty - ${credit}, last_update_date = ${at}
              WHERE id = ${lotId}`
        );
      }
      deductedQty += credit;

      // Negative ADJUST ledger row — the audit trail for the reversal.
      const meta: Record<string, unknown> = {
        batchId: id,
        lotTotalBefore: lot.totalQty,
        deductedQty: credit,
        lotDeleted,
      };
      if (lot.wclItemNo) meta.wclItemNo = lot.wclItemNo;
      await tx.insert(inventoryTransactions).values({
        id: newId(),
        inventoryLotId: lotDeleted ? null : lotId,
        partNo: lot.partNo,
        shelfCode: lot.shelfCode,
        boxId: lot.boxId,
        txnType: "ADJUST",
        qtyType: "on_hand",
        qtyDelta: -credit,
        dateCode: lot.dateCode,
        lotCode: lot.lotCode,
        coo: lot.coo,
        cow: lot.cow,
        referenceType: "ad_hoc_delete",
        referenceId: deleteReferenceId,
        actorId,
        txnReason: "ad-hoc batch delete",
        metadata: meta,
        txnAt: at,
      });
    }

    await tx.delete(adHocPutAways).where(and(eq(adHocPutAways.id, id)));

    await emitEvent(tx, {
      type: "ad_hoc_put_away.deleted",
      topics: ["/ad-hoc-put-aways"],
      data: { batchId: id, lotsAffected: lotCredits.length, lotsDeleted, deductedQty },
    });

    return { batchId: id, lotsAffected: lotCredits.length, lotsDeleted, deductedQty };
  });
}
