import { HTTPException } from "hono/http-exception";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { inventoryLots, inventoryTransactions } from "./schema/index.js";
import { shelfExchanges } from "./schema/shelfExchange.js";
import { newId } from "./id.js";
import { now } from "./now.js";

// Admin stock-search shelf move (whole-lot). Unlike the scan-driven shelf
// exchange (db/shelfExchange.ts) this moves the ENTIRE lot including its
// allocated qty — allocations reference the lot id, so a same-id shelf
// update keeps every reservation valid; when the target shelf already holds
// a lot with the same identity the two lots merge (allocations +
// inventory_lot_sources remapped onto the surviving lot). Splitting a partial
// qty reuses commitShelfExchange directly (unallocated stock only).

type LotRow = {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  shelfCode: string | null;
  boxId: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  totalQty: number;
  allocatedQty: number;
};

async function lockLot(db: AppDb, lotId: string): Promise<LotRow> {
  const rows = await db.execute<LotRow>(
    sql`SELECT il.id, il.part_no AS "partNo", il.wcl_item_no AS "wclItemNo",
               il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
               il.drawing_no AS "drawingNo", il.shelf_code AS "shelfCode",
               il.box_id AS "boxId", il.org_id AS "orgId",
               il.sub_inventory_code AS "subInventoryCode",
               il.total_qty AS "totalQty", il.allocated_qty AS "allocatedQty"
        FROM inventory_lots il WHERE il.id = ${lotId} FOR UPDATE`
  );
  const lot = Array.from(rows as Iterable<LotRow>)[0];
  if (!lot) throw new HTTPException(404, { message: "inventory_lot_not_found" });
  return lot;
}

export interface MoveLotShelfResult {
  sourceLotId: string;
  targetLotId: string;
  targetShelfCode: string;
  partNo: string;
  qty: number;
  merged: boolean;
}

/**
 * Move one inventory lot wholesale to another shelf (same org +
 * sub-inventory — only shelf_code changes). When the target shelf already
 * holds a lot with the same identity (part/date/coo/cow, box NULL), the lots
 * merge: allocations and lot-source rows remap onto the surviving lot, and
 * the source lot is deleted. Allocated qty moves with the lot — the admin
 * move is authoritative and picking orders keep pointing at the (merged)
 * stock. Audit: a shelf_exchanges row + two MOVE ledger rows
 * (referenceType "shelf_exchange", reason "admin shelf move").
 */
