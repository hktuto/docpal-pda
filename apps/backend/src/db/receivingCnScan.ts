import { createHash } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { transactionLogs, receivingCnScanEvents } from "./schema/index.js";
import { emitEvent } from "./events.js";
import { cnOrderPair } from "./receivingCn.js";
import { assigneeFilter } from "./user-scope.js";
import { normalizePartNo } from "../decode/codecs.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { missingRequiredFields, requiredFieldsConflict, requiredFieldsForBrands, type RequiredField } from "./requiredFields.js";
import { bumpCnScanRevision, lockCnScanningOrder } from "./cnScanConcurrency.js";
import { businessDateText } from "./dates.js";
import { kickCnGitConfirm } from "./receivingCnGitConfirm.js";

// CN receiving scan (收貨掃描): every operator shares the existing order. All
// mutations serialize on its row; additive scans recalculate after the lock,
// while corrections/finalize also verify the revision the operator reviewed.

export interface CnScanTaskRow {
  id: string;
  batchNo: string;
  invoiceNos: string | null;
  /** Date-only YYYY-MM-DD (delivery_date holds a UTC wall-clock timestamp;
   *  selects render ::date::text so clients never shift days). */
  deliveryDate: string | null;
  orgId: number;
  itemCount: number;
  resolvedCount: number;
  assignee: string | null;
  createdDate: Date;
}

export async function listCnScanTasks(db: AppDb, username?: string): Promise<CnScanTaskRow[]> {
  return queryAll<CnScanTaskRow>(
    db,
    sql`
      SELECT
        ro.id, ro.batch_no AS "batchNo",
        string_agg(DISTINCT ri.invoice_no, ', ') AS "invoiceNos",
        ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate",
        ro.org_id AS "orgId",
        COUNT(rii.id)::int AS "itemCount",
        COUNT(rii.id) FILTER (WHERE rii.scan_status IS NOT NULL)::int AS "resolvedCount",
        ro.assignee,
        ro.created_date AS "createdDate"
      FROM receiving_orders_cn ro
      JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
      JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
      WHERE ro.status = 'scanning'
      ${assigneeFilter(sql`ro.assignee`, username)}
      GROUP BY ro.id
      ORDER BY ro.created_date ASC, ro.id
    `
  );
}

export interface CnScanItemRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  invoiceNo: string | null;
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  orgId: number;
  subInventoryCode: string | null;
  scanStatus: string | null;
  scanQty: number | null;
  scanReason: string | null;
  scanNote: string | null;
  scannedAt: Date | null;
  scannedBy: string | null;
  /** parts-master brand (brand_config key for required_fields). */
  partBrand: string | null;
}

const CN_SCAN_ITEM_SELECT = sql`
  SELECT
    rii.id, rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo",
    rii.po_no AS "poNo", rii.po_line AS "poLine", rii.line_qty AS "lineQty",
    ri.invoice_no AS "invoiceNo",
    rii.ctn_no AS "ctnNo", rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
    rii.coo, rii.cow, rii.org_id AS "orgId", rii.sub_inventory_code AS "subInventoryCode",
    rii.scan_status AS "scanStatus", rii.scan_qty AS "scanQty",
    rii.scan_reason AS "scanReason", rii.scan_note AS "scanNote",
    rii.scanned_at AS "scannedAt", rii.scanned_by AS "scannedBy",
    pm.brand AS "partBrand"
  FROM receiving_invoice_items_cn rii
  JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
  LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = rii.wcl_item_no
`;

interface CnScanningOrder {
  id: string;
  batchNo: string;
  status: string;
  orgId: number;
  /** Date-only YYYY-MM-DD (see CnScanTaskRow). */
  deliveryDate: string | null;
  dateCode: string | null;
  assignee: string | null;
  scanRevision: number;
}

