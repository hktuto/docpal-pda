import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet } from "./query.js";
import { allocateAll } from "./allocate.js";
import {
  addAllUnboxedToShippingBox,
  createShippingBox,
  finishLabeling,
  finishLabelPrinting,
  finishPickingOrder,
  getPickingOrderDetail,
  listLabelingOrders,
  overridePickingOrderStatus,
  scanPickingItem,
} from "./picking.js";
import { listPackOrders } from "./pack.js";
import { verifyLabelApply } from "./labelApply.js";
import { _setFlowStepsDisabledForTests, _setLabelingApplyModeForTests, type FlowStep } from "../config.js";
import type { RuleConditions } from "../routes/admin/crud.js";
import type { UserScopeEntry } from "./user-scope.js";
import { _setPickingShelfScanForTests } from "../config.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));


let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

async function reset(disabled: FlowStep[] = []): Promise<void> {
  await reseed(client);
  _setFlowStepsDisabledForTests(disabled);
}

beforeEach(async () => {
  await reset();
  // resetAndReseed does not truncate label_print_rules — clear between tests.
  await client.db.execute(sql`DELETE FROM label_print_rules`);
  _setLabelingApplyModeForTests("labeling");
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

async function catchHttp(p: Promise<unknown>): Promise<HTTPException> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof HTTPException, `expected HTTPException, got ${err}`);
    return err;
  }
  assert.fail("expected HTTPException");
}

