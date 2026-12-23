import { newId } from "./id.js";
import { inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, type DbOrTx } from "./query.js";
import { internalTransferAllocations, inventoryTransactions } from "./schema/index.js";
import { emitEvent } from "./events.js";
import { now } from "./now.js";
import { allowDockStock } from "../config.js";
import { receivingSubInventoryRules } from "../config.js";
import { logTransition, recomputeLot } from "./picking.js";
import {
  loadLotSources,
  workLockExpiry,
  resolveFromSubinventoryLocation,
  resolveDemandLocation,
  refreshAllocationStatus,
  resolveTransferSupplyPair,
  transferSupplyPairMatches,
  type DemandRow,
} from "./allocate.js";
import { transferConsumedPackageQtySql } from "./internalTransferAvailability.js";
import { archiveAllocationDeletes } from "./allocationHistory.js";

// ---------------------------------------------------------------------------
// Internal transfer allocation engine (spec
// docs/superpowers/specs/2026-11-10-internal-transfer-admin-allocate-design.md).
//
// An internal transfer order is a DEMAND exactly like a picking order: admin
// presses per-order Re-allocate, sources are restricted to the order's from_
// (org_id, sub_inventory_code) pair (share-group widened, NULL pair =
// org-agnostic — the same rule as the picking engine). The pair resolves via
// transferFromScope: the order's OWN raw synced from_ pair (owner rule
// 2026-12-23 — the source never looks at order_no/po_no receiving rules),
// except for foreign ERP offices whose stock intentionally lives in another
// org's partition, which keep the tn conversion (from_subinventory → Org
// rule, spec 2026-09-03) without the po_no-based sub resolution.
//
// Mirrors allocateAll/allocateForPickingOrder's wipe/rebuild mechanics on
// purpose — keep them in sync when the allocation rules change (same note as
// allocate.ts). Deliberate divergences from the picking cores:
//   - separate allocation table (internal_transfer_allocations), so a
//     transfer's rows survive every PICKING wipe; only its own Re-allocate
//     wipes them (order-scoped, non-manual rows only).
//   - no dock pre-passes (PO / perfect-match pinning) — admins pin manually.
//   - order status is untouched; allocation_status carries the state (the
//     pending → allocated confirm arrives with the stage-2 PDA gate).
//
// Shared-pool invariant: availability nets BOTH allocation tables everywhere
// (loadReceivingSources here nets all picking rows + other transfers' rows;
// the picking-side loaders net transfer rows — see allocate.ts / picking.ts).
// ---------------------------------------------------------------------------

export interface TransferDemandRow {
  transferItemId: string;
  partNo: string;
  openQty: number;
}

export interface TransferAllocateResult {
  demands: number;
  fullyAllocated: number;
  partiallyAllocated: number;
  allocationsCreated: number;
  allocationsRemoved: number;
  skippedReceivingSources: number;
  changed: boolean;
  durationMs: number;
}

/** Source scope for a transfer order's stock/dock lookups. Owner rule
 *  (2026-12-23, MC2612-0024 incident): the source scope IS the order's own
 *  raw synced from_ pair — the ERP office where the goods sit — never
 *  re-derived from order_no / additional_data po_no receiving rules. Stock
 *  matching is widened by sub_inventory_share_members (the source queries
 *  and the availability dialog all widen), so a raw sub reaches its group
 *  siblings' stock too. Two exceptions keep older behavior:
 *  - An office whose from_org_id has its OWN receivingSubInventoryRules
 *    group keeps the raw pair untouched (spec
 *    2026-12-02-transfer-scope-multi-store1-design.md: 143/STORE1, 140/*,
 *    2/STORE1 orders stay in their own partition). The former rule-based
 *    sub re-resolution here mis-scoped MC2612-0024 — order_no matched no
 *    pattern, the group default STORE1 won, and the 140/HUAWEI lot was
 *    hidden.
 *  - An office with NO own group keeps the tn conversion (spec 2026-09-03:
 *    pickingFromSubinventoryOrgs keyed on the code — foreign offices'
 *    stock intentionally lives in another org's partition, e.g.
 *    7/SZHK2 → 143/STORE1), but resolves the sub with ruleRef = null:
 *    the converted org's rule group default applies (with the raw-code
 *    fallback when the group has no default), never a po_no pattern match
 *    — same owner rule, the source does not read po_no.
 *  Sync (no DB access): the org_info validation of the old resolved sub is
 *  gone — raw pairs are never validated, an invalid pair simply matches
 *  nothing and is surfaced to the admin.
 *  Used by the allocation engine, the PDA scanned-shelf fallback, and the
 *  admin availability dialog. */
export function transferFromScope(order: {
  fromOrgId: number | null;
  fromSubInventoryCode: string | null;
}): { orgId: number | null; subInventoryCode: string | null } {
  const raw = { orgId: order.fromOrgId, subInventoryCode: order.fromSubInventoryCode };
  const fromOrgId = order.fromOrgId;
  if (fromOrgId == null) return raw;
  const ownGroup = receivingSubInventoryRules().find((g) => g.orgIds.includes(fromOrgId));
  if (ownGroup) return raw;
  const converted = resolveFromSubinventoryLocation(order.fromSubInventoryCode, null);
  if (!converted || converted.orgId === fromOrgId) {
    return raw;
  }
  return converted;
}

/** Open demands of ONE transfer order — no item status clause (explicit
 *  repair path, mirroring the picking order-only scope). Open qty = qty −
 *  Σ internal_transfer_packages (stage-2 records; 0 until then). */
async function loadTransferDemands(dbOrTx: DbOrTx, transferOrderId: string): Promise<TransferDemandRow[]> {
  return queryAll<TransferDemandRow>(
    dbOrTx,
    sql`SELECT iti.id AS "transferItemId",
               iti.part_no AS "partNo",
               (iti.qty - COALESCE(pkg.qty, 0)) AS "openQty"
        FROM internal_transfer_items iti
        LEFT JOIN (
          SELECT transfer_item_id, SUM(qty)::int AS qty
          FROM internal_transfer_packages GROUP BY transfer_item_id
        ) pkg ON pkg.transfer_item_id = iti.id
        WHERE iti.transfer_order_id = ${transferOrderId}
          AND iti.qty > COALESCE(pkg.qty, 0)
        ORDER BY iti.line_number NULLS LAST, iti.part_no`
  );
}

interface TransferReceivingRow {
  receivingInvoiceItemId: string;
  receivingOrderId: string;
  ctnNo: string | null;
  dateCode: string | null;
  poNo: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  available: number;
}

/**
 * Dock sources for one transfer demand. Transfer-scope netting (mirror of
 * loadReceivingSources with netAllRemaining, plus the other side of the
 * shared pool): every PICKING allocation row survives a transfer-order-scoped
 * wipe, and so does every OTHER transfer order's row — both are subtracted.
 * The target order's own rows are excluded (they are being wiped).
 */