async function loadCnOrder(db: DbOrTx, orderId: string): Promise<CnScanningOrder | null> {
  const row = await queryGet<CnScanningOrder>(
    db,
    sql`SELECT id, batch_no AS "batchNo", status, org_id AS "orgId",
               ${businessDateText(sql`delivery_date`)} AS "deliveryDate", date_code AS "dateCode", assignee,
               scan_revision AS "scanRevision"
        FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  return row ?? null;
}

export type CnScanEventSource = "scan" | "manual";

export interface CnScanEventRow {
  id: string;
  qty: number;
  raw: string | null;
  clientScanId: string | null;
  source: CnScanEventSource;
  serialNo: string | null;
  overQty: number;
  scannedBy: string | null;
  scannedByName: string | null;
  scannedAt: Date | null;
  takes: { itemId: string; qty: number }[];
}

export interface CnScanTaskDetail {
  order: {
    id: string;
    batchNo: string;
    status: string;
    /** Date-only YYYY-MM-DD (see CnScanTaskRow). */
    deliveryDate: string | null;
    invoiceNos: string | null;
    dateCode: string | null;
    assignee: string | null;
    scanRevision: number;
  };
  items: CnScanItemRow[];
  scanEvents: CnScanEventRow[];
}

async function readCnScanTaskDetail(
  db: DbOrTx,
  orderId: string,
  username?: string
): Promise<CnScanTaskDetail> {
  const order = await loadCnOrder(db, orderId);
  if (!order || order.status !== "scanning" || (username !== undefined && order.assignee !== null && order.assignee !== username)) {
    throw new HTTPException(404, { message: "receiving_cn_scan_task_not_found" });
  }
  const invoiceNos = (
    await queryGet<{ invoiceNos: string | null }>(
      db,
      sql`SELECT string_agg(DISTINCT invoice_no, ', ') AS "invoiceNos"
          FROM receiving_invoices_cn WHERE receiving_order_id = ${order.id}`
    )
  )?.invoiceNos ?? null;
  const items = await queryAll<CnScanItemRow>(
    db,
    sql`${CN_SCAN_ITEM_SELECT} WHERE ri.receiving_order_id = ${order.id}
        ORDER BY rii.po_no, rii.po_line, rii.id`
  );
  const scanEvents = await queryAll<CnScanEventRow>(
    db,
    sql`SELECT e.id, e.qty, e.raw, e.client_scan_id AS "clientScanId",
               e.source, e.serial_no AS "serialNo", e.over_qty AS "overQty",
               e.scanned_by AS "scannedBy", u.display_name AS "scannedByName",
               e.scanned_at AS "scannedAt", e.takes
        FROM receiving_cn_scan_events e
        LEFT JOIN users u ON u.id = e.scanned_by
        WHERE e.order_id = ${order.id} AND e.removed_at IS NULL
        ORDER BY e.scanned_at DESC, e.id DESC`
  );
  return {
    order: {
      id: order.id,
      batchNo: order.batchNo,
      status: order.status,
      deliveryDate: order.deliveryDate,
      invoiceNos,
      dateCode: order.dateCode,
      assignee: order.assignee,
      scanRevision: order.scanRevision,
    },
    items,
    scanEvents,
  };
}

/** One consistent order/items/events snapshot for revision-gated PDAs. */
export async function getCnScanTaskDetail(db: AppDb, orderId: string, username?: string): Promise<CnScanTaskDetail> {
  return db.transaction((tx) => readCnScanTaskDetail(tx, orderId, username), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

async function loadCnScanItems(db: DbOrTx, orderId: string): Promise<CnScanItemRow[]> {
  return queryAll<CnScanItemRow>(
    db,
    sql`${CN_SCAN_ITEM_SELECT} WHERE ri.receiving_order_id = ${orderId}
        ORDER BY rii.po_no, rii.po_line, rii.id`
  );
}

async function itemAudit(
  tx: DbOrTx,
  item: { id: string; partNo: string },
  toState: string,
  actorId: string | null,
  metadata: Record<string, unknown>,
  at: Date
): Promise<void> {
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "receiving_invoice_item_cn",
    entityId: item.id,
    fromState: null,
    toState,
    actorId,
    metadata: { partNo: item.partNo, ...metadata },
    createdDate: at,
  });
}

type CnScanMutation = "scan" | "flag" | "reset" | "event_remove";

async function emitItemUpdated(
  tx: DbOrTx,
  orderId: string,
  itemId: string,
  revision: number,
  mutation: CnScanMutation,
  actorId: string | null
): Promise<void> {
  await emitEvent(tx, {
    type: "receiving_cn_scan.item_updated",
    topics: ["/receiving-cn-scan-tasks", "/admin/receiving-cn"],
    data: { receivingOrderCnId: orderId, itemId, revision, mutation, actorId },
  });
}

function deriveCnCredit(lineQty: number | null, newQty: number): { scanStatus: string | null; scanReason: string | null } {
  if (newQty === 0) return { scanStatus: null, scanReason: null };
  if (lineQty === null || newQty > lineQty) return { scanStatus: "warning", scanReason: "qty_mismatch" };
  if (newQty === lineQty) return { scanStatus: "ok", scanReason: null };
  return { scanStatus: null, scanReason: null };
}

async function clearCnLineState(tx: DbOrTx, itemId: string, at: Date): Promise<void> {
  await queryRun(
    tx,
    sql`UPDATE receiving_invoice_items_cn SET
          scan_status = NULL, scan_qty = NULL, scan_reason = NULL, scan_note = NULL,
          flag_qty = NULL, scanned_by = NULL, scanned_at = NULL,
          reported_mismatch = false, mismatch_reason = NULL, mismatch_qty = NULL,
          wrong_part_no = NULL, mismatch_note = NULL, mismatch_text = NULL,
          last_update_date = ${at}
        WHERE id = ${itemId}`
  );
}

interface ActiveCnScanEvent {
  id: string;
  raw: string | null;
  takes: { itemId: string; qty: number }[];
}

/** Reverse every take once and retain the event as an idempotency tombstone. */
async function reverseCnScanEvent(
  tx: DbOrTx,
  orderId: string,
  event: ActiveCnScanEvent,
  actor: { id: string },
  at: Date,
  metadata: Record<string, unknown> = {}
): Promise<string[]> {
  const affected: string[] = [];
  for (const take of event.takes) {
    const item = await queryGet<{ id: string; partNo: string; lineQty: number | null; scanQty: number | null }>(
      tx,
      sql`SELECT rii.id, rii.part_no AS "partNo", rii.line_qty AS "lineQty", rii.scan_qty AS "scanQty"
          FROM receiving_invoice_items_cn rii
          JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
          WHERE rii.id = ${take.itemId} AND ri.receiving_order_id = ${orderId}`
    );
    if (!item) throw new HTTPException(404, { message: "receiving_invoice_item_cn_not_found" });
    const newQty = Math.max(0, (item.scanQty ?? 0) - take.qty);
    const derived = deriveCnCredit(item.lineQty, newQty);
    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items_cn SET
            scan_status = ${derived.scanStatus},
            scan_qty = ${newQty === 0 ? null : newQty},
            scan_reason = ${derived.scanReason}, scan_note = NULL, flag_qty = NULL,
            ${newQty === 0 ? sql`scanned_by = NULL, scanned_at = NULL,` : sql``}
            reported_mismatch = false, mismatch_reason = NULL, mismatch_qty = NULL,
            wrong_part_no = NULL, mismatch_note = NULL, mismatch_text = NULL,
            last_update_date = ${at}
          WHERE id = ${item.id}`
    );
    await itemAudit(tx, item, "scan_event_removed", actor.id, {
      qty: take.qty,
      scanQty: newQty,
      raw: event.raw,
      eventId: event.id,
      ...metadata,
    }, at);
    affected.push(item.id);
  }
  await queryRun(
    tx,
    sql`UPDATE receiving_cn_scan_events
        SET removed_at = ${at}, removed_by = ${actor.id}, last_update_date = ${at}
        WHERE id = ${event.id} AND order_id = ${orderId} AND removed_at IS NULL`
  );
  return affected;
}

