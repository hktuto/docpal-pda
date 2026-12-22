import { newId } from "./id.js";
import { HTTPException } from "hono/http-exception";
import { inArray, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { transactionLogs, inventoryTransactions } from "./schema/index.js";
import { nextBoxId } from "./boxes.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import { workLockExpiry } from "./allocate.js";
import { recomputeTransferItem } from "./internalTransferAllocate.js";
import { autoFinishFullyPickedTransferByPackages } from "./internalTransferPicking.js";
import { lockInternalTransferOrderRow } from "./internalTransferAvailability.js";
import { archiveAllocationDeletes, archiveAllocationShrink } from "./allocationHistory.js";
import { isStepEnabled, outdatedStockYears, pickingFromSubinventoryOrgs, pickingShelfScan, receivingSubInventoryRules, dateCodeFormat, labelingApplyMode } from "../config.js";
import { dateCodeRank, dateToDateCode, isPlausibleCanonicalDateCode, outdatedThresholdRank, swapDateCode, toCanonicalDateCode } from "./dateCode.js";
import { missingRequiredFields, requiredFieldsConflict, requiredFieldsForPart } from "./requiredFields.js";
import { lotExactDate } from "./lotExactDate.js";
import { listDateCodePeriods } from "./dateCodePeriods.js";
import { allowedOrgCondition, allowedOrgFilter } from "./org-filter.js";
import { assigneeFilter, userScopeCondition, type UserScopeEntry } from "./user-scope.js";
import { normalizePartNo } from "../decode/codecs.js";
import { buildReelIdentity } from "./reelIdentity.js";
import { matchSubInventoryRule } from "./receiving.js";
import { resolveLabelPrintRulesForOrder, type LabelPrintRuleMatch } from "./labelPrint.js";
import { unappliedLabelCount, hasPairingWork, listPrintedLabels, listExternalVerifyTargets } from "./labelApply.js";
import { deliveryDateText } from "./dates.js";
import {
  assertNoUnresolvedOutdatedWarnings,
  checkPartScanOutdated,
  recordOutdatedWarning,
  type OutdatedWarningInfo,
} from "./outdated.js";

// Picking-order org visibility, split by picking_order_type:
//   invoice | vmi → the flow config's allowedOrgIds AND the caller's exact
//             (org_id, sub_inventory_code) scope pairs (VMI orders are
//             store-bound shipments too — spec
//             2026-11-09-vmi-picking-excel-upload-design.md);
//   tn      → transfers belong to the org, not to one store (spec
//             2026-10-27-picking-tn-org-aware-visibility-design.md): visible
//             when the caller's scope covers ANY sub-inventory of the ORDER's
//             org, or ANY sub-inventory of TN_ORG_ID (NCI keeps a global view
//             of all transfers); a NULL-org tn order is visible to every
//             scoped caller; unscoped callers see all transfers;
//   NULL    → unfiltered (freshly synced orders carry no type yet).
// `AND (...)` fragment for interpolation after a WHERE.
const TN_ORG_ID = 143;

/** SQL mirror of normalizePartNo (codecs.ts): whitespace collapsed out,
 *  uppercase, TE "AMP(...)"/"TE-AMP(...)" wrapper unwrapped. Compare against a
 *  normalizePartNo'd key so a label's bare MPN matches wrapped master/lot
 *  keys on either side. */
const unwrappedPartCol = (col: SQL) =>
  sql`regexp_replace(upper(regexp_replace(${col}, '\\s', '', 'g')), '^(TE-)?AMP\\((.+)\\)$', '\\2')`;

/** Order-partition + user-scope predicate for picking-order queues
 *  (invoice AND vmi orders get allowedOrgIds + the exact user scope — see
 *  user-scope.test.ts). Shared with the packaging queue (db/packaging.ts). */
export function pickingOrderOrgFilter(orgCol: SQL, subCol: SQL, typeCol: SQL, scope?: UserScopeEntry[] | null): SQL {
  const invoiceConds = [allowedOrgCondition(orgCol), userScopeCondition(orgCol, subCol, scope)]
    .filter((c): c is SQL => c !== undefined);
  const locScoped = sql`${typeCol} = ANY(ARRAY['invoice', 'vmi'])`;
  const invoice = invoiceConds.length
    ? sql`(${locScoped} AND ${sql.join(invoiceConds, sql` AND `)})`
    : locScoped;
  const scopeOrgIds = scope?.length ? [...new Set(scope.map((e) => e.orgId))] : [];
  const globalTn = scopeOrgIds.length === 0 || scopeOrgIds.includes(TN_ORG_ID);
  const tn = globalTn
    ? sql`${typeCol} = 'tn'`
    : sql`(${typeCol} = 'tn' AND (${orgCol} IS NULL OR ${inArray(orgCol, scopeOrgIds)}))`;
  return sql`AND (${typeCol} IS NULL OR ${invoice} OR ${tn})`;
}

// ---------------------------------------------------------------------------
// Picking flow (ported from apps/api pickScan.ts + measure.ts + pickingIssues.ts,
// adapted to the new schema: org_id locations, order-level receiving
// allocations, inventory_transactions ledger, transaction_logs).
//
// Scan-to-pick consumes an allocation into picking_packages rows (the boxing
// truth — shipping_box_items is never written, plan decision 4):
//   - lot source: lot total_qty −qty (+ allocated_qty recomputed), one package
//     ('inventory_lot', lot id)
//   - boxed receiving line: receiving_invoice_items.picked_qty += qty, one
//     package ('receiving_invoice_item', rii id)
//   - order-level receiving source (allocation against a no-box line — the old
//     API had no such source): the qty is distributed FIFO (date_code ASC
//     NULLS LAST) across the order's lines for the part, one package per
//     consumed portion stamped ('receiving_order', receiving order id) with
//     the portion line's batch attrs; removal credits back reverse-FIFO.
// Every scan writes two PICK ledger rows per portion (reserved −qty for the
// consumed allocation / on_hand −qty for the stock leaving); removing a
// package reverses the source, the allocation, and the ledger rows.
// picking_items.picked_qty tracks BOXED packages only (old recomputePickingItem
// semantics). Boxing NEVER finishes an order (2026-10-16): the operator
// confirms via the explicit Finish action (finishPickingOrder) after reviewing
// the boxes. The caller schedules the allocation recompute after scan/remove
// commits.
//
// Pack-at-verify (2026-11-20): boxing happens at the pack stage via
// src/db/pack.ts — no box status/close, corrections move packages. Boxes
// accept packages from any finished order (cross-order packing); shipping is
// per-box.
// ---------------------------------------------------------------------------

async function assertActor(tx: DbOrTx, actorId: string): Promise<void> {
  const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${actorId}`);
  if (!actor) throw new HTTPException(400, { message: "actor_not_found" });
}

export async function logTransition(
  tx: DbOrTx,
  entry: {
    entityType: string;
    entityId: string;
    fromState: string | null;
    toState: string;
    actorId: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: entry.entityType,
    entityId: entry.entityId,
    fromState: entry.fromState,
    toState: entry.toState,
    actorId: entry.actorId,
    metadata: entry.metadata ?? {},
    createdDate: now(),
  });
}

/** picking_items: allocated_qty = Σ allocations, picked_qty = Σ picked
 *  packages (pack-at-verify 2026-11-20: boxing no longer happens at pick time,
 *  so the box filter is gone — picked_qty tracks what was scanned).
 *  status = 'picked' once picked_qty covers qty, else 'pending'. A 'cancelled'
 *  item (cancel-invoice cron, spec 2026-11-07-cancel-invoice-putback-design.md)
 *  stays cancelled — recomputes must not resurrect it. */
export async function recomputePickingItem(tx: DbOrTx, pickingItemId: string): Promise<void> {
  const alloc = await queryGet<{ s: number }>(
    tx,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM allocations WHERE picking_item_id = ${pickingItemId}`
  );
  const picked = await queryGet<{ s: number }>(
    tx,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM picking_packages
        WHERE picking_item_id = ${pickingItemId}`
  );
  await queryRun(
    tx,
    sql`UPDATE picking_items SET allocated_qty = ${alloc?.s ?? 0}, picked_qty = ${picked?.s ?? 0},
          status = CASE WHEN status = 'cancelled' THEN 'cancelled'
                        WHEN ${picked?.s ?? 0} >= qty THEN 'picked' ELSE 'pending' END,
          last_update_date = ${now()}
        WHERE id = ${pickingItemId}`
  );
}

/** inventory_lots.allocated_qty = Σ allocations + Σ internal_transfer_allocations
 *  (both engines reserve the same lots — shared-pool invariant, spec
 *  2026-11-10-internal-transfer-admin-allocate; available_qty is generated). */
export async function recomputeLot(tx: DbOrTx, lotId: string): Promise<void> {
  const alloc = await queryGet<{ s: number }>(
    tx,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM (
          SELECT qty FROM allocations WHERE inventory_lot_id = ${lotId}
          UNION ALL
          SELECT qty FROM internal_transfer_allocations WHERE inventory_lot_id = ${lotId}
        ) u`
  );
  await queryRun(tx, sql`UPDATE inventory_lots SET allocated_qty = ${alloc?.s ?? 0} WHERE id = ${lotId}`);
}

/** Stock change in a shelf box invalidates verification: reset item flags, verified → closed. */
async function markShelfBoxStockChanged(tx: DbOrTx, shelfBoxId: string): Promise<void> {
  await queryRun(
    tx,
    sql`UPDATE shelf_box_items SET verified = false, verified_at = NULL WHERE shelf_box_id = ${shelfBoxId}`
  );
  await queryRun(tx, sql`UPDATE shelf_boxes SET status = 'closed' WHERE id = ${shelfBoxId} AND status = 'verified'`);
}

interface OrderState {
  id: string;
  status: string;
  orgId: number | null;
  subInventoryCode: string | null;
}

async function loadOrderForWrite(tx: DbOrTx, orderId: string): Promise<OrderState> {
  const order = await queryGet<OrderState>(
    tx,
    sql`SELECT id, status, org_id AS "orgId", sub_inventory_code AS "subInventoryCode"
        FROM picking_orders WHERE id = ${orderId}`
  );
  if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
  return order;
}

function assertOrderWritable(order: OrderState): void {
  if (order.status === "issue") throw new HTTPException(409, { message: "picking_order_has_open_issue" });
  if (order.status === "picking_finished") throw new HTTPException(409, { message: "picking_order_already_finished" });
}

/** Effective source scope for a picking item's shelf checks, transfer-aware.
 *  For transfer items (additional_data.from_subinventory — spec
 *  2026-09-03-picking-from-subinventory-orgs-design.md) the order's pair is
 *  the DESTINATION and the stock physically sits in the FROM location; the
 *  allocator converts the demand scope accordingly (allocate.ts
 *  resolveDemandLocation). The require-match shelf probe and the scanned-shelf
 *  lot resolution must convert the same way — scoped to the destination pair
 *  they see no stock and every scan of a transfer order reads
 *  "no stock at location". Falls back to the order's pair for non-transfer
 *  items, unconfigured groups, and missing config. */
async function resolveItemSourceScope(
  dbOrTx: DbOrTx,
  pickingItemId: string,
  order: OrderState
): Promise<{ orgId: number | null; subInventoryCode: string | null }> {
  const fallback = { orgId: order.orgId, subInventoryCode: order.subInventoryCode };
  const groups = pickingFromSubinventoryOrgs();
  if (groups.length === 0) return fallback;
  const row = await queryGet<{ fromSubinventory: string | null; orderNo: string | null; itemPoNo: string | null }>(
    dbOrTx,
    sql`SELECT additional_data ->> 'from_subinventory' AS "fromSubinventory",
               additional_data ->> 'order_no' AS "orderNo",
               additional_data ->> 'po_no' AS "itemPoNo"
        FROM picking_items WHERE id = ${pickingItemId}`
  );
  if (!row?.fromSubinventory) return fallback;
  const group = groups.find((g) => g.fromSubinventories.includes(row.fromSubinventory!));
  if (!group) return fallback;
  const ruleRef = row.orderNo?.trim() || row.itemPoNo?.trim() || null;
  return {
    orgId: group.orgId,
    subInventoryCode: matchSubInventoryRule(group.orgId, ruleRef, receivingSubInventoryRules()) ?? row.fromSubinventory,
  };
}

export async function reduceAllocation(tx: DbOrTx, allocationId: string, qty: number): Promise<void> {
  // Archive the consumed portion before the decrement (audit 2026-12-13:
  // picking history — a picked allocation must stay visible after the row
  // drains to 0 and is later wiped).
  await archiveAllocationShrink(tx, { allocationId, qty, reason: "picked", actorId: null });
  // Conditional decrement — audit 2026-11-03 #2: two scans of one allocation
  // (each read the pre-decrement qty) must not drive it negative. 0 rows =
  // the allocation no longer covers this scan.
  const res = await queryRun(
    tx,
    sql`UPDATE allocations SET qty = qty - ${qty}, last_update_date = ${now()} WHERE id = ${allocationId} AND qty >= ${qty}`
  );
  if (res.changes === 0) throw new HTTPException(409, { message: "scanned_qty_exceeds_allocation" });
  const a = await queryGet<{ pickingItemId: string; inventoryLotId: string | null }>(
    tx,
    sql`SELECT picking_item_id AS "pickingItemId", inventory_lot_id AS "inventoryLotId" FROM allocations WHERE id = ${allocationId}`
  );
  if (a) {
    await recomputePickingItem(tx, a.pickingItemId);
    if (a.inventoryLotId) await recomputeLot(tx, a.inventoryLotId);
  }
}

/** Reduce an allocation by qty — when the scan physically consumed a lot the
 *  allocation does NOT name (scanned-shelf override: the operator scanned a
 *  shelf other than the allocation lot's, and resolveScannedShelfLot picked
 *  the scanned shelf's lot), move the allocation onto the consumed lot
 *  instead. Shrinking the old allocation alone would leave the allocation
 *  pointing at the untouched shelf while the scanned shelf's stock leaves
 *  with no allocation recorded against it (its allocated_qty stays up, the
 *  old lot's drops without a pick). The move keeps Σ allocations per picking
 *  item unchanged — only the lot reference follows the physical pick. */
async function reduceAllocationForPortions(
  tx: DbOrTx,
  alloc: AllocationRow,
  qty: number,
  portions: PackagePortion[]
): Promise<void> {
  const lotPortion = portions.find((p) => p.sourceType === "inventory_lot");
  const consumedLotId = lotPortion?.inventoryLotId ?? null;
  if (alloc.inventoryLotId && consumedLotId && consumedLotId !== alloc.inventoryLotId) {
    await reduceAllocation(tx, alloc.id, qty);
    await bumpAllocation(tx, {
      pickingItemId: alloc.pickingItemId,
      qty,
      inventoryLotId: consumedLotId,
    });
    return;
  }
  await reduceAllocation(tx, alloc.id, qty);
}

/** Find-or-create the allocation for (picking item, source) and add qty back. */
async function bumpAllocation(
  tx: DbOrTx,
  a: { pickingItemId: string; qty: number; inventoryLotId?: string; receivingInvoiceItemId?: string; receivingOrderId?: string }
): Promise<void> {
  const existing = await queryGet<{ id: string }>(
    tx,
    a.inventoryLotId
      ? sql`SELECT id FROM allocations WHERE picking_item_id = ${a.pickingItemId} AND inventory_lot_id = ${a.inventoryLotId}`
      : a.receivingInvoiceItemId
        ? sql`SELECT id FROM allocations WHERE picking_item_id = ${a.pickingItemId} AND receiving_invoice_item_id = ${a.receivingInvoiceItemId}`
        : sql`SELECT id FROM allocations WHERE picking_item_id = ${a.pickingItemId} AND receiving_order_id = ${a.receivingOrderId}`
  );
  if (existing) {
    await queryRun(tx, sql`UPDATE allocations SET qty = qty + ${a.qty}, last_update_date = ${now()} WHERE id = ${existing.id}`);
  } else {
    await queryRun(
      tx,
      sql`INSERT INTO allocations (id, picking_item_id, qty, inventory_lot_id, receiving_invoice_item_id, receiving_order_id, created_date, last_update_date)
          VALUES (${newId()}, ${a.pickingItemId}, ${a.qty},
                  ${a.inventoryLotId ?? null}, ${a.receivingInvoiceItemId ?? null}, ${a.receivingOrderId ?? null},
                  ${now()}, ${now()})`
    );
  }
  await recomputePickingItem(tx, a.pickingItemId);
  if (a.inventoryLotId) await recomputeLot(tx, a.inventoryLotId);
}

/** Bump the transfer-promise allocation of one picking item (the inverse of
 *  reducing a promise row on scan) — used by diverted-package reversal. */
async function bumpTransferPromiseAllocation(
  tx: DbOrTx,
  a: { pickingItemId: string; transferItemId: string; qty: number }
): Promise<void> {
  const existing = await queryGet<{ id: string }>(
    tx,
    sql`SELECT id FROM allocations
        WHERE picking_item_id = ${a.pickingItemId} AND internal_transfer_item_id = ${a.transferItemId}`
  );
  if (existing) {
    await queryRun(tx, sql`UPDATE allocations SET qty = qty + ${a.qty}, last_update_date = ${now()} WHERE id = ${existing.id}`);
  } else {
    await queryRun(
      tx,
      sql`INSERT INTO allocations (id, picking_item_id, qty, internal_transfer_item_id, created_date, last_update_date)
          VALUES (${newId()}, ${a.pickingItemId}, ${a.qty}, ${a.transferItemId}, ${now()}, ${now()})`
    );
  }
  await recomputePickingItem(tx, a.pickingItemId);
}

/** Box a package (picking_packages is the truth; no shipping_box_items mirror). */
export async function assertBoxCooCompatible(tx: DbOrTx, boxId: string, incomingCoo: string | null): Promise<void> {
  const coo = incomingCoo?.trim() ? incomingCoo.trim() : null;
  if (!coo) return;
  const boxCoos = await queryAll<{ coo: string }>(
    tx,
    sql`SELECT DISTINCT coo FROM picking_packages WHERE shipping_box_id = ${boxId} AND coo IS NOT NULL AND coo <> ''`
  );
  if (boxCoos.length === 0) return;
  if (!boxCoos.some((r) => r.coo === coo)) {
    throw new HTTPException(409, { message: "box_coo_mismatch" });
  }
}

export interface PickingOrderListRow {
  id: string;
  orderNo: string;
  status: string;
  allocationStatus: string;
  pickingOrderType: string | null;
  remark: string | null;
  poNo: string | null;
  shipTo: string | null;
  customerCode: string | null;
  /** Date-only YYYY-MM-DD (delivery_date is stored HK wall-clock;
   *  list/detail selects render ::date::text so clients never shift days). */
  deliveryDate: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  /** First-item stock pair (owner spec 2026-12-17): the earliest
   *  non-cancelled item's first (qty > 0) allocation source pair — lot pair,
   *  else receiving-invoice-item pair. NULL when the first item holds no
   *  allocation (order never allocated / dock-order-sourced). TN orders have
   *  no invoice items — the first item's additional_data.to_subinventory
   *  stands in as the sub-inventory (org stays NULL). Mixed-pair orders show
   *  the first item's pair only. */
  firstItemOrgId: number | null;
  firstItemSubInventoryCode: string | null;
  prioritySeq: number;
  workingBy: string | null;
  workingByName: string | null;
  /** Optional assignee username (spec 2026-11-01-task-assignee-design.md). */
  assignee: string | null;
  /** Issue banner fields (picking_orders columns) — the issues page renders
   *  these without a per-order detail fetch (audit 2026-11-06 #8). */
  issueReason: string | null;
  issueQty: number | null;
  issuePackSize: number | null;
  issueNote: string | null;
  issueReportedAt: Date | null;
  itemCount: number;
  totalQty: number;
  pickedQty: number;
  allocatedQty: number;
  /** Unresolved outdated-scan warnings (spec 2026-10-07); 0 = none. */
  outdatedWarningCount: number;
  /** Any qty > 0 allocation whose source date code (canonical lot / enclave
   *  receiving-item, canonicalized for the comparison) is older than the
   *  flow-config outdatedStockYears threshold (spec 2026-10-20). */
  hasOutdatedAllocations: boolean;
  createdDate: Date;
  lastUpdateDate: Date;
}

/** List rows with per-order item/qty counts. `status`/`allocation`/`type`
 *  accept comma-separated lists; `search` is a case-insensitive substring on
 *  order_no/po_no/customer_code/ship_to; `limit`/`offset` page the result
 *  (`total` counts all matches). Ordered by priority_seq (allocation order,
 *  admin-reorderable) unless a PICKING_LIST_SORTS `sort` key is given — the
 *  default order then becomes the tiebreaker tail. Org visibility splits by
 *  picking_order_type — see pickingOrderOrgFilter (invoice → allowedOrgIds +
 *  `opts.scope`, tn → caller's scope covers any store of the order's org or
 *  any org-143 store (org-aware, spec 2026-10-27),
 *  NULL → unfiltered). */
/** Default row order — also the tiebreaker tail for stable pagination when a
 *  sort key is active. */
const PICKING_LIST_DEFAULT_ORDER = sql`po.priority_seq ASC, po.delivery_date ASC NULLS LAST, po.order_no`;

/** Sort key whitelist → SQL expression(s), each rendered `<expr> ASC|DESC
 *  NULLS LAST` followed by the default order as tiebreakers. Keys are the
 *  admin picking-list column keys. */
const PICKING_LIST_SORTS: Record<string, ReturnType<typeof sql>[]> = {
  orderNo: [sql`po.order_no`],
  status: [sql`po.status`],
  pickingOrderType: [sql`po.picking_order_type`],
  customerCode: [sql`po.customer_code`],
  poNo: [sql`po.po_no`],
  shipTo: [sql`po.ship_to`],
  deliveryDate: [sql`po.delivery_date`],
  firstItemOrgId: [sql`"firstItemOrgId"`],
  firstItemSubInventoryCode: [sql`"firstItemSubInventoryCode"`],
  orgSubInventory: [sql`"firstItemOrgId"`, sql`"firstItemSubInventoryCode"`],
  itemCount: [sql`COUNT(pi.id) FILTER (WHERE pi.status <> 'cancelled')`],
  pickedRatio: [sql`CASE WHEN SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled') > 0 THEN SUM(pi.picked_qty) FILTER (WHERE pi.status <> 'cancelled')::float8 / SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled') ELSE 0 END`],
  allocation: [sql`CASE WHEN SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled') > 0 THEN SUM(pi.allocated_qty) FILTER (WHERE pi.status <> 'cancelled')::float8 / SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled') ELSE 0 END`],
  assignee: [sql`po.assignee`],
  workingByName: [sql`w.display_name`],
  remark: [sql`po.remark`],
  prioritySeq: [sql`po.priority_seq`],
  createdDate: [sql`po.created_date`],
  lastUpdateDate: [sql`po.last_update_date`],
};

function pickingListOrderBy(opts?: { sort?: string; dir?: "asc" | "desc" }) {
  const exprs = opts?.sort ? PICKING_LIST_SORTS[opts.sort] : undefined;
  if (!exprs?.length) return sql`ORDER BY ${PICKING_LIST_DEFAULT_ORDER}`;
  const dir = opts!.dir === "desc" ? sql`DESC` : sql`ASC`;
  return sql`ORDER BY ${sql.join(
    exprs.map((e) => sql`${e} ${dir} NULLS LAST`),
    sql`, `
  )}, ${PICKING_LIST_DEFAULT_ORDER}`;
}