async function loadTransferReceivingSources(
  dbOrTx: DbOrTx,
  d: TransferDemandRow,
  from: { orgId: number | null; subInventoryCode: string | null },
  transferOrderId: string
): Promise<TransferReceivingRow[]> {
  return queryAll<TransferReceivingRow>(
    dbOrTx,
    sql`SELECT rii.id AS "receivingInvoiceItemId",
               ro.id AS "receivingOrderId",
               rii.ctn_no AS "ctnNo",
               rii.date_code AS "dateCode",
               rii.po_no AS "poNo",
               rii.org_id AS "orgId",
               rii.sub_inventory_code AS "subInventoryCode",
               (rii.received_qty - rii.picked_qty
                 - COALESCE(locked_ii.qty, 0) - COALESCE(locked_ro.qty, 0)) AS "available"
        FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
        LEFT JOIN (
          SELECT rii_id, SUM(qty)::int AS qty FROM (
            SELECT a.receiving_invoice_item_id AS rii_id, a.qty
            FROM allocations a
            WHERE a.receiving_invoice_item_id IS NOT NULL
            UNION ALL
            SELECT ita.receiving_invoice_item_id, ita.qty
            FROM internal_transfer_allocations ita
            JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
            WHERE ita.receiving_invoice_item_id IS NOT NULL
              AND iti.transfer_order_id <> ${transferOrderId}
          ) u GROUP BY rii_id
        ) locked_ii ON locked_ii.rii_id = rii.id
        LEFT JOIN (
          SELECT ro_id, SUM(qty)::int AS qty FROM (
            SELECT a.receiving_order_id AS ro_id, a.qty
            FROM allocations a
            JOIN picking_items pi ON pi.id = a.picking_item_id
            WHERE a.receiving_order_id IS NOT NULL AND pi.part_no = ${d.partNo}
            UNION ALL
            SELECT ita.receiving_order_id, ita.qty
            FROM internal_transfer_allocations ita
            JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
            WHERE ita.receiving_order_id IS NOT NULL
              AND iti.part_no = ${d.partNo}
              AND iti.transfer_order_id <> ${transferOrderId}
          ) u GROUP BY ro_id
        ) locked_ro ON locked_ro.ro_id = ro.id
        WHERE (rii.part_no = ${d.partNo} OR rii.wcl_item_no = ${d.partNo})
          AND ro.status IN ('in_hand', 'provisional_received')
          AND (${from.orgId}::int IS NULL OR rii.org_id = ${from.orgId})
          AND (${from.subInventoryCode}::text IS NULL
               OR upper(rii.sub_inventory_code) = upper(${from.subInventoryCode})
               OR EXISTS (SELECT 1 FROM sub_inventory_share_members sm_d
                          JOIN sub_inventory_share_members sm_s ON sm_s.share_group = sm_d.share_group
                          WHERE sm_d.org_id = ${from.orgId} AND upper(sm_d.code) = upper(${from.subInventoryCode})
                            AND sm_s.org_id = rii.org_id AND upper(sm_s.code) = upper(rii.sub_inventory_code)))
          AND (rii.received_qty - rii.picked_qty
                - COALESCE(locked_ii.qty, 0) - COALESCE(locked_ro.qty, 0)) > 0
        ORDER BY rii.date_code ASC NULLS LAST, rii.id`
  );
}

/** internal_transfer_orders.allocation_status recompute — mirror of
 *  refreshAllocationStatus for the transfer demand world. Runs the
 *  negative-qty auto-close first (spec
 *  2026-11-17-internal-transfer-negative-qty-autoclose-design.md): an order
 *  whose lines all have qty <= 0 has no pickable demand, so it is closed as
 *  finished instead of sitting pending forever. Header-only orders are NOT
 *  closed — sync may insert the header before its lines arrive. */
export async function refreshTransferAllocationStatus(dbOrTx: DbOrTx): Promise<void> {
  const closable = await queryAll<{ id: string; status: string }>(
    dbOrTx,
    sql`SELECT o.id, o.status FROM internal_transfer_orders o
        WHERE o.status IN ('pending', 'allocated', 'picking')
          AND EXISTS (SELECT 1 FROM internal_transfer_items iti WHERE iti.transfer_order_id = o.id)
          AND NOT EXISTS (SELECT 1 FROM internal_transfer_items iti WHERE iti.transfer_order_id = o.id AND iti.qty > 0)`
  );
  for (const o of closable) {
    await dbOrTx.execute(
      sql`UPDATE internal_transfer_orders SET status = 'finished', working_by = NULL, working_at = NULL, last_update_date = ${now()}
          WHERE id = ${o.id} AND status = ${o.status}`
    );
    await logTransition(dbOrTx, {
      entityType: "internal_transfer_order",
      entityId: o.id,
      fromState: o.status,
      toState: "finished",
      actorId: null,
      metadata: { reason: "no_positive_qty" },
    });
  }
  await dbOrTx.execute(sql`
    UPDATE internal_transfer_orders ito
    SET allocation_status = agg.new_status, last_update_date = now()
    FROM (
      SELECT ito2.id,
             CASE
               WHEN COALESCE(SUM(iti.allocated_qty), 0) = COALESCE(SUM(iti.qty), 0) - COALESCE(SUM(pkg.qty), 0) THEN 'allocated'
               WHEN COALESCE(SUM(iti.allocated_qty), 0) > 0 THEN 'partial'
               ELSE 'unallocated'
             END AS new_status
      FROM internal_transfer_orders ito2
      LEFT JOIN internal_transfer_items iti ON iti.transfer_order_id = ito2.id
      LEFT JOIN (
        SELECT transfer_item_id, SUM(qty)::int AS qty
        FROM internal_transfer_packages GROUP BY transfer_item_id
      ) pkg ON pkg.transfer_item_id = iti.id
      WHERE ito2.status IN ('pending', 'allocated', 'picking')
      GROUP BY ito2.id
    ) agg
    WHERE ito.id = agg.id
      AND ito.allocation_status IS DISTINCT FROM agg.new_status
  `);
}

/** internal_transfer_items: allocated_qty = Σ internal_transfer_allocations,
 *  picked_qty = Σ internal_transfer_packages (no boxing concept), status =
 *  'picked' once picked_qty covers qty (qty > 0 — a negative line has no
 *  pickable demand and must not read as picked). Mirrors recomputePickingItem. */
export async function recomputeTransferItem(tx: DbOrTx, transferItemId: string): Promise<void> {
  const alloc = await queryGet<{ s: number }>(
    tx,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM internal_transfer_allocations WHERE transfer_item_id = ${transferItemId}`
  );
  const picked = await queryGet<{ s: number }>(
    tx,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM internal_transfer_packages WHERE transfer_item_id = ${transferItemId}`
  );
  await tx.execute(
    sql`UPDATE internal_transfer_items SET allocated_qty = ${alloc?.s ?? 0}, picked_qty = ${picked?.s ?? 0},
           status = CASE WHEN qty > 0 AND ${picked?.s ?? 0} >= qty THEN 'picked' ELSE 'pending' END,
           last_update_date = ${now()}
        WHERE id = ${transferItemId}`
  );
}

/**
 * Order-scoped wipe/rebuild for ONE internal transfer order (the admin
 * "Re-allocate" button — mirror of allocateForPickingOrder). 404
 * transfer_order_not_found; 409 order_not_open unless pending/allocated/
 * picking; 409 lock_held when a live work lock is held (stage-2 PDA).
 * shortcut: no dock pre-passes (PO / perfect-match) — admins pin manually;
 * revisit when stage-2 transfer picking makes dock sourcing common.
 */