async function insertRule(opts: {
  name: string;
  labelType: "carton" | "item_box" | "item";
  orderNoGlob?: string;
  active?: boolean;
  labelSource?: "internal" | "external";
  verifyConfig?: unknown;
}): Promise<string> {
  const id = randomUUID();
  const conditions: RuleConditions = {
    combinator: "and",
    conditions: [{ field: "order_no", operator: "match", value: opts.orderNoGlob ?? `${ORDER_NO}*` } as never],
  };
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source, verify_config)
    VALUES
      (${id}, ${opts.name}, ${opts.labelType}, ${JSON.stringify(conditions)}::jsonb,
       ${`tpl-${opts.name}`}, 100, ${opts.active ?? true}, ${opts.labelSource ?? "internal"},
       ${opts.verifyConfig ? sql`${JSON.stringify(opts.verifyConfig)}::jsonb` : sql`NULL`})
  `);
  return id;
}

interface LabelingState {
  status: string;
  labelPrintingPending: boolean;
  labelPrintingDoneAt: Date | null;
  labelingPending: boolean;
  labelingDoneAt: Date | null;
  labelingDoneBy: string | null;
}

async function labelingStateOf(orderId: string): Promise<LabelingState> {
  const row = await queryGet<LabelingState>(
    client.db,
    sql`SELECT status,
               label_printing_pending AS "labelPrintingPending",
               label_printing_done_at AS "labelPrintingDoneAt",
               labeling_pending AS "labelingPending",
               labeling_done_at AS "labelingDoneAt", labeling_done_by AS "labelingDoneBy"
        FROM picking_orders WHERE id = ${orderId}`
  );
  return row!;
}

async function packQueueIds(): Promise<string[]> {
  const { rows } = await listPackOrders(client.db);
  return rows.map((r) => r.id);
}

/** The seeded pending order driven through pack: allocate → scan all three
 *  items in full → box all (box left OPEN). Returns before the explicit
 *  finish so tests can finish under different configs. */
async function packedOrder(): Promise<{ orderId: string; actorId: string }> {
  const actorId = await actorIdOf();
  await allocateAll(client.db);
  const orderId = await orderIdOf(ORDER_NO);
  const item1 = await pickingItemIdOf(orderId, "RK73H1JTTD1002F"); // qty 1000
  const item2 = await pickingItemIdOf(orderId, "RK73H1JTTD2202F"); // qty 500
  const item3 = await pickingItemIdOf(orderId, "RK73B1JTTD181G"); // qty 300
  await scanPickingItem(client.db, item1, { actorId, allocationId: await allocationIdOf(item1), qty: 1000 });
  await scanPickingItem(client.db, item2, { actorId, allocationId: await allocationIdOf(item2), qty: 500 });
  await scanPickingItem(client.db, item3, { actorId, allocationId: await allocationIdOf(item3), qty: 300 });
  return { orderId, actorId };
}

test("finish with a matching internal rule: label-printing queue first, then labeling; pack-ready only when both stages clear", async () => {
  const ruleId = await insertRule({ name: "carton", labelType: "carton" });
  const { orderId, actorId } = await packedOrder();

  const result = await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  // internal rule (default label_source) + label-printing step on (default) →
  // the printing queue comes first (spec 2026-11-02-label-printing-step-design.md)
  assert.deepEqual(result, { id: orderId, status: "picking_finished", labelPrintingPending: true, labelingPending: false });

  let state = await labelingStateOf(orderId);
  assert.equal(state.labelPrintingPending, true);
  assert.equal(state.labelingPending, false);
  assert.equal(state.labelingDoneAt, null);
  assert.equal(state.labelingDoneBy, null);
  assert.ok(!(await packQueueIds()).includes(orderId)); // label-pending → not pack-ready

  const printLog = await queryGet<{ fromState: string; toState: string; metadata: { ruleIds?: string[] } }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", metadata
        FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND to_state = 'label_printing_pending'`
  );
  assert.equal(printLog!.fromState, "picking_finished");
  assert.deepEqual(printLog!.metadata.ruleIds, [ruleId]);

  // printing finish hands the order to the labeling queue (the finish-time
  // internal-match snapshot guarantees entry, live rules re-resolved for ids)
  const printed = await finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId });
  assert.deepEqual(printed, { id: orderId, status: "picking_finished", labelPrintingPending: false, labelingPending: true });

  state = await labelingStateOf(orderId);
  assert.equal(state.labelPrintingPending, false);
  assert.ok(state.labelPrintingDoneAt);
  assert.equal(state.labelingPending, true);
  assert.ok(!(await packQueueIds()).includes(orderId)); // still label-pending

  const labelLog = await queryGet<{ fromState: string; toState: string; metadata: { ruleIds?: string[] } }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", metadata
        FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND to_state = 'labeling_pending'`
  );
  assert.equal(labelLog!.fromState, "label_printing_done");
  assert.deepEqual(labelLog!.metadata.ruleIds, [ruleId]);

  // after labeling finish the order is pack-ready (nothing spawns at finish —
  // the pack queue derives readiness from the label flags)

  const detail = await getPickingOrderDetail(client.db, orderId);
  assert.equal(detail.labelPrintingPending, false);
  assert.equal(detail.labelingPending, true);
  assert.equal(detail.labelingDoneAt, null);
  assert.equal(detail.labelingDoneBy, null);
  assert.equal(detail.labelingDoneByName, null);
});

test("finish with no matching rule: flags false, order is pack-ready immediately", async () => {
  const { orderId, actorId } = await packedOrder();
  const result = await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  assert.deepEqual(result, { id: orderId, status: "picking_finished", labelPrintingPending: false, labelingPending: false });
  assert.equal((await labelingStateOf(orderId)).labelingPending, false);
  assert.ok((await packQueueIds()).includes(orderId));
});

test("finish with the label stages disabled: rule matches but the flags stay false", async () => {
  await insertRule({ name: "carton", labelType: "carton" });
  const { orderId, actorId, boxId } = await packedOrder();
  _setFlowStepsDisabledForTests(["label-printing", "labeling"]);
  const result = await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  assert.equal(result.labelPrintingPending, false);
  assert.equal(result.labelingPending, false);
  const state = await labelingStateOf(orderId);
  assert.equal(state.labelPrintingPending, false);
  assert.equal(state.labelingPending, false);
  assert.ok((await packQueueIds()).includes(orderId));
});

test("finishLabeling: happy path stamps done at/by and makes the order pack-ready", async () => {
  await insertRule({ name: "carton", labelType: "carton" });
  const { orderId, actorId } = await packedOrder();
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  assert.equal((await labelingStateOf(orderId)).labelPrintingPending, true);
  assert.ok(!(await packQueueIds()).includes(orderId));

  // through the printing stage into labeling
  const printed = await finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId });
  assert.equal(printed.labelingPending, true);
  assert.ok(!(await packQueueIds()).includes(orderId));

  const result = await finishLabeling(client.db, { pickingOrderId: orderId, actorId });
  assert.deepEqual(result, { id: orderId, status: "picking_finished", labelingPending: false, labelCheckPending: false });

  const state = await labelingStateOf(orderId);
  assert.equal(state.labelingPending, false);
  assert.ok(state.labelingDoneAt);
  assert.equal(state.labelingDoneBy, actorId);
  assert.ok((await packQueueIds()).includes(orderId));

  const detail = await getPickingOrderDetail(client.db, orderId);
  assert.equal(detail.labelingPending, false);
  assert.equal(detail.labelingDoneByName, "Demo Operator");

  const log = await queryGet<{ fromState: string; toState: string; actorId: string | null }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", actor_id AS "actorId"
        FROM transaction_logs WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND to_state = 'labeling_done'`
  );
  assert.deepEqual(log, { fromState: "labeling_pending", toState: "labeling_done", actorId });

  // idempotent-friendly: a second call 409s
  const again = await catchHttp(finishLabeling(client.db, { pickingOrderId: orderId, actorId }));
  assert.equal(again.status, 409);
  assert.equal(again.message, "labeling_not_pending");
});

