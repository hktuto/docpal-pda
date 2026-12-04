import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppDb } from "../db.js";
import { dateCodeFormat } from "../config.js";
import { normalizePartNo } from "../decode/codecs.js";
import { toCanonicalDateCode } from "./dateCode.js";
import { emitEvent } from "./events.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { allocateForPickingOrder, workLockExpiry } from "./allocate.js";
import {
  loadInternalTransferItemAvailability,
  type InternalTransferItemAvailability,
} from "./internalTransferAvailability.js";
import { syncTransferPutAwayTask } from "./internalTransferPutAway.js";
import {
  assertActor,
  commitTransferScan,
  debitResolvedTransferSource,
  finishInternalTransferOrderTx,
  loadTransferForWrite,
  resolveAllocationRowSource,
  shelveTransferPackagePortionTx,
  type ScanAllocRow,
  type ScanPortion,
  type TransferOrderState,
  type TransferShelvablePackage,
} from "./internalTransferPicking.js";
import { logTransition, recomputeLot } from "./picking.js";
import { internalTransferBatchReceipts } from "./schema/index.js";

export type InternalTransferBatchMode = "all" | "qr" | "manual";

export interface InternalTransferBatchEntryInput {
  entryId: string;
  groupKey: string;
  mode: InternalTransferBatchMode;
  qty: number;
  partNo?: string | null;
  wclItemNo?: string | null;
  sourceShelfCode?: string | null;
  sourceBoxId?: string | null;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
}

export interface InternalTransferBatchRequest {
  batchId: string;
  destinationShelfCode: string;
  entries: InternalTransferBatchEntryInput[];
}

export interface InternalTransferBatchCommitRequest extends InternalTransferBatchRequest {
  planHash: string;
}

export interface InternalTransferBatchSplit {
  entryId: string;
  mode: InternalTransferBatchMode;
  groupKey: string;
  transferItemId: string;
  lineNumber: number | null;
  qty: number;
  sourceKind: "package" | "allocation";
  packageId: string | null;
  allocationId: string | null;
  reservationLotId: string | null;
  sourceType: string;
  sourceId: string;
  sourcePortionId: string | null;
  sourceShelfCode: string | null;
  sourceBoxId: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  brand: string | null;
}

export interface InternalTransferBatchPreviewResult {
  orderId: string;
  batchId: string;
  planHash: string;
  destinationShelfCode: string;
  totalQty: number;
  willAutoFinish: boolean;
  splits: InternalTransferBatchSplit[];
}

export interface InternalTransferBatchCommitResult {
  orderId: string;
  batchId: string;
  planHash: string;
  destinationShelfCode: string;
  totalQty: number;
  newlyPickedQty: number;
  orderStatus: string;
  autoFinished: boolean;
  remainingUnshelvedQty: number;
  packageIdsByEntry: Record<string, string[]>;
}

interface AllocationCandidate extends ScanAllocRow {
  createdDate: Date | string;
  sourceDateCode: string | null;
}

interface PackageState {
  pkg: TransferShelvablePackage;
  remaining: number;
}

interface AllocationState {
  allocation: AllocationCandidate;
  remaining: number;
}

interface ItemPlanState {
  item: InternalTransferItemAvailability;
  packages: PackageState[];
  allocations: AllocationState[];
  newlyPickedQty: number;
  existingShelvedQty: number;
}

interface BatchPlan extends InternalTransferBatchPreviewResult {
  request: InternalTransferBatchRequest;
  order: TransferOrderState;
  states: ItemPlanState[];
}

interface ReceiptRow {
  id: string;
  transferOrderId: string;
  actorId: string;
  requestHash: string;
  response: InternalTransferBatchCommitResult;
  promisedOrderIds: string[];
}

function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function requiredText(value: string | null | undefined, message: string, max = 160): string {
  const result = text(value);
  if (!result || result.length > max) throw new HTTPException(400, { message });
  return result;
}

