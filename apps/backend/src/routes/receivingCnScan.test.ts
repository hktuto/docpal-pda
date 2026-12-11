// CN receiving scan task routes (specs
// docs/superpowers/plans/2026-11-01-cn-receiving-scan.md and
// docs/superpowers/specs/2026-11-04-cn-receiving-scan-grouping-design.md): the
// pdf path's confirm/cron finalize moves a CN order to `scanning`; the PDA
// scans physical labels and the server-side aggregate matcher credits the
// matching OPEN items FIFO (partial credits stay open, over-scan →
// warning/qty_mismatch + lastScan.overQty), flags resolve to error, reset
// clears, and finalize receives min(scan_qty, line_qty) on the non-error
// lines into the CN put-away world. Seeds the scanning order directly (no
// DocPal workflow needed).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { _setCnReceivingForTests, _resetFlowConfigForTests } from "../config.js";
import { queryAll, queryGet } from "../db/query.js";
import { getCnPutAwayTaskDetail } from "../db/putawayCn.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../index.js"))["app"];

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
  _setCnReceivingForTests(true); // the whole surface 404s while the receiving-cn step is off
});

after(() => {
  _resetFlowConfigForTests();
});

async function login(username: string, password: string): Promise<string> {
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token as string;
}

interface SeedItem {
  partNo: string;
  lineQty: number | null;
  wclItemNo?: string;
  poNo?: string;
  poLine?: string;
  ctnNo?: string;
  dateCode?: string;
  lotCode?: string;
  coo?: string;
  cow?: string;
}

/** Seed a CN order straight at `scanning` (what confirm/finalize produces). */
async function seedScanningOrder(batchNo: string, items: SeedItem[]): Promise<{ orderId: string; itemIds: string[] }> {
  const orderId = `cn-order-${batchNo}`;
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id, arrived_at)
        VALUES (${orderId}, ${batchNo}, 'scanning', '2026-10-10', 2, now())`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id)
        VALUES (${`cn-inv-${batchNo}`}, ${orderId}, ${`INV-${batchNo}`}, 2)`
  );
  const itemIds: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const itemId = `cn-item-${batchNo}-${i}`;
    itemIds.push(itemId);
    const it = items[i];
    await client.db.execute(
      sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, po_no, po_line, line_qty, received_qty, ctn_no, date_code, lot_code, coo, cow, org_id, sub_inventory_code)
          VALUES (${itemId}, ${`cn-inv-${batchNo}`}, ${it.partNo}, ${it.wclItemNo ?? null}, ${it.poNo ?? "PO-1"}, ${it.poLine ?? null},
                  ${it.lineQty}, 0, ${it.ctnNo ?? null}, ${it.dateCode ?? null}, ${it.lotCode ?? null}, ${it.coo ?? null}, ${it.cow ?? null}, 2, 'STORE1')`
    );
  }
  return { orderId, itemIds };
}

let testRequestSeq = 0;
function nextTestRequestId(): string {
  testRequestSeq += 1;
  return `00000000-0000-4000-8000-${String(testRequestSeq).padStart(12, "0")}`;
}

async function call(token: string, method: string, url: string, body?: unknown) {
  if (method === "POST" && url.endsWith("/scan-aggregate") && body && typeof body === "object") {
    const input = body as Record<string, unknown>;
    body = {
      clientScanId: nextTestRequestId(),
      source: input.raw === undefined ? "manual" : "scan",
      ...input,
    };
  }
  return app.request(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function currentRevision(token: string, orderId: string): Promise<number> {
  const res = await call(token, "GET", `/receiving-cn/scan-tasks/${orderId}`);
  if (res.status === 404) return 0; // terminal/missing routes still exercise the mutation's own status check
  assert.equal(res.status, 200);
  return ((await res.json()) as { order: { scanRevision: number } }).order.scanRevision;
}

async function flag(token: string, orderId: string, itemId: string, body: Record<string, unknown> = { reason: "short_ship" }) {
  return call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/flag`, {
    ...body,
    itemIds: [itemId],
    expectedRevision: await currentRevision(token, orderId),
  });
}

async function reset(token: string, orderId: string, itemId: string) {
  return call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/reset`, {
    itemIds: [itemId],
    expectedRevision: await currentRevision(token, orderId),
  });
}

async function removeEvent(token: string, orderId: string, eventId: string) {
  return call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-events/${eventId}/remove`, {
    expectedRevision: await currentRevision(token, orderId),
  });
}

async function finalize(token: string, orderId: string, body: Record<string, unknown> = {}) {
  return call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/finalize`, {
    ...body,
    expectedRevision: await currentRevision(token, orderId),
  });
}

interface DetailItem {
  id: string;
  partNo: string;
  scanStatus: string | null;
  scanQty: number | null;
  scanReason: string | null;
  scanNote: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

interface ScanEventRow {
  id: string;
  qty: number;
  raw: string | null;
  takes: { itemId: string; qty: number }[];
}

interface AggregateResponse {
  order: { id: string; batchNo: string; status: string; scanRevision: number };
  items: DetailItem[];
  lastScan: { overQty: number; eventId: string; clientScanId: string };
  scanEvents: ScanEventRow[];
}

test("config gate: the scan-task surface 404s while the receiving-cn step is off", async () => {
  await reseed(client);
  _setCnReceivingForTests(false);
  try {
    const token = await login("operator", "DocPal2026!");
    const res = await call(token, "GET", "/receiving-cn/scan-tasks");
    assert.equal(res.status, 404);
  } finally {
    _setCnReceivingForTests(true);
  }
});

test("list: only scanning orders, with item/resolved counts, oldest first", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  await seedScanningOrder("CN-SCAN-L1", [
    { partNo: "PART-A", lineQty: 100 },
    { partNo: "PART-B", lineQty: 50 },
  ]);
  await seedScanningOrder("CN-SCAN-L2", [{ partNo: "PART-C", lineQty: 10 }]);
  // Non-scanning orders are excluded.
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES ('cn-order-ih', 'CN-IH-1', 'in_hand', 2)`
  );
  // Resolve L2's item via the aggregate scan to check the resolved count.
  await call(token, "POST", "/receiving-cn/scan-tasks/cn-order-CN-SCAN-L2/scan-aggregate", { partNo: "PART-C", qty: 10 });

  const res = await call(token, "GET", "/receiving-cn/scan-tasks");
  assert.equal(res.status, 200);
  const rows = (await res.json()) as {
    id: string;
    batchNo: string;
    invoiceNos: string;
    itemCount: number;
    resolvedCount: number;
    orgId: number;
  }[];
  assert.equal(rows.length, 2);
  assert.equal(rows[0].batchNo, "CN-SCAN-L1"); // oldest first
  assert.equal(rows[0].itemCount, 2);
  assert.equal(rows[0].resolvedCount, 0);
  assert.equal(rows[0].invoiceNos, "INV-CN-SCAN-L1");
  assert.equal(rows[1].batchNo, "CN-SCAN-L2");
  assert.equal(rows[1].resolvedCount, 1);
});

