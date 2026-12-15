import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryAll, queryGet } from "./query.js";
import { buildDefaultLabelPrintParams, buildLinkedLabelPrintParams, printOrderLabel } from "./labelPrintParams.js";
import { getPickingOrderDetail } from "./picking.js";
import type { LabelPrintRuleMatch } from "./labelPrint.js";
import type { PickingItemDetail, PickingOrderDetail, PickingPackageDetail } from "./picking.js";
import { _setPickingShelfScanForTests, _setDateCodeWeekConventionForTests } from "../config.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));


let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

beforeEach(async () => {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM label_print_rules`);
});

// ---------------------------------------------------------------------------
// Default builder parity (ported from the retired PDA
// apps/pda/tests/labelPrintParams.test.ts). Fixtures are cast — the builder
// only reads the fields set here.
// ---------------------------------------------------------------------------

function pkg(id: string, qty: number, overrides: Partial<PickingPackageDetail> = {}): PickingPackageDetail {
  return {
    id,
    qty,
    dateCode: null,
    lotCode: null,
    coo: null,
    cow: null,
    scannedDateCode: null,
    scannedLotCode: null,
    scannedCoo: null,
    scannedCow: null,
    shippingBoxId: null,
    ...overrides,
  } as PickingPackageDetail;
}

function item(id: string, partNo: string, packages: PickingPackageDetail[], overrides: Partial<PickingItemDetail> = {}): PickingItemDetail {
  return {
    id,
    partNo,
    wclItemNo: null,
    brand: null,
    packages,
    ...overrides,
  } as PickingItemDetail;
}

function order(overrides: Partial<PickingOrderDetail> = {}): PickingOrderDetail {
  return {
    orderNo: "SO-1001",
    poNo: "PO-55",
    shipTo: "HK Warehouse",
    customerCode: "CUST-9",
    items: [],
    boxes: [],
    ...overrides,
  } as PickingOrderDetail;
}

function box(id: string, packageCount: number) {
  return { id, packageCount } as PickingOrderDetail["boxes"][number];
}

const sample = order({
  items: [
    item("i1", "PART-A", [
      pkg("p1", 100, {
        dateCode: "2610",
        lotCode: "LOT1",
        coo: "JP",
        shippingBoxId: "BOX-1",
      }),
      pkg("p2", 50, {
        // Pick-time scanned values win over the source snapshot.
        dateCode: "2601",
        lotCode: "SNAP-LOT",
        scannedDateCode: "2640",
        scannedLotCode: "SCAN-LOT",
        scannedCoo: "TW",
        shippingBoxId: "BOX-1",
      }),
    ], { wclItemNo: "WCL-A", brand: "KOA" }),
    item("i2", "PART-B", [
      pkg("p3", 7, { shippingBoxId: "BOX-2" }),
    ]),
  ],
  boxes: [box("BOX-2", 1), box("BOX-1", 2)],
});

test("carton: one row per box, sorted by id, with box totals", () => {
  const rows = buildDefaultLabelPrintParams("carton", sample);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].boxId, "BOX-1");
  assert.equal(rows[1].boxId, "BOX-2");
  // BOX-1 holds p1 (100) + p2 (50); BOX-2 holds p3 (7).
  assert.equal(rows[0].qty, "150");
  assert.equal(rows[0].quantity, "150");
  assert.equal(rows[1].qty, "7");
  // Box id doubles as the scannable codes.
  assert.equal(rows[0].barcodeValue, "BOX-1");
  assert.equal(rows[0].barCode, "BOX-1");
  assert.equal(rows[0].serialNo, "BOX-1");
  assert.equal(rows[0].qrcode, "BOX-1");
  // Identity fields come from the order.
  assert.equal(rows[0].orderNo, "SO-1001");
  assert.equal(rows[0].poNo, "PO-55");
  assert.equal(rows[0].invNo, "PO-55");
  assert.equal(rows[0].customerCode, "CUST-9");
  assert.equal(rows[0].customerName, "CUST-9");
  assert.equal(rows[0].shipTo, "HK Warehouse");
});

test("carton: single-part box exposes the part; mixed box leaves part fields empty", () => {
  const rows = buildDefaultLabelPrintParams("carton", sample);
  // BOX-1 holds two packages of PART-A → single-part.
  assert.equal(rows[0].partNo, "PART-A");
  assert.equal(rows[0].MFRCode, "KOA");
  // BOX-2 holds PART-B → single-part.
  assert.equal(rows[1].partNo, "PART-B");
  const mixed = order({
    items: [
      item("i1", "PART-A", [pkg("p1", 1, { shippingBoxId: "BOX-9" })]),
      item("i2", "PART-B", [pkg("p2", 1, { shippingBoxId: "BOX-9" })]),
    ],
    boxes: [box("BOX-9", 2)],
  });
  const [row] = buildDefaultLabelPrintParams("carton", mixed);
  assert.equal(row.partNo, "");
  assert.equal(row.qty, "2");
});

test("item: one row per package across all items, in item order", () => {
  const rows = buildDefaultLabelPrintParams("item", sample);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.barcodeValue), ["p1", "p2", "p3"]);
  assert.equal(rows[0].partNo, "PART-A");
  assert.equal(rows[0].wclItemNo, "WCL-A");
  assert.equal(rows[0].ATICode, "PART-A");
  assert.equal(rows[0].MFRCode, "KOA");
  assert.equal(rows[2].partNo, "PART-B");
  // item_box behaves identically.
  assert.deepEqual(
    buildDefaultLabelPrintParams("item_box", sample).map((r) => r.barcodeValue),
    ["p1", "p2", "p3"]
  );
});

test("prefers pick-time scanned batch fields over the source snapshot", () => {
  const rows = buildDefaultLabelPrintParams("item", sample);
  // p1: no scanned values → snapshot.
  assert.equal(rows[0].dateCode, "2610");
  assert.equal(rows[0].lotCode, "LOT1");
  assert.equal(rows[0].lotNo, "LOT1");
  assert.equal(rows[0].coo, "JP");
  assert.equal(rows[0].makeIn, "JP");
  assert.equal(rows[0].productionDate, "2610");
  // p2: scanned values win.
  assert.equal(rows[1].dateCode, "2640");
  assert.equal(rows[1].lotCode, "SCAN-LOT");
  assert.equal(rows[1].coo, "TW");
  assert.equal(rows[1].cow, "");
});

test("Sunday convention renders the visible dateCode but keeps trace/QR canonical", () => {
  // p1: ISO week 40 2026, Sunday-produced (2026-10-04, exact date recovered
  // from the lot codec) → Sunday week 41 visible; p2 has no exact date → the
  // Monday-anchor fallback keeps 2640.
  const sundayOrder = order({
    items: [
      item("i1", "PART-A", [
        pkg("p1", 100, {
          dateCode: "2640",
          dateCodeExact: "2026-10-04",
          lotCode: "LOT1",
          shippingBoxId: "BOX-1",
        }),
        pkg("p2", 50, { dateCode: "2640", shippingBoxId: "BOX-1" }),
      ], { wclItemNo: "WCL-A", brand: "KOA" }),
    ],
    boxes: [box("BOX-1", 2)],
  });
  _setDateCodeWeekConventionForTests("sunday");
  try {
    const rows = buildDefaultLabelPrintParams("item", sundayOrder);
    // Visible batch fields follow the convention (exact date wins over anchor).
    assert.equal(rows[0].dateCode, "2641");
    assert.equal(rows[0].productionDate, "2641");
    assert.equal(rows[1].dateCode, "2640"); // anchor fallback: 2640 Monday is Sunday week 40
    // Trace/QR payloads stay canonical — they are compared back against the
    // stored ISO codes (spec: scan-back compares raw strings).
    assert.equal(rows[0].traceCode, "WCL-A|2640|LOT1|100");
    assert.equal(rows[0].qrcode, "WCL-A|2640|LOT1|100");
    assert.equal(rows[1].traceCode, "WCL-A|2640|50");
  } finally {
    _setDateCodeWeekConventionForTests("iso");
  }
});

test("trace code joins part|dateCode|lotCode|qty, skipping empty segments", () => {
  const rows = buildDefaultLabelPrintParams("item", sample);
  assert.equal(rows[0].traceCode, "WCL-A|2610|LOT1|100");
  assert.equal(rows[1].traceCode, "WCL-A|2640|SCAN-LOT|50");
  // p3 has no batch fields at all → just part + qty.
  assert.equal(rows[2].traceCode, "PART-B|7");
  assert.equal(rows[2].qrcode, rows[2].traceCode);
});

test("adds 1-based page/total strings and showTailBox over the row set", () => {
  const rows = buildDefaultLabelPrintParams("item", sample);
  assert.deepEqual(rows.map((r) => r.page), ["1", "2", "3"]);
  assert.ok(rows.every((r) => r.total === "3"));
  assert.ok(rows.every((r) => r.showTailBox === true));
  const cartons = buildDefaultLabelPrintParams("carton", sample);
  assert.deepEqual(cartons.map((r) => r.page), ["1", "2"]);
  assert.ok(cartons.every((r) => r.total === "2"));
});

test("keeps every non-boolean value a string", () => {
  for (const rows of [
    buildDefaultLabelPrintParams("item", sample),
    buildDefaultLabelPrintParams("carton", sample),
  ]) {
    for (const row of rows) {
      for (const [key, value] of Object.entries(row)) {
        if (key === "showTailBox") {
          assert.equal(value, true);
        } else {
          assert.equal(typeof value, "string", key);
        }
      }
    }
  }
});

test("null order fields render as empty strings", () => {
  const bare = order({ poNo: null, shipTo: null, customerCode: null });
  const rows = buildDefaultLabelPrintParams(
    "item",
    order({ ...bare, items: [item("i", "P", [pkg("p", 1)])] })
  );
  assert.equal(rows[0].poNo, "");
  assert.equal(rows[0].invNo, "");
  assert.equal(rows[0].shipTo, "");
  assert.equal(rows[0].customerCode, "");
});

test("empty order produces no rows", () => {
  assert.deepEqual(buildDefaultLabelPrintParams("carton", order()), []);
  assert.deepEqual(buildDefaultLabelPrintParams("item", order()), []);
});

// ---------------------------------------------------------------------------
// printOrderLabel error paths — each throws before the print service call.
// ---------------------------------------------------------------------------

const ORDER_NO = "SO-DEMO-0001";

async function orderId(): Promise<string> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_orders WHERE order_no = ${ORDER_NO}`
  );
  return row!.id;
}

