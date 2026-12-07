// Template verify engine (spec 2026-12-04-label-verify-template-decode):
// internal rules verify by template parse + payload-row qty equality;
// external rules verify per package against a qty budget; rules without
// verify settings keep the legacy raw-exact-match branch. Needs Postgres
// (TEST_DATABASE_URL) like the other engine tests.

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet } from "./query.js";
import { allocateAll } from "./allocate.js";
import { finishLabeling, finishPickingOrder, scanPickingItem } from "./picking.js";
import { labelingApplyGate, listExternalVerifyTargets, verifyLabelApply } from "./labelApply.js";
import {
  _setFlowStepsDisabledForTests,
  _setFlowStepsEnabledForTests,
  _setPickingShelfScanForTests,
} from "../config.js";

before(() => _setPickingShelfScanForTests("off"));

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

async function reset(): Promise<void> {
  await reseed(client);
  // Label-check ON: 貼標 finish is confirm-only — the template pairing runs
  // through verifyLabelApply directly (stage-agnostic engine).
  _setFlowStepsDisabledForTests(["label-printing"]);
  _setFlowStepsEnabledForTests(["label-check"]);
  await client.db.execute(sql`DELETE FROM label_print_rules`);
}

beforeEach(async () => {
  await reset();
});

const ORDER_NO = "SO-DEMO-0001";
const PART = "RK73H1JTTD1002F";
const PART_QTY = 1000;

async function actorIdOf(username = "operator"): Promise<string> {
  return (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = ${username}`))!.id;
}

async function orderIdOf(orderNo: string): Promise<string> {
  return (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM picking_orders WHERE order_no = ${orderNo}`))!.id;
}

async function pickingItemIdOf(orderId: string, partNo: string): Promise<string> {
  return (await queryGet<{ id: string }>(
    client.db,
    sql`SELECT pi.id FROM picking_items pi WHERE pi.picking_order_id = ${orderId} AND pi.part_no = ${partNo}`
  ))!.id;
}

async function allocationIdOf(pickingItemId: string): Promise<string> {
  return (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM allocations WHERE picking_item_id = ${pickingItemId}`))!.id;
}

async function labelVerifiedOf(packageId: string): Promise<boolean> {
  return (await queryGet<{ labelVerified: boolean }>(
    client.db,
    sql`SELECT label_verified AS "labelVerified" FROM picking_packages WHERE id = ${packageId}`
  ))!.labelVerified;
}

async function labelCheckPendingOf(orderId: string): Promise<boolean> {
  return (await queryGet<{ labelCheckPending: boolean }>(
    client.db,
    sql`SELECT label_check_pending AS "labelCheckPending" FROM picking_orders WHERE id = ${orderId}`
  ))!.labelCheckPending;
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

async function structuredBody(err: HTTPException): Promise<Record<string, any>> {
  return (await err.getResponse().json()) as Record<string, any>;
}

interface RuleOpts {
  source?: "internal" | "external";
  fields?: { key: string; role?: string }[];
  template?: string;
}

async function insertRule(orderNoGlob: string, opts: RuleOpts = {}): Promise<string> {
  const id = randomUUID();
  const fields = opts.fields ?? [{ key: "part_no" }, { key: "qty" }];
  const template = opts.template ?? "P:[part_no];Q:[qty]";
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source, verify_config)
    VALUES
      (${id}, ${`rule-${id}`}, 'item',
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: orderNoGlob }] })}::jsonb,
       ${`tpl-${id}`}, 100, true, ${opts.source ?? "internal"},
       ${JSON.stringify({ fields, template, codeField: "qty", codeType: "qr" })}::jsonb)
  `);
  return id;
}

/** The seeded pending order through picking finish (confirm-only 貼標 with
 *  the label-check step on). */
async function finishedOrder(): Promise<{ orderId: string; actorId: string; packageIds: string[] }> {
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
  return { orderId, actorId, packageIds };
}