test("detail: order + items with scan fields; 404 receiving_cn_scan_task_not_found unless scanning", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-D1", [
    { partNo: "RK73B1JTTD181G", lineQty: 300, wclItemNo: "WCL/181G", poNo: "329062100T3", dateCode: "2641" },
  ]);

  const res = await call(token, "GET", `/receiving-cn/scan-tasks/${orderId}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    order: { id: string; batchNo: string; status: string; invoiceNos: string };
    items: {
      id: string;
      partNo: string;
      wclItemNo: string | null;
      poNo: string | null;
      lineQty: number;
      dateCode: string | null;
      orgId: number;
      subInventoryCode: string | null;
      scanStatus: string | null;
      scanQty: number | null;
    }[];
  };
  assert.equal(body.order.batchNo, "CN-SCAN-D1");
  assert.equal(body.order.status, "scanning");
  assert.equal(body.order.invoiceNos, "INV-CN-SCAN-D1");
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].id, itemIds[0]);
  assert.equal(body.items[0].partNo, "RK73B1JTTD181G");
  assert.equal(body.items[0].lineQty, 300);
  assert.equal(body.items[0].subInventoryCode, "STORE1");
  assert.equal(body.items[0].scanStatus, null);

  // A non-scanning order is not a scan task.
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES ('cn-order-pend', 'CN-PEND-1', 'pending', 2)`
  );
  const pending = await call(token, "GET", "/receiving-cn/scan-tasks/cn-order-pend");
  assert.equal(pending.status, 404);
  assert.match(await pending.text(), /receiving_cn_scan_task_not_found/);
  const missing = await call(token, "GET", "/receiving-cn/scan-tasks/nope");
  assert.equal(missing.status, 404);
});

test("aggregate scan: FIFO credit across same-part lines; partial credit stays open; response is the full detail + lastScan", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-A1", [
    { partNo: "PART-A", lineQty: 100, poNo: "PO-1", poLine: "1" },
    { partNo: "PART-A", lineQty: 50, poNo: "PO-1", poLine: "2" },
    { partNo: "PART-B", lineQty: 10 },
  ]);

  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    partNo: "PART-A",
    qty: 120,
    lotCode: "L9",
    coo: "JP",
    raw: ":RAW-1:",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  assert.equal(body.order.id, orderId);
  assert.equal(body.items.length, 3);
  assert.equal(body.lastScan.overQty, 0);
  assert.ok(body.lastScan.eventId);
  assert.ok(body.lastScan.clientScanId);
  const [l1, l2, l3] = body.items;
  assert.equal(l1.id, itemIds[0]);
  assert.deepEqual([l1.scanQty, l1.scanStatus], [100, "ok"]); // fully covered → ok
  assert.equal(l1.lotCode, "L9"); // batch fields filled (line was NULL)
  assert.equal(l1.coo, "JP");
  assert.equal(l2.id, itemIds[1]);
  assert.deepEqual([l2.scanQty, l2.scanStatus], [20, null]); // partial → stays open
  assert.equal(l2.lotCode, "L9");
  assert.deepEqual([l3.scanQty, l3.scanStatus], [null, null]); // other part untouched

  // The partial line keeps accumulating; completing it flips it to ok.
  const again = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 30 });
  assert.equal(again.status, 200);
  const againBody = (await again.json()) as AggregateResponse;
  assert.deepEqual([againBody.items[1].scanQty, againBody.items[1].scanStatus], [50, "ok"]);

  // Audit rows per credited line.
  const logs = await queryAll<{ toState: string; metadata: Record<string, unknown> }>(
    client.db,
    sql`SELECT to_state AS "toState", metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND entity_id IN (${itemIds[0]}, ${itemIds[1]})
        ORDER BY created_date, id`
  );
  assert.deepEqual(
    logs.map((l) => l.toState),
    ["scan_ok", "scan_partial", "scan_ok"]
  );
  assert.equal(logs[0].metadata.qty, 100);
  assert.equal(logs[0].metadata.raw, ":RAW-1:");
  assert.equal(logs[1].metadata.qty, 20);
  assert.equal(logs[2].metadata.qty, 30);
});

test("aggregate scan: part match is space/case-insensitive with TE AMP(...) unwrap, any label↔line key cross combination", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId } = await seedScanningOrder("CN-SCAN-A2", [
    { partNo: "AMP(640385-8)", wclItemNo: "TE-AMP(640385-8)", lineQty: 10 },
  ]);
  // The label scans the bare MPN with odd spacing/casing.
  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    itemId: " 640385-8 ",
    qty: 10,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  assert.deepEqual([body.items[0].scanQty, body.items[0].scanStatus], [10, "ok"]);
});

test("aggregate scan: over-scan dumps into the last credited line → warning/qty_mismatch + lastScan.overQty", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-A3", [
    { partNo: "PART-A", lineQty: 100, poNo: "PO-1", poLine: "1" },
    { partNo: "PART-A", lineQty: 50, poNo: "PO-1", poLine: "2" },
  ]);
  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 170 });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  assert.equal(body.lastScan.overQty, 20);
  assert.ok(body.lastScan.eventId);
  assert.ok(body.lastScan.clientScanId);
  const [l1, l2] = body.items;
  assert.equal(l1.id, itemIds[0]);
  assert.deepEqual([l1.scanQty, l1.scanStatus], [100, "ok"]);
  assert.equal(l2.id, itemIds[1]);
  assert.deepEqual([l2.scanQty, l2.scanStatus, l2.scanReason], [70, "warning", "qty_mismatch"]);
});

test("aggregate scan: matching is part-only — label batch fields never filter lines and overwrite the credited line's OCR values", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-A4", [
    { partNo: "PART-A", lineQty: 100, dateCode: "2641", coo: "JP" },
    { partNo: "PART-A", lineQty: 50 }, // NULL batch fields
  ]);

  // A label with dateCode 2641 credits both FIFO (line 2's NULL fields never excluded it).
  const hit = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    partNo: "PART-A",
    qty: 150,
    dateCode: "2641",
  });
  assert.equal(hit.status, 200);
  const hitBody = (await hit.json()) as AggregateResponse;
  assert.deepEqual([hitBody.items[0].scanQty, hitBody.items[0].scanStatus], [100, "ok"]);
  assert.deepEqual([hitBody.items[1].scanQty, hitBody.items[1].scanStatus], [50, "ok"]);

  // A conflicting dateCode still matches — the OCR date_code is replaced by the scanned one.
  const { orderId: orderId2 } = await seedScanningOrder("CN-SCAN-A5", [{ partNo: "PART-A", lineQty: 100, dateCode: "2641" }]);
  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId2}/scan-aggregate`, {
    partNo: "PART-A",
    qty: 10,
    dateCode: "2645",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  assert.equal(body.items[0].scanQty, 10);
  assert.equal(body.items[0].dateCode, "2645");

  // A label without batch fields also matches; untouched lines keep their OCR values.
  const plain = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId2}/scan-aggregate`, { partNo: "PART-A", qty: 10 });
  assert.equal(plain.status, 200);
  const plainBody = (await plain.json()) as AggregateResponse;
  assert.equal(plainBody.items[0].scanQty, 20);
  assert.equal(plainBody.items[0].dateCode, "2645"); // kept from the earlier overwrite, not re-blanked
  void itemIds;
});

test("aggregate scan: no matching part → 404 no_matching_item; flagged/resolved lines are skipped", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-A6", [
    { partNo: "PART-A", lineQty: 100, poNo: "PO-1", poLine: "1" },
    { partNo: "PART-A", lineQty: 50, poNo: "PO-1", poLine: "2" },
  ]);

  const noPart = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "NOPE", qty: 5 });
  assert.equal(noPart.status, 404);
  assert.match(await noPart.text(), /no_matching_item/);

  // Flag the first line — scans then skip it and credit only the open one.
  await flag(token, orderId, itemIds[0], { reason: "expired", mismatchText: "2432" });
  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 30 });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  assert.deepEqual([body.items[0].scanQty, body.items[0].scanStatus, body.items[0].scanReason], [null, "error", "expired"]);
  assert.deepEqual([body.items[1].scanQty, body.items[1].scanStatus], [30, null]);

  // Once every matching line is resolved, further scans report the shared state explicitly.
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 20 });
  const exhausted = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 1 });
  assert.equal(exhausted.status, 409);
  assert.match(await exhausted.text(), /no_open_matching_item/);
});