async function insertRule(opts: {
  labelType: "carton" | "item_box" | "item";
  orderNoGlob: string;
  active?: boolean;
  labelSource?: "internal" | "external";
}): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source)
    VALUES
      (${id}, ${`rule-${id}`}, ${opts.labelType},
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: opts.orderNoGlob }] })}::jsonb,
       ${`tpl-${id}`}, 100, ${opts.active ?? true}, ${opts.labelSource ?? "internal"})
  `);
  return id;
}

async function assertHttpError(promise: Promise<unknown>, status: number, message: string) {
  try {
    await promise;
    assert.fail("expected HTTPException");
  } catch (err) {
    assert.ok(err instanceof HTTPException);
    assert.equal(err.status, status);
    assert.equal(err.message, message);
  }
}

test("printOrderLabel: unknown rule → 404 label_print_rule_not_found", async () => {
  await assertHttpError(
    printOrderLabel(client.db, { orderId: await orderId(), ruleId: randomUUID() }),
    404,
    "label_print_rule_not_found"
  );
});

test("printOrderLabel: inactive rule → 409 label_print_rule_inactive", async () => {
  const ruleId = await insertRule({ labelType: "carton", orderNoGlob: "SO-DEMO-*", active: false });
  await assertHttpError(
    printOrderLabel(client.db, { orderId: await orderId(), ruleId }),
    409,
    "label_print_rule_inactive"
  );
});

test("printOrderLabel: rule not matching the order → 409 label_rule_no_longer_matches", async () => {
  const ruleId = await insertRule({ labelType: "carton", orderNoGlob: "NOPE-*" });
  await assertHttpError(
    printOrderLabel(client.db, { orderId: await orderId(), ruleId }),
    409,
    "label_rule_no_longer_matches"
  );
});

test("printOrderLabel: unknown order → 404 picking_order_not_found", async () => {
  const ruleId = await insertRule({ labelType: "carton", orderNoGlob: "*" });
  await assertHttpError(
    printOrderLabel(client.db, { orderId: randomUUID(), ruleId }),
    404,
    "picking_order_not_found"
  );
});

test("printOrderLabel: external rule → 409 label_rule_external", async () => {
  const ruleId = await insertRule({ labelType: "carton", orderNoGlob: "SO-DEMO-*", labelSource: "external" });
  await assertHttpError(
    printOrderLabel(client.db, { orderId: await orderId(), ruleId, actorId: randomUUID() }),
    409,
    "label_rule_external"
  );
});

// ---------------------------------------------------------------------------
// Print recording (2026-10-30): a successful upstream print inserts one
// label_prints row with the full linked payload; a reprint is a new row.
// ---------------------------------------------------------------------------

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { allocateAll } from "./allocate.js";
import {
  acquireWorkLock,
  finishPickingOrder,
  scanPickingItem,
} from "./picking.js";
import { createPackBox, printCartonLabel, scanPack } from "./pack.js";

interface PrintRecordRow {
  id: string;
  pickingOrderId: string;
  ruleId: string;
  labelType: string;
  printTemplateId: string;
  expectedLabelCount: number;
  payload: { shippingBoxId: string | null; packageId: string | null; params: Record<string, unknown> }[];
  result: unknown;
  printedBy: string;
}

async function actorId(): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  return row!.id;
}

async function itemIdOf(orderId: string, partNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_items WHERE picking_order_id = ${orderId} AND part_no = ${partNo}`
  );
  return row!.id;
}