// --- aggregate scan ---------------------------------------------------------

export interface CnScanAggregateInput {
  clientScanId: string;
  source: CnScanEventSource;
  itemId?: string;
  wclItemNo?: string;
  partNo?: string;
  qty?: number;
  /** Box-scan mode (整箱掃描): explicit per-line takes across ANY parts of
   *  the order, capped server-side at each line's remaining qty; resolved
   *  lines are skipped. When present, qty must be omitted (it is derived
   *  as the sum of the credited takes). */
  takes?: { itemId: string; qty: number }[];
  dateCode?: string;
  lotCode?: string;
  coo?: string;
  cow?: string;
  serialNo?: string;
  raw?: string;
}

export interface CnScanAggregateResult extends CnScanTaskDetail {
  lastScan: { overQty: number; eventId: string; clientScanId: string };
}

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function cnScanRequestHash(input: CnScanAggregateInput, raw?: string, serialNo?: string): string {
  // Takes are sorted so a retry/replay of the same box commit hashes equal
  // regardless of the caller's line order.
  const takes = input.takes
    ? [...input.takes]
        .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : a.qty - b.qty))
        .map((t) => ({ itemId: t.itemId, qty: t.qty }))
    : null;
  // Property order is fixed by this literal; undefined/null normalize to null.
  const canonical = {
    version: 1,
    clientScanId: input.clientScanId,
    source: input.source,
    itemId: input.itemId ?? null,
    wclItemNo: input.wclItemNo ?? null,
    partNo: input.partNo ?? null,
    qty: input.qty ?? null,
    takes,
    dateCode: input.dateCode ?? null,
    lotCode: input.lotCode ?? null,
    coo: input.coo ?? null,
    cow: input.cow ?? null,
    serialNo: serialNo ?? null,
    raw: raw ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function cnUniqueViolation(error: unknown): string | null {
  const outer = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = outer?.code ?? outer?.cause?.code;
  if (code !== "23505") return null;
  return outer?.constraint ?? outer?.cause?.constraint ?? "";
}

/** Part-only matching + FIFO credit, made safe for shared PDAs by the order lock. */
export async function scanCnTaskAggregate(
  db: AppDb,
  orderId: string,
  input: CnScanAggregateInput,
  actor: { id: string }
): Promise<CnScanAggregateResult> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.clientScanId)) {
    throw new HTTPException(400, { message: "invalid_payload: clientScanId must be a UUID" });
  }
  if (input.source !== "scan" && input.source !== "manual") {
    throw new HTTPException(400, { message: "invalid_payload: source must be scan or manual" });
  }
  if (input.takes) {
    if (!Array.isArray(input.takes) || input.takes.length === 0) {
      throw new HTTPException(400, { message: "invalid_payload: takes must be a non-empty array" });
    }
    const takeIds = new Set<string>();
    for (const take of input.takes) {
      if (
        !take ||
        typeof take.itemId !== "string" ||
        take.itemId.trim() === "" ||
        !Number.isInteger(take.qty) ||
        take.qty <= 0
      ) {
        throw new HTTPException(400, {
          message: "invalid_payload: takes entries need an itemId string and a positive integer qty",
        });
      }
      takeIds.add(take.itemId);
    }
    if (takeIds.size !== input.takes.length) {
      throw new HTTPException(400, { message: "invalid_payload: takes itemIds must be unique" });
    }
    if (input.qty !== undefined) {
      throw new HTTPException(400, { message: "invalid_payload: qty must be omitted when takes is provided" });
    }
  } else if (!Number.isInteger(input.qty) || (input.qty ?? 0) <= 0) {
    throw new HTTPException(400, { message: "invalid_payload: qty must be a positive integer" });
  }
  const raw = optionalTrimmed(input.raw);
  const serialNo = optionalTrimmed(input.serialNo);
  if (input.source === "scan" && !raw) {
    throw new HTTPException(400, { message: "invalid_payload: raw is required for scan input" });
  }
  const requestHash = cnScanRequestHash(input, raw, serialNo);
  const labelKeys = new Set(
    [input.itemId, input.wclItemNo, input.partNo]
      .filter((v): v is string => typeof v === "string" && v.trim() !== "")
      .map((v) => normalizePartNo(v))
  );
  if (labelKeys.size === 0 && !input.takes) {
    throw new HTTPException(400, { message: "invalid_payload: a part identity (itemId, wclItemNo or partNo) is required" });
  }

  try {
    const lastScan = await db.transaction(async (tx) => {
      await lockCnScanningOrder(tx, orderId);
      const existing = await queryGet<{
        id: string;
        requestHash: string | null;
        overQty: number;
        removedAt: Date | null;
      }>(
        tx,
        sql`SELECT id, request_hash AS "requestHash", over_qty AS "overQty", removed_at AS "removedAt"
            FROM receiving_cn_scan_events WHERE order_id = ${orderId} AND client_scan_id = ${input.clientScanId}`
      );
      if (existing) {
        if (existing.requestHash !== requestHash) throw new HTTPException(409, { message: "scan_request_conflict" });
        if (existing.removedAt) throw new HTTPException(409, { message: "scan_request_removed" });
        return { overQty: existing.overQty, eventId: existing.id, clientScanId: input.clientScanId };
      }
      if (raw && serialNo) {
        const duplicate = await queryGet<{ id: string }>(
          tx,
          sql`SELECT id FROM receiving_cn_scan_events
              WHERE order_id = ${orderId} AND raw = ${raw}
                AND serial_no IS NOT NULL AND removed_at IS NULL LIMIT 1`
        );
        if (duplicate) throw new HTTPException(409, { message: "label_already_scanned" });
      }

      const at = now();
      const items = await loadCnScanItems(tx, orderId);
      const credits: { item: CnScanItemRow; take: number }[] = [];
      let overQty = 0;
      if (input.takes) {
        // Box-scan mode (整箱掃描): one event credits the exact takes the
        // client derived from the carton QR — across any parts of the order.
        // Each take is capped at the line's remaining qty (lineQty − scanQty);
        // resolved (scanned/flagged) lines are skipped, and NULL line_qty
        // lines take the full requested amount. Never over-credits.
        const byId = new Map(items.map((item) => [item.id, item]));
        for (const take of input.takes) {
          const item = byId.get(take.itemId);
          if (!item) throw new HTTPException(404, { message: "receiving_invoice_item_cn_not_found" });
          if (item.scanStatus !== null) continue;
          const capacity = item.lineQty === null ? take.qty : Math.max(0, item.lineQty - (item.scanQty ?? 0));
          const amount = Math.min(take.qty, capacity);
          if (amount > 0) credits.push({ item, take: amount });
        }
        if (credits.length === 0) throw new HTTPException(409, { message: "no_open_matching_item" });
      } else {
        const partMatches = (item: CnScanItemRow) =>
          (item.partNo && labelKeys.has(normalizePartNo(item.partNo))) ||
          (item.wclItemNo && labelKeys.has(normalizePartNo(item.wclItemNo)));
        const eligible = items.filter((item) => item.scanStatus === null && partMatches(item));
        if (eligible.length === 0) {
          if (items.some(partMatches)) throw new HTTPException(409, { message: "no_open_matching_item" });
          throw new HTTPException(404, { message: "no_matching_item" });
        }
        const fifo = [...eligible.filter((i) => i.lineQty !== null), ...eligible.filter((i) => i.lineQty === null)];
        let left = input.qty!;
        for (const item of fifo) {
          if (left <= 0) break;
          const capacity = item.lineQty === null ? left : Math.max(0, item.lineQty - (item.scanQty ?? 0));
          const take = Math.min(left, capacity);
          if (take > 0) {
            credits.push({ item, take });
            left -= take;
          }
        }
        if (left > 0) {
          credits[credits.length - 1].take += left;
          overQty = left;
        }
      }
      const eventQty = credits.reduce((sum, { take }) => sum + take, 0);
      // Brand required_fields (spec 2026-12-17-brand-required-fields): every
      // credited line's parts-master brand gates the event — a line whose
      // required field has an empty effective value (explicit input ?? the
      // item's stored declaration; an explicit null clears it and is judged
      // missing) rejects the WHOLE request before any credit/write, so the
      // operator supplements the values and re-submits the same clientScanId
      // (the failed attempt wrote nothing — no request_hash row, no dedup).
      const required = await requiredFieldsForBrands(
        tx,
        credits.map(({ item }) => item.partBrand)
      );
      if (required.length > 0) {
        const missing = new Set<RequiredField>();
        for (const { item } of credits) {
          for (const f of missingRequiredFields(required, {
            dateCode: input.dateCode ?? item.dateCode,
            coo: input.coo ?? item.coo,
            cow: input.cow ?? item.cow,
            lotCode: input.lotCode ?? item.lotCode,
          })) {
            missing.add(f);
          }
        }
        if (missing.size > 0) {
          throw requiredFieldsConflict([...missing]);
        }
      }
      for (const { item, take } of credits) {
        const newQty = (item.scanQty ?? 0) + take;
        const derived = deriveCnCredit(item.lineQty, newQty);
        await queryRun(
          tx,
          sql`UPDATE receiving_invoice_items_cn SET
                scan_status = ${derived.scanStatus}, scan_qty = ${newQty}, scan_reason = ${derived.scanReason},
                scan_note = NULL, scanned_by = ${actor.id}, scanned_at = ${at},
                reported_mismatch = false, mismatch_reason = NULL, mismatch_qty = NULL,
                wrong_part_no = NULL, mismatch_note = NULL, mismatch_text = NULL,
                ${sql.join(
                  [
                    ...(input.dateCode !== undefined ? [sql`date_code = ${input.dateCode}`] : []),
                    ...(input.lotCode !== undefined ? [sql`lot_code = ${input.lotCode}`] : []),
                    ...(input.coo !== undefined ? [sql`coo = ${input.coo}`] : []),
                    ...(input.cow !== undefined ? [sql`cow = ${input.cow}`] : []),
                  ],
                  sql`, `
                )}
                ${input.dateCode !== undefined || input.lotCode !== undefined || input.coo !== undefined || input.cow !== undefined ? sql`,` : sql``}
                last_update_date = ${at}
              WHERE id = ${item.id}`
        );
        await itemAudit(tx, item, derived.scanStatus === null ? "scan_partial" : `scan_${derived.scanStatus}`, actor.id, {
          qty: take,
          scanQty: newQty,
          scanReason: derived.scanReason,
          raw: raw ?? null,
          clientScanId: input.clientScanId,
          source: input.source,
        }, at);
      }
      const eventId = newId();
      await tx.insert(receivingCnScanEvents).values({
        id: eventId,
        orderId,
        qty: eventQty,
        raw: raw ?? null,
        takes: credits.map(({ item, take }) => ({ itemId: item.id, qty: take })),
        clientScanId: input.clientScanId,
        requestHash,
        serialNo: serialNo ?? null,
        source: input.source,
        overQty,
        scannedBy: actor.id,
        scannedAt: at,
        createdDate: at,
        lastUpdateDate: at,
      });
      const revision = await bumpCnScanRevision(tx, orderId, at);
      for (const { item } of credits) {
        await emitItemUpdated(tx, orderId, item.id, revision, "scan", actor.id);
      }
      return { overQty, eventId, clientScanId: input.clientScanId };
    });
    return { ...(await getCnScanTaskDetail(db, orderId)), lastScan };
  } catch (error) {
    const constraint = cnUniqueViolation(error);
    if (constraint !== null) {
      if (constraint.includes("client_scan")) throw new HTTPException(409, { message: "scan_request_conflict" });
      if (constraint.includes("serial_raw")) throw new HTTPException(409, { message: "label_already_scanned" });
    }
    throw error;
  }
}

