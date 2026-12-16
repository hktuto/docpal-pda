import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { newId } from "./id.js";
import { inventoryTransactions } from "./schema/index.js";
import { now } from "./now.js";

// ---------------------------------------------------------------------------
// Admin stock-search delete stock (spec
// docs/superpowers/specs/2026-12-18-stock-search-delete-stock.md): whole-lot
// deletes and partial qty deducts from the stock-search table. Every item
// writes a negative ADJUST ledger row as the audit trail; a lot whose total
// reaches 0 (whole-lot mode, or a partial that empties it) is deleted — its
// existing ledger rows detach (inventory_lot_id = NULL, same precedent as
// the put-away emptied-lot delete) and any shelf_exchanges rows referencing
// it are removed (NOT NULL no-action FKs, audit-visibility only).
//
// Undo is NOT handled here: the admin UI delays the request by a 10 s
// client-side countdown, so this module always sees the committed delete.
// Its per-item validation IS the commit-time re-validation — items that no
// longer exist or lost their available qty are reported per item, never
// half-deleted silently.
// ---------------------------------------------------------------------------

export interface DeleteStockItemInput {
  lotId: string;
  /** Positive integer = partial deduct; absent/null/0 = the whole lot. */
  qty?: number | null;
}

export interface DeleteStockItemResult {
  lotId: string;
  ok: boolean;
  /** Error code for failed items (inventory_lot_not_found,
   *  lot_has_allocations, invalid_qty, insufficient_available). */
  error?: string;
  deletedQty: number;
  lotDeleted: boolean;
  remainingTotal: number;
  remainingAvailable: number;
}

type LockedLot = {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  shelfCode: string | null;
  boxId: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  totalQty: number;
  allocatedQty: number;
}

async function lockLot(db: AppDb, lotId: string): Promise<LockedLot | null> {
  const rows = await db.execute<LockedLot>(
    sql`SELECT il.id, il.part_no AS "partNo", il.wcl_item_no AS "wclItemNo",
               il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
               il.shelf_code AS "shelfCode", il.box_id AS "boxId", il.org_id AS "orgId",
               il.sub_inventory_code AS "subInventoryCode",
               il.total_qty AS "totalQty", il.allocated_qty AS "allocatedQty"
        FROM inventory_lots il WHERE il.id = ${lotId} FOR UPDATE`
  );
  return Array.from(rows as Iterable<LockedLot>)[0] ?? null;
}

/** Any picking/transfer allocation referencing the lot — reservations must
 *  never be deleted underneath an open order. */
async function hasAllocations(db: AppDb, lotId: string): Promise<boolean> {
  const rows = await db.execute<{ n: number }>(
    sql`SELECT (SELECT COUNT(*)::int FROM allocations WHERE inventory_lot_id = ${lotId})
              + (SELECT COUNT(*)::int FROM internal_transfer_allocations WHERE inventory_lot_id = ${lotId}) AS n`
  );
  return (Array.from(rows as Iterable<{ n: number }>)[0]?.n ?? 0) > 0;
}

/**
 * Delete stock from one or more lots (single tx). Each item is validated
 * independently and reported in `results` — one bad lot never blocks the
 * others, and failures are explicit error codes rather than silent skips.
 */
export async function deleteStockFromLots(
  db: AppDb,
  input: { items: DeleteStockItemInput[]; actorId: string | null }
): Promise<{ results: DeleteStockItemResult[] }> {
  const items = (input.items ?? []).filter(
    (it) => it && typeof it.lotId === "string" && it.lotId.trim() !== ""
  );
  if (items.length === 0) throw new HTTPException(400, { message: "items is required" });
  const at = now();
  const results: DeleteStockItemResult[] = [];

  await db.transaction(async (tx) => {
    const referenceId = newId(); // one deletion-batch id per request
    for (const item of items) {
      const lotId = item.lotId.trim();
      const fail = (error: string): DeleteStockItemResult => ({
        lotId,
        ok: false,
        error,
        deletedQty: 0,
        lotDeleted: false,
        remainingTotal: 0,
        remainingAvailable: 0,
      });
      const lot = await lockLot(tx, lotId);
      if (!lot) {
        results.push(fail("inventory_lot_not_found"));
        continue;
      }
      const wholeLot = item.qty === undefined || item.qty === null || item.qty === 0;
      let deletedQty: number;
      if (wholeLot) {
        if (lot.allocatedQty > 0 || (await hasAllocations(tx, lotId))) {
          results.push(fail("lot_has_allocations"));
          continue;
        }
        deletedQty = lot.totalQty;
      } else {
        if (!Number.isInteger(item.qty) || (item.qty as number) < 0) {
          results.push(fail("invalid_qty"));
          continue;
        }
        deletedQty = item.qty as number;
        if (deletedQty > lot.totalQty - lot.allocatedQty) {
          results.push(fail("insufficient_available"));
          continue;
        }
        if (deletedQty === 0) {
          results.push({
            lotId,
            ok: true,
            deletedQty: 0,
            lotDeleted: false,
            remainingTotal: lot.totalQty,
            remainingAvailable: lot.totalQty - lot.allocatedQty,
          });
          continue;
        }
      }
      const remainingTotal = lot.totalQty - deletedQty;
      const lotDeleted = remainingTotal <= 0;

      if (lotDeleted) {
        // Detach the lot's existing ledger rows (FK has no ON DELETE — the
        // rows keep their part/shelf/qty snapshot for the audit trail).
        await tx.execute(
          sql`UPDATE inventory_transactions SET inventory_lot_id = NULL WHERE inventory_lot_id = ${lotId}`
        );
        // shelf_exchanges lot FKs are NOT NULL with no ON DELETE and cannot
        // be detached — the table is audit visibility only (see the schema
        // header); the deleted lot's move history goes with the lot.
        await tx.execute(
          sql`DELETE FROM shelf_exchanges WHERE source_lot_id = ${lotId} OR target_lot_id = ${lotId}`
        );
        await tx.execute(sql`DELETE FROM inventory_lots WHERE id = ${lotId}`);
      } else {
        await tx.execute(
          sql`UPDATE inventory_lots SET total_qty = total_qty - ${deletedQty}, last_update_date = ${at}
              WHERE id = ${lotId}`
        );
      }

      // Negative ADJUST ledger row — the audit trail for the delete.
      // Reserved qty is never deleted: a partial deduct only reduces
      // total_qty, so the (generated) available_qty never dips below the
      // allocated floor — gated by the insufficient_available check above.
      const meta: Record<string, unknown> = {
        lotTotalBefore: lot.totalQty,
        deletedQty,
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
        qtyDelta: -deletedQty,
        dateCode: lot.dateCode,
        lotCode: lot.lotCode,
        coo: lot.coo,
        cow: lot.cow,
        referenceType: "admin_stock_delete",
        referenceId,
        actorId: input.actorId,
        txnReason: "admin stock delete",
        metadata: meta,
        txnAt: at,
      });
      results.push({
        lotId,
        ok: true,
        deletedQty,
        lotDeleted,
        remainingTotal: lotDeleted ? 0 : remainingTotal,
        remainingAvailable: lotDeleted ? 0 : remainingTotal - lot.allocatedQty,
      });
    }
  });
  return { results };
}