async function insertPrint(orderId: string, ruleId: string, packageId: string, raw: string): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO label_prints (id, picking_order_id, rule_id, label_type, print_template_id, expected_label_count, payload, printed_by, created_date, last_update_date)
    VALUES (${randomUUID()}, ${orderId}, ${ruleId}, 'item', 'tpl-x', 1,
            ${JSON.stringify([{ packageId, shippingBoxId: null, params: { barcodeValue: raw, qty: PART_QTY } }])}::jsonb,
            ${await actorIdOf()}, now(), now())
  `);
}

test("internal rule: template parse applies the payload row and verifies the package", async () => {
  const ruleId = await insertRule("SO-DEMO-*", { template: "P:[part_no];Q:[qty]" });
  const fx = await finishedOrder();
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0]!, "RAW-INNER-1");
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  // The scanned label content is NOT the registered raw — the template
  // selects the package by part identity and the row by un-applied order.
  const result = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:${PART_QTY}`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(result.packageVerified, true);
  assert.equal(result.parsed?.part_no, PART);
  assert.equal(result.compared?.find((f) => f.field === "qty")?.status, "match");

  // The apply record keeps the payload linkage; label_verified flipped.
  const linkage = await queryGet<{ labelPrintId: string | null; qty: number | null }>(
    client.db,
    sql`SELECT label_print_id AS "labelPrintId", qty FROM label_apply_records
        WHERE package_id = ${fx.packageIds[0]!}`
  );
  assert.ok(linkage?.labelPrintId);
  assert.equal(linkage!.qty, PART_QTY);
  assert.equal(await labelVerifiedOf(fx.packageIds[0]!), true);
  // The last pairing clears the check task (pack unlocks).
  assert.equal(await labelCheckPendingOf(fx.orderId), false);
  assert.equal(await labelingApplyGate(client.db, fx.orderId), 0);
});

test("internal rule: qty is a hard compare against the payload row's qty", async () => {
  const ruleId = await insertRule("SO-DEMO-*", { template: "P:[part_no];Q:[qty]" });
  const fx = await finishedOrder();
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0]!, "RAW-INNER-1");
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  const err = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: `P:${PART};Q:999`,
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(err.status, 409);
  const body = await structuredBody(err);
  assert.equal(body.error, "label_verify_mismatch");
  const qty = body.fields.find((f: any) => f.field === "qty");
  assert.equal(qty.labelValue, "999");
  assert.equal(qty.expected, String(PART_QTY));
});

test("internal rule: an unrecognizable part rejects with the identity diff", async () => {
  const ruleId = await insertRule("SO-DEMO-*", { template: "P:[part_no];Q:[qty]" });
  const fx = await finishedOrder();
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0]!, "RAW-INNER-1");
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  const err = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: "P:RK73H1JTTD9999X;Q:1000",
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(err.status, 409);
  const body = await structuredBody(err);
  assert.equal(body.error, "label_verify_mismatch");
  assert.equal(body.fields[0]!.expected, null);
});

test("internal rule: batch fields compare only when both sides carry a value", async () => {
  const fields = [{ key: "part_no" }, { key: "qty" }, { key: "date_code" }];
  const ruleId = await insertRule("SO-DEMO-*", { fields, template: "P:[part_no];Q:[qty];DC:[date_code(yyww)]" });
  const fx = await finishedOrder();
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0]!, "RAW-INNER-1");
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  // Package carries canonical YYWW 2550; a matching label passes.
  await client.db.execute(sql`UPDATE picking_packages SET date_code = '2550' WHERE id = ${fx.packageIds[0]!}`);
  const ok = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:${PART_QTY};DC:2550`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(ok.packageVerified, true);

  // A different week rejects with the date diff (a second package carries
  // the scan — reset the verification state first).
  await client.db.execute(sql`DELETE FROM label_apply_records WHERE package_id = ${fx.packageIds[0]!}`);
  await client.db.execute(sql`UPDATE picking_packages SET label_verified = false WHERE id = ${fx.packageIds[0]!}`);
  await client.db.execute(sql`UPDATE picking_packages SET date_code = '2550' WHERE id = ${fx.packageIds[0]!}`);
  const err = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: `P:${PART};Q:${PART_QTY};DC:2549`,
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(err.status, 409);
  const body = await structuredBody(err);
  assert.equal(body.error, "label_verify_mismatch");
  assert.equal(body.fields[0]!.field, "date_code");

  // A label without the date code never blocks (both-sides rule).
  await client.db.execute(sql`DELETE FROM label_apply_records WHERE package_id = ${fx.packageIds[0]!}`);
  await client.db.execute(sql`UPDATE picking_packages SET label_verified = false WHERE id = ${fx.packageIds[0]!}`);
  const withoutDate = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:${PART_QTY};DC:2550`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(withoutDate.packageVerified, true);
});