// --- atomic group corrections ----------------------------------------------

const FLAG_REASONS = [
  "short_ship", "over_ship", "wrong_part", "expired", "no_product_date", "no_product_place", "other",
] as const;
export type CnFlagReason = (typeof FLAG_REASONS)[number];

export interface CnScanGroupFlagInput {
  itemIds: string[];
  expectedRevision: number;
  reason: CnFlagReason;
  note?: string;
  wrongPartNo?: string;
  mismatchText?: string;
  qty?: number;
}

function validateGroupIds(itemIds: string[]): void {
  if (itemIds.length === 0 || itemIds.some((id) => !id) || new Set(itemIds).size !== itemIds.length) {
    throw new HTTPException(400, { message: "invalid_payload: itemIds must be non-empty and unique" });
  }
}

export async function flagCnScanGroup(
  db: AppDb,
  orderId: string,
  input: CnScanGroupFlagInput,
  actor: { id: string }
): Promise<CnScanTaskDetail> {
  validateGroupIds(input.itemIds);
  if (!FLAG_REASONS.includes(input.reason)) {
    throw new HTTPException(400, { message: `invalid_payload: reason must be one of ${FLAG_REASONS.join(", ")}` });
  }
  await db.transaction(async (tx) => {
    await lockCnScanningOrder(tx, orderId, input.expectedRevision);
    const items = await loadCnScanItems(tx, orderId);
    const ids = new Set(input.itemIds);
    const selected = items.filter((item) => ids.has(item.id));
    if (selected.length !== input.itemIds.length) {
      throw new HTTPException(404, { message: "receiving_invoice_item_cn_not_found" });
    }
    const openLines = selected.filter((item) => item.scanStatus === null);
    if (openLines.length === 0) throw new HTTPException(409, { message: "no_open_matching_item" });

    const qty = input.qty;
    if (qty !== undefined && (!Number.isInteger(qty) || qty <= 0)) {
      throw new HTTPException(400, { message: "invalid_flag_qty" });
    }
    const shares = new Map<string, number | null>();
    let linesToFlag = openLines;
    if (qty !== undefined && input.reason === "short_ship") {
      if (openLines.some((item) => item.lineQty === null)) {
        throw new HTTPException(400, { message: "invalid_flag_qty" });
      }
      const remaining = openLines.reduce((sum, item) => sum + Math.max(0, item.lineQty! - (item.scanQty ?? 0)), 0);
      if (qty > remaining) throw new HTTPException(400, { message: "invalid_flag_qty" });
      let left = qty;
      linesToFlag = [];
      for (const item of openLines) {
        if (left <= 0) break; // preserve the current partial-flag behavior
        const cap = Math.max(0, item.lineQty! - (item.scanQty ?? 0));
        if (cap <= 0) continue;
        const share = Math.min(cap, left);
        shares.set(item.id, share);
        linesToFlag.push(item);
        left -= share;
      }
      if (left > 0) throw new HTTPException(400, { message: "invalid_flag_qty" });
    } else {
      for (const item of openLines) shares.set(item.id, qty ?? null);
    }

    const at = now();
    const note = input.note ?? null;
    const wrongPartNo = input.reason === "wrong_part" ? (input.wrongPartNo ?? null) : null;
    const mismatchText = input.reason === "expired" || input.reason === "other" ? (input.mismatchText ?? null) : null;
    for (const item of linesToFlag) {
      const flagQty = shares.get(item.id) ?? null;
      await queryRun(
        tx,
        sql`UPDATE receiving_invoice_items_cn SET
              scan_status = 'error', scan_reason = ${input.reason}, scan_note = ${note},
              flag_qty = ${flagQty}, scanned_by = ${actor.id}, scanned_at = ${at},
              reported_mismatch = true, mismatch_reason = ${input.reason},
              wrong_part_no = ${wrongPartNo}, mismatch_text = ${mismatchText},
              mismatch_note = ${note}, last_update_date = ${at}
            WHERE id = ${item.id}`
      );
      await itemAudit(tx, item, "scan_error", actor.id, {
        reason: input.reason, note, wrongPartNo, mismatchText, qty: flagQty, groupItemIds: input.itemIds,
      }, at);
    }
    const revision = await bumpCnScanRevision(tx, orderId, at);
    for (const item of linesToFlag) {
      await emitItemUpdated(tx, orderId, item.id, revision, "flag", actor.id);
      await emitEvent(tx, {
        type: "receiving.mismatch_reported",
        topics: ["/receiving-cn-scan-tasks", "/admin/receiving-cn"],
        data: { itemId: item.id, reason: input.reason, actorId: actor.id, revision },
      });
    }
  });
  return getCnScanTaskDetail(db, orderId);
}