export async function listPickingOrders(
  db: AppDb,
  opts?: {
    status?: string; allocation?: string; search?: string; limit?: number; offset?: number;
    /** Comma-separated picking_order_type values (e.g. "invoice,tn"). */
    type?: string;
    /** Sort key — whitelist in PICKING_LIST_SORTS; unknown keys fall back to
     *  the default priority order. */
    sort?: string; dir?: "asc" | "desc";
    scope?: UserScopeEntry[] | null;
    /** Assignee visibility filter (PDA lists); undefined = unfiltered (admin). */
    username?: string;
    /** Delivery-date range bounds (YYYY-MM-DD, both inclusive). */
    deliveryDateFrom?: string; deliveryDateTo?: string;
  }
): Promise<{ rows: PickingOrderListRow[]; total: number }> {
  const statuses = (opts?.status ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  const allocations = (opts?.allocation ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  const types = (opts?.type ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  const search = opts?.search?.trim();
  // Allocation-source date code for the outdated flag: canonical lot codes as
  // stored; receiving-item (enclave label format) codes canonicalized in-line
  // (spec 2026-10-22-datecode-format-config-design.md).
  const dcFmt = dateCodeFormat();
  const srcDateCode = sql`COALESCE(il.date_code, ${
    dcFmt === "wwyy"
      ? sql`CASE WHEN rii.date_code ~ '^[0-9]{4}$' THEN right(rii.date_code, 2) || left(rii.date_code, 2) ELSE rii.date_code END`
      : sql`rii.date_code`
  })`;
  const rows = await queryAll<PickingOrderListRow & { total: number }>(
    db,
    sql`
      SELECT
        po.id, po.order_no AS "orderNo", po.status, po.allocation_status AS "allocationStatus",
        po.picking_order_type AS "pickingOrderType", po.remark,
        po.po_no AS "poNo", po.ship_to AS "shipTo",
        po.customer_code AS "customerCode",
        ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate",
        po.org_id AS "orgId", po.sub_inventory_code AS "subInventoryCode",
        po.priority_seq AS "prioritySeq",
        po.working_by AS "workingBy", w.display_name AS "workingByName",
        po.assignee,
        CASE WHEN po.picking_order_type = 'tn' THEN NULL ELSE fa.org_id END AS "firstItemOrgId",
        CASE WHEN po.picking_order_type = 'tn' THEN fi.to_subinventory ELSE fa.sub_inventory_code END AS "firstItemSubInventoryCode",
        po.issue_reason AS "issueReason", po.issue_qty AS "issueQty",
        po.issue_pack_size AS "issuePackSize", po.issue_note AS "issueNote",
        po.issue_reported_at AS "issueReportedAt",
        COUNT(pi.id) FILTER (WHERE pi.status <> 'cancelled')::int AS "itemCount",
        COALESCE(SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled'), 0)::int AS "totalQty",
        COALESCE(SUM(pi.picked_qty) FILTER (WHERE pi.status <> 'cancelled'), 0)::int AS "pickedQty",
        COALESCE(SUM(pi.allocated_qty) FILTER (WHERE pi.status <> 'cancelled'), 0)::int AS "allocatedQty",
        (SELECT COUNT(*)::int FROM outdated_scan_warnings osw
         WHERE osw.order_kind = 'picking' AND osw.order_id = po.id AND osw.resolved_at IS NULL) AS "outdatedWarningCount",
        EXISTS (
          SELECT 1 FROM allocations a
          JOIN picking_items pi2 ON pi2.id = a.picking_item_id
          LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
          LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
          WHERE pi2.picking_order_id = po.id AND a.qty > 0
            AND ${srcDateCode} ~ '^[0-9]{4}$'
            AND right(${srcDateCode}, 2)::int BETWEEN 1 AND 53
            AND ((2000 + left(${srcDateCode}, 2)::int) - CASE WHEN 2000 + left(${srcDateCode}, 2)::int > EXTRACT(YEAR FROM now())::int + 1 THEN 100 ELSE 0 END) * 100 + right(${srcDateCode}, 2)::int < ${outdatedThresholdRank(outdatedStockYears())}
        ) AS "hasOutdatedAllocations",
        po.created_date AS "createdDate",
        po.last_update_date AS "lastUpdateDate",
        COUNT(*) OVER ()::int AS "total"
      FROM picking_orders po
      LEFT JOIN picking_items pi ON pi.picking_order_id = po.id
      LEFT JOIN users w ON w.id = po.working_by
      -- First-item stock pair: the earliest (entry-order) non-cancelled
      -- item, then its first live allocation's source pair (lot pair wins
      -- over the receiving-invoice-item pair on the same row). TN orders
      -- carry no invoice items — their display pair comes from the first
      -- item's additional_data.to_subinventory instead (see the SELECT).
      -- Two single-row lateral lookups, no fan-out against the GROUP BY.
      LEFT JOIN LATERAL (
        SELECT fi2.id AS item_id, fi2.additional_data ->> 'to_subinventory' AS to_subinventory
        FROM picking_items fi2
        WHERE fi2.picking_order_id = po.id AND fi2.status <> 'cancelled'
        ORDER BY fi2.created_date, fi2.id
        LIMIT 1
      ) fi ON TRUE
      LEFT JOIN LATERAL (
        SELECT COALESCE(il.org_id, rii.org_id) AS org_id,
               COALESCE(il.sub_inventory_code, rii.sub_inventory_code) AS sub_inventory_code
        FROM allocations a
        LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
        LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
        WHERE a.picking_item_id = fi.item_id AND a.qty > 0
        ORDER BY a.created_date, a.id
        LIMIT 1
      ) fa ON TRUE
      WHERE TRUE
      ${statuses.length ? sql`AND po.status = ANY(ARRAY[${sql.join(statuses, sql`, `)}])` : sql``}
      ${allocations.length ? sql`AND po.allocation_status = ANY(ARRAY[${sql.join(allocations, sql`, `)}])` : sql``}
      ${types.length ? sql`AND po.picking_order_type = ANY(ARRAY[${sql.join(types, sql`, `)}])` : sql``}
      ${search ? sql`AND (po.order_no ILIKE ${"%" + search + "%"} OR po.po_no ILIKE ${"%" + search + "%"} OR po.customer_code ILIKE ${"%" + search + "%"} OR po.ship_to ILIKE ${"%" + search + "%"})` : sql``}
      ${opts?.deliveryDateFrom ? sql`AND (${deliveryDateText(sql`po.delivery_date`)}) >= ${opts.deliveryDateFrom}` : sql``}
      ${opts?.deliveryDateTo ? sql`AND (${deliveryDateText(sql`po.delivery_date`)}) <= ${opts.deliveryDateTo}` : sql``}
      ${pickingOrderOrgFilter(sql`po.org_id`, sql`po.sub_inventory_code`, sql`po.picking_order_type`, opts?.scope)}
      ${assigneeFilter(sql`po.assignee`, opts?.username)}
      GROUP BY po.id, w.display_name, fi.to_subinventory, fa.org_id, fa.sub_inventory_code
      ${pickingListOrderBy(opts)}
      ${opts?.limit && opts.limit > 0 ? sql`LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}` : sql``}
    `
  );
  const total = rows[0]?.total ?? 0;
  return { rows: rows.map(({ total: _total, ...row }) => row), total };
}

export interface LabelingOrderRow {
  id: string;
  orderNo: string;
  pickingOrderType: string | null;
  customerCode: string | null;
  shipTo: string | null;
  /** Date-only YYYY-MM-DD (see PickingOrderListRow). */
  deliveryDate: string | null;
  /** Step assignee username from picking_tasks (spec 2026-11-01-task-assignee
   *  design + CR-048); null = unassigned = visible to everyone. */
  assignee: string | null;
  itemCount: number;
  totalQty: number;
  labelMatches: LabelPrintRuleMatch[];
  lastUpdateDate: Date;
}

export async function listLabelingOrders(
  db: AppDb,
  opts?: { search?: string; limit?: number; offset?: number; scope?: UserScopeEntry[] | null; username?: string }
): Promise<{ rows: LabelingOrderRow[]; total: number }> {
  const search = opts?.search?.trim();
  const rows = await queryAll<Omit<LabelingOrderRow, "labelMatches"> & { total: number }>(
    db,
    sql`
      SELECT
        po.id, po.order_no AS "orderNo",
        po.picking_order_type AS "pickingOrderType",
        po.customer_code AS "customerCode", po.ship_to AS "shipTo",
        ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate",
        pt.assignee,
        COUNT(pi.id) FILTER (WHERE pi.status <> 'cancelled')::int AS "itemCount",
        COALESCE(SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled'), 0)::int AS "totalQty",
        po.last_update_date AS "lastUpdateDate",
        COUNT(*) OVER ()::int AS "total"
      FROM picking_orders po
      LEFT JOIN picking_items pi ON pi.picking_order_id = po.id
      LEFT JOIN picking_tasks pt ON pt.picking_order_id = po.id AND pt.step = 'labeling'
      WHERE po.status = 'picking_finished' AND po.labeling_pending = true
      ${search ? sql`AND (po.order_no ILIKE ${"%" + search + "%"} OR po.customer_code ILIKE ${"%" + search + "%"} OR po.ship_to ILIKE ${"%" + search + "%"})` : sql``}
      ${pickingOrderOrgFilter(sql`po.org_id`, sql`po.sub_inventory_code`, sql`po.picking_order_type`, opts?.scope)}
      ${assigneeFilter(sql`pt.assignee`, opts?.username)}
      GROUP BY po.id, pt.assignee
      ORDER BY po.last_update_date DESC, po.order_no
      ${opts?.limit && opts.limit > 0 ? sql`LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}` : sql``}
    `
  );
  const total = rows[0]?.total ?? 0;
  const withMatches = await Promise.all(
    rows.map(async ({ total: _total, ...row }) => ({
      ...row,
      labelMatches: (await resolveLabelPrintRulesForOrder(db, row.id)).matches,
    }))
  );
  return { rows: withMatches, total };
}

/** Mirror of listLabelingOrders over label_printing_pending (spec
 *  2026-11-02-label-printing-step-design.md). Same row shape. */
export async function listLabelPrintingOrders(
  db: AppDb,
  opts?: { search?: string; limit?: number; offset?: number; scope?: UserScopeEntry[] | null; username?: string }
): Promise<{ rows: LabelingOrderRow[]; total: number }> {
  const search = opts?.search?.trim();
  const rows = await queryAll<Omit<LabelingOrderRow, "labelMatches"> & { total: number }>(
    db,
    sql`
      SELECT
        po.id, po.order_no AS "orderNo",
        po.picking_order_type AS "pickingOrderType",
        po.customer_code AS "customerCode", po.ship_to AS "shipTo",
        ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate",
        pt.assignee,
        COUNT(pi.id) FILTER (WHERE pi.status <> 'cancelled')::int AS "itemCount",
        COALESCE(SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled'), 0)::int AS "totalQty",
        po.last_update_date AS "lastUpdateDate",
        COUNT(*) OVER ()::int AS "total"
      FROM picking_orders po
      LEFT JOIN picking_items pi ON pi.picking_order_id = po.id
      LEFT JOIN picking_tasks pt ON pt.picking_order_id = po.id AND pt.step = 'label-printing'
      WHERE po.status = 'picking_finished' AND po.label_printing_pending = true
      ${search ? sql`AND (po.order_no ILIKE ${"%" + search + "%"} OR po.customer_code ILIKE ${"%" + search + "%"} OR po.ship_to ILIKE ${"%" + search + "%"})` : sql``}
      ${pickingOrderOrgFilter(sql`po.org_id`, sql`po.sub_inventory_code`, sql`po.picking_order_type`, opts?.scope)}
      ${assigneeFilter(sql`pt.assignee`, opts?.username)}
      GROUP BY po.id, pt.assignee
      ORDER BY po.last_update_date DESC, po.order_no
      ${opts?.limit && opts.limit > 0 ? sql`LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}` : sql``}
    `
  );
  const total = rows[0]?.total ?? 0;
  const withMatches = await Promise.all(
    rows.map(async ({ total: _total, ...row }) => ({
      ...row,
      labelMatches: (await resolveLabelPrintRulesForOrder(db, row.id)).matches,
    }))
  );
  return { rows: withMatches, total };
}

// ---------------------------------------------------------------------------
// Page-driven work lock (design: docs/superpowers/specs/2026-07-23-picking-
// priority-allocation-design.md). A PDA holding the picking order open keeps
// its allocations from being wiped by allocateAll; the lock expires
// WORK_LOCK_TTL_MINUTES after working_at (no cron — compared on acquire and
// at recompute time).
// ---------------------------------------------------------------------------

export interface WorkLockState {
  orderId: string;
  workingBy: string;
}

export function lockHeldResponse(holderId: string, holderName: string | null): HTTPException {
  return new HTTPException(409, {
    res: new Response(JSON.stringify({ error: "lock_held", holderId, holderName }), {
      status: 409,
      headers: { "content-type": "application/json" },
    }),
  });
}

/** Acquire or refresh the caller's work lock on an open picking order.
 *  `openStatuses` overrides which order statuses accept a lock (the pack page
 *  locks picking_finished orders — spec 2026-11-20-pack-at-verify). */