function normalizeRequest(input: InternalTransferBatchRequest): InternalTransferBatchRequest {
  if (!Array.isArray(input.entries) || input.entries.length === 0) {
    throw new HTTPException(400, { message: "batch_empty" });
  }
  const batchId = requiredText(input.batchId, "batch_id_required", 100);
  const destinationShelfCode = requiredText(input.destinationShelfCode, "shelfCode is required", 160);
  const entryIds = new Set<string>();
  const entries = input.entries.map((entry): InternalTransferBatchEntryInput => {
    const entryId = requiredText(entry.entryId, "entry_id_required", 100);
    if (entryIds.has(entryId)) throw new HTTPException(400, { message: "duplicate_batch_entry" });
    entryIds.add(entryId);
    if (!["all", "qr", "manual"].includes(entry.mode)) {
      throw new HTTPException(400, { message: "invalid_batch_entry_mode" });
    }
    if (!Number.isInteger(entry.qty) || entry.qty <= 0) {
      throw new HTTPException(400, { message: "qty_must_be_positive_integer" });
    }
    const normalized: InternalTransferBatchEntryInput = {
      entryId,
      groupKey: requiredText(entry.groupKey, "batch_group_required", 240),
      mode: entry.mode,
      qty: entry.qty,
      partNo: text(entry.partNo),
      wclItemNo: text(entry.wclItemNo),
      sourceShelfCode: text(entry.sourceShelfCode),
      sourceBoxId: text(entry.sourceBoxId),
      dateCode: text(entry.dateCode),
      lotCode: text(entry.lotCode),
      coo: text(entry.coo),
      cow: text(entry.cow),
    };
    if (entry.mode === "qr" && !normalized.partNo && !normalized.wclItemNo) {
      throw new HTTPException(400, { message: "qr_identity_required" });
    }
    return normalized;
  });
  return { batchId, destinationShelfCode, entries };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

async function readOrder(db: DbOrTx, transferOrderId: string): Promise<TransferOrderState> {
  const order = await queryGet<TransferOrderState>(
    db,
    sql`SELECT ito.id, ito.status, ito.order_no AS "orderNo",
               ito.from_org_id AS "fromOrgId", ito.from_sub_inventory_code AS "fromSubInventoryCode",
               ito.additional_data ->> 'po_no' AS "poNo",
               ito.to_org_id AS "toOrgId", ito.to_sub_inventory_code AS "toSubInventoryCode",
               ito.picking_order_id AS "pickingOrderId", ito.issue_reason AS "issueReason",
               ito.working_by AS "workingBy", ito.working_at AS "workingAt"
        FROM internal_transfer_orders ito WHERE ito.id = ${transferOrderId}`
  );
  if (!order) throw new HTTPException(404, { message: "transfer_order_not_found" });
  return order;
}

function assertOrderBatchable(order: TransferOrderState): void {
  if (!["allocated", "picking", "issue", "finished"].includes(order.status)) {
    throw new HTTPException(409, { message: "transfer_order_not_open" });
  }
}

function identityMatches(
  entry: InternalTransferBatchEntryInput,
  item: InternalTransferItemAvailability
): boolean {
  const keys = [entry.partNo]
    .filter((value): value is string => Boolean(value))
    .map(normalizePartNo);
  if (entry.wclItemNo) {
    return item.wclItemNo !== null && normalizePartNo(item.wclItemNo) === normalizePartNo(entry.wclItemNo);
  }
  return item.wclItemNo === null
    ? keys.includes(normalizePartNo(item.partNo))
    : keys.includes(normalizePartNo(item.partNo)) || keys.includes(normalizePartNo(item.wclItemNo));
}

function portionMatches(
  entry: InternalTransferBatchEntryInput,
  canonicalDate: string | null,
  portion: Pick<ScanPortion, "dateCode" | "lotCode" | "coo" | "cow">
): boolean {
  if (entry.mode === "all") return true;
  if (canonicalDate) {
    if (entry.mode === "manual") {
      if (portion.dateCode !== canonicalDate) return false;
    } else if (portion.dateCode !== null && portion.dateCode < canonicalDate) {
      // Real-label rule: a scanned code equal to or older than the record is
      // compatible; a newer scan cannot consume an older lot.
      return false;
    }
  }
  if (entry.lotCode && portion.lotCode?.trim() && portion.lotCode !== entry.lotCode) return false;
  if (entry.coo && portion.coo?.trim() && portion.coo.toUpperCase() !== entry.coo.toUpperCase()) return false;
  if (entry.cow && portion.cow?.trim() && portion.cow.toUpperCase() !== entry.cow.toUpperCase()) return false;
  return true;
}

function quantityError(entry: InternalTransferBatchEntryInput, covered: number): never {
  const error = entry.mode === "all" ? "batch_qty_exceeds_shelfable" : "batch_no_compatible_stock";
  throw new HTTPException(409, {
    message: error,
    res: new Response(
      JSON.stringify({ error, entryId: entry.entryId, requestedQty: entry.qty, compatibleQty: covered }),
      { status: 409, headers: { "content-type": "application/json" } }
    ),
  });
}

async function buildBatchPlan(
  db: DbOrTx,
  order: TransferOrderState,
  rawRequest: InternalTransferBatchRequest
): Promise<BatchPlan> {
  assertOrderBatchable(order);
  const request = normalizeRequest(rawRequest);
  const shelf = await queryGet<{ code: string }>(
    db,
    sql`SELECT code FROM shelves WHERE code = ${request.destinationShelfCode}`
  );
  if (!shelf) throw new HTTPException(404, { message: "shelf_not_found" });

  const items = await loadInternalTransferItemAvailability(db, order.id);
  const allocations = await queryAll<AllocationCandidate>(
    db,
    sql`SELECT ita.id, ita.transfer_item_id AS "transferItemId", ita.qty,
               ita.inventory_lot_id AS "inventoryLotId",
               ita.receiving_invoice_item_id AS "receivingInvoiceItemId",
               ita.receiving_order_id AS "receivingOrderId", ita.created_date AS "createdDate",
               COALESCE(il.date_code, rii.date_code) AS "sourceDateCode"
        FROM internal_transfer_allocations ita
        JOIN internal_transfer_items iti ON iti.id = ita.transfer_item_id
        LEFT JOIN inventory_lots il ON il.id = ita.inventory_lot_id
        LEFT JOIN receiving_invoice_items rii ON rii.id = ita.receiving_invoice_item_id
        WHERE iti.transfer_order_id = ${order.id} AND ita.qty > 0
        ORDER BY ita.created_date, ita.id`
  );
  // Lot codes are stored canonical; receiving-enclave item codes are label
  // format — canonicalize the dock-sourced rows so the FIFO date sort below
  // (and portionMatches) compares one format (BUG-069).
  const fmt = dateCodeFormat();
  for (const a of allocations) {
    if (a.inventoryLotId === null) a.sourceDateCode = toCanonicalDateCode(a.sourceDateCode, fmt);
  }
  const packages = await queryAll<TransferShelvablePackage>(
    db,
    sql`SELECT itp.id, itp.transfer_item_id AS "transferItemId", itp.transfer_order_id AS "transferOrderId",
               iti.part_no AS "partNo", iti.wcl_item_no AS "wclItemNo",
               itp.source_type AS "sourceType", itp.source_id AS "sourceId", itp.qty,
               itp.date_code AS "dateCode", itp.lot_code AS "lotCode", itp.coo, itp.cow,
               itp.created_date AS "createdDate"
        FROM internal_transfer_packages itp
        JOIN internal_transfer_items iti ON iti.id = itp.transfer_item_id
        WHERE itp.transfer_order_id = ${order.id}
          AND itp.picking_package_id IS NULL AND itp.shelf_code IS NULL AND itp.qty > 0
        ORDER BY itp.created_date, itp.id`
  );

  const states: ItemPlanState[] = items.map((item) => {
    let packageProtection = order.status === "finished" ? 0 : Math.min(item.unshelvedQty, item.promisedQty);
    const itemPackages = packages
      .filter((pkg) => pkg.transferItemId === item.id)
      .map((pkg) => {
        const protectedQty = Math.min(pkg.qty, packageProtection);
        packageProtection -= protectedQty;
        return { pkg, remaining: pkg.qty - protectedQty };
      });
    let allocationProtection = order.status === "finished" ? 0 : Math.max(0, item.promisedQty - item.unshelvedQty);
    const itemAllocations = allocations
      .filter((allocation) => allocation.transferItemId === item.id)
      .map((allocation) => {
        const protectedQty = Math.min(allocation.qty, allocationProtection);
        allocationProtection -= protectedQty;
        return { allocation, remaining: allocation.qty - protectedQty };
      })
      .sort((a, b) => {
        const ad = a.allocation.sourceDateCode;
        const bd = b.allocation.sourceDateCode;
        if (ad !== bd) {
          if (ad === null) return 1;
          if (bd === null) return -1;
          return ad < bd ? -1 : 1;
        }
        return 0;
      });
    if (order.status === "finished") {
      for (const allocation of itemAllocations) allocation.remaining = 0;
    }
    return { item, packages: itemPackages, allocations: itemAllocations, newlyPickedQty: 0, existingShelvedQty: 0 };
  });
  const stateById = new Map(states.map((state) => [state.item.id, state]));
  const groups = new Map<string, ItemPlanState[]>();
  for (const state of states) {
    const list = groups.get(state.item.groupKey) ?? [];
    list.push(state);
    groups.set(state.item.groupKey, list);
  }

  const splits: InternalTransferBatchSplit[] = [];
  const selectedByGroup = new Map<string, number>();
  const allGroups = new Set<string>();
  for (const entry of request.entries) {
    if (entry.mode === "all") {
      if (allGroups.has(entry.groupKey)) throw new HTTPException(400, { message: "duplicate_all_entry" });
      allGroups.add(entry.groupKey);
    }
    const group = groups.get(entry.groupKey);
    if (!group) throw new HTTPException(404, { message: "batch_group_not_found" });
    const eligibleItems = entry.mode === "qr" ? group.filter((state) => identityMatches(entry, state.item)) : group;
    if (eligibleItems.length === 0) throw new HTTPException(409, { message: "batch_item_mismatch" });
    const canonicalDate = toCanonicalDateCode(entry.dateCode, dateCodeFormat());
    let left = entry.qty;

    for (const state of eligibleItems) {
      if (left <= 0) break;
      for (const packageState of state.packages) {
        if (left <= 0) break;
        if (packageState.remaining <= 0) continue;
        const pkg = packageState.pkg;
        if (!portionMatches(entry, canonicalDate, pkg)) continue;
        const take = Math.min(packageState.remaining, left);
        packageState.remaining -= take;
        state.existingShelvedQty += take;
        left -= take;
        splits.push({
          entryId: entry.entryId,
          mode: entry.mode,
          groupKey: entry.groupKey,
          transferItemId: state.item.id,
          lineNumber: state.item.lineNumber,
          qty: take,
          sourceKind: "package",
          packageId: pkg.id,
          allocationId: null,
          reservationLotId: null,
          sourceType: pkg.sourceType,
          sourceId: pkg.sourceId,
          sourcePortionId: null,
          sourceShelfCode: null,
          sourceBoxId: null,
          dateCode: pkg.dateCode,
          lotCode: pkg.lotCode,
          coo: pkg.coo,
          cow: pkg.cow,
          brand: state.item.brand,
        });
      }

      for (const allocationState of state.allocations) {
        if (left <= 0) break;
        if (allocationState.remaining <= 0) continue;
        const take = Math.min(allocationState.remaining, left);
        let portions: ScanPortion[];
        try {
          portions = await resolveAllocationRowSource(
            db,
            state.item,
            order,
            allocationState.allocation,
            take,
            {
              // Normal batches resolve the allocated source automatically;
              // physical source verification belongs to Advanced legacy picks.
              trustedSkipSourceScan: true,
              portionMatches: (portion) => portionMatches(entry, canonicalDate, portion),
            }
          );
        } catch (error) {
          // A filtered order-level dock allocation may have no compatible
          // lines; another eligible allocation can still cover the entry.
          if (error instanceof HTTPException && error.message === "label_batch_mismatch") continue;
          throw error;
        }
        if (portions.length === 0) continue;
        const resolvedQty = portions.reduce((sum, portion) => sum + portion.qty, 0);
        if (resolvedQty !== take) throw new HTTPException(409, { message: "label_batch_mismatch" });
        allocationState.remaining -= take;
        state.newlyPickedQty += take;
        left -= take;
        for (const portion of portions) {
          splits.push({
            entryId: entry.entryId,
            mode: entry.mode,
            groupKey: entry.groupKey,
            transferItemId: state.item.id,
            lineNumber: state.item.lineNumber,
            qty: portion.qty,
            sourceKind: "allocation",
            packageId: null,
            allocationId: allocationState.allocation.id,
            reservationLotId: allocationState.allocation.inventoryLotId,
            sourceType: portion.sourceType,
            sourceId: portion.sourceId,
            sourcePortionId: portion.receivingInvoiceItemId,
            sourceShelfCode: portion.shelfCode,
            sourceBoxId: portion.boxId,
            dateCode: portion.dateCode,
            lotCode: portion.lotCode,
            coo: portion.coo,
            cow: portion.cow,
            brand: state.item.brand,
          });
        }
      }
    }
    if (left > 0) quantityError(entry, entry.qty - left);
    selectedByGroup.set(entry.groupKey, (selectedByGroup.get(entry.groupKey) ?? 0) + entry.qty);
  }

  // `all` is an exact remainder captured by the operator, not a live request to
  // consume whatever happens to remain at commit time.
  for (const entry of request.entries) {
    if (entry.mode !== "all") continue;
    const initial = (groups.get(entry.groupKey) ?? []).reduce((sum, state) => sum + state.item.shelfableQty, 0);
    if ((selectedByGroup.get(entry.groupKey) ?? 0) !== initial) {
      throw new HTTPException(409, { message: "batch_all_quantity_changed" });
    }
  }

  const active = order.status !== "finished";
  const willAutoFinish = active && states.length > 0 && states.every((state) => {
    const item = state.item;
    const finalPicked = item.unshelvedQty + item.divertedQty + item.shelvedQty + state.newlyPickedQty;
    const finalUnshelved = item.unshelvedQty - state.existingShelvedQty;
    return finalPicked >= item.qty && finalUnshelved >= item.promisedQty;
  });
  const totalQty = splits.reduce((sum, split) => sum + split.qty, 0);
  const base = {
    orderId: order.id,
    batchId: request.batchId,
    destinationShelfCode: request.destinationShelfCode,
    totalQty,
    willAutoFinish,
    splits,
  };
  const planHash = hash({
    version: 1,
    ...base,
    entries: request.entries,
    orderStatus: order.status,
    items: states.map((state) => ({
      id: state.item.id,
      qty: state.item.qty,
      status: state.item.status,
      allocationQty: state.item.allocationQty,
      unshelvedQty: state.item.unshelvedQty,
      divertedQty: state.item.divertedQty,
      shelvedQty: state.item.shelvedQty,
      promisedQty: state.item.promisedQty,
      shelfableQty: state.item.shelfableQty,
    })),
  });
  return { ...base, planHash, request, order, states };
}

export async function previewInternalTransferBatch(
  db: AppDb,
  transferOrderId: string,
  input: InternalTransferBatchRequest
): Promise<InternalTransferBatchPreviewResult> {
  const order = await readOrder(db, transferOrderId);
  const plan = await buildBatchPlan(db, order, input);
  return {
    orderId: plan.orderId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    destinationShelfCode: plan.destinationShelfCode,
    totalQty: plan.totalQty,
    willAutoFinish: plan.willAutoFinish,
    splits: plan.splits,
  };
}

function scanPortion(split: InternalTransferBatchSplit): ScanPortion {
  return {
    sourceType: split.sourceType as ScanPortion["sourceType"],
    sourceId: split.sourceId,
    qty: split.qty,
    dateCode: split.dateCode,
    lotCode: split.lotCode,
    coo: split.coo,
    cow: split.cow,
    inventoryLotId: split.sourceType === "inventory_lot" ? split.sourceId : null,
    shelfCode: split.sourceShelfCode,
    boxId: split.sourceBoxId,
    receivingInvoiceItemId: split.sourcePortionId,
  };
}

async function executeBatchPlan(
  tx: DbOrTx,
  plan: BatchPlan,
  actorId: string
): Promise<{ result: InternalTransferBatchCommitResult; promisedOrderIds: string[] }> {
  const { order, request } = plan;
  const startingStatus = order.status;
  const stateById = new Map(plan.states.map((state) => [state.item.id, state]));
  const entryById = new Map(request.entries.map((entry) => [entry.entryId, entry]));
  const packageIdsByEntry: Record<string, string[]> = Object.fromEntries(request.entries.map((entry) => [entry.entryId, []]));
  let newlyPickedQty = 0;

  for (const split of plan.splits) {
    const state = stateById.get(split.transferItemId)!;
    const entry = entryById.get(split.entryId)!;
    const auditMetadata = { batchId: request.batchId, entryId: split.entryId, entryMode: split.mode };
    if (split.sourceKind === "package") {
      const pkg = state.packages.find((candidate) => candidate.pkg.id === split.packageId)?.pkg;
      if (!pkg) throw new HTTPException(409, { message: "transfer_package_state_changed" });
      const shelved = await shelveTransferPackagePortionTx(tx, order, pkg, split.qty, {
        actorId,
        destinationShelfCode: request.destinationShelfCode,
        auditMetadata,
      });
      packageIdsByEntry[split.entryId]!.push(shelved.packageId);
      continue;
    }

    const portion = scanPortion(split);
    await debitResolvedTransferSource(tx, portion);
    const shrunk = await queryRun(
      tx,
      sql`UPDATE internal_transfer_allocations SET qty = qty - ${split.qty}, last_update_date = ${now()}
          WHERE id = ${split.allocationId} AND transfer_item_id = ${split.transferItemId} AND qty >= ${split.qty}`
    );
    if (shrunk.changes === 0) throw new HTTPException(409, { message: "scanned_qty_exceeds_allocation" });
    if (split.reservationLotId) await recomputeLot(tx, split.reservationLotId);
    const created = await commitTransferScan(
      tx,
      { id: state.item.id, transferOrderId: order.id, partNo: state.item.partNo },
      order,
      [portion],
      {
        actorId,
        dateCode: entry.dateCode,
        lotCode: entry.lotCode,
        coo: entry.coo,
        cow: entry.cow,
      },
      [split.allocationId!],
      split.qty,
      auditMetadata
    );
    order.status = "picking";
    newlyPickedQty += split.qty;
    const at = now();
    for (let index = 0; index < created.packageIds.length; index += 1) {
      const packageId = created.packageIds[index]!;
      const newPackage: TransferShelvablePackage = {
        id: packageId,
        transferItemId: state.item.id,
        transferOrderId: order.id,
        partNo: state.item.partNo,
        wclItemNo: state.item.wclItemNo,
        sourceType: portion.sourceType,
        sourceId: portion.sourceId,
        qty: portion.qty,
        dateCode: portion.dateCode ?? toCanonicalDateCode(entry.dateCode, dateCodeFormat()),
        lotCode: portion.lotCode ?? entry.lotCode ?? null,
        coo: portion.coo ?? entry.coo ?? null,
        cow: portion.cow ?? entry.cow ?? null,
        createdDate: at,
      };
      const shelved = await shelveTransferPackagePortionTx(tx, order, newPackage, portion.qty, {
        actorId,
        destinationShelfCode: request.destinationShelfCode,
        auditMetadata,
      });
      packageIdsByEntry[split.entryId]!.push(shelved.packageId);
    }
  }

  let promisedOrderIds: string[] = [];
  if (plan.willAutoFinish) {
    const finished = await finishInternalTransferOrderTx(tx, order.id, actorId);
    promisedOrderIds = finished.promisedOrderIds;
    order.status = "finished";
  }
  await syncTransferPutAwayTask(tx, { transferOrderId: order.id });
  // New picks were recomputed by commitTransferScan before optional finish.
  // Do not recompute after finish: its promised-package consumption is a
  // materialization handoff, not an un-pick of historical transfer progress.
  const remaining = await queryGet<{ qty: number }>(
    tx,
    sql`SELECT COALESCE(SUM(qty), 0)::int AS qty FROM internal_transfer_packages
        WHERE transfer_order_id = ${order.id} AND shelf_code IS NULL AND picking_package_id IS NULL`
  );
  const result: InternalTransferBatchCommitResult = {
    orderId: order.id,
    batchId: request.batchId,
    planHash: plan.planHash,
    destinationShelfCode: request.destinationShelfCode,
    totalQty: plan.totalQty,
    newlyPickedQty,
    orderStatus: order.status,
    autoFinished: plan.willAutoFinish,
    remainingUnshelvedQty: remaining?.qty ?? 0,
    packageIdsByEntry,
  };
  await logTransition(tx, {
    entityType: "internal_transfer_order",
    entityId: order.id,
    fromState: startingStatus,
    toState: order.status,
    actorId,
    metadata: {
      action: "batch_shelve",
      batchId: request.batchId,
      destinationShelfCode: request.destinationShelfCode,
      entries: request.entries,
      splits: plan.splits,
      autoFinished: plan.willAutoFinish,
    },
  });
  await emitEvent(tx, {
    type: "internal-transfer.updated",
    topics: ["/internal-transfer-orders"],
    data: { transferOrderId: order.id, action: "batch_shelve", ...result },
  });
  return { result, promisedOrderIds };
}

async function refreshPromisedOrders(db: AppDb, orderIds: string[]): Promise<void> {
  for (const orderId of orderIds) {
    try {
      await allocateForPickingOrder(db, orderId);
    } catch {
      // Existing finish semantics: physical stock stands; a later manual
      // Re-allocate can reconcile a failed scoped refresh.
    }
  }
}

async function readReceipt(db: DbOrTx, batchId: string): Promise<ReceiptRow | null> {
  return (await queryGet<ReceiptRow>(
    db,
    sql`SELECT id, transfer_order_id AS "transferOrderId", actor_id AS "actorId",
               request_hash AS "requestHash", response,
               promised_order_ids AS "promisedOrderIds"
        FROM internal_transfer_batch_receipts WHERE id = ${batchId}`
  )) ?? null;
}

function validateReceipt(
  receipt: ReceiptRow,
  input: { transferOrderId: string; actorId: string; requestHash: string }
): void {
  if (
    receipt.transferOrderId !== input.transferOrderId ||
    receipt.actorId !== input.actorId ||
    receipt.requestHash !== input.requestHash
  ) {
    throw new HTTPException(409, { message: "batch_id_reused" });
  }
}

export async function commitInternalTransferBatch(
  db: AppDb,
  transferOrderId: string,
  actorId: string,
  rawInput: InternalTransferBatchCommitRequest
): Promise<InternalTransferBatchCommitResult> {
  const request = normalizeRequest(rawInput);
  const planHash = requiredText(rawInput.planHash, "plan_hash_required", 128);
  const requestHash = hash({ version: 1, transferOrderId, actorId, request, planHash });

  const existing = await readReceipt(db, request.batchId);
  if (existing) {
    validateReceipt(existing, { transferOrderId, actorId, requestHash });
    await refreshPromisedOrders(db, existing.promisedOrderIds ?? []);
    return existing.response;
  }

  const committed = await db.transaction(async (tx) => {
    const order = await loadTransferForWrite(tx, transferOrderId);
    const replay = await readReceipt(tx, request.batchId);
    if (replay) {
      validateReceipt(replay, { transferOrderId, actorId, requestHash });
      return { replay };
    }
    await assertActor(tx, actorId);
    assertOrderBatchable(order);
    if (
      order.status !== "finished" &&
      order.workingBy &&
      order.workingBy !== actorId &&
      order.workingAt &&
      order.workingAt >= workLockExpiry()
    ) {
      throw new HTTPException(409, {
        message: "lock_held",
        res: new Response(JSON.stringify({ error: "lock_held", holderId: order.workingBy }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      });
    }
    let plan: BatchPlan;
    try {
      plan = await buildBatchPlan(tx, order, request);
    } catch (error) {
      const driftErrors = new Set([
        "batch_qty_exceeds_shelfable",
        "batch_all_quantity_changed",
        "batch_no_compatible_stock",
        "batch_item_mismatch",
        "batch_group_not_found",
        "label_batch_mismatch",
        "insufficient_lot_qty",
        "receiving_source_qty_not_available",
        "no_stock_at_scanned_shelf",
        "shelf_not_found",
      ]);
      if (error instanceof HTTPException && driftErrors.has(error.message)) {
        throw new HTTPException(409, { message: "plan_changed" });
      }
      throw error;
    }
    if (plan.planHash !== planHash) throw new HTTPException(409, { message: "plan_changed" });
    const executed = await executeBatchPlan(tx, plan, actorId);
    await tx.insert(internalTransferBatchReceipts).values({
      id: request.batchId,
      transferOrderId,
      actorId,
      requestHash,
      response: executed.result,
      promisedOrderIds: executed.promisedOrderIds,
    });
    return executed;
  });

  if ("replay" in committed) {
    await refreshPromisedOrders(db, committed.replay.promisedOrderIds ?? []);
    return committed.replay.response;
  }
  await refreshPromisedOrders(db, committed.promisedOrderIds);
  return committed.result;
}