export async function resetCnScanGroup(
  db: AppDb,
  orderId: string,
  input: { itemIds: string[]; expectedRevision: number },
  actor: { id: string }
): Promise<CnScanTaskDetail> {
  validateGroupIds(input.itemIds);
  await db.transaction(async (tx) => {
    await lockCnScanningOrder(tx, orderId, input.expectedRevision);
    const items = await loadCnScanItems(tx, orderId);
    const ids = new Set(input.itemIds);
    const selected = items.filter((item) => ids.has(item.id));
    if (selected.length !== input.itemIds.length) {
      throw new HTTPException(404, { message: "receiving_invoice_item_cn_not_found" });
    }
    const activeEvents = await queryAll<ActiveCnScanEvent>(
      tx,
      sql`SELECT id, raw, takes FROM receiving_cn_scan_events
          WHERE order_id = ${orderId} AND removed_at IS NULL
          ORDER BY created_date, id`
    );
    const events = activeEvents.filter((event) => event.takes.some((take) => ids.has(take.itemId)));
    const touched = selected.some((item) => item.scanStatus !== null || (item.scanQty ?? 0) > 0);
    if (!touched && events.length === 0) return;

    const at = now();
    const affected = new Set<string>(input.itemIds);
    const removedEventIds = events.map((event) => event.id);
    for (const event of events) {
      const reversed = await reverseCnScanEvent(tx, orderId, event, actor, at, {
        groupReset: true,
        groupItemIds: input.itemIds,
      });
      reversed.forEach((id) => affected.add(id));
    }
    for (const item of selected) {
      await clearCnLineState(tx, item.id, at);
      await itemAudit(tx, item, "scan_reset", actor.id, {
        groupItemIds: input.itemIds, removedEventIds,
      }, at);
    }
    const revision = await bumpCnScanRevision(tx, orderId, at);
    for (const itemId of affected) {
      await emitItemUpdated(tx, orderId, itemId, revision, "reset", actor.id);
    }
  });
  return getCnScanTaskDetail(db, orderId);
}

