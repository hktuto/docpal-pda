import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet } from "./query.js";
import {
  validatePrintParams,
  renderExpression,
  parseMpq,
  buildMappedLabelPrintParams,
  summarizeMappedRule,
  type MappedPrintOverride,
} from "./labelPrintMapping.js";
import { printOrderLabel } from "./labelPrintParams.js";
import { getPickingOrderDetail } from "./picking.js";
import type { LabelPrintRuleMatch } from "./labelPrint.js";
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
// Expression engine (pure) — save-time validation (D7) and rendering.
// ---------------------------------------------------------------------------

test("validatePrintParams: catalog fields, transforms and literals pass", () => {
  assert.deepEqual(
    validatePrintParams({
      mpn: "[wcl_item_no]",
      qty: "[qty] PCS/箱",
      qrcode1: "[cus_item_no]#P#[lot_code]#[qty]",
      dateCode: "[date_code(slashDate)]",
      dlv: "[delivery_date(yymmdd)]",
      s1: "[seq(run)]",
      s2: "[seq(package_id)]",
      s3: "[seq(box_id)]",
      blank: "",
    }),
    { ok: true, errors: [] }
  );
});

test("validatePrintParams: unknown field / transform / seq scope / bad syntax fail with param names", () => {
  assert.deepEqual(validatePrintParams({ a: "[nope]" }), {
    ok: false,
    errors: ['a: unknown field "nope"'],
  });
  assert.ok(validatePrintParams({ a: "[qty(bogus)]" }).errors[0].includes('unknown transform "bogus"'));
  assert.ok(validatePrintParams({ a: "[seq]" }).errors[0].includes("needs a scope"));
  assert.ok(validatePrintParams({ a: "[seq(run,extra)]" }).errors[0].includes("takes no extra argument"));
  assert.ok(validatePrintParams({ a: "[unclosed" }).errors[0].includes("unclosed"));
  assert.deepEqual(validatePrintParams({ a: 5 }), { ok: false, errors: ["a: expression must be a string"] });
  assert.deepEqual(validatePrintParams(null), { ok: true, errors: [] });
  assert.deepEqual(validatePrintParams({}), { ok: true, errors: [] });
});

test("renderExpression: substitution, literals, transforms, seq counters, unknown field hard-fails", () => {
  const row = {
    values: {
      wcl_item_no: "WCL-A",
      qty: "28000",
      lot_code: "LOT-1",
      delivery_date: "2026-12-02",
      date_code: "2610",
      cus_item_no: "",
    },
  };
  assert.equal(renderExpression("[wcl_item_no]", row, () => "1"), "WCL-A");
  assert.equal(renderExpression("[qty] PCS/箱", row, () => "1"), "28000 PCS/箱");
  assert.equal(renderExpression("[cus_item_no]#P#[lot_code]#[qty]", row, () => "1"), "#P#LOT-1#28000");
  assert.equal(renderExpression("[delivery_date(yymmdd)]", row, () => "1"), "261202");
  // YYWW → slashDate (Monday of that ISO week; 2610 → 2026-03-02).
  assert.equal(renderExpression("[date_code(slashDate)]", row, () => "1"), "2026/03/02");
  assert.equal(renderExpression("x-[seq(run)]", row, () => "7"), "x-7");
  // D7: unknown field must hard-fail, never render blank.
  assert.throws(() => renderExpression("[nope]", row, () => "1"), (e: unknown) =>
    e instanceof HTTPException && e.message.includes("nope")
  );
});

test("renderExpression: Sunday convention renders the bare [date_code], transforms stay canonical", () => {
  const row = {
    values: { date_code: "2640", lot_code: "LOT-1" },
    exactDate: "2026-10-04", // Sunday of ISO week 40 — opens Sunday week 41
  };
  _setDateCodeWeekConventionForTests("sunday");
  try {
    assert.equal(renderExpression("[date_code]", row, () => "1"), "2641");
    assert.equal(renderExpression("[date_code]-[lot_code]", row, () => "1"), "2641-LOT-1");
  } finally {
    _setDateCodeWeekConventionForTests("iso");
  }
  // Back under ISO: unchanged. Transformed fields keep their canonical
  // Monday-anchor calendar semantics in both modes.
  assert.equal(renderExpression("[date_code]", row, () => "1"), "2640");
  _setDateCodeWeekConventionForTests("sunday");
  try {
    assert.equal(renderExpression("[date_code(slashDate)]", row, () => "1"), "2026/09/28");
    assert.equal(renderExpression("[date_code(yymmdd)]", row, () => "1"), "260928");
  } finally {
    _setDateCodeWeekConventionForTests("iso");
  }
});

test("parseMpq: K multiplier, plain digits, no match", () => {
  assert.equal(parseMpq("CHIP.RES 0603 MPQ=14K/BOX MOQ=28000"), 14000);
  assert.equal(parseMpq("MPQ=500"), 500);
  assert.equal(parseMpq("no mpq here"), null);
  assert.equal(parseMpq(null), null);
});

// ---------------------------------------------------------------------------
// Mapped rows against a real order (DB world mirroring the gd-rfdl-01 tests).
// ---------------------------------------------------------------------------