export async function acquireWorkLock(
  db: AppDb,
  input: { orderId: string; actorId: string; openStatuses?: string[] }
): Promise<WorkLockState> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; status: string; workingBy: string | null; workingAt: Date | null }>(
      tx,
      sql`SELECT id, status, working_by AS "workingBy", working_at AS "workingAt"
          FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
    const open = input.openStatuses ?? ["pending", "picking", "allocated"];
    if (!open.includes(order.status)) {
      throw new HTTPException(409, { message: "picking_order_not_open" });
    }
    const expiry = workLockExpiry();
    const expired = !order.workingBy || !order.workingAt || order.workingAt < expiry;
    if (order.workingBy && order.workingBy !== input.actorId && !expired) {
      const holder = await queryGet<{ name: string }>(
        tx,
        sql`SELECT display_name AS name FROM users WHERE id = ${order.workingBy}`
      );
      throw lockHeldResponse(order.workingBy, holder?.name ?? null);
    }
    // Conditional claim (audit 2026-11-03 #9): two devices reading "free" at
    // the same time must not both think they own the order. Postgres
    // serializes the UPDATEs on the row lock; the loser's re-evaluated
    // predicate matches 0 rows.
    const claim = await queryRun(
      tx,
      sql`UPDATE picking_orders SET working_by = ${input.actorId}, working_at = ${now()}, last_update_date = ${now()}
          WHERE id = ${order.id}
            AND (working_by IS NULL OR working_by = ${input.actorId}
                 OR working_at IS NULL OR working_at < ${expiry})`
    );
    if (claim.changes === 0) {
      const loser = await queryGet<{ by: string; name: string | null }>(
        tx,
        sql`SELECT po.working_by AS by, u.display_name AS name
            FROM picking_orders po LEFT JOIN users u ON u.id = po.working_by
            WHERE po.id = ${order.id}`
      );
      throw lockHeldResponse(loser?.by ?? "unknown", loser?.name ?? null);
    }
    return { orderId: order.id, workingBy: input.actorId };
  });
}

/** Best-effort release on page leave; only the holder can release (silent no-op otherwise). */
export async function releaseWorkLock(db: AppDb, input: { orderId: string; actorId: string }): Promise<void> {
  await queryRun(
    db,
    sql`UPDATE picking_orders SET working_by = NULL, working_at = NULL, last_update_date = ${now()}
        WHERE id = ${input.orderId} AND working_by = ${input.actorId}`
  );
}

/** Admin reorder: rewrite priority_seq 1..n for the given open orders, emit the SSE event.
 *  The caller schedules the allocation recompute after commit. */
export async function reorderPickingOrders(
  db: AppDb,
  input: { actorId: string; orderIds: string[] }
): Promise<{ reordered: number }> {
  const ids = [...new Set(input.orderIds)];
  if (ids.length === 0) throw new HTTPException(400, { message: "no_orders" });
  return db.transaction(async (tx) => {
    const rows = await queryAll<{ id: string }>(
      tx,
      sql`SELECT id FROM picking_orders WHERE ${inArray(sql`id`, ids)} AND status IN ('pending', 'picking')`
    );
    if (rows.length !== ids.length) throw new HTTPException(400, { message: "invalid_order_ids" });
    let seq = 1;
    for (const id of ids) {
      await queryRun(tx, sql`UPDATE picking_orders SET priority_seq = ${seq}, last_update_date = ${now()} WHERE id = ${id}`);
      seq += 1;
    }
    await emitEvent(tx, {
      type: "picking.reordered",
      topics: ["/picking-orders"],
      data: { orderIds: ids, actorId: input.actorId },
    });
    return { reordered: ids.length };
  });
}

export interface PickingOrderRow {
  id: string;
  orderNo: string;
  status: string;
  allocationStatus: string;
  /** Date-only YYYY-MM-DD (see PickingOrderListRow). */
  deliveryDate: string | null;
  poNo: string | null;
  shipTo: string | null;
  customerCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  pickingOrderType: string | null;
  remark: string | null;
  workingBy: string | null;
  workingByName: string | null;
  /** Optional assignee username (spec 2026-11-01-task-assignee-design.md). */
  assignee: string | null;
  issueReason: string | null;
  issueQty: number | null;
  issuePackSize: number | null;
  issueNote: string | null;
  issueRemark: string | null;
  issueReportedAt: Date | null;
  issueReportedBy: string | null;
  issueReportedByName: string | null;
  /** Unresolved outdated-scan warnings (spec 2026-10-07); 0 = none. */
  outdatedWarningCount: number;
  /** Labeling stage state (spec 2026-10-28-picking-labeling-step-design.md). */
  labelingPending: boolean;
  labelingDoneAt: Date | null;
  labelingDoneBy: string | null;
  labelingDoneByName: string | null;
  /** Label-printing stage state (spec 2026-11-02-label-printing-step-design.md). */
  labelPrintingPending: boolean;
  labelPrintingDoneAt: Date | null;
  labelPrintingDoneBy: string | null;
  labelPrintingDoneByName: string | null;
  /** Standalone label-check stage (檢查, spec 2026-12-01-label-check-step-design.md). */
  labelCheckPending: boolean;
  createdDate: Date;
  lastUpdateDate: Date;
}

export interface PickingLotDetail {
  id: string;
  shelfCode: string | null;
  /** shelves.display_name for shelfCode — presentation-only alias. */
  shelfDisplayName: string | null;
  /** shelves.warning for shelfCode — advisory operator warning, null when the
   *  lot has no shelf or the shelf has no warning. */
  shelfWarning: string | null;
  boxId: string | null;
  dateCode: string | null;
  /** Day-precision production date ("YYYY-MM-DD") recovered from the lot
   *  code when the brand codec carries one (KOA/NCC/COPAL/NIDEC, spec
   *  2026-12-02-datecode-week-convention-design) — the Sunday week-convention
   *  render uses it instead of the week-anchor fallback. Null otherwise. */
  dateCodeExact: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** parts.brand of the lot's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  brand: string | null;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
}

export interface PickingAllocationDetail {
  id: string;
  qty: number;
  lot: PickingLotDetail | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  boxId: string | null;
  /** Receiving-source detail (order/invoice/item) for dock-stock allocations;
   *  null for stock-lot allocations. */
  receiving: {
    orderId: string;
    batchNo: string;
    invoiceNo: string | null;
    partNo: string | null;
    poNo: string | null;
    receivedQty: number | null;
    dateCode: string | null;
  } | null;
  /** Internal-transfer promise (spec
   *  2026-11-17-internal-transfer-allocation-supply-design.md): the
   *  allocation is promised against a confirmed transfer item — physically
   *  still on the transfer until its finish materializes the lots and the
   *  re-allocate swaps this row for them. Null for every other source. */
  transfer: {
    orderId: string;
    orderNo: string;
    status: string;
    /** Distinct shelf display names of the transfer item's from-side lot
     *  allocations, FIFO by date code — where the goods physically sit before
     *  the transfer finishes. Empty when the item's rows are dock-sourced. */
    shelves: string[];
    /** Raw shelf codes for the same lots (the value shelf labels scan). */
    shelfCodes: string[];
    /** Distinct canonical date codes of those lots, same order. */
    dateCodes: string[];
  } | null;
  /** Source date code (WWYY, coalesced lot → receiving item) is older than the
   *  flow-config outdatedStockYears threshold (spec 2026-10-20); invalid/null
   *  codes are never flagged. */
  outdated: boolean;
}

export interface PickingArchivedAllocationDetail {
  /** allocation_history row id. */
  id: string;
  /** The archived allocation row's original id (RESERVE ledger linkage). */
  allocationId: string;
  qty: number;
  manual: boolean;
  /** released | picked | stolen | reallocated | auto-released | wipe. */
  reason: string;
  actorId: string | null;
  archivedAt: Date;
  /** Denormalized display snapshot (allocation_history columns). */
  partNo: string | null;
  shelfCode: string | null;
  lotCode: string | null;
  dateCode: string | null;
  coo: string | null;
  cow: string | null;
  inventoryLotId: string | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  internalTransferItemId: string | null;
}

export interface PickingPackageDetail {
  id: string;
  qty: number;
  dateCode: string | null;
  /** Day-precision production date ("YYYY-MM-DD") recovered from the
   *  effective lot code when the brand codec carries one (spec 2026-12-02).
   *  Customer-print/Sunday renders use it instead of the week-anchor fallback. */
  dateCodeExact: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  /** parts.brand of the package's part — per-brand date-code display (spec
   *  2026-11-24). Null when the part isn't in the local master. */
  partBrand: string | null;
  verified: boolean;
  verifyVerified: boolean;
  rescannedQty: number;
  /** Raw scan string of the source label (traceability/display only). */
  labelBarcode: string | null;
  /** Pick-time scanned batch fields — win over the source snapshot when set. */
  scannedDateCode: string | null;
  scannedLotCode: string | null;
  scannedCoo: string | null;
  scannedCow: string | null;
  /** Pick-time scanned part identity — populated on the order-level scan
   *  record (reel packages); null on item-bound rows. */
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
  /** Composite reel-label identity (buildReelIdentity, 2026-12) — the PDA
   *  scan-time duplicate guard checks it against the committed rows.
   *  Optional: legacy rows omit it. */
  reelIdentity?: string | null;
  scannedDrawingNo?: string | null;
  /** Aggregate-scan part key — the raw part_no stored on unbound packages. */
  partNo?: string | null;
  /** Order-level scan record only (2026-12-20 owner request): the PO/order_no
   *  from the FIRST matching picking item's additional_data (part-level
   *  association — the package itself is unbound). Null on item-bound rows
   *  (the item payload carries it) and when no matching item holds one. */
  itemOrderNo?: string | null;
  /** Order-level scan record only (2026-12-21 owner request): the customer
   *  PO number from the FIRST matching picking item's cust_po_number
   *  (part-level association, same rule as itemOrderNo). Null on item-bound
   *  rows (the item payload carries it) and when no matching item holds one. */
  itemCustPoNumber?: string | null;
  shippingBoxId: string | null;
  sourceType: string;
  sourceId: string;
  /** Drawing number — joined from inventory_lots for lot-sourced packages;
   *  null for receiving-sourced packages (receiving items carry no drawing no). */
  drawingNo: string | null;
  /** Live source identity: shelf code for lot-sourced packages, receiving
   *  batch no for receiving-sourced packages (admin picking-finished table). */
  sourceShelfCode: string | null;
  sourceBatchNo: string | null;
  /** Live source date code — the CURRENT lot / receiving-line value; the
   *  package's own date_code is only the pick-time snapshot. */
  sourceDateCode: string | null;
}

export interface PickingItemDetail {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  brand: string | null;
  qty: number;
  pickedQty: number;
  allocatedQty: number;
  lineId: string;
  lineNumber: number;
  shipmentNumber: number;
  status: string;
  /** 客戶料號 — picking_items.cust_part_no, populated by the VMI upload
   *  ("Customer Item" column); null on non-VMI/legacy rows. */
  custPartNo: string | null;
  /** PO/order number from picking_items.additional_data ->> 'order_no'
   *  (2026-12-20 owner request: the picking-finished scan table's PO No
   *  column). Named itemOrderNo — distinct from the order-level poNo
   *  (picking_orders.po_no) and from additional_data's own 'po_no' key. */
  itemOrderNo: string | null;
  /** Customer PO number — picking_items.cust_po_number (owner request
   *  2026-12-21: the picked-scan excel's customer_po_no column). All-null on
   *  today's data; the excel emits the column with blank values. */
  custPoNumber: string | null;
  allocations: PickingAllocationDetail[];
  /** History of this item's removed/shrunk-away allocations (allocation
   *  history archive, 2026-12-13) — released/picked/stolen/… rows stay
   *  visible in the admin detail after the live rows are gone. */
  archivedAllocations: PickingArchivedAllocationDetail[];
  packages: PickingPackageDetail[];
}

export interface PickingBoxDetail {
  id: string;
  packageCount: number;
}

/** One cancel line transfer touching this order (spec
 *  2026-12-09-cancel-line-transfer-design.md): as the SOURCE (its cancelled
 *  line's stock/plan moved away) or the TARGET (it received from another
 *  order's cancelled line). The admin detail shows 已轉去 / 接收自 links. */
export interface PickingTransferDetail {
  id: string;
  sourceItemId: string;
  sourceOrderId: string;
  sourceOrderNo: string;
  targetItemId: string;
  targetOrderId: string;
  targetOrderNo: string;
  qty: number;
  packagesCount: number;
  createdDate: Date;
}

export interface PickingOrderDetail extends PickingOrderRow {
  /** Labeling / label-printing step assignees from picking_tasks (CR-048,
   *  plan 2026-11-06-uat-open-items.md); null = unassigned. The picking
   *  step's assignee is `assignee` (picking_orders column). */
  labelingAssignee: string | null;
  labelPrintingAssignee: string | null;
  /** Packaging stage state + recorded figures (spec
   *  2026-11-10-packaging-shipping-steps-design.md +
   *  2026-11-16-packaging-box-cart-modes-design.md); packaged_at IS the
   *  packaged truth. Display-only on the admin detail page. */
  packagedAt: Date | null;
  packagedBy: string | null;
  packagedByName: string | null;
  packedWeight: number | null;
  packedBoxCount: number | null;
  packedPalletCount: number | null;
  /** Order-level scan record (2026-11-19 aggregate scan-record): unbound
   *  reel-scan packages — one row per scan, independent of line items. */
  orderScanRecord: PickingPackageDetail[];
  /** Pack scan rows (pack-at-verify 2026-11-21): one row per credited scan
   *  portion. A package's credited qty can span several boxes, so per-box
   *  membership derives from these + the legacy packages.shipping_box_id
   *  fallback (rows credited before pack_scans existed). */
  packScans: { packageId: string; shippingBoxId: string | null; qty: number }[];
  packedInputBoxCount: number | null;
  packedCarts: { boxCount: number; weight: number }[] | null;
  /** Cancel line transfers involving this order (either direction). */
  itemTransfers: PickingTransferDetail[];
  items: PickingItemDetail[];
  boxes: PickingBoxDetail[];
}

/** True when an allocation source date code (coalesced canonical lot →
 *  receiving enclave label-format) is valid and older than the flow-config
 *  outdatedStockYears threshold (spec 2026-10-20); invalid/null codes are
 *  never flagged. */
function isOutdatedSource(dateCode: string | null): boolean {
  const rank = dateCodeRank(dateCode);
  return rank !== null && rank < outdatedThresholdRank(outdatedStockYears());
}

interface AllocationQueryRow {
  id: string;
  pickingItemId: string;
  qty: number;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  boxId: string | null;
  lotId: string | null;
  lotShelfCode: string | null;
  lotShelfDisplayName: string | null;
  lotShelfWarning: string | null;
  lotBoxId: string | null;
  lotDateCode: string | null;
  lotLotCode: string | null;
  lotCoo: string | null;
  lotCow: string | null;
  lotBrand: string | null;
  lotTotalQty: number | null;
  lotAllocatedQty: number | null;
  lotAvailableQty: number | null;
  recvOrderId: string | null;
  recvBatchNo: string | null;
  recvInvoiceNo: string | null;
  recvPartNo: string | null;
  recvPoNo: string | null;
  recvReceivedQty: number | null;
  recvDateCode: string | null;
  recvCoo: string | null;
  internalTransferItemId: string | null;
  transferOrderId: string | null;
  transferOrderNo: string | null;
  transferStatus: string | null;
}

/** Complete nested read: order + items (allocations, packages) + boxes.
 *  Org visibility splits by picking_order_type — see pickingOrderOrgFilter
 *  (out-of-scope → 404, same as allowedOrgIds). */
export async function getPickingOrderDetail(
  db: AppDb,
  orderId: string,
  scope?: UserScopeEntry[] | null,
  username?: string
): Promise<PickingOrderDetail> {
  // KOA exact-date resolution for the Sunday week-convention render (spec
  // 2026-12-02-datecode-week-convention-design) — fetched once per detail.
  const dateCodePeriods = await listDateCodePeriods(db);
  // Receiving-enclave source codes arrive in the label format — canonicalize
  // in-line for the payload, so the admin's source date-code column renders
  // through the canonical display chain without a second swap (2026-12-17
  // manual date-code report). GUARDED swap (canonicalEnclaveDateCode rule):
  // the swapped reading must be a plausible canonical week (year = the right
  // pair within the windowed 2015–2027 range, week = the left pair 01–53) —
  // canonical-shaped demo/legacy rows pass through. Week-53 existence is not
  // re-checked here (render-only column).
  const dcFmt = dateCodeFormat();
  const sourceDateCodeSql = sql`COALESCE(
    il.date_code,
    ${
      dcFmt === "wwyy"
        ? sql`CASE WHEN rii.date_code ~ '^[0-9]{4}$'
                        AND left(rii.date_code, 2) BETWEEN '01' AND '53'
                        AND right(rii.date_code, 2) BETWEEN '15' AND '27'
                   THEN right(rii.date_code, 2) || left(rii.date_code, 2)
                   ELSE rii.date_code END`
        : sql`rii.date_code`
    }
  ) AS "sourceDateCode"`;
  const order = await queryGet<Omit<PickingOrderDetail, "items" | "boxes">>(
    db,
    sql`
      SELECT
        po.id, po.order_no AS "orderNo", po.status, po.allocation_status AS "allocationStatus",
        ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate", po.po_no AS "poNo",
        po.ship_to AS "shipTo",
        po.customer_code AS "customerCode",
        po.org_id AS "orgId", po.sub_inventory_code AS "subInventoryCode",
        po.picking_order_type AS "pickingOrderType", po.remark,
        po.working_by AS "workingBy", w.display_name AS "workingByName",
        po.assignee,
        tl.assignee AS "labelingAssignee", tp.assignee AS "labelPrintingAssignee",
        po.issue_reason AS "issueReason", po.issue_qty AS "issueQty", po.issue_pack_size AS "issuePackSize",
        po.issue_note AS "issueNote", po.issue_remark AS "issueRemark",
        po.issue_reported_at AS "issueReportedAt", po.issue_reported_by AS "issueReportedBy",
        ru.display_name AS "issueReportedByName",
        (SELECT COUNT(*)::int FROM outdated_scan_warnings osw
         WHERE osw.order_kind = 'picking' AND osw.order_id = po.id AND osw.resolved_at IS NULL) AS "outdatedWarningCount",
        po.labeling_pending AS "labelingPending",
        po.labeling_done_at AS "labelingDoneAt", po.labeling_done_by AS "labelingDoneBy",
        lu.display_name AS "labelingDoneByName",
        po.label_printing_pending AS "labelPrintingPending",
        po.label_printing_done_at AS "labelPrintingDoneAt", po.label_printing_done_by AS "labelPrintingDoneBy",
        lpu.display_name AS "labelPrintingDoneByName",
        po.label_check_pending AS "labelCheckPending",
        po.packaged_at AS "packagedAt", po.packaged_by AS "packagedBy",
        pu.display_name AS "packagedByName",
        po.packed_weight AS "packedWeight", po.packed_box_count AS "packedBoxCount",
        po.packed_pallet_count AS "packedPalletCount",
        po.packed_input_box_count AS "packedInputBoxCount", po.packed_carts AS "packedCarts",
        po.created_date AS "createdDate", po.last_update_date AS "lastUpdateDate"
      FROM picking_orders po
      LEFT JOIN users w ON w.id = po.working_by
      LEFT JOIN users pu ON pu.id = po.packaged_by
      LEFT JOIN users ru ON ru.id = po.issue_reported_by
      LEFT JOIN users lu ON lu.id = po.labeling_done_by
      LEFT JOIN users lpu ON lpu.id = po.label_printing_done_by
      LEFT JOIN picking_tasks tl ON tl.picking_order_id = po.id AND tl.step = 'labeling'
      LEFT JOIN picking_tasks tp ON tp.picking_order_id = po.id AND tp.step = 'label-printing'
      WHERE po.id = ${orderId}
      ${pickingOrderOrgFilter(sql`po.org_id`, sql`po.sub_inventory_code`, sql`po.picking_order_type`, scope)}
      ${assigneeFilter(sql`po.assignee`, username)}
    `
  );
  if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });

  const items = await queryAll<Omit<PickingItemDetail, "allocations" | "archivedAllocations" | "packages">>(
    db,
    sql`
      SELECT
        pi.id, pi.part_no AS "partNo", COALESCE(p.wcl_item_no, pi.part_no) AS "wclItemNo", p.brand,
        pi.qty, pi.picked_qty AS "pickedQty", pi.allocated_qty AS "allocatedQty",
        pi.line_id AS "lineId", pi.line_number AS "lineNumber",
        pi.shipment_number AS "shipmentNumber", pi.status,
        pi.cust_part_no AS "custPartNo",
        pi.additional_data ->> 'order_no' AS "itemOrderNo",
        pi.cust_po_number AS "custPoNumber"
      FROM picking_items pi
      -- Upstream-synced DBs may carry duplicate parts rows per wcl_item_no
      -- (the unique constraint is not enforced everywhere — observed on the
      -- UAT remote): a plain JOIN fans every item out once per duplicate. The
      -- derived table collapses to one row per wcl_item_no; LEFT so a part
      -- missing from parts is still listed (part_no is the fallback key).
      LEFT JOIN (SELECT wcl_item_no, MIN(brand) AS brand FROM parts GROUP BY wcl_item_no) p
        ON p.wcl_item_no = pi.part_no
      WHERE pi.picking_order_id = ${orderId}
      ORDER BY pi.part_no ASC, pi.created_date, pi.id
    `
  );
  const itemIds = items.map((i) => i.id);

  const allocations = itemIds.length
    ? await queryAll<AllocationQueryRow>(
        db,
        sql`
          SELECT
            a.id, a.picking_item_id AS "pickingItemId", a.qty,
            a.receiving_invoice_item_id AS "receivingInvoiceItemId",
            a.receiving_order_id AS "receivingOrderId",
            rii.ctn_no AS "boxId",
            il.id AS "lotId", il.shelf_code AS "lotShelfCode", il.box_id AS "lotBoxId",
            sh.warning AS "lotShelfWarning",
            sh.display_name AS "lotShelfDisplayName",
            il.date_code AS "lotDateCode", il.lot_code AS "lotLotCode",
            il.coo AS "lotCoo", il.cow AS "lotCow",
            il.total_qty AS "lotTotalQty", il.allocated_qty AS "lotAllocatedQty",
            il.available_qty AS "lotAvailableQty",
            pb.brand AS "lotBrand",
            ro.batch_no AS "recvBatchNo", ri.invoice_no AS "recvInvoiceNo",
            ri.receiving_order_id AS "recvOrderId",
            rii.part_no AS "recvPartNo", rii.po_no AS "recvPoNo",
            rii.received_qty AS "recvReceivedQty", rii.date_code AS "recvDateCode",
            rii.coo AS "recvCoo",
            a.internal_transfer_item_id AS "internalTransferItemId",
            ito.id AS "transferOrderId", ito.order_no AS "transferOrderNo",
            ito.status AS "transferStatus"
          FROM allocations a
          LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
          LEFT JOIN (SELECT wcl_item_no, MIN(brand) AS brand FROM parts GROUP BY wcl_item_no) pb
            ON pb.wcl_item_no = COALESCE(il.wcl_item_no, il.part_no)
          LEFT JOIN shelves sh ON sh.code = il.shelf_code
          LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
          LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          LEFT JOIN receiving_orders ro ON ro.id = COALESCE(a.receiving_order_id, ri.receiving_order_id)
          LEFT JOIN internal_transfer_items iti ON iti.id = a.internal_transfer_item_id
          LEFT JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
          WHERE ${inArray(sql`a.picking_item_id`, itemIds)} AND a.qty > 0
          ORDER BY a.created_date, a.id
        `
      )
    : [];

  // Archived allocations (allocation history archive, 2026-12-13): released /
  // picked / stolen / wiped rows of this order's items, so the admin detail
  // still shows what happened after the live rows are gone.
  const archivedAllocations = itemIds.length
    ? await queryAll<PickingArchivedAllocationDetail & { pickingItemId: string }>(
        db,
        sql`
          SELECT
            ah.id, ah.allocation_id AS "allocationId", ah.picking_item_id AS "pickingItemId",
            ah.qty, ah.manual, ah.reason, ah.actor_id AS "actorId", ah.archived_at AS "archivedAt",
            ah.part_no AS "partNo", ah.shelf_code AS "shelfCode", ah.lot_code AS "lotCode",
            ah.date_code AS "dateCode", ah.coo, ah.cow,
            ah.inventory_lot_id AS "inventoryLotId",
            ah.receiving_invoice_item_id AS "receivingInvoiceItemId",
            ah.receiving_order_id AS "receivingOrderId",
            ah.internal_transfer_item_id AS "internalTransferItemId"
          FROM allocation_history ah
          WHERE ${inArray(sql`ah.picking_item_id`, itemIds)}
          ORDER BY ah.archived_at, ah.id
        `
      )
    : [];

  // Order-level dock allocations carry no receiving-line reference (the engine
  // pooled them from every line without ctn_no), so the join above leaves
  // invoice/part/PO/date-code empty and the UI shows only the batch number.
  // Pool the order's matching lines with the same match rule the pick-time FIFO
  // resolution uses (part_no OR wcl_item_no equality, remaining > 0) so the
  // allocation chip shows real source detail.
  for (const a of allocations) {
    if (!a.receivingOrderId || a.receivingInvoiceItemId || a.lotId) continue;
    const item = items.find((i) => i.id === a.pickingItemId);
    if (!item) continue;
    const lines = await queryAll<{
      invoiceNo: string | null;
      partNo: string | null;
      poNo: string | null;
      receivedQty: number | null;
      dateCode: string | null;
      coo: string | null;
    }>(
      db,
      sql`SELECT ri.invoice_no AS "invoiceNo", rii.part_no AS "partNo", rii.po_no AS "poNo",
                 rii.received_qty AS "receivedQty", rii.date_code AS "dateCode",
                 rii.coo AS "coo"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${a.receivingOrderId}
            AND (rii.part_no = ${item.partNo} OR rii.wcl_item_no = ${item.partNo})
            AND (rii.received_qty - rii.picked_qty - rii.put_away_qty) > 0
          ORDER BY rii.date_code ASC NULLS LAST, rii.id`
    );
    if (lines.length === 0) continue;
    a.recvInvoiceNo = lines.map((r) => r.invoiceNo).filter(Boolean).join(", ") || null;
    a.recvPartNo = lines[0].partNo;
    a.recvPoNo = lines.map((r) => r.poNo).filter(Boolean).join(", ") || null;
    a.recvReceivedQty = lines.reduce((s, r) => s + (r.receivedQty ?? 0), 0);
    a.recvDateCode = lines.map((r) => r.dateCode).filter(Boolean).join(", ") || null;
    a.recvCoo = [...new Set(lines.map((r) => r.coo).filter(Boolean))].join(", ") || null;
  }

  // Transfer promises: surface where the goods physically sit — the transfer
  // item's from-side lot allocations (shelf display names + date codes, FIFO
  // by date code). A promise maps to the whole item (finish consumes its rows
  // FIFO), so every allocation row of the item is a candidate source.
  const transferItemIds = [...new Set(
    allocations.map((a) => a.internalTransferItemId).filter((id): id is string => Boolean(id))
  )];
  const transferSourceShelves = new Map<string, string[]>();
  const transferSourceShelfCodes = new Map<string, string[]>();
  const transferSourceDateCodes = new Map<string, string[]>();
  if (transferItemIds.length) {
    const srcRows = await queryAll<{
      transferItemId: string;
      shelfCode: string | null;
      shelfDisplayName: string | null;
      dateCode: string | null;
    }>(
      db,
      sql`
        SELECT ita.transfer_item_id AS "transferItemId",
               il.shelf_code AS "shelfCode", sh.display_name AS "shelfDisplayName",
               il.date_code AS "dateCode"
        FROM internal_transfer_allocations ita
        LEFT JOIN inventory_lots il ON il.id = ita.inventory_lot_id
        LEFT JOIN shelves sh ON sh.code = il.shelf_code
        WHERE ${inArray(sql`ita.transfer_item_id`, transferItemIds)}
          AND ita.inventory_lot_id IS NOT NULL
        ORDER BY il.date_code ASC NULLS LAST, ita.created_date, ita.id
      `
    );
    for (const r of srcRows) {
      const shelf = r.shelfDisplayName ?? r.shelfCode;
      const shelves = transferSourceShelves.get(r.transferItemId) ?? [];
      if (shelf && !shelves.includes(shelf)) shelves.push(shelf);
      transferSourceShelves.set(r.transferItemId, shelves);
      const codes = transferSourceShelfCodes.get(r.transferItemId) ?? [];
      if (r.shelfCode && !codes.includes(r.shelfCode)) codes.push(r.shelfCode);
      transferSourceShelfCodes.set(r.transferItemId, codes);
      const dateCds = transferSourceDateCodes.get(r.transferItemId) ?? [];
      if (r.dateCode && !dateCds.includes(r.dateCode)) dateCds.push(r.dateCode);
      transferSourceDateCodes.set(r.transferItemId, dateCds);
    }
  }

  const packages = itemIds.length
    ? await queryAll<PickingPackageDetail & { pickingItemId: string }>(
        db,
        sql`
          SELECT
            pp.id, pp.picking_item_id AS "pickingItemId", pp.qty,
            pp.date_code AS "dateCode", pp.lot_code AS "lotCode", pp.coo, pp.cow,
            NULL AS "dateCodeExact",
            pp.verified, pp.verify_verified AS "verifyVerified",
            pp.rescanned_qty AS "rescannedQty", pp.label_barcode AS "labelBarcode",
            pp.scanned_date_code AS "scannedDateCode", pp.scanned_lot_code AS "scannedLotCode",
            pp.scanned_coo AS "scannedCoo", pp.scanned_cow AS "scannedCow",
            pp.scanned_drawing_no AS "scannedDrawingNo",
            pp.reel_identity AS "reelIdentity",
            pp.shipping_box_id AS "shippingBoxId",
            pp.source_type AS "sourceType", pp.source_id AS "sourceId",
            il.drawing_no AS "drawingNo",
            il.shelf_code AS "sourceShelfCode",
            ro.batch_no AS "sourceBatchNo",
            ${sourceDateCodeSql},
            pb.brand AS "partBrand"
          FROM picking_packages pp
          LEFT JOIN picking_items pi2 ON pi2.id = pp.picking_item_id
          LEFT JOIN (SELECT wcl_item_no, MIN(brand) AS brand FROM parts GROUP BY wcl_item_no) pb
            ON pb.wcl_item_no = COALESCE(pp.picking_part_no, pi2.part_no)
          LEFT JOIN inventory_lots il ON pp.source_type = 'inventory_lot' AND il.id = pp.source_id
          LEFT JOIN receiving_invoice_items rii ON pp.source_type = 'receiving_invoice_item' AND rii.id = pp.source_id
          LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          LEFT JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
          WHERE ${inArray(sql`pp.picking_item_id`, itemIds)}
          ORDER BY pp.created_date, pp.id
        `
      )
    : [];

  // Order-level scan record (2026-11-19 aggregate scan-record): unbound
  // reel-scan packages — the flat "one line per scan" truth, independent of
  // the item mapping. Returned alongside the per-item views.
  const orderScanRecord = await queryAll<PickingPackageDetail>(
    db,
    sql`
      SELECT
        pp.id, pp.qty,
        pp.date_code AS "dateCode", pp.lot_code AS "lotCode", pp.coo, pp.cow,
        NULL AS "dateCodeExact",
        pp.verified, pp.verify_verified AS "verifyVerified",
        pp.rescanned_qty AS "rescannedQty", pp.label_barcode AS "labelBarcode",
        pp.scanned_date_code AS "scannedDateCode", pp.scanned_lot_code AS "scannedLotCode",
        pp.scanned_coo AS "scannedCoo", pp.scanned_cow AS "scannedCow",
        pp.scanned_part_no AS "scannedPartNo", pp.scanned_wcl_item_no AS "scannedWclItemNo",
        pp.scanned_drawing_no AS "scannedDrawingNo",
        pp.reel_identity AS "reelIdentity",
        pp.shipping_box_id AS "shippingBoxId",
        pp.source_type AS "sourceType", pp.source_id AS "sourceId",
        COALESCE(
          (SELECT pi.part_no FROM picking_items pi
           WHERE pi.picking_order_id = pp.picking_order_id AND pi.part_no = pp.picking_part_no
           LIMIT 1),
          pp.picking_part_no
        ) AS "partNo",
        (SELECT pi.additional_data ->> 'order_no' FROM picking_items pi
         WHERE pi.picking_order_id = pp.picking_order_id AND pi.part_no = pp.picking_part_no
           AND pi.additional_data ->> 'order_no' IS NOT NULL
         ORDER BY pi.created_date, pi.id LIMIT 1) AS "itemOrderNo",
        (SELECT pi.cust_po_number FROM picking_items pi
         WHERE pi.picking_order_id = pp.picking_order_id AND pi.part_no = pp.picking_part_no
           AND pi.cust_po_number IS NOT NULL
         ORDER BY pi.created_date, pi.id LIMIT 1) AS "itemCustPoNumber",
        il.drawing_no AS "drawingNo",
        il.shelf_code AS "sourceShelfCode",
        ro.batch_no AS "sourceBatchNo",
        ${sourceDateCodeSql},
        pb.brand AS "partBrand"
      FROM picking_packages pp
      LEFT JOIN (SELECT wcl_item_no, MIN(brand) AS brand FROM parts GROUP BY wcl_item_no) pb
        ON pb.wcl_item_no = pp.picking_part_no
      LEFT JOIN inventory_lots il ON pp.source_type = 'inventory_lot' AND il.id = pp.source_id
      LEFT JOIN receiving_invoice_items rii ON pp.source_type = 'receiving_invoice_item' AND rii.id = pp.source_id
      LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
      LEFT JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
      WHERE pp.picking_order_id = ${orderId} AND pp.picking_item_id IS NULL
      ORDER BY pp.created_date, pp.id
    `
  );

  // Resolve once per package after both queries. The scanned lot code wins
  // (same anchor rule as packageBatch); SQL supplies the nullable field so the
  // query rows satisfy PickingPackageDetail before this enrichment.
  for (const pkg of [...packages, ...orderScanRecord]) {
    pkg.dateCodeExact = lotExactDate(pkg.partBrand, pkg.scannedLotCode ?? pkg.lotCode, dateCodePeriods);
  }

  const orderPackScans = await queryAll<{ packageId: string; shippingBoxId: string | null; qty: number }>(
    db,
    sql`
      SELECT picking_package_id AS "packageId", shipping_box_id AS "shippingBoxId", qty
      FROM pack_scans
      WHERE picking_order_id = ${orderId}
      ORDER BY created_date, id
    `
  );

  const boxes = await queryAll<PickingBoxDetail>(
    db,
    sql`
      SELECT
        sb.id,
        (SELECT COUNT(*)::int FROM (
           SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = sb.id
           UNION
           SELECT pp.id FROM picking_packages pp WHERE pp.shipping_box_id = sb.id
         ) box_pkgs) AS "packageCount"
      FROM shipping_boxes sb
      WHERE sb.picking_order_id = ${orderId}
      ORDER BY sb.created_date, sb.id
    `
  );

  // Cancel line transfers touching this order in either direction
  // (spec 2026-12-09-cancel-line-transfer-design.md): 已轉去 links on the
  // source order's cancelled lines, 接收自 links on the target's lines.
  const itemTransfers = await queryAll<PickingTransferDetail>(
    db,
    sql`
      SELECT t.id,
             t.source_picking_item_id AS "sourceItemId",
             si.picking_order_id AS "sourceOrderId", so.order_no AS "sourceOrderNo",
             t.target_item_id AS "targetItemId",
             t.target_order_id AS "targetOrderId", tgo.order_no AS "targetOrderNo",
             t.qty, t.packages_count AS "packagesCount",
             t.created_date AS "createdDate"
      FROM cancel_line_transfers t
      JOIN picking_items si ON si.id = t.source_picking_item_id
      JOIN picking_orders so ON so.id = si.picking_order_id
      JOIN picking_orders tgo ON tgo.id = t.target_order_id
      WHERE t.target_order_id = ${orderId} OR si.picking_order_id = ${orderId}
      ORDER BY t.created_date, t.id
    `
  );

  return {
    ...order,
    items: items.map((i) => ({
      ...i,
      allocations: allocations
        .filter((a) => a.pickingItemId === i.id)
        .map((a) => ({
          id: a.id,
          qty: a.qty,
          lot: a.lotId
            ? {
                id: a.lotId,
                shelfCode: a.lotShelfCode,
                shelfDisplayName: a.lotShelfDisplayName,
                shelfWarning: a.lotShelfWarning,
                boxId: a.lotBoxId,
                dateCode: a.lotDateCode,
                dateCodeExact: lotExactDate(a.lotBrand, a.lotLotCode, dateCodePeriods),
                lotCode: a.lotLotCode,
                coo: a.lotCoo,
                cow: a.lotCow,
                brand: a.lotBrand ?? null,
                totalQty: a.lotTotalQty!,
                allocatedQty: a.lotAllocatedQty!,
                availableQty: a.lotAvailableQty!,
              }
            : null,
          receivingInvoiceItemId: a.receivingInvoiceItemId,
          receivingOrderId: a.receivingOrderId,
          boxId: a.boxId,
          receiving: a.receivingOrderId || a.receivingInvoiceItemId
            ? {
                orderId: a.receivingOrderId ?? a.recvOrderId ?? "",
                batchNo: a.recvBatchNo ?? "",
                invoiceNo: a.recvInvoiceNo,
                partNo: a.recvPartNo,
                poNo: a.recvPoNo,
                receivedQty: a.recvReceivedQty,
                dateCode: a.recvDateCode,
                coo: a.recvCoo,
              }
            : null,
          transfer: a.internalTransferItemId
            ? {
                orderId: a.transferOrderId ?? "",
                orderNo: a.transferOrderNo ?? "",
                status: a.transferStatus ?? "",
                shelves: transferSourceShelves.get(a.internalTransferItemId) ?? [],
                shelfCodes: transferSourceShelfCodes.get(a.internalTransferItemId) ?? [],
                dateCodes: transferSourceDateCodes.get(a.internalTransferItemId) ?? [],
              }
            : null,
          outdated: isOutdatedSource(a.lotDateCode ?? toCanonicalDateCode(a.recvDateCode, dateCodeFormat())),
        })),
      archivedAllocations: archivedAllocations
        .filter((h) => h.pickingItemId === i.id)
        .map(({ pickingItemId: _pickingItemId, ...rest }) => rest),
      packages: packages
        .filter((p) => p.pickingItemId === i.id)
        .map(({ pickingItemId: _pickingItemId, ...rest }) => rest),
    })),
    orderScanRecord,
    packScans: orderPackScans,
    boxes,
    itemTransfers,
  };
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export interface ScanPickingItemInput {
  actorId: string;
  /** Unused by the order-level reel scan (scanPickingOrderReel) — the part's
   *  allocations are consumed FIFO without a caller-pinned one. */
  allocationId?: string;
  qty: number;
  /** Batch-attr overrides for the created package(s); the source's attrs win
   *  when a field is absent. `dateCode` arrives in the label format and is
   *  canonicalized to YYWW before storage/matching (spec
   *  2026-10-22-datecode-format-config-design.md). */
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  /** Raw scan string of the physical label, stored verbatim on every package
   *  row this scan creates (all split portions share it) for verify re-scan
   *  label matching; NULL when absent (OCR path) → qty-match fallback. */
  barcode?: string | null;
  /** Scanned part identity (2026-10-05): the label's itemId / wclItemNo groups
   *  as scanned, stored verbatim on every package row so the pack stage shows
   *  and match the scanned part, not the picking item's part. NULL → the item
   *  part stays the displayed/matched identity (legacy behavior). */
  scannedPartNo?: string | null;
  scannedWclItemNo?: string | null;
  /** The label's parsed serial (template serialNo group — e.g. KOA/NCC/TE).
   *  Feeds the reel-identity duplicate guard (buildReelIdentity); stored
   *  nowhere individually. NULL → the identity falls back to the raw-string
   *  comparison. */
  serialNo?: string | null;
  /** Pick-time scanned batch fields (2026-10-14): the label's parsed
   *  date/lot/coo/cow as scanned. The date code is canonicalized to YYWW at
   *  this boundary (it arrives in the label format) and stored on every
   *  package row so pack re-scans compare against the physical
   *  label, not the source snapshot. NULL for paths without a parsed label
   *  (whole-carton queues, shipping-box scans) → consumers fall back to the
   *  stored source values (legacy behavior). */
  scannedDateCode?: string | null;
  scannedLotCode?: string | null;
  scannedCoo?: string | null;
  scannedCow?: string | null;
  /** The label's own drawing code as scanned (2026-11-19 scan-truth: NCC's
   *  itemId is the numeric drawing code). Stored verbatim on every package
   *  row; NULL for labels without a drawing code → consumers fall back to
   *  the inventory_lots.drawing_no join (legacy behavior). */
  scannedDrawingNo?: string | null;
  /** Sticky shelf-scan context (flow config pickingShelfScan): the shelf/box
   *  the operator last scanned. Ignored in mode "off"; required in the
   *  "require-*" modes (409 shelf_scan_required when absent). */
  shelfCode?: string | null;
  boxId?: string | null;
}

interface AllocationRow {
  id: string;
  pickingItemId: string;
  qty: number;
  inventoryLotId: string | null;
  receivingInvoiceItemId: string | null;
  receivingOrderId: string | null;
  internalTransferItemId: string | null;
}

interface SourceLine {
  id: string;
  boxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

interface PackagePortion extends Omit<SourceLine, "id"> {
  sourceType: "inventory_lot" | "receiving_invoice_item" | "receiving_order";
  sourceId: string;
  qty: number;
  inventoryLotId: string | null;
  shelfCode: string | null;
  receivingInvoiceItemId: string | null;
  /** Set for diverted transfer-promise portions (spec 2026-11-23): the
   *  internal_transfer_packages row to link to the created picking package. */
  divertItpId?: string;
}

/** 409 for scans that hit an internal-transfer promise (spec
 *  2026-11-17-internal-transfer-allocation-supply-design.md): the promised
 *  stock is physically still on the transfer — it becomes pickable when the
 *  transfer finishes (materialized lots + re-allocate). The structured body
 *  names the transfer order so the PDA can point the operator at it. */
async function throwTransferSourcePending(
  tx: DbOrTx,
  internalTransferItemId: string
): Promise<never> {
  const src = await queryGet<{ orderId: string; orderNo: string }>(
    tx,
    sql`SELECT ito.id AS "orderId", ito.order_no AS "orderNo"
        FROM internal_transfer_items iti
        JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
        WHERE iti.id = ${internalTransferItemId}`
  );
  const shelves = await queryAll<{ shelf: string | null }>(
    tx,
    sql`SELECT COALESCE(sh.display_name, il.shelf_code) AS shelf
        FROM internal_transfer_allocations ita
        LEFT JOIN inventory_lots il ON il.id = ita.inventory_lot_id
        LEFT JOIN shelves sh ON sh.code = il.shelf_code
        WHERE ita.transfer_item_id = ${internalTransferItemId}
          AND ita.inventory_lot_id IS NOT NULL
        ORDER BY il.date_code ASC NULLS LAST, ita.created_date, ita.id`
  );
  const distinctShelves = [...new Set(shelves.map((s) => s.shelf).filter((s): s is string => Boolean(s)))];
  throw new HTTPException(409, {
    res: new Response(
      JSON.stringify({
        error: "transfer_source_pending",
        message: "transfer_source_pending",
        transferOrderId: src?.orderId ?? null,
        transferOrderNo: src?.orderNo ?? null,
        shelves: distinctShelves,
      }),
      { status: 409, headers: { "content-type": "application/json" } }
    ),
  });
}

/** Direct pick of a transfer promise (spec 2026-11-23): consume the transfer
 *  item's from-side lot allocations (internal_transfer_allocations FIFO by
 *  date code) into the PICKING order's package — no transfer PDA round-trip.
 *  Bookkeeping per lot: guarded total_qty decrement, ita row shrink +
 *  recomputeLot (the union recompute drops the released reservation), a
 *  diverted internal_transfer_packages row (picking_package_id linked by the
 *  caller once the picking package exists) + recomputeTransferItem — the
 *  transfer item counts the qty as picked and the finish never materializes
 *  it. Dock-sourced promises (no ita lots) still 409 transfer_source_pending.
 *  No transfer work-lock check (steal allowed — the transfer's own session
 *  sees the remaining qty shrink on its next load; every counter is
 *  guarded/recomputed). */
/** Link a fresh or adopted transfer package to its picking package. Shelved
 * rows are never eligible: they already credit the destination lot. */
async function linkDivertedTransferPackage(
  tx: DbOrTx,
  transferPackageId: string,
  pickingPackageId: string,
  at: Date
): Promise<void> {
  const linked = await queryRun(
    tx,
    sql`UPDATE internal_transfer_packages
        SET picking_package_id = ${pickingPackageId}, last_update_date = ${at}
        WHERE id = ${transferPackageId} AND picking_package_id IS NULL AND shelf_code IS NULL`
  );
  if (linked.changes === 0) throw new HTTPException(409, { message: "transfer_package_state_changed" });
}

async function divertTransferPromiseSource(
  tx: DbOrTx,
  internalTransferItemId: string,
  ctx: {
    input: ScanPickingItemInput;
    qty: number;
    shelfScanMode: string;
  }
): Promise<PackagePortion[]> {
  const { input, qty, shelfScanMode } = ctx;
  const item = await queryGet<{
    id: string;
    transferOrderId: string;
    partNo: string;
    qty: number;
    packagedQty: number;
  }>(
    tx,
    sql`SELECT iti.id, iti.transfer_order_id AS "transferOrderId", iti.part_no AS "partNo", iti.qty,
              (SELECT COALESCE(SUM(itp.qty), 0)::int FROM internal_transfer_packages itp
               WHERE itp.transfer_item_id = iti.id) AS "packagedQty"
        FROM internal_transfer_items iti WHERE iti.id = ${internalTransferItemId}`
  );
  if (!item) throw new HTTPException(409, { message: "allocation_has_no_source" });
  const order = await queryGet<{
    id: string;
    status: string;
  }>(
    tx,
    sql`SELECT id, status FROM internal_transfer_orders WHERE id = ${item.transferOrderId} FOR UPDATE`
  );
  if (!order || !(order.status === "allocated" || order.status === "picking" || order.status === "issue")) {
    return throwTransferSourcePending(tx, internalTransferItemId);
  }
  // NOTE: the transfer item's packaged-qty cap is checked at the END of this
  // function, over the final package sum — adoption (below) is net-zero for
  // the transfer item, so an upfront check would wrongly block the designed
  // pick-order scan whenever the transfer's own picking ran first.

  const lots = await queryAll<{
    itaId: string;
    itaQty: number;
    lotId: string;
    totalQty: number;
    shelfCode: string | null;
    boxId: string | null;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
  }>(
    tx,
    sql`SELECT ita.id AS "itaId", ita.qty AS "itaQty",
              il.id AS "lotId", il.total_qty AS "totalQty",
              il.shelf_code AS "shelfCode", il.box_id AS "boxId",
              il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow
        FROM internal_transfer_allocations ita
        JOIN inventory_lots il ON il.id = ita.inventory_lot_id
        WHERE ita.transfer_item_id = ${internalTransferItemId} AND ita.qty > 0
        ORDER BY il.date_code ASC NULLS LAST, ita.created_date, ita.id`
  );
  // Shelf-scan modes need a location (same as the normal lot branch), and the
  // scanned label must match the lot it consumes: location in require-*
  // modes, the scanned date code equal-or-older than the lot's, the lot code
  // hard-matched unless the synced code is blank. Dock-sourced promises skip
  // the shelf requirement like the normal receiving branches.
  const hasLots = lots.length > 0;
  if (hasLots && shelfScanMode !== "off" && !input.shelfCode && !input.boxId) {
    throw new HTTPException(409, { message: "shelf_scan_required" });
  }
  const scannedDateCode = toCanonicalDateCode(input.dateCode, dateCodeFormat());
  const scannedComparable = scannedDateCode != null && dateCodeRank(scannedDateCode) != null;
  const scannedLotCode = input.lotCode?.trim() || null;

  const portions: PackagePortion[] = [];
  let left = qty;
  const at = now();
  for (const lot of lots) {
    if (left <= 0) break;
    if (shelfScanMode !== "off" && !scannedLocationMatches(input, lot)) continue;
    if (scannedComparable && lot.dateCode != null && lot.dateCode < (scannedDateCode ?? "")) continue;
    if (scannedLotCode && lot.lotCode && lot.lotCode.trim() !== "" && lot.lotCode !== scannedLotCode) continue;
    const take = Math.min(lot.itaQty, left);
    // Guarded decrement (audit 2026-11-03 #2): a concurrent scan (the
    // transfer's own picker included) can drain the reel between read and
    // UPDATE — 0 rows changed tries the next FIFO lot.
    const lotUpd = await queryRun(
      tx,
      sql`UPDATE inventory_lots SET total_qty = total_qty - ${take}
          WHERE id = ${lot.lotId} AND total_qty >= ${take}`
    );
    if (lotUpd.changes === 0) continue;
    // Shrink the transfer's reservation row (conditional — same rationale).
    const shrink = await queryRun(
      tx,
      sql`UPDATE internal_transfer_allocations SET qty = qty - ${take}, last_update_date = ${at}
          WHERE id = ${lot.itaId} AND qty >= ${take}`
    );
    if (shrink.changes === 0) {
      await queryRun(tx, sql`UPDATE inventory_lots SET total_qty = total_qty + ${take} WHERE id = ${lot.lotId}`);
      continue;
    }
    await recomputeLot(tx, lot.lotId);
    const itpId = newId();
    await queryRun(
      tx,
      sql`INSERT INTO internal_transfer_packages (id, transfer_item_id, transfer_order_id, source_type, source_id, qty,
                                                  date_code, lot_code, coo, cow, picking_package_id,
                                                  created_date, last_update_date)
          VALUES (${itpId}, ${item.id}, ${order.id}, 'inventory_lot', ${lot.lotId}, ${take},
                  ${lot.dateCode}, ${lot.lotCode}, ${lot.coo}, ${lot.cow}, NULL, ${at}, ${at})`
    );
    portions.push({
      sourceType: "inventory_lot",
      sourceId: lot.lotId,
      qty: take,
      dateCode: lot.dateCode,
      lotCode: lot.lotCode,
      coo: lot.coo,
      cow: lot.cow,
      inventoryLotId: lot.lotId,
      shelfCode: lot.shelfCode,
      boxId: lot.boxId,
      receivingInvoiceItemId: null,
      divertItpId: itpId,
    });
    left -= take;
  }
  if (hasLots && portions.length === 0) {
    // The item HAS lot reservations but none matched the scanned location or
    // label — the goods are not at the shelf the operator scanned.
    throw new HTTPException(409, { message: "no_stock_at_location" });
  }
  if (left > 0) {
    // Dock-sourced reservations (receiving batches — the transfer's Re-allocate
    // ranked in-hand dock stock): consume them like the normal receiving
    // branches — rii.picked_qty tracks the take, the portion is a receiving
    // source, the diverted itp row marks the finish exclusion.
    const recvRows = await queryAll<{
      itaId: string;
      itaQty: number;
      riiId: string | null;
      roId: string | null;
    }>(
      tx,
      sql`SELECT ita.id AS "itaId", ita.qty AS "itaQty",
                ita.receiving_invoice_item_id AS "riiId", ita.receiving_order_id AS "roId"
        FROM internal_transfer_allocations ita
        WHERE ita.transfer_item_id = ${internalTransferItemId} AND ita.qty > 0
          AND (ita.receiving_invoice_item_id IS NOT NULL OR ita.receiving_order_id IS NOT NULL)
        ORDER BY ita.created_date, ita.id`
    );
    for (const row of recvRows) {
      if (left <= 0) break;
      if (row.riiId) {
        // Line-level reservation (carton or the box-less in-hand line the
        // transfer's Re-allocate pooled).
        const rii = await queryGet<{
          id: string;
          ctnNo: string | null;
          dateCode: string | null;
          lotCode: string | null;
          coo: string | null;
          cow: string | null;
          remaining: number;
          roId: string | null;
        }>(
          tx,
          sql`SELECT rii.id, rii.ctn_no AS "ctnNo", rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
                    rii.coo, rii.cow,
                    (rii.received_qty - rii.picked_qty - rii.put_away_qty)::int AS "remaining",
                    ri.receiving_order_id AS "roId"
              FROM receiving_invoice_items rii
              JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
              WHERE rii.id = ${row.riiId}`
        );
        if (!rii) continue;
        const take = Math.min(row.itaQty, Math.max(0, rii.remaining), left);
        if (take <= 0) continue;
        await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty + ${take} WHERE id = ${rii.id}`);
        const shrink = await queryRun(
          tx,
          sql`UPDATE internal_transfer_allocations SET qty = qty - ${take}, last_update_date = ${at}
              WHERE id = ${row.itaId} AND qty >= ${take}`
        );
        if (shrink.changes === 0) {
          await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${take} WHERE id = ${rii.id}`);
          continue;
        }
        const itpId = newId();
        await queryRun(
          tx,
          sql`INSERT INTO internal_transfer_packages (id, transfer_item_id, transfer_order_id, source_type, source_id, qty,
                                                      date_code, lot_code, coo, cow, picking_package_id,
                                                      created_date, last_update_date)
              VALUES (${itpId}, ${item.id}, ${order.id}, 'receiving_invoice_item', ${rii.id}, ${take},
                      -- Enclave → canonical: the transfer side stores canonical
                      -- YYWW (its shelve/materialize writes inventory_lots with
                      -- this code); the picking package below keeps the raw
                      -- rii snapshot like every other dock-source pick (BUG-069).
                      ${toCanonicalDateCode(rii.dateCode, dateCodeFormat())}, ${rii.lotCode}, ${rii.coo}, ${rii.cow}, NULL, ${at}, ${at})`
        );
        portions.push({
          sourceType: rii.ctnNo ? "receiving_invoice_item" : "receiving_order",
          sourceId: rii.ctnNo ? rii.id : (rii.roId ?? rii.id),
          qty: take,
          // Enclave → canonical (same rule as consumeAllocationSource).
          dateCode: canonicalEnclaveDateCode(rii.dateCode, dateCodeFormat()),
          lotCode: rii.lotCode,
          coo: rii.coo,
          cow: rii.cow,
          inventoryLotId: null,
          shelfCode: null,
          boxId: rii.ctnNo,
          receivingInvoiceItemId: rii.id,
          divertItpId: itpId,
        });
        left -= take;
      } else if (row.roId) {
        // Order-level pool: distribute FIFO across the receiving order's
        // lines for the part (mirror of consumeAllocationSource's pool walk).
        const lines = await queryAll<{
          id: string;
          ctnNo: string | null;
          dateCode: string | null;
          lotCode: string | null;
          coo: string | null;
          cow: string | null;
          remaining: number;
        }>(
          tx,
          sql`SELECT rii.id, rii.ctn_no AS "ctnNo", rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
                    rii.coo, rii.cow,
                    (rii.received_qty - rii.picked_qty - rii.put_away_qty)::int AS "remaining"
              FROM receiving_invoice_items rii
              JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
              WHERE ri.receiving_order_id = ${row.roId}
                AND (rii.part_no = ${item.partNo} OR rii.wcl_item_no = ${item.partNo})
                AND (rii.received_qty - rii.picked_qty - rii.put_away_qty) > 0
              ORDER BY rii.date_code ASC NULLS LAST, rii.id`
        );
        let itaLeft = row.itaQty;
        for (const line of lines) {
          if (left <= 0 || itaLeft <= 0) break;
          const take = Math.min(itaLeft, line.remaining, left);
          if (take <= 0) continue;
          await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty + ${take} WHERE id = ${line.id}`);
          const shrink = await queryRun(
            tx,
            sql`UPDATE internal_transfer_allocations SET qty = qty - ${take}, last_update_date = ${at}
                WHERE id = ${row.itaId} AND qty >= ${take}`
          );
          if (shrink.changes === 0) {
            await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${take} WHERE id = ${line.id}`);
            break;
          }
          const itpId = newId();
          await queryRun(
            tx,
            sql`INSERT INTO internal_transfer_packages (id, transfer_item_id, transfer_order_id, source_type, source_id, qty,
                                                        date_code, lot_code, coo, cow, picking_package_id,
                                                        created_date, last_update_date)
                VALUES (${itpId}, ${item.id}, ${order.id}, 'receiving_invoice_item', ${line.id}, ${take},
                        -- Enclave → canonical (same as the line-level branch).
                        ${toCanonicalDateCode(line.dateCode, dateCodeFormat())}, ${line.lotCode}, ${line.coo}, ${line.cow}, NULL, ${at}, ${at})`
          );
          portions.push({
            sourceType: line.ctnNo ? "receiving_invoice_item" : "receiving_order",
            sourceId: line.ctnNo ? line.id : row.roId,
            qty: take,
            // Enclave → canonical (same rule as consumeAllocationSource).
            dateCode: canonicalEnclaveDateCode(line.dateCode, dateCodeFormat()),
            lotCode: line.lotCode,
            coo: line.coo,
            cow: line.cow,
            inventoryLotId: null,
            shelfCode: null,
            boxId: line.ctnNo,
            receivingInvoiceItemId: line.id,
            divertItpId: itpId,
          });
          left -= take;
          itaLeft -= take;
        }
      }
    }
  }
  if (left > 0) {
    // Adoption (2026-11-30): the transfer's own picking may already have
    // consumed the goods — its UNSHELVED, UNLINKED internal_transfer_packages
    // rows (picking_package_id IS NULL) are exactly the physical stock the
    // promise points at. Take them over instead of failing: the rows keep
    // their qty (net-zero for the transfer item), only picking_package_id
    // flips via the caller's divertItpId update; a partial take splits the
    // row so the remainder stays with the transfer's own pick. Reversal
    // needs no special case — the shared itp-reversal branches restore the
    // source + reservation exactly like a fresh divert's row.
    const adoptable = await queryAll<{
      id: string;
      sourceType: string;
      sourceId: string;
      qty: number;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
    }>(
      tx,
      sql`SELECT id, source_type AS "sourceType", source_id AS "sourceId", qty,
                date_code AS "dateCode", lot_code AS "lotCode", coo, cow
          FROM internal_transfer_packages
          WHERE transfer_item_id = ${internalTransferItemId}
            AND picking_package_id IS NULL AND shelf_code IS NULL AND qty > 0
          ORDER BY created_date, id`
    );
    for (const row of adoptable) {
      if (left <= 0) break;
      const take = Math.min(row.qty, left);
      if (take <= 0) continue;
      let itpId = row.id;
      if (take < row.qty) {
        // Split: shrink the original (guarded) and clone the taken part.
        const shrink = await queryRun(
          tx,
          sql`UPDATE internal_transfer_packages SET qty = qty - ${take}, last_update_date = ${at}
              WHERE id = ${row.id} AND picking_package_id IS NULL AND shelf_code IS NULL AND qty >= ${take}`
        );
        if (shrink.changes === 0) continue;
        itpId = newId();
        await queryRun(
          tx,
          sql`INSERT INTO internal_transfer_packages (id, transfer_item_id, transfer_order_id, source_type, source_id, qty,
                                                      date_code, lot_code, coo, cow, picking_package_id,
                                                      created_date, last_update_date)
              VALUES (${itpId}, ${item.id}, ${order.id}, ${row.sourceType}, ${row.sourceId}, ${take},
                      ${row.dateCode}, ${row.lotCode}, ${row.coo}, ${row.cow}, NULL, ${at}, ${at})`
        );
      }
      if (row.sourceType === "inventory_lot") {
        const lot = await queryGet<{
          shelfCode: string | null;
          boxId: string | null;
          dateCode: string | null;
          lotCode: string | null;
          coo: string | null;
          cow: string | null;
        }>(
          tx,
          sql`SELECT shelf_code AS "shelfCode", box_id AS "boxId", date_code AS "dateCode",
                    lot_code AS "lotCode", coo, cow FROM inventory_lots WHERE id = ${row.sourceId}`
        );
        portions.push({
          sourceType: "inventory_lot",
          sourceId: row.sourceId,
          qty: take,
          dateCode: lot?.dateCode ?? row.dateCode,
          lotCode: lot?.lotCode ?? row.lotCode,
          coo: lot?.coo ?? row.coo,
          cow: lot?.cow ?? row.cow,
          inventoryLotId: lot ? row.sourceId : null,
          shelfCode: lot?.shelfCode ?? null,
          boxId: lot?.boxId ?? null,
          receivingInvoiceItemId: null,
          divertItpId: itpId,
        });
      } else {
        const rii = await queryGet<{ id: string; ctnNo: string | null; roId: string | null }>(
          tx,
          sql`SELECT rii.id, rii.ctn_no AS "ctnNo", ri.receiving_order_id AS "roId"
              FROM receiving_invoice_items rii
              JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
              WHERE rii.id = ${row.sourceId}`
        );
        portions.push({
          sourceType: rii?.ctnNo ? "receiving_invoice_item" : "receiving_order",
          sourceId: rii?.ctnNo ? rii.id : (rii?.roId ?? row.sourceId),
          qty: take,
          dateCode: row.dateCode,
          lotCode: row.lotCode,
          coo: row.coo,
          cow: row.cow,
          inventoryLotId: null,
          shelfCode: null,
          boxId: rii?.ctnNo ?? null,
          receivingInvoiceItemId: rii?.id ?? row.sourceId,
          divertItpId: itpId,
        });
      }
      left -= take;
    }
  }
  if (left > 0) {
    if (!hasLots && portions.length === 0) {
      // Nothing divertable at all — the goods are still on the transfer; name
      // it so the operator can finish it.
      await throwTransferSourcePending(tx, internalTransferItemId);
    }
    // Partial coverage (desync — the transfer was re-allocated mid-flight).
    await throwTransferSourcePending(tx, internalTransferItemId);
  }
  // Packaged cap, checked over the final state (moved from the upfront check
  // above — see the NOTE there): the transfer item's package sum must never
  // exceed its qty. Throwing here rolls the whole tx back.
  const packaged = await queryGet<{ s: number }>(
    tx,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS s FROM internal_transfer_packages
        WHERE transfer_item_id = ${internalTransferItemId}`
  );
  if ((packaged?.s ?? 0) > item.qty) {
    throw new HTTPException(409, { message: "scan_qty_exceeds_required" });
  }

  if (order.status === "allocated") {
    await queryRun(tx, sql`UPDATE internal_transfer_orders SET status = 'picking', last_update_date = ${at} WHERE id = ${order.id}`);
    await logTransition(tx, {
      entityType: "internal_transfer_order",
      entityId: order.id,
      fromState: order.status,
      toState: "picking",
      actorId: input.actorId,
    });
  }
  await recomputeTransferItem(tx, item.id);
  return portions;
}

