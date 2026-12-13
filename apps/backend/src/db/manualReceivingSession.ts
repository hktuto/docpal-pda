// 手動收貨 shared session (owner 2026-12-08): several operators scan into the
// SAME manual-receiving task at once. The task moved from PDA-local staging
// to a server session modelled on the CN receiving scan's shared-PDA
// pattern (cnScanConcurrency): every mutation locks the session row
// FOR UPDATE, carries the client's expectedRevision (mismatch → 409
// scan_state_changed → the PDA reloads), bumps the revision, and emits an
// SSE event so other devices refresh.
//
// One OPEN session at a time: POST /sessions returns the open session,
// creating it on first use; complete/cancel closes it. Completion builds the
// existing CnManualReceiptOrderInput[] and delegates to
// createCnManualReceipt (unchanged receipt semantics).

import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import { queryAll, queryGet, type DbOrTx } from "./query.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import { createCnManualReceipt, type CnManualReceiptOrderInput } from "./receivingCn.js";

export interface ManualSessionItem {
  id: string;
  orderId: string;
  partNo: string;
  wclItemNo: string | null;
  brand: string | null;
  supplierCode: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  raw: string | null;
  serialNo: string | null;
  scannedBy: string;
  scannedByName: string | null;
  createdDate: Date;
}

export interface ManualSessionOrder {
  id: string;
  orderNo: string;
  createdBy: string;
  createdByName: string | null;
  createdDate: Date;
  items: ManualSessionItem[];
}

export interface ManualSessionState {
  id: string;
  status: string;
  brand: string | null;
  supplierCode: string | null;
  scanRevision: number;
  createdBy: string;
  createdByName: string | null;
  createdDate: Date;
  orders: ManualSessionOrder[];
}

interface SessionRow {
  id: string;
  status: string;
  brand: string | null;
  supplierCode: string | null;
  scanRevision: number;
  createdBy: string;
  createdByName: string | null;
  createdDate: Date;
}

const SESSION_SELECT = sql`
  SELECT s.id, s.status, s.brand, s.supplier_code AS "supplierCode",
         s.scan_revision AS "scanRevision", s.created_by AS "createdBy",
         u.display_name AS "createdByName", s.created_date AS "createdDate"
  FROM manual_receiving_sessions s
  LEFT JOIN users u ON u.id = s.created_by`;

async function loadSessionState(db: DbOrTx, sessionId: string): Promise<ManualSessionState | null> {
  const session = await queryGet<SessionRow>(db, sql`${SESSION_SELECT} WHERE s.id = ${sessionId}`);
  if (!session) return null;
  const orders = await queryAll<Omit<ManualSessionOrder, "items">>(
    db,
    sql`SELECT o.id, o.order_no AS "orderNo", o.created_by AS "createdBy",
               u.display_name AS "createdByName", o.created_date AS "createdDate"
        FROM manual_receiving_session_orders o
        LEFT JOIN users u ON u.id = o.created_by
        WHERE o.session_id = ${sessionId}
        ORDER BY o.created_date, o.id`
  );
  const items = await queryAll<ManualSessionItem>(
    db,
    sql`SELECT i.id, i.order_id AS "orderId", i.part_no AS "partNo", i.wcl_item_no AS "wclItemNo",
               i.brand, i.supplier_code AS "supplierCode", i.qty,
               i.date_code AS "dateCode", i.lot_code AS "lotCode", i.coo, i.cow, i.raw, i.serial_no AS "serialNo",
               i.scanned_by AS "scannedBy", u.display_name AS "scannedByName",
               i.created_date AS "createdDate"
        FROM manual_receiving_session_items i
        LEFT JOIN users u ON u.id = i.scanned_by
        WHERE i.session_id = ${sessionId} AND i.removed_at IS NULL
        ORDER BY i.created_date, i.id`
  );
  const byOrder = new Map<string, ManualSessionItem[]>();
  for (const item of items) {
    const list = byOrder.get(item.orderId) ?? [];
    list.push(item);
    byOrder.set(item.orderId, list);
  }
  return { ...session, orders: orders.map((o) => ({ ...o, items: byOrder.get(o.id) ?? [] })) };
}

