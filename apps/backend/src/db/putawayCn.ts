import { HTTPException } from "hono/http-exception";
import { sql, type SQL } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { inventoryTransactions, putAwayCnScanEvents, transactionLogs } from "./schema/index.js";
import { emitEvent } from "./events.js";
import { computeItemShelfSuggestions, type PutAwaySuggestionReason } from "./putaway.js";
import { putAwayConfig, dateCodeFormat } from "../config.js";
import { toCanonicalDateCode } from "./dateCode.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { missingRequiredFields, requiredFieldsConflict, requiredFieldsForBrands } from "./requiredFields.js";
import { assigneeFilter } from "./user-scope.js";
import { normalizePartNo } from "../decode/codecs.js";
import { businessDateText } from "./dates.js";

/** SQL mirror of normalizePartNo (codecs.ts): whitespace collapsed out,
 *  uppercase, TE "AMP(...)"/"TE-AMP(...)" wrapper unwrapped. */
const unwrappedPartCol = (col: SQL) =>
  sql`regexp_replace(upper(regexp_replace(${col}, '\\s', '', 'g')), '^(TE-)?AMP\\((.+)\\)$', '\\2')`;

/** The parts-master row for a CN item's part key — a unique unwrapped match
 *  on EITHER parts column, else NULL. CN items can carry a label's bare MPN
 *  (upstream sync writes the label text) while the master and existing lots
 *  use the wrapped forms (TE AMP(<mpn>)/TE-AMP(<mpn>)). */