function mappedMatch(printParams: Record<string, string>, labelType = "item"): LabelPrintRuleMatch {
  return {
    ruleId: randomUUID(),
    name: "mapped-test",
    labelType,
    printTemplateId: "mapped-test-tpl",
    labelSource: "internal",
    printParams,
  };
}

async function moqWorld(orderNo: string, wcl: string, reelQtys: number[]): Promise<string> {
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES (${randomUUID()}, 'AMP-TEST-MAPPED', ${wcl}, 'TE', 28000, 'MPQ=14K/BOX MOQ=28000')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, ${orderNo}, 'picking_finished', 'allocated')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-MAPPED', ${reelQtys.reduce((a, b) => a + b, 0)},
            ${reelQtys.reduce((a, b) => a + b, 0)}, ${reelQtys.reduce((a, b) => a + b, 0)}, 'picked')
  `);
  for (const [i, qty] of reelQtys.entries()) {
    await client.db.execute(sql`
      INSERT INTO picking_packages
        (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
         scanned_wcl_item_no, scanned_lot_code)
      VALUES (${`pkg-${orderNo.toLowerCase()}-${i + 1}`}, NULL, ${orderId}, ${wcl}, 'inventory_lot',
              ${randomUUID()}, ${qty}, ${wcl}, ${`LOT-${i + 1}`})
    `);
  }
  return orderId;
}

const BASIC_MAPPING = {
  mpn: "[wcl_item_no]",
  qty: "[qty] PCS/箱",
  qrcode1: "[cus_item_no]#P#[lot_code]#[qty]",
  batch: "[lot_code]",
  moq: "[moq]",
  mpq: "[mpq]",
};

test("mapped item rule: one row per package, master MOQ/MPQ enriched, page/total appended", async () => {
  const orderId = await moqWorld("SO-MAPPED-1", "TE-TEST-MAPPED", [14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    {}
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.packageId), ["pkg-so-mapped-1-1", "pkg-so-mapped-1-2"]);
  assert.equal(rows[0].params.mpn, "TE-TEST-MAPPED");
  assert.equal(rows[0].params.qty, "14000 PCS/箱");
  // Enriched from parts: description MPQ=14K/BOX → 14000; MOQ=28000.
  assert.equal(rows[0].params.moq, "28000");
  assert.ok((rows[0].params.mpq as string).includes("14000"));
  assert.equal(rows[0].params.batch, "LOT-1");
  // cus_item_no chain misses for the test order → empty prefix.
  assert.ok((rows[0].params.qrcode1 as string).startsWith("#P#"));
  assert.deepEqual(rows.map((r) => r.params.page), ["1", "2"]);
  assert.ok(rows.every((r) => r.params.total === "2"));
});

test("chunkBy='moq' mirrors the gd-rfdl-01 cross-package aggregation", async () => {
  // 4 reels of 14,000 with master MOQ 28,000 → 2 labels of 28,000 attached to
  // the chunks' completing packages (identical to the gd-rfdl-01 converter).
  const orderId = await moqWorld("SO-MAPPED-2", "TE-TEST-MOQAGG2", [14000, 14000, 14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "moq" }
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.packageId), ["pkg-so-mapped-2-2", "pkg-so-mapped-2-4"]);
  assert.equal(rows[0].params.qty, "28000 PCS/箱");
  assert.equal(rows[0].params.moq, "28000");
});

test("chunkBy='moq': override beats the (wrong) parts master and changes the chunk count", async () => {
  const orderId = await moqWorld("SO-MAPPED-3", "TE-TEST-MOQOVR", [14000, 14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  // Master MOQ 28,000 → 1 chunk from 42,000; operator overrides to 14,000 → 3.
  const overrides: MappedPrintOverride[] = [{ partKey: "TE-TEST-MOQOVR", moq: 14000 }];
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "moq", overrides }
  );
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.params.qty === "14000 PCS/箱"));
  assert.equal(rows[0].params.moq, "14000");
});

test("chunkBy='moq': no usable MOQ → no rows for that part (override supplies one)", async () => {
  const orderId = await moqWorld("SO-MAPPED-4", "TE-TEST-MOQNONE", [5000]);
  await client.db.execute(
    sql`UPDATE parts SET moq = NULL, description = 'no codes' WHERE wcl_item_no = 'TE-TEST-MOQNONE'`
  );
  const order = await getPickingOrderDetail(client.db, orderId);
  const none = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "moq" }
  );
  assert.equal(none.length, 0);
  const fixed = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "moq", overrides: [{ partKey: "TE-TEST-MOQNONE", moq: 5000 }] }
  );
  assert.equal(fixed.length, 1);
});

test("mapped carton rule: one row per box; mixed boxes leave part fields empty", async () => {
  const orderId = await moqWorld("SO-MAPPED-5", "TE-TEST-MAPPEDC", [14000, 14000]);
  await client.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_wcl_item_no, shipping_box_id)
    VALUES ('pkg-mapped-c2', NULL, ${orderId}, 'TE-TEST-MAPPEDC', 'inventory_lot', ${randomUUID()},
            14000, 'TE-TEST-MAPPEDC', NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO shipping_boxes (id, picking_order_id) VALUES ('BOX-M1', ${orderId})
  `);
  await client.db.execute(
    sql`UPDATE picking_packages SET shipping_box_id = 'BOX-M1'
        WHERE picking_order_id = ${orderId} AND scanned_wcl_item_no = 'TE-TEST-MAPPEDC'`
  );
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING, "carton") },
    {}
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].shippingBoxId, "BOX-M1");
  assert.equal(rows[0].packageId, null);
  // BOX-M1 holds all three packages (both moqWorld reels + c2): 42,000.
  assert.equal(rows[0].params.qty, "42000 PCS/箱");
  assert.equal(rows[0].params.mpn, "TE-TEST-MAPPEDC");
});

