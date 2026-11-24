// Auto-release of unconfirmed picking allocations during put-away
// (spec docs/superpowers/specs/2026-11-24-putaway-auto-release-dock-allocations-design.md).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet, queryAll } from "./query.js";
import { confirmReceivingArrival } from "./receiving.js";
import { insertReceivingOrder, insertPickingOrder } from "./test-fixtures.js";
import { recordPutAwayScan } from "./putaway.js";
import { HTTPException } from "hono/http-exception";

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

async function actorIdOf(username: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`);
  return row!.id;
}

async function orderIdOf(batchNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM receiving_orders WHERE batch_no = ${batchNo}`);
  return row!.id;
}

async function itemIdOf(orderId: string, partNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT rii.id FROM receiving_invoice_items rii
        JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} AND rii.part_no = ${partNo}`
  );
  return row!.id;
}

async function daitoInHand(): Promise<{ orderId: string; actorId: string }> {
  const actorId = await actorIdOf("operator");
  await insertReceivingOrder(client.db, "04958210", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-07-29", dateCode: "2610" },
    invoices: [
      {
        invoiceNo: "INV-04958210-01",
        wclCompanyName: "WCL Components Ltd",
        totalQty: 8000,
        totalCtn: 2,
        items: [
          { partNo: "RK73B1JTTD181G", poNo: "PO-DAI-301", poLine: "1", lineQty: 5000, dateCode: "2610", coo: "JP", cow: "JP", orgId: 2, subInventoryCode: "STORE1" },
          { partNo: "RK73H1JTTD4702F", poNo: "PO-DAI-301", poLine: "2", lineQty: 3000, dateCode: "2610", coo: "JP", cow: "JP", orgId: 2, subInventoryCode: "STORE1" },
        ],
      },
    ],
  });
  const orderId = await orderIdOf("04958210");
  await confirmReceivingArrival(client.db, orderId, actorId);
  return { orderId, actorId };
}

async function catchHttp(p: Promise<unknown>): Promise<HTTPException> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof HTTPException, `expected HTTPException, got ${err}`);
    return err;
  }
  assert.fail("expected HTTPException");
}

/** Insert an allocation of `qty` on the DAITO item for a fresh picking order. */
async function allocateDock(
  itemId: string,
  partNo: string,
  qty: number,
  opts: { manual?: boolean; orderId?: string; receivingOrderId?: string } = {}
): Promise<{ allocId: string; pickingOrderId: string }> {
  const pickingOrderId = await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: `SO-REL-${randomUUID().slice(0, 8)}` },
    items: [{ partNo, qty }],
  });
  const allocId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, receiving_order_id, qty, manual, created_date, last_update_date)
        VALUES (${allocId},
          (SELECT id FROM picking_items WHERE picking_order_id = ${pickingOrderId} LIMIT 1),
          ${opts.receivingOrderId ? null : itemId},
          ${opts.receivingOrderId ?? null},
          ${qty}, ${opts.manual ?? false}, now(), now())`
  );
  return { allocId, pickingOrderId };
}

test("scan: auto-releases unconfirmed picking allocations (rii-scoped, order-scoped, manual pin) before the remaining guard", async () => {
  await reseed(client);
  const { orderId, actorId } = await daitoInHand();
  const itemId = await itemIdOf(orderId, "RK73B1JTTD181G"); // lineQty 5000

  // 2000 rii-scoped engine rows + 1000 order-scoped + 500 manual pin — a stale
  // unconfirmed picking order physically holds 3500 of the 5000.
  const riiRows = [];
  for (let i = 0; i < 2; i++) riiRows.push(await allocateDock(itemId, "RK73B1JTTD181G", 1000));
  const orderScoped = await allocateDock(itemId, "RK73B1JTTD181G", 1000, { receivingOrderId: orderId });
  const manualPin = await allocateDock(itemId, "RK73B1JTTD181G", 500, { manual: true });
  const allIds = [...riiRows, orderScoped, manualPin].map((r) => r.allocId);

  // Full qty scans cleanly — the reservations were released in the same tx.
  const scan = await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: itemId, qty: 5000 });
  assert.equal(scan.qty, 5000);

  for (const allocId of allIds) {
    const gone = await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM allocations WHERE id = ${allocId}`);
    assert.equal(gone!.n, 0, `allocation ${allocId} should be released`);
    const ledger = await queryGet<{ n: number }>(
      client.db,
      sql`SELECT COUNT(*)::int AS n FROM inventory_transactions
          WHERE reference_id = ${allocId} AND txn_type = 'RESERVE' AND qty_type = 'reserved' AND qty_delta < 0
            AND txn_reason = 'put-away: release unconfirmed picking allocation'`
    );
    assert.equal(ledger!.n, 1, `release ledger row for ${allocId}`);
  }

  // Audit + SSE per affected picking order, status recomputed to 'pending'.
  const audits = await queryAll<{ n: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS n FROM transaction_logs WHERE metadata->>'action' = 'allocation_released' AND metadata->>'reason' = 'putaway'`
  );
  assert.equal(audits[0]!.n, 4);
  for (const { pickingOrderId } of [...riiRows, orderScoped, manualPin]) {
    const st = await queryGet<{ status: string; alloc: string }>(
      client.db,
      sql`SELECT status, allocation_status AS "alloc" FROM picking_orders WHERE id = ${pickingOrderId}`
    );
    assert.equal(st!.status, "pending");
    assert.equal(st!.alloc, "unallocated");
  }
});

