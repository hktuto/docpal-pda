import { sql, type SQL } from "drizzle-orm";
import { normalizePartNo } from "../decode/codecs.js";
import { queryAll, type DbOrTx } from "./query.js";

/** Serialize writers that can change a transfer's allocations, packages, or
 * downstream promises. Callers still use conditional quantity/state writes. */
export async function lockInternalTransferOrderRow(db: DbOrTx, transferOrderId: string): Promise<void> {
  await db.execute(sql`SELECT id FROM internal_transfer_orders WHERE id = ${transferOrderId} FOR UPDATE`);
}

/** Lock the owning order for a transfer item and return its ID. */
export async function lockInternalTransferOrderForItem(db: DbOrTx, transferItemId: string): Promise<string | null> {
  const row = await queryAll<{ id: string }>(
    db,
    sql`SELECT transfer_order_id AS id FROM internal_transfer_items WHERE id = ${transferItemId}`
  );
  const id = row[0]?.id ?? null;
  if (id) await lockInternalTransferOrderRow(db, id);
  return id;
}

/** Stable PDA grouping identity. WCL is the business key; part number is only
 * the fallback because parts.part_no is not unique. */
export function internalTransferGroupKey(partNo: string, wclItemNo: string | null): string {
  return wclItemNo?.trim()
    ? `wcl:${normalizePartNo(wclItemNo)}`
    : `part:${normalizePartNo(partNo)}`;
}

export interface InternalTransferItemAvailability {
  id: string;
  transferOrderId: string;
  orderStatus: string;
  partNo: string;
  wclItemNo: string | null;
  brand: string | null;
  qty: number;
  lineNumber: number | null;
  status: string;
  allocationQty: number;
  unshelvedQty: number;
  divertedQty: number;
  shelvedQty: number;
  promisedQty: number;
  groupKey: string;
  shelfableQty: number;
}

/**
 * Server-authoritative shelfable supply for the direct batch flow.
 *
 * Active item: max(0, remaining source allocations + unshelved/undiverted
 * packages - outstanding picking promises). Finished item: actual unshelved
 * package remainder only (finish already consumed its promised packages).
 * Never derive this from picked_qty, which also counts shelved/diverted rows.
 */
export async function loadInternalTransferItemAvailability(
  db: DbOrTx,
  transferOrderId: string
): Promise<InternalTransferItemAvailability[]> {
  const rows = await queryAll<Omit<InternalTransferItemAvailability, "groupKey" | "shelfableQty">>(
    db,
    sql`WITH own_alloc AS (
          SELECT ita.transfer_item_id, SUM(ita.qty)::int AS qty
          FROM internal_transfer_allocations ita
          JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
          WHERE iti.transfer_order_id = ${transferOrderId} AND ita.qty > 0
          GROUP BY ita.transfer_item_id
        ), pkg AS (
          SELECT itp.transfer_item_id,
                 COALESCE(SUM(itp.qty) FILTER (
                   WHERE itp.picking_package_id IS NULL AND itp.shelf_code IS NULL
                 ), 0)::int AS unshelved,
                 COALESCE(SUM(itp.qty) FILTER (
                   WHERE itp.picking_package_id IS NOT NULL
                 ), 0)::int AS diverted,
                 COALESCE(SUM(itp.qty) FILTER (
                   WHERE itp.picking_package_id IS NULL AND itp.shelf_code IS NOT NULL
                 ), 0)::int AS shelved
          FROM internal_transfer_packages itp
          WHERE itp.transfer_order_id = ${transferOrderId}
          GROUP BY itp.transfer_item_id
        ), promise AS (
          SELECT a.internal_transfer_item_id, SUM(a.qty)::int AS qty
          FROM allocations a
          JOIN internal_transfer_items iti ON iti.id = a.internal_transfer_item_id
          WHERE iti.transfer_order_id = ${transferOrderId} AND a.qty > 0
          GROUP BY a.internal_transfer_item_id
        )
        SELECT iti.id, iti.transfer_order_id AS "transferOrderId",
               ito.status AS "orderStatus", iti.part_no AS "partNo",
               iti.wcl_item_no AS "wclItemNo", iti.qty,
               iti.line_number AS "lineNumber", iti.status,
               (SELECT pt.brand FROM parts pt
                WHERE upper(replace(pt.wcl_item_no, ' ', '')) = upper(replace(COALESCE(iti.wcl_item_no, iti.part_no), ' ', ''))
                LIMIT 1) AS brand,
               COALESCE(oa.qty, 0) AS "allocationQty",
               COALESCE(p.unshelved, 0) AS "unshelvedQty",
               COALESCE(p.diverted, 0) AS "divertedQty",
               COALESCE(p.shelved, 0) AS "shelvedQty",
               COALESCE(pr.qty, 0) AS "promisedQty"
        FROM internal_transfer_items iti
        JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
        LEFT JOIN own_alloc oa ON oa.transfer_item_id = iti.id
        LEFT JOIN pkg p ON p.transfer_item_id = iti.id
        LEFT JOIN promise pr ON pr.internal_transfer_item_id = iti.id
        WHERE iti.transfer_order_id = ${transferOrderId}
        ORDER BY iti.line_number NULLS LAST, iti.created_date, iti.id`
  );
  return rows.map((row) => {
    const usable = row.status !== "cancelled" && row.qty > 0;
    const shelfableQty = !usable
      ? 0
      : row.orderStatus === "finished"
        ? row.unshelvedQty
        : Math.max(0, row.allocationQty + row.unshelvedQty - row.promisedQty);
    return {
      ...row,
      groupKey: internalTransferGroupKey(row.partNo, row.wclItemNo),
      shelfableQty,
    };
  });
}

/** Quantity no longer available as future transfer supply because its package
 * was diverted to picking or already placed on a destination shelf. The OR is
 * deliberate: a row carrying both markers is subtracted once. */
export function transferConsumedPackageQtySql(itemId: SQL): SQL {
  return sql`(SELECT COALESCE(SUM(itp_used.qty), 0)::int
              FROM internal_transfer_packages itp_used
              WHERE itp_used.transfer_item_id = ${itemId}
                AND (itp_used.picking_package_id IS NOT NULL OR itp_used.shelf_code IS NOT NULL))`;
}