export async function allocateForInternalTransferOrder(db: AppDb, transferOrderId: string): Promise<TransferAllocateResult> {
  const startedAt = Date.now();
  return db.transaction(async (tx) => {
    // The status + work-lock check lives INSIDE the transaction, locking the
    // order row (same rationale as allocateForPickingOrder, audit 2026-11-06
    // #12 — a stage-2 PDA claim can't land between the check and the wipe).
    const order = await queryGet<{
      id: string;
      status: string;
      orderNo: string;
      fromOrgId: number | null;
      fromSubInventoryCode: string | null;
      poNo: string | null;
      workingBy: string | null;
      workingAt: Date | null;
      holderName: string | null;
    }>(
      tx,
      sql`SELECT ito.id, ito.status, ito.order_no AS "orderNo", ito.from_org_id AS "fromOrgId",
                 ito.from_sub_inventory_code AS "fromSubInventoryCode",
                 ito.additional_data ->> 'po_no' AS "poNo",
                 ito.working_by AS "workingBy", ito.working_at AS "workingAt",
                 u.display_name AS "holderName"
          FROM internal_transfer_orders ito
          LEFT JOIN users u ON u.id = ito.working_by
          WHERE ito.id = ${transferOrderId}
          FOR UPDATE OF ito`
    );
    if (!order) throw new HTTPException(404, { message: "transfer_order_not_found" });
    if (order.status !== "pending" && order.status !== "allocated" && order.status !== "picking") {
      throw new HTTPException(409, { message: "order_not_open" });
    }
    if (order.workingBy && order.workingAt && order.workingAt >= workLockExpiry()) {
      throw new HTTPException(409, {
        message: "lock_held",
        res: new Response(
          JSON.stringify({ error: "lock_held", holderId: order.workingBy, holderName: order.holderName }),
          { status: 409, headers: { "content-type": "application/json" } }
        ),
      });
    }

    const result: TransferAllocateResult = {
      demands: 0,
      fullyAllocated: 0,
      partiallyAllocated: 0,
      allocationsCreated: 0,
      allocationsRemoved: 0,
      skippedReceivingSources: 0,
      changed: false,
      durationMs: 0,
    };
    const demands = await loadTransferDemands(tx, transferOrderId);
    result.demands = demands.length;
    if (demands.length === 0) {
      await refreshTransferAllocationStatus(tx);
      await emitEvent(tx, {
        type: "allocation.finished",
        topics: ["/internal-transfer-orders"],
        data: { ...result, changed: false },
      });
      result.durationMs = Date.now() - startedAt;
      return result;
    }

    // Wipe existing non-manual rows of the order's items (+ RESERVE reversals).
    const itemIds = demands.map((d) => d.transferItemId);
    const existing = await queryAll<{
      id: string;
      transferItemId: string;
      inventoryLotId: string | null;
      receivingInvoiceItemId: string | null;
      receivingOrderId: string | null;
      qty: number;
      manual: boolean;
      partNo: string;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      shelfCode: string | null;
      shelfKnown: boolean;
      boxId: string | null;
    }>(
      tx,
      sql`SELECT ita.id, ita.transfer_item_id AS "transferItemId",
                 ita.inventory_lot_id AS "inventoryLotId",
                 ita.receiving_invoice_item_id AS "receivingInvoiceItemId",
                 ita.receiving_order_id AS "receivingOrderId", ita.qty, ita.manual,
                 COALESCE(il.part_no, rii.part_no, iti.part_no) AS "partNo",
                 COALESCE(il.date_code, rii.date_code) AS "dateCode",
                 COALESCE(il.lot_code, rii.lot_code) AS "lotCode",
                 COALESCE(il.coo, rii.coo) AS "coo",
                 COALESCE(il.cow, rii.cow) AS "cow",
                 il.shelf_code AS "shelfCode",
                 (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = il.shelf_code)) AS "shelfKnown",
                 COALESCE(il.box_id, rii.ctn_no) AS "boxId"
          FROM internal_transfer_allocations ita
          JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
          LEFT JOIN inventory_lots il ON il.id = ita.inventory_lot_id
          LEFT JOIN receiving_invoice_items rii ON rii.id = ita.receiving_invoice_item_id
          WHERE ${inArray(sql`ita.transfer_item_id`, itemIds)}`
    );
    const allocationKey = (
      transferItemId: string,
      inventoryLotId: string | null,
      receivingInvoiceItemId: string | null,
      receivingOrderId: string | null,
      qty: number
    ) => `${transferItemId}|${inventoryLotId ?? ""}|${receivingInvoiceItemId ?? ""}|${receivingOrderId ?? ""}|${qty}`;
    const beforeKeys = existing.filter((a) => !a.manual).map((a) =>
      allocationKey(a.transferItemId, a.inventoryLotId, a.receivingInvoiceItemId, a.receivingOrderId, a.qty)
    );
    const afterKeys: string[] = [];
    const txnRows: (typeof inventoryTransactions.$inferInsert)[] = [];
    const lotDelta = new Map<string, number>();
    const manualQtyByItem = new Map<string, number>();

    for (const a of existing) {
      if (a.manual) {
        manualQtyByItem.set(a.transferItemId, (manualQtyByItem.get(a.transferItemId) ?? 0) + a.qty);
        continue;
      }
      result.allocationsRemoved += 1;
      if (a.inventoryLotId) {
        lotDelta.set(a.inventoryLotId, (lotDelta.get(a.inventoryLotId) ?? 0) - a.qty);
      }
      txnRows.push({
        id: newId(),
        inventoryLotId: a.inventoryLotId,
        partNo: a.partNo,
        shelfCode: a.shelfKnown ? a.shelfCode : null,
        boxId: a.boxId,
        txnType: "RESERVE",
        qtyType: "reserved",
        qtyDelta: -a.qty,
        dateCode: a.dateCode,
        lotCode: a.lotCode,
        coo: a.coo,
        cow: a.cow,
        referenceType: "internal_transfer_allocation",
        referenceId: a.id,
        receivingInvoiceItemId: a.receivingInvoiceItemId,
        txnReason: "recompute: release",
        txnAt: now(),
      });
    }
    await tx.execute(
      sql`DELETE FROM internal_transfer_allocations WHERE ${inArray(sql`transfer_item_id`, itemIds)} AND NOT manual`
    );
    // Negative lot deltas up front so the source queries see net availability
    // (same ordering rationale as allocateAll).
    for (const [lotId, delta] of lotDelta) {
      if (delta === 0) continue;
      await tx.execute(
        sql`UPDATE inventory_lots il SET allocated_qty = allocated_qty + ${delta} WHERE il.id = ${lotId} AND (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = il.shelf_code))`
      );
    }
    lotDelta.clear();

    const from = transferFromScope(order);
    const lotUsed = new Map<string, number>();
    const recvUsed = new Map<string, number>();

    for (const d of demands) {
      // Synthesized picking DemandRow carrying the transfer's resolved source
      // scope (transferFromScope — the order's raw from_ pair, share-group
      // widened; foreign offices without their own rule group keep the tn
      // conversion).
      const lotDemand: DemandRow = {
        pickingItemId: d.transferItemId,
        partNo: d.partNo,
        openQty: d.openQty,
        customerCode: null,
        orgId: from.orgId,
        subInventoryCode: from.subInventoryCode,
        orderNo: null,
        itemPoNo: null,
        orderPoNo: null,
        fromSubinventory: null,
      };
      let remaining = Math.max(0, d.openQty - (manualQtyByItem.get(d.transferItemId) ?? 0));
      const allocatedForItem: { qty: number; lotId?: string; recv?: { receivingInvoiceItemId: string; receivingOrderId: string; ctnNo: string | null; dateCode: string | null } }[] = [];

      // 1. shelf stock, FIFO by date_code — lot availability is counter-based
      //    (total_qty − allocated_qty), so transfer and picking reservations
      //    net each other with no query change.
      const lots = await loadLotSources(tx, lotDemand);
      for (const lot of lots) {
        if (remaining <= 0) break;
        const usable = lot.available - (lotUsed.get(lot.lotId) ?? 0);
        if (usable <= 0) continue;
        const take = Math.min(usable, remaining);
        allocatedForItem.push({ qty: take, lotId: lot.lotId });
        lotUsed.set(lot.lotId, (lotUsed.get(lot.lotId) ?? 0) + take);
        remaining -= take;
      }

      // 2. dock stock, FIFO — transfer-scope netting (both tables, other
      //    orders only) lives inside loadTransferReceivingSources.
      if (remaining > 0 && allowDockStock()) {
        const rows = await loadTransferReceivingSources(tx, d, from, transferOrderId);
        for (const r of rows) {
          if (remaining <= 0) break;
          if (r.orgId === null || r.subInventoryCode === null) {
            result.skippedReceivingSources += 1;
            continue;
          }
          const key = r.ctnNo ? `item:${r.receivingInvoiceItemId}` : `order:${r.receivingOrderId}:${d.partNo}`;
          const usable = r.available - (recvUsed.get(key) ?? 0);
          if (usable <= 0) continue;
          const take = Math.min(usable, remaining);
          allocatedForItem.push({
            qty: take,
            recv: { receivingInvoiceItemId: r.receivingInvoiceItemId, receivingOrderId: r.receivingOrderId, ctnNo: r.ctnNo, dateCode: r.dateCode },
          });
          recvUsed.set(key, (recvUsed.get(key) ?? 0) + take);
          remaining -= take;
        }
      }

      if (d.openQty - remaining <= 0) continue;
      if (remaining <= 0) result.fullyAllocated += 1;
      else result.partiallyAllocated += 1;

      for (const alloc of allocatedForItem) {
        const id = newId();
        await tx.insert(internalTransferAllocations).values({
          id,
          transferItemId: d.transferItemId,
          inventoryLotId: alloc.lotId ?? null,
          receivingInvoiceItemId: alloc.recv?.ctnNo ? alloc.recv.receivingInvoiceItemId : null,
          receivingOrderId: alloc.recv && !alloc.recv.ctnNo ? alloc.recv.receivingOrderId : null,
          qty: alloc.qty,
        });
        result.allocationsCreated += 1;
        afterKeys.push(
          allocationKey(
            d.transferItemId,
            alloc.lotId ?? null,
            alloc.recv?.ctnNo ? alloc.recv.receivingInvoiceItemId : null,
            alloc.recv && !alloc.recv.ctnNo ? alloc.recv.receivingOrderId : null,
            alloc.qty
          )
        );
        if (alloc.lotId) {
          lotDelta.set(alloc.lotId, (lotDelta.get(alloc.lotId) ?? 0) + alloc.qty);
        }
        txnRows.push({
          id: newId(),
          inventoryLotId: alloc.lotId ?? null,
          partNo: d.partNo,
          shelfCode: null,
          boxId: alloc.recv?.ctnNo ?? null,
          txnType: "RESERVE",
          qtyType: "reserved",
          qtyDelta: alloc.qty,
          dateCode: alloc.recv?.dateCode ?? null,
          referenceType: "internal_transfer_allocation",
          referenceId: id,
          receivingInvoiceItemId: alloc.recv?.ctnNo ? alloc.recv.receivingInvoiceItemId : null,
          txnReason: "recompute: reserve",
          txnAt: now(),
        });
      }
      await tx.execute(
        sql`UPDATE internal_transfer_items SET allocated_qty = ${d.openQty - remaining}, last_update_date = ${now()}
            WHERE id = ${d.transferItemId}`
      );
    }

    for (const [lotId, delta] of lotDelta) {
      if (delta === 0) continue;
      await tx.execute(
        sql`UPDATE inventory_lots il SET allocated_qty = allocated_qty + ${delta} WHERE il.id = ${lotId} AND (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = il.shelf_code))`
      );
    }
    if (txnRows.length > 0) {
      await tx.insert(inventoryTransactions).values(txnRows);
    }
    await tx.execute(
      sql`UPDATE internal_transfer_items SET allocated_qty = 0, last_update_date = ${now()}
          WHERE ${inArray(sql`id`, itemIds)} AND id NOT IN (
            SELECT DISTINCT transfer_item_id FROM internal_transfer_allocations WHERE ${inArray(sql`transfer_item_id`, itemIds)}
          )`
    );
    if (result.skippedReceivingSources > 0) {
      console.warn(
        `allocateForInternalTransferOrder: skipped ${result.skippedReceivingSources} receiving source(s) with a NULL item location pair (org_id/sub_inventory_code)`
      );
    }
    result.changed = beforeKeys.slice().sort().join("\n") !== afterKeys.slice().sort().join("\n");
    if (result.changed) {
      await emitEvent(tx, {
        type: "allocation.computed",
        topics: ["/internal-transfer-orders"],
        data: { ...result },
      });
    }
    await emitEvent(tx, {
      type: "allocation.finished",
      topics: ["/internal-transfer-orders"],
      data: { ...result, changed: result.changed },
    });
    await refreshTransferAllocationStatus(tx);
    result.durationMs = Date.now() - startedAt;
    console.log(`[alloc-timing] allocateForInternalTransferOrder ${transferOrderId} engine=${result.durationMs}ms`);
    return result;
  });
}

