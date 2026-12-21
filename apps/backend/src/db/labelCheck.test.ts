// Standalone label-check step (檢查, spec
// 2026-12-01-label-check-step-design.md): with steps["label-check"] on, 貼標
// finish is confirm-only and orders with printed inner labels enter the
// check queue (label_check_pending); since owner 2026-12-21 the task clears
// only via the manual 完成檢查 finish (finishLabelCheck — pairing no longer
// auto-clears) and the order then surfaces in the pack queue. With the step
// off, today's behavior (apply gate at 貼標 finish) is unchanged.

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet } from "./query.js";
import { allocateAll } from "./allocate.js";
import {
  acquireWorkLock,
  finishLabeling,
  finishPickingOrder,
  listLabelCheckOrders,
  listLabelingOrders,
  scanPickingItem,
} from "./picking.js";
import { createPackBox, listPackOrders, scanPack } from "./pack.js";
import { verifyLabelApply, listPrintedLabels, unappliedLabelCount, finishLabelCheck } from "./labelApply.js";
import {
  _setFlowStepsDisabledForTests,
  _setFlowStepsEnabledForTests,
  _setPickingShelfScanForTests,
  type FlowStep,
} from "../config.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

async function reset(opts: { labelCheck?: boolean } = {}): Promise<void> {
  await reseed(client);
  // Label-printing off, labeling on; label-check opt-in per test.
  _setFlowStepsDisabledForTests(["label-printing"]);
  _setFlowStepsEnabledForTests(opts.labelCheck ? ["label-check"] : []);
  // reseed does not truncate label_print_rules — clear between tests.
  await client.db.execute(sql`DELETE FROM label_print_rules`);
}

beforeEach(async () => {
  await reset();
});

const ORDER_NO = "SO-DEMO-0001";

async function actorIdOf(username = "operator"): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`);
  return row!.id;
}

async function orderIdOf(orderNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE order_no = ${orderNo}`);
  return row!.id;
}

async function pickingItemIdOf(orderId: string, partNo: string): Promise<string> {
  const row = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi
        WHERE pi.picking_order_id = ${orderId} AND pi.part_no = ${partNo}`
  );
  return row!.id;
}

async function allocationIdOf(pickingItemId: string): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM allocations WHERE picking_item_id = ${pickingItemId}`);
  return row!.id;
}

async function labelCheckPendingOf(orderId: string): Promise<boolean> {
  const row = await queryGet<{ labelCheckPending: boolean }>(
    client.db,
    sql`SELECT label_check_pending AS "labelCheckPending" FROM picking_orders WHERE id = ${orderId}`
  );
  return row!.labelCheckPending;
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

async function insertItemRule(orderNoGlob: string): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source)
    VALUES
      (${id}, ${`rule-${id}`}, 'item',
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: orderNoGlob }] })}::jsonb,
       ${`tpl-${id}`}, 100, true, 'internal')
  `);
  return id;
}

async function insertPrint(orderId: string, ruleId: string, packageId: string, raw: string): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO label_prints (id, picking_order_id, rule_id, label_type, print_template_id, expected_label_count, payload, printed_by, created_date, last_update_date)
    VALUES (${randomUUID()}, ${orderId}, ${ruleId}, 'item', 'tpl-x', 1,
            ${JSON.stringify([{ packageId, shippingBoxId: null, params: { barcodeValue: raw, serialNo: "S-1", qty: 500 } }])}::jsonb,
            ${await actorIdOf()}, now(), now())
  `);
}

/** The seeded pending order through picking finish (rule present at finish →
 *  labeling_pending), with one printed inner label on the first package.
 *  All three items are scanned in full — picking finish requires it. */
async function labeledOrder(): Promise<{ orderId: string; actorId: string; packageIds: string[]; ruleId: string }> {
  const ruleId = await insertItemRule("SO-DEMO-*");
  const actorId = await actorIdOf();
  await allocateAll(client.db);
  const orderId = await orderIdOf(ORDER_NO);
  const packageIds: string[] = [];
  for (const [partNo, qty] of [["RK73H1JTTD1002F", 1000], ["RK73H1JTTD2202F", 500], ["RK73B1JTTD181G", 300]] as const) {
    const itemId = await pickingItemIdOf(orderId, partNo);
    const { packageIds: ids } = await scanPickingItem(client.db, itemId, {
      actorId,
      allocationId: await allocationIdOf(itemId),
      qty,
    });
    packageIds.push(...ids);
  }
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  await insertPrint(orderId, ruleId, packageIds[0]!, "RAW-INNER-1");
  return { orderId, actorId, packageIds, ruleId };
}