/** The single OPEN session with its full state (null when none). */
export async function getOpenManualReceivingSession(db: DbOrTx): Promise<ManualSessionState | null> {
  const row = await queryGet<{ id: string }>(
    db,
    sql`SELECT id FROM manual_receiving_sessions WHERE status = 'open' ORDER BY created_date DESC LIMIT 1`
  );
  return row ? loadSessionState(db, row.id) : null;
}

/** Get-or-create the open session (the page's join/create entry point). */
export async function ensureManualReceivingSession(
  db: DbOrTx,
  actor: { id: string }
): Promise<ManualSessionState> {
  const existing = await getOpenManualReceivingSession(db);
  if (existing) return existing;
  const id = newId();
  const at = now();
  try {
    await db.execute(
      sql`INSERT INTO manual_receiving_sessions (id, status, scan_revision, created_by, created_date, last_update_date)
          VALUES (${id}, 'open', 0, ${actor.id}, ${at}, ${at})`
    );
  } catch {
    // Racing creator — the unique-by-convention open session now exists.
    const winner = await getOpenManualReceivingSession(db);
    if (winner) return winner;
    throw new HTTPException(409, { message: "manual_session_race" });
  }
  return (await loadSessionState(db, id))!;
}

// ---------------------------------------------------------------------------
// Mutations — all follow: lock session row → revision gate → write → bump → SSE.
// ---------------------------------------------------------------------------

interface LockedSession {
  id: string;
  status: string;
  brand: string | null;
  supplierCode: string | null;
  scanRevision: number;
}

async function lockOpenSession(tx: DbOrTx, sessionId: string, expectedRevision?: number): Promise<LockedSession> {
  const row = await queryGet<LockedSession>(
    tx,
    sql`SELECT id, status, brand, supplier_code AS "supplierCode", scan_revision AS "scanRevision"
        FROM manual_receiving_sessions WHERE id = ${sessionId} FOR UPDATE`
  );
  if (!row) throw new HTTPException(404, { message: "manual_session_not_found" });
  if (row.status !== "open") throw new HTTPException(409, { message: "manual_session_closed" });
  if (expectedRevision !== undefined) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new HTTPException(400, { message: "invalid_payload: expectedRevision must be a non-negative integer" });
    }
    if (row.scanRevision !== expectedRevision) {
      throw new HTTPException(409, { message: "scan_state_changed" });
    }
  }
  return row;
}

async function bumpSession(tx: DbOrTx, sessionId: string, mutation: string, actorId: string): Promise<number> {
  const at = now();
  const row = await queryGet<{ scanRevision: number }>(
    tx,
    sql`UPDATE manual_receiving_sessions
        SET scan_revision = scan_revision + 1, last_update_date = ${at}
        WHERE id = ${sessionId}
        RETURNING scan_revision AS "scanRevision"`
  );
  const revision = row?.scanRevision ?? 0;
  await emitEvent(tx, {
    type: "manual_receiving.session_updated",
    topics: ["/manual-receiving"],
    data: { sessionId, revision, mutation, actorId },
  });
  return revision;
}