/**
 * Admin "remove allocation" for a transfer item — mirror of
 * removePickingAllocation: delete ONE row (RESERVE-release ledger, lot/item
 * recomputes, audit, SSE); no order-status check; work-lock guard; transient
 * (the next Re-allocate may re-create it).
 */
export async function removeInternalTransferAllocation(
  db: AppDb,
  transferOrderId: string,
  transferItemId: string,
  allocationId: string,
  actorId: string
): Promise<{ removed: number; qty: number }> {
  const order = await queryGet<{
    id: string;
    status: string;
    workingBy: string | null;
    workingAt: Date | null;
    holderName: string | null;
  }>(
    db,
    sql`SELECT ito.id, ito.status, ito.working_by AS "workingBy", ito.working_at AS "workingAt",
               u.display_name AS "holderName"
        FROM internal_transfer_orders ito
        LEFT JOIN users u ON u.id = ito.working_by
        WHERE ito.id = ${transferOrderId}`
  );
  if (!order) throw new HTTPException(404, { message: "transfer_order_not_found" });
  if (order.workingBy && order.workingAt && order.workingAt >= workLockExpiry()) {
    throw new HTTPException(409, {
      message: "lock_held",
      res: new Response(
        JSON.stringify({ error: "lock_held", holderId: order.workingBy, holderName: order.holderName }),
        { status: 409, headers: { "content-type": "application/json" } }
      ),
    });
  }

  const item = await queryGet<{ id: string; partNo: string }>(
    db,
    sql`SELECT id, part_no AS "partNo" FROM internal_transfer_items
        WHERE id = ${transferItemId} AND transfer_order_id = ${transferOrderId}`
  );
  if (!item) throw new HTTPException(404, { message: "transfer_item_not_found" });

  return db.transaction(async (tx) => {
    const existing = await queryGet<{
      id: string;
      inventoryLotId: string | null;
      receivingInvoiceItemId: string | null;
      qty: number;
      partNo: string;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      shelfCode: string | null;
      shelfKnown: boolean;
      boxId: string | null;
    }>(
      tx,
      sql`SELECT ita.id, ita.inventory_lot_id AS "inventoryLotId",
                 ita.receiving_invoice_item_id AS "receivingInvoiceItemId", ita.qty,
                 COALESCE(il.part_no, rii.part_no, iti.part_no) AS "partNo",
                 COALESCE(il.date_code, rii.date_code) AS "dateCode",
                 COALESCE(il.lot_code, rii.lot_code) AS "lotCode",
                 COALESCE(il.coo, rii.coo) AS "coo",
                 COALESCE(il.cow, rii.cow) AS "cow",
                 il.shelf_code AS "shelfCode",
                 (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = il.shelf_code)) AS "shelfKnown",
                 COALESCE(il.box_id, rii.ctn_no) AS "boxId"
          FROM internal_transfer_allocations ita
          JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
          LEFT JOIN inventory_lots il ON il.id = ita.inventory_lot_id
          LEFT JOIN receiving_invoice_items rii ON rii.id = ita.receiving_invoice_item_id
          WHERE ita.id = ${allocationId} AND ita.transfer_item_id = ${transferItemId}`
    );
    if (!existing) throw new HTTPException(404, { message: "allocation_not_found" });

    await tx.execute(sql`DELETE FROM internal_transfer_allocations WHERE id = ${allocationId}`);
    if (existing.inventoryLotId) {
      await recomputeLot(tx, existing.inventoryLotId);
    }
    await recomputeTransferItem(tx, transferItemId);

    await tx.insert(inventoryTransactions).values({
      id: newId(),
      inventoryLotId: existing.inventoryLotId,
      partNo: existing.partNo,
      shelfCode: existing.shelfKnown ? existing.shelfCode : null,
      boxId: existing.boxId,
      txnType: "RESERVE",
      qtyType: "reserved",
      qtyDelta: -existing.qty,
      dateCode: existing.dateCode,
      lotCode: existing.lotCode,
      coo: existing.coo,
      cow: existing.cow,
      referenceType: "internal_transfer_allocation",
      referenceId: existing.id,
      receivingInvoiceItemId: existing.receivingInvoiceItemId,
      actorId,
      txnReason: "admin: remove allocation",
      txnAt: now(),
    });

    await refreshTransferAllocationStatus(tx);

    await logTransition(tx, {
      entityType: "internal_transfer_order",
      entityId: transferOrderId,
      fromState: order.status,
      toState: order.status,
      actorId,
      metadata: { action: "remove_allocation", allocationId, itemId: transferItemId, partNo: item.partNo, qty: existing.qty },
    });

    await emitEvent(tx, {
      type: "allocation.computed",
      topics: ["/internal-transfer-orders"],
      data: { scope: "internal-transfer-order-item", transferOrderId, transferItemId, allocationId, removed: 1, qty: existing.qty },
    });

    return { removed: 1, qty: existing.qty };
  });
}