test("aggregate scan: NULL line_qty lines credit last and absorb the remainder as warning/qty_mismatch", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-A7", [
    { partNo: "PART-A", lineQty: null, poNo: "PO-1", poLine: "1" }, // sorts first, credits LAST
    { partNo: "PART-A", lineQty: 100, poNo: "PO-1", poLine: "2" },
  ]);
  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 130 });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  assert.equal(body.lastScan.overQty, 0);
  assert.ok(body.lastScan.eventId);
  assert.ok(body.lastScan.clientScanId); // absorbed, not over-received
  const byId = new Map(body.items.map((i) => [i.id, i]));
  assert.deepEqual(
    [byId.get(itemIds[1])!.scanQty, byId.get(itemIds[1])!.scanStatus],
    [100, "ok"]
  );
  assert.deepEqual(
    [byId.get(itemIds[0])!.scanQty, byId.get(itemIds[0])!.scanStatus, byId.get(itemIds[0])!.scanReason],
    [30, "warning", "qty_mismatch"]
  );
});

test("aggregate scan: scanned batch fields overwrite existing OCR line values (the label is the source of truth)", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId } = await seedScanningOrder("CN-SCAN-A8", [
    { partNo: "PART-A", lineQty: 100, dateCode: "2641", lotCode: "OLD-LOT" },
  ]);
  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    partNo: "PART-A",
    qty: 100,
    dateCode: "2641",
    lotCode: "NEW-LOT",
    coo: "JP",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  assert.equal(body.items[0].dateCode, "2641");
  assert.equal(body.items[0].lotCode, "NEW-LOT"); // overwritten — the OCR value was untrustworthy
  assert.equal(body.items[0].coo, "JP"); // filled (line was NULL)

  // A scan without batch fields leaves the stamped values alone.
  const { orderId: orderId2 } = await seedScanningOrder("CN-SCAN-A8B", [
    { partNo: "PART-A", lineQty: 100, dateCode: "2641" },
  ]);
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId2}/scan-aggregate`, { partNo: "PART-A", qty: 50 });
  const body2 = (await (await call(token, "GET", `/receiving-cn/scan-tasks/${orderId2}`)).json()) as AggregateResponse;
  assert.equal(body2.items[0].dateCode, "2641");
});

test("aggregate scan: validation 400s; non-scanning order → 409; unknown order → 404", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId } = await seedScanningOrder("CN-SCAN-A9", [{ partNo: "PART-A", lineQty: 100 }]);

  for (const bad of [{ partNo: "PART-A", qty: 0 }, { partNo: "PART-A", qty: -1 }, { partNo: "PART-A", qty: 1.5 }, { partNo: "PART-A", qty: "abc" }, { qty: 10 }, {}]) {
    const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match(await res.text(), /invalid_payload/);
  }

  const missing = await call(token, "POST", "/receiving-cn/scan-tasks/nope/scan-aggregate", { partNo: "PART-A", qty: 1 });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /receiving_cn_scan_task_not_found/);

  await client.db.execute(sql`UPDATE receiving_orders_cn SET status = 'in_hand' WHERE id = ${orderId}`);
  const closed = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 1 });
  assert.equal(closed.status, 409);
  assert.match(await closed.text(), /order_not_scanning/);
});

test("box scan (takes): one event credits different parts at their remaining qty; resolved lines skipped; no over-credit", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-BOX1", [
    { partNo: "PART-A", lineQty: 100, ctnNo: "1" },
    { partNo: "PART-B", lineQty: 50, ctnNo: "1" },
    { partNo: "PART-C", lineQty: 10, ctnNo: "2" },
  ]);
  // PART-B partially scanned first (40/50) so the box credit must cap it.
  const pre = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-B", qty: 40 });
  assert.equal(pre.status, 200);

  const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    takes: [
      { itemId: itemIds[0], qty: 100 }, // full remaining → ok
      { itemId: itemIds[1], qty: 999 }, // capped at remaining 10
      { itemId: itemIds[2], qty: 3 }, // different part, same event
    ],
    raw: "0;INV-CN-SCAN-BOX1;1;2;3;...",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as AggregateResponse;
  const [l1, l2, l3] = body.items;
  assert.deepEqual([l1.scanQty, l1.scanStatus], [100, "ok"]);
  assert.deepEqual([l2.scanQty, l2.scanStatus], [50, "ok"]); // 40 + capped 10
  assert.deepEqual([l3.scanQty, l3.scanStatus], [3, null]); // partial stays open
  assert.equal(body.lastScan.overQty, 0); // box takes never over-credit
  // The event's takes carry the CAPPED amounts and qty is their sum.
  const event = body.scanEvents[0];
  assert.deepEqual(event.takes, [
    { itemId: itemIds[0], qty: 100 },
    { itemId: itemIds[1], qty: 10 },
    { itemId: itemIds[2], qty: 3 },
  ]);
  assert.equal(event.qty, 113);
  assert.equal(event.raw, "0;INV-CN-SCAN-BOX1;1;2;3;...");

  // Detail rows expose invoice_no (the PDA's box grouping key).
  const detailRes = await call(token, "GET", `/receiving-cn/scan-tasks/${orderId}`);
  const detail = (await detailRes.json()) as AggregateResponse & { items: { invoiceNo: string | null }[] };
  assert.equal(detail.items[0].invoiceNo, "INV-CN-SCAN-BOX1");
});

test("box scan (takes): validation, foreign/resolved itemIds, all-done 409, idempotent replay + conflict", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-BOX2", [
    { partNo: "PART-A", lineQty: 100, ctnNo: "1" },
    { partNo: "PART-B", lineQty: 50, ctnNo: "1" },
  ]);

  // Validation 400s: non-array / empty / bad entries / duplicate ids / qty together with takes.
  for (const bad of [
    { takes: "nope" },
    { takes: [] },
    { takes: [{ itemId: itemIds[0], qty: 0 }] },
    { takes: [{ itemId: itemIds[0], qty: 1.5 }] },
    { takes: [{ itemId: 5, qty: 1 }] },
    { takes: [{ itemId: itemIds[0], qty: 1 }, { itemId: itemIds[0], qty: 2 }] },
    { takes: [{ itemId: itemIds[0], qty: 1 }], qty: 5 },
  ]) {
    const res = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match(await res.text(), /invalid_payload/);
  }

  // Foreign itemId → 404 receiving_invoice_item_cn_not_found.
  const foreign = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    takes: [{ itemId: "cn-item-elsewhere", qty: 1 }],
  });
  assert.equal(foreign.status, 404);
  assert.match(await foreign.text(), /receiving_invoice_item_cn_not_found/);

  // A resolved (flagged) line is skipped, the open one still credits.
  await flag(token, orderId, itemIds[0], { reason: "expired", mismatchText: "2641" });
  const skip = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    takes: [
      { itemId: itemIds[0], qty: 100 }, // flagged → skipped
      { itemId: itemIds[1], qty: 20 },
    ],
  });
  assert.equal(skip.status, 200);
  const skipBody = (await skip.json()) as AggregateResponse;
  assert.deepEqual(skipBody.scanEvents[0].takes, [{ itemId: itemIds[1], qty: 20 }]);

  // Idempotent replay: same clientScanId + same takes → same event, credited once.
  const clientScanId = nextTestRequestId();
  const first = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    clientScanId, source: "scan", takes: [{ itemId: itemIds[1], qty: 10 }], raw: "box-raw",
  });
  assert.equal(first.status, 200);
  const replay = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    clientScanId, source: "scan", takes: [{ itemId: itemIds[1], qty: 10 }], raw: "box-raw",
  });
  assert.equal(replay.status, 200);
  const a = (await first.json()) as AggregateResponse;
  const b = (await replay.json()) as AggregateResponse;
  assert.equal(a.lastScan.eventId, b.lastScan.eventId);
  const state = await queryGet<{ scanQty: number; events: number }>(
    client.db,
    sql`SELECT rii.scan_qty AS "scanQty",
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id) AS events
        FROM receiving_orders_cn ro JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[1]}`
  );
  assert.deepEqual(state, { scanQty: 30, events: 2 });

  // Same request ID with different takes → scan_request_conflict, no credit change.
  const conflict = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    clientScanId, source: "scan", takes: [{ itemId: itemIds[1], qty: 5 }], raw: "box-raw",
  });
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /scan_request_conflict/);

  // Rescanning the whole box once every line is resolved → 409, nothing written.
  // Finish PART-B first (30 scanned → 50 = ok).
  const lastTake = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    takes: [{ itemId: itemIds[1], qty: 50 }],
  });
  assert.equal(lastTake.status, 200);
  const exhausted = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    takes: [
      { itemId: itemIds[0], qty: 100 },
      { itemId: itemIds[1], qty: 50 },
    ],
  });
  assert.equal(exhausted.status, 409);
  assert.match(await exhausted.text(), /no_open_matching_item/);
  const afterExhausted = await queryGet<{ events: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS events FROM receiving_cn_scan_events WHERE order_id = ${orderId}`
  );
  assert.deepEqual(afterExhausted, { events: 3 }); // skip + replay + lastTake; the exhausted rescan wrote nothing
});