export async function addManualSessionOrder(
  db: DbOrTx,
  input: { sessionId: string; orderNo: string; actor: { id: string }; expectedRevision?: number }
): Promise<ManualSessionState> {
  const orderNo = input.orderNo.trim();
  if (!orderNo) throw new HTTPException(400, { message: "invalid_payload: orderNo is required" });
  return db.transaction(async (tx) => {
    await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const dupe = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM manual_receiving_session_orders
          WHERE session_id = ${input.sessionId} AND upper(order_no) = upper(${orderNo})`
    );
    if (dupe) throw new HTTPException(409, { message: "manual_order_no_exists" });
    await tx.execute(
      sql`INSERT INTO manual_receiving_session_orders (id, session_id, order_no, created_by, created_date)
          VALUES (${newId()}, ${input.sessionId}, ${orderNo}, ${input.actor.id}, ${now()})`
    );
    await bumpSession(tx, input.sessionId, "order_added", input.actor.id);
    return (await loadSessionState(tx, input.sessionId))!;
  });
}

export async function renameManualSessionOrder(
  db: DbOrTx,
  input: { sessionId: string; orderId: string; orderNo: string; actor: { id: string }; expectedRevision?: number }
): Promise<ManualSessionState> {
  const orderNo = input.orderNo.trim();
  if (!orderNo) throw new HTTPException(400, { message: "invalid_payload: orderNo is required" });
  return db.transaction(async (tx) => {
    await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const order = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM manual_receiving_session_orders WHERE id = ${input.orderId} AND session_id = ${input.sessionId}`
    );
    if (!order) throw new HTTPException(404, { message: "manual_order_not_found" });
    const dupe = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM manual_receiving_session_orders
          WHERE session_id = ${input.sessionId} AND upper(order_no) = upper(${orderNo}) AND id <> ${input.orderId}`
    );
    if (dupe) throw new HTTPException(409, { message: "manual_order_no_exists" });
    await tx.execute(
      sql`UPDATE manual_receiving_session_orders SET order_no = ${orderNo} WHERE id = ${input.orderId}`
    );
    await bumpSession(tx, input.sessionId, "order_renamed", input.actor.id);
    return (await loadSessionState(tx, input.sessionId))!;
  });
}

export async function removeManualSessionOrder(
  db: DbOrTx,
  input: { sessionId: string; orderId: string; actor: { id: string }; expectedRevision?: number }
): Promise<ManualSessionState> {
  return db.transaction(async (tx) => {
    await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const order = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM manual_receiving_session_orders WHERE id = ${input.orderId} AND session_id = ${input.sessionId}`
    );
    if (!order) throw new HTTPException(404, { message: "manual_order_not_found" });
    const itemCount = await queryGet<{ n: number }>(
      tx,
      sql`SELECT COUNT(*)::int AS n FROM manual_receiving_session_items
          WHERE order_id = ${input.orderId} AND removed_at IS NULL`
    );
    if ((itemCount?.n ?? 0) > 0) throw new HTTPException(409, { message: "manual_order_has_items" });
    await tx.execute(sql`DELETE FROM manual_receiving_session_orders WHERE id = ${input.orderId}`);
    await bumpSession(tx, input.sessionId, "order_removed", input.actor.id);
    return (await loadSessionState(tx, input.sessionId))!;
  });
}

export interface ManualSessionItemInput {
  orderId: string;
  partNo: string;
  wclItemNo?: string | null;
  brand?: string | null;
  supplierCode?: string | null;
  qty: number;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  raw?: string | null;
  /** Decoded supplier serial — gates the session-wide raw dedup (owner rule
   *  2026-12-13: serial-less labels are exempt). */
  serialNo?: string | null;
}