test("external rule: qty-budget pairing, several labels per package, symmetric gate", async () => {
  await insertRule("SO-DEMO-*", { source: "external", template: "P:[part_no];Q:[qty]" });
  const fx = await finishedOrder();
  // No print rows — 貼標 finish queues the check task anyway (external
  // targets are pairing work), and the budget totals gate pack.
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });
  assert.equal(await labelCheckPendingOf(fx.orderId), true);
  assert.ok((await labelingApplyGate(client.db, fx.orderId)) > 0);

  const targets = await listExternalVerifyTargets(client.db, fx.orderId);
  assert.ok(targets);
  assert.equal(targets.targets.length, 3);
  const partTarget = targets.targets.find((t) => t.partNo === PART)!;
  assert.equal(partTarget.qty, PART_QTY);
  assert.equal(partTarget.remaining, PART_QTY);

  // Over-budget label rejects with the remaining budget as expected.
  const over = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: `P:${PART};Q:${PART_QTY + 1}`,
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(over.status, 409);
  const overBody = await structuredBody(over);
  assert.equal(overBody.error, "label_verify_mismatch");
  assert.equal(overBody.fields.find((f: any) => f.field === "qty").expected, String(PART_QTY));

  // Two labels accumulate to the package qty, then the package verifies.
  const first = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:${PART_QTY - 400}`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(first.packageVerified, false);
  assert.equal(await labelVerifiedOf(fx.packageIds[0]!), false);
  const second = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:400`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(second.packageVerified, true);
  assert.equal(await labelVerifiedOf(fx.packageIds[0]!), true);

  // The fully-consumed package refuses a third label…
  const done = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: `P:${PART};Q:100`,
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(done.status, 409);
  assert.equal((done as HTTPException).message, "label_already_applied");

  // …and the other two packages still hold the pack gate.
  assert.ok((await labelingApplyGate(client.db, fx.orderId)) > 0);
  const after = await listExternalVerifyTargets(client.db, fx.orderId);
  assert.equal(after!.targets.find((t) => t.partNo === PART)!.remaining, 0);
  assert.equal(after!.targets.reduce((s, t) => s + t.remaining, 0), 800);
});

test("external rule: reel-identity dedup blocks a re-scan of the same label (2026-12 KOA fix)", async () => {
  await insertRule("SO-DEMO-*", {
    source: "external",
    fields: [{ key: "part_no" }, { key: "qty" }, { key: "lot_code" }, { key: "serial", role: "custom" }],
    template: "P:[part_no];Q:[qty];L:[lot_code];S:[serial]",
  });
  const fx = await finishedOrder();
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  // First apply of a fully-decodable label — credited against the budget.
  const first = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:400;L:1223;S:S1`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(first.applied, 1);

  // Same part+lot+serial+qty through a DIFFERENT raw (noise/case) → the
  // same physical label re-scanned → blocked before it double-credits.
  const dup = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: `P:${PART} ;Q:400;L:1223;S:s1`,
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(dup.status, 409);
  assert.equal((await structuredBody(dup)).error, "duplicate_label_apply");

  // Same reel scanned with a DIFFERENT qty = a different identity → allowed.
  const otherQty = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:100;L:1223;S:S1`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(otherQty.applied, 1);

  // A different serial on the same part/lot = a different label → allowed.
  const otherSerial = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:100;L:1223;S:S2`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(otherSerial.applied, 1);
});

test("external rule: no serial in the template → the brand QR decode fills the identity (fallback), legacy labels stay unblocked", async () => {
  // KOA-shaped colon label; the serial segment is a custom junk field (no
  // /serial/i key) so the identity needs the brand QR decode to fill it.
  await insertRule("SO-DEMO-*", {
    source: "external",
    fields: [
      { key: "part_no" }, { key: "qty" }, { key: "lot_code" },
      { key: "s", role: "custom" }, { key: "n", role: "custom" },
    ],
    template: ":[part_no]::[qty]:X:[lot_code]:[s]:[n]",
  });
  const fx = await finishedOrder();
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  const first = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: ":RK73H1JTTD1002F::42:X:1223:S606:KOA+RK73H1JTTD1002F",
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(first.applied, 1);

  // Same identity through a different raw (different tail) → the decode
  // fallback supplies the same serial → duplicate.
  const dup = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: ":RK73H1JTTD1002F::42:X:1223:S606:KOA+RK73H1JTTD1002F R2",
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(dup.status, 409);
  assert.equal((await structuredBody(dup)).error, "duplicate_label_apply");

  // A label the decode CANNOT fill (no brand template) keeps the legacy
  // behavior: no dedup without a full identity.
  await insertRule("SO-DEMO-0002-*", {
    source: "external",
    fields: [{ key: "part_no" }, { key: "qty" }],
    template: "P:[part_no];Q:[qty]",
  });
  const orderId2 = await orderIdOf("SO-DEMO-0002");
  const actor2 = await actorIdOf();
  await finishPickingOrder(client.db, { pickingOrderId: orderId2, actorId: actor2 });
  await finishLabeling(client.db, { pickingOrderId: orderId2, actorId: actor2 });
  const itemId2 = await pickingItemIdOf(orderId2, "RK73H1JTTD2202F");
  const pkg2 = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM picking_packages WHERE picking_item_id = ${itemId2} LIMIT 1`
  );
  const raw2 = `P:RK73H1JTTD2202F;Q:100`;
  const a1 = await verifyLabelApply(client.db, { orderId: orderId2, raw: raw2, productRaw: null, actorId: actor2 });
  assert.equal(a1.applied, 1);
  const a2 = await verifyLabelApply(client.db, { orderId: orderId2, raw: raw2, productRaw: null, actorId: actor2 });
  assert.equal(a2.applied, 1);
  assert.ok(pkg2);
});