test("label-check on: 貼標 finish is confirm-only and queues the check task", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder();
  const finished = await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });
  assert.equal(finished.labelCheckPending, true);
  assert.equal(await labelCheckPendingOf(fx.orderId), true);

  // The order left the labeling queue into the check queue; pack hides it.
  assert.equal((await listLabelingOrders(client.db)).rows.length, 0);
  const checkRows = (await listLabelCheckOrders(client.db)).rows;
  assert.equal(checkRows.length, 1);
  assert.equal(checkRows[0]!.id, fx.orderId);
  assert.equal((await listPackOrders(client.db)).rows.length, 0);

  // Pack still gates with the same unapplied-count 409.
  await acquireWorkLock(client.db, { orderId: fx.orderId, actorId: fx.actorId, openStatuses: ["picking_finished"] });
  const { id: boxId } = await createPackBox(client.db, { orderId: fx.orderId, actorId: fx.actorId });
  const gated = await catchHttp(
    scanPack(client.db, {
      orderId: fx.orderId, raw: "RAW-PRODUCT", boxId,
      identity: { parsed: { itemId: "RK73H1JTTD1002F", qty: 1000 } },
      actorId: fx.actorId,
    })
  );
  assert.equal(gated.status, 409);
  const gatedBody = (await gated.getResponse().json()) as { error: string };
  assert.equal(gatedBody.error, "labeling_pending");
});

test("label-check on: the last pairing keeps the task pending; 完成檢查 clears it (owner 2026-12-21)", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder();
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  const applied = await verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId });
  assert.equal(applied.packageVerified, true);
  // Pairing no longer auto-clears: the fully-paired order stays in the
  // check queue and out of the pack queue until the manual finish.
  assert.equal(await labelCheckPendingOf(fx.orderId), true);
  assert.deepEqual((await listLabelCheckOrders(client.db)).rows.map((r) => r.id), [fx.orderId]);
  assert.equal((await listPackOrders(client.db)).rows.length, 0);

  // Finish while not fully paired would 409 — here the pairing IS complete,
  // but the not-pending / incomplete guards are covered in the finish tests.
  const finished = await finishLabelCheck(client.db, { orderId: fx.orderId, actorId: fx.actorId });
  assert.deepEqual(finished, { id: fx.orderId, labelCheckPending: false });
  assert.equal(await labelCheckPendingOf(fx.orderId), false);
  assert.equal((await listLabelCheckOrders(client.db)).rows.length, 0);
  assert.deepEqual((await listPackOrders(client.db)).rows.map((r) => r.id), [fx.orderId]);

  // The package's labels are all applied — the apply list is empty of work.
  const labels = await listPrintedLabels(client.db, fx.orderId);
  assert.equal(labels.every((l) => l.applied), true);
});

test("label-check finish: not fully paired → 409 with the remaining count", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder();
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  const err = await catchHttp(
    finishLabelCheck(client.db, { orderId: fx.orderId, actorId: fx.actorId })
  );
  assert.equal(err.status, 409);
  const body = (await err.getResponse().json()) as { error: string; remaining: number };
  assert.equal(body.error, "label_check_incomplete");
  assert.equal(body.remaining, 1);
  assert.equal(await labelCheckPendingOf(fx.orderId), true); // still queued
});

test("label-check finish: already finished (another operator) → 409 label_check_not_pending", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder();
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });
  await verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId });
  await finishLabelCheck(client.db, { orderId: fx.orderId, actorId: fx.actorId });

  const err = await catchHttp(
    finishLabelCheck(client.db, { orderId: fx.orderId, actorId: fx.actorId })
  );
  assert.equal(err.status, 409);
  assert.equal((await err.getResponse().json() as { error: string }).error, "label_check_not_pending");
});

test("label-check on: duplicate printed raws check the un-applied twin, not the applied one", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder();
  // Same part/lot/qty printed twice: TWO ROWS IN ONE RUN with the SAME QR
  // raw on different packages (found SZ test-0012 2026-12-19). One batch run
  // = one expected set (a second run would SUPERSEDE the first, 2026-12-08),
  // so the twins live in a single payload.
  await client.db.execute(sql`DELETE FROM label_prints WHERE picking_order_id = ${fx.orderId}`);
  await client.db.execute(sql`
    INSERT INTO label_prints (id, picking_order_id, rule_id, label_type, print_template_id, print_mode, expected_label_count, payload, printed_by, created_date, last_update_date)
    VALUES (${randomUUID()}, ${fx.orderId}, ${fx.ruleId}, 'item', 'tpl-x', 'batch', 2,
            ${JSON.stringify([
              { packageId: fx.packageIds[0], shippingBoxId: null, params: { barcodeValue: "RAW-INNER-1", serialNo: "S-1", qty: 1000 } },
              { packageId: fx.packageIds[1], shippingBoxId: null, params: { barcodeValue: "RAW-INNER-1", serialNo: "S-2", qty: 500 } },
            ])}::jsonb,
            ${await actorIdOf()}, now(), now())
  `);
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  const first = await verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId });
  assert.equal(first.packageVerified, true);
  // The second scan of the same raw must reach the un-applied twin, not
  // bounce off the applied first row (label_already_applied).
  const second = await verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId });
  assert.equal(second.packageVerified, true);
  // Pairing no longer auto-clears the task (owner 2026-12-21).
  assert.equal(await labelCheckPendingOf(fx.orderId), true);
  await finishLabelCheck(client.db, { orderId: fx.orderId, actorId: fx.actorId });
  assert.equal(await labelCheckPendingOf(fx.orderId), false);

  // Both twins applied now — a further scan of the raw is already-applied.
  const err = await catchHttp(
    verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId })
  );
  assert.equal(err.status, 409);
  assert.equal(err.message, "label_already_applied");
});