async function allocationIdOf(itemId: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM allocations WHERE picking_item_id = ${itemId}`);
  return row!.id;
}

/** Scan all three seeded items in full, finish, and pack everything into one
 *  box (pack-at-verify flow). */
async function boxedOrder(): Promise<{ orderId: string; boxId: string; packageIds: string[]; actor: string }> {
  const actor = await actorId();
  await allocateAll(client.db);
  const id = await orderId();
  const packageIds: string[] = [];
  for (const [partNo, qty] of [["RK73H1JTTD1002F", 1000], ["RK73H1JTTD2202F", 500], ["RK73B1JTTD181G", 300]] as const) {
    const itemId = await itemIdOf(id, partNo);
    const { packageIds: ids } = await scanPickingItem(client.db, itemId, {
      actorId: actor,
      allocationId: await allocationIdOf(itemId),
      qty,
    });
    packageIds.push(...ids);
  }
  await finishPickingOrder(client.db, { pickingOrderId: id, actorId: actor });
  await acquireWorkLock(client.db, { orderId: id, actorId: actor, openStatuses: ["picking_finished"] });
  const { id: boxId } = await createPackBox(client.db, { orderId: id, actorId: actor });
  for (const packageId of packageIds) {
    const pkg = await queryGet<{ partNo: string; qty: number }>(
      client.db,
      sql`SELECT COALESCE(scanned_part_no, picking_part_no) AS "partNo", qty FROM picking_packages WHERE id = ${packageId}`
    );
    await scanPack(client.db, {
      orderId: id,
      raw: `RAW-${packageId}`,
      boxId,
      identity: { parsed: { itemId: pkg!.partNo, qty: pkg!.qty } },
      actorId: actor,
    });
  }
  return { orderId: id, boxId, packageIds, actor };
}

async function withStubPrintServer<T>(fn: (requests: Record<string, unknown>[]) => Promise<T>): Promise<T> {
  const requests: Record<string, unknown>[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data: { jobs: ["job-1", "job-2"] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const prev = process.env.PRINT_API_BASE_URL;
  process.env.PRINT_API_BASE_URL = `http://127.0.0.1:${port}`;
  try {
    return await fn(requests);
  } finally {
    if (prev === undefined) delete process.env.PRINT_API_BASE_URL;
    else process.env.PRINT_API_BASE_URL = prev;
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Stub print server whose dynamic-print answers ok:false — the upstream
 *  "not found" failure shape (demo printer/template mismatch). */
async function withFailingPrintServer<T>(fn: () => Promise<T>): Promise<T> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: false, error: { code: "print_failed", message: "printer not found" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const prev = process.env.PRINT_API_BASE_URL;
  process.env.PRINT_API_BASE_URL = `http://127.0.0.1:${port}`;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PRINT_API_BASE_URL;
    else process.env.PRINT_API_BASE_URL = prev;
    await new Promise((resolve) => server.close(resolve));
  }
}

test("printCartonLabel records one label_prints row per print, reprint = new row, linkage stripped upstream", async () => {
  const { orderId, boxId, actor } = await boxedOrder();
  const ruleId = await insertRule({ labelType: "carton", orderNoGlob: "SO-DEMO-*" });

  await withStubPrintServer(async (requests) => {
    const first = await printCartonLabel(client.db, { boxId, ruleId, actorId: actor });
    assert.equal(first.labelCount, 1);
    assert.deepEqual(first.jobs, ["job-1", "job-2"]);
    // Linkage is stripped from what goes upstream.
    const upstream = requests[0] as { printingParams: Record<string, unknown>[] };
    assert.equal(upstream.printingParams.length, 1);
    assert.ok(!("shippingBoxId" in upstream.printingParams[0]) || upstream.printingParams[0].shippingBoxId === undefined);
    assert.ok(!("packageId" in upstream.printingParams[0]));

    await printCartonLabel(client.db, { boxId, ruleId, actorId: actor }); // reprint
  });

  const rows = await queryAll<PrintRecordRow>(
    client.db,
    sql`SELECT id, picking_order_id AS "pickingOrderId", rule_id AS "ruleId",
               label_type AS "labelType", print_template_id AS "printTemplateId",
               expected_label_count AS "expectedLabelCount", payload, result,
               printed_by AS "printedBy"
        FROM label_prints WHERE picking_order_id = ${orderId} ORDER BY created_date, id`
  );
  assert.equal(rows.length, 2); // print + reprint
  for (const row of rows) {
    assert.equal(row.ruleId, ruleId);
    assert.equal(row.labelType, "carton");
    assert.equal(row.expectedLabelCount, 1);
    assert.equal(row.printedBy, actor);
    assert.deepEqual(row.result, ["job-1", "job-2"]);
    assert.equal(row.payload.length, 1);
    assert.equal(row.payload[0].shippingBoxId, boxId);
    assert.equal(row.payload[0].packageId, null);
    assert.equal(row.payload[0].params.boxId, boxId);
  }
});

test("printOrderLabel item rule records one payload row per package with packageId linkage", async () => {
  const { orderId, packageIds, actor } = await boxedOrder();
  const ruleId = await insertRule({ labelType: "item", orderNoGlob: "SO-DEMO-*" });

  await withStubPrintServer(async () => {
    const result = await printOrderLabel(client.db, { orderId, ruleId, actorId: actor });
    assert.equal(result.labelCount, 3);
  });

  const row = await queryGet<PrintRecordRow>(
    client.db,
    sql`SELECT expected_label_count AS "expectedLabelCount", payload
        FROM label_prints WHERE picking_order_id = ${orderId}`
  );
  assert.equal(row!.expectedLabelCount, 3);
  assert.deepEqual(
    row!.payload.map((r) => r.packageId).sort(),
    [...packageIds].sort()
  );
  assert.ok(row!.payload.every((r) => r.shippingBoxId === null));
});

// ---------------------------------------------------------------------------
// PRINT_STUB_SUCCESS (owner 2026-12-16 demo): off = the upstream failure
// throws as before; on = the failed print is recorded as a stubbed success
// (label_prints result {stubbed:true, error}) and the inline apply record
// still lands, so the operator's inline loop keeps going.
// ---------------------------------------------------------------------------

test("printOrderLabel: upstream failure throws 502 and records nothing (PRINT_STUB_SUCCESS off)", async () => {
  const { orderId, actor } = await boxedOrder();
  const ruleId = await insertRule({ labelType: "item", orderNoGlob: "SO-DEMO-*" });
  const prev = process.env.PRINT_STUB_SUCCESS;
  delete process.env.PRINT_STUB_SUCCESS;
  try {
    await withFailingPrintServer(async () => {
      await assert.rejects(
        printOrderLabel(client.db, { orderId, ruleId, actorId: actor }),
        (e: unknown) => e instanceof HTTPException && e.status === 502
      );
    });
  } finally {
    if (prev === undefined) delete process.env.PRINT_STUB_SUCCESS;
    else process.env.PRINT_STUB_SUCCESS = prev;
  }
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM label_prints WHERE picking_order_id = ${orderId}`
  );
  assert.equal(row, undefined);
});

test("printOrderLabel inline: PRINT_STUB_SUCCESS on records a stubbed success (print-only, no apply record)", async () => {
  const { orderId, packageIds, actor } = await boxedOrder();
  const ruleId = await insertRule({ labelType: "item", orderNoGlob: "SO-DEMO-*" });
  const prev = process.env.PRINT_STUB_SUCCESS;
  process.env.PRINT_STUB_SUCCESS = "1";
  try {
    await withFailingPrintServer(async () => {
      const result = await printOrderLabel(client.db, {
        orderId, ruleId, actorId: actor, inlinePackageId: packageIds[0],
      });
      assert.equal(result.labelCount, 1);
    });
  } finally {
    if (prev === undefined) delete process.env.PRINT_STUB_SUCCESS;
    else process.env.PRINT_STUB_SUCCESS = prev;
  }
  const row = await queryGet<{ id: string; printMode: string; result: unknown }>(
    client.db,
    sql`SELECT id, print_mode AS "printMode", result FROM label_prints WHERE picking_order_id = ${orderId}`
  );
  assert.equal(row!.printMode, "inline");
  assert.deepEqual(row!.result, { stubbed: true, error: "print service: printer not found" });
  // Owner decision 2026-12-17 — explicit verify step: the inline print does
  // NOT apply+verify; the apply record comes from the verify scan.
  const apply = await queryGet<{ packageId: string }>(
    client.db,
    sql`SELECT package_id AS "packageId" FROM label_apply_records WHERE label_print_id = ${row!.id}`
  );
  assert.equal(apply, undefined);
  const pkg = await queryGet<{ labelVerified: boolean }>(
    client.db,
    sql`SELECT label_verified AS "labelVerified" FROM picking_packages WHERE id = ${packageIds[0]}`
  );
  assert.equal(pkg!.labelVerified, false);
});

// ---------------------------------------------------------------------------
// gd-rfdl-01: cross-package MOQ aggregation (test-0012 UAT, 2026-12-01) —
// reel picks chunk by the supplier label qty (14,000), smaller than the
// parts-master MOQ (28,000); per-package flooring printed ZERO labels.
// ---------------------------------------------------------------------------

test("gd-rfdl-01: MOQ chunks aggregate across unbound reel packages", async () => {
  const wcl = "TE-TEST-MOQAGG";
  await client.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES ('part-moqagg', 'AMP-TEST-MOQAGG', ${wcl}, 'TE', 28000, 'MPQ=14K/BOX MOQ=28000')
  `);
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-MOQAGG', 'picking_finished', 'allocated')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-MOQAGG', 56000, 56000, 56000, 'picked')
  `);
  // 4 unbound reel packages of 14,000 in scan order (ids control the tie-break).
  const pkgIds = ["pkg-moqagg-1", "pkg-moqagg-2", "pkg-moqagg-3", "pkg-moqagg-4"];
  for (const [i, pkgId] of pkgIds.entries()) {
    await client.db.execute(sql`
      INSERT INTO picking_packages
        (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
         scanned_part_no, scanned_wcl_item_no, scanned_lot_code)
      VALUES (${pkgId}, NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 14000,
              'AMP-TEST-MOQAGG', ${wcl}, ${`LOT-${i}`})
    `);
  }

  const order = await getPickingOrderDetail(client.db, orderId);
  const match: LabelPrintRuleMatch = {
    ruleId: randomUUID(),
    name: "gd-rfdl-01-test",
    labelType: "item",
    printTemplateId: "gd-rfdl-01",
    labelSource: "internal",
  };
  const rows = await buildLinkedLabelPrintParams({ db: client.db, order, match });

  // 56,000 / 28,000 = 2 labels of 28,000; each attaches to the package that
  // completes its chunk (the 2nd and the 4th reel in scan order).
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.packageId), ["pkg-moqagg-2", "pkg-moqagg-4"]);
  assert.ok(rows.every((r) => r.params.qty === "28000"));
  assert.deepEqual(rows.map((r) => (r.params as Record<string, string>).page), ["1", "2"]);
  assert.ok(rows.every((r) => (r.params as Record<string, string>).total === "2"));
});

test("gd-rfdl-01: remainder below one MOQ prints no label", async () => {
  const wcl = "TE-TEST-MOQREM";
  await client.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES ('part-moqrem', 'AMP-TEST-MOQREM', ${wcl}, 'TE', 28000, 'MPQ=14K/BOX MOQ=28000')
  `);
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-MOQREM', 'picking_finished', 'allocated')
  `);
  // 3 reels of 14,000 = 42,000 → one full 28,000 chunk + 14,000 remainder.
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-MOQREM', 42000, 42000, 42000, 'picked')
  `);
  for (const [i, pkgId] of ["pkg-moqrem-1", "pkg-moqrem-2", "pkg-moqrem-3"].entries()) {
    await client.db.execute(sql`
      INSERT INTO picking_packages
        (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
         scanned_wcl_item_no)
      VALUES (${pkgId}, NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 14000, ${wcl})
    `);
  }

  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildLinkedLabelPrintParams({
    db: client.db,
    order,
    match: {
      ruleId: randomUUID(),
      name: "gd-rfdl-01-test",
      labelType: "item",
      printTemplateId: "gd-rfdl-01",
      labelSource: "internal",
    },
  });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows.map((r) => r.packageId), ["pkg-moqrem-2"]);
});