test("flag: reason → error + mirrored mismatch columns; wrong_part carries wrongPartNo; invalid reason → 400", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-F1", [
    { partNo: "PART-A", lineQty: 100 },
    { partNo: "PART-B", lineQty: 50 },
  ]);

  const res = await flag(token, orderId, itemIds[0], {
    reason: "expired",
    mismatchText: "2432",
    note: "纸箱破损",
  });
  assert.equal(res.status, 200);
  const item = ((await res.json()) as AggregateResponse).items[0];
  assert.equal(item.scanStatus, "error");
  assert.equal(item.scanReason, "expired");
  assert.equal(item.scanNote, "纸箱破损");
  // Mirrored into the dormant mismatch columns for the admin detail.
  const mirror = await queryGet<{ reportedMismatch: boolean; mismatchReason: string; mismatchText: string | null; mismatchNote: string }>(
    client.db,
    sql`SELECT reported_mismatch AS "reportedMismatch", mismatch_reason AS "mismatchReason", mismatch_text AS "mismatchText", mismatch_note AS "mismatchNote"
        FROM receiving_invoice_items_cn WHERE id = ${itemIds[0]}`
  );
  assert.equal(mirror!.reportedMismatch, true);
  assert.equal(mirror!.mismatchReason, "expired");
  assert.equal(mirror!.mismatchText, "2432");
  assert.equal(mirror!.mismatchNote, "纸箱破损");

  const wrong = await flag(token, orderId, itemIds[1], {
    reason: "wrong_part",
    wrongPartNo: "PART-X",
  });
  assert.equal(wrong.status, 200);
  const wrongRow = await queryGet<{ wrongPartNo: string | null }>(
    client.db,
    sql`SELECT wrong_part_no AS "wrongPartNo" FROM receiving_invoice_items_cn WHERE id = ${itemIds[1]}`
  );
  assert.equal(wrongRow!.wrongPartNo, "PART-X");

  const bad = await flag(token, orderId, itemIds[0], { reason: "nope" });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /invalid_payload/);
});

test("flag qty: a partial flag keeps the scanned credit through finalize; bad qty → 400 invalid_flag_qty", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-FQ", [
    { partNo: "PART-A", lineQty: 100 },
    { partNo: "PART-B", lineQty: null }, // no defined shortfall
  ]);
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 60 });

  for (const bad of [
    { itemId: itemIds[0], body: { reason: "short_ship", qty: 41 } }, // > line_qty − scan_qty
    { itemId: itemIds[0], body: { reason: "short_ship", qty: 0 } },
    { itemId: itemIds[0], body: { reason: "short_ship", qty: 1.5 } },
    { itemId: itemIds[1], body: { reason: "short_ship", qty: 5 } }, // NULL line_qty
  ]) {
    const res = await flag(token, orderId, bad.itemId, bad.body);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match(await res.text(), /invalid_flag_qty/);
  }

  const res = await flag(token, orderId, itemIds[0], {
    reason: "short_ship",
    qty: 40,
  });
  assert.equal(res.status, 200);
  const flagged = await queryGet<{ scanStatus: string; flagQty: number | null; scanQty: number | null }>(
    client.db,
    sql`SELECT scan_status AS "scanStatus", flag_qty AS "flagQty", scan_qty AS "scanQty"
        FROM receiving_invoice_items_cn WHERE id = ${itemIds[0]}`
  );
  assert.deepEqual(flagged, { scanStatus: "error", flagQty: 40, scanQty: 60 });

  // PART-B (untouched, NULL line_qty) auto-flags whole (flag_qty stays NULL).
  const fin = await finalize(token, orderId, { unresolvedAs: "short_ship" });
  assert.equal(fin.status, 200);
  const rows = await queryAll<{ id: string; receivedQty: number; flagQty: number | null }>(
    client.db,
    sql`SELECT id, received_qty AS "receivedQty", flag_qty AS "flagQty" FROM receiving_invoice_items_cn
        WHERE receiving_invoice_id = 'cn-inv-CN-SCAN-FQ' ORDER BY id`
  );
  assert.deepEqual(rows.map((r) => [r.id, r.receivedQty, r.flagQty]), [
    [itemIds[0], 60, 40], // the scanned 60 survives the partial flag
    [itemIds[1], 0, null], // untouched → flagged whole, receives 0
  ]);
});

test("finalize tops up an under-accounted partial flag to the full shortfall (BUG-044)", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-FQ2", [
    { partNo: "PART-A", lineQty: 100 }, // untouched, partial flag below the line qty
    { partNo: "PART-B", lineQty: 100 }, // scanned 60, flag 20 (< the 40 shortfall)
    { partNo: "PART-C", lineQty: 100 }, // scanned 60, flag 40 (exact shortfall)
  ]);
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-B", qty: 60 });
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-C", qty: 60 });
  for (const [itemId, qty] of [
    [itemIds[0], 40],
    [itemIds[1], 20],
    [itemIds[2], 40],
  ] as const) {
    const res = await flag(token, orderId, itemId, {
      reason: "short_ship",
      qty,
    });
    assert.equal(res.status, 200);
  }

  const fin = await finalize(token, orderId, {});
  assert.equal(fin.status, 200);
  const rows = await queryAll<{ id: string; receivedQty: number; flagQty: number | null }>(
    client.db,
    sql`SELECT id, received_qty AS "receivedQty", flag_qty AS "flagQty" FROM receiving_invoice_items_cn
        WHERE receiving_invoice_id = 'cn-inv-CN-SCAN-FQ2' ORDER BY id`
  );
  assert.deepEqual(rows.map((r) => [r.id, r.receivedQty, r.flagQty]), [
    [itemIds[0], 0, 100], // untouched + partial flag → whole line short, nothing scan-backed to receive
    [itemIds[1], 60, 40], // 20 declared + 20 topped up; the scanned 60 survive
    [itemIds[2], 60, 40], // exact shortfall — untouched by the top-up
  ]);
  // The top-up leaves an audit trail per adjusted line.
  const audits = await queryAll<{ entityId: string; qty: string | null }>(
    client.db,
    sql`SELECT entity_id AS "entityId", metadata->>'qty' AS qty
        FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND to_state = 'flag_topped_up'
        ORDER BY entity_id`
  );
  assert.deepEqual(
    audits.map((a) => [a.entityId, a.qty]),
    [
      [itemIds[0], "100"],
      [itemIds[1], "40"],
    ]
  );
});