/** The scanned shelf/box equals the lot's location: every provided field must
 *  match (at least one is guaranteed present by the shelf_scan_required check). */
function scannedLocationMatches(
  input: { shelfCode?: string | null; boxId?: string | null },
  lot: { shelfCode: string | null; boxId: string | null }
): boolean {
  if (input.boxId && lot.boxId !== input.boxId) return false;
  if (input.shelfCode && lot.shelfCode !== input.shelfCode) return false;
  return true;
}

/**
 * require-any lot resolution (spec 2026-10-02-picking-shelf-scan-config-design.md):
 * inventory_lots rows for the picking item's part at the scanned shelf/box,
 * scoped to the item's effective source location (the order's org/sub-inventory
 * widened by share members — converted to the from_subinventory location for
 * transfer items, same as allocate.ts loadLotSources) and the flow config's
 * allowedOrgIds; the label's date code must not be newer than the lot's
 * (equal-or-earlier passes; unparseable scanned codes and lots without a date
 * code skip the check), and the label's lot code must match unless the lot's
 * synced lot_code is blank (unknown); oldest date_code wins (FIFO).
 * 409 no_stock_at_location when no candidate covers the scanned qty.
 */
async function resolveScannedShelfLot(
  tx: DbOrTx,
  item: { id: string; partNo: string },
  order: OrderState,
  input: ScanPickingItemInput
): Promise<SourceLine & { shelfCode: string | null; totalQty: number }> {
  // The scanned label's date code arrives in the label format; lots store
  // canonical YYWW — canonicalize before the match (spec
  // 2026-10-22-datecode-format-config-design.md). The scanned code must not
  // be NEWER than the lot's (equal-or-earlier is fine — the system date can
  // differ from the physical label); an unparseable scanned code or a lot
  // without a date code skips the check.
  const scannedDateCode = toCanonicalDateCode(input.dateCode, dateCodeFormat());
  const scannedDateComparable = scannedDateCode != null && dateCodeRank(scannedDateCode) != null;
  // Transfer items pick from the from_subinventory's org, not the order's
  // destination pair — same conversion the allocator applies.
  const scope = await resolveItemSourceScope(tx, item.id, order);
  const candidates = await queryAll<SourceLine & { shelfCode: string | null; totalQty: number }>(
    tx,
    sql`SELECT il.id, il.total_qty AS "totalQty", il.shelf_code AS "shelfCode", il.box_id AS "boxId",
               il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow
        FROM inventory_lots il
        WHERE (il.part_no = ${item.partNo} OR il.wcl_item_no = ${item.partNo}
               OR ${unwrappedPartCol(sql`il.part_no`)} = ${normalizePartNo(item.partNo)}
               OR ${unwrappedPartCol(sql`il.wcl_item_no`)} = ${normalizePartNo(item.partNo)})
          AND ${input.boxId ? sql`il.box_id = ${input.boxId}` : sql`il.shelf_code = ${input.shelfCode}`}
          AND (${scope.orgId}::int IS NULL OR il.org_id = ${scope.orgId})
          AND (${scope.subInventoryCode}::text IS NULL
               OR upper(il.sub_inventory_code) = upper(${scope.subInventoryCode})
               OR EXISTS (SELECT 1 FROM sub_inventory_share_members sm_d
                          JOIN sub_inventory_share_members sm_s ON sm_s.share_group = sm_d.share_group
                          WHERE sm_d.org_id = ${scope.orgId} AND upper(sm_d.code) = upper(${scope.subInventoryCode})
                            AND sm_s.org_id = il.org_id AND upper(sm_s.code) = upper(il.sub_inventory_code)))
          ${allowedOrgFilter(sql`il.org_id`)}
          AND (${!scannedDateComparable}::boolean OR il.date_code IS NULL OR il.date_code >= ${scannedDateCode ?? ""})
          -- A lot whose synced lot_code is blank is "unknown" — never rejects
          -- the label's lot code (upstream sync writes whitespace-only codes).
          AND (${input.lotCode ?? null}::text IS NULL OR il.lot_code IS NULL OR btrim(il.lot_code) = '' OR il.lot_code = ${input.lotCode ?? null})
          -- Same guard as allocate.ts: lots whose shelf is missing from
          -- shelves fail the FK on UPDATE, so never source from them.
          AND (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = il.shelf_code))
        ORDER BY il.date_code ASC NULLS LAST, il.id`
  );
  const lot = candidates.find((c) => c.totalQty >= input.qty);
  if (!lot) throw new HTTPException(409, { message: "no_stock_at_location" });
  return lot;
}

/**
 * Stock of a part at a shelf/box (GET /picking-shelf-stock) — the require-match
 * scan-time presence check: the scanned part must have stock on the pending
 * shelf before its label is accepted. Same part matching and org/sub-inventory
 * scoping as resolveScannedShelfLot, without the label batch-field match;
 * returns SUM(total_qty) over the matching lots (0 when none). Part matching
 * mirrors normalizePartNo (codecs.ts): whitespace-insensitive, and the
 * TE Connectivity "AMP(...)" / "TE-AMP(...)" wrapper is unwrapped on BOTH
 * sides — labels carry the bare PN while parts master rows are wrapped, so a
 * literal match would report 0 for wrapped parts.
 */
export async function getPickingShelfStock(
  db: AppDb,
  params: {
    partNo?: string;
    wclItemNo?: string;
    shelfCode?: string;
    boxId?: string;
    orgId?: number;
    subInventoryCode?: string;
    /** Picking order being scanned: when present, the org/sub-inventory scope
     *  is resolved server-side from the order + the matching item (transfer
     *  orders convert to the from_subinventory source location) instead of
     *  trusting the caller's pair. */
    orderId?: string;
  }
): Promise<{ qty: number }> {
  const partKeys = [params.partNo, params.wclItemNo].filter((v): v is string => !!v);
  if (partKeys.length === 0) throw new HTTPException(400, { message: "part_no_required" });
  if (!params.shelfCode && !params.boxId) throw new HTTPException(400, { message: "shelf_scan_required" });
  // Unwrapped copy of every key (bare PN for wrapped TE parts) — the SQL
  // unwraps the stored columns the same way before comparing.
  const unwrappedKeys = [...new Set(partKeys.map((k) => normalizePartNo(k)))];
  let orgId = params.orgId ?? null;
  let subInventoryCode = params.subInventoryCode ?? null;
  if (params.orderId) {
    // The scanned label's bare PN may differ from the item's WCL key — find
    // the order's item by any of its part keys, then use the same source
    // scope the allocator would (transfer-aware).
    const order = await queryGet<OrderState>(
      db,
      sql`SELECT id, status, org_id AS "orgId", sub_inventory_code AS "subInventoryCode"
          FROM picking_orders WHERE id = ${params.orderId}`
    );
    const item = order
      ? await queryGet<{ id: string }>(
          db,
          sql`SELECT pi.id FROM picking_items pi
                JOIN parts p ON p.wcl_item_no = pi.part_no
              WHERE pi.picking_order_id = ${order.id}
                AND (${inArray(sql`pi.part_no`, partKeys)}
                     OR ${inArray(sql`p.part_no`, partKeys)}
                     OR ${inArray(sql`p.wcl_item_no`, partKeys)}
                     OR ${inArray(unwrappedPartCol(sql`pi.part_no`), unwrappedKeys)}
                     OR ${inArray(unwrappedPartCol(sql`p.part_no`), unwrappedKeys)}
                     OR ${inArray(unwrappedPartCol(sql`p.wcl_item_no`), unwrappedKeys)})
              ORDER BY pi.created_date, pi.id
              LIMIT 1`
        )
      : null;
    if (order && item) {
      const scope = await resolveItemSourceScope(db, item.id, order);
      orgId = scope.orgId;
      subInventoryCode = scope.subInventoryCode;
    }
  }
  const row = await queryGet<{ qty: number }>(
    db,
    sql`SELECT COALESCE(SUM(il.total_qty), 0)::int AS "qty"
        FROM inventory_lots il
        WHERE (${inArray(sql`il.part_no`, partKeys)} OR ${inArray(sql`il.wcl_item_no`, partKeys)}
               OR ${inArray(unwrappedPartCol(sql`il.part_no`), unwrappedKeys)}
               OR ${inArray(unwrappedPartCol(sql`il.wcl_item_no`), unwrappedKeys)})
          AND ${params.boxId ? sql`il.box_id = ${params.boxId}` : sql`il.shelf_code = ${params.shelfCode}`}
          AND (${orgId}::int IS NULL OR il.org_id = ${orgId})
          AND (${subInventoryCode}::text IS NULL
               OR upper(il.sub_inventory_code) = upper(${subInventoryCode})
               OR EXISTS (SELECT 1 FROM sub_inventory_share_members sm_d
                          JOIN sub_inventory_share_members sm_s ON sm_s.share_group = sm_d.share_group
                          WHERE sm_d.org_id = ${orgId} AND upper(sm_d.code) = upper(${subInventoryCode})
                            AND sm_s.org_id = il.org_id AND upper(sm_s.code) = upper(il.sub_inventory_code)))
          ${allowedOrgFilter(sql`il.org_id`)}`
  );
  return { qty: row?.qty ?? 0 };
}

/**
 * Scan qty off an allocation into picking package(s). The allocation's source
 * is consumed per old `scanAllocation` semantics (lot total −qty / receiving
 * picked_qty +qty, allocation shrunk), the batch snapshot rides on the
 * package, and two PICK ledger rows are written per portion. Order-level
 * receiving allocations (new schema) distribute FIFO across the order's lines
 * for the part — one package per consumed portion, always unboxed (boxing
 * is a pack-stage activity since pack-at-verify 2026-11-20).
 */
/** Consume one allocation's source into package portions (shared by the
 *  item-bound scan and the order-level reel scan, 2026-11-19 aggregate
 *  scan-record spec). Deducts the source (lot total_qty / receiving
 *  picked_qty) and returns the portions; the caller reduces the allocation
 *  and inserts packages/ledger. Shelf-scan mode enforcement lives here so
 *  both paths behave identically. */