export type ManualTransferAllocationInput = {
  qty: number;
  inventoryLotId?: string;
  receivingInvoiceItemId?: string;
};

function validateManualTransferPinInput(input: ManualTransferAllocationInput): {
  qty: number;
  inventoryLotId?: string;
  receivingInvoiceItemId?: string;
} {
  const qty = input.qty;
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new HTTPException(400, { message: "invalid_qty" });
  }
  const hasLot = !!input.inventoryLotId;
  const hasRecv = !!input.receivingInvoiceItemId;
  if (hasLot === hasRecv) {
    throw new HTTPException(400, { message: "source_required" });
  }
  return {
    qty,
    inventoryLotId: input.inventoryLotId,
    receivingInvoiceItemId: input.receivingInvoiceItemId,
  };
}

async function loadTransferForManualPin(
  db: DbOrTx,
  transferOrderId: string,
  transferItemId: string
): Promise<{ orderStatus: string; partNo: string }> {
  const order = await queryGet<{
    id: string;
    status: string;
    workingBy: string | null;
    workingAt: Date | null;
    holderName: string | null;
  }>(
    db,
    sql`SELECT ito.id, ito.status, ito.working_by AS "workingBy", ito.working_at AS "workingAt",
               u.display_name AS "holderName"
        FROM internal_transfer_orders ito
        LEFT JOIN users u ON u.id = ito.working_by
        WHERE ito.id = ${transferOrderId}`
  );
  if (!order) throw new HTTPException(404, { message: "transfer_order_not_found" });
  if (order.workingBy && order.workingAt && order.workingAt >= workLockExpiry()) {
    throw new HTTPException(409, {
      message: "lock_held",
      res: new Response(
        JSON.stringify({ error: "lock_held", holderId: order.workingBy, holderName: order.holderName }),
        { status: 409, headers: { "content-type": "application/json" } }
      ),
    });
  }

  const item = await queryGet<{ id: string; partNo: string }>(
    db,
    sql`SELECT id, part_no AS "partNo" FROM internal_transfer_items
        WHERE id = ${transferItemId} AND transfer_order_id = ${transferOrderId}`
  );
  if (!item) throw new HTTPException(404, { message: "transfer_item_not_found" });
  return { orderStatus: order.status, partNo: item.partNo };
}