test("label-check on + nothing printed: 貼標 finish goes straight to pack", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder();
  // Simulate a carton-only order: remove the printed inner labels.
  await client.db.execute(sql`DELETE FROM label_prints WHERE picking_order_id = ${fx.orderId}`);
  const finished = await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });
  assert.equal(finished.labelCheckPending, false);
  assert.equal(await labelCheckPendingOf(fx.orderId), false);
  assert.equal((await listLabelCheckOrders(client.db)).rows.length, 0);
  assert.deepEqual((await listPackOrders(client.db)).rows.map((r) => r.id), [fx.orderId]);
});

test("label-check off: 貼標 finish still gates on unapplied labels (unchanged)", async () => {
  await reset();
  const fx = await labeledOrder();
  const err = await catchHttp(
    finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId })
  );
  assert.equal(err.status, 409);
  const body = (await err.getResponse().json()) as { error: string; unapplied: number };
  assert.equal(body.error, "labeling_apply_incomplete");
  assert.equal(body.unapplied, 1);
  assert.equal(await labelCheckPendingOf(fx.orderId), false);
});

// 2026-12-08 SZ GZ2612-0165: the order was printed TWICE (2 batch runs × 40
// labels) and the apply list counted BOTH runs — 80 expected labels, each
// package grouped as "2 張 / 雙倍 qty". A re-print REPLACES the expected set:
// only the latest batch run per rule counts; inline rows always stand.
test("apply list: a second batch run supersedes the first (latest run per rule)", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder(); // run 1: one label RAW-INNER-1 on package[0]
  // Run 2 (re-print after e.g. a rule edit): same package, new raw.
  await insertPrint(fx.orderId, fx.ruleId, fx.packageIds[0]!, "RAW-INNER-2");

  const labels = await listPrintedLabels(client.db, fx.orderId);
  assert.equal(labels.length, 1);
  assert.equal(labels[0]!.raw, "RAW-INNER-2");
  assert.equal(labels[0]!.applied, false);

  // The superseded run's raw no longer matches a check scan.
  const stale = await catchHttp(
    verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-1", productRaw: null, actorId: fx.actorId })
  );
  assert.equal(stale.status, 409);

  // The latest run's label checks fine and clears the gate.
  const ok = await verifyLabelApply(client.db, { orderId: fx.orderId, raw: "RAW-INNER-2", productRaw: null, actorId: fx.actorId });
  assert.equal(ok.packageVerified, true);
  assert.equal(await unappliedLabelCount(client.db, fx.orderId), 0);
});

test("apply list: inline rows (print = apply = verify) survive a later batch run", async () => {
  await reset({ labelCheck: true });
  const fx = await labeledOrder();
  // An inline-mode row: single-label payload + its apply record, stamped
  // print_mode='inline' (legacy NULL rows use the same signature heuristic).
  const inlineId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_prints (id, picking_order_id, rule_id, label_type, print_template_id, print_mode, expected_label_count, payload, printed_by, created_date, last_update_date)
    VALUES (${inlineId}, ${fx.orderId}, ${fx.ruleId}, 'item', 'tpl-x', 'inline', 1,
            ${JSON.stringify([{ packageId: fx.packageIds[1], shippingBoxId: null, params: { barcodeValue: "RAW-INLINE-1", serialNo: "S-2", qty: 500 } }])}::jsonb,
            ${await actorIdOf()}, now(), now())
  `);
  await client.db.execute(sql`
    INSERT INTO label_apply_records (id, label_print_id, row_index, package_id, product_raw, qty, applied_by, created_date, last_update_date)
    VALUES (${randomUUID()}, ${inlineId}, 0, ${fx.packageIds[1]}, 'RAW-PRODUCT', 500, ${await actorIdOf()}, now(), now())
  `);
  // A later batch run on package[0] must not hide the inline row.
  await insertPrint(fx.orderId, fx.ruleId, fx.packageIds[0]!, "RAW-BATCH-1");

  const labels = await listPrintedLabels(client.db, fx.orderId);
  const raws = labels.map((l) => l.raw).sort();
  assert.deepEqual(raws, ["RAW-BATCH-1", "RAW-INLINE-1"]);
  assert.equal(labels.find((l) => l.raw === "RAW-INLINE-1")!.applied, true);
});
