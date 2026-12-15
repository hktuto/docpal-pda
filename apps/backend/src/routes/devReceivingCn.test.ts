// Dev preview routes (src/routes/devReceivingCn.ts): /dev/receiving-order-cn
// mirrors /dev/picking-order for the CN receiving scan — a pending/scanning
// receiving_orders_cn order, one scan target per PART GROUP (the CN aggregate
// matcher credits FIFO across every open line of a part, spec
// docs/superpowers/specs/2026-11-04-cn-receiving-scan-grouping-design.md),
// built from the order's real line data with the brand's lab label builder
// and fed back through the REAL decoder (parseQrRaw), plus box-scan (掃箱)
// carton-QR targets with takes matching the box-scan semantics. Also proves
// the built raw actually credits the previewed lines through the real
// /receiving-cn/scan-tasks/:id/scan-aggregate endpoint.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { dateToDateCode, swapDateCode } from "../db/dateCode.js";
import { _setCnReceivingForTests, _resetFlowConfigForTests } from "../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.WAREHOUSE_CODE = "TestWh";

let client: TestDb;
let app: (typeof import("../index.js"))["app"];

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
  _setCnReceivingForTests(true); // the receiving-cn surface gates on the flow step
});

after(async () => {
  _resetFlowConfigForTests();
  await cleanup();
  await client.end?.();
});

async function cleanup() {
  // Fresh fixtures carry the CN-DP- prefix; demo data stays untouched.
  await client.db.execute(sql`DELETE FROM receiving_cn_scan_events WHERE order_id LIKE 'cn-dp-%'`);
  await client.db.execute(sql`DELETE FROM receiving_invoice_items_cn WHERE receiving_invoice_id IN (SELECT id FROM receiving_invoices_cn WHERE receiving_order_id LIKE 'cn-dp-%')`);
  await client.db.execute(sql`DELETE FROM receiving_invoices_cn WHERE receiving_order_id LIKE 'cn-dp-%'`);
  await client.db.execute(sql`DELETE FROM receiving_orders_cn WHERE id LIKE 'cn-dp-%'`);
  await client.db.execute(sql`DELETE FROM parts WHERE part_no LIKE 'ZZPART-DP-%'`);
}

interface SeedItem {
  partNo: string;
  lineQty: number | null;
  ctnNo?: string;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
}

/** A scanning CN order + one invoice + items (same shape the confirm chain
 *  and the receivingCnScan.test fixtures produce). */
async function seedScanningOrder(
  batchNo: string,
  status: string,
  items: SeedItem[]
): Promise<{ orderId: string; itemIds: string[] }> {
  const orderId = `cn-dp-${batchNo}`;
  await client.db.execute(sql`
    INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id)
    VALUES (${orderId}, ${batchNo}, ${status}, '2026-12-18', 2)`);
  await client.db.execute(sql`
    INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id)
    VALUES (${`cn-dp-inv-${batchNo}`}, ${orderId}, ${`INV-${batchNo}`}, 2)`);
  const itemIds: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const itemId = `cn-dp-item-${batchNo}-${i}`;
    itemIds.push(itemId);
    const it = items[i]!;
    await client.db.execute(sql`
      INSERT INTO receiving_invoice_items_cn
        (id, receiving_invoice_id, part_no, wcl_item_no, po_no, line_qty, received_qty, ctn_no, date_code, lot_code, coo, org_id, sub_inventory_code)
      VALUES (${itemId}, ${`cn-dp-inv-${batchNo}`}, ${it.partNo}, ${it.partNo}, 'PO-DP', ${it.lineQty}, 0,
              ${it.ctnNo ?? null}, ${it.dateCode ?? null}, ${it.lotCode ?? null}, ${it.coo ?? null}, 2, 'STORE1')`);
  }
  return { orderId, itemIds };
}