/** One-source pin inside an open tx (batch + single share this). */
async function pinManualInternalTransferAllocationInTx(
  tx: DbOrTx,
  transferOrderId: string,
  transferItemId: string,
  partNo: string,
  orderStatus: string,
  raw: ManualTransferAllocationInput,
  actorId: string
): Promise<{ allocationId: string; qty: number }> {
  const input = validateManualTransferPinInput(raw);
  const qty = input.qty;

  let source: {
    partNo: string;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    shelfCode: string | null;
    boxId: string | null;
    available: number;
  };
  if (input.inventoryLotId) {
    const lot = await queryGet<{
      id: string;
      partNo: string;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      shelfCode: string | null;
      boxId: string | null;
      available: number;
      shelfKnown: boolean;
    }>(
      tx,
      sql`SELECT id, part_no AS "partNo", date_code AS "dateCode", lot_code AS "lotCode",
                 coo, cow, shelf_code AS "shelfCode", box_id AS "boxId",
                 (total_qty - allocated_qty) AS "available",
                 (shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = inventory_lots.shelf_code)) AS "shelfKnown"
          FROM inventory_lots WHERE id = ${input.inventoryLotId}`
    );
    if (!lot) throw new HTTPException(404, { message: "inventory_lot_not_found" });
    if (!lot.shelfKnown) throw new HTTPException(409, { message: "shelf_not_found" });
    source = lot;
  } else {
    const recv = await queryGet<{
      id: string;
      partNo: string;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      boxId: string | null;
      available: number;
    }>(
      tx,
      sql`SELECT rii.id, rii.part_no AS "partNo", rii.date_code AS "dateCode",
                 rii.lot_code AS "lotCode", rii.coo, rii.cow, rii.ctn_no AS "boxId",
                 (rii.received_qty - rii.picked_qty - COALESCE(alloc.qty, 0)) AS "available"
          FROM receiving_invoice_items rii
          LEFT JOIN (
            SELECT rii_id, SUM(qty)::int AS qty FROM (
              SELECT receiving_invoice_item_id AS rii_id, qty
              FROM allocations WHERE receiving_invoice_item_id IS NOT NULL
              UNION ALL
              SELECT ita.receiving_invoice_item_id, ita.qty
              FROM internal_transfer_allocations ita
              WHERE ita.receiving_invoice_item_id IS NOT NULL
            ) u GROUP BY rii_id
          ) alloc ON alloc.rii_id = rii.id
          WHERE rii.id = ${input.receivingInvoiceItemId!}`
    );
    if (!recv) throw new HTTPException(404, { message: "receiving_invoice_item_not_found" });
    source = { ...recv, shelfCode: null };
  }
  if (qty > source.available) {
    throw new HTTPException(409, { message: "insufficient_available" });
  }

  const open = await queryGet<{ openQty: number; allocated: number }>(
    tx,
    sql`SELECT (iti.qty - COALESCE(pkg.qty, 0)) AS "openQty",
               COALESCE(alloc.qty, 0) AS "allocated"
        FROM internal_transfer_items iti
        LEFT JOIN (
          SELECT transfer_item_id, SUM(qty)::int AS qty FROM internal_transfer_packages GROUP BY transfer_item_id
        ) pkg ON pkg.transfer_item_id = iti.id
        LEFT JOIN (
          SELECT transfer_item_id, SUM(qty)::int AS qty FROM internal_transfer_allocations GROUP BY transfer_item_id
        ) alloc ON alloc.transfer_item_id = iti.id
        WHERE iti.id = ${transferItemId}`
  );
  if (open!.allocated + qty > open!.openQty) {
    throw new HTTPException(409, { message: "over_allocation" });
  }

  const allocationId = newId();
  await tx.insert(internalTransferAllocations).values({
    id: allocationId,
    transferItemId,
    inventoryLotId: input.inventoryLotId ?? null,
    receivingInvoiceItemId: input.receivingInvoiceItemId ?? null,
    receivingOrderId: null,
    qty,
    manual: true,
  });

  if (input.inventoryLotId) {
    await recomputeLot(tx, input.inventoryLotId);
  }
  await recomputeTransferItem(tx, transferItemId);

  await tx.insert(inventoryTransactions).values({
    id: newId(),
    inventoryLotId: input.inventoryLotId ?? null,
    partNo: source.partNo,
    shelfCode: source.shelfCode,
    boxId: source.boxId,
    txnType: "RESERVE",
    qtyType: "reserved",
    qtyDelta: qty,
    dateCode: source.dateCode,
    lotCode: source.lotCode,
    coo: source.coo,
    cow: source.cow,
    referenceType: "internal_transfer_allocation",
    referenceId: allocationId,
    receivingInvoiceItemId: input.receivingInvoiceItemId ?? null,
    actorId,
    txnReason: "admin: manual allocation",
    txnAt: now(),
  });

  await logTransition(tx, {
    entityType: "internal_transfer_order",
    entityId: transferOrderId,
    fromState: orderStatus,
    toState: orderStatus,
    actorId,
    metadata: {
      action: "manual_allocation",
      allocationId,
      itemId: transferItemId,
      partNo,
      qty,
      inventoryLotId: input.inventoryLotId ?? null,
      receivingInvoiceItemId: input.receivingInvoiceItemId ?? null,
    },
  });

  return { allocationId, qty };
}

/**
 * Admin "manual allocation" (availability modal) for a transfer item —
 * mirror of addManualPickingAllocation: pin one manual row against a stock
 * lot or receiving invoice item, ANY location (admin override — the modal
 * filters to the from_ pair, the API trusts the admin). No order-status
 * check. shortcut: no override-steal — a shortfall above the source's
 * availability is refused (409 insufficient_available); remove the other
 * order's allocation by hand instead.
 */
export async function addManualInternalTransferAllocation(
  db: AppDb,
  transferOrderId: string,
  transferItemId: string,
  input: ManualTransferAllocationInput,
  actorId: string
): Promise<{ allocationId: string; qty: number }> {
  validateManualTransferPinInput(input);
  const { orderStatus, partNo } = await loadTransferForManualPin(db, transferOrderId, transferItemId);

  return db.transaction(async (tx) => {
    const result = await pinManualInternalTransferAllocationInTx(
      tx,
      transferOrderId,
      transferItemId,
      partNo,
      orderStatus,
      input,
      actorId
    );
    await refreshTransferAllocationStatus(tx);
    await emitEvent(tx, {
      type: "allocation.computed",
      topics: ["/internal-transfer-orders"],
      data: {
        scope: "internal-transfer-order-item",
        transferOrderId,
        transferItemId,
        allocationId: result.allocationId,
        manual: true,
        qty: result.qty,
      },
    });
    return result;
  });
}

/**
 * Batch pin (availability modal Confirm): same guards as the single-row pin,
 * one transaction — any row failing rolls the whole set back.
 */
export async function addManualInternalTransferAllocations(
  db: AppDb,
  transferOrderId: string,
  transferItemId: string,
  rows: ManualTransferAllocationInput[],
  actorId: string
): Promise<{ allocations: { allocationId: string; qty: number }[]; totalQty: number }> {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new HTTPException(400, { message: "rows_required" });
  }
  for (const row of rows) validateManualTransferPinInput(row);
  const { orderStatus, partNo } = await loadTransferForManualPin(db, transferOrderId, transferItemId);

  return db.transaction(async (tx) => {
    const allocations: { allocationId: string; qty: number }[] = [];
    for (const row of rows) {
      allocations.push(
        await pinManualInternalTransferAllocationInTx(
          tx,
          transferOrderId,
          transferItemId,
          partNo,
          orderStatus,
          row,
          actorId
        )
      );
    }
    const totalQty = allocations.reduce((s, a) => s + a.qty, 0);
    await refreshTransferAllocationStatus(tx);
    await emitEvent(tx, {
      type: "allocation.computed",
      topics: ["/internal-transfer-orders"],
      data: {
        scope: "internal-transfer-order-item",
        transferOrderId,
        transferItemId,
        manual: true,
        count: allocations.length,
        totalQty,
      },
    });
    return { allocations, totalQty };
  });
}

// ---------------------------------------------------------------------------
// Manual transfer promise (spec
// 2026-11-24-internal-transfer-admin-staged-views-design.md): the admin link
// dialog on an unconfirmed transfer item — search the to_-pair picking
// orders containing that item and promise part of the item's qty to one.
// The promise row is an `allocations` row (picking_item_id +
// internal_transfer_item_id, manual: true) — the same shape the picking
// engine's supply tier creates, so netting / wipe-survival behave identically.
// ---------------------------------------------------------------------------