async function consumeAllocationSource(
  tx: DbOrTx,
  ctx: {
    alloc: AllocationRow;
    item: { id: string; partNo: string };
    order: OrderState;
    input: ScanPickingItemInput;
    qty: number;
    shelfScanMode: string;
  }
): Promise<{ portions: PackagePortion[] }> {
  const { alloc, item, order, input, qty, shelfScanMode } = ctx;
  const portions: PackagePortion[] = [];
  if (alloc.inventoryLotId) {
    let lot = await queryGet<SourceLine & { shelfCode: string | null; totalQty: number }>(
      tx,
      sql`SELECT id, total_qty AS "totalQty", shelf_code AS "shelfCode", box_id AS "boxId",
                 date_code AS "dateCode", lot_code AS "lotCode", coo, cow
          FROM inventory_lots WHERE id = ${alloc.inventoryLotId}`
    );
    if (!lot) throw new HTTPException(404, { message: "inventory_lot_not_found" });
    if (shelfScanMode !== "off" && !input.shelfCode && !input.boxId) {
      throw new HTTPException(409, { message: "shelf_scan_required" });
    }
    // Both require-* modes follow physical truth: when the scanned location
    // differs from the allocation lot's, deduct the scanned shelf's lot
    // (the require-match client pre-checks presence at scan time; the 409
    // here is the safety net).
    if (shelfScanMode !== "off" && !scannedLocationMatches(input, lot)) {
      lot = await resolveScannedShelfLot(tx, item, order, input);
    }
    if (lot.totalQty < qty) throw new HTTPException(409, { message: "insufficient_lot_qty" });
    // Conditional decrement: a concurrent scan on another order can drain the
    // same lot between the read above and this UPDATE (audit 2026-11-03 #2) —
    // 0 rows changed means the guard lost the race, never a negative lot.
    const lotUdp = await queryRun(
      tx,
      sql`UPDATE inventory_lots SET total_qty = total_qty - ${qty} WHERE id = ${lot.id} AND total_qty >= ${qty}`
    );
    if (lotUdp.changes === 0) throw new HTTPException(409, { message: "insufficient_lot_qty" });
    if (lot.boxId) await markShelfBoxStockChanged(tx, lot.boxId);
    portions.push({
      sourceType: "inventory_lot",
      sourceId: lot.id,
      qty,
      dateCode: lot.dateCode,
      lotCode: lot.lotCode,
      coo: lot.coo,
      cow: lot.cow,
      inventoryLotId: lot.id,
      shelfCode: lot.shelfCode,
      boxId: lot.boxId,
      receivingInvoiceItemId: null,
    });
  } else if (alloc.receivingInvoiceItemId) {
    const rii = await queryGet<SourceLine>(
      tx,
      sql`SELECT id, ctn_no AS "boxId", date_code AS "dateCode", lot_code AS "lotCode", coo, cow
          FROM receiving_invoice_items WHERE id = ${alloc.receivingInvoiceItemId}`
    );
    if (!rii) throw new HTTPException(404, { message: "receiving_invoice_item_not_found" });
    await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty + ${qty} WHERE id = ${rii.id}`);
    portions.push({
      sourceType: "receiving_invoice_item",
      sourceId: rii.id,
      qty,
      // Enclave → canonical: picking_packages.date_code is canonical YYWW
      // everywhere downstream (display chain, Excel, age ranking) — the raw
      // label snapshot (HK wwyy "5026") rendered flipped on the admin
      // picking records (2026-12-17 manual date-code report).
      dateCode: canonicalEnclaveDateCode(rii.dateCode, dateCodeFormat()),
      lotCode: rii.lotCode,
      coo: rii.coo,
      cow: rii.cow,
      inventoryLotId: null,
      shelfCode: null,
      boxId: rii.boxId,
      receivingInvoiceItemId: rii.id,
    });
  } else if (alloc.receivingOrderId) {
    // Order-level source (line without ctn_no): distribute FIFO across the
    // receiving order's lines for the part — the allocation row does not
    // record which line the engine pooled it from.
    const lines = await queryAll<SourceLine & { remaining: number }>(
      tx,
      sql`SELECT rii.id, rii.ctn_no AS "boxId", rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
                 rii.coo, rii.cow,
                 (rii.received_qty - rii.picked_qty - rii.put_away_qty)::int AS "remaining"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${alloc.receivingOrderId}
            AND (rii.part_no = ${item.partNo} OR rii.wcl_item_no = ${item.partNo})
            AND (rii.received_qty - rii.picked_qty - rii.put_away_qty) > 0
          ${orderLevelPoolOrdering(input)}`
    );
    let left = qty;
    for (const line of lines) {
      if (left <= 0) break;
      const take = Math.min(line.remaining, left);
      await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty + ${take} WHERE id = ${line.id}`);
      portions.push({
        sourceType: "receiving_order",
        sourceId: alloc.receivingOrderId,
        qty: take,
        // Enclave → canonical (same rule as the line-source branch above).
        dateCode: canonicalEnclaveDateCode(line.dateCode, dateCodeFormat()),
        lotCode: line.lotCode,
        coo: line.coo,
        cow: line.cow,
        inventoryLotId: null,
        shelfCode: null,
        boxId: line.boxId,
        receivingInvoiceItemId: line.id,
      });
      left -= take;
    }
    if (left > 0) throw new HTTPException(409, { message: "receiving_source_qty_not_available" });
  } else if (alloc.internalTransferItemId) {
    // Transfer promise, consumed DIRECTLY from the transfer's from-side lots
    // (spec 2026-11-23): the portion is a plain lot pick; the transfer's
    // counters (picked_qty via the diverted package row, ita reservation)
    // are updated inside. Dock-sourced promises still 409.
    portions.push(...(await divertTransferPromiseSource(tx, alloc.internalTransferItemId, { input, qty, shelfScanMode })));
  } else {
    throw new HTTPException(409, { message: "allocation_has_no_source" });
  }
  return { portions };
}

// ---------------------------------------------------------------------------
// Scan date-code targeting (spec
// 2026-12-03-picking-scan-datecode-targeting-design.md): the scanned label's
// date code drives consumption — 掃到咩就扣咩. One order line is often
// allocated across several date codes, the operator's scan order is not
// oldest-first, and the physical reel's code can be older than anything on
// record. Cases:
//   A. exact match → consume THAT allocation (any scan order);
//   C. scanned OLDER than the posted allocation's code → tolerate (FIFO,
//      owner 2026-12-23 policy — HK 01MA41PGC4Q20K92EZ0BEW62AS: allocated
//      5226, operator scans 4926): consume the posted allocation, but the
//      package + PICK ledger record the SCANNED code (system lot rows are
//      never rewritten); the supplier outdated-warning flow still flags it.
//      Presence of the code elsewhere in stock no longer matters — an older
//      physical reel is always released;
//   scanned newer than the target → 409 date_code_newer (now enforced
//      server-side too — aggregate mode previously had no date check at all);
//   B. rank unresolvable on either side (odd code, no comparable posted
//      code) → the legacy strict policy: the code exists in in-scope stock
//      but is not allocated to this order → 409 date_code_not_allocated
//      (admin re-allocates); exists nowhere → tolerate (the original
//      2026-10-14 Case C).
// ---------------------------------------------------------------------------

/** Enclave → canonical for a receiving-line date-code snapshot landing on a
 *  picking package / ledger row (2026-12-17 manual date-code report). The
 *  package columns are canonical YYWW everywhere downstream — the raw label
 *  snapshot (HK wwyy "5026") used to render flipped ("2650") on the admin
 *  picking records and the Excel. The swap is GUARDED: it only applies when
 *  the swapped reading is itself a plausible canonical week code — codes the
 *  demo seed (and any legacy row) already stores canonically-shaped are
 *  passed through, mirroring parseDateCode's "implausible = different
 *  convention, don't mis-convert" policy. Label scans/typed entries keep the
 *  blind toCanonicalDateCode (the posted value IS the label). */
function canonicalEnclaveDateCode(code: string | null, fmt: ReturnType<typeof dateCodeFormat>): string | null {
  if (fmt !== "wwyy" || code == null || !/^\d{4}$/.test(code)) return code;
  const swapped = swapDateCode(code)!;
  return isPlausibleCanonicalDateCode(swapped) ? swapped : code;
}

/** Both storage variants of a canonical code for matching receiving-enclave
 *  rows: they store the label format (wwyy → the pair-swapped code) or the
 *  canonical form under yyww. */
function scannedCodeVariants(scanned: string, fmt: ReturnType<typeof dateCodeFormat>): string[] {
  return fmt === "wwyy" ? [scanned, swapDateCode(scanned) ?? scanned] : [scanned];
}

/** Canonical source date code of an allocation: lot codes are stored
 *  canonical; receiving-enclave item codes arrive in the label format and are
 *  canonicalized. Null for dock pools and transfer promises (no single code). */
function allocationCanonicalCode(
  a: { lotDateCode?: string | null; riiDateCode?: string | null },
  fmt: ReturnType<typeof dateCodeFormat>
): string | null {
  if (a.lotDateCode != null) return a.lotDateCode;
  return a.riiDateCode != null ? toCanonicalDateCode(a.riiDateCode, fmt) : null;
}

/** Dock-pool consumption order with date-code targeting: lines carrying the
 *  scanned code (either storage variant) first, then the FIFO date order.
 *  No comparable scanned code → plain FIFO. */
function orderLevelPoolOrdering(input: ScanPickingItemInput): SQL {
  const fmt = dateCodeFormat();
  const scanned = toCanonicalDateCode(input.dateCode, fmt);
  if (!scanned || dateCodeRank(scanned) == null) {
    return sql`ORDER BY rii.date_code ASC NULLS LAST, rii.id`;
  }
  const variants = scannedCodeVariants(scanned, fmt);
  return sql`ORDER BY (CASE WHEN rii.date_code IN (${sql.join(
    variants.map((v) => sql`${v}`),
    sql`, `
  )}) THEN 0 ELSE 1 END), rii.date_code ASC NULLS LAST, rii.id`;
}

/** Case B guard: the scanned date code exists in in-scope stock OUTSIDE this
 *  order's allocations — the reel in the operator's hand belongs to another
 *  order or is unallocated, so only an admin re-allocate can proceed. Lot
 *  check: the item's source scope (org/sub-inventory + share members +
 *  allowedOrgIds), minus lots this order already holds an allocation on.
 *  Receiving check: invoice lines for the part carrying the code (either
 *  format variant) with remaining qty, minus the receiving orders this
 *  order's allocations already draw from. */
async function scannedCodeExistsOutsideOrder(
  tx: DbOrTx,
  ctx: {
    partNo: string;
    orderId: string;
    itemId?: string;
    order: OrderState;
    scanned: string;
    fmt: ReturnType<typeof dateCodeFormat>;
  }
): Promise<boolean> {
  const variants = scannedCodeVariants(ctx.scanned, ctx.fmt);
  const scope = ctx.itemId
    ? await resolveItemSourceScope(tx, ctx.itemId, ctx.order)
    : { orgId: ctx.order.orgId, subInventoryCode: ctx.order.subInventoryCode };
  const lotHits = await queryAll<{ id: string }>(
    tx,
    sql`SELECT il.id FROM inventory_lots il
        WHERE (il.part_no = ${ctx.partNo} OR il.wcl_item_no = ${ctx.partNo}
               OR ${unwrappedPartCol(sql`il.part_no`)} = ${normalizePartNo(ctx.partNo)}
               OR ${unwrappedPartCol(sql`il.wcl_item_no`)} = ${normalizePartNo(ctx.partNo)})
          AND il.date_code IN (${sql.join(variants.map((v) => sql`${v}`), sql`, `)})
          AND il.total_qty > 0
          AND (${scope.orgId}::int IS NULL OR il.org_id = ${scope.orgId})
          AND (${scope.subInventoryCode}::text IS NULL
               OR upper(il.sub_inventory_code) = upper(${scope.subInventoryCode})
               OR EXISTS (SELECT 1 FROM sub_inventory_share_members sm_d
                          JOIN sub_inventory_share_members sm_s ON sm_s.share_group = sm_d.share_group
                          WHERE sm_d.org_id = ${scope.orgId} AND upper(sm_d.code) = upper(${scope.subInventoryCode})
                            AND sm_s.org_id = il.org_id AND upper(sm_s.code) = upper(il.sub_inventory_code)))
          ${allowedOrgFilter(sql`il.org_id`)}
          AND NOT EXISTS (SELECT 1 FROM allocations ax
                          JOIN picking_items pix ON pix.id = ax.picking_item_id
                          WHERE ax.inventory_lot_id = il.id
                            AND pix.picking_order_id = ${ctx.orderId}
                            AND pix.status <> 'cancelled')
        LIMIT 1`
  );
  if (lotHits.length > 0) return true;
  // Receiving lines the order's allocations already draw from (rii sources or
  // dock pools) are "allocated to this order" — never a case-B hit.
  const coveredRos = await queryAll<{ roid: string | null }>(
    tx,
    sql`SELECT DISTINCT COALESCE(ri.receiving_order_id, a.receiving_order_id) AS "roid"
        FROM allocations a
        JOIN picking_items pix ON pix.id = a.picking_item_id
        LEFT JOIN receiving_invoice_items rx ON rx.id = a.receiving_invoice_item_id
        LEFT JOIN receiving_invoices ri ON ri.id = rx.receiving_invoice_id
        WHERE pix.picking_order_id = ${ctx.orderId} AND pix.status <> 'cancelled'
          AND (a.receiving_invoice_item_id IS NOT NULL OR a.receiving_order_id IS NOT NULL)`
  );
  const covered = new Set(coveredRos.map((r) => r.roid));
  const riiHits = await queryAll<{ id: string; roId: string | null }>(
    tx,
    sql`SELECT rii.id, ri.receiving_order_id AS "roId"
        FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE (rii.part_no = ${ctx.partNo} OR rii.wcl_item_no = ${ctx.partNo}
               OR ${unwrappedPartCol(sql`rii.part_no`)} = ${normalizePartNo(ctx.partNo)}
               OR ${unwrappedPartCol(sql`rii.wcl_item_no`)} = ${normalizePartNo(ctx.partNo)})
          AND rii.date_code IN (${sql.join(variants.map((v) => sql`${v}`), sql`, `)})
          AND (rii.received_qty - rii.picked_qty - rii.put_away_qty) > 0
          ${allowedOrgFilter(sql`ri.org_id`)}`
  );
  return riiHits.some((r) => !covered.has(r.roId));
}

/** Scanned batch fields as they land on a package row (shared normalization):
 *  empty strings → NULL, the date code canonicalized label-format → YYWW. */
function scannedPackageFields(input: ScanPickingItemInput, fmt: ReturnType<typeof dateCodeFormat>) {
  return {
    scannedDateCode: input.scannedDateCode?.trim() ? toCanonicalDateCode(input.scannedDateCode.trim(), fmt) : null,
    scannedLotCode: input.scannedLotCode?.trim() ? input.scannedLotCode : null,
    scannedCoo: input.scannedCoo?.trim() ? input.scannedCoo : null,
    scannedCow: input.scannedCow?.trim() ? input.scannedCow : null,
    scannedDrawingNo: input.scannedDrawingNo?.trim() ? input.scannedDrawingNo : null,
  };
}

/** Lot-date fallback for scanned_date_code (2026-12-15 SZ2612-0152 scan-truth
 *  fix): lot-decodable brands (KOA month counter + day, NCC/COPAL/NIDEC
 *  ymmdd — lotExactDate) carry the date INSIDE the lot code. When the scan
 *  decoded no explicit date (older PDA, client OCR fallback, decode miss)
 *  but the scanned lot landed, derive the canonical YYWW from it so the
 *  package's scanned_date_code holds the label's own date and the scan
 *  truth is consistent across the chain. The package date_code keeps the
 *  source-snapshot semantics — consumers (Excel) pick the scan truth. The
 *  outdated gate is NOT fed by this: checkPartScanOutdated keeps comparing
 *  the explicitly posted label date code (unchanged behavior). */
async function scannedFieldsWithLotDate(
  tx: DbOrTx,
  partNo: string,
  fields: ReturnType<typeof scannedPackageFields>
): Promise<ReturnType<typeof scannedPackageFields>> {
  if (fields.scannedDateCode || !fields.scannedLotCode) return fields;
  const brandRow = await queryGet<{ brand: string | null }>(
    tx,
    sql`SELECT MIN(brand) AS brand FROM parts WHERE wcl_item_no = ${partNo}`
  );
  if (!brandRow?.brand) return fields;
  const exact = lotExactDate(brandRow.brand, fields.scannedLotCode, await listDateCodePeriods(tx));
  if (!exact) return fields;
  const canonical = dateToDateCode(new Date(`${exact}T00:00:00Z`));
  return /^\d{4}$/.test(canonical) ? { ...fields, scannedDateCode: canonical } : fields;
}