export async function addManualSessionItem(
  db: DbOrTx,
  input: { sessionId: string; item: ManualSessionItemInput; actor: { id: string }; expectedRevision?: number }
): Promise<ManualSessionState> {
  const item = input.item;
  const partNo = item.partNo.trim();
  if (!partNo) throw new HTTPException(400, { message: "invalid_payload: partNo is required" });
  if (!Number.isInteger(item.qty) || item.qty <= 0) {
    throw new HTTPException(400, { message: "invalid_payload: qty must be a positive integer" });
  }
  return db.transaction(async (tx) => {
    const session = await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const order = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM manual_receiving_session_orders WHERE id = ${item.orderId} AND session_id = ${input.sessionId}`
    );
    if (!order) throw new HTTPException(404, { message: "manual_order_not_found" });
    // Session-wide duplicate label guard (stricter than the old per-order
    // local check — one physical label = one receipt line). Owner rule
    // (2026-12-13): the raw key applies ONLY when the scan decoded a serial
    // — serial-less labels (OKAYA) share byte-identical raws across
    // different reels.
    const raw = item.raw?.trim() || null;
    const serialNo = item.serialNo?.trim() || null;
    if (raw && serialNo) {
      const dupe = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM manual_receiving_session_items
            WHERE session_id = ${input.sessionId} AND raw = ${raw} AND removed_at IS NULL`
      );
      if (dupe) throw new HTTPException(409, { message: "label_already_scanned" });
    }
    // Brand lock: the first branded item pins the session; other brands are
    // rejected (one receipt = one brand, same rule as the old local flow).
    const brand = item.brand?.trim() || null;
    if (brand) {
      if (!session.brand) {
        await tx.execute(
          sql`UPDATE manual_receiving_sessions
              SET brand = ${brand}, supplier_code = ${item.supplierCode?.trim() || null}
              WHERE id = ${input.sessionId}`
        );
      } else if (session.brand !== brand) {
        throw new HTTPException(409, { message: "manual_mixed_brand" });
      }
    }
    await tx.execute(
      sql`INSERT INTO manual_receiving_session_items
            (id, session_id, order_id, part_no, wcl_item_no, brand, supplier_code, qty,
             date_code, lot_code, coo, cow, raw, serial_no, scanned_by, created_date, last_update_date)
          VALUES (${newId()}, ${input.sessionId}, ${item.orderId}, ${partNo},
                  ${item.wclItemNo?.trim() || null}, ${brand}, ${item.supplierCode?.trim() || null},
                  ${item.qty}, ${item.dateCode?.trim() || null}, ${item.lotCode?.trim() || null},
                  ${item.coo?.trim() || null}, ${item.cow?.trim() || null}, ${raw}, ${serialNo},
                  ${input.actor.id}, ${now()}, ${now()})`
    );
    await bumpSession(tx, input.sessionId, "item_added", input.actor.id);
    return (await loadSessionState(tx, input.sessionId))!;
  });
}