test("derive rule: the template derives from print_params at resolve time (spec 2026-12-06)", async () => {
  const ruleId = randomUUID();
  // The mapping's qrcode1 expression is the forward direction; the verify
  // template derives from it (untransformed [date_code] → yyww).
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source,
       print_params, verify_config)
    VALUES
      (${ruleId}, ${`rule-${ruleId}`}, 'item',
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-DEMO-*" }] })}::jsonb,
       ${`tpl-${ruleId}`}, 100, true, 'internal',
       ${JSON.stringify({ qrcode1: "P:[part_no];Q:[qty];DC:[date_code]", qty: "[qty]" })}::jsonb,
       ${JSON.stringify({ source: "derive", qrParam: "qrcode1", codeType: "qr" })}::jsonb)
  `);
  const fx = await finishedOrder();
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0]!, "P:640385-8;Q:2000;DC:2550");
  // Batch compares are both-sides: anchor the package's date code.
  await client.db.execute(sql`UPDATE picking_packages SET date_code = '2550' WHERE id = ${fx.packageIds[0]!}`);
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  // The scanned content parses through the DERIVED template; the payload
  // row is read via the designated param, not the longest-string heuristic.
  const result = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: `P:${PART};Q:${PART_QTY};DC:2550`,
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(result.packageVerified, true);
  assert.equal(result.parsed?.part_no, PART);
  assert.equal(result.parsed?.date_code, "2550");
  assert.equal(await labelVerifiedOf(fx.packageIds[0]!), true);
  assert.equal(await labelingApplyGate(client.db, fx.orderId), 0);
});

test("derive rule: mapping edited to a non-derivable expression degrades to the legacy raw match", async () => {
  const ruleId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source,
       print_params, verify_config)
    VALUES
      (${ruleId}, ${`rule-${ruleId}`}, 'item',
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-DEMO-*" }] })}::jsonb,
       ${`tpl-${ruleId}`}, 100, true, 'internal',
       ${JSON.stringify({ qrcode1: "[pipejoin('#',part_no,qty)]" })}::jsonb,
       ${JSON.stringify({ source: "derive", qrParam: "qrcode1" })}::jsonb)
  `);
  const fx = await finishedOrder();
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0]!, "RAW-INNER-1");
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  // pipejoin is not derivable → resolveVerifyRule returns null → the legacy
  // branch pairs by raw equality (degrade, never block).
  const applied = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: "RAW-INNER-1",
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(applied.packageVerified, true);
  assert.equal(applied.parsed, undefined);
});

test("fallback: a rule without verify settings keeps the raw exact-match branch", async () => {
  const ruleId = await insertRule("SO-DEMO-*", { template: "P:[part_no];Q:[qty]" });
  // Remove the verify settings → legacy raw-match pairing.
  await client.db.execute(sql`UPDATE label_print_rules SET verify_config = NULL WHERE id = ${ruleId}`);
  const fx = await finishedOrder();
  await insertPrint(fx.orderId, ruleId, fx.packageIds[0]!, "RAW-INNER-1");
  await finishLabeling(client.db, { pickingOrderId: fx.orderId, actorId: fx.actorId });

  const applied = await verifyLabelApply(client.db, {
    orderId: fx.orderId,
    raw: "RAW-INNER-1",
    productRaw: null,
    actorId: fx.actorId,
  });
  assert.equal(applied.packageVerified, true);
  assert.equal(applied.parsed, undefined);
  assert.equal(applied.compared, undefined);

  // A template-looking raw that is not registered still 409s the legacy way.
  await insertPrint(fx.orderId, ruleId, fx.packageIds[1]!, "RAW-INNER-2");
  const err = await catchHttp(
    verifyLabelApply(client.db, {
      orderId: fx.orderId,
      raw: `P:${PART};Q:${PART_QTY}`,
      productRaw: null,
      actorId: fx.actorId,
    })
  );
  assert.equal(err.status, 409);
  assert.equal(err.message, "label_not_printed");
});