test("finishLabelPrinting: 404 unknown order, 409 when not printing-pending", async () => {
  const actorId = await actorIdOf();
  const notFound = await catchHttp(finishLabelPrinting(client.db, { pickingOrderId: randomUUID(), actorId }));
  assert.equal(notFound.status, 404);
  assert.equal(notFound.message, "picking_order_not_found");

  // finished without any rule → never entered label printing
  const { orderId } = await packedOrder();
  _setFlowStepsDisabledForTests([]);
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const notPending = await catchHttp(finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId }));
  assert.equal(notPending.status, 409);
  assert.equal(notPending.message, "label_printing_not_pending");
});

test("finishLabeling: 404 unknown order, 409 when not labeling-pending", async () => {
  const actorId = await actorIdOf();
  const notFound = await catchHttp(finishLabeling(client.db, { pickingOrderId: randomUUID(), actorId }));
  assert.equal(notFound.status, 404);
  assert.equal(notFound.message, "picking_order_not_found");

  // finished without any rule → never entered labeling
  const { orderId } = await packedOrder();
  _setFlowStepsDisabledForTests([]);
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const notPending = await catchHttp(finishLabeling(client.db, { pickingOrderId: orderId, actorId }));
  assert.equal(notPending.status, 409);
  assert.equal(notPending.message, "labeling_not_pending");
});

/** Hand-built cross-order box: two picking_finished orders, both labeling-
 *  pending, sharing one open box. */
async function crossOrderBox(): Promise<{ orderA: string; orderB: string; boxId: string; actorId: string }> {
  const actorId = await actorIdOf();
  const orderA = randomUUID();
  const orderB = randomUUID();
  const boxId = "BOX-S-LABEL-X1";
  await client.db.execute(sql`INSERT INTO picking_orders (id, order_no, status, labeling_pending, created_date, last_update_date)
      VALUES (${orderA}, 'SO-LABEL-A', 'picking_finished', true, now(), now()),
             (${orderB}, 'SO-LABEL-B', 'picking_finished', true, now(), now())`);
  await client.db.execute(sql`INSERT INTO shipping_boxes (id, picking_order_id, created_date, last_update_date)
      VALUES (${boxId}, ${orderA}, now(), now())`);
  for (const [orderId, itemId, pkgId] of [
    [orderA, randomUUID(), randomUUID()],
    [orderB, randomUUID(), randomUUID()],
  ] as const) {
    await client.db.execute(sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, line_id, line_number, shipment_number, created_date, last_update_date)
        VALUES (${itemId}, ${orderId}, 'RK73H1JTTD1002F', 10, 10, 9301, 1, 1, now(), now())`);
    await client.db.execute(sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, shipping_box_id, created_date, last_update_date)
        VALUES (${pkgId}, ${itemId}, (SELECT part_no FROM picking_items WHERE id = ${itemId}), ${orderId}, 'inventory_lot', 'label-src', 10, ${boxId}, now(), now())`);
  }
  return { orderA, orderB, boxId, actorId };
}

test("cross-order box: pack queue is per-order — each order enters when its own labels clear", async () => {
  const { orderA, orderB, actorId } = await crossOrderBox();

  // pack readiness is ORDER-scoped (pack-at-verify): the shared box does not
  // couple the orders — each enters the pack queue once ITS label stages clear.
  let queue = await packQueueIds();
  assert.ok(!queue.includes(orderA) && !queue.includes(orderB));

  await finishLabeling(client.db, { pickingOrderId: orderA, actorId });
  queue = await packQueueIds();
  assert.ok(queue.includes(orderA) && !queue.includes(orderB)); // orderB still pending

  await finishLabeling(client.db, { pickingOrderId: orderB, actorId });
  queue = await packQueueIds();
  assert.ok(queue.includes(orderA) && queue.includes(orderB));
});