test("mapped render: unknown field hard-fails with 400 (never a silent blank)", async () => {
  const orderId = await moqWorld("SO-MAPPED-6", "TE-TEST-MAPPEDU", [14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  await assert.rejects(
    buildMappedLabelPrintParams(
      { db: client.db, order, match: mappedMatch({ a: "[nope]" }) },
      {}
    ),
    (e: unknown) => e instanceof HTTPException && e.message.includes("print_params_unknown_field: nope")
  );
});

test("summarizeMappedRule: per-part qty / MOQ / MPQ / counts under both modes", async () => {
  const orderId = await moqWorld("SO-MAPPED-7", "TE-TEST-MAPPEDS", [14000, 14000, 14000]);
  const { parts } = await summarizeMappedRule(client.db, { orderId }, BASIC_MAPPING);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].partKey, "TE-TEST-MAPPEDS");
  assert.equal(parts[0].qty, 42000);
  assert.equal(parts[0].plainCount, 3);
  // Master MOQ 28,000 → 1 chunk; the PDA overrides client-side at print time.
  assert.equal(parts[0].chunkedCount, 1);
  assert.equal(parts[0].mpq, 14000);
});

// ---------------------------------------------------------------------------
// printOrderLabel: reuseLastPayload reprint re-sends the recorded payload
// verbatim (D5) — a corrected payload survives reprints unchanged.
// ---------------------------------------------------------------------------

async function insertMappedRule(orderNoGlob: string, labelType: string): Promise<string> {
  const id = randomUUID();
  await client.db.execute(sql`
    INSERT INTO label_print_rules
      (id, name, label_type, conditions, print_template_id, priority, active, label_source, print_params)
    VALUES
      (${id}, ${`rule-${id}`}, ${labelType},
       ${JSON.stringify({ combinator: "and", conditions: [{ field: "order_no", operator: "match", value: orderNoGlob }] })}::jsonb,
       'mapped-test-tpl', 100, true, 'internal',
       ${JSON.stringify(BASIC_MAPPING)}::jsonb)
  `);
  return id;
}

async function actorId(): Promise<string> {
  const row = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  return row!.id;
}

test("printOrderLabel: reuseLastPayload reprints the last payload without re-conversion", async () => {
  const orderId = await moqWorld("SO-MAPPED-8", "TE-TEST-MAPPEDR", [14000, 14000]);
  const ruleId = await insertMappedRule("SO-MAPPED-8", "item");
  const actor = await actorId();

  // No prior print → 409.
  await assert.rejects(
    printOrderLabel(client.db, { orderId, ruleId, actorId: actor, reuseLastPayload: true }),
    (e: unknown) => e instanceof HTTPException && e.message === "nothing_to_reprint"
  );

  const requests: unknown[] = [];
  const { createServer } = await import("node:http");
  type Server = import("node:http").Server;
  type AddressInfo = import("node:net").AddressInfo;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, data: { jobs: ["job-1"] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const prev = process.env.PRINT_API_BASE_URL;
  process.env.PRINT_API_BASE_URL = `http://127.0.0.1:${port}`;
  try {
    // First print WITH an override — the recorded payload carries it.
    await printOrderLabel(client.db, {
      orderId,
      ruleId,
      actorId: actor,
      chunkBy: "moq",
      overrides: [{ partKey: "TE-TEST-MAPPEDR", moq: 14000 }],
    });
    // Reprint: verbatim payload even though the request sends no overrides.
    const result = await printOrderLabel(client.db, {
      orderId,
      ruleId,
      actorId: actor,
      reuseLastPayload: true,
    });
    assert.equal(result.labelCount, 2);
  } finally {
    if (prev === undefined) delete process.env.PRINT_API_BASE_URL;
    else process.env.PRINT_API_BASE_URL = prev;
    await new Promise((resolve) => server.close(resolve));
  }

  const upstream1 = requests[0] as { printingParams: Record<string, unknown>[] };
  const upstream2 = requests[1] as { printingParams: Record<string, unknown>[] };
  assert.deepEqual(upstream2.printingParams, upstream1.printingParams);
  // Two label_prints rows, both carrying the overridden payload.
  const prints = await queryGet<{ count: string }>(
    client.db,
    sql`SELECT COUNT(*)::text AS count FROM label_prints WHERE picking_order_id = ${orderId}`
  );
  assert.equal(prints!.count, "2");
});