export async function scanPickingItem(
  db: AppDb,
  pickingItemId: string,
  input: ScanPickingItemInput
): Promise<{ packageIds: string[]; outdatedWarning: OutdatedWarningInfo | null }> {
  const txResult = await db.transaction(async (tx) => {
    const item = await queryGet<{ id: string; pickingOrderId: string; partNo: string; qty: number; packagedQty: number }>(
      tx,
      sql`SELECT pi.id, pi.picking_order_id AS "pickingOrderId", pi.part_no AS "partNo", pi.qty,
            COALESCE((SELECT SUM(pp.qty)::int FROM picking_packages pp WHERE pp.picking_item_id = pi.id), 0) AS "packagedQty"
          FROM picking_items pi WHERE pi.id = ${pickingItemId}`
    );
    if (!item) throw new HTTPException(404, { message: "picking_item_not_found" });
    await assertActor(tx, input.actorId);
    let alloc = await queryGet<AllocationRow>(
      tx,
      sql`SELECT id, picking_item_id AS "pickingItemId", qty,
                 inventory_lot_id AS "inventoryLotId", receiving_invoice_item_id AS "receivingInvoiceItemId",
                 receiving_order_id AS "receivingOrderId",
                 internal_transfer_item_id AS "internalTransferItemId"
          FROM allocations WHERE id = ${input.allocationId}`
    );
    if (!alloc || alloc.pickingItemId !== item.id) {
      throw new HTTPException(404, { message: "allocation_not_found" });
    }
    if (!Number.isInteger(input.qty) || input.qty <= 0) {
      throw new HTTPException(400, { message: "qty_must_be_positive_integer" });
    }
    const order = await loadOrderForWrite(tx, item.pickingOrderId);
    assertOrderWritable(order);

    // Picking shelf-scan mode (spec 2026-10-02-picking-shelf-scan-config-design.md):
    // enforced on lot-sourced allocations below (receiving-area dock sources
    // have no shelf lot to scan).
    const shelfScanMode = pickingShelfScan();
    // A scanned shelf/box makes the LOCATION the physical truth — consumption
    // resolves to the scanned shelf's lot (which enforces label-not-newer per
    // candidate), so date-code targeting must not preempt it.
    const shelfScanActive = shelfScanMode !== "off" && !!(input.shelfCode || input.boxId);

    // Date-code targeting (spec 2026-12-03-picking-scan-datecode-targeting-design.md):
    // the scanned label's date code picks the allocation — exact match first
    // (any scan order), strict rejection when the code exists in stock
    // unallocated, scan-truth stamping when the physical reel is older than
    // anything on record.
    const fmt = dateCodeFormat();
    const scannedLabelDateCode = toCanonicalDateCode(input.dateCode, fmt);
    const scannedComparable =
      scannedLabelDateCode != null && dateCodeRank(scannedLabelDateCode) != null;
    let caseC = false;
    if (scannedComparable && scannedLabelDateCode && !shelfScanActive) {
      const itemAllocs = await queryAll<AllocationRow & { lotDateCode: string | null; riiDateCode: string | null }>(
        tx,
        sql`SELECT a.id, a.picking_item_id AS "pickingItemId", a.qty,
                   a.inventory_lot_id AS "inventoryLotId", a.receiving_invoice_item_id AS "receivingInvoiceItemId",
                   a.receiving_order_id AS "receivingOrderId",
                   a.internal_transfer_item_id AS "internalTransferItemId",
                   il.date_code AS "lotDateCode", rii.date_code AS "riiDateCode"
            FROM allocations a
            LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
            LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
            WHERE a.picking_item_id = ${item.id} AND a.qty > 0
            ORDER BY a.created_date, a.id`
      );
      const exact = itemAllocs.find((a) => allocationCanonicalCode(a, fmt) === scannedLabelDateCode);
      if (exact) {
        // Case A: retarget to the exact-match allocation when the posted one
        // differs (stale client posting FIFO-first) — same item, enough room.
        if (exact.id !== alloc.id && exact.qty >= input.qty) alloc = exact;
      } else {
        const postedAllocId = alloc.id;
        const postedCode = allocationCanonicalCode(
          itemAllocs.find((a) => a.id === postedAllocId) ?? {},
          fmt
        );
        // Rank comparison first (owner 2026-12-23 FIFO policy): scanned older
        // than the posted allocation's code → tolerate (Case C path) even
        // when the code exists elsewhere in stock; scanned newer → wrong reel.
        const postedRank = postedCode != null ? dateCodeRank(postedCode) : null;
        if (postedRank != null) {
          if (dateCodeRank(scannedLabelDateCode)! > postedRank) {
            throw new HTTPException(409, { message: "date_code_newer" });
          }
          caseC = true;
        } else {
          // Rank unresolvable on the posted side → legacy strict policy: the
          // code exists in in-scope stock outside this order.
          if (
            await scannedCodeExistsOutsideOrder(tx, {
              partNo: item.partNo,
              orderId: order.id,
              itemId: item.id,
              order,
              scanned: scannedLabelDateCode,
              fmt,
            })
          ) {
            throw new HTTPException(409, { message: "date_code_not_allocated" });
          }
          // Case C: exists nowhere (or no comparable target) — tolerated.
          caseC = true;
        }
      }
    }

    // allocations.qty is the remaining (scans shrink it), so this covers
    // "qty ≤ allocation.qty − already-packaged-from-that-allocation".
    if (input.qty > alloc.qty) throw new HTTPException(409, { message: "scanned_qty_exceeds_allocation" });
    if (item.packagedQty + input.qty > item.qty) {
      throw new HTTPException(409, { message: "scan_qty_exceeds_required" });
    }

    // Consume the source into package portions.
    const { portions } = await consumeAllocationSource(tx, {
      alloc,
      item,
      order,
      input,
      qty: input.qty,
      shelfScanMode,
    });

    await reduceAllocationForPortions(tx, alloc, input.qty, portions);

    // Package rows (batch snapshot = source attrs, explicit body fields win) +
    // two PICK ledger rows per portion (reserved −qty / on_hand −qty).
    // Scanned label batch fields arrive in the label format (the receiving
    // enclave); the date code is canonicalized to YYWW before it is stored on
    // packages, matched against canonical lots or age-ranked (spec
    // 2026-10-22-datecode-format-config-design.md).
    const at = now();
    const packageIds: string[] = [];
    const txnRows: (typeof inventoryTransactions.$inferInsert)[] = [];
    // Scan-truth fields are input-only — resolve once for all portions. The
    // lot-date fallback stamps the scanned_date_code when the label decoded
    // no explicit date but carried a decodable lot (KOA-type brands).
    const fields = await scannedFieldsWithLotDate(tx, item.partNo, scannedPackageFields(input, fmt));
    // Brand required_fields (spec 2026-12-17-brand-required-fields): resolved
    // once for the item's part key (HK rows carry wcl_item_no, VMI rows the
    // MPN — requiredFieldsForPart matches both). Empty setting = no gate.
    const requiredFields = await requiredFieldsForPart(tx, item.partNo);
    for (const p of portions) {
      const pid = newId();
      // Case C: the physical reel's code (the scanned one) is what shipped —
      // the package + ledger carry it while the consumed lot row is untouched.
      const dateCode =
        caseC && scannedLabelDateCode ? scannedLabelDateCode : (p.dateCode ?? scannedLabelDateCode);
      // `?? null` matters: the source attrs are nullable DB columns (null when
      // unset) and the scan body fields are optional (undefined when omitted —
      // the PDA adapter drops absent keys). `null ?? undefined` would pass
      // undefined into the sql template, which silently drops the chunk and
      // emits a malformed INSERT (empty VALUES slot → Postgres syntax error).
      const lotCode = p.lotCode ?? input.lotCode ?? null;
      const coo = p.coo ?? input.coo ?? null;
      const cow = p.cow ?? input.cow ?? null;
      // Brand required_fields (spec 2026-12-17-brand-required-fields): the
      // part's brand gates the portion — the four batch expressions above are
      // exactly what lands on the package row (source attrs ?? scan body), so
      // an empty effective value here means the package would carry an empty
      // required field. The throw rolls back the whole tx (the client queue's
      // pre-gate is the primary catch; this is the authority).
      if (requiredFields.length > 0) {
        const missing = missingRequiredFields(requiredFields, { dateCode, coo, cow, lotCode });
        if (missing.length > 0) {
          throw requiredFieldsConflict(missing);
        }
      }
      // Empty scanned fields normalize to NULL — the scanned_* columns mean
      // "the label carried this value" and NULL drives the verify/measuring
      // fallback to the stored source snapshot (legacy behavior). The scanned
      // date code is stored canonical (label format → YYWW at this boundary).
      const { scannedDateCode, scannedLotCode, scannedCoo, scannedCow, scannedDrawingNo } = fields;
      await queryRun(
        tx,
        sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty,
                                         receiving_invoice_item_id, date_code, lot_code, coo, cow, label_barcode,
                                         scanned_part_no, scanned_wcl_item_no, scanned_drawing_no,
                                         scanned_date_code, scanned_lot_code, scanned_coo, scanned_cow,
                                         created_date, last_update_date)
            VALUES (${pid}, ${item.id}, ${item.partNo}, ${item.pickingOrderId}, ${p.sourceType}, ${p.sourceId}, ${p.qty},
                    ${p.receivingInvoiceItemId},
                    ${dateCode}, ${lotCode}, ${coo}, ${cow}, ${input.barcode ?? null},
                    ${input.scannedPartNo ?? null}, ${input.scannedWclItemNo ?? null}, ${scannedDrawingNo},
                    ${scannedDateCode}, ${scannedLotCode},
                    ${scannedCoo}, ${scannedCow}, ${at}, ${at})`
      );
      // A diverted transfer-promise portion records the consuming package on
      // the transfer side (the reversal hook + finish exclusion marker).
      if (p.divertItpId) {
        await linkDivertedTransferPackage(tx, p.divertItpId, pid, at);
      }
      packageIds.push(pid);
      const base = {
        inventoryLotId: p.inventoryLotId,
        partNo: item.partNo,
        shelfCode: p.shelfCode,
        boxId: p.boxId,
        txnType: "PICK",
        dateCode,
        lotCode,
        coo,
        cow,
        referenceType: "picking_item",
        referenceId: item.id,
        receivingInvoiceItemId: p.receivingInvoiceItemId,
        actorId: input.actorId,
        txnReason: "pick",
        txnAt: at,
      };
      txnRows.push(
        { ...base, id: newId(), qtyType: "reserved", qtyDelta: -p.qty },
        { ...base, id: newId(), qtyType: "on_hand", qtyDelta: -p.qty }
      );
    }
    await tx.insert(inventoryTransactions).values(txnRows);

    // Outdated date-code check (spec 2026-10-07): the scan succeeds
    // regardless — a hit records the warning row in this tx (so a rolled-back
    // scan leaves no warning) and rides on the response for the PDA alert.
    // The label's own date code is checked; no date code on the scan = no
    // check. Limit key = the part's brand → brand_config (2026-12-16
    // migration from supplier_profiles).
    let outdatedWarning: OutdatedWarningInfo | null = null;
    const outdatedHit = await checkPartScanOutdated(tx, { partNo: item.partNo, dateCode: scannedLabelDateCode });
    if (outdatedHit) {
      outdatedWarning = await recordOutdatedWarning(tx, {
        orderKind: "picking",
        orderId: item.pickingOrderId,
        orderItemId: item.id,
        packageId: packageIds[0] ?? null,
        supplierCode: outdatedHit.supplierCode,
        wclItemNo: outdatedHit.wclItemNo,
        partNo: outdatedHit.partNo,
        dateCode: outdatedHit.dateCode,
        limitMonths: outdatedHit.limitMonths,
        qty: input.qty,
        scannedBy: input.actorId,
      });
    }

    if (order.status === "pending" || order.status === "allocated") {
      await queryRun(tx, sql`UPDATE picking_orders SET status = 'picking', last_update_date = ${at} WHERE id = ${order.id}`);
      await logTransition(tx, {
        entityType: "picking_order",
        entityId: order.id,
        fromState: order.status,
        toState: "picking",
        actorId: input.actorId,
      });
    }
    await logTransition(tx, {
      entityType: "picking_item",
      entityId: item.id,
      fromState: "picking",
      toState: "scanned",
      actorId: input.actorId,
      metadata: { qty: input.qty, allocation: alloc.id, partNo: item.partNo },
    });

    await recomputePickingItem(tx, item.id);
    return { packageIds, outdatedWarning };
  });
  // A diverted transfer promise can leave the transfer fully picked — auto-finish it (UAT 2026-11-28).
  await autoFinishFullyPickedTransferByPackages(db, txResult.packageIds, input.actorId);
  return txResult;
}

/** Order-level reel scan (2026-11-19 aggregate scan-record spec, scheme 1):
 *  one scan = ONE picking_packages row regardless of line-item boundaries.
 *  Guards are per part, not per line:
 *  1. the scanned identity (partNo / wclItemNo / drawingNo / scanned_* keys,
 *     normalizePartNo'd) must match one of the order's open lines;
 *  2. room check — total already scanned for that part on the order
 *     (item-bound + unbound packages) + this scan's qty ≤ the order's total
 *     demand for that part → 409 `no_room_for_part` otherwise.
 *  The package row carries picking_item_id = NULL + picking_part_no set;
 *  item fulfillment is derived FIFO from these rows at read/finish time.
 *  Source consumption reuses the item-bound machinery (allocations FIFO,
 *  ledger rows per consumed allocation's item). */
export interface ScanPickingOrderReelInput extends ScanPickingItemInput {
  /** Decoded label identity — any of partNo/wclItemNo/drawingNo/scanned_*. */
  partNo?: string | null;
  wclItemNo?: string | null;
  drawingNo?: string | null;
  /** Scanned carton barcode (2026-11-23): when present, consume THIS carton's
   *  allocations (receiving_invoice_items.ctn_no) exactly instead of FIFO —
   *  the physical carton identity drives consumption, so planned allocations
   *  stay in sync with what the operator actually scanned. FIFO remains the
   *  fallback for part-label scans and legacy clients. */
  ctnNo?: string | null;
}

export async function scanPickingOrderReel(
  db: AppDb,
  orderId: string,
  input: ScanPickingOrderReelInput
): Promise<{ packageIds: string[]; partNo: string; outdatedWarning: OutdatedWarningInfo | null }> {
  const txResult = await db.transaction(async (tx) => {
    await assertActor(tx, input.actorId);
    const order = await loadOrderForWrite(tx, orderId);
    assertOrderWritable(order);
    if (!Number.isInteger(input.qty) || input.qty <= 0) {
      throw new HTTPException(400, { message: "qty_must_be_positive_integer" });
    }

    // 1. Identity → the order's open lines of that part (normalizePartNo on
    // both sides; NCC drawing codes never match directly — the decoded
    // wclItemNo from the backend resolver does).
    const keys = [...new Set(
      [input.partNo, input.wclItemNo, input.scannedPartNo, input.scannedWclItemNo, input.drawingNo]
        .filter((k): k is string => !!k?.trim())
        .map((k) => normalizePartNo(k))
    )];
    if (keys.length === 0) throw new HTTPException(400, { message: "part_identity_required" });
    const items = await queryAll<{ id: string; partNo: string; qty: number; boundQty: number }>(
      tx,
      sql`SELECT pi.id, pi.part_no AS "partNo", pi.qty,
                COALESCE((SELECT SUM(pp.qty)::int FROM picking_packages pp WHERE pp.picking_item_id = pi.id), 0) AS "boundQty"
          FROM picking_items pi
          WHERE pi.picking_order_id = ${orderId} AND pi.status <> 'cancelled'`
    );
    // NCC drawing-code fallback: NCC labels carry the numeric drawing code
    // as itemId (never a part/wcl key), and the row's scanned_part_no may be
    // that drawing code — resolve it through wcl_part_drawno before giving
    // up (same authority as the decode's brand resolver).
    if (!items.some((it) => keys.includes(normalizePartNo(it.partNo)))) {
      const drawnoKeys = [input.scannedPartNo, input.partNo]
        .filter((k): k is string => !!k?.trim())
        .map((k) => k.trim());
      if (drawnoKeys.length > 0) {
        const drawRows = await queryAll<{ wclPartNo: string }>(
          tx,
          sql`SELECT DISTINCT wcl_part_no AS "wclPartNo" FROM wcl_part_drawno WHERE drawno IN (${sql.join(drawnoKeys.map((k) => sql`${k}`), sql`, `)})`
        );
        for (const d of drawRows) keys.push(normalizePartNo(d.wclPartNo));
      }
    }
    const matched = items.filter((it) => keys.includes(normalizePartNo(it.partNo)));
    if (matched.length === 0) throw new HTTPException(404, { message: "reel_part_not_on_order" });

    const partNo = matched[0].partNo;
    const partNorm = normalizePartNo(partNo);
    const partItems = items.filter((it) => normalizePartNo(it.partNo) === partNorm);

    // Duplicate reel guard (2026-11-19): the same physical label must not
    // commit twice on one order — a QR re-scan double-counts the reel. The
    // client queue de-dupes per session, but a page reload resets it, so the
    // backend is the authority. Undo (remove-scan) deletes the row, so a
    // legitimate re-scan after an undo passes. Scoped PER PART (2026-11-23):
    // one carton barcode can legitimately queue several parts of the order
    // (a carton holding multiple allocated parts commits one reel scan per
    // part with the same barcode) — only a re-scan of the SAME part on the
    // same barcode is a double-count.
    // Reel-identity guard (2026-12 KOA fix): the unique label identity is
    // part + lot + serial + qty (buildReelIdentity) — the same physical reel
    // scanned through DIFFERENT symbologies (QR vs Code128) or noisy raws
    // yields different raw strings but the same identity, which the
    // whole-raw guard below cannot catch. Only a full decoded identity
    // participates (missing serial/lot → NULL → this guard is skipped and
    // the legacy raw guard alone decides). The identity carries the SCAN's
    // qty (not the per-portion qty) and is scoped per order + part (the part
    // is inside the identity). Undo (remove-scan) deletes the rows, so a
    // legitimate re-scan after an undo passes.
    const reelIdentity = buildReelIdentity({
      partNo,
      lotCode: input.lotCode,
      // Lot fallback (2026-12): labels that decode no lot code (KOA and
      // similar) stand in the scanned date code — the PDA side mirrors it
      // (apps/pda/utils/reelIdentity.ts), so both guards agree.
      dateCode: input.dateCode,
      serialNo: input.serialNo,
      qty: input.qty,
    });
    if (reelIdentity) {
      const dupIdentity = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM picking_packages
            WHERE picking_order_id = ${orderId} AND reel_identity = ${reelIdentity} LIMIT 1`
      );
      if (dupIdentity) {
        throw new HTTPException(409, {
          res: new Response(JSON.stringify({ error: "duplicate_reel_scan", barcode: input.barcode?.trim() ?? null }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
        });
      }
    }
    // Owner rule (2026-12-13): the raw barcode key applies ONLY when the
    // scan decoded a serial — serial-less labels (OKAYA) share byte-
    // identical raws across different reels of the same part/lot/qty; the
    // per-part room check below is the protection. A carton barcode still
    // queues per-part rows with no serial — equally exempt.
    if (input.barcode?.trim() && input.serialNo?.trim()) {
      const dup = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM picking_packages
            WHERE picking_order_id = ${orderId} AND label_barcode = ${input.barcode.trim()}
              AND picking_part_no = ${partNo} LIMIT 1`
      );
      if (dup) {
        throw new HTTPException(409, {
          res: new Response(JSON.stringify({ error: "duplicate_reel_scan", barcode: input.barcode.trim() }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
        });
      }
    }

    // 2. Per-part room check: demand − (bound + unbound packages) ≥ qty.
    const unboundRow = await queryGet<{ qty: number }>(
      tx,
      sql`SELECT COALESCE(SUM(qty), 0)::int AS qty FROM picking_packages
          WHERE picking_order_id = ${orderId} AND picking_item_id IS NULL
            AND picking_part_no = ${partNo}`
    );
    const demand = partItems.reduce((s, it) => s + it.qty, 0);
    const scannedTotal = partItems.reduce((s, it) => s + it.boundQty, 0) + (unboundRow?.qty ?? 0);
    const remainingRoom = demand - scannedTotal;
    if (input.qty > remainingRoom) {
      throw new HTTPException(409, {
        res: new Response(JSON.stringify({ error: "no_room_for_part", remaining: remainingRoom }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      });
    }

    // 3. Consume the part's allocations FIFO (priority = creation order).
    // A carton scan (input.ctnNo) consumes THAT carton's allocations first —
    // strictly, with a dedicated 409 when they cannot cover the scan, so a
    // full physical carton never bleeds into another carton's allocation
    // (the FIFO drift that desynced planned chips from physical cartons).
    const fmt = dateCodeFormat();
    const scannedLabelDateCode = toCanonicalDateCode(input.dateCode, fmt);
    const scannedComparable =
      scannedLabelDateCode != null && dateCodeRank(scannedLabelDateCode) != null;
    let allocs = await queryAll<AllocationRow & { ctnNo: string | null; lotDateCode: string | null; riiDateCode: string | null; lotShelfCode: string | null; lotBoxId: string | null }>(
      tx,
      sql`SELECT a.id, a.picking_item_id AS "pickingItemId", a.qty,
                a.inventory_lot_id AS "inventoryLotId", a.receiving_invoice_item_id AS "receivingInvoiceItemId",
                a.receiving_order_id AS "receivingOrderId",
                a.internal_transfer_item_id AS "internalTransferItemId",
                rii.ctn_no AS "ctnNo",
                il.date_code AS "lotDateCode", rii.date_code AS "riiDateCode",
                il.shelf_code AS "lotShelfCode", il.box_id AS "lotBoxId"
          FROM allocations a
          JOIN picking_items pi ON pi.id = a.picking_item_id
          LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
          LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
          WHERE pi.picking_order_id = ${orderId}
            AND (pi.part_no = ${partNo} OR ${unwrappedPartCol(sql`pi.part_no`)} = ${partNorm})
            AND a.qty > 0
          ORDER BY a.created_date, a.id`
    );
    const shelfScanMode = pickingShelfScan();
    const shelfScanActive = shelfScanMode !== "off" && !!(input.shelfCode || input.boxId);
    // Shelf-scan physical truth (HK 2026-12-18 fix): a scanned shelf/box means
    // the operator is physically picking from THAT location, so the FIFO walk
    // may only consume lot-pinned allocations that live there. Without this
    // scope, scanning shelf B consumed shelf A's earlier-created allocation,
    // and reduceAllocationForPortions → bumpAllocation moved its qty onto the
    // same item's shelf-B allocation — zeroing an un-scanned shelf's
    // (admin-pinned, often manual) allocation and leaving that shelf's stock
    // unallocated and unscannable. Dock/promise sources carry no lot pin and
    // unpinned lots (shelf/box unknown) keep the legacy move-along behavior.
    if (shelfScanActive) {
      allocs = allocs.filter((a) =>
        a.inventoryLotId == null ||
        (a.lotShelfCode == null && a.lotBoxId == null) ||
        scannedLocationMatches(input, { shelfCode: a.lotShelfCode, boxId: a.lotBoxId })
      );
    }
    let caseC = false;
    const ctnWanted = input.ctnNo?.trim() || null;
    if (ctnWanted) {
      const ctnAllocs = allocs.filter((a) => a.ctnNo === ctnWanted);
      const ctnTotal = ctnAllocs.reduce((s, a) => s + a.qty, 0);
      if (ctnAllocs.length === 0) {
        throw new HTTPException(409, {
          res: new Response(JSON.stringify({ error: "carton_not_allocated", ctnNo: ctnWanted }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
        });
      }
      if (ctnTotal < input.qty) {
        throw new HTTPException(409, {
          res: new Response(JSON.stringify({ error: "carton_allocation_insufficient", ctnNo: ctnWanted, remaining: ctnTotal }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
        });
      }
      allocs.sort((a, b) => (a.ctnNo === ctnWanted ? 0 : 1) - (b.ctnNo === ctnWanted ? 0 : 1));
    } else if (scannedComparable && scannedLabelDateCode && !shelfScanActive) {
      const codeOf = (a: (typeof allocs)[number]) => allocationCanonicalCode(a, fmt);
      if (allocs.some((a) => codeOf(a) === scannedLabelDateCode)) {
        // Case A: exact-match allocations first (stable — Array#sort keeps the
        // created_date order within each group), then FIFO. Carton scans keep
        // their stricter ctnNo ordering above.
        const isExact = (a: (typeof allocs)[number]) => (codeOf(a) === scannedLabelDateCode ? 0 : 1);
        allocs.sort((a, b) => isExact(a) - isExact(b));
      } else {
        // Rank comparison first (owner 2026-12-23 FIFO policy): scanned older
        // than the earliest allocated code → tolerate (Case C path) even when
        // the code exists elsewhere in stock; scanned newer → wrong reel.
        const earliestCode = allocs.map(codeOf).find((c): c is string => c != null);
        const earliestRank = earliestCode != null ? dateCodeRank(earliestCode) : null;
        if (earliestRank != null) {
          if (dateCodeRank(scannedLabelDateCode)! > earliestRank) {
            throw new HTTPException(409, { message: "date_code_newer" });
          }
          caseC = true;
        } else {
          // Rank unresolvable → legacy strict policy: the code exists in
          // in-scope stock outside this order.
          if (
            await scannedCodeExistsOutsideOrder(tx, {
              partNo,
              orderId,
              order,
              scanned: scannedLabelDateCode,
              fmt,
            })
          ) {
            throw new HTTPException(409, { message: "date_code_not_allocated" });
          }
          // Case C: exists nowhere (or nothing comparable) — tolerated.
          caseC = true;
        }
      }
    }
    const portions: PackagePortion[] = [];
    const consumedItemIds: string[] = [];
    // Transfer promises are not physically consumable before the transfer
    // finishes (the finish materializes the lots and the re-allocate swaps
    // the promise for them) — skip them so older promise rows never block
    // scans that real lot/receiving sources can satisfy.
    let skippedTransferItemId: string | null = null;
    let left = input.qty;
    for (const alloc of allocs) {
      if (left <= 0) break;
      if (alloc.internalTransferItemId) {
        // Direct pick (spec 2026-11-23): try to consume the promise from the
        // transfer's from-side lots. A dock-sourced promise (or one whose lots
        // matched nothing) throws transfer_source_pending BEFORE any write —
        // record it and let later sources cover the scan.
        const take = Math.min(alloc.qty, left);
        const allocItem = partItems.find((it) => it.id === alloc.pickingItemId);
        if (!allocItem) continue;
        try {
          const { portions: p } = await consumeAllocationSource(tx, {
            alloc,
            item: allocItem,
            order,
            input,
            qty: take,
            shelfScanMode,
          });
          await reduceAllocationForPortions(tx, alloc, take, p);
          portions.push(...p);
          consumedItemIds.push(allocItem.id);
          left -= take;
        } catch (e) {
          if (
            e instanceof HTTPException &&
            e.status === 409 &&
            (e.message === "transfer_source_pending" || e.message === "no_stock_at_location")
          ) {
            skippedTransferItemId ??= alloc.internalTransferItemId;
            continue;
          }
          throw e;
        }
        continue;
      }
      const take = Math.min(alloc.qty, left);
      const allocItem = partItems.find((it) => it.id === alloc.pickingItemId);
      if (!allocItem) continue;
      const { portions: p } = await consumeAllocationSource(tx, {
        alloc,
        item: allocItem,
        order,
        input,
        qty: take,
        shelfScanMode,
      });
      await reduceAllocationForPortions(tx, alloc, take, p);
      portions.push(...p);
      consumedItemIds.push(allocItem.id);
      left -= take;
    }
    if (left > 0) {
      // The remaining room is covered only by transfer promises → the stock
      // is still on the transfer; name it so the operator can finish it.
      if (skippedTransferItemId) {
        await throwTransferSourcePending(tx, skippedTransferItemId);
      }
      // Part-level room exists but the allocations cannot cover it — the
      // admin must re-allocate (manual-only recompute policy).
      throw new HTTPException(409, {
        res: new Response(JSON.stringify({ error: "reel_no_allocation_for_part", remaining: left }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      });
    }

    // 5. ONE package row PER PORTION — the physical scan, unbound to any line
    // item. A reel scan spanning several FIFO allocations (e.g. an 8000-pcs
    // carton over a 5000 + 3000 allocation split) used to insert only the
    // first portion's package: undoing it gave back less than the scan
    // consumed, leaking phantom picked_qty on the receiving lines (the
    // 2026-11-23 HK2611-0417 carton shortage). Per-portion rows keep the
    // reversal exact (each row records its receiving_invoice_item_id).
    // Diverted transfer portions (spec 2026-11-23) keep their own rows with
    // the exact internal_transfer_packages link.
    const at = now();
    const fields = await scannedFieldsWithLotDate(tx, partNo, scannedPackageFields(input, fmt));
    // Brand required_fields (spec 2026-12-17-brand-required-fields): the
    // part's brand gates the scan — package fields are
    // source attrs ?? scan body, judged per portion below (empty = the
    // package would carry an empty required field). The throw rolls back the
    // whole tx; the client queue's pre-gate is the primary catch.
    const requiredFields = await requiredFieldsForPart(tx, partNo);
    const packageIds: string[] = [];
    // Case C: the physical reel's code (the scanned one) is what shipped —
    // the package + ledger carry it while the consumed lot row is untouched.
    const portionDateCode = (p: PackagePortion) =>
      caseC && scannedLabelDateCode ? scannedLabelDateCode : (p.dateCode ?? scannedLabelDateCode);
    for (const p of portions) {
      const pid = newId();
      const dateCode = portionDateCode(p);
      const lotCode = p.lotCode ?? input.lotCode ?? null;
      const coo = p.coo ?? input.coo ?? null;
      const cow = p.cow ?? input.cow ?? null;
      if (requiredFields.length > 0) {
        const missing = missingRequiredFields(requiredFields, { dateCode, coo, cow, lotCode });
        if (missing.length > 0) {
          throw requiredFieldsConflict(missing);
        }
      }
      packageIds.push(pid);
      await queryRun(
        tx,
        sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty,
                                         receiving_invoice_item_id, date_code, lot_code, coo, cow, label_barcode,
                                         scanned_part_no, scanned_wcl_item_no, scanned_drawing_no,
                                         scanned_date_code, scanned_lot_code, scanned_coo, scanned_cow,
                                         reel_identity, created_date, last_update_date)
            VALUES (${pid}, NULL, ${partNo}, ${orderId}, ${p.sourceType}, ${p.sourceId}, ${p.qty},
                    ${p.receivingInvoiceItemId},
                    ${dateCode}, ${lotCode}, ${coo}, ${cow}, ${input.barcode ?? null},
                    ${input.scannedPartNo ?? null}, ${input.scannedWclItemNo ?? null}, ${fields.scannedDrawingNo},
                    ${fields.scannedDateCode}, ${fields.scannedLotCode}, ${fields.scannedCoo}, ${fields.scannedCow},
                    ${reelIdentity}, ${at}, ${at})`
      );
      if (p.divertItpId) {
        await linkDivertedTransferPackage(tx, p.divertItpId, pid, at);
      }
    }

    // 6. Ledger per portion, referenced to the consumed allocation's item so
    // per-item reporting keeps working.
    const txnRows: (typeof inventoryTransactions.$inferInsert)[] = [];
    for (const p of portions) {
      const base = {
        inventoryLotId: p.inventoryLotId,
        partNo,
        shelfCode: p.shelfCode,
        boxId: p.boxId,
        txnType: "PICK",
        dateCode: portionDateCode(p),
        lotCode: p.lotCode ?? input.lotCode ?? null,
        coo: p.coo ?? input.coo ?? null,
        cow: p.cow ?? input.cow ?? null,
        referenceType: "picking_item",
        referenceId: consumedItemIds[0] ?? null,
        receivingInvoiceItemId: p.receivingInvoiceItemId,
        actorId: input.actorId,
        txnReason: "pick",
        txnAt: at,
      };
      txnRows.push(
        { ...base, id: newId(), qtyType: "reserved", qtyDelta: -p.qty },
        { ...base, id: newId(), qtyType: "on_hand", qtyDelta: -p.qty }
      );
    }
    await tx.insert(inventoryTransactions).values(txnRows);

    // 7. Outdated date-code check — same policy as the item-bound scan
    // (limit key = the part's brand → brand_config).
    let outdatedWarning: OutdatedWarningInfo | null = null;
    const outdatedHit = await checkPartScanOutdated(tx, { partNo, dateCode: scannedLabelDateCode });
    if (outdatedHit) {
      outdatedWarning = await recordOutdatedWarning(tx, {
        orderKind: "picking",
        orderId,
        orderItemId: matched[0].id,
        packageId: packageIds[0] ?? null,
        supplierCode: outdatedHit.supplierCode,
        wclItemNo: outdatedHit.wclItemNo,
        partNo: outdatedHit.partNo,
        dateCode: outdatedHit.dateCode,
        limitMonths: outdatedHit.limitMonths,
        qty: input.qty,
        scannedBy: input.actorId,
      });
    }

    if (order.status === "pending" || order.status === "allocated") {
      await queryRun(tx, sql`UPDATE picking_orders SET status = 'picking', last_update_date = ${at} WHERE id = ${order.id}`);
      await logTransition(tx, {
        entityType: "picking_order",
        entityId: orderId,
        fromState: order.status,
        toState: "picking",
        actorId: input.actorId,
      });
    }
    // Order-level scan transition (aggregate metadata; the package row is the
    // per-item truth, no per-item transition spam).
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: orderId,
      fromState: "picking",
      toState: "scanned_reel",
      actorId: input.actorId,
      metadata: { qty: input.qty, partNo, package: packageIds[0] ?? null },
    });
    // Recompute each consumed item (picked_qty/allocated_qty bookkeeping only
    // counts item-bound packages — unbound rows are the aggregate record).
    for (const itemId of new Set(consumedItemIds)) {
      await recomputePickingItem(tx, itemId);
    }
    return { packageIds, partNo, outdatedWarning };
  });
  // A diverted transfer promise can leave the transfer fully picked — auto-finish it (UAT 2026-11-28).
  await autoFinishFullyPickedTransferByPackages(db, txResult.packageIds, input.actorId);
  return txResult;
}

/** Reverse one scanned package: restore the source quantities + allocation
 * shrink + reverse ledger rows (spec 2026-07-25 scan-truth audit design). */