test("admin status override clears the label-stage flags (keeps done at/by)", async () => {
  await insertRule({ name: "carton", labelType: "carton" });
  const { orderId, actorId } = await packedOrder();
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const pending = await labelingStateOf(orderId);
  assert.equal(pending.labelPrintingPending, true);
  assert.equal(pending.labelingPending, false);

  const adminId = await actorIdOf("admin");
  await overridePickingOrderStatus(client.db, { orderId, status: "shipped", actorId: adminId });
  const state = await labelingStateOf(orderId);
  assert.equal(state.status, "shipped");
  assert.equal(state.labelPrintingPending, false);
  assert.equal(state.labelingPending, false);
  assert.equal(state.labelingDoneAt, null); // untouched
});

test("listLabelingOrders: only pending rows, shape, live matches, search, paging", async () => {
  const ruleId = await insertRule({ name: "carton", labelType: "carton" });
  const itemRuleId = await insertRule({ name: "item", labelType: "item" });
  const { orderId, actorId } = await packedOrder();
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });

  // the finish enters the PRINTING queue first — no labeling rows yet
  assert.equal((await listLabelingOrders(client.db, {})).total, 0);

  // printing finish moves it into the labeling queue
  await finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId });

  const { rows, total } = await listLabelingOrders(client.db, {});
  assert.equal(total, 1);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, orderId);
  assert.equal(row.orderNo, ORDER_NO);
  assert.equal(row.itemCount, 3);
  assert.equal(row.totalQty, 1800);
  assert.ok(row.lastUpdateDate);
  assert.deepEqual(
    row.labelMatches.map((m) => m.ruleId).sort(),
    [ruleId, itemRuleId].sort()
  );

  // search hits order_no / misses unknown text
  assert.equal((await listLabelingOrders(client.db, { search: "SO-DEMO" })).total, 1);
  assert.equal((await listLabelingOrders(client.db, { search: "NOPE" })).total, 0);
  // paging: offset past the only row returns no rows (total comes from the
  // returned rows' COUNT(*) OVER(), same convention as listPickingOrders)
  const paged = await listLabelingOrders(client.db, { limit: 50, offset: 1 });
  assert.equal(paged.rows.length, 0);
  assert.equal((await listLabelingOrders(client.db, { limit: 50, offset: 0 })).total, 1);

  // finishing labeling drops the row
  await finishLabeling(client.db, { pickingOrderId: orderId, actorId });
  assert.equal((await listLabelingOrders(client.db, {})).total, 0);
});

test("listLabelingOrders: invoice orders respect the caller's sub-inventory scope", async () => {
  // hand-built invoice order in the seeded order's org/sub-inventory partition
  const seed = await queryGet<{ orgId: number | null; subInventoryCode: string | null }>(
    client.db,
    sql`SELECT org_id AS "orgId", sub_inventory_code AS "subInventoryCode" FROM picking_orders WHERE order_no = ${ORDER_NO}`
  );
  assert.ok(seed!.orgId !== null && seed!.subInventoryCode !== null);
  const orderId = randomUUID();
  await client.db.execute(sql`INSERT INTO picking_orders
      (id, order_no, status, labeling_pending, picking_order_type, org_id, sub_inventory_code, created_date, last_update_date)
      VALUES (${orderId}, 'SO-LABEL-SCOPED', 'picking_finished', true, 'invoice', ${seed!.orgId}, ${seed!.subInventoryCode}, now(), now())`);

  const inScope: UserScopeEntry[] = [{ orgId: seed!.orgId!, code: seed!.subInventoryCode! }];
  const outScope: UserScopeEntry[] = [{ orgId: 999, code: "NOWHERE" }];
  assert.equal((await listLabelingOrders(client.db, { scope: inScope })).total, 1);
  assert.equal((await listLabelingOrders(client.db, { scope: outScope })).total, 0);
  assert.equal((await listLabelingOrders(client.db, { scope: null })).total, 1); // unrestricted
});

// ---------------------------------------------------------------------------
// Inline apply mode finish gate (owner decision 2026-12-17 — explicit
// verify step): printed labels that were never verify-scanned block
// finishLabelPrinting (409 inline_verify_incomplete); the verify scan
// (verifyLabelApply, the same engine as the labeling stage) unblocks it.
// ---------------------------------------------------------------------------