async function resolveCnMasterPart(tx: DbOrTx, partNo: string): Promise<{ partNo: string; wclItemNo: string } | null> {
  const key = normalizePartNo(partNo);
  const rows = await queryAll<{ partNo: string; wclItemNo: string }>(
    tx,
    sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo" FROM parts
        WHERE ${unwrappedPartCol(sql`part_no`)} = ${key} OR ${unwrappedPartCol(sql`wcl_item_no`)} = ${key}
        GROUP BY part_no, wcl_item_no`
  );
  return rows.length === 1 ? rows[0] : null;
}

// ---------------------------------------------------------------------------
// CN put-away (spec docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md).
// Dedicated variant reading put_away_tasks_cn + receiving_invoice_items_cn,
// gated by the flow-config cnReceiving flag (routes 404 when off). Completion
// writes inventory_lots + a single PUT_AWAY on_hand ledger row per item — CN
// stock never passes through the dock ledger (accepted v1 difference), so
// there is no dock −qty row and no inventory_lot_sources row (its FK targets
// the standard receiving_invoice_items). The CN item id travels in the ledger
// metadata instead; stock-search/allocation see the lot exactly like standard
// put-away output.
// ---------------------------------------------------------------------------

export interface CnPutAwayTaskListRow {
  id: string;
  status: string;
  receivingOrderCnId: string;
  batchNo: string;
  invoiceNos: string | null;
  /** Date-only YYYY-MM-DD (delivery_date holds a UTC wall-clock timestamp;
   *  selects render ::date::text so clients never shift days). */
  deliveryDate: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  receivedItems: number;
  remainingItems: number;
  /** Optional assignee username (spec 2026-11-01-task-assignee-design.md). */
  assignee: string | null;
  createdDate: Date;
}

/** CN task queue, oldest first. Item counts mirror the standard candidates
 *  formula minus the standard-only allocation/staging deductions. No
 *  allowedOrgIds filter — a task row only exists after its order arrived in
 *  this warehouse, so it's always actionable work here. `username` applies
 *  the assignee filter. */
export async function listCnPutAwayTasks(db: AppDb, status?: string, username?: string): Promise<CnPutAwayTaskListRow[]> {
  return queryAll<CnPutAwayTaskListRow>(
    db,
    sql`
      SELECT
        t.id, t.status,
        t.receiving_order_cn_id AS "receivingOrderCnId",
        ro.batch_no AS "batchNo",
        string_agg(DISTINCT ri.invoice_no, ', ') AS "invoiceNos",
        ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate",
        t.org_id AS "orgId",
        t.sub_inventory_code AS "subInventoryCode",
        COUNT(rii.id) FILTER (WHERE rii.received_qty > 0)::int AS "receivedItems",
        COUNT(rii.id) FILTER (WHERE rii.received_qty - rii.picked_qty - rii.put_away_qty > 0)::int AS "remainingItems",
        t.assignee,
        t.created_date AS "createdDate"
      FROM put_away_tasks_cn t
      JOIN receiving_orders_cn ro ON ro.id = t.receiving_order_cn_id
      JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
      JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
      WHERE TRUE
      ${status ? sql`AND t.status = ${status}` : sql``}
      ${assigneeFilter(sql`t.assignee`, username)}
      GROUP BY t.id, ro.id
      ORDER BY t.created_date ASC, t.id
    `
  );
}

export interface CnPutAwayItemRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  /** The parent CN invoice's no — carton-QR box targeting scopes boxes
   *  per invoice (one order can carry several invoices). */
  invoiceNo: string;
  lineQty: number | null;
  receivedQty: number;
  pickedQty: number;
  putAwayQty: number;
  remainingQty: number;
  ctnNo: string | null;
  poNo: string | null;
  poLine: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  suggestedShelfCode: string | null;
  suggestionReason: PutAwaySuggestionReason | null;
}

export interface CnPutAwayLotRow {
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
  availableQty: number;
}

export interface CnPutAwayTaskDetail {
  task: { id: string; status: string; receivingOrderCnId: string; createdDate: Date };
  order: {
    id: string;
    batchNo: string;
    status: string;
    /** Date-only YYYY-MM-DD (see CnPutAwayTaskRow). */
    deliveryDate: string | null;
    /** Comma-joined invoice numbers (same string_agg as the task list). */
    invoiceNos: string | null;
    dateCode: string | null;
  };
  items: CnPutAwayItemRow[];
  lots: CnPutAwayLotRow[];
  /** Committed physical-label identities (spec 2026-12-17-cn-putaway-scan-
   *  dedup-design.md) — the PDA seeds its session duplicate sets from these
   *  so an already-committed label is rejected at scan time. */
  scannedLabels: {
    raw: string | null;
    serialNo: string | null;
    partNo: string | null;
    lotCode: string | null;
  }[];
}

/**
 * CN task detail: the order's expected items (remaining = received − picked −
 * put away) with the same advisory shelf/box suggestion ranking the standard
 * detail uses (reused computeItemShelfSuggestions), plus the on-hand lots this
 * order's put-away has created (matched via the ledger reference — CN lots
 * carry no inventory_lot_sources rows).
 */
export async function getCnPutAwayTaskDetail(db: AppDb, taskId: string, username?: string): Promise<CnPutAwayTaskDetail> {
  const task = await queryGet<CnPutAwayTaskDetail["task"]>(
    db,
    sql`SELECT id, status, receiving_order_cn_id AS "receivingOrderCnId", assignee,
               created_date AS "createdDate"
        FROM put_away_tasks_cn WHERE id = ${taskId}
        ${assigneeFilter(sql`assignee`, username)}`
  );
  if (!task) throw new HTTPException(404, { message: "put_away_task_cn_not_found" });
  const order = await queryGet<CnPutAwayTaskDetail["order"]>(
    db,
    sql`SELECT ro.id, ro.batch_no AS "batchNo", ro.status, ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate",
               ro.date_code AS "dateCode",
               (SELECT string_agg(DISTINCT ri.invoice_no, ', ')
                FROM receiving_invoices_cn ri WHERE ri.receiving_order_id = ro.id) AS "invoiceNos"
        FROM receiving_orders_cn ro WHERE ro.id = ${task.receivingOrderCnId}`
  );
  const rawItems = await queryAll<CnPutAwayItemRow & { itemOrgId: number | null; itemSubInventoryCode: string | null; additionalData: Record<string, unknown> | null }>(
    db,
    sql`
      SELECT
        rii.id, rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo",
        ri.invoice_no AS "invoiceNo",
        rii.line_qty AS "lineQty", rii.received_qty AS "receivedQty", rii.picked_qty AS "pickedQty",
        rii.put_away_qty AS "putAwayQty",
        (rii.received_qty - rii.picked_qty - rii.put_away_qty)::int AS "remainingQty",
        rii.ctn_no AS "ctnNo", rii.po_no AS "poNo", rii.po_line AS "poLine",
        rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
        rii.coo, rii.cow, rii.additional_data AS "additionalData",
        rii.org_id AS "itemOrgId", rii.sub_inventory_code AS "itemSubInventoryCode"
      FROM receiving_invoice_items_cn rii
      JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
      WHERE ri.receiving_order_id = ${task.receivingOrderCnId}
      -- DB-level part_no order, same pattern as the standard put-away
      -- aggregate and the picking detail (ORDER BY pi.part_no ASC,
      -- pi.created_date, pi.id) — the PDA list must not re-sort in JS.
      ORDER BY rii.part_no ASC, rii.created_date, rii.id
    `
  );
  const suggestions =
    putAwayConfig().suggestShelf !== "off"
      ? await computeItemShelfSuggestions(db, rawItems)
      : new Map<string, { shelfCode: string | null; reason: PutAwaySuggestionReason }>();
  const items: CnPutAwayItemRow[] = rawItems.map((it) => {
    const s = suggestions.get(it.partNo);
    // Admin override wins (set on the CN order detail, stored in
    // additional_data.suggestedShelf) — a user-picked shelf is not a computed
    // suggestion, so the reason comes along only for computed ones.
    const override = it.additionalData?.suggestedShelf;
    const overrideShelf = typeof override === "string" && override.trim() !== "" ? override.trim() : null;
    const { itemOrgId: _o, itemSubInventoryCode: _si, additionalData: _ad, ...row } = it;
    return {
      ...row,
      suggestedShelfCode: overrideShelf ?? s?.shelfCode ?? null,
      suggestionReason: overrideShelf ? null : (s?.reason ?? null),
    };
  });
  const lots = await queryAll<CnPutAwayLotRow>(
    db,
    sql`
      SELECT DISTINCT
        il.id, il.part_no AS "partNo", il.wcl_item_no AS "wclItemNo",
        il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
        il.shelf_code AS "shelfCode", il.box_id AS "boxId",
        il.org_id AS "orgId", il.sub_inventory_code AS "subInventoryCode",
        il.total_qty AS "totalQty", il.allocated_qty AS "allocatedQty",
        il.available_qty AS "availableQty"
      FROM inventory_lots il
      JOIN inventory_transactions it ON it.inventory_lot_id = il.id
      WHERE it.reference_type = 'receiving_order_cn' AND it.reference_id = ${task.receivingOrderCnId}
        AND it.qty_type = 'on_hand' AND it.qty_delta > 0
      ORDER BY il.shelf_code, il.id
    `
  );
  const scannedLabels = await queryAll<{
    raw: string | null;
    serialNo: string | null;
    partNo: string | null;
    lotCode: string | null;
  }>(
    db,
    sql`SELECT raw, serial_no AS "serialNo", part_no AS "partNo", lot_code AS "lotCode"
        FROM put_away_cn_scan_events
        WHERE receiving_order_cn_id = ${task.receivingOrderCnId}
          AND (raw IS NOT NULL OR serial_no IS NOT NULL)`
  );
  return { task, order: order!, items, lots, scannedLabels };
}

// --- completion ---------------------------------------------------------------

export interface CompleteCnPutAwayItemInput {
  itemId: string;
  qty: number;
  shelfCode: string;
  /** Optional scanned physical box QR — the lot's box_id (plain text, no FK). */
  boxId?: string | null;
  /** Scanned physical-label batch fields (spec
   *  2026-11-22-cn-putaway-box-item-scan-design.md). The label is the source
   *  of truth: a field that is present (even null) wins over the receiving
   *  declaration; absent (undefined) falls back to the declaration. */
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  drawingNo?: string | null;
  /** Scanned-label identity (spec 2026-12-17-cn-putaway-scan-dedup-design.md):
   *  verbatim label string / decoded supplier serial. Carried on EVERY split
   *  portion of one label with identical values — the commit groups by
   *  equality and writes one put_away_cn_scan_events row per label, which is
   *  the cross-session duplicate guard (the PDA's session-local sets reset
   *  when the operator leaves the page). Identity-less (manual) entries are
   *  not deduplicated. */
  raw?: string | null;
  serialNo?: string | null;
}

interface CnItemRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  receivingOrderCnId: string;
  received: number;
  picked: number;
  putAway: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  /** parts-master brand (brand_config key for required_fields). */
  partBrand: string | null;
}

async function loadCnItem(tx: DbOrTx, itemId: string): Promise<CnItemRow> {
  const item = await queryGet<CnItemRow>(
    tx,
    sql`SELECT rii.id, rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo",
               ri.receiving_order_id AS "receivingOrderCnId",
               rii.received_qty AS "received", rii.picked_qty AS "picked", rii.put_away_qty AS "putAway",
               rii.date_code AS "dateCode", rii.lot_code AS "lotCode", rii.coo, rii.cow,
               rii.drawing_no AS "drawingNo",
               rii.org_id AS "orgId", rii.sub_inventory_code AS "subInventoryCode",
               pm.brand AS "partBrand"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = rii.wcl_item_no
        WHERE rii.id = ${itemId}`
  );
  if (!item) throw new HTTPException(404, { message: "receiving_invoice_item_cn_not_found" });
  return item;
}

/**
 * Complete CN put-away items in one tx: per item a guarded put_away_qty update,
 * an inventory_lots upsert keyed like the standard lot (part + batch attrs +
 * shelf + box + location pair — the pair from the ITEM, CN tasks have no shelf
 * box carrying one) and one PUT_AWAY on_hand ledger row referencing the CN
 * order. When every item is fully put away the task (and the order, mirroring
 * the standard auto-clear) complete with audit logs + SSE. The caller commits
 * and then schedules the allocation recompute.
 */
export async function completeCnPutAwayTx(
  tx: DbOrTx,
  input: { taskId: string; items: CompleteCnPutAwayItemInput[]; actorId: string }
): Promise<{ taskCompleted: boolean }> {
  const task = await queryGet<{ id: string; status: string; receivingOrderCnId: string }>(
    tx,
    sql`SELECT id, status, receiving_order_cn_id AS "receivingOrderCnId"
        FROM put_away_tasks_cn WHERE id = ${input.taskId}`
  );
  if (!task) throw new HTTPException(404, { message: "put_away_task_cn_not_found" });
  if (task.status !== "pending") throw new HTTPException(409, { message: "put_away_task_cn_not_pending" });
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new HTTPException(400, { message: "items must be a non-empty array" });
  }
  const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${input.actorId}`);
  if (!actor) throw new HTTPException(400, { message: "actor_not_found" });

  // --- cross-session label dedup (spec 2026-12-17-cn-putaway-scan-dedup) ----
  // Group the batch into physical labels: entries carrying identical
  // (raw, serialNo) values are split portions of ONE scanned label (the PDA
  // puts the identity on every portion). Identity-less entries (manual) are
  // not deduplicated. Pre-check each label against the committed events
  // BEFORE any mutation so a duplicate aborts the whole tx up front (the
  // unique indexes are the hard backstop for a racing second device).
  interface LabelGroup {
    raw: string | null;
    serialNo: string | null;
    partNo: string | null;
    takes: { itemId: string; qty: number }[];
    /** Per-take ENTRY lot override (undefined = absent → falls back to the
     *  item declaration when resolving the group's lot below; never
     *  serialized — takes are stripped back to {itemId, qty} on insert). */
    entryLots: (string | null | undefined)[];
    /** The label's effective lot (part+lot serial-guard scope, owner
     *  2026-12-18): resolved from the takes — all portions of one label
     *  share the scanned label's batch; only a unanimous value is stored. */
    lotCode: string | null;
  }
  const labelGroups = new Map<string, LabelGroup>();
  for (const entry of input.items) {
    const raw = entry.raw?.trim() || null;
    const serialNo = entry.serialNo?.trim() || null;
    if (!raw && !serialNo) continue;
    const key = JSON.stringify([raw, serialNo]);
    let group = labelGroups.get(key);
    if (!group) {
      group = { raw, serialNo, partNo: null, takes: [], entryLots: [], lotCode: null };
      labelGroups.set(key, group);
    }
    group.takes.push({ itemId: entry.itemId, qty: entry.qty });
    group.entryLots.push(entry.lotCode);
  }
  for (const group of labelGroups.values()) {
    // Resolve the group's part scope from its takes (all same part for an
    // item label; a whole-carton group spanning several parts stays NULL).
    // Stored on the event for the raw-less serial-fallback index (KOA
    // serials repeat across parts of one delivery) and for display.
    const partNos = new Set<string>();
    // The label's effective lot rides the same per-take item load: the
    // entry's scanned lot override wins, an absent one falls back to the
    // item declaration (same effective-lot rule as the inventory lot
    // below); only a unanimous value is stored (owner 2026-12-18 part+lot
    // serial-guard scope — KOA serials repeat across lots too).
    const lots = new Set<string | null>();
    for (const [takeIdx, take] of group.takes.entries()) {
      const item = await loadCnItem(tx, take.itemId);
      partNos.add(item.partNo);
      const entryLot = group.entryLots[takeIdx];
      lots.add(entryLot !== undefined ? entryLot : item.lotCode);
    }
    if (partNos.size === 1) group.partNo = [...partNos][0];
    if (lots.size === 1) group.lotCode = [...lots][0] ?? null;
    if (group.raw && group.serialNo) {
      const dup = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM put_away_cn_scan_events
            WHERE receiving_order_cn_id = ${task.receivingOrderCnId} AND raw = ${group.raw} LIMIT 1`
      );
      if (dup) throw new HTTPException(409, { message: "label_already_scanned" });
    } else if (!group.raw && group.partNo && group.serialNo) {
      // Raw-less serial fallback — scoped to the label's part.
      const dup = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM put_away_cn_scan_events
            WHERE receiving_order_cn_id = ${task.receivingOrderCnId}
              AND raw IS NULL AND part_no = ${group.partNo} AND serial_no = ${group.serialNo} LIMIT 1`
      );
      if (dup) throw new HTTPException(409, { message: "label_already_scanned" });
    }
  }

  const at = now();
  for (const entry of input.items) {
    const item = await loadCnItem(tx, entry.itemId);
    if (item.receivingOrderCnId !== task.receivingOrderCnId) {
      throw new HTTPException(404, { message: "receiving_invoice_item_cn_not_found" });
    }
    if (!Number.isInteger(entry.qty) || entry.qty <= 0) {
      throw new HTTPException(400, { message: "qty_must_be_positive_integer" });
    }
    const remaining = item.received - item.picked - item.putAway;
    if (entry.qty > remaining) throw new HTTPException(409, { message: "scanned_qty_exceeds_remaining" });
    const shelf = await queryGet<{ code: string }>(tx, sql`SELECT code FROM shelves WHERE code = ${entry.shelfCode}`);
    if (!shelf) throw new HTTPException(404, { message: "shelf_not_found" });
    const boxId = entry.boxId?.trim() || null;

    // The lot's keys are the parts-master values (stock search joins parts
    // ON p.wcl_item_no = il.wcl_item_no, and lots merge on the canonical
    // part_no) — a bare-MPN item key would otherwise spawn a duplicate lot
    // invisible to stock search; fall back to the item's own keys when the
    // part is unknown.
    const master = await resolveCnMasterPart(tx, item.partNo);
    const lotPartNo = master?.partNo ?? item.partNo;
    const partWclItemNo = master?.wclItemNo ?? item.wclItemNo;

    // Effective batch identity (spec 2026-11-22-cn-putaway-box-item-scan-design.md):
    // the scanned physical label is the source of truth — a provided field
    // (even null) wins; an absent field falls back to the receiving
    // declaration. Provided fields are also stamped back onto the item row so
    // downstream reads stay consistent (same convention as the receiving
    // scan-aggregate overwrite).
    const scanned = {
      dateCode: entry.dateCode !== undefined ? entry.dateCode : item.dateCode,
      lotCode: entry.lotCode !== undefined ? entry.lotCode : item.lotCode,
      coo: entry.coo !== undefined ? entry.coo : item.coo,
      cow: entry.cow !== undefined ? entry.cow : item.cow,
      drawingNo: entry.drawingNo !== undefined ? entry.drawingNo : item.drawingNo,
    };
    // Brand required_fields (spec 2026-12-17-brand-required-fields): the
    // item's parts-master brand gates the entry BEFORE any mutation (the
    // failed commit rolls back whole — but the earlier check spares the
    // stamp-back). `scanned` IS the effective value (provided-even-null wins
    // over the declaration; absent falls back to it).
    const required = await requiredFieldsForBrands(tx, [item.partBrand]);
    if (required.length > 0) {
      const missing = missingRequiredFields(required, {
        dateCode: scanned.dateCode,
        coo: scanned.coo,
        cow: scanned.cow,
        lotCode: scanned.lotCode,
      });
      if (missing.length > 0) {
        throw requiredFieldsConflict(missing);
      }
    }
    if (
      entry.dateCode !== undefined || entry.lotCode !== undefined ||
      entry.coo !== undefined || entry.cow !== undefined || entry.drawingNo !== undefined
    ) {
      await queryRun(
        tx,
        sql`UPDATE receiving_invoice_items_cn SET
              ${sql.join(
                [
                  ...(entry.dateCode !== undefined ? [sql`date_code = ${entry.dateCode}`] : []),
                  ...(entry.lotCode !== undefined ? [sql`lot_code = ${entry.lotCode}`] : []),
                  ...(entry.coo !== undefined ? [sql`coo = ${entry.coo}`] : []),
                  ...(entry.cow !== undefined ? [sql`cow = ${entry.cow}`] : []),
                  ...(entry.drawingNo !== undefined ? [sql`drawing_no = ${entry.drawingNo}`] : []),
                ],
                sql`, `
              )},
              last_update_date = ${at}
            WHERE id = ${item.id}`
      );
    }

    // Enclave → canonical: the CN item's date code stays in the label format;
    // the lot stores canonical YYWW (spec 2026-10-22-datecode-format-config-design.md).
    const canonicalDateCode = toCanonicalDateCode(scanned.dateCode, dateCodeFormat());

    // Lot upsert mirrors assignScanToBoxTx's key, with the location pair from
    // the CN item (a CN lot has no shelf box to stamp from).
    const lot = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM inventory_lots
          WHERE part_no = ${lotPartNo} AND shelf_code = ${entry.shelfCode} AND box_id IS NOT DISTINCT FROM ${boxId}
            AND date_code IS NOT DISTINCT FROM ${canonicalDateCode}
            AND lot_code IS NOT DISTINCT FROM ${scanned.lotCode}
            AND coo IS NOT DISTINCT FROM ${scanned.coo}
            AND cow IS NOT DISTINCT FROM ${scanned.cow}
            AND org_id IS NOT DISTINCT FROM ${item.orgId}
            AND sub_inventory_code IS NOT DISTINCT FROM ${item.subInventoryCode}`
    );
    let lotId: string;
    if (lot) {
      lotId = lot.id;
      await queryRun(
        tx,
        sql`UPDATE inventory_lots
            SET total_qty = total_qty + ${entry.qty},
                wcl_item_no = COALESCE(wcl_item_no, ${partWclItemNo}),
                drawing_no = COALESCE(drawing_no, ${scanned.drawingNo})
            WHERE id = ${lotId}`
      );
    } else {
      lotId = newId();
      await queryRun(
        tx,
        sql`INSERT INTO inventory_lots (id, part_no, wcl_item_no, date_code, lot_code, coo, cow, drawing_no, shelf_code, box_id,
                                       org_id, sub_inventory_code, total_qty, allocated_qty)
            VALUES (${lotId}, ${lotPartNo}, ${partWclItemNo}, ${canonicalDateCode}, ${scanned.lotCode}, ${scanned.coo}, ${scanned.cow},
                    ${scanned.drawingNo}, ${entry.shelfCode}, ${boxId}, ${item.orgId}, ${item.subInventoryCode},
                    ${entry.qty}, 0)`
      );
    }

    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items_cn SET put_away_qty = put_away_qty + ${entry.qty} WHERE id = ${item.id}`
    );

    // CN put-away writes on-hand stock only (no dock ledger in the CN path);
    // receiving_invoice_item_id stays NULL (its FK targets the standard
    // items table) — the CN item id rides in metadata.
    await tx.insert(inventoryTransactions).values({
      id: newId(),
      inventoryLotId: lotId,
      partNo: lotPartNo,
      shelfCode: entry.shelfCode,
      boxId,
      txnType: "PUT_AWAY",
      qtyType: "on_hand",
      qtyDelta: entry.qty,
      dateCode: canonicalDateCode,
      lotCode: scanned.lotCode,
      coo: scanned.coo,
      cow: scanned.cow,
      referenceType: "receiving_order_cn",
      referenceId: task.receivingOrderCnId,
      actorId: input.actorId,
      txnReason: "put away (cn)",
      metadata: { receivingInvoiceItemCnId: item.id, putAwayTaskCnId: task.id },
      txnAt: at,
    });
  }

  // One scan-event row per identified physical label (the cross-session
  // duplicate guard — a later commit repeating this label 409s, and the task
  // detail hands the identities back so the PDA rejects at scan time).
  for (const group of labelGroups.values()) {
    await tx.insert(putAwayCnScanEvents).values({
      id: newId(),
      receivingOrderCnId: task.receivingOrderCnId,
      qty: group.takes.reduce((sum, t) => sum + t.qty, 0),
      raw: group.raw,
      partNo: group.partNo,
      lotCode: group.lotCode,
      takes: group.takes,
      serialNo: group.serialNo,
      scannedBy: actor.id,
      scannedAt: at,
      createdDate: at,
      lastUpdateDate: at,
    });
  }

  // Task completion check: every item fully put away (mirrors the standard
  // remaining ≤ 0 rule; no allocation/staging deductions in the CN world).
  const remainingRows = await queryAll<{ n: number }>(
    tx,
    sql`SELECT COUNT(*)::int AS n
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${task.receivingOrderCnId}
          AND rii.received_qty - rii.picked_qty - rii.put_away_qty > 0`
  );
  if ((remainingRows[0]?.n ?? 0) > 0) return { taskCompleted: false };

  await queryRun(
    tx,
    sql`UPDATE put_away_tasks_cn SET status = 'completed', last_update_date = ${at} WHERE id = ${task.id}`
  );
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "put_away_task_cn",
    entityId: task.id,
    fromState: "pending",
    toState: "completed",
    actorId: input.actorId,
    createdDate: at,
  });
  // Mirror the standard auto-clear: a fully put-away CN order goes 'clear'.
  const order = await queryGet<{ status: string }>(
    tx,
    sql`SELECT status FROM receiving_orders_cn WHERE id = ${task.receivingOrderCnId}`
  );
  if (order && order.status === "in_hand") {
    await queryRun(
      tx,
      sql`UPDATE receiving_orders_cn SET status = 'clear', last_update_date = ${at} WHERE id = ${task.receivingOrderCnId}`
    );
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order_cn",
      entityId: task.receivingOrderCnId,
      fromState: "in_hand",
      toState: "clear",
      actorId: input.actorId,
      createdDate: at,
    });
  }
  await emitEvent(tx, {
    type: "put_away_task_cn.completed",
    topics: ["/put-away-cn-tasks", "/put-away-tasks"],
    data: { taskId: task.id, receivingOrderCnId: task.receivingOrderCnId },
  });
  return { taskCompleted: true };
}

function cnPutAwayUniqueViolation(error: unknown): string | null {
  const outer = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = outer?.code ?? outer?.cause?.code;
  if (code !== "23505") return null;
  return outer?.constraint ?? outer?.cause?.constraint ?? "";
}

/** Complete wrapper: runs the batch in one tx and maps a racing duplicate
 *  (unique-index violation on the scan-event identity) onto the clean 409 —
 *  the pre-check inside the tx covers the sequential case. */
export async function completeCnPutAway(
  db: AppDb,
  input: { taskId: string; items: CompleteCnPutAwayItemInput[]; actorId: string }
): Promise<{ taskCompleted: boolean }> {
  try {
    return await db.transaction(async (tx) => completeCnPutAwayTx(tx, input));
  } catch (error) {
    const constraint = cnPutAwayUniqueViolation(error);
    if (constraint && (constraint.includes("order_raw") || constraint.includes("part_serial"))) {
      throw new HTTPException(409, { message: "label_already_scanned" });
    }
    throw error;
  }
}