export interface PickablePickingOrderRow {
  pickingOrderId: string;
  pickingOrderNo: string;
  status: string;
  prioritySeq: number;
  pickingItemId: string;
  lineNumber: number | null;
  poNo: string | null;
  openQty: number;
  promisedQty: number;
  availableQty: number;
}

/**
 * Candidate picking orders for the link dialog on one transfer item: open
 * demand (pending/picking, no live work lock), item not cancelled, open
 * qty still uncovered after existing promises, part match identical to the
 * supply tier (`pi.part_no = iti.part_no OR pi.part_no = iti.wcl_item_no`),
 * and the transfer's resolved supply pair matching the picking demand pair
 * (share members widened — transferSupplyPairMatches). The demand pair is
 * resolved per PICKING ITEM exactly like the allocation engine
 * (resolveDemandLocation): a tn line's raw order pair is the DESTINATION, so
 * matching the raw pair would never link it (HK 2026-12-23: supply pair
 * (143, STORE1) vs raw tn demand (14, GZSZ)). `q` filters by
 * picking order no / po_no. 404 transfer_item_not_found.
 */
export async function listPickablePickingOrders(
  db: AppDb,
  transferOrderId: string,
  transferItemId: string,
  q?: string
): Promise<PickablePickingOrderRow[]> {
  const item = await queryGet<{
    partNo: string;
    wclItemNo: string | null;
    poNo: string | null;
    toOrgId: number | null;
    toSubInventoryCode: string | null;
  }>(
    db,
    sql`SELECT iti.part_no AS "partNo", iti.wcl_item_no AS "wclItemNo", iti.po_no AS "poNo",
               ito.to_org_id AS "toOrgId", ito.to_sub_inventory_code AS "toSubInventoryCode"
        FROM internal_transfer_items iti
        JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
        WHERE iti.id = ${transferItemId} AND iti.transfer_order_id = ${transferOrderId}`
  );
  if (!item) throw new HTTPException(404, { message: "transfer_item_not_found" });
  const pair = resolveTransferSupplyPair(item);
  const expiry = workLockExpiry();
  const like = `%${(q ?? "").replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const rows = await queryAll<Record<string, unknown>>(
    db,
    sql`SELECT po.id AS "pickingOrderId", po.order_no AS "pickingOrderNo", po.status,
               po.priority_seq AS "prioritySeq", po.org_id AS "orgId",
               po.sub_inventory_code AS "subInventoryCode",
               pi.id AS "pickingItemId", pi.line_number AS "lineNumber",
               pi.additional_data ->> 'po_no' AS "poNo",
               pi.additional_data ->> 'order_no' AS "itemOrderNo",
               pi.additional_data ->> 'from_subinventory' AS "fromSubinventory",
               (pi.qty - COALESCE(pkg.qty, 0)) AS "openQty",
               COALESCE(prm.qty, 0) AS "promisedQty"
        FROM picking_items pi
        JOIN picking_orders po ON po.id = pi.picking_order_id
        LEFT JOIN (
          SELECT picking_item_id, SUM(qty)::int AS qty FROM picking_packages GROUP BY picking_item_id
        ) pkg ON pkg.picking_item_id = pi.id
        LEFT JOIN (
          SELECT picking_item_id, SUM(qty)::int AS qty FROM allocations
          WHERE internal_transfer_item_id = ${transferItemId}
          GROUP BY picking_item_id
        ) prm ON prm.picking_item_id = pi.id
        WHERE po.status IN ('pending', 'picking')
          AND (po.working_by IS NULL OR po.working_at IS NULL OR po.working_at < ${expiry})
          AND pi.status <> 'cancelled'
          AND (pi.part_no = ${item.partNo}
               OR (${item.wclItemNo}::text IS NOT NULL AND pi.part_no = ${item.wclItemNo}))
          AND (pi.qty - COALESCE(pkg.qty, 0) - COALESCE(prm.qty, 0)) > 0
          AND (${q ?? null}::text IS NULL OR po.order_no ILIKE ${like} OR po.po_no ILIKE ${like}
               OR pi.additional_data ->> 'po_no' ILIKE ${like})
        ORDER BY po.priority_seq, po.order_no, pi.id`
  );
  const shareMembers = await queryAll<{ orgId: number; code: string; shareGroup: string }>(
    db,
    sql`SELECT org_id AS "orgId", code, share_group AS "shareGroup" FROM sub_inventory_share_members`
  );
  return rows
    .filter((r) => {
      // Same demand-side rule the allocation engine applies to tn lines —
      // the raw order pair is the destination, the item's from_subinventory
      // names the source partition the transfer feeds.
      const demand = resolveDemandLocation({
        pickingItemId: r.pickingItemId as string,
        partNo: item.partNo,
        openQty: r.openQty as number,
        customerCode: null,
        orgId: r.orgId as number | null,
        subInventoryCode: r.subInventoryCode as string | null,
        orderNo: (r.itemOrderNo as string | null) ?? null,
        itemPoNo: (r.poNo as string | null) ?? null,
        orderPoNo: null,
        fromSubinventory: (r.fromSubinventory as string | null) ?? null,
      });
      return transferSupplyPairMatches(
        shareMembers,
        { orgId: demand.orgId, subInventoryCode: demand.subInventoryCode },
        pair.orgId,
        pair.subInventoryCode
      );
    })
    .map((r) => ({
      pickingOrderId: r.pickingOrderId as string,
      pickingOrderNo: r.pickingOrderNo as string,
      status: r.status as string,
      prioritySeq: r.prioritySeq as number,
      pickingItemId: r.pickingItemId as string,
      lineNumber: (r.lineNumber as number | null) ?? null,
      poNo: (r.poNo as string | null) ?? null,
      openQty: r.openQty as number,
      promisedQty: r.promisedQty as number,
      availableQty: (r.openQty as number) - (r.promisedQty as number),
    }));
}

/**
 * Create one manual transfer promise: link `qty` of the transfer item to a
 * picking item (partial promises allowed — several picking orders can share
 * one transfer item). Guards in-tx: order open (pending/allocated/picking)
 * + no live work lock (409 order_not_open / lock_held); transfer item
 * remaining qty (item qty − Σ ALL promises, 409 over_promise); picking item
 * open, matching part (400 part_mismatch), uncovered open qty (409
 * over_promise). Bumps picking_items.allocated_qty, refreshes the picking
 * allocation statuses, logs a transaction_logs row, emits allocation.computed.
 */
export async function addManualTransferPromise(
  db: AppDb,
  transferOrderId: string,
  transferItemId: string,
  input: { pickingItemId?: string; qty?: number },
  actorId: string
): Promise<{ allocationId: string; qty: number }> {
  const qty = Math.floor(Number(input.qty));
  if (!Number.isFinite(qty) || qty <= 0) throw new HTTPException(400, { message: "invalid_qty" });
  if (!input.pickingItemId) throw new HTTPException(400, { message: "picking_item_required" });
  const expiry = workLockExpiry();

  return db.transaction(async (tx) => {
    const order = await queryGet<{ status: string; orderNo: string; workingBy: string | null; workingAt: Date | null }>(
      tx,
      sql`SELECT status, order_no AS "orderNo", working_by AS "workingBy", working_at AS "workingAt"
          FROM internal_transfer_orders WHERE id = ${transferOrderId} FOR UPDATE`
    );
    if (!order) throw new HTTPException(404, { message: "transfer_order_not_found" });
    if (order.status !== "pending" && order.status !== "allocated" && order.status !== "picking") {
      throw new HTTPException(409, { message: "order_not_open" });
    }
    if (order.workingBy && order.workingAt && order.workingAt >= expiry) {
      throw new HTTPException(409, { message: "lock_held" });
    }
    const item = await queryGet<{ partNo: string; wclItemNo: string | null; qty: number; promised: number; consumed: number }>(
      tx,
      sql`SELECT iti.part_no AS "partNo", iti.wcl_item_no AS "wclItemNo", iti.qty,
                 COALESCE((SELECT SUM(a.qty)::int FROM allocations a WHERE a.internal_transfer_item_id = ${transferItemId}), 0) AS "promised",
                 ${transferConsumedPackageQtySql(sql`iti.id`)} AS "consumed"
          FROM internal_transfer_items iti WHERE iti.id = ${transferItemId} AND iti.transfer_order_id = ${transferOrderId}`
    );
    if (!item) throw new HTTPException(404, { message: "transfer_item_not_found" });
    if (item.promised + qty > item.qty - item.consumed) throw new HTTPException(409, { message: "over_promise" });

    const picking = await queryGet<{
      pickingOrderId: string;
      pickingOrderNo: string;
      partNo: string;
      openQty: number;
      allocated: number;
    }>(
      tx,
      sql`SELECT po.id AS "pickingOrderId", po.order_no AS "pickingOrderNo", pi.part_no AS "partNo",
                 (pi.qty - COALESCE(pkg.qty, 0)) AS "openQty",
                 COALESCE((SELECT SUM(a.qty)::int FROM allocations a WHERE a.picking_item_id = ${input.pickingItemId}), 0) AS "allocated"
          FROM picking_items pi
          JOIN picking_orders po ON po.id = pi.picking_order_id
          LEFT JOIN (
            SELECT picking_item_id, SUM(qty)::int AS qty FROM picking_packages GROUP BY picking_item_id
          ) pkg ON pkg.picking_item_id = pi.id
          WHERE pi.id = ${input.pickingItemId}
            AND po.status IN ('pending', 'picking')
            AND pi.status <> 'cancelled'`
    );
    if (!picking) throw new HTTPException(409, { message: "order_not_open" });
    if (picking.partNo !== item.partNo && picking.partNo !== item.wclItemNo) {
      throw new HTTPException(400, { message: "part_mismatch" });
    }
    if (picking.allocated + qty > picking.openQty) throw new HTTPException(409, { message: "over_promise" });

    const allocationId = newId();
    await tx.execute(
      sql`INSERT INTO allocations (id, picking_item_id, internal_transfer_item_id, qty, manual)
          VALUES (${allocationId}, ${input.pickingItemId}, ${transferItemId}, ${qty}, true)`
    );
    await tx.execute(
      sql`UPDATE picking_items SET allocated_qty = (SELECT COALESCE(SUM(a.qty), 0) FROM allocations a WHERE a.picking_item_id = ${input.pickingItemId}),
             last_update_date = ${now()}
          WHERE id = ${input.pickingItemId}`
    );
    await refreshAllocationStatus(tx);
    await logTransition(tx, {
      entityType: "internal_transfer_order",
      entityId: transferOrderId,
      fromState: order.status,
      toState: order.status,
      actorId,
      metadata: {
        action: "manual_promise",
        allocationId,
        transferItemId,
        partNo: item.partNo,
        pickingItemId: input.pickingItemId,
        pickingOrderNo: picking.pickingOrderNo,
        qty,
      },
    });
    await emitEvent(tx, {
      type: "allocation.computed",
      topics: ["/picking-orders", "/internal-transfer-orders"],
      data: {
        scope: "internal-transfer-promise",
        transferOrderId,
        transferItemId,
        pickingOrderId: picking.pickingOrderId,
        allocationId,
        manual: true,
        qty,
      },
    });
    return { allocationId, qty };
  });
}

/**
 * Unlink one manual transfer promise (the link dialog's remove). Only
 * manual rows are removable (409 engine_promise — engine rows belong to the
 * picking allocation's wipe/rebuild). Same order guards as the add;
 * restores picking_items.allocated_qty, refreshes statuses, logs the unlink.
 */
export async function removeManualTransferPromise(
  db: AppDb,
  transferOrderId: string,
  transferItemId: string,
  allocationId: string,
  actorId: string
): Promise<{ removedQty: number }> {
  const expiry = workLockExpiry();
  return db.transaction(async (tx) => {
    const order = await queryGet<{ status: string; workingBy: string | null; workingAt: Date | null }>(
      tx,
      sql`SELECT status, working_by AS "workingBy", working_at AS "workingAt"
          FROM internal_transfer_orders WHERE id = ${transferOrderId} FOR UPDATE`
    );
    if (!order) throw new HTTPException(404, { message: "transfer_order_not_found" });
    if (order.status !== "pending" && order.status !== "allocated" && order.status !== "picking") {
      throw new HTTPException(409, { message: "order_not_open" });
    }
    if (order.workingBy && order.workingAt && order.workingAt >= expiry) {
      throw new HTTPException(409, { message: "lock_held" });
    }
    const row = await queryGet<{ manual: boolean; qty: number; pickingItemId: string }>(
      tx,
      sql`SELECT manual, qty, picking_item_id AS "pickingItemId"
          FROM allocations
          WHERE id = ${allocationId} AND internal_transfer_item_id = ${transferItemId}`
    );
    if (!row) throw new HTTPException(404, { message: "promise_not_found" });
    if (!row.manual) throw new HTTPException(409, { message: "engine_promise" });
    await archiveAllocationDeletes(tx, { where: sql`id = ${allocationId}`, reason: "released", actorId });
    await tx.execute(sql`DELETE FROM allocations WHERE id = ${allocationId}`);
    await tx.execute(
      sql`UPDATE picking_items SET allocated_qty = (SELECT COALESCE(SUM(a.qty), 0) FROM allocations a WHERE a.picking_item_id = ${row.pickingItemId}),
             last_update_date = ${now()}
          WHERE id = ${row.pickingItemId}`
    );
    await refreshAllocationStatus(tx);
    await logTransition(tx, {
      entityType: "internal_transfer_order",
      entityId: transferOrderId,
      fromState: order.status,
      toState: order.status,
      actorId,
      metadata: {
        action: "manual_promise_removed",
        allocationId,
        transferItemId,
        pickingItemId: row.pickingItemId,
        qty: row.qty,
      },
    });
    await emitEvent(tx, {
      type: "allocation.computed",
      topics: ["/picking-orders", "/internal-transfer-orders"],
      data: {
        scope: "internal-transfer-promise",
        transferOrderId,
        transferItemId,
        allocationId,
        removedQty: row.qty,
      },
    });
    return { removedQty: row.qty };
  });
}
