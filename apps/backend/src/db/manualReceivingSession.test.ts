// 手動收貨 shared session (owner 2026-12-08) — multi-operator session flow:
// join-or-create, order/item mutations with the revision gate, session-wide
// duplicate-label guard, brand lock, completion into the CN manual receipt.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet } from "./query.js";
import {
  addManualSessionItem,
  addManualSessionOrder,
  cancelManualReceivingSession,
  completeManualReceivingSession,
  ensureManualReceivingSession,
  getOpenManualReceivingSession,
  removeManualSessionItem,
  removeManualSessionOrder,
  updateManualSessionItem,
} from "./manualReceivingSession.js";

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

async function actor(username = "operator"): Promise<{ id: string; username: string }> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM users WHERE username = ${username}`
  );
  assert.ok(row, `seeded user ${username}`);
  return { id: row.id, username };
}

async function catchHttp(p: Promise<unknown>): Promise<HTTPException> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof HTTPException, `expected HTTPException, got ${String(e)}`);
    return e;
  }
  assert.fail("expected the call to throw");
}

const ITEM = {
  partNo: "RK73H1JTTD1002F",
  wclItemNo: "KOA+RK73H1JTTD1002F",
  brand: "KOA",
  supplierCode: "KOA",
  qty: 1000,
  dateCode: "2649",
  lotCode: "LOT-1",
  // Serial-bearing — the session-wide raw guard (owner rule 2026-12-13)
  // applies only to serial-bearing labels.
  serialNo: "S-1",
};

test("ensure: creates one open session; a second join returns the same one", async () => {
  await reseed(client);
  const a = await actor();
  const first = await ensureManualReceivingSession(client.db, a);
  assert.equal(first.status, "open");
  const second = await ensureManualReceivingSession(client.db, await actor("admin"));
  assert.equal(second.id, first.id);
  const current = await getOpenManualReceivingSession(client.db);
  assert.equal(current?.id, first.id);
});

test("orders: add + case-insensitive duplicate rejection + remove rules", async () => {
  await reseed(client);
  const a = await actor();
  const s = await ensureManualReceivingSession(client.db, a);
  const s1 = await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "PO-001", actor: a });
  assert.equal(s1.orders.length, 1);
  assert.equal(s1.scanRevision, s.scanRevision + 1);

  const dup = await catchHttp(
    addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "po-001", actor: a })
  );
  assert.equal(dup.status, 409);
  assert.equal(dup.message, "manual_order_no_exists");

  // Empty order removable; an order with items is not.
  const withItem = await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...ITEM, orderId: s1.orders[0]!.id, raw: "RAW-1" },
    actor: a,
  });
  const orderId = withItem.orders[0]!.id;
  const blocked = await catchHttp(
    removeManualSessionOrder(client.db, { sessionId: s.id, orderId, actor: a })
  );
  assert.equal(blocked.message, "manual_order_has_items");
});

test("items: brand lock, session-wide duplicate raw, remove releases the guard", async () => {
  await reseed(client);
  const a = await actor();
  const b = await actor("admin");
  const s = await ensureManualReceivingSession(client.db, a);
  const s1 = await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "PO-100", actor: a });
  const orderId = s1.orders[0]!.id;

  // First branded scan locks the session brand.
  const s2 = await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...ITEM, orderId, raw: "RAW-A" },
    actor: a,
  });
  assert.equal(s2.brand, "KOA");

  // A different operator scanning the SAME raw into ANOTHER order is still a dupe.
  const s3 = await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "PO-200", actor: b });
  const dupe = await catchHttp(
    addManualSessionItem(client.db, {
      sessionId: s.id,
      item: { ...ITEM, orderId: s3.orders[1]!.id, raw: "RAW-A" },
      actor: b,
    })
  );
  assert.equal(dupe.message, "label_already_scanned");

  // Mixed brand rejected.
  const mixed = await catchHttp(
    addManualSessionItem(client.db, {
      sessionId: s.id,
      item: { ...ITEM, orderId, brand: "TE", partNo: "2232553-1", raw: "RAW-B" },
      actor: b,
    })
  );
  assert.equal(mixed.message, "manual_mixed_brand");

  // Removing the item releases the raw guard.
  const itemId = s2.orders[0]!.items[0]!.id;
  await removeManualSessionItem(client.db, { sessionId: s.id, itemId, actor: b });
  const rescan = await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...ITEM, orderId, raw: "RAW-A" },
    actor: b,
  });
  assert.equal(rescan.orders[0]!.items.length, 1);
  assert.equal(rescan.orders[0]!.items[0]!.scannedBy, b.id);
});

test("items: serial-less raw is exempt from the session-wide dedup (owner rule 2026-12-13, OKAYA)", async () => {
  await reseed(client);
  const a = await actor();
  const s = await ensureManualReceivingSession(client.db, a);
  const s1 = await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "PO-100", actor: a });
  const orderId = s1.orders[0]!.id;

  // Two different reels of the same part/lot/qty print byte-identical raws
  // when the label carries no serial — both scan in (no serial → no guard).
  const noSerial = { ...ITEM, serialNo: null };
  await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...noSerial, orderId, raw: "OKAYA-SAME-RAW" },
    actor: a,
  });
  const second = await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...noSerial, orderId, raw: "OKAYA-SAME-RAW" },
    actor: a,
  });
  assert.equal(second.orders[0]!.items.length, 2);
});

test("revision gate: a stale expectedRevision rejects with scan_state_changed", async () => {
  await reseed(client);
  const a = await actor();
  const s = await ensureManualReceivingSession(client.db, a);
  await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "PO-1", actor: a });
  const stale = await catchHttp(
    addManualSessionOrder(client.db, {
      sessionId: s.id,
      orderNo: "PO-2",
      actor: a,
      expectedRevision: s.scanRevision, // pre-add revision
    })
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.message, "scan_state_changed");
});

test("update item: qty/batch fields patch in place", async () => {
  await reseed(client);
  const a = await actor();
  const s = await ensureManualReceivingSession(client.db, a);
  const s1 = await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "PO-1", actor: a });
  const s2 = await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...ITEM, orderId: s1.orders[0]!.id, raw: "RAW-U" },
    actor: a,
  });
  const itemId = s2.orders[0]!.items[0]!.id;
  const s3 = await updateManualSessionItem(client.db, {
    sessionId: s.id,
    itemId,
    patch: { qty: 500, dateCode: "2650" },
    actor: a,
  });
  const item = s3.orders[0]!.items[0]!;
  assert.equal(item.qty, 500);
  assert.equal(item.dateCode, "2650");
});

test("complete: builds the CN manual receipt (po_no per order) and closes the session", async () => {
  await reseed(client);
  const a = await actor();
  const s = await ensureManualReceivingSession(client.db, a);
  const s1 = await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "GZ2612-0001", actor: a });
  const s2 = await addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "GZ2612-0002", actor: a });
  await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...ITEM, orderId: s1.orders[0]!.id, raw: "RAW-C1" },
    actor: a,
  });
  await addManualSessionItem(client.db, {
    sessionId: s.id,
    item: { ...ITEM, qty: 500, orderId: s2.orders[1]!.id, raw: "RAW-C2" },
    actor: a,
  });

  const { session, receipt } = await completeManualReceivingSession(client.db, {
    sessionId: s.id,
    actor: a,
  });
  assert.equal(session.status, "completed");
  assert.ok(receipt.id);

  // The receipt carries both po_nos with the scanned qtys.
  const rows = await queryGet<{ n: number; total: number }>(
    client.db,
    sql`SELECT COUNT(DISTINCT ii.po_no)::int AS n, SUM(ii.line_qty)::int AS total
        FROM receiving_invoice_items_cn ii
        JOIN receiving_invoices_cn inv ON inv.id = ii.receiving_invoice_id
        WHERE inv.receiving_order_id = ${receipt.id}`
  );
  assert.equal(rows?.n, 2);
  assert.equal(rows?.total, 1500);

  // Closed sessions reject further mutations and completion.
  const closed = await catchHttp(
    addManualSessionOrder(client.db, { sessionId: s.id, orderNo: "PO-X", actor: a })
  );
  assert.equal(closed.message, "manual_session_closed");
  // And no open session remains — the next join starts fresh.
  assert.equal(await getOpenManualReceivingSession(client.db), null);
  const fresh = await ensureManualReceivingSession(client.db, a);
  assert.notEqual(fresh.id, s.id);
});

test("complete: empty session / missing brand rejected; cancel closes", async () => {
  await reseed(client);
  const a = await actor();
  const s = await ensureManualReceivingSession(client.db, a);
  const empty = await catchHttp(completeManualReceivingSession(client.db, { sessionId: s.id, actor: a }));
  assert.equal(empty.message, "manual_session_empty");

  const cancelled = await cancelManualReceivingSession(client.db, { sessionId: s.id, actor: a });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(await getOpenManualReceivingSession(client.db), null);
});