export async function updateManualSessionItem(
  db: DbOrTx,
  input: {
    sessionId: string;
    itemId: string;
    patch: Partial<Pick<ManualSessionItemInput, "partNo" | "wclItemNo" | "qty" | "dateCode" | "lotCode" | "coo" | "cow">>;
    actor: { id: string };
    expectedRevision?: number;
  }
): Promise<ManualSessionState> {
  return db.transaction(async (tx) => {
    await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const existing = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM manual_receiving_session_items
          WHERE id = ${input.itemId} AND session_id = ${input.sessionId} AND removed_at IS NULL`
    );
    if (!existing) throw new HTTPException(404, { message: "manual_item_not_found" });
    const p = input.patch;
    if (p.qty !== undefined && (!Number.isInteger(p.qty) || p.qty <= 0)) {
      throw new HTTPException(400, { message: "invalid_payload: qty must be a positive integer" });
    }
    if (p.partNo !== undefined && !p.partNo.trim()) {
      throw new HTTPException(400, { message: "invalid_payload: partNo is required" });
    }
    const sets: ReturnType<typeof sql>[] = [];
    if (p.partNo !== undefined) sets.push(sql`part_no = ${p.partNo.trim()}`);
    if (p.wclItemNo !== undefined) sets.push(sql`wcl_item_no = ${p.wclItemNo?.trim() || null}`);
    if (p.qty !== undefined) sets.push(sql`qty = ${p.qty}`);
    if (p.dateCode !== undefined) sets.push(sql`date_code = ${p.dateCode?.trim() || null}`);
    if (p.lotCode !== undefined) sets.push(sql`lot_code = ${p.lotCode?.trim() || null}`);
    if (p.coo !== undefined) sets.push(sql`coo = ${p.coo?.trim() || null}`);
    if (p.cow !== undefined) sets.push(sql`cow = ${p.cow?.trim() || null}`);
    if (sets.length === 0) throw new HTTPException(400, { message: "invalid_payload: nothing to update" });
    sets.push(sql`last_update_date = ${now()}`);
    await tx.execute(
      sql`UPDATE manual_receiving_session_items SET ${sql.join(sets, sql`, `)} WHERE id = ${input.itemId}`
    );
    await bumpSession(tx, input.sessionId, "item_updated", input.actor.id);
    return (await loadSessionState(tx, input.sessionId))!;
  });
}

export async function removeManualSessionItem(
  db: DbOrTx,
  input: { sessionId: string; itemId: string; actor: { id: string }; expectedRevision?: number }
): Promise<ManualSessionState> {
  return db.transaction(async (tx) => {
    await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const at = now();
    const updated = await queryGet<{ id: string }>(
      tx,
      sql`UPDATE manual_receiving_session_items
          SET removed_at = ${at}, removed_by = ${input.actor.id}, last_update_date = ${at}
          WHERE id = ${input.itemId} AND session_id = ${input.sessionId} AND removed_at IS NULL
          RETURNING id`
    );
    if (!updated) throw new HTTPException(404, { message: "manual_item_not_found" });
    await bumpSession(tx, input.sessionId, "item_removed", input.actor.id);
    return (await loadSessionState(tx, input.sessionId))!;
  });
}

/** 完成: build the receipt from the session's active items and delegate to
 *  the unchanged createCnManualReceipt, then close the session. */
export async function completeManualReceivingSession(
  db: DbOrTx,
  input: { sessionId: string; actor: { id: string; username: string }; expectedRevision?: number }
): Promise<{ session: ManualSessionState; receipt: Awaited<ReturnType<typeof createCnManualReceipt>> }> {
  return db.transaction(async (tx) => {
    const session = await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const state = (await loadSessionState(tx, input.sessionId))!;
    const orders: CnManualReceiptOrderInput[] = state.orders
      .filter((o) => o.items.length > 0)
      .map((o) => ({
        orderNo: o.orderNo,
        items: o.items.map((i) => ({
          partNo: i.partNo,
          qty: i.qty,
          ...(i.wclItemNo ? { wclItemNo: i.wclItemNo } : {}),
          ...(i.brand ?? session.brand ? { brand: (i.brand ?? session.brand)! } : {}),
          ...(i.supplierCode ?? session.supplierCode ? { supplierCode: (i.supplierCode ?? session.supplierCode)! } : {}),
          ...(i.dateCode ? { dateCode: i.dateCode } : {}),
          ...(i.lotCode ? { lotCode: i.lotCode } : {}),
          ...(i.coo ? { coo: i.coo } : {}),
          ...(i.cow ? { cow: i.cow } : {}),
          ...(i.raw ? { raw: i.raw } : {}),
        })),
      }));
    if (orders.length === 0) throw new HTTPException(409, { message: "manual_session_empty" });
    if (!session.brand && !orders.some((o) => o.items.some((i) => i.brand))) {
      throw new HTTPException(409, { message: "manual_brand_required" });
    }
    const receipt = await createCnManualReceipt(tx as never, { orders, actor: input.actor });
    const at = now();
    await tx.execute(
      sql`UPDATE manual_receiving_sessions
          SET status = 'completed', completed_by = ${input.actor.id}, completed_date = ${at}, last_update_date = ${at}
          WHERE id = ${input.sessionId}`
    );
    await bumpSession(tx, input.sessionId, "completed", input.actor.id);
    return { session: (await loadSessionState(tx, input.sessionId))!, receipt };
  });
}

export async function cancelManualReceivingSession(
  db: DbOrTx,
  input: { sessionId: string; actor: { id: string }; expectedRevision?: number }
): Promise<ManualSessionState> {
  return db.transaction(async (tx) => {
    await lockOpenSession(tx, input.sessionId, input.expectedRevision);
    const at = now();
    await tx.execute(
      sql`UPDATE manual_receiving_sessions SET status = 'cancelled', last_update_date = ${at} WHERE id = ${input.sessionId}`
    );
    await bumpSession(tx, input.sessionId, "cancelled", input.actor.id);
    return (await loadSessionState(tx, input.sessionId))!;
  });
}