async function reverseScannedPackageTx(
  tx: DbOrTx,
  pkg: {
    id: string;
    pickingItemId: string | null;
    pickingOrderId: string;
    partNo: string;
    sourceType: string;
    sourceId: string;
    receivingInvoiceItemId: string | null;
    qty: number;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
  },
  actorId: string,
  txnReason: string,
  opts: { allowMissingSource?: boolean } = {}
): Promise<string | null> {
  const at = now();
  // Unbound aggregate rows (order-level reel scans) belong to no single line:
  // the reversal (allocation bump + ledger reference + item recompute) falls
  // back to the part's first open line on the order.
  let effectiveItemId: string | null = pkg.pickingItemId;
  if (!effectiveItemId) {
    const fallback = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM picking_items
          WHERE picking_order_id = ${pkg.pickingOrderId} AND part_no = ${pkg.partNo} AND status <> 'cancelled'
          ORDER BY created_date, id LIMIT 1`
    );
    effectiveItemId = fallback?.id ?? null;
  }
  const txnRows: (typeof inventoryTransactions.$inferInsert)[] = [];
  const base = {
    partNo: pkg.partNo,
    txnType: "PICK",
    dateCode: pkg.dateCode,
    lotCode: pkg.lotCode,
    coo: pkg.coo,
    cow: pkg.cow,
    referenceType: "picking_item",
    referenceId: effectiveItemId,
    actorId,
    txnReason,
    txnAt: at,
  };

  // Diverted transfer portions (spec 2026-11-23): restore the transfer side
  // exactly per linked internal_transfer_packages row, regardless of the
  // package's own source kind — the reservation row + item counters go back
  // and the PROMISE allocation is bumped instead of a plain source allocation
  // (the goods return to the transfer's pending pick). Each branch below then
  // only reverses the non-diverted residual.
  const diverted = await queryAll<{ id: string; transferItemId: string; transferOrderId: string; sourceType: string; sourceId: string; qty: number }>(
    tx,
    sql`SELECT itp.id, itp.transfer_item_id AS "transferItemId", itp.transfer_order_id AS "transferOrderId",
               itp.source_type AS "sourceType", itp.source_id AS "sourceId", itp.qty
        FROM internal_transfer_packages itp WHERE itp.picking_package_id = ${pkg.id}`
  );
  // Restore the transfer under the same order mutex used by its own PDA and
  // batch writers. Deterministic order avoids deadlocks on multi-order rows.
  for (const transferOrderId of [...new Set(diverted.map((d) => d.transferOrderId))].sort()) {
    await lockInternalTransferOrderRow(tx, transferOrderId);
  }
  let divertedQty = 0;
  for (const d of diverted) {
    if (d.sourceType === "inventory_lot") {
      const dLot = await queryGet<{ shelfCode: string | null; boxId: string | null }>(
        tx,
        sql`SELECT shelf_code AS "shelfCode", box_id AS "boxId" FROM inventory_lots WHERE id = ${d.sourceId}`
      );
      // Daily inventory resets wipe inventory_lots — the diverted portion's lot
      // id can be stale (allowMissingSource = admin order reset skips the
      // restore; the strict remove path fails fast instead of FK-crashing).
      if (!dLot && !opts.allowMissingSource) throw new HTTPException(404, { message: "inventory_lot_not_found" });
      if (dLot) {
        await queryRun(tx, sql`UPDATE inventory_lots SET total_qty = total_qty + ${d.qty} WHERE id = ${d.sourceId}`);
        const ita = await queryGet<{ id: string }>(
          tx,
          sql`SELECT id FROM internal_transfer_allocations
              WHERE transfer_item_id = ${d.transferItemId} AND inventory_lot_id = ${d.sourceId} LIMIT 1`
        );
        if (ita) {
          await queryRun(tx, sql`UPDATE internal_transfer_allocations SET qty = qty + ${d.qty}, last_update_date = ${at} WHERE id = ${ita.id}`);
        } else {
          await queryRun(
            tx,
            sql`INSERT INTO internal_transfer_allocations (id, transfer_item_id, inventory_lot_id, qty, created_date, last_update_date)
                VALUES (${newId()}, ${d.transferItemId}, ${d.sourceId}, ${d.qty}, ${at}, ${at})`
          );
        }
        await recomputeLot(tx, d.sourceId);
        if (dLot.boxId) await markShelfBoxStockChanged(tx, dLot.boxId);
        txnRows.push(
          { ...base, id: newId(), inventoryLotId: d.sourceId, shelfCode: dLot.shelfCode, boxId: dLot.boxId, receivingInvoiceItemId: null, qtyType: "reserved", qtyDelta: d.qty },
          { ...base, id: newId(), inventoryLotId: d.sourceId, shelfCode: dLot.shelfCode, boxId: dLot.boxId, receivingInvoiceItemId: null, qtyType: "on_hand", qtyDelta: d.qty }
        );
      }
    } else {
      // Receiving line: picked_qty returns to that exact line.
      const dRii = await queryGet<{ boxId: string | null; receivingOrderId: string | null }>(
        tx,
        sql`SELECT rii.ctn_no AS "boxId", ri.receiving_order_id AS "receivingOrderId"
            FROM receiving_invoice_items rii
            JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            WHERE rii.id = ${d.sourceId}`
      );
      await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${d.qty} WHERE id = ${d.sourceId}`);
      const ita = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM internal_transfer_allocations
            WHERE transfer_item_id = ${d.transferItemId}
              AND (receiving_invoice_item_id = ${d.sourceId}
                   OR (${dRii?.receivingOrderId ?? null}::text IS NOT NULL AND receiving_order_id = ${dRii?.receivingOrderId ?? null}))
            LIMIT 1`
      );
      if (ita) {
        await queryRun(tx, sql`UPDATE internal_transfer_allocations SET qty = qty + ${d.qty}, last_update_date = ${at} WHERE id = ${ita.id}`);
      } else {
        await queryRun(
          tx,
          sql`INSERT INTO internal_transfer_allocations (id, transfer_item_id, receiving_invoice_item_id, qty, created_date, last_update_date)
              VALUES (${newId()}, ${d.transferItemId}, ${d.sourceId}, ${d.qty}, ${at}, ${at})`
        );
      }
      // The item's picked_qty derives from SUM(internal_transfer_packages) —
      // delete the diverted row BEFORE the recompute.
      await queryRun(tx, sql`DELETE FROM internal_transfer_packages WHERE id = ${d.id}`);
      await recomputeTransferItem(tx, d.transferItemId);
      txnRows.push(
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: dRii?.boxId ?? null, receivingInvoiceItemId: d.sourceId, qtyType: "reserved", qtyDelta: d.qty },
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: dRii?.boxId ?? null, receivingInvoiceItemId: d.sourceId, qtyType: "on_hand", qtyDelta: d.qty }
      );
    }
    if (effectiveItemId) {
      await bumpTransferPromiseAllocation(tx, {
        pickingItemId: effectiveItemId,
        transferItemId: d.transferItemId,
        qty: d.qty,
      });
    }
    if (d.sourceType === "inventory_lot") {
      // Lot rows: picked_qty recompute isn't order-sensitive — delete then
      // recompute the item (picked_qty derives from the packages SUM).
      await queryRun(tx, sql`DELETE FROM internal_transfer_packages WHERE id = ${d.id}`);
      await recomputeTransferItem(tx, d.transferItemId);
    }
    divertedQty += d.qty;
  }
  const residual = pkg.qty - divertedQty;

  if (pkg.sourceType === "inventory_lot") {
    const lot = await queryGet<{ id: string; shelfCode: string | null; boxId: string | null }>(
      tx,
      sql`SELECT id, shelf_code AS "shelfCode", box_id AS "boxId" FROM inventory_lots WHERE id = ${pkg.sourceId}`
    );
    // Daily inventory resets wipe inventory_lots — the package's lot id can be
    // stale (there is nothing left to credit and the lot's allocations were
    // cascaded away). allowMissingSource (admin order reset) skips the
    // restore; the operator remove path keeps failing fast so a stock drift
    // is never hidden.
    if (!lot && !opts.allowMissingSource) throw new HTTPException(404, { message: "inventory_lot_not_found" });
    if (lot) {
      if (residual > 0) {
        await queryRun(tx, sql`UPDATE inventory_lots SET total_qty = total_qty + ${residual} WHERE id = ${lot.id}`);
      }
      if (lot.boxId) await markShelfBoxStockChanged(tx, lot.boxId);
      if (residual > 0) {
        if (effectiveItemId) await bumpAllocation(tx, { pickingItemId: effectiveItemId, qty: residual, inventoryLotId: lot.id });
        txnRows.push(
          { ...base, id: newId(), inventoryLotId: lot.id, shelfCode: lot.shelfCode, boxId: lot.boxId, receivingInvoiceItemId: null, qtyType: "reserved", qtyDelta: residual },
          { ...base, id: newId(), inventoryLotId: lot.id, shelfCode: lot.shelfCode, boxId: lot.boxId, receivingInvoiceItemId: null, qtyType: "on_hand", qtyDelta: residual }
        );
      }
    }
  } else if (pkg.sourceType === "receiving_invoice_item") {
    const rii = await queryGet<{ id: string; boxId: string | null }>(
      tx,
      sql`SELECT id, ctn_no AS "boxId" FROM receiving_invoice_items WHERE id = ${pkg.sourceId}`
    );
    if (!rii) throw new HTTPException(404, { message: "receiving_invoice_item_not_found" });
    if (residual > 0) {
      await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${residual} WHERE id = ${rii.id}`);
      if (effectiveItemId) await bumpAllocation(tx, { pickingItemId: effectiveItemId, qty: residual, receivingInvoiceItemId: rii.id });
      txnRows.push(
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: rii.boxId, receivingInvoiceItemId: rii.id, qtyType: "reserved", qtyDelta: residual },
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: rii.boxId, receivingInvoiceItemId: rii.id, qtyType: "on_hand", qtyDelta: residual }
      );
    }
  } else if (pkg.sourceType === "receiving_order" && pkg.receivingInvoiceItemId) {
    // Exact restore (2026-11-23): the package records the receiving_invoice_item
    // its portion was FIFO-consumed from, so picked_qty goes back to that line
    // exactly. The legacy guess below (picked_qty DESC) redistributed returns
    // to the wrong cartons under scan/remove churn, leaking phantom picked_qty
    // that shrank future allocations.
    const rii = await queryGet<{ id: string; boxId: string | null }>(
      tx,
      sql`SELECT id, ctn_no AS "boxId" FROM receiving_invoice_items WHERE id = ${pkg.receivingInvoiceItemId}`
    );
    if (!rii) throw new HTTPException(404, { message: "receiving_invoice_item_not_found" });
    if (residual > 0) {
      await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${residual} WHERE id = ${rii.id}`);
      if (effectiveItemId) await bumpAllocation(tx, { pickingItemId: effectiveItemId, qty: residual, receivingOrderId: pkg.sourceId });
      txnRows.push(
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: rii.boxId, receivingInvoiceItemId: rii.id, qtyType: "reserved", qtyDelta: residual },
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: rii.boxId, receivingInvoiceItemId: rii.id, qtyType: "on_hand", qtyDelta: residual }
      );
    }
  } else if (pkg.sourceType === "receiving_order") {
    const lines = await queryAll<{ id: string; pickedQty: number; boxId: string | null }>(
      tx,
      sql`SELECT rii.id, rii.picked_qty AS "pickedQty", rii.ctn_no AS "boxId"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${pkg.sourceId}
            AND (rii.part_no = ${pkg.partNo} OR rii.wcl_item_no = ${pkg.partNo})
            AND rii.picked_qty > 0
          ORDER BY rii.date_code DESC NULLS FIRST, rii.id DESC`
    );
    let left = residual;
    for (const line of lines) {
      if (left <= 0) break;
      const give = Math.min(line.pickedQty, left);
      await queryRun(tx, sql`UPDATE receiving_invoice_items SET picked_qty = picked_qty - ${give} WHERE id = ${line.id}`);
      txnRows.push(
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: line.boxId, receivingInvoiceItemId: line.id, qtyType: "reserved", qtyDelta: give },
        { ...base, id: newId(), inventoryLotId: null, shelfCode: null, boxId: line.boxId, receivingInvoiceItemId: line.id, qtyType: "on_hand", qtyDelta: give }
      );
      left -= give;
    }
    if (left > 0) throw new HTTPException(409, { message: "receiving_source_qty_not_available" });
    if (residual > 0 && effectiveItemId) await bumpAllocation(tx, { pickingItemId: effectiveItemId, qty: residual, receivingOrderId: pkg.sourceId });
  } else {
    throw new HTTPException(409, { message: "unknown_package_source_type" });
  }

  await queryRun(tx, sql`DELETE FROM picking_packages WHERE id = ${pkg.id}`);
  if (txnRows.length > 0) await tx.insert(inventoryTransactions).values(txnRows);
  if (effectiveItemId) await recomputePickingItem(tx, effectiveItemId);
  return effectiveItemId;
}

export async function removeScannedPackage(db: AppDb, input: { packageId: string; actorId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const pkg = await queryGet<{
      id: string;
      pickingItemId: string | null;
      pickingOrderId: string;
      partNo: string;
      sourceType: string;
      sourceId: string;
      receivingInvoiceItemId: string | null;
      qty: number;
      shippingBoxId: string | null;
      verified: boolean;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
    }>(
      tx,
      sql`SELECT pp.id, pp.picking_item_id AS "pickingItemId", pp.picking_order_id AS "pickingOrderId",
                 pp.picking_part_no AS "partNo",
                 pp.source_type AS "sourceType", pp.source_id AS "sourceId", pp.qty,
                 pp.receiving_invoice_item_id AS "receivingInvoiceItemId",
                 pp.shipping_box_id AS "shippingBoxId", pp.verified,
                 pp.date_code AS "dateCode", pp.lot_code AS "lotCode", pp.coo, pp.cow
          FROM picking_packages pp
          WHERE pp.id = ${input.packageId}`
    );
    if (!pkg) throw new HTTPException(404, { message: "package_not_found" });
    if (pkg.shippingBoxId !== null) throw new HTTPException(409, { message: "package_already_in_box" });
    if (pkg.verified) throw new HTTPException(409, { message: "package_already_verified" });
    await assertActor(tx, input.actorId);
    const order = await loadOrderForWrite(tx, pkg.pickingOrderId);
    assertOrderWritable(order);

    const effectiveItemId = await reverseScannedPackageTx(tx, pkg, input.actorId, "remove package");
    if (effectiveItemId) {
      await logTransition(tx, {
        entityType: "picking_item",
        entityId: effectiveItemId,
        fromState: "scanned",
        toState: "removed",
        actorId: input.actorId,
        metadata: { qty: pkg.qty, package: pkg.id, partNo: pkg.partNo },
      });
    }
  });
}

/** Explicit finish (the ONLY way an order finishes since 2026-10-16): all
 *  parts fully picked → 'picking_finished', work lock released. Boxing is NOT
 *  required — packages are unboxed; the pack stage (2026-11-20-pack-at-verify)
 *  credits rescanned_qty + shipping_box_id per scan. The order becomes
 *  pack-ready when its label stages clear; nothing spawns at finish.
 *  Blocked with 409 unresolved_outdated_warnings while the order has unresolved
 *  outdated-scan warnings (spec 2026-10-07). */
export async function finishPickingOrder(
  db: AppDb,
  input: { pickingOrderId: string; actorId: string }
): Promise<{ id: string; status: string; labelPrintingPending: boolean; labelingPending: boolean }> {
  return db.transaction(async (tx) => {
    const order = await loadOrderForWrite(tx, input.pickingOrderId);
    assertOrderWritable(order);
    await assertActor(tx, input.actorId);
    await assertNoUnresolvedOutdatedWarnings(tx, "picking", order.id);
    if (order.status !== "pending" && order.status !== "picking" && order.status !== "allocated") {
      throw new HTTPException(409, { message: "picking_order_could_not_be_finished" });
    }
    // Per-part completion (2026-11-19 aggregate scan-record): the order
    // finishes when every part's total scanned qty (item-bound + unbound
    // aggregate rows) covers the part's total demand — the number of scans
    // and their item boundaries are free.
    const partRows = await queryAll<{ partNo: string; qty: number; boundQty: number; unboundQty: number }>(
      tx,
      sql`SELECT pi.part_no AS "partNo",
                SUM(pi.qty)::int AS "qty",
                COALESCE(SUM(b.qty), 0)::int AS "boundQty",
                COALESCE(MAX(u.qty), 0)::int AS "unboundQty"
          FROM picking_items pi
          LEFT JOIN (
            SELECT pp.picking_item_id, SUM(pp.qty)::int AS qty
            FROM picking_packages pp
            JOIN picking_items i2 ON i2.id = pp.picking_item_id
            WHERE i2.picking_order_id = ${order.id} AND i2.status <> 'cancelled'
            GROUP BY pp.picking_item_id
          ) b ON b.picking_item_id = pi.id
          LEFT JOIN (
            SELECT picking_part_no, SUM(qty)::int AS qty
            FROM picking_packages
            WHERE picking_order_id = ${order.id} AND picking_item_id IS NULL
            GROUP BY picking_part_no
          ) u ON u.picking_part_no = pi.part_no
          WHERE pi.picking_order_id = ${order.id} AND pi.status <> 'cancelled'
          GROUP BY pi.part_no, u.qty`
    );
    if (partRows.length === 0) throw new HTTPException(409, { message: "no_items_to_pick" });
    if (!partRows.every((p) => p.boundQty + p.unboundQty >= p.qty)) {
      throw new HTTPException(409, { message: "not_all_items_fully_boxed" });
    }
    await queryRun(tx, sql`UPDATE picking_orders SET status = 'picking_finished', working_by = NULL, working_at = NULL, last_update_date = ${now()} WHERE id = ${order.id}`);
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: order.status,
      toState: "picking_finished",
      actorId: input.actorId,
    });
    // Finishing picking is enough to close the receiving order (HK product
    // decision 2026-12): every receiving order this pick drew dock stock from
    // runs the same auto-clear check the put-away flow uses — fully consumed
    // (picked / put away / staged, nothing left) → 'clear'. The put-away task
    // is NOT auto-completed here: it stays open while staged-but-unassigned
    // scans remain (completePutAwayTaskIfClearTx) so the goods can still be
    // put on shelves. Dynamic import: putaway.ts imports logTransition from
    // here, a static import would be a module cycle at load time.
    const receivingOrderIds = await queryAll<{ id: string }>(
      tx,
      sql`SELECT id FROM receiving_orders WHERE id IN (
            SELECT ri2.receiving_order_id
            FROM picking_packages pp2
            JOIN picking_items pi2 ON pi2.id = pp2.picking_item_id
            JOIN receiving_invoice_items rii2 ON rii2.id = pp2.source_id AND pp2.source_type = 'receiving_invoice_item'
            JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
            WHERE pi2.picking_order_id = ${order.id}
            UNION
            SELECT ri3.receiving_order_id
            FROM picking_packages pp
            JOIN picking_items pi3 ON pi3.id = pp.picking_item_id
            JOIN receiving_invoice_items rii3 ON rii3.id = pp.receiving_invoice_item_id
            JOIN receiving_invoices ri3 ON ri3.id = rii3.receiving_invoice_id
            WHERE pi3.picking_order_id = ${order.id}
            UNION
            SELECT a2.receiving_order_id
            FROM allocations a2
            JOIN picking_items pi4 ON pi4.id = a2.picking_item_id
            WHERE a2.receiving_order_id IS NOT NULL AND pi4.picking_order_id = ${order.id}
            UNION
            -- Order-level reel-scan packages (picking_item_id NULL) are
            -- attributed through receiving_invoice_item_id directly — the
            -- three item-bound branches above all require a picking_items
            -- JOIN and never matched these (HK 12 stuck receiving orders,
            -- 2026-12-17).
            SELECT ri4.receiving_order_id
            FROM picking_packages pp4
            JOIN receiving_invoice_items rii4 ON rii4.id = pp4.receiving_invoice_item_id
            JOIN receiving_invoices ri4 ON ri4.id = rii4.receiving_invoice_id
            WHERE pp4.picking_order_id = ${order.id}
            UNION
            -- Dock-typed allocations with receiving_order_id NULL but
            -- receiving_invoice_item_id set still anchor the order.
            SELECT ri5.receiving_order_id
            FROM allocations a3
            JOIN picking_items pi5 ON pi5.id = a3.picking_item_id
            JOIN receiving_invoice_items rii5 ON rii5.id = a3.receiving_invoice_item_id
            JOIN receiving_invoices ri5 ON ri5.id = rii5.receiving_invoice_id
            WHERE pi5.picking_order_id = ${order.id}
          )`
    );
    if (receivingOrderIds.length > 0) {
      const { tryMarkReceivingOrderClear } = await import("./putaway.js");
      for (const ro of receivingOrderIds) {
        await tryMarkReceivingOrderClear(tx, { receivingOrderId: ro.id, actorId: input.actorId });
      }
    }
    // Label printing + labeling stages (specs
    // 2026-11-02-label-printing-step-design.md and
    // 2026-10-28-picking-labeling-step-design.md): with the label-printing
    // step on and ≥1 matching INTERNAL label print rule, the order enters the
    // label-printing queue first (external labels are not printed by us); with
    // the labeling step on and ≥1 matching rule of any source it enters the
    // labeling queue directly. Both queue entries hold the order out of the
    // derived pack queue until the stage finishes.
    let labelPrintingPending = false;
    let labelingPending = false;
    if (isStepEnabled("label-printing") || isStepEnabled("labeling")) {
      const { matches } = await resolveLabelPrintRulesForOrder(tx, order.id);
      const internal = matches.filter((m) => m.labelSource === "internal");
      if (isStepEnabled("label-printing") && internal.length > 0) {
        labelPrintingPending = true;
        await queryRun(tx, sql`UPDATE picking_orders SET label_printing_pending = true, last_update_date = ${now()} WHERE id = ${order.id}`);
        await logTransition(tx, {
          entityType: "picking_order",
          entityId: order.id,
          fromState: "picking_finished",
          toState: "label_printing_pending",
          actorId: input.actorId,
          metadata: { ruleIds: internal.map((m) => m.ruleId) },
        });
      } else if (isStepEnabled("labeling") && matches.length > 0) {
        labelingPending = true;
        await queryRun(tx, sql`UPDATE picking_orders SET labeling_pending = true, last_update_date = ${now()} WHERE id = ${order.id}`);
        await logTransition(tx, {
          entityType: "picking_order",
          entityId: order.id,
          fromState: "picking_finished",
          toState: "labeling_pending",
          actorId: input.actorId,
          metadata: { ruleIds: matches.map((m) => m.ruleId) },
        });
      }
    }
    return { id: order.id, status: "picking_finished", labelPrintingPending, labelingPending };
  });
}

/**
 * Label-printing finish (spec 2026-11-02-label-printing-step-design.md):
 * clears label_printing_pending on a picking_finished order, audits who/when,
 * then either hands the order to the labeling queue (labeling step on — entry
 * guaranteed by the finish-time internal-match snapshot, rules may have been
 * edited since) or runs the deferred post-finish progression. Any operator
 * may finish printing (shared printer-bench task — no work-lock check).
 */
export async function finishLabelPrinting(
  db: AppDb,
  input: { pickingOrderId: string; actorId: string }
): Promise<{ id: string; status: string; labelPrintingPending: boolean; labelingPending: boolean }> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; status: string; labelPrintingPending: boolean }>(
      tx,
      sql`SELECT id, status, label_printing_pending AS "labelPrintingPending" FROM picking_orders WHERE id = ${input.pickingOrderId}`
    );
    if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
    await assertActor(tx, input.actorId);
    if (order.status !== "picking_finished" || !order.labelPrintingPending) {
      throw new HTTPException(409, { message: "label_printing_not_pending" });
    }
    // Inline apply mode (spec 2026-11-28-labeling-apply-verify; owner
    // decision 2026-12-17 — explicit scan-verify step): printed labels that
    // were never verify-scanned block the finish, so a half-verified run
    // cannot slip on to the labeling/pack stages (409 inline_verify_incomplete).
    if (labelingApplyMode() === "inline") {
      const unverified = (await listPrintedLabels(tx, order.id)).filter((l) => !l.applied).length;
      if (unverified > 0) {
        throw new HTTPException(409, { message: "inline_verify_incomplete" });
      }
    }
    const at = now();
    await queryRun(
      tx,
      sql`UPDATE picking_orders
          SET label_printing_pending = false, label_printing_done_at = ${at}, label_printing_done_by = ${input.actorId}, last_update_date = ${at}
          WHERE id = ${order.id}`
    );
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: "label_printing_pending",
      toState: "label_printing_done",
      actorId: input.actorId,
    });
    // Inline apply mode (owner decision 2026-12-17): after the
    // inline_verify_incomplete gate the printed inner labels are all
    // verify-scanned — the only labeling work left is customer-label pairing
    // (external verify targets). No external targets → skip the labeling
    // queue entirely: the order stays labeling_done and goes straight to the
    // derived pack queue. External targets → labeling_pending as before (the
    // labeling page then shows only the external targets). Labeling apply
    // mode ("labeling") keeps the queue unconditionally.
    let labelingPending = false;
    if (isStepEnabled("labeling")) {
      const { matches } = await resolveLabelPrintRulesForOrder(tx, order.id);
      const skipLabeling = labelingApplyMode() === "inline" && (await listExternalVerifyTargets(tx, order.id)) === null;
      if (skipLabeling) {
        // Clear any labeling_pending set at picking finish (entry snapshot).
        await queryRun(tx, sql`UPDATE picking_orders SET labeling_pending = false, last_update_date = ${now()} WHERE id = ${order.id}`);
        await logTransition(tx, {
          entityType: "picking_order",
          entityId: order.id,
          fromState: "label_printing_done",
          toState: "labeling_done",
          actorId: input.actorId,
          metadata: { ruleIds: matches.map((m) => m.ruleId) },
        });
      } else {
        labelingPending = true;
        await queryRun(tx, sql`UPDATE picking_orders SET labeling_pending = true, last_update_date = ${now()} WHERE id = ${order.id}`);
        await logTransition(tx, {
          entityType: "picking_order",
          entityId: order.id,
          fromState: "label_printing_done",
          toState: "labeling_pending",
          actorId: input.actorId,
          metadata: { ruleIds: matches.map((m) => m.ruleId) },
        });
      }
    }
    await emitEvent(tx, {
      type: "picking.label_printing_finished",
      topics: ["/picking-orders", "/label-printing-orders", "/labeling-orders"],
      data: { orderId: order.id, actorId: input.actorId },
    });
    return { id: order.id, status: "picking_finished", labelPrintingPending: false, labelingPending };
  });
}

/**
 * Labeling finish (spec 2026-10-28-picking-labeling-step-design.md): clears
 * labeling_pending on a picking_finished order, audits who/when; the order
 * then enters the derived pack queue (nothing spawns — pack-at-verify). Any operator
 * may finish labeling (shared packing-bench task — no work-lock check).
 *
 * Standalone label-check (檢查, spec 2026-12-01-label-check-step-design.md):
 * with the label-check step on the apply gate is SKIPPED (貼標 is
 * confirm-only) and an order with printed inner labels moves into the check
 * queue instead of pack (label_check_pending; the last verifyLabelApply
 * clears it).
 */
export async function finishLabeling(
  db: AppDb,
  input: { pickingOrderId: string; actorId: string }
): Promise<{ id: string; status: string; labelingPending: boolean; labelCheckPending: boolean }> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; status: string; labelingPending: boolean }>(
      tx,
      sql`SELECT id, status, labeling_pending AS "labelingPending" FROM picking_orders WHERE id = ${input.pickingOrderId}`
    );
    if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
    await assertActor(tx, input.actorId);
    if (order.status !== "picking_finished" || !order.labelingPending) {
      throw new HTTPException(409, { message: "labeling_not_pending" });
    }
    // Standalone label-check (檢查): 貼標 is confirm-only — the pairing
    // verify happens in the check queue, so the apply gate does not run.
    let labelCheckPending = false;
    if (isStepEnabled("label-check")) {
      // Pairing work = printed inner labels OR external verify targets
      // (customer labels with verify settings, spec 2026-12-04).
      labelCheckPending = await hasPairingWork(tx, input.pickingOrderId);
    } else {
      // Apply+verify gate (spec 2026-11-28-labeling-apply-verify): when the
      // order printed inner labels, every label must be APPLIED before the
      // labeling stage can finish.
      const unapplied = await unappliedLabelCount(db, input.pickingOrderId);
      if (unapplied > 0) {
        throw new HTTPException(409, {
          res: new Response(
            JSON.stringify({ error: "labeling_apply_incomplete", unapplied }),
            { status: 409, headers: { "content-type": "application/json" } }
          ),
        });
      }
    }
    const at = now();
    await queryRun(
      tx,
      sql`UPDATE picking_orders
          SET labeling_pending = false, labeling_done_at = ${at}, labeling_done_by = ${input.actorId},
              label_check_pending = ${labelCheckPending}, last_update_date = ${at}
          WHERE id = ${order.id}`
    );
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: "labeling_pending",
      toState: labelCheckPending ? "label_check_pending" : "labeling_done",
      actorId: input.actorId,
    });
    await emitEvent(tx, {
      type: labelCheckPending ? "picking.label_check_pending" : "picking.labeling_finished",
      topics: ["/picking-orders", "/labeling-orders", "/label-check-orders"],
      data: { orderId: order.id, actorId: input.actorId },
    });
    return { id: order.id, status: "picking_finished", labelingPending: false, labelCheckPending };
  });
}

/** Label-check queue: picking_finished orders awaiting the 檢查 pairing
 *  (standalone label-check step, spec 2026-12-01-label-check-step-design.md).
 *  Mirror of listLabelingOrders over label_check_pending — same row shape. */
export async function listLabelCheckOrders(
  db: AppDb,
  opts?: { search?: string; limit?: number; offset?: number; scope?: UserScopeEntry[] | null; username?: string }
): Promise<{ rows: LabelingOrderRow[]; total: number }> {
  const search = opts?.search?.trim();
  const rows = await queryAll<Omit<LabelingOrderRow, "labelMatches"> & { total: number }>(
    db,
    sql`
      SELECT
        po.id, po.order_no AS "orderNo",
        po.picking_order_type AS "pickingOrderType",
        po.customer_code AS "customerCode", po.ship_to AS "shipTo",
        ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate",
        pt.assignee,
        COUNT(pi.id) FILTER (WHERE pi.status <> 'cancelled')::int AS "itemCount",
        COALESCE(SUM(pi.qty) FILTER (WHERE pi.status <> 'cancelled'), 0)::int AS "totalQty",
        po.last_update_date AS "lastUpdateDate",
        COUNT(*) OVER ()::int AS "total"
      FROM picking_orders po
      LEFT JOIN picking_items pi ON pi.picking_order_id = po.id
      LEFT JOIN picking_tasks pt ON pt.picking_order_id = po.id AND pt.step = 'label-check'
      WHERE po.status = 'picking_finished' AND po.label_check_pending = true
      ${search ? sql`AND (po.order_no ILIKE ${"%" + search + "%"} OR po.customer_code ILIKE ${"%" + search + "%"} OR po.ship_to ILIKE ${"%" + search + "%"})` : sql``}
      ${pickingOrderOrgFilter(sql`po.org_id`, sql`po.sub_inventory_code`, sql`po.picking_order_type`, opts?.scope)}
      ${assigneeFilter(sql`pt.assignee`, opts?.username)}
      GROUP BY po.id, pt.assignee
      ORDER BY po.last_update_date DESC, po.order_no
      ${opts?.limit && opts.limit > 0 ? sql`LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}` : sql``}
    `
  );
  const total = rows[0]?.total ?? 0;
  const withMatches = await Promise.all(
    rows.map(async ({ total: _total, ...row }) => ({
      ...row,
      labelMatches: (await resolveLabelPrintRulesForOrder(db, row.id)).matches,
    }))
  );
  return { rows: withMatches, total };
}

export const PICKING_ISSUE_REASONS = ["insufficient_stock", "cannot_divide", "merge", "other"] as const;
export type PickingIssueReason = (typeof PICKING_ISSUE_REASONS)[number];

export interface PickingIssueEntry {
  pickingOrderId: string;
  reason: PickingIssueReason;
  qty?: number | null;
  packSize?: number | null;
  note?: string | null;
  remark?: string | null;
}

interface IssueOrderRow {
  id: string;
  orderNo: string;
  status: string;
  totalQty: number;
}

/** Report picking issues per order: sets the issue fields + 'issue' status and
 *  logs the transition. Unknown ids and non-pending/picking orders are skipped. */
export async function reportPickingOrderIssues(
  db: AppDb,
  input: { actorId: string; entries: PickingIssueEntry[] }
): Promise<{ reported: string[]; skipped: string[] }> {
  return db.transaction(async (tx) => {
    if (input.entries.length === 0) throw new HTTPException(400, { message: "no_orders_selected" });
    for (const e of input.entries) {
      if (!PICKING_ISSUE_REASONS.includes(e.reason)) {
        throw new HTTPException(400, { message: "unhandled_issue_reason" });
      }
      if (e.reason === "insufficient_stock" && (e.qty == null || !Number.isInteger(e.qty) || e.qty < 0)) {
        throw new HTTPException(400, { message: "actual_quantity_required" });
      }
      if (e.reason === "cannot_divide" && (e.packSize == null || !Number.isInteger(e.packSize) || e.packSize <= 0)) {
        throw new HTTPException(400, { message: "pack_size_required" });
      }
    }
    if (input.entries.some((e) => e.reason === "merge") && input.entries.length < 2) {
      throw new HTTPException(400, { message: "select_at_least_two_orders_to_merge" });
    }
    await assertActor(tx, input.actorId);

    // First entry per order wins; keep the caller's order.
    const byOrder = new Map<string, PickingIssueEntry>();
    for (const e of input.entries) {
      if (!byOrder.has(e.pickingOrderId)) byOrder.set(e.pickingOrderId, e);
    }
    const ids = [...byOrder.keys()];
    const rows = await queryAll<IssueOrderRow>(
      tx,
      sql`SELECT po.id, po.order_no AS "orderNo", po.status,
            (SELECT COALESCE(SUM(pi.qty)::int, 0) FROM picking_items pi WHERE pi.picking_order_id = po.id) AS "totalQty"
          FROM picking_orders po WHERE ${inArray(sql`po.id`, ids)}`
    );
    const found = new Map(rows.map((r) => [r.id, r]));
    const reportable: { entry: PickingIssueEntry; row: IssueOrderRow }[] = [];
    for (const id of ids) {
      const row = found.get(id);
      if (row && (row.status === "pending" || row.status === "picking" || row.status === "allocated")) {
        reportable.push({ entry: byOrder.get(id)!, row });
      }
    }
    if (reportable.length === 0) throw new HTTPException(400, { message: "no_reportable_orders_selected" });

    const reported: string[] = [];
    for (const { entry, row } of reportable) {
      if (entry.reason === "insufficient_stock" && entry.qty! >= row.totalQty) {
        throw new HTTPException(400, { message: "actual_qty_must_be_less_than_requested" });
      }
      const note = entry.note?.trim() || null;
      const remark = entry.remark?.trim() || null;
      const at = now();
      await queryRun(
        tx,
        sql`UPDATE picking_orders
            SET status = 'issue',
                issue_reason = ${entry.reason},
                issue_qty = ${entry.reason === "insufficient_stock" ? entry.qty! : null},
                issue_pack_size = ${entry.reason === "cannot_divide" ? entry.packSize! : null},
                issue_note = ${note},
                issue_remark = ${remark},
                issue_reported_at = ${at},
                issue_reported_by = ${input.actorId},
                last_update_date = ${at}
            WHERE id = ${row.id}`
      );
      await logTransition(tx, {
        entityType: "picking_order",
        entityId: row.id,
        fromState: row.status,
        toState: "issue",
        actorId: input.actorId,
        metadata: {
          reason: entry.reason,
          ...(entry.qty != null ? { qty: entry.qty } : {}),
          ...(entry.packSize != null ? { packSize: entry.packSize } : {}),
        },
      });
      await emitEvent(tx, {
        type: "picking_order.issue_reported",
        topics: ["/picking-orders"],
        data: { id: row.id, orderNo: row.orderNo, reason: entry.reason, actorId: input.actorId },
      });
      reported.push(row.id);
    }
    const reportedSet = new Set(reported);
    return { reported, skipped: ids.filter((id) => !reportedSet.has(id)) };
  });
}

/** Resolve an open picking issue (admin): back to 'pending' with the issue
 *  fields cleared, transition log + SSE event. The caller schedules the
 *  allocation recompute after commit so the order takes part in allocation again. */
export async function resolvePickingOrderIssue(
  db: AppDb,
  input: { orderId: string; actorId: string; resolutionNote?: string | null }
): Promise<{ id: string; orderNo: string; status: string }> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; orderNo: string; status: string; issueReason: string | null }>(
      tx,
      sql`SELECT id, order_no AS "orderNo", status, issue_reason AS "issueReason"
          FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
    if (order.status !== "issue") throw new HTTPException(409, { message: "picking_order_no_open_issue" });
    await assertActor(tx, input.actorId);

    const resolutionNote = input.resolutionNote?.trim() || null;
    await queryRun(
      tx,
      sql`UPDATE picking_orders
          SET status = 'pending',
              issue_reason = NULL,
              issue_qty = NULL,
              issue_pack_size = NULL,
              issue_note = NULL,
              issue_remark = NULL,
              issue_reported_at = NULL,
              issue_reported_by = NULL,
              last_update_date = ${now()}
          WHERE id = ${order.id}`
    );
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: "issue",
      toState: "pending",
      actorId: input.actorId,
      metadata: { reason: order.issueReason, resolutionNote },
    });
    await emitEvent(tx, {
      type: "picking_order.updated",
      topics: ["/picking-orders"],
      data: { id: order.id, orderNo: order.orderNo, actorId: input.actorId },
    });
    return { id: order.id, orderNo: order.orderNo, status: "pending" };
  });
}

