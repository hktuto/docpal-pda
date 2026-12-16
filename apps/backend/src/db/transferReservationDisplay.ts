// Internal-transfer reservation display for receiving-order views (admin
// receiving detail allocation tooltip + live shipper export, owner bug
// 2026-12-17). The receiving side's allocation reads only joined
// `allocations` (picking), so stock reserved by an internal transfer
// (internal_transfer_allocations, ita) was invisible even though the shared
// pool invariant nets it everywhere (allocate.ts).
//
// Display spec (owner): each ita reservation renders as
//   - the PICKING order's number when the transfer item is promised to
//     picking orders (allocations.internal_transfer_item_id — the divert
//     case, spec 2026-11-17-internal-transfer-allocation-supply-design.md),
//   - the TRANSFER order's own number otherwise (pure transfer reservation).
//
// A picking promise consumes the transfer item's supply as a whole, not a
// specific ita row, so the per-row split below is a deterministic FIFO
// attribution: ita rows of one transfer item in created_date order consume
// the item's picking allocations in (priority_seq, order_no) order; the
// unattributed remainder stays a pure transfer reservation. Both queries
// pull ALL ita/picking rows of every transfer item touching the receiving
// order (not just this order's rows), so the attribution is consistent when
// several receiving orders feed the same transfer item.

import { inArray, sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll } from "./query.js";

export interface TransferReservationIta {
  itaId: string;
  transferItemId: string;
  transferOrderId: string;
  transferOrderNo: string;
  transferStatus: string;
  transferPrioritySeq: number;
  transferFromOrgId: number | null;
  transferFromSubInventoryCode: string | null;
  /** ito.customer_name — the transfer order's own customer (pure
   *  reservations have no picking order to take a customer from; the shipper
   *  slot shows this name the same way a picking slot shows its customer). */
  transferCustomerName: string | null;
  /** iti.part_no — the transfer item's part (dock rows trace by part). */
  partNo: string;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  qty: number;
  manual: boolean;
}

export interface TransferDivertSlice {
  allocationId: string;
  pickingItemId: string;
  pickingOrderId: string;
  pickingOrderNo: string;
  pickingOrderStatus: string;
  pickingPrioritySeq: number;
  pickingOrgId: number | null;
  pickingSubInventoryCode: string | null;
  customerCode: string | null;
  customerLabel: string | null;
}

export interface TransferReservationSegment {
  ita: TransferReservationIta;
  qty: number;
  /** Set when this slice of the reservation is diverted to a picking order. */
  divert: TransferDivertSlice | null;
}

export async function loadTransferReservationSegments(
  db: AppDb,
  receivingOrderId: string
): Promise<TransferReservationSegment[]> {
  const itaRows = await queryAll<TransferReservationIta & { createdDate: string }>(
    db,
    sql`
      WITH hit_items AS (
        SELECT DISTINCT ita.transfer_item_id
        FROM internal_transfer_allocations ita
        LEFT JOIN receiving_invoice_items rii ON rii.id = ita.receiving_invoice_item_id
        LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ita.qty > 0
          AND (ita.receiving_order_id = ${receivingOrderId}
               OR ri.receiving_order_id = ${receivingOrderId})
      )
      SELECT
        ita.id AS "itaId",
        ita.transfer_item_id AS "transferItemId",
        ito.id AS "transferOrderId",
        ito.order_no AS "transferOrderNo",
        ito.status AS "transferStatus",
        ito.priority_seq AS "transferPrioritySeq",
        ito.from_org_id AS "transferFromOrgId",
        ito.from_sub_inventory_code AS "transferFromSubInventoryCode",
        ito.customer_name AS "transferCustomerName",
        iti.part_no AS "partNo",
        ita.receiving_invoice_item_id AS "receivingInvoiceItemId",
        ita.receiving_order_id AS "receivingOrderId",
        ita.qty,
        ita.manual,
        ita.created_date AS "createdDate"
      FROM internal_transfer_allocations ita
      JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
      JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
      WHERE ita.qty > 0
        AND ita.transfer_item_id IN (SELECT transfer_item_id FROM hit_items)
      ORDER BY ita.transfer_item_id, ita.created_date, ita.id
    `
  );
  if (itaRows.length === 0) return [];

  const transferItemIds = [...new Set(itaRows.map((r) => r.transferItemId))];
  const divertRows = await queryAll<TransferDivertSlice & { transferItemId: string; qty: number }>(
    db,
    sql`
      SELECT
        a.internal_transfer_item_id AS "transferItemId",
        a.id AS "allocationId",
        a.qty,
        pi.id AS "pickingItemId",
        po.id AS "pickingOrderId",
        po.order_no AS "pickingOrderNo",
        po.status AS "pickingOrderStatus",
        po.priority_seq AS "pickingPrioritySeq",
        po.org_id AS "pickingOrgId",
        po.sub_inventory_code AS "pickingSubInventoryCode",
        po.customer_code AS "customerCode",
        cp.label AS "customerLabel"
      FROM allocations a
      JOIN picking_items pi ON pi.id = a.picking_item_id
      JOIN picking_orders po ON po.id = pi.picking_order_id
      LEFT JOIN customer_profiles cp ON cp.customers ? po.customer_code
      WHERE a.qty > 0
        AND ${inArray(sql`a.internal_transfer_item_id`, transferItemIds)}
      ORDER BY a.internal_transfer_item_id, po.priority_seq, po.order_no, a.id
    `
  );

  const divertByItem = new Map<string, { slice: TransferDivertSlice; remaining: number }[]>();
  for (const d of divertRows) {
    const { transferItemId: _t, qty, ...slice } = d;
    const list = divertByItem.get(d.transferItemId) ?? [];
    list.push({ slice, remaining: qty });
    divertByItem.set(d.transferItemId, list);
  }

  const segments: TransferReservationSegment[] = [];
  for (const row of itaRows) {
    const { createdDate: _c, ...ita } = row;
    let left = ita.qty;
    for (const d of divertByItem.get(ita.transferItemId) ?? []) {
      if (left <= 0) break;
      const take = Math.min(left, d.remaining);
      if (take <= 0) continue;
      segments.push({ ita, qty: take, divert: d.slice });
      d.remaining -= take;
      left -= take;
    }
    if (left > 0) segments.push({ ita, qty: left, divert: null });
  }
  return segments;
}