test("scan: rows of a LIVE-LOCKED picking order are kept (scan capped by the reservation)", async () => {
  await reseed(client);
  const { orderId, actorId } = await daitoInHand();
  const itemId = await itemIdOf(orderId, "RK73B1JTTD181G");

  const { allocId, pickingOrderId } = await allocateDock(itemId, "RK73B1JTTD181G", 5000);
  await client.db.execute(
    sql`UPDATE picking_orders SET working_by = ${actorId}, working_at = now() WHERE id = ${pickingOrderId}`
  );

  const err = await catchHttp(recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: itemId, qty: 5000 }));
  assert.equal(err.status, 409);
  assert.equal(err.message, "scanned_qty_exceeds_remaining");

  const kept = await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM allocations WHERE id = ${allocId}`);
  assert.equal(kept!.n, 1);

  // After the lock expires (stale working_at) the same scan releases the rows.
  await client.db.execute(
    sql`UPDATE picking_orders SET working_at = now() - interval '2 hours' WHERE id = ${pickingOrderId}`
  );
  const scan = await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: itemId, qty: 5000 });
  assert.equal(scan.qty, 5000);
  const gone = await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM allocations WHERE id = ${allocId}`);
  assert.equal(gone!.n, 0);
});

test("scan: leftover rows of a picking_finished order are released too (phantom double-count)", async () => {
  await reseed(client);
  const { orderId, actorId } = await daitoInHand();
  const itemId = await itemIdOf(orderId, "RK73H1JTTD4702F"); // lineQty 3000

  const pickingOrderId = await insertPickingOrder(client.db, randomUUID(), {
    order: { orderNo: `SO-REL-FIN-${randomUUID().slice(0, 6)}` },
    items: [{ partNo: "RK73H1JTTD4702F", qty: 1000 }],
  });
  const allocId = randomUUID();
  await client.db.execute(
    sql`INSERT INTO allocations (id, picking_item_id, receiving_invoice_item_id, qty, manual, created_date, last_update_date)
        VALUES (${allocId}, (SELECT id FROM picking_items WHERE picking_order_id = ${pickingOrderId} LIMIT 1), ${itemId}, 1000, false, now(), now())`
  );
  await client.db.execute(
    sql`UPDATE picking_orders SET status = 'picking_finished' WHERE id = ${pickingOrderId}`
  );

  // Finish consumes a finished order's rows, so any leftover row is a phantom
  // reservation that double-counts picked_qty — released like the rest.
  const scan = await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: itemId, qty: 3000 });
  assert.equal(scan.qty, 3000);
  const gone = await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM allocations WHERE id = ${allocId}`);
  assert.equal(gone!.n, 0);
});

test("scan: allocations of OTHER receiving orders are untouched", async () => {
  await reseed(client);
  const { orderId, actorId } = await daitoInHand();

  // Another receiving order's item holds an allocation.
  await insertReceivingOrder(client.db, "04958211", {
    order: { supplierCode: "DAITO", deliveryDate: "2026-07-30", dateCode: "2611" },
    invoices: [
      {
        invoiceNo: "INV-04958211-01",
        wclCompanyName: "WCL Components Ltd",
        totalQty: 1000,
        totalCtn: 1,
        items: [{ partNo: "RK73B1JTTD181G", poNo: "PO-DAI-302", poLine: "1", lineQty: 1000, dateCode: "2611", coo: "JP", cow: "JP", orgId: 2, subInventoryCode: "STORE1" }],
      },
    ],
  });
  const otherOrderId = await orderIdOf("04958211");
  const otherItemId = await itemIdOf(otherOrderId, "RK73B1JTTD181G");
  const { allocId } = await allocateDock(otherItemId, "RK73B1JTTD181G", 1000);

  const itemId = await itemIdOf(orderId, "RK73B1JTTD181G");
  await recordPutAwayScan(client.db, orderId, { actorId, receivingInvoiceItemId: itemId, qty: 5000 });
  const kept = await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM allocations WHERE id = ${allocId}`);
  assert.equal(kept!.n, 1);
});