export const PICKING_ORDER_STATUSES = ["pending", "allocated", "skip", "picking", "issue", "picking_finished", "shipped", "cancelled"] as const;
/** Statuses whose orders may hold allocation rows. The status override
 *  releases allocations only when leaving this set (allocated→picking and
 *  pending→allocated preserve them — the `allocated` lock is the point). */
const ALLOCATION_HOLDING_STATUSES = new Set(["pending", "picking", "allocated"]);

/** Release every allocation row of the given picking items: RESERVE-release
 *  ledger rows (reserved −qty), freed lots, `allocated_qty` zeroed. Shared by
 *  the admin status override and the cancel-invoice cron (spec
 *  2026-11-07-cancel-invoice-putback-design.md) — idempotent (no rows → no-op),
 *  actorId nullable (background job). Returns the number of released rows.
 *  Caller refreshes `allocation_status` (override relies on the order leaving
 *  the open set; removePickingAllocation calls refreshAllocationStatus). */
export async function releaseAllocationsForItemsTx(
  tx: DbOrTx,
  itemIds: string[],
  actorId: string | null,
  txnReason: string
): Promise<number> {
  if (itemIds.length === 0) return 0;
  const released = await queryAll<{
    id: string;
    qty: number;
    inventoryLotId: string | null;
    partNo: string;
    shelfCode: string | null;
    boxId: string | null;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    receivingInvoiceItemId: string | null;
  }>(
    tx,
    sql`SELECT a.id, a.qty, a.inventory_lot_id AS "inventoryLotId",
              pi.part_no AS "partNo",
              il.shelf_code AS "shelfCode", COALESCE(il.box_id, rii.ctn_no) AS "boxId",
              COALESCE(il.date_code, rii.date_code) AS "dateCode",
              COALESCE(il.lot_code, rii.lot_code) AS "lotCode",
              COALESCE(il.coo, rii.coo) AS "coo", COALESCE(il.cow, rii.cow) AS "cow",
              a.receiving_invoice_item_id AS "receivingInvoiceItemId"
        FROM allocations a
        JOIN picking_items pi ON pi.id = a.picking_item_id
        LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
        LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
        WHERE ${inArray(sql`pi.id`, itemIds)} AND a.qty > 0`
  );
  await archiveAllocationDeletes(tx, {
    where: sql`${inArray(sql`picking_item_id`, itemIds)}`,
    reason: "released",
    actorId,
  });
  await queryRun(
    tx,
    sql`DELETE FROM allocations WHERE ${inArray(sql`picking_item_id`, itemIds)}`
  );
  if (released.length === 0) {
    await queryRun(
      tx,
      sql`UPDATE picking_items SET allocated_qty = 0, last_update_date = ${now()}
          WHERE ${inArray(sql`id`, itemIds)}`
    );
    return 0;
  }
  const at = now();
  const freedLots = new Set<string>();
  const txnRows = released.map((a) => {
    if (a.inventoryLotId) freedLots.add(a.inventoryLotId);
    return {
      id: newId(),
      inventoryLotId: a.inventoryLotId,
      partNo: a.partNo,
      shelfCode: a.shelfCode,
      boxId: a.boxId,
      txnType: "RESERVE",
      qtyType: "reserved",
      qtyDelta: -a.qty,
      dateCode: a.dateCode,
      lotCode: a.lotCode,
      coo: a.coo,
      cow: a.cow,
      referenceType: "allocation",
      referenceId: a.id,
      receivingInvoiceItemId: a.receivingInvoiceItemId,
      actorId,
      txnReason,
      txnAt: at,
    };
  });
  for (const lotId of freedLots) await recomputeLot(tx, lotId);
  await tx.insert(inventoryTransactions).values(txnRows);
  // Allocated_qty on the items is Σ allocations — refresh after the wipe.
  await queryRun(
    tx,
    sql`UPDATE picking_items SET allocated_qty = 0, last_update_date = ${at}
        WHERE ${inArray(sql`id`, itemIds)}`
  );
  return released.length;
}


/** Admin status override (spec docs/superpowers/specs/2026-09-17-admin-picking-status-override-design.md).
 *  Sets the status to any of the 9 values with no transition guards. Side
 *  effects inside the tx:
 *  - leaving open (pending/picking) releases ALL the order's leftover
 *    allocations (incl. manual pins — a closed order is out of demand so
 *    nothing would ever rebuild them), with RESERVE-release ledger rows;
 *  - the PDA work lock is always force-cleared (the override "steals" it);
 *  - leaving `shipped` clears shipped_at/shipped_by; entering `shipped`
 *    stamps them with the admin actor; leaving `issue` clears the issue fields.
 *  - any override clears labeling_pending (labeling_done_at/by stay as
 *    historical audit; spec 2026-10-28-picking-labeling-step-design.md).
 *  No-op (changed: false, no audit/event) when the status is already the target.
 *  No recompute is scheduled by the caller: closing releases the order's own
 *  allocations above, and reopening stays unallocated until the admin runs
 *  the manual Re-allocate (POST /admin/picking-orders/:id/reallocate). */
export async function overridePickingOrderStatus(
  db: AppDb,
  input: { orderId: string; status: string; reason?: string | null; actorId: string }
): Promise<{ id: string; orderNo: string; status: string; previousStatus: string; changed: boolean }> {
  const status = input.status;
  if (!(PICKING_ORDER_STATUSES as readonly string[]).includes(status)) {
    throw new HTTPException(400, { message: "invalid_status" });
  }
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; orderNo: string; status: string }>(
      tx,
      sql`SELECT id, order_no AS "orderNo", status FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
    if (order.status === status) {
      return { id: order.id, orderNo: order.orderNo, status, previousStatus: order.status, changed: false };
    }
    await assertActor(tx, input.actorId);

    const previousStatus = order.status;
    const leavingOpen =
      ALLOCATION_HOLDING_STATUSES.has(previousStatus) && !ALLOCATION_HOLDING_STATUSES.has(status);
    const leavingShipped = previousStatus === "shipped";
    const enteringShipped = status === "shipped";
    const leavingIssue = previousStatus === "issue";
    const at = now();

    if (leavingOpen) {
      // Release every allocation of the order's items (shared with the
      // cancel-invoice cron): RESERVE reserved −qty ledger rows and free the lots.
      const itemRows = await queryAll<{ id: string }>(
        tx,
        sql`SELECT id FROM picking_items WHERE picking_order_id = ${order.id}`
      );
      await releaseAllocationsForItemsTx(tx, itemRows.map((r) => r.id), input.actorId, "status override: release");
    }

    // JS-side CASE operands (avoids boolean params in the SQL template).
    const shippedAtVal = leavingShipped ? sql`NULL` : enteringShipped ? sql`${at}` : sql`shipped_at`;
    const shippedByVal = leavingShipped ? sql`NULL` : enteringShipped ? sql`${input.actorId}` : sql`shipped_by`;
    const issueVal = (col: SQL) => (leavingIssue ? sql`NULL` : col);
    await queryRun(
      tx,
      sql`UPDATE picking_orders
          SET status = ${status},
              working_by = NULL,
              working_at = NULL,
              labeling_pending = false,
              label_printing_pending = false,
              label_check_pending = false,
              shipped_at = ${shippedAtVal},
              shipped_by = ${shippedByVal},
              issue_reason = ${issueVal(sql`issue_reason`)},
              issue_qty = ${issueVal(sql`issue_qty`)},
              issue_pack_size = ${issueVal(sql`issue_pack_size`)},
              issue_note = ${issueVal(sql`issue_note`)},
              issue_remark = ${issueVal(sql`issue_remark`)},
              issue_reported_at = ${issueVal(sql`issue_reported_at`)},
              issue_reported_by = ${issueVal(sql`issue_reported_by`)},
              last_update_date = ${at}
          WHERE id = ${order.id}`
    );
    const reason = input.reason?.trim() || null;
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: previousStatus,
      toState: status,
      actorId: input.actorId,
      metadata: { override: true, ...(reason ? { reason } : {}) },
    });
    await emitEvent(tx, {
      type: "picking_order.updated",
      topics: ["/picking-orders"],
      data: { id: order.id, orderNo: order.orderNo, actorId: input.actorId },
    });
    return { id: order.id, orderNo: order.orderNo, status, previousStatus, changed: true };
  });
}

// --- admin audit logs (2026-07-27 design) --------------------------------------

/**
 * Admin "Reset order" (spec 2026-11-07-admin-order-reset-design.md): wipe all
 * picked/boxed progress so the flow can be re-tested, KEEPING allocations.
 * Every package of the order is reversed exactly like removeScannedPackage
 * (source qty restored, allocation bumped back, reverse PICK ledger rows) but
 * without the boxed/verified guards; the order's shipping boxes go too
 * (verify_tasks / shipping_box_items cascade — packages of OTHER orders
 * packed into those boxes are unboxed first so their order keeps them).
 * Items: picked_qty 0 / status pending (allocated_qty untouched — the
 * per-package bumpAllocation already restored the rows). Cancelled lines
 * (cancel-invoice cron) and their packages are left alone — put-back already
 * credited that stock, reversing it again would double it; a fully-cancelled
 * order is not re-testable via reset. Order → 'pending'
 * with the work lock, labeling / label-printing stage flags AND done stamps,
 * shipped stamps, and issue columns cleared. 404 picking_order_not_found; 409
 * picking_order_shipped — a shipped order's stock is gone, nothing to restore.
 * Missing inventory-lot sources are tolerated (2026-12-17): the daily
 * inventory reset wipes inventory_lots, so a package can reference a lot that
 * no longer exists — the restore is skipped instead of failing the reset
 * with 404 inventory_lot_not_found (receiving-line sources are untouched by
 * the inventory reset and still fail fast).
 */
export async function resetPickingOrderProgress(
  db: AppDb,
  input: { orderId: string; actorId: string }
): Promise<{ id: string; orderNo: string; status: string; previousStatus: string; packagesRemoved: number; boxesRemoved: number }> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; orderNo: string; status: string }>(
      tx,
      sql`SELECT id, order_no AS "orderNo", status FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
    if (order.status === "shipped") throw new HTTPException(409, { message: "picking_order_shipped" });
    if (order.status === "cancelled") throw new HTTPException(409, { message: "picking_order_cancelled" });
    await assertActor(tx, input.actorId);

    const packages = await queryAll<{
      id: string;
      pickingItemId: string | null;
      pickingOrderId: string;
      partNo: string;
      sourceType: string;
      sourceId: string;
      receivingInvoiceItemId: string | null;
      qty: number;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
    }>(
      tx,
      sql`SELECT pp.id, pp.picking_item_id AS "pickingItemId", pp.picking_order_id AS "pickingOrderId",
                 pp.picking_part_no AS "partNo",
                 pp.source_type AS "sourceType", pp.source_id AS "sourceId", pp.qty,
                 pp.receiving_invoice_item_id AS "receivingInvoiceItemId",
                 pp.date_code AS "dateCode", pp.lot_code AS "lotCode", pp.coo, pp.cow
          FROM picking_packages pp
          WHERE pp.picking_order_id = ${order.id}
          ORDER BY pp.created_date, pp.id`
    );
    for (const pkg of packages) {
      // The daily inventory reset can delete the package's source lot between
      // the scan and this reset — skip that package's source restore instead
      // of failing the whole reset (see reverseScannedPackageTx).
      await reverseScannedPackageTx(tx, pkg, input.actorId, "admin order reset", { allowMissingSource: true });
    }

    // Reopen transfers that were AUTO-FINISHED on a diverted pick this reset
    // just reversed (UAT 2026-11-28): the reversal restored the transfer's
    // reservation and emptied picked_qty, but its status stayed 'finished' —
    // its promise demand is open again, so the transfer returns to
    // 'allocated' for re-confirm (the promise pins survive).
    const reopenedTransfers = await queryAll<{ id: string; orderNo: string }>(
      tx,
      sql`SELECT ito.id, ito.order_no AS "orderNo" FROM internal_transfer_orders ito
          WHERE ito.status = 'finished'
            AND EXISTS (
              SELECT 1 FROM internal_transfer_items iti
              JOIN allocations a ON a.internal_transfer_item_id = iti.id
              JOIN picking_items pi ON pi.id = a.picking_item_id
              WHERE iti.transfer_order_id = ito.id AND pi.picking_order_id = ${order.id}
            )`
    );
    if (reopenedTransfers.length > 0) {
      await queryRun(
        tx,
        sql`UPDATE internal_transfer_orders SET status = 'allocated', last_update_date = ${now()}
            WHERE id IN (${sql.join(reopenedTransfers.map((t) => sql`${t.id}`), sql`, `)})`
      );
      for (const t of reopenedTransfers) {
        await logTransition(tx, {
          entityType: "internal_transfer_order",
          entityId: t.id,
          fromState: "finished",
          toState: "allocated",
          actorId: input.actorId,
          metadata: { reason: "picking order reset reopened the diverted transfer" },
        });
        await emitEvent(tx, {
          type: "internal-transfer.updated",
          topics: ["/internal-transfer-orders"],
          data: { transferOrderId: t.id, status: "allocated", actorId: input.actorId },
        });
      }
    }

    // Boxes owned by this order go too; packages of OTHER orders packed into
    // them (cross-order packing) are unboxed first so their order keeps them.
    await queryRun(
      tx,
      sql`UPDATE picking_packages SET shipping_box_id = NULL, verified = false, last_update_date = ${now()}
          WHERE shipping_box_id IN (SELECT id FROM shipping_boxes WHERE picking_order_id = ${order.id})`
    );
    await queryRun(
      tx,
      sql`DELETE FROM shipping_box_items
          WHERE shipping_box_id IN (SELECT id FROM shipping_boxes WHERE picking_order_id = ${order.id})`
    );
    // Pack scan rows (pack-at-verify 2026-11-21): this order's own scans plus
    // cross-order scans packed into this order's boxes — both vanish with the
    // reset (the boxes are deleted below; leftover rows would FK-fail the box
    // delete and duplicate-guard the re-test).
    await queryRun(
      tx,
      sql`DELETE FROM pack_scans
          WHERE picking_order_id = ${order.id}
             OR shipping_box_id IN (SELECT id FROM shipping_boxes WHERE picking_order_id = ${order.id})`
    );
    const boxes = await queryRun(tx, sql`DELETE FROM shipping_boxes WHERE picking_order_id = ${order.id}`);

    const at = now();
    await queryRun(
      tx,
      sql`UPDATE picking_items SET picked_qty = 0, status = 'pending', last_update_date = ${at}
          WHERE picking_order_id = ${order.id} AND status <> 'cancelled'`
    );
    await queryRun(
      tx,
      sql`UPDATE picking_orders
          SET status = 'pending',
              working_by = NULL,
              working_at = NULL,
              labeling_pending = false,
              labeling_done_at = NULL,
              labeling_done_by = NULL,
              label_printing_pending = false,
              label_printing_done_at = NULL,
              label_printing_done_by = NULL,
              label_check_pending = false,
              packaged_at = NULL,
              packaged_by = NULL,
              pack_confirmed_at = NULL,
              pack_confirmed_by = NULL,
              packed_weight = NULL,
              packed_box_count = NULL,
              packed_pallet_count = NULL,
              packed_input_box_count = NULL,
              packed_carts = NULL,
              shipped_at = NULL,
              shipped_by = NULL,
              issue_reason = NULL,
              issue_qty = NULL,
              issue_pack_size = NULL,
              issue_note = NULL,
              issue_remark = NULL,
              issue_reported_at = NULL,
              issue_reported_by = NULL,
              last_update_date = ${at}
          WHERE id = ${order.id}`
    );
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: order.status,
      toState: "pending",
      actorId: input.actorId,
      metadata: { reset: true, packagesRemoved: packages.length, boxesRemoved: boxes.changes },
    });
    await emitEvent(tx, {
      type: "picking_order.updated",
      topics: ["/picking-orders"],
      data: { id: order.id, orderNo: order.orderNo, actorId: input.actorId },
    });
    return {
      id: order.id,
      orderNo: order.orderNo,
      status: "pending",
      previousStatus: order.status,
      packagesRemoved: packages.length,
      boxesRemoved: boxes.changes,
    };
  });
}

// --- admin audit logs (2026-07-27 design) --------------------------------------

export interface TransactionLogRow {
  id: string;
  entityType: string;
  entityId: string;
  fromState: string | null;
  toState: string;
  actorId: string | null;
  actorName: string | null;
  metadata: Record<string, unknown>;
  createdDate: Date;
}

/** Server-paging params for the order audit-log lists (same convention as
 *  the CRUD routes: page 1-based, pageSize default 50 max 200). */
export interface OrderLogsParams {
  page?: number;
  pageSize?: number;
  q?: string;
  sort?: string;
  dir?: "asc" | "desc";
}

export interface OrderLogsPage {
  rows: TransactionLogRow[];
  total: number;
}

const LOG_SORTS: Record<string, SQL> = {
  createdDate: sql`tl.created_date`,
  actorName: sql`u.display_name`,
  toState: sql`tl.to_state`,
};

/** Shared SELECT/ORDER BY helpers for the order-log queries. `where` already
 *  scopes the rows to one order; `q` adds the ILIKE search predicate. */
export function logsQueryParts(params: OrderLogsParams | undefined, scope: SQL) {
  const q = params?.q?.trim();
  const like = `%${(q ?? "").replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const where = q
    ? sql`(${scope}) AND (u.display_name ILIKE ${like} OR tl.from_state ILIKE ${like} OR tl.to_state ILIKE ${like} OR tl.entity_type ILIKE ${like} OR tl.metadata::text ILIKE ${like})`
    : scope;
  const col = LOG_SORTS[params?.sort ?? ""] ?? LOG_SORTS.createdDate;
  const dir = params?.dir === "asc" ? sql`ASC` : sql`DESC`;
  return { where, orderBy: sql`ORDER BY ${col} ${dir} NULLS LAST, tl.id ${dir}` };
}

/** Audit trail for one picking order: order-level rows plus the rows logged
 *  against its items, packages, and shipping boxes, newest first by default.
 *  With `params.page` set returns `{ rows, total }` (LIMIT/OFFSET + COUNT
 *  over the same WHERE); otherwise the full array. 404 when the order does
 *  not exist. */
export async function listPickingOrderLogs(
  db: AppDb,
  orderId: string,
  params?: OrderLogsParams
): Promise<TransactionLogRow[] | OrderLogsPage> {
  const order = await queryGet<{ id: string }>(db, sql`SELECT id FROM picking_orders WHERE id = ${orderId}`);
  if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
  const { where, orderBy } = logsQueryParts(
    params,
    sql`(tl.entity_type = 'picking_order' AND tl.entity_id = ${orderId})
        OR (tl.entity_type = 'picking_item' AND tl.entity_id IN (
              SELECT id FROM picking_items WHERE picking_order_id = ${orderId}))
        OR (tl.entity_type = 'picking_package' AND tl.entity_id IN (
              SELECT id FROM picking_packages WHERE picking_order_id = ${orderId}))
        OR (tl.entity_type = 'shipping_box' AND tl.entity_id IN (
              SELECT id FROM shipping_boxes WHERE picking_order_id = ${orderId}))`
  );
  const from = sql`FROM transaction_logs tl LEFT JOIN users u ON u.id = tl.actor_id WHERE ${where}`;
  if (params?.page !== undefined) {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 50));
    const [rows, count] = await Promise.all([
      queryAll<TransactionLogRow>(
        db,
        sql`SELECT tl.id, tl.entity_type AS "entityType", tl.entity_id AS "entityId",
                   tl.from_state AS "fromState", tl.to_state AS "toState",
                   tl.actor_id AS "actorId", u.display_name AS "actorName",
                   tl.metadata, tl.created_date AS "createdDate"
            ${from} ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`
      ),
      queryGet<{ total: number }>(db, sql`SELECT COUNT(*)::int AS total ${from}`),
    ]);
    return { rows, total: count?.total ?? 0 };
  }
  return queryAll<TransactionLogRow>(
    db,
    sql`SELECT tl.id, tl.entity_type AS "entityType", tl.entity_id AS "entityId",
               tl.from_state AS "fromState", tl.to_state AS "toState",
               tl.actor_id AS "actorId", u.display_name AS "actorName",
               tl.metadata, tl.created_date AS "createdDate"
        ${from} ${orderBy}`
  );
}