export async function moveLotShelf(
  db: AppDb,
  input: { lotId: string; targetShelfCode: string; actorId: string }
): Promise<MoveLotShelfResult> {
  const { lotId, targetShelfCode, actorId } = input;
  if (!targetShelfCode) throw new HTTPException(400, { message: "target_shelf_code_required" });

  return db.transaction(async (tx): Promise<MoveLotShelfResult> => {
    const lot = await lockLot(tx, lotId);
    if (!lot.shelfCode) throw new HTTPException(400, { message: "lot_not_on_a_shelf" });
    if (lot.shelfCode === targetShelfCode) throw new HTTPException(400, { message: "same_shelf" });

    const shelfRows = await tx.execute<{ code: string }>(
      sql`SELECT code FROM shelves WHERE code = ${targetShelfCode}`
    );
    if (!Array.from(shelfRows as Iterable<{ code: string }>).length) {
      throw new HTTPException(404, { message: "shelf_not_found" });
    }

    // Merge partner on the unique-lot index key (nullable columns need IS
    // NOT DISTINCT FROM; box_id NULL — the target is a shelf, not a box).
    const existing = await tx.execute<{ id: string }>(
      sql`SELECT il.id FROM inventory_lots il
          WHERE il.id <> ${lotId}
            AND il.part_no = ${lot.partNo}
            AND il.wcl_item_no IS NOT DISTINCT FROM ${lot.wclItemNo}
            AND il.date_code IS NOT DISTINCT FROM ${lot.dateCode}
            AND il.lot_code IS NOT DISTINCT FROM ${lot.lotCode}
            AND il.coo IS NOT DISTINCT FROM ${lot.coo}
            AND il.cow IS NOT DISTINCT FROM ${lot.cow}
            AND il.shelf_code = ${targetShelfCode}
            AND il.box_id IS NULL
            AND il.org_id IS NOT DISTINCT FROM ${lot.orgId}
            AND il.sub_inventory_code IS NOT DISTINCT FROM ${lot.subInventoryCode}
          LIMIT 1`
    );
    const targetLotId = Array.from(existing as Iterable<{ id: string }>)[0]?.id;
    const merged = !!targetLotId && targetLotId !== lotId;
    const survivingId = merged && targetLotId ? targetLotId : lotId;

    if (merged) {
      // Remap picking/transfer reservations onto the surviving lot.
      await tx.execute(
        sql`UPDATE allocations SET inventory_lot_id = ${targetLotId}, last_update_date = ${now()}
            WHERE inventory_lot_id = ${lotId}`
      );
      // Merge receiving-origin rows; the (lot, item) unique index folds
      // duplicates by summing qty.
      await tx.execute(
        sql`INSERT INTO inventory_lot_sources (id, inventory_lot_id, receiving_invoice_item_id, qty, created_date, last_update_date)
            SELECT 'lsrc-' || replace(gen_random_uuid()::text, '-', ''), ${targetLotId},
                   s.receiving_invoice_item_id, s.qty, s.created_date, ${now()}
            FROM inventory_lot_sources s
            WHERE s.inventory_lot_id = ${lotId}
            ON CONFLICT (inventory_lot_id, receiving_invoice_item_id)
            DO UPDATE SET qty = inventory_lot_sources.qty + EXCLUDED.qty, last_update_date = ${now()}`
      );
      await tx.execute(sql`DELETE FROM inventory_lot_sources WHERE inventory_lot_id = ${lotId}`);
      // Detach the source lot's ledger rows (FK has no ON DELETE) — same
      // precedent as the put-away emptied-lot delete; the rows keep their
      // part/shelf/qty snapshot for the audit trail.
      await tx.execute(
        sql`UPDATE inventory_transactions SET inventory_lot_id = NULL WHERE inventory_lot_id = ${lotId}`
      );
      await tx
        .update(inventoryLots)
        .set({
          totalQty: sql`${inventoryLots.totalQty} + ${lot.totalQty}`,
          allocatedQty: sql`${inventoryLots.allocatedQty} + ${lot.allocatedQty}`,
          lastUpdateDate: now(),
        })
        .where(eq(inventoryLots.id, targetLotId));
      await tx.execute(sql`DELETE FROM inventory_lots WHERE id = ${lotId}`);
    } else {
      await tx
        .update(inventoryLots)
        .set({ shelfCode: targetShelfCode, lastUpdateDate: now() })
        .where(eq(inventoryLots.id, lotId));
    }

    // Audit row + two MOVE ledger rows (−qty at the source shelf, +qty at
    // the target) — the same trail as the PDA shelf exchange. In the merge
    // case both legs point at the surviving lot id (the shelf_exchanges lot
    // FKs are NOT NULL and the source lot row is gone).
    const exchangeId = newId();
    await tx.insert(shelfExchanges).values({
      id: exchangeId,
      sourceShelfCode: lot.shelfCode,
      targetShelfCode,
      sourceLotId: survivingId,
      targetLotId: survivingId,
      partNo: lot.partNo,
      wclItemNo: lot.wclItemNo,
      qty: lot.totalQty,
      dateCode: lot.dateCode,
      lotCode: lot.lotCode,
      coo: lot.coo,
      cow: lot.cow,
      orgId: lot.orgId,
      subInventoryCode: lot.subInventoryCode,
      actorId,
    });
    const at = now();
    const ledgerRow = (lotId2: string | null, shelfCode: string, qtyDelta: number) => ({
      id: newId(),
      inventoryLotId: lotId2,
      partNo: lot.partNo,
      shelfCode,
      txnType: "MOVE",
      qtyType: "on_hand",
      qtyDelta,
      dateCode: lot.dateCode,
      lotCode: lot.lotCode,
      coo: lot.coo,
      cow: lot.cow,
      referenceType: "shelf_exchange",
      referenceId: exchangeId,
      actorId,
      txnReason: "admin shelf move",
      txnAt: at,
    });
    await tx.insert(inventoryTransactions).values([
      // Null lot id when merged — the source lot row is deleted and the FK
      // has no ON DELETE; shelf_code keeps the location snapshot.
      ledgerRow(merged ? null : lotId, lot.shelfCode, -lot.totalQty),
      ledgerRow(survivingId, targetShelfCode, lot.totalQty),
    ]);

    return {
      sourceLotId: lotId,
      targetLotId: survivingId,
      targetShelfCode,
      partNo: lot.partNo,
      qty: lot.totalQty,
      merged,
    };
  });
}