test("reset: clears the scan state — including a partial scan_qty — and the mirrored mismatch columns back to unresolved", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-R1", [{ partNo: "PART-A", lineQty: 100 }]);
  // Partial aggregate credit (scan_qty set, scan_status still NULL).
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 40 });

  const res = await reset(token, orderId, itemIds[0]);
  assert.equal(res.status, 200);
  const item = ((await res.json()) as AggregateResponse).items[0];
  assert.equal(item.scanStatus, null);
  assert.equal(item.scanQty, null);
  assert.equal(item.scanReason, null);
  assert.equal(item.scannedBy, null);
  const mirror = await queryGet<{ reportedMismatch: boolean; mismatchReason: string | null; mismatchText: string | null; mismatchNote: string | null }>(
    client.db,
    sql`SELECT reported_mismatch AS "reportedMismatch", mismatch_reason AS "mismatchReason", mismatch_text AS "mismatchText", mismatch_note AS "mismatchNote"
        FROM receiving_invoice_items_cn WHERE id = ${itemIds[0]}`
  );
  assert.equal(mirror!.reportedMismatch, false);
  assert.equal(mirror!.mismatchReason, null);
  assert.equal(mirror!.mismatchText, null);
  assert.equal(mirror!.mismatchNote, null);
});

test("scan events: one row per aggregate scan with per-line takes; remove subtracts the credit across every credited line", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-E1", [
    { partNo: "PART-A", lineQty: 100, poNo: "PO-1", poLine: "1" },
    { partNo: "PART-A", lineQty: 50, poNo: "PO-1", poLine: "2" },
  ]);
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 120, raw: ":R1:" });
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 30, raw: ":R2:" });

  const detailRes = await call(token, "GET", `/receiving-cn/scan-tasks/${orderId}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as AggregateResponse;
  assert.equal(detail.scanEvents.length, 2);
  assert.equal(detail.scanEvents[0].raw, ":R2:"); // newest first
  assert.deepEqual(detail.scanEvents[1].takes, [
    { itemId: itemIds[0], qty: 100 },
    { itemId: itemIds[1], qty: 20 },
  ]);

  // Remove the FIRST scan — both credited lines give its takes back.
  const removed = await removeEvent(token, orderId, detail.scanEvents[1].id);
  assert.equal(removed.status, 200);
  const after = (await removed.json()) as AggregateResponse;
  const [l1, l2] = after.items;
  assert.deepEqual([l1.scanQty, l1.scanStatus], [null, null]); // 100 − 100 → back to open
  assert.deepEqual([l2.scanQty, l2.scanStatus], [30, null]); // 50 − 20 → ok flips back to partial
  assert.equal(after.scanEvents.length, 1);
  const tombstone = await queryGet<{ removedAt: string | null }>(
    client.db,
    sql`SELECT removed_at AS "removedAt" FROM receiving_cn_scan_events WHERE id = ${detail.scanEvents[1].id}`
  );
  assert.ok(tombstone?.removedAt);

  const logs = await queryAll<{ toState: string; entityId: string }>(
    client.db,
    sql`SELECT to_state AS "toState", entity_id AS "entityId" FROM transaction_logs
        WHERE to_state = 'scan_event_removed' ORDER BY created_date, id`
  );
  assert.deepEqual(logs.map((l) => l.entityId), [itemIds[0], itemIds[1]]);

  // Unknown / foreign event id → 404.
  const missing = await removeEvent(token, orderId, "nope");
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /receiving_cn_scan_event_not_found/);
});

test("remove scan event after finalize → 409 order_not_scanning", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId } = await seedScanningOrder("CN-SCAN-E2", [{ partNo: "PART-A", lineQty: 100 }]);
  const scan = (await (await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    partNo: "PART-A",
    qty: 100,
  })).json()) as AggregateResponse;
  await finalize(token, orderId, {});
  const res = await removeEvent(token, orderId, scan.scanEvents[0].id);
  assert.equal(res.status, 409);
  assert.match(await res.text(), /order_not_scanning/);
});

test("finalize: unresolved items → 409 unresolved_items; unresolvedAs 'short_ship' receives min(scan_qty, line_qty) on non-error lines", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-Z1", [
    { partNo: "PART-A", lineQty: 100, poNo: "PO-1", poLine: "1" }, // exact scan → ok
    { partNo: "PART-B", lineQty: 50, poNo: "PO-1", poLine: "2" }, // over-scan → warning, receives 50
    { partNo: "PART-C", lineQty: null, poNo: "PO-1", poLine: "3" }, // NULL lineQty → warning, receives scan_qty
    { partNo: "PART-D", lineQty: 25, poNo: "PO-1", poLine: "4" }, // flagged expired (error) → 0
    { partNo: "PART-E", lineQty: 10, poNo: "PO-1", poLine: "5" }, // left unresolved → short_ship → 0
  ]);
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 100, dateCode: "2645" });
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-B", qty: 60 });
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-C", qty: 25 });
  await flag(token, orderId, itemIds[3], { reason: "expired", mismatchText: "2432" });

  // The unresolved item blocks the finalize, with the count in the message.
  const blocked = await finalize(token, orderId, {});
  assert.equal(blocked.status, 409);
  assert.match(await blocked.text(), /unresolved_items: 1/);

  const res = await finalize(token, orderId, { unresolvedAs: "short_ship" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { id: string; batchNo: string; putAwayTaskId: string | null };
  assert.equal(body.batchNo, "CN-SCAN-Z1");
  assert.ok(body.putAwayTaskId); // received lines exist → task created

  const order = await queryGet<{ status: string; arrivedAt: string | null }>(
    client.db,
    sql`SELECT status, arrived_at AS "arrivedAt" FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  assert.equal(order!.status, "in_hand");
  assert.ok(order!.arrivedAt);

  const items = await queryAll<{ id: string; receivedQty: number; scanStatus: string; scanReason: string | null }>(
    client.db,
    sql`SELECT id, received_qty AS "receivedQty", scan_status AS "scanStatus", scan_reason AS "scanReason"
        FROM receiving_invoice_items_cn
        WHERE receiving_invoice_id = 'cn-inv-CN-SCAN-Z1' ORDER BY id`
  );
  assert.deepEqual(
    items.map((i) => [i.id, i.receivedQty, i.scanStatus, i.scanReason]),
    [
      [itemIds[0], 100, "ok", null], // scanned qty received
      [itemIds[1], 50, "warning", "qty_mismatch"], // min(60, 50)
      [itemIds[2], 25, "warning", "qty_mismatch"], // NULL line_qty → scan_qty
      [itemIds[3], 0, "error", "expired"], // held back
      [itemIds[4], 0, "error", "short_ship"], // auto-flagged by the finalize
    ]
  );

  // The CN put-away detail offers the credited items (remaining = received −
  // picked − put_away → 0 for the held-back ones).
  const detail = await getCnPutAwayTaskDetail(client.db, body.putAwayTaskId!);
  assert.equal(detail.order.batchNo, "CN-SCAN-Z1");
  const byPart = new Map(detail.items.map((i) => [i.partNo, i.remainingQty]));
  assert.deepEqual(
    [...byPart.entries()].sort(),
    [
      ["PART-A", 100],
      ["PART-B", 50],
      ["PART-C", 25],
      ["PART-D", 0],
      ["PART-E", 0],
    ]
  );

  // After the finalize the task is closed: scan/flag/reset/detail 409/404.
  const scanAgain = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 100 });
  assert.equal(scanAgain.status, 409);
  assert.match(await scanAgain.text(), /order_not_scanning/);
  const flagAgain = await flag(token, orderId, itemIds[0], { reason: "short_ship" });
  assert.equal(flagAgain.status, 409);
  const resetAgain = await reset(token, orderId, itemIds[0]);
  assert.equal(resetAgain.status, 409);
  const finalizeAgain = await finalize(token, orderId, {});
  assert.equal(finalizeAgain.status, 409);
  const detailGone = await call(token, "GET", `/receiving-cn/scan-tasks/${orderId}`);
  assert.equal(detailGone.status, 404);
});

test("finalize: a partially credited open line blocks the finalize as unresolved", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId } = await seedScanningOrder("CN-SCAN-Z2", [{ partNo: "PART-A", lineQty: 100 }]);
  await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 40 });
  const blocked = await finalize(token, orderId, {});
  assert.equal(blocked.status, 409);
  assert.match(await blocked.text(), /unresolved_items: 1/);
});