async function seedPart(partNo: string, brand: string): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO parts (id, brand, part_no, wcl_item_no)
    VALUES (${randomUUID()}, ${brand}, ${partNo}, ${partNo})
    ON CONFLICT (wcl_item_no) DO NOTHING`);
}

// The scanning fixture: one KOA part split over two cartons (FIFO group) +
// one part of a brand with no QR template (warning path). Dated with the
// CURRENT week in the LABEL format (wwyy — the receiving enclave stores
// label format) so the KOA month-counter encoder round-trips.
async function seedFixtures(): Promise<{ orderId: string; itemIds: string[]; labelDate: string }> {
  await cleanup();
  const labelDate = swapDateCode(dateToDateCode(new Date()));
  // RK73H1JTTD1002F ships in the demo parts master (brand KOA) — same part
  // the devPreview fixtures reuse; the insert is a no-op there.
  await seedPart("RK73H1JTTD1002F", "KOA");
  await seedPart("ZZPART-DP-1", "ZZBRAND");
  const { orderId, itemIds } = await seedScanningOrder("CN-DP-1", "scanning", [
    { partNo: "RK73H1JTTD1002F", lineQty: 500, ctnNo: "1", dateCode: labelDate, lotCode: "L-DP-1", coo: "JP" },
    { partNo: "RK73H1JTTD1002F", lineQty: 300, ctnNo: "2", dateCode: labelDate, lotCode: "L-DP-2", coo: "JP" },
    { partNo: "ZZPART-DP-1", lineQty: 100, ctnNo: "2", dateCode: labelDate },
  ]);
  return { orderId, itemIds, labelDate };
}

async function login(username: string, password: string): Promise<string> {
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token as string;
}

// ---------------------------------------------------------------------------
// endpoints
// ---------------------------------------------------------------------------

test("dev page + orders endpoint are open (no token)", async () => {
  const page = await app.request("/dev/receiving-order-cn");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Dev preview — CN receiving scan targets/);
  const orders = await app.request("/dev/receiving-order-cn/orders");
  assert.equal(orders.status, 200);
});

test("orders list shows pending/scanning CN orders with batch/invoices/brands/counts", async () => {
  await seedFixtures();
  // A pending companion (admin confirm still needed) and an in_hand one
  // (must be excluded).
  await seedScanningOrder("CN-DP-2", "pending", [{ partNo: "RK73H1JTTD1002F", lineQty: 10 }]);
  await seedScanningOrder("CN-DP-3", "in_hand", [{ partNo: "RK73H1JTTD1002F", lineQty: 10 }]);

  const d = await (await app.request("/dev/receiving-order-cn/orders")).json();
  const byBatch = new Map(d.orders.map((o: { batchNo: string }) => [o.batchNo, o]));
  assert.ok(byBatch.has("CN-DP-1"));
  assert.ok(byBatch.has("CN-DP-2"));
  assert.ok(!byBatch.has("CN-DP-3")); // in_hand — the scan step is past it
  const scan = byBatch.get("CN-DP-1");
  assert.equal(scan.status, "scanning");
  assert.equal(scan.invoiceNos, "INV-CN-DP-1");
  assert.equal(scan.itemCount, 3);
  assert.equal(scan.resolvedCount, 0);
  assert.match(scan.brands, /KOA/);
  assert.match(scan.brands, /ZZBRAND/);
});

test("unknown order → 404", async () => {
  const res = await app.request(`/dev/receiving-order-cn/orders/${randomUUID()}/targets`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "receiving_order_cn_not_found");
});

// ---------------------------------------------------------------------------
// item + box targets
// ---------------------------------------------------------------------------

test("targets: one per part group, real label built + decoded back, FIFO match preview", async () => {
  const { orderId, itemIds, labelDate } = await seedFixtures();
  const d = await (await app.request(`/dev/receiving-order-cn/orders/${orderId}/targets`)).json();

  const items = d.targets.filter((t: { kind: string }) => t.kind === "item");
  assert.equal(items.length, 2); // KOA group (2 lines) + ZZBRAND group

  const koa = items.find((t: { partNo: string | null }) => t.partNo === "RK73H1JTTD1002F");
  assert.ok(koa);
  assert.equal(koa.brand, "KOA");
  assert.equal(koa.qty, 800); // capped at the group's remaining (500 + 300)
  assert.ok(["supplier", "brand"].includes(koa.templateSource as string));
  assert.equal(koa.bcid, "pdf417"); // KOA's qr_type
  assert.ok(typeof koa.raw === "string" && koa.raw.startsWith(":"));
  assert.equal(koa.warning, null);
  // REAL decoder readback — the same parse the PDA scan commits through.
  assert.equal(koa.decoded.partNo, "RK73H1JTTD1002F");
  assert.equal(koa.decoded.qty, 800);
  assert.equal(koa.decoded.wclItemNo, "RK73H1JTTD1002F"); // segment 7 = wcl input
  assert.equal(koa.decoded.dateCode, labelDate); // label format round-trips
  assert.equal(koa.decoded.serialNo, "S001");
  // FIFO match preview: line 0 takes 500, line 1 takes the 300 remainder.
  assert.deepEqual(
    koa.match.lines.map((l: { itemId: string; credit: number }) => [l.itemId, l.credit]),
    [[itemIds[0], 500], [itemIds[1], 300]]
  );
  assert.equal(koa.match.overQty, 0);
  assert.equal(koa.match.stampNote, null); // decoded date == the line's stored label-format code

  const zz = items.find((t: { partNo: string | null }) => t.partNo === "ZZPART-DP-1");
  assert.ok(zz);
  assert.equal(zz.brand, "ZZBRAND");
  assert.equal(zz.raw, null);
  assert.equal(zz.decoded, null);
  assert.match(zz.note, /no QR template covers brand ZZBRAND/);
});

test("targets: box-scan cartons with takes semantics + KOA carton-check variant", async () => {
  const { orderId, itemIds } = await seedFixtures();
  const d = await (await app.request(`/dev/receiving-order-cn/orders/${orderId}/targets`)).json();

  const boxes = d.targets.filter((t: { kind: string }) => t.kind === "box");
  assert.equal(boxes.length, 2); // ctn 1 and 2 of INV-CN-DP-1, QR numbering
  const box1 = boxes.find((b: { ctnNo: string }) => b.ctnNo === "1");
  const box2 = boxes.find((b: { ctnNo: string }) => b.ctnNo === "2");
  assert.ok(box1 && box2);
  assert.equal(box1.invoiceNo, "INV-CN-DP-1");
  assert.equal(box1.boxSeq, 1);
  assert.equal(box1.totalBoxes, 2);
  assert.deepEqual(box1.takes, [{ itemId: itemIds[0], qty: 500 }]);
  assert.deepEqual(box2.takes, [{ itemId: itemIds[1], qty: 300 }, { itemId: itemIds[2], qty: 100 }]);
  // Printed carton QR: 0;invoice;boxSeq;totalBoxes;itemCount;…
  assert.equal(box1.raw, "0;INV-CN-DP-1;1;2;1;Made In China;");
  assert.equal(box2.raw, "0;INV-CN-DP-1;2;2;2;Made In China;");
  assert.equal(box1.bcid, "qrcode");
  // Every line is KOA → the KOA carton-check variant carries the box qty.
  assert.equal(box1.rawKoaCartonCheck, ":KOACartonCheck:IINV-CN-DP-1:C1:Q500");
  assert.equal(box2.rawKoaCartonCheck, null); // ctn 2 carries the ZZBRAND line — not KOA-only
});

test("targets: pending order still previews, with the admin-confirm note", async () => {
  await seedFixtures();
  const { orderId } = await seedScanningOrder("CN-DP-9", "pending", [
    { partNo: "RK73H1JTTD1002F", lineQty: 50 },
  ]);
  const d = await (await app.request(`/dev/receiving-order-cn/orders/${orderId}/targets`)).json();
  assert.equal(d.order.status, "pending");
  assert.match(d.note, /pending/);
  const koa = d.targets.find((t: { kind: string; partNo: string | null }) => t.kind === "item" && t.partNo === "RK73H1JTTD1002F");
  assert.ok(koa);
  assert.ok(koa.raw); // generation itself is unaffected by the order status
});

// ---------------------------------------------------------------------------
// consistency with the real scan flow
// ---------------------------------------------------------------------------

test("the built raw credits the previewed lines through the real scan-aggregate", async () => {
  const { orderId, itemIds } = await seedFixtures();
  const d = await (await app.request(`/dev/receiving-order-cn/orders/${orderId}/targets`)).json();
  const koa = d.targets.find((t: { kind: string; partNo: string | null }) => t.kind === "item" && t.partNo === "RK73H1JTTD1002F");
  assert.ok(koa?.raw && koa.decoded);

  const token = await login("operator", "DocPal2026!");
  const res = await app.request(`/receiving-cn/scan-tasks/${orderId}/scan-aggregate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      clientScanId: randomUUID(),
      source: "scan",
      itemId: koa.decoded.partNo,
      wclItemNo: koa.decoded.wclItemNo,
      qty: koa.decoded.qty,
      dateCode: koa.decoded.dateCode,
      lotCode: koa.decoded.lotCode,
      coo: koa.decoded.coo,
      serialNo: koa.decoded.serialNo,
      raw: koa.raw,
    }),
  });
  assert.equal(res.status, 200);
  const detail = (await res.json()) as {
    order: { scanRevision: number };
    items: { id: string; scanQty: number | null; scanStatus: string | null }[];
    lastScan: { overQty: number };
  };
  // The previewed FIFO credit actually happened.
  const a = detail.items.find((i) => i.id === itemIds[0]);
  const b = detail.items.find((i) => i.id === itemIds[1]);
  assert.equal(a!.scanQty, 500);
  assert.equal(a!.scanStatus, "ok");
  assert.equal(b!.scanQty, 300);
  assert.equal(b!.scanStatus, "ok");
  assert.equal(detail.lastScan.overQty, 0);

  // After the scan the KOA group is fully resolved — the part group drops
  // out of the preview; the no-template group (still open) stays warn-only.
  const after = await (await app.request(`/dev/receiving-order-cn/orders/${orderId}/targets`)).json();
  const koaAfter = after.targets.find((t: { kind: string; partNo: string | null }) => t.kind === "item" && t.partNo === "RK73H1JTTD1002F");
  assert.equal(koaAfter, undefined);
  const zzAfter = after.targets.find((t: { kind: string; partNo: string | null }) => t.kind === "item" && t.partNo === "ZZPART-DP-1");
  assert.ok(zzAfter);
  assert.equal(zzAfter.raw, null);
  assert.match(zzAfter.note, /no QR template covers brand ZZBRAND/);
});