test("inline apply mode: finishLabelPrinting blocks unverified printed labels, the verify scan unblocks", async () => {
  _setLabelingApplyModeForTests("inline");
  const ruleId = await insertRule({ name: "item", labelType: "item" });
  const { orderId, actorId } = await packedOrder();
  const finished = await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  assert.equal(finished.labelPrintingPending, true);

  // An inline print (print-only — no apply record, per the 2026-12-17 rule).
  const packageId = (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_packages WHERE picking_order_id = ${orderId} ORDER BY created_date, id LIMIT 1`
  ))!.id;
  await client.db.execute(sql`
    INSERT INTO label_prints (id, picking_order_id, rule_id, label_type, print_template_id, print_mode, expected_label_count, payload, printed_by, created_date, last_update_date)
    VALUES (${randomUUID()}, ${orderId}, ${ruleId}, 'item', 'tpl-inline', 'inline', 1,
            ${JSON.stringify([{ packageId, shippingBoxId: null, params: { barcodeValue: "RAW-INLINE-1", serialNo: "S-1", qty: 500 } }])}::jsonb,
            ${actorId}, now(), now())
  `);

  const blocked = await catchHttp(finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId }));
  assert.equal(blocked.status, 409);
  assert.equal(blocked.message, "inline_verify_incomplete");

  // The operator scans the pasted label → apply record + package verified.
  const applied = await verifyLabelApply(client.db, {
    orderId, raw: "RAW-INLINE-1", productRaw: null, actorId,
  });
  assert.equal(applied.packageVerified, true);

  // Now the finish goes through. Inline skip (owner decision 2026-12-17):
  // no external verify targets → the order skips the labeling queue and
  // goes straight to the derived pack queue.
  const done = await finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId });
  assert.deepEqual(done, { id: orderId, status: "picking_finished", labelPrintingPending: false, labelingPending: false });
  const state = await labelingStateOf(orderId);
  assert.equal(state.labelingPending, false);
  // the skip is audited as a labeling_done transition (from print finish)
  const skipLog = await queryGet<{ fromState: string; toState: string }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState" FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND to_state = 'labeling_done'`
  );
  assert.equal(skipLog!.fromState, "label_printing_done");
  // not in the labeling queue, already pack-ready
  const labelingRows = (await listLabelingOrders(client.db, { scope: null })).rows;
  assert.ok(!labelingRows.some((r) => r.id === orderId));
  assert.ok((await packQueueIds()).includes(orderId));
});

test("inline apply mode: finish is NOT blocked when nothing was printed yet", async () => {
  _setLabelingApplyModeForTests("inline");
  await insertRule({ name: "carton", labelType: "carton" });
  const { orderId, actorId } = await packedOrder();
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const done = await finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId });
  assert.equal(done.labelPrintingPending, false);
  // inline skip (no external targets — carton rules never resolve as verify
  // rules): the finish-time labeling_pending entry is cleared again
  assert.equal(done.labelingPending, false);
  assert.equal((await labelingStateOf(orderId)).labelingPending, false);
});

test("inline apply mode: an external verify rule keeps the order in the labeling queue (customer-label pairing left)", async () => {
  _setLabelingApplyModeForTests("inline");
  await insertRule({ name: "item", labelType: "item" });
  // One rule wins per labelType (match dedupe) — the external pairing rule
  // rides item_box so it coexists with the internal item print rule.
  await insertRule({
    name: "ext",
    labelType: "item_box",
    labelSource: "external",
    verifyConfig: { fields: [{ key: "part_no" }, { key: "qty" }], template: "P:[part_no];Q:[qty]", codeField: "qty", codeType: "qr" },
  });
  const { orderId, actorId } = await packedOrder();
  await finishPickingOrder(client.db, { pickingOrderId: orderId, actorId });
  const done = await finishLabelPrinting(client.db, { pickingOrderId: orderId, actorId });
  assert.deepEqual(done, { id: orderId, status: "picking_finished", labelPrintingPending: false, labelingPending: true });
  const state = await labelingStateOf(orderId);
  assert.equal(state.labelingPending, true);
  // no skip transition was logged; the order sits in the labeling queue
  const skipLog = await queryGet<{ toState: string }>(
    client.db,
    sql`SELECT to_state AS "toState" FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = ${orderId} AND to_state = 'labeling_done'`
  );
  assert.ok(!skipLog);
  assert.ok((await listLabelingOrders(client.db, { scope: null })).rows.some((r) => r.id === orderId));
});
