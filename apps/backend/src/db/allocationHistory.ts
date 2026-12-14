// Allocation history archive (owner decision 2026-12-13, plan A): every site
// that deletes an allocations row — or shrinks one's qty — archives the
// removed portion into allocation_history inside its own transaction. The
// admin picking detail reads archived rows so released/picked allocation
// lines stay visible after the live rows are gone (the RESERVE ledger's
// allocation reference otherwise breaks on delete — HK order
// 01M9A34DJP8NBMGNBX2PWQGSZ6 incident).
//
// Reasons (the admin UI renders them human-readable, i18n key
// admin.pages.pickingOrders.allocReason.<reason>):
// - released      — admin/status-override/cancel-cron releases (allocation
//                   freed while the stock goes back to the pool)
// - picked        — a picking scan consumed the allocation's qty
//                   (reduceAllocation)
// - stolen        — override steal (stealAllocationsOnSource)
// - reallocated   — recompute wipe/rebuild, confirm-arrival re-allocate,
//                   admin transfer between items, snapshot-restore release
// - auto-released — the put-away dock auto-release (stale unconfirmed
//                   picking orders blocking put-away)
// - wipe          — dev UAT inventory wipe

import { sql, type SQL } from "drizzle-orm";
import { queryRun, type DbOrTx } from "./query.js";

export type AllocationArchiveReason =
  | "released"
  | "picked"
  | "stolen"
  | "reallocated"
  | "auto-released"
  | "wipe";

/** Shared join block for the display snapshot: lot first, then receiving
 *  item, then the picking item's part_no as the last fallback (same COALESCE
 *  order as the ledger rows in allocate.ts). */
const snapshotSelect = sql`
  COALESCE(il.part_no, rii.part_no, pi.part_no) AS "partNo",
  il.shelf_code AS "shelfCode",
  COALESCE(il.lot_code, rii.lot_code) AS "lotCode",
  COALESCE(il.date_code, rii.date_code) AS "dateCode",
  COALESCE(il.coo, rii.coo) AS "coo",
  COALESCE(il.cow, rii.cow) AS "cow"`;

const snapshotJoins = sql`
  JOIN picking_items pi ON pi.id = a.picking_item_id
  LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
  LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id`;

const insertColumns = sql`
  INSERT INTO allocation_history
    (id, allocation_id, picking_order_id, picking_item_id, qty, manual,
     inventory_lot_id, receiving_invoice_item_id, receiving_order_id, internal_transfer_item_id,
     part_no, shelf_code, lot_code, date_code, coo, cow, reason, actor_id, archived_at)`;

/**
 * Delete the allocations matched by `where` and archive every removed row in
 * one statement (data-modifying CTE — the archive never sees rows the DELETE
 * didn't remove, and rolls back with the caller's transaction). Returns the
 * number of archived rows.
 */
export async function archiveAllocationDeletes(
  tx: DbOrTx,
  opts: { where: SQL; reason: AllocationArchiveReason; actorId: string | null }
): Promise<number> {
  const res = await queryRun(
    tx,
    sql`
      WITH doomed AS (
        DELETE FROM allocations a WHERE ${opts.where} RETURNING a.*
      )
      ${insertColumns}
      SELECT gen_random_uuid(), d.id, pi.picking_order_id, d.picking_item_id, d.qty, d.manual,
             d.inventory_lot_id, d.receiving_invoice_item_id, d.receiving_order_id, d.internal_transfer_item_id,
             ${snapshotSelect},
             ${opts.reason}, ${opts.actorId}, now()
      FROM doomed d
      JOIN picking_items pi ON pi.id = d.picking_item_id
      LEFT JOIN inventory_lots il ON il.id = d.inventory_lot_id
      LEFT JOIN receiving_invoice_items rii ON rii.id = d.receiving_invoice_item_id`
  );
  return res.changes;
}

/**
 * Archive the `qty` portion shrunk away from one allocation (the surviving
 * row keeps its remainder — only the removed part is archived). Must run
 * while the allocation row still exists (before or after the qty UPDATE —
 * both work; the snapshot columns are unaffected by the qty change).
 */
export async function archiveAllocationShrink(
  tx: DbOrTx,
  opts: { allocationId: string; qty: number; reason: AllocationArchiveReason; actorId: string | null }
): Promise<void> {
  await queryRun(
    tx,
    sql`
      ${insertColumns}
      SELECT gen_random_uuid(), a.id, pi.picking_order_id, a.picking_item_id, ${opts.qty}, a.manual,
             a.inventory_lot_id, a.receiving_invoice_item_id, a.receiving_order_id, a.internal_transfer_item_id,
             ${snapshotSelect},
             ${opts.reason}, ${opts.actorId}, now()
      FROM allocations a
      ${snapshotJoins}
      WHERE a.id = ${opts.allocationId}`
  );
}