// Owner 2026-12-15 demo follow-up: aggregate picking creates order-level
// packages (picking_item_id NULL); the default fallback builder used to walk
// item-bound packages only, so a plain-template rule produced NO row for
// them and the inline print of one 409ed label_already_applied.
test("default fallback: unbound reel packages get item rows", async () => {
  const wcl = "TE-TEST-REELFALLBACK";
  await client.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand)
    VALUES ('part-reelfallback', 'AMP-TEST-REELFALLBACK', ${wcl}, 'TE')
  `);
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-REELFALLBACK', 'picking_finished', 'allocated')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-REELFALLBACK', 500, 500, 500, 'picked')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty)
    SELECT 'pkg-fb-bound', pi.id, ${orderId}, 'AMP-TEST-REELFALLBACK', 'inventory_lot', ${randomUUID()}, 500
    FROM picking_items pi WHERE pi.picking_order_id = ${orderId} LIMIT 1
  `);
  await client.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_part_no, scanned_wcl_item_no)
    VALUES ('pkg-fb-reel', NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 300,
            'AMP-TEST-REELFALLBACK', ${wcl})
  `);

  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildLinkedLabelPrintParams({
    db: client.db,
    order,
    match: {
      ruleId: randomUUID(),
      name: "fallback-test",
      labelType: "item",
      printTemplateId: "tpl-plain",
      labelSource: "internal",
    },
  });

  // Bound package first (item scan order), then the reel package.
  assert.deepEqual(rows.map((r) => r.packageId), ["pkg-fb-bound", "pkg-fb-reel"]);
  const reel = rows[1].params as Record<string, string>;
  assert.equal(reel.qty, "300");
  assert.equal(reel.total, "2");
  assert.deepEqual([reel.page, rows[0].params.page], ["2", "1"]);
  // Part identity resolved through the parts master by the scanned wcl item no.
  assert.equal(reel.wclItemNo, wcl);
  assert.equal(reel.orderNo, "SO-REELFALLBACK");
});

// ---------------------------------------------------------------------------
// Inline print is PRINT-ONLY (owner decision 2026-12-17 — explicit verify
// step): the print records label_prints but no apply record and no
// label_verified; the operator scans the pasted label (verifyLabelApply)
// to apply+verify. Progression advances per printed label.
// ---------------------------------------------------------------------------

import { verifyLabelApply } from "./labelApply.js";

test("inline print: print-only (no apply record, label_verified false), verify scan applies+verifies", async () => {
  const { orderId, packageIds, actor } = await boxedOrder();
  const ruleId = await insertRule({ labelType: "item", orderNoGlob: "SO-DEMO-*" });

  await withStubPrintServer(async () => {
    await printOrderLabel(client.db, { orderId, ruleId, actorId: actor, inlinePackageId: packageIds[0] });
  });

  const apply = await queryGet<{ packageId: string }>(
    client.db,
    sql`SELECT package_id AS "packageId" FROM label_apply_records`
  );
  assert.equal(apply, undefined);
  let pkg = await queryGet<{ labelVerified: boolean }>(
    client.db,
    sql`SELECT label_verified AS "labelVerified" FROM picking_packages WHERE id = ${packageIds[0]}`
  );
  assert.equal(pkg!.labelVerified, false);

  // The printed label's raw (default builder: barcodeValue = package id)
  // verifies through the same engine the labeling stage uses.
  const result = await verifyLabelApply(client.db, {
    orderId, raw: packageIds[0], productRaw: null, actorId: actor,
  });
  assert.equal(result.packageVerified, true);
  pkg = await queryGet<{ labelVerified: boolean }>(
    client.db,
    sql`SELECT label_verified AS "labelVerified" FROM picking_packages WHERE id = ${packageIds[0]}`
  );
  assert.equal(pkg!.labelVerified, true);

  // A wrong raw is not a printed label of this order.
  await assertHttpError(
    verifyLabelApply(client.db, { orderId, raw: "NOT-A-PRINTED-LABEL", productRaw: null, actorId: actor }),
    409,
    "label_not_printed"
  );
  // Re-scanning the verified label is already-applied.
  await assertHttpError(
    verifyLabelApply(client.db, { orderId, raw: packageIds[0], productRaw: null, actorId: actor }),
    409,
    "label_already_applied"
  );
});

test("inline print: progression advances per printed label; an exhausted package 409s, other packages unaffected", async () => {
  const { orderId, packageIds, actor } = await boxedOrder();
  const ruleId = await insertRule({ labelType: "item", orderNoGlob: "SO-DEMO-*" });

  await withStubPrintServer(async () => {
    await printOrderLabel(client.db, { orderId, ruleId, actorId: actor, inlinePackageId: packageIds[0] });
    // One converted row per package — the second print of the same package
    // has nothing un-printed left.
    await assertHttpError(
      printOrderLabel(client.db, { orderId, ruleId, actorId: actor, inlinePackageId: packageIds[0] }),
      409,
      "label_already_applied"
    );
    // Another package still prints (progression counts per package).
    await printOrderLabel(client.db, { orderId, ruleId, actorId: actor, inlinePackageId: packageIds[1] });
  });

  const rows = await queryAll<{ payload: { packageId: string | null }[] }>(
    client.db,
    sql`SELECT payload FROM label_prints WHERE picking_order_id = ${orderId} ORDER BY created_date, id`
  );
  assert.deepEqual(rows.map((r) => r.payload[0].packageId), [packageIds[0], packageIds[1]]);
});