export async function removeCnScanEvent(
  db: AppDb,
  orderId: string,
  eventId: string,
  input: { expectedRevision: number },
  actor: { id: string }
): Promise<CnScanTaskDetail> {
  await db.transaction(async (tx) => {
    await lockCnScanningOrder(tx, orderId, input.expectedRevision);
    const event = await queryGet<ActiveCnScanEvent & { removedAt: Date | null }>(
      tx,
      sql`SELECT id, raw, takes, removed_at AS "removedAt" FROM receiving_cn_scan_events
          WHERE id = ${eventId} AND order_id = ${orderId}`
    );
    if (!event) throw new HTTPException(404, { message: "receiving_cn_scan_event_not_found" });
    if (event.removedAt) throw new HTTPException(409, { message: "scan_event_already_removed" });
    const at = now();
    const affected = await reverseCnScanEvent(tx, orderId, event, actor, at);
    const revision = await bumpCnScanRevision(tx, orderId, at);
    for (const itemId of affected) {
      await emitItemUpdated(tx, orderId, itemId, revision, "event_remove", actor.id);
    }
  });
  return getCnScanTaskDetail(db, orderId);
}

// --- finalize ---------------------------------------------------------------

export async function finalizeCnScanTask(
  db: AppDb,
  orderId: string,
  input: { expectedRevision: number; unresolvedAs?: "short_ship" },
  actor: { id: string; username: string }
): Promise<{ id: string; batchNo: string; putAwayTaskId: string | null; revision: number }> {
  if (input.unresolvedAs !== undefined && input.unresolvedAs !== "short_ship") {
    throw new HTTPException(400, { message: "invalid_payload: unresolvedAs must be 'short_ship'" });
  }
  let taskId: string | null = null;
  let finalizedRevision = 0;
  let completedByName = actor.username;
  const order = await db.transaction(async (tx) => {
    await lockCnScanningOrder(tx, orderId, input.expectedRevision);
    const lockedOrder = (await loadCnOrder(tx, orderId))!;
    const at = now();
    const unresolved = await queryAll<{ id: string; partNo: string; lineQty: number | null; scanQty: number | null }>(
      tx,
      sql`SELECT rii.id, rii.part_no AS "partNo", rii.line_qty AS "lineQty", rii.scan_qty AS "scanQty"
          FROM receiving_invoice_items_cn rii
          JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orderId} AND rii.scan_status IS NULL`
    );
    if (unresolved.length > 0 && input.unresolvedAs !== "short_ship") {
      throw new HTTPException(409, { message: `unresolved_items: ${unresolved.length}` });
    }
    for (const item of unresolved) {
      const scanned = item.scanQty ?? 0;
      const flagQty = scanned > 0 ? (item.lineQty ?? scanned) - scanned : null;
      await queryRun(
        tx,
        sql`UPDATE receiving_invoice_items_cn SET
              scan_status = 'error', scan_reason = 'short_ship', flag_qty = ${flagQty},
              scanned_by = ${actor.id}, scanned_at = ${at}, reported_mismatch = true,
              mismatch_reason = 'short_ship', last_update_date = ${at}
            WHERE id = ${item.id}`
      );
      await itemAudit(tx, item, "scan_error", actor.id, { reason: "short_ship", auto: true, qty: flagQty }, at);
    }
    const underFlagged = await queryAll<{ id: string; partNo: string; lineQty: number; scanQty: number | null }>(
      tx,
      sql`SELECT rii.id, rii.part_no AS "partNo", rii.line_qty AS "lineQty", rii.scan_qty AS "scanQty"
          FROM receiving_invoice_items_cn rii
          JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orderId} AND rii.scan_status = 'error'
            AND rii.line_qty IS NOT NULL AND rii.flag_qty IS NOT NULL
            AND COALESCE(rii.scan_qty, 0) + rii.flag_qty < rii.line_qty`
    );
    for (const row of underFlagged) {
      const fullShortfall = row.lineQty - (row.scanQty ?? 0);
      await queryRun(
        tx,
        sql`UPDATE receiving_invoice_items_cn SET flag_qty = ${fullShortfall}, last_update_date = ${at} WHERE id = ${row.id}`
      );
      await itemAudit(tx, row, "flag_topped_up", actor.id, { qty: fullShortfall }, at);
    }
    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items_cn rii
          SET received_qty = CASE
                WHEN rii.scan_status = 'error' THEN
                  CASE WHEN rii.flag_qty IS NOT NULL AND rii.scan_qty > 0
                       THEN LEAST(rii.scan_qty, COALESCE(rii.line_qty, rii.scan_qty))
                       ELSE 0 END
                WHEN rii.scan_status IS NULL OR rii.scan_qty IS NULL OR rii.scan_qty <= 0 THEN 0
                WHEN rii.line_qty IS NULL THEN rii.scan_qty
                ELSE LEAST(rii.scan_qty, rii.line_qty)
              END,
              last_update_date = ${at}
          FROM receiving_invoices_cn ri
          WHERE rii.receiving_invoice_id = ri.id AND ri.receiving_order_id = ${orderId}`
    );
    await queryRun(
      tx,
      sql`UPDATE receiving_orders_cn
          SET status = 'in_hand', arrived_at = COALESCE(arrived_at, ${at}),
              arrived_by = COALESCE(${actor.id}, arrived_by), last_update_date = ${at}
          WHERE id = ${orderId}`
    );
    finalizedRevision = await bumpCnScanRevision(tx, orderId, at);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order_cn",
      entityId: orderId,
      fromState: "scanning",
      toState: "in_hand",
      actorId: actor.id,
      metadata: { source: "scan_finalize", scanRevision: finalizedRevision },
      createdDate: at,
    });
    const receivedCount = (
      await queryGet<{ n: number }>(
        tx,
        sql`SELECT COUNT(*)::int AS n FROM receiving_invoice_items_cn rii
            JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
            WHERE ri.receiving_order_id = ${orderId} AND rii.received_qty > 0`
      )
    )!.n;
    if (receivedCount > 0) {
      const derived = await cnOrderPair(tx, orderId);
      const pair = { orgId: derived.orgId ?? lockedOrder.orgId, subInventoryCode: derived.subInventoryCode };
      const task = await queryAll<{ id: string }>(
        tx,
        sql`INSERT INTO put_away_tasks_cn (id, receiving_order_cn_id, org_id, sub_inventory_code, status, created_date)
            VALUES (${newId()}, ${orderId}, ${pair.orgId}, ${pair.subInventoryCode}, 'pending', ${at})
            ON CONFLICT (receiving_order_cn_id) DO NOTHING RETURNING id`
      );
      if (task.length > 0) {
        taskId = task[0].id;
        await tx.insert(transactionLogs).values({
          id: newId(),
          entityType: "put_away_task_cn",
          entityId: taskId,
          fromState: null,
          toState: "pending",
          actorId: actor.id,
          metadata: { receivingOrderCnId: orderId },
          createdDate: at,
        });
      }
    }
    const user = await queryGet<{ displayName: string | null }>(
      tx,
      sql`SELECT display_name AS "displayName" FROM users WHERE id = ${actor.id}`
    );
    completedByName = user?.displayName || actor.username;
    await emitEvent(tx, {
      type: "receiving_cn.completed",
      topics: ["/admin/receiving-cn", "/put-away-tasks", "/receiving-cn-scan-tasks"],
      data: {
        receivingOrderCnId: orderId,
        batchNo: lockedOrder.batchNo,
        putAwayTaskCreated: taskId !== null,
        revision: finalizedRevision,
        actorId: actor.id,
        completedBy: actor.username,
        completedByName,
      },
    });
    return lockedOrder;
  });
  // CN GIT confirm (owner decision 2026-12-23): fire-and-forget AFTER the tx
  // (no network call inside the tx). A DocPal failure lands on a failed
  // receiving_cn_workflows row and never blocks the finalize.
  void kickCnGitConfirm(db, {
    batchNo: order.batchNo,
    actorId: actor.id,
    actorUsername: actor.username,
    trigger: "scan_finalize",
  });
  return { id: order.id, batchNo: order.batchNo, putAwayTaskId: taskId, revision: finalizedRevision };
}