test("finalize: all-flagged order completes without a put-away task", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-Z3", [{ partNo: "PART-A", lineQty: 100 }]);
  await flag(token, orderId, itemIds[0], { reason: "short_ship" });

  const res = await finalize(token, orderId, {});
  assert.equal(res.status, 200);
  const body = (await res.json()) as { putAwayTaskId: string | null };
  assert.equal(body.putAwayTaskId, null);
  const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`);
  assert.equal(order!.status, "in_hand");
  const tasks = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId}`
  );
  assert.equal(tasks.length, 0);
});

test("finalize on a pending order → 409 order_not_scanning; unknown order → 404", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES ('cn-order-p2', 'CN-PEND-2', 'pending', 2)`
  );
  const res = await finalize(token, "cn-order-p2", {});
  assert.equal(res.status, 409);
  assert.match(await res.text(), /order_not_scanning/);
  const missing = await finalize(token, "nope", {});
  assert.equal(missing.status, 404);
});

test("flag/reset on a non-scanning order → 409 order_not_scanning", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-G1", [{ partNo: "PART-A", lineQty: 100 }]);
  await client.db.execute(sql`UPDATE receiving_orders_cn SET status = 'in_hand' WHERE id = ${orderId}`);
  const flagRes = await flag(token, orderId, itemIds[0], { reason: "short_ship" });
  assert.equal(flagRes.status, 409);
  assert.match(await flagRes.text(), /order_not_scanning/);
});

// BUG-055: the admin issues page unions CN mismatches; confirm/cancel reach the
// CN tables via ?source=cn on the shared mismatch lifecycle routes.
test("admin issues: CN flagged item appears in the mismatch list (source=cn) and confirm/cancel work via ?source=cn", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const adminToken = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SCAN-MM1", [
    { partNo: "PART-MM", lineQty: 100, wclItemNo: "WCL-MM" },
  ]);
  const flagRes = await flag(token, orderId, itemIds[0], {
    reason: "no_product_date",
    note: "crushed carton",
  });
  assert.equal(flagRes.status, 200);

  const list = await call(adminToken, "GET", "/admin/receiving-mismatches");
  assert.equal(list.status, 200);
  const rows = (await list.json()) as {
    itemId: string;
    source: string;
    batchNo: string;
    invoiceNo: string;
    supplierCode: string | null;
    reason: string | null;
    note: string | null;
  }[];
  const row = rows.find((r) => r.itemId === itemIds[0]);
  assert.ok(row, "CN flagged item must appear in the admin mismatch list");
  assert.equal(row.source, "cn");
  assert.equal(row.batchNo, "CN-SCAN-MM1");
  assert.equal(row.invoiceNo, "INV-CN-SCAN-MM1");
  assert.equal(row.supplierCode, null);
  assert.equal(row.reason, "no_product_date");
  assert.equal(row.note, "crushed carton");

  // default (hk) source cannot see the CN item
  const wrongSource = await call(adminToken, "POST", `/receiving-invoice-items/${itemIds[0]}/mismatch/confirm`);
  assert.equal(wrongSource.status, 404);
  assert.match(await wrongSource.text(), /receiving_invoice_item_not_found/);

  const confirm = await call(adminToken, "POST", `/receiving-invoice-items/${itemIds[0]}/mismatch/confirm?source=cn`);
  assert.equal(confirm.status, 200);

  const cancel = await call(adminToken, "POST", `/receiving-invoice-items/${itemIds[0]}/mismatch/cancel?source=cn`);
  assert.equal(cancel.status, 200);

  const after = await call(adminToken, "GET", "/admin/receiving-mismatches");
  const afterRows = (await after.json()) as { itemId: string }[];
  assert.ok(!afterRows.some((r) => r.itemId === itemIds[0]), "cancel drops the CN row from the list");
  const dbRow = await queryGet<{ reportedMismatch: boolean; mismatchReason: string | null }>(
    client.db,
    sql`SELECT reported_mismatch AS "reportedMismatch", mismatch_reason AS "mismatchReason"
        FROM receiving_invoice_items_cn WHERE id = ${itemIds[0]}`
  );
  assert.equal(dbRow!.reportedMismatch, false);
  assert.equal(dbRow!.mismatchReason, null);
  // scan_status stays 'error' — full reset is the PDA operator's job
  const scanRow = await queryGet<{ scanStatus: string }>(
    client.db,
    sql`SELECT scan_status AS "scanStatus" FROM receiving_invoice_items_cn WHERE id = ${itemIds[0]}`
  );
  assert.equal(scanRow!.scanStatus, "error");
});

// 2026-12-01 shared multi-user scan: these tests assert database truth, not just
// HTTP success. The order row lock must make concurrent writers deterministic.
test("shared scan: ten concurrent same-line credits sum exactly and increment once each", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-PARALLEL", [{ partNo: "PART-A", lineQty: 100 }]);
  const responses = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      call(index % 2 === 0 ? operator : admin, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
        partNo: "PART-A",
        qty: 10,
      })
    )
  );
  assert.ok(responses.every((res) => res.status === 200));
  const row = await queryGet<{ scanQty: number; scanStatus: string; scanRevision: number; events: number }>(
    client.db,
    sql`SELECT rii.scan_qty AS "scanQty", rii.scan_status AS "scanStatus", ro.scan_revision AS "scanRevision",
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id) AS events
        FROM receiving_orders_cn ro
        JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[0]}`
  );
  assert.deepEqual(row, { scanQty: 100, scanStatus: "ok", scanRevision: 10, events: 10 });
});

test("shared scan: concurrent identical request IDs credit once and return the same event", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-REPLAY", [{ partNo: "PART-A", lineQty: 100 }]);
  const clientScanId = nextTestRequestId();
  const body = { clientScanId, source: "manual", partNo: "PART-A", qty: 40 };
  const [first, second] = await Promise.all([
    call(operator, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, body),
    call(admin, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, body),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const a = (await first.json()) as AggregateResponse;
  const b = (await second.json()) as AggregateResponse;
  assert.equal(a.lastScan.eventId, b.lastScan.eventId);
  assert.equal(a.lastScan.clientScanId, clientScanId);
  assert.equal(b.lastScan.overQty, 0);
  const state = await queryGet<{ scanQty: number; revision: number; events: number }>(
    client.db,
    sql`SELECT rii.scan_qty AS "scanQty", ro.scan_revision AS revision,
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id) AS events
        FROM receiving_orders_cn ro JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[0]}`
  );
  assert.deepEqual(state, { scanQty: 40, revision: 1, events: 1 });
});

test("shared scan: same request ID with a different payload conflicts without changing credit", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-CONFLICT", [{ partNo: "PART-A", lineQty: 100 }]);
  const clientScanId = nextTestRequestId();
  const first = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    clientScanId, source: "manual", partNo: "PART-A", qty: 40,
  });
  assert.equal(first.status, 200);
  const conflict = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    clientScanId, source: "manual", partNo: "PART-A", qty: 10,
  });
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /scan_request_conflict/);
  const state = await queryGet<{ scanQty: number; revision: number }>(
    client.db,
    sql`SELECT rii.scan_qty AS "scanQty", ro.scan_revision AS revision
        FROM receiving_orders_cn ro JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[0]}`
  );
  assert.deepEqual(state, { scanQty: 40, revision: 1 });
});

test("shared scan: serial-bearing exact raw dedups across users; no-serial and different raw remain repeatable", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-SERIAL", [{ partNo: "PART-A", lineQty: 100 }]);
  const url = `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`;
  const first = await call(operator, "POST", url, { partNo: "PART-A", qty: 10, raw: "SERIAL-RAW", serialNo: "S1" });
  assert.equal(first.status, 200);
  const duplicate = await call(admin, "POST", url, { partNo: "PART-A", qty: 10, raw: "SERIAL-RAW", serialNo: "S1" });
  assert.equal(duplicate.status, 409);
  assert.match(await duplicate.text(), /label_already_scanned/);

  // No serial: identical raw labels are legitimate independent boxes.
  assert.equal((await call(operator, "POST", url, { partNo: "PART-A", qty: 5, raw: "NO-SERIAL" })).status, 200);
  assert.equal((await call(admin, "POST", url, { partNo: "PART-A", qty: 5, raw: "NO-SERIAL" })).status, 200);
  // KOA safeguard: serial alone is not treated as globally unique.
  assert.equal((await call(admin, "POST", url, { partNo: "PART-A", qty: 10, raw: "SERIAL-RAW-2", serialNo: "S1" })).status, 200);

  const state = await queryGet<{ scanQty: number; revision: number; events: number }>(
    client.db,
    sql`SELECT rii.scan_qty AS "scanQty", ro.scan_revision AS revision,
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id) AS events
        FROM receiving_orders_cn ro JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[0]}`
  );
  assert.deepEqual(state, { scanQty: 30, revision: 4, events: 4 });
});

test("shared scan: removed serial raw may be rescanned with a new ID, but its old request cannot replay", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-REMOVE-REPLAY", [{ partNo: "PART-A", lineQty: 100 }]);
  const url = `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`;
  const clientScanId = nextTestRequestId();
  const body = { clientScanId, source: "scan", partNo: "PART-A", qty: 20, raw: "SERIAL-REMOVE", serialNo: "S1" };
  const scanned = (await (await call(token, "POST", url, body)).json()) as AggregateResponse;
  const removed = await removeEvent(token, orderId, scanned.lastScan.eventId);
  assert.equal(removed.status, 200);

  const replay = await call(token, "POST", url, body);
  assert.equal(replay.status, 409);
  assert.match(await replay.text(), /scan_request_removed/);
  const rescanned = await call(token, "POST", url, { ...body, clientScanId: nextTestRequestId() });
  assert.equal(rescanned.status, 200);
  const detail = (await rescanned.json()) as AggregateResponse;
  assert.equal(detail.items[0].scanQty, 20);
  assert.equal(detail.order.scanRevision, 3);
  assert.equal(detail.scanEvents.length, 1);
  const counts = await queryGet<{ active: number; removed: number }>(
    client.db,
    sql`SELECT COUNT(*) FILTER (WHERE removed_at IS NULL)::int AS active,
               COUNT(*) FILTER (WHERE removed_at IS NOT NULL)::int AS removed
        FROM receiving_cn_scan_events WHERE order_id = ${orderId}`
  );
  assert.deepEqual(counts, { active: 1, removed: 1 });
  void itemIds;
});

test("shared reset: scan A → reset → scan B → remove A cannot consume B", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-RESET-RACE", [{ partNo: "PART-A", lineQty: 100 }]);
  const url = `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`;
  const a = (await (await call(token, "POST", url, { partNo: "PART-A", qty: 40 })).json()) as AggregateResponse;
  assert.equal((await reset(token, orderId, itemIds[0])).status, 200);
  const b = (await (await call(token, "POST", url, { partNo: "PART-A", qty: 30 })).json()) as AggregateResponse;
  assert.equal(b.items[0].scanQty, 30);

  const oldRemoval = await removeEvent(token, orderId, a.lastScan.eventId);
  assert.equal(oldRemoval.status, 409);
  assert.match(await oldRemoval.text(), /scan_event_already_removed/);
  const after = await queryGet<{ scanQty: number; revision: number; active: number }>(
    client.db,
    sql`SELECT rii.scan_qty AS "scanQty", ro.scan_revision AS revision,
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id AND e.removed_at IS NULL) AS active
        FROM receiving_orders_cn ro JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[0]}`
  );
  assert.deepEqual(after, { scanQty: 30, revision: 3, active: 1 });
});

test("shared revisions: stale flag/reset/remove/finalize all fail without writes", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-STALE", [
    { partNo: "PART-A", lineQty: 100 },
    { partNo: "PART-B", lineQty: 50 },
  ]);
  const scanned = (await (await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    partNo: "PART-A", qty: 40,
  })).json()) as AggregateResponse;
  assert.equal(scanned.order.scanRevision, 1);
  const flagStale = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/flag`, {
    itemIds: [itemIds[1]], expectedRevision: 0, reason: "short_ship",
  });
  const resetStale = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/reset`, {
    itemIds: [itemIds[0]], expectedRevision: 0,
  });
  const removeStale = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-events/${scanned.lastScan.eventId}/remove`, {
    expectedRevision: 0,
  });
  const finalizeStale = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/finalize`, { expectedRevision: 0 });
  for (const response of [flagStale, resetStale, removeStale, finalizeStale]) {
    assert.equal(response.status, 409);
    assert.match(await response.text(), /scan_state_changed/);
  }
  const state = await queryGet<{ scanQty: number; revision: number; status: string; otherStatus: string | null }>(
    client.db,
    sql`SELECT a.scan_qty AS "scanQty", ro.scan_revision AS revision, ro.status, b.scan_status AS "otherStatus"
        FROM receiving_orders_cn ro
        JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn a ON a.receiving_invoice_id = ri.id AND a.id = ${itemIds[0]}
        JOIN receiving_invoice_items_cn b ON b.receiving_invoice_id = ri.id AND b.id = ${itemIds[1]}
        WHERE ro.id = ${orderId}`
  );
  assert.deepEqual(state, { scanQty: 40, revision: 1, status: "scanning", otherStatus: null });
});

test("shared group flag/reset: whole operation applies once; untouched reset is a no-op", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-GROUP", [
    { partNo: "PART-A", lineQty: 100, poLine: "1" },
    { partNo: "PART-A", lineQty: 50, poLine: "2" },
  ]);
  const untouched = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/reset`, {
    itemIds, expectedRevision: 0,
  });
  assert.equal(untouched.status, 200);
  assert.equal(((await untouched.json()) as AggregateResponse).order.scanRevision, 0);

  const flagged = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/flag`, {
    itemIds, expectedRevision: 0, reason: "short_ship", qty: 120,
  });
  assert.equal(flagged.status, 200);
  const flaggedDetail = (await flagged.json()) as AggregateResponse;
  assert.equal(flaggedDetail.order.scanRevision, 1);
  assert.deepEqual(flaggedDetail.items.map((item) => [item.scanStatus, item.scanQty]), [["error", null], ["error", null]]);
  const flags = await queryAll<{ flagQty: number }>(
    client.db,
    sql`SELECT flag_qty AS "flagQty" FROM receiving_invoice_items_cn WHERE id IN (${itemIds[0]}, ${itemIds[1]}) ORDER BY po_line, id`
  );
  assert.deepEqual(flags.map((flag) => flag.flagQty), [100, 20]);

  const reset = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/reset`, {
    itemIds, expectedRevision: 1,
  });
  assert.equal(reset.status, 200);
  const resetDetail = (await reset.json()) as AggregateResponse;
  assert.equal(resetDetail.order.scanRevision, 2);
  assert.ok(resetDetail.items.every((item) => item.scanStatus === null && item.scanQty === null));

  // A declared shortfall stops after its FIFO allocation; later lines stay open.
  const partial = await call(token, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-groups/flag`, {
    itemIds, expectedRevision: 2, reason: "short_ship", qty: 40,
  });
  assert.equal(partial.status, 200);
  const partialDetail = (await partial.json()) as AggregateResponse;
  assert.equal(partialDetail.order.scanRevision, 3);
  assert.deepEqual(partialDetail.items.map((item) => item.scanStatus), ["error", null]);
});

test("shared finalize: two reviewed finalizers produce one receipt and one put-away task", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-FINALIZERS", [{ partNo: "PART-A", lineQty: 100 }]);
  assert.equal((await call(operator, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    partNo: "PART-A", qty: 100,
  })).status, 200);
  const reviewed = await currentRevision(operator, orderId);
  const url = `/receiving-cn/scan-tasks/${orderId}/finalize`;
  const responses = await Promise.all([
    call(operator, "POST", url, { expectedRevision: reviewed }),
    call(admin, "POST", url, { expectedRevision: reviewed }),
  ]);
  assert.deepEqual(responses.map((res) => res.status).sort(), [200, 409]);
  const state = await queryGet<{ status: string; revision: number; tasks: number; completedEvents: number }>(
    client.db,
    sql`SELECT ro.status, ro.scan_revision AS revision,
               (SELECT COUNT(*)::int FROM put_away_tasks_cn t WHERE t.receiving_order_cn_id = ro.id) AS tasks,
               (SELECT COUNT(*)::int FROM app_events e WHERE e.type = 'receiving_cn.completed'
                  AND e.data->>'receivingOrderCnId' = ro.id) AS "completedEvents"
        FROM receiving_orders_cn ro WHERE ro.id = ${orderId}`
  );
  assert.deepEqual(state, { status: "in_hand", revision: 2, tasks: 1, completedEvents: 1 });
  const received = await queryGet<{ receivedQty: number }>(
    client.db,
    sql`SELECT received_qty AS "receivedQty" FROM receiving_invoice_items_cn WHERE id = ${itemIds[0]}`
  );
  assert.equal(received!.receivedQty, 100);
});

test("shared scan/finalize race: lock winner is coherent and no scan commits after closure", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-SCAN-FINALIZE", [{ partNo: "PART-A", lineQty: 100 }]);
  assert.equal((await call(operator, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    partNo: "PART-A", qty: 10,
  })).status, 200);
  const reviewed = await currentRevision(operator, orderId);
  const [scan, finish] = await Promise.all([
    call(admin, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 5 }),
    call(operator, "POST", `/receiving-cn/scan-tasks/${orderId}/finalize`, { expectedRevision: reviewed, unresolvedAs: "short_ship" }),
  ]);
  const state = await queryGet<{ status: string; revision: number; scanQty: number; receivedQty: number; events: number }>(
    client.db,
    sql`SELECT ro.status, ro.scan_revision AS revision, rii.scan_qty AS "scanQty", rii.received_qty AS "receivedQty",
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id) AS events
        FROM receiving_orders_cn ro JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[0]}`
  );
  assert.equal(state!.revision, 2);
  if (finish.status === 200) {
    assert.equal(scan.status, 409);
    assert.match(await scan.text(), /order_not_scanning/);
    assert.deepEqual(state, { status: "in_hand", revision: 2, scanQty: 10, receivedQty: 10, events: 1 });
  } else {
    assert.equal(scan.status, 200);
    assert.equal(finish.status, 409);
    assert.match(await finish.text(), /scan_state_changed/);
    assert.deepEqual(state, { status: "scanning", revision: 2, scanQty: 15, receivedQty: 0, events: 2 });
  }
});

test("shared admin edits: structural fields fail while scanning; batch correction bumps revision and emits", async () => {
  await reseed(client);
  const token = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-ADMIN-EDIT", [
    { partNo: "PART-A", lineQty: 100, dateCode: "2641", poNo: "PO-1" },
  ]);
  const url = `/admin/receiving-cn/items/${itemIds[0]}`;
  for (const body of [{ partNo: "NEW-PART" }, { poNo: "PO-2" }, { lineQty: 120 }]) {
    const res = await call(admin, "PATCH", url, body);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /order_scanning_edit_locked/);
  }
  const corrected = await call(admin, "PATCH", url, { dateCode: "2652" });
  assert.equal(corrected.status, 200);
  const detail = await call(token, "GET", `/receiving-cn/scan-tasks/${orderId}`);
  const body = (await detail.json()) as AggregateResponse;
  assert.equal(body.items[0].dateCode, "2652");
  assert.equal(body.order.scanRevision, 1);
  const event = await queryGet<{ revision: string; itemId: string }>(
    client.db,
    sql`SELECT data->>'revision' AS revision, data->>'itemId' AS "itemId" FROM app_events
        WHERE type = 'receiving_cn.updated' AND data->>'receivingOrderCnId' = ${orderId}
        ORDER BY id DESC LIMIT 1`
  );
  assert.deepEqual(event, { revision: "1", itemId: itemIds[0] });
});

test("shared admin reset race: scan either precedes reset or fails after it, never writes into pending", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const { orderId, itemIds } = await seedScanningOrder("CN-SHARED-ADMIN-RACE", [{ partNo: "PART-A", lineQty: 100 }]);
  const [scan, reset] = await Promise.all([
    call(operator, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, { partNo: "PART-A", qty: 10 }),
    call(admin, "POST", "/admin/receiving-cn/orders/CN-SHARED-ADMIN-RACE/reset", {}),
  ]);
  assert.equal(reset.status, 200);
  const state = await queryGet<{ status: string; revision: number; scanQty: number | null; active: number; total: number }>(
    client.db,
    sql`SELECT ro.status, ro.scan_revision AS revision, rii.scan_qty AS "scanQty",
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id AND e.removed_at IS NULL) AS active,
               (SELECT COUNT(*)::int FROM receiving_cn_scan_events e WHERE e.order_id = ro.id) AS total
        FROM receiving_orders_cn ro JOIN receiving_invoices_cn ri ON ri.receiving_order_id = ro.id
        JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri.id
        WHERE ro.id = ${orderId} AND rii.id = ${itemIds[0]}`
  );
  assert.equal(state!.status, "pending");
  assert.equal(state!.scanQty, null);
  assert.equal(state!.active, 0);
  if (scan.status === 200) {
    assert.deepEqual(state, { status: "pending", revision: 2, scanQty: null, active: 0, total: 1 });
  } else {
    assert.equal(scan.status, 409);
    assert.match(await scan.text(), /order_not_scanning/);
    assert.deepEqual(state, { status: "pending", revision: 1, scanQty: null, active: 0, total: 0 });
  }
});

test("admin order detail shows the scanned qty/status and the scanners' display names", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  const batchNo = "CN-ADMIN-DETAIL";
  const { orderId, itemIds } = await seedScanningOrder(batchNo, [
    { partNo: "PART-A", lineQty: 100, wclItemNo: "WCL-A", poNo: "PO-1" },
    { partNo: "PART-B", lineQty: 50, wclItemNo: "WCL-B", poNo: "PO-2" },
  ]);
  // Operator scans PART-A (with label identity fields), PART-B stays untouched.
  const scan = await call(operator, "POST", `/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    wclItemNo: "WCL-A",
    qty: 100,
    dateCode: "2645",
    coo: "JP",
    cow: "CN",
  });
  assert.equal(scan.status, 200);

  const res = await app.request(`/admin/receiving-cn/orders/${batchNo}`, {
    headers: { Authorization: `Bearer ${admin}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    order: { scannedByNames: string | null };
    items: { id: string; scanStatus: string | null; scanQty: number | null; scanReason: string | null; dateCode: string | null; coo: string | null; cow: string | null }[];
  };
  assert.equal(body.order.scannedByNames, "Demo Operator");
  const scanned = body.items.find((it) => it.id === itemIds[0])!;
  const untouched = body.items.find((it) => it.id === itemIds[1])!;
  assert.deepEqual(
    { status: scanned.scanStatus, qty: scanned.scanQty, reason: scanned.scanReason, dc: scanned.dateCode, coo: scanned.coo, cow: scanned.cow },
    { status: "ok", qty: 100, reason: null, dc: "2645", coo: "JP", cow: "CN" }
  );
  assert.deepEqual(
    { status: untouched.scanStatus, qty: untouched.scanQty },
    { status: null, qty: null }
  );
});
