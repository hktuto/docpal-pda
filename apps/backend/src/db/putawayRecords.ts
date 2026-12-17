import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll, queryGet } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";

// ---------------------------------------------------------------------------
// Put-away records export (owner 2026-12-11): the "上貨記錄" sheet — one row
// per (put-away lot × source invoice) of a receiving order, columns
// WCL Item No | Shelf-date code | qty | invoice No | Batch No.
//
// The lot↔invoice linkage is read from the PUT_AWAY on_hand ledger rows
// (inventory_transactions), which carry the lot id AND the receiving invoice
// item directly — the same source the admin order-detail put-away sub-table
// uses (2026-10-06 audit-trail enrichment). CN rows carry the standard item FK
// as NULL (it targets the standard table) with the CN item id in
// metadata.receivingInvoiceItemCnId instead (see completeCnPutAwayTx), so the
// CN query joins through that.
//
// Grain = one row per (lot, invoice): a lot merged from several invoice lines
// of the same invoice is one row (qty summed); lines from DIFFERENT invoices
// become separate rows with their own invoice no — the qty is the order's
// put-away contribution per (lot, invoice), not the whole-lot total (a shared
// lot can carry stock from other orders, which must not double-count here).
// Sort mirrors the owner's example: wcl item no, then shelf, then date code,
// then invoice no — all ascending, NULLs last.
// ---------------------------------------------------------------------------

export interface PutAwayRecordRow {
  wclItemNo: string | null;
  shelfCode: string | null;
  dateCode: string | null;
  // parts.brand of the lot's part (deduped parts master) — the date code is
  // DISPLAY-rendered per brand at render time (same chain as the admin/pda
  // screens); sorting stays on the canonical value.
  brand: string | null;
  qty: number;
  invoiceNo: string;
}

export interface PutAwayRecords {
  batchNo: string;
  rows: PutAwayRecordRow[];
}

const ORDER = sql`ORDER BY "wclItemNo" ASC NULLS LAST, "shelfCode" ASC NULLS LAST, "dateCode" ASC NULLS LAST, "invoiceNo" ASC NULLS LAST, "lotId" ASC`;

/** Standard receiving order: PUT_AWAY ledger rows joined item → invoice. */
export async function getReceivingOrderPutAwayRecords(db: AppDb, orderId: string): Promise<PutAwayRecords> {
  const order = await queryGet<{ batchNo: string }>(
    db,
    sql`SELECT batch_no AS "batchNo" FROM receiving_orders WHERE id = ${orderId}`
  );
  if (!order) throw new HTTPException(404, { message: "receiving_order_not_found" });
  const rows = await queryAll<PutAwayRecordRow & { lotId: string }>(
    db,
    sql`
      SELECT
        MIN(COALESCE(il.wcl_item_no, rii.wcl_item_no, rii.part_no)) AS "wclItemNo",
        il.shelf_code AS "shelfCode",
        il.date_code AS "dateCode",
        MIN(pm.brand) AS "brand",
        SUM(it.qty_delta)::int AS "qty",
        ri.invoice_no AS "invoiceNo",
        il.id AS "lotId"
      FROM inventory_transactions it
      JOIN inventory_lots il ON il.id = it.inventory_lot_id
      JOIN receiving_invoice_items rii ON rii.id = it.receiving_invoice_item_id
      JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
      -- Brand for the per-brand date-code display render (deduped parts
      -- master — parts.wcl_item_no is NOT unique; a plain join would fan the
      -- SUM out once per duplicate parts row).
      LEFT JOIN ${partsMasterByWcl} pm
        ON pm.wcl_item_no = COALESCE(il.wcl_item_no, rii.wcl_item_no, rii.part_no)
      WHERE ri.receiving_order_id = ${orderId}
        AND it.txn_type = 'PUT_AWAY' AND it.qty_type = 'on_hand' AND it.qty_delta > 0
      GROUP BY il.id, ri.invoice_no
      ${ORDER}
    `
  );
  return { batchNo: order.batchNo, rows };
}

/** CN receiving order (by batch_no): PUT_AWAY ledger rows joined through the
 *  CN item id stored in the ledger metadata. */
export async function getCnOrderPutAwayRecords(db: AppDb, batchNo: string): Promise<PutAwayRecords> {
  const order = await queryGet<{ batchNo: string }>(
    db,
    sql`SELECT batch_no AS "batchNo" FROM receiving_orders_cn WHERE batch_no = ${batchNo}`
  );
  if (!order) throw new HTTPException(404, { message: "receiving_cn_order_not_found" });
  const rows = await queryAll<PutAwayRecordRow & { lotId: string }>(
    db,
    sql`
      SELECT
        MIN(COALESCE(il.wcl_item_no, rii.wcl_item_no, rii.part_no)) AS "wclItemNo",
        il.shelf_code AS "shelfCode",
        il.date_code AS "dateCode",
        MIN(pm.brand) AS "brand",
        SUM(it.qty_delta)::int AS "qty",
        ri.invoice_no AS "invoiceNo",
        il.id AS "lotId"
      FROM inventory_transactions it
      JOIN inventory_lots il ON il.id = it.inventory_lot_id
      JOIN receiving_invoice_items_cn rii ON rii.id = it.metadata->>'receivingInvoiceItemCnId'
      JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
      LEFT JOIN ${partsMasterByWcl} pm
        ON pm.wcl_item_no = COALESCE(il.wcl_item_no, rii.wcl_item_no, rii.part_no)
      WHERE ri.receiving_order_id = (
              SELECT id FROM receiving_orders_cn WHERE batch_no = ${batchNo}
            )
        AND it.txn_type = 'PUT_AWAY' AND it.qty_type = 'on_hand' AND it.qty_delta > 0
      GROUP BY il.id, ri.invoice_no
      ${ORDER}
    `
  );
  return { batchNo: order.batchNo, rows };
}
