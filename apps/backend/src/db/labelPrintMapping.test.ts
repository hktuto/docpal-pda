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
  extractMpq,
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
      qrcode1: "[pipejoin('#',cus_item_no,'P',lot_code,qty)]",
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

test("validatePrintParams: seq counter scopes + zero-pad pass", () => {
  assert.deepEqual(
    validatePrintParams({
      a: "[seq(counter:changda_daily_serial)]",
      b: "[seq(counter:changda_daily_serial,3)]",
      c: "[seq(counter:CHANGDA_D1,6)]",
    }),
    { ok: true, errors: [] }
  );
});

test("validatePrintParams: bad seq counter forms fail with named errors", () => {
  assert.ok(validatePrintParams({ a: "[seq(counter)]" }).errors[0].includes("needs a key"));
  assert.ok(validatePrintParams({ a: "[seq(counter:BAD KEY!)]" }).errors[0].includes("counter key must match"));
  assert.ok(validatePrintParams({ a: "[seq(counter:k,0)]" }).errors[0].includes("zero-pad must be an integer 1–6"));
  assert.ok(validatePrintParams({ a: "[seq(counter:k,7)]" }).errors[0].includes("zero-pad must be an integer 1–6"));
  assert.ok(validatePrintParams({ a: "[seq(counter:k,abc)]" }).errors[0].includes("zero-pad must be an integer 1–6"));
  assert.ok(validatePrintParams({ a: "[seq(counter:k,3,4)]" }).errors[0].includes("needs a scope"));
  assert.ok(validatePrintParams({ a: "[seq(run,3)]" }).errors[0].includes("needs a scope"));
  assert.ok(validatePrintParams({ a: "[seq(counter:k,3)] and [seq(nope)]" }).errors[0].includes("needs a scope"));
});

test("validatePrintParams: unknown field / transform / seq scope / bad syntax fail with param names", () => {
  assert.deepEqual(validatePrintParams({ a: "[nope]" }), {
    ok: false,
    errors: ['a: unknown field "nope"'],
  });
  assert.ok(validatePrintParams({ a: "[qty(bogus)]" }).errors[0].includes('unknown transform "bogus"'));
  assert.ok(validatePrintParams({ a: "[seq]" }).errors[0].includes("needs a scope"));
  assert.ok(validatePrintParams({ a: "[seq(run,extra)]" }).errors[0].includes("needs a scope"));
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
  // pipejoin drops empty field segments, keeps quoted literals ("P").
  assert.equal(renderExpression("[pipejoin('#',cus_item_no,'P',lot_code,qty)]", row, () => "1"), "P#LOT-1#28000");
  assert.equal(renderExpression("[pipejoin('|',wcl_item_no,lot_code)]", row, () => "1"), "WCL-A|LOT-1");
  assert.equal(renderExpression("[delivery_date(yymmdd)]", row, () => "1"), "261202");
  // YYWW → slashDate (Monday of that ISO week; 2610 → 2026-03-02).
  assert.equal(renderExpression("[date_code(slashDate)]", row, () => "1"), "2026/03/02");
  assert.equal(renderExpression("x-[seq(run)]", row, () => "7"), "x-7");
  // D7: unknown field must hard-fail, never render blank.
  assert.throws(() => renderExpression("[nope]", row, () => "1"), (e: unknown) =>
    e instanceof HTTPException && e.message.includes("nope")
  );
});

test("validatePrintParams: slice helper — field + integer start/end, space tolerant", () => {
  assert.deepEqual(
    validatePrintParams({
      a: "[slice(cus_item_no,-3)]",
      b: "[slice(cus_item_no, -3)]",
      c: "[slice(wcl_item_no,2)]",
      d: "[slice(cus_item_no,0,5)]",
      e: "SN-[slice(cus_item_no,-3)]-END",
    }),
    { ok: true, errors: [] }
  );
  assert.ok(validatePrintParams({ a: "[slice(cus_item_no)]" }).errors[0].includes("needs a field + integer start"));
  assert.ok(validatePrintParams({ a: "[slice(cus_item_no,-3,abc)]" }).errors[0].includes("must be integers"));
  assert.ok(validatePrintParams({ a: "[slice(cus_item_no,-3,1,2)]" }).errors[0].includes("needs a field + integer start"));
  assert.ok(validatePrintParams({ a: "[slice(nope,-3)]" }).errors[0].includes('unknown field "nope"'));
});

test("renderExpression: slice helper — JS String.prototype.slice semantics", () => {
  const row = { values: { cus_item_no: "ABC-12345", wcl_item_no: "W", empty: "" } };
  // Negative index counts from the tail.
  assert.equal(renderExpression("[slice(cus_item_no,-3)]", row, () => "1"), "345");
  // Positive start cuts to the end.
  assert.equal(renderExpression("[slice(cus_item_no,2)]", row, () => "1"), "C-12345");
  // Explicit end index.
  assert.equal(renderExpression("[slice(cus_item_no,0,3)]", row, () => "1"), "ABC");
  // Whitespace after the comma is tolerated.
  assert.equal(renderExpression("[slice(cus_item_no, -3)]", row, () => "1"), "345");
  // Negative start past the head clamps to the whole value (JS semantics).
  assert.equal(renderExpression("[slice(wcl_item_no,-3)]", row, () => "1"), "W");
  // Start beyond the length → "" (JS semantics, never throws).
  assert.equal(renderExpression("[slice(wcl_item_no,2)]", row, () => "1"), "");
  // Empty value → "".
  assert.equal(renderExpression("[slice(empty,-3)]", row, () => "1"), "");
  // Embedded in a larger expression.
  assert.equal(renderExpression("SN-[slice(cus_item_no,-3)]-X", row, () => "1"), "SN-345-X");
  // Unknown field inside slice → hard 400 (D7).
  assert.throws(() => renderExpression("[slice(nope,-3)]", row, () => "1"), (e: unknown) =>
    e instanceof HTTPException && e.message.includes("nope")
  );
});

test("validatePrintParams: date pattern offset args — integers accepted, everything else rejected", () => {
  assert.deepEqual(
    validatePrintParams({
      a: "[delivery_date(yyyymmdd,+364)]",
      b: "[date_code(yyyy/mm/dd,364)]",
      c: "[date_code(yymmdd,-7)]",
      d: "[delivery_date(yyyy/mm/dd,0)]",
    }),
    { ok: true, errors: [] }
  );
  // Non-integer / multi-arg / named-transform args are rejected.
  assert.ok(validatePrintParams({ a: "[delivery_date(yyyy/mm/dd,abc)]" }).errors[0].includes("offset must be an integer"));
  assert.ok(validatePrintParams({ a: "[delivery_date(yyyymmdd,364,7)]" }).errors[0].includes("takes at most one offset argument"));
  assert.ok(validatePrintParams({ a: "[date_code(slashDate,364)]" }).errors[0].includes("takes no argument"));
  assert.ok(validatePrintParams({ a: "[qty(upper,364)]" }).errors[0].includes("takes no argument"));
  // The no-arg forms keep their existing acceptance.
  assert.deepEqual(
    validatePrintParams({ a: "[delivery_date(yyyymmdd)]", b: "[date_code(slashDate)]" }),
    { ok: true, errors: [] }
  );
});

test("renderExpression: date pattern + day offset shifts the underlying date (2026-12-21)", () => {
  const row = { values: { delivery_date: "2026-12-02", date_code: "2648", lot_code: "LOT-9" } };
  // Bare number = positive: 2026-12-02 + 364 → 2027-12-01.
  assert.equal(renderExpression("[delivery_date(yyyymmdd,+364)]", row, () => "1"), "20271201");
  // YYWW base resolves to the week's Monday first (same anchor as
  // slashDate/yymmdd): Monday(2648) = 2026-11-23, +364 crosses into 2027.
  assert.equal(renderExpression("[date_code(yyyy/mm/dd,364)]", row, () => "1"), "2027/11/22");
  assert.equal(renderExpression("[date_code(yymmdd,364)]", row, () => "1"), "271122");
  // Negative offset: 2026-12-02 - 7 → 2026-11-25; YYWW Monday - 7 → 2026-11-16.
  assert.equal(renderExpression("[delivery_date(yyyymmdd,-7)]", row, () => "1"), "20261125");
  assert.equal(renderExpression("[date_code(yymmdd,-7)]", row, () => "1"), "261116");
  // Zero offset renders like no offset.
  assert.equal(renderExpression("[delivery_date(yyyymmdd,0)]", row, () => "1"), "20261202");
  // Non-date values pass through unshifted (the shift never invents a date).
  assert.equal(renderExpression("[lot_code(yyyy/mm/dd,364)]", row, () => "1"), "LOT-9");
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

test("renderExpression: yyww transform — dates render as YYWW week codes", () => {
  const row = {
    values: {
      delivery_date: "2026-12-02",
      date_code: "2640",
      lot_code: "LOT-1",
      cus_item_no: "1234567890",
      empty: "",
    },
  };
  // ISO convention (storage default): 2026-12-02 → ISO week 49 → "2649".
  assert.equal(renderExpression("[delivery_date(yyww)]", row, () => "1"), "2649");
  // Compact "YYYYMMDD" input → same week code.
  assert.equal(renderExpression("[delivery_date(yyww)]", { values: { delivery_date: "20261202" } }, () => "1"), "2649");
  // An already-4-digit week code (rank parses) rides the same
  // toWeekConventionDateCode path as the bare [date_code] — ISO passthrough.
  assert.equal(renderExpression("[date_code(yyww)]", row, () => "1"), "2640");
  // Non-date values pass through (yymmdd convention — never throws).
  assert.equal(renderExpression("[lot_code(yyww)]", row, () => "1"), "LOT-1");
  assert.equal(renderExpression("[empty(yyww)]", row, () => "1"), "");
  // Rolled-over date-ish shapes are not dates — passthrough.
  assert.equal(renderExpression("[delivery_date(yyww)]", { values: { delivery_date: "20261340" } }, () => "1"), "20261340");
  // Embedded between slice/seq segments (kyokuto use case shape).
  assert.equal(
    renderExpression("31071[delivery_date(yyww)][slice(cus_item_no,-3)][seq(run)]", row, () => "7"),
    "3107126498907"
  );
});

test("validatePrintParams: yyww named transform accepted on any date-ish field", () => {
  assert.deepEqual(
    validatePrintParams({ a: "[delivery_date(yyww)]", b: "[date_code(yyww)]", c: "31071[delivery_date(yyww)]" }),
    { ok: true, errors: [] }
  );
  // Still a no-argument transform.
  assert.ok(validatePrintParams({ a: "[delivery_date(yyww,7)]" }).errors[0].includes("takes no argument"));
});

test("renderExpression: yyww follows the sunday week convention like the bare [date_code]", () => {
  // 2026-01-01 anchors to ISO week 1 of 2026; its Monday anchor sits in the
  // Sunday week 53 of 2025 — a real renumber vector.
  const row = { values: { delivery_date: "2026-01-01", date_code: "2601" } };
  // ISO baseline: both the date and the 4-digit code render "2601".
  assert.equal(renderExpression("[delivery_date(yyww)]", row, () => "1"), "2601");
  assert.equal(renderExpression("[date_code(yyww)]", row, () => "1"), "2601");
  _setDateCodeWeekConventionForTests("sunday");
  try {
    // The transform (unlike the bare [date_code] render) never passes an
    // exactDate — the Monday anchor renumbers the same way for both inputs.
    assert.equal(renderExpression("[delivery_date(yyww)]", row, () => "1"), "2553");
    assert.equal(renderExpression("[date_code(yyww)]", row, () => "1"), "2553");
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

test("extractMpq: parts.mpq column wins, description MPQ= is the fallback (spec 2026-12-04)", () => {
  assert.equal(extractMpq(7000, "MPQ=14K/BOX"), 7000);
  assert.equal(extractMpq("14000", "MPQ=3K"), 14000);
  assert.equal(extractMpq(null, "MPQ=14K/BOX"), 14000);
  assert.equal(extractMpq(null, "no codes"), null);
});

test("chunkBy='mpq' chunks by the parts.mpq column, qty = the MPQ chunk (spec 2026-12-04)", async () => {
  // 3 reels of 14,000 with column MPQ 7,000 (description MPQ=14K loses) →
  // 6 labels of 7,000; the moq field stays the informational master MOQ.
  const orderId = await moqWorld("SO-MAPPED-6", "TE-TEST-MPQCOL", [14000, 14000, 14000]);
  await client.db.execute(
    sql`UPDATE parts SET mpq = 7000 WHERE wcl_item_no = 'TE-TEST-MPQCOL'`
  );
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "mpq" }
  );
  assert.equal(rows.length, 6);
  assert.ok(rows.every((r) => r.params.qty === "7000 PCS/箱"));
  assert.ok(rows.every((r) => r.params.mpq === "7000"));
  assert.equal(rows[0].params.moq, "28000");
  // Chunks attach to the packages completing them: 2 per 14,000 reel.
  assert.deepEqual(
    rows.map((r) => r.packageId),
    ["pkg-so-mapped-6-1", "pkg-so-mapped-6-1", "pkg-so-mapped-6-2", "pkg-so-mapped-6-2", "pkg-so-mapped-6-3", "pkg-so-mapped-6-3"]
  );
});

test("chunkBy='mpq': description MPQ= fallback + MPQ override wins (remainder prints none)", async () => {
  const orderId = await moqWorld("SO-MAPPED-7", "TE-TEST-MPQDESC", [14000, 14000]);
  await client.db.execute(
    sql`UPDATE parts SET mpq = NULL WHERE wcl_item_no = 'TE-TEST-MPQDESC'`
  );
  const order = await getPickingOrderDetail(client.db, orderId);
  // Description MPQ=14K/BOX → 14,000 chunks → 2 labels.
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "mpq" }
  );
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.params.mpq === "14000"));
  // Operator override to 9,000 → floor(28,000/9,000) = 3 labels, no remainder label.
  const overridden = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "mpq", overrides: [{ partKey: "TE-TEST-MPQDESC", mpq: 9000 }] }
  );
  assert.equal(overridden.length, 3);
  assert.ok(overridden.every((r) => r.params.qty === "9000 PCS/箱"));
});

test("chunkBy='mpq': no usable MPQ → no rows for that part (override supplies one)", async () => {
  const orderId = await moqWorld("SO-MAPPED-8", "TE-TEST-MPQNONE", [5000]);
  await client.db.execute(
    sql`UPDATE parts SET mpq = NULL, description = 'no codes' WHERE wcl_item_no = 'TE-TEST-MPQNONE'`
  );
  const order = await getPickingOrderDetail(client.db, orderId);
  const none = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "mpq" }
  );
  assert.equal(none.length, 0);
  const fixed = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch(BASIC_MAPPING) },
    { chunkBy: "mpq", overrides: [{ partKey: "TE-TEST-MPQNONE", mpq: 5000 }] }
  );
  assert.equal(fixed.length, 1);
  assert.ok(fixed.every((r) => r.params.qty === "5000 PCS/箱"));
});

test("chunk toggle OFF (chunkBy='plain') prints plain per-package rows even when the rule stores chunkBy:'mpq' (BUG-079)", async () => {
  // The 2026-12-04 spec: "ON sends that mode, OFF prints one label per
  // package". The PDA sends chunkBy:"plain" for OFF so the explicit off
  // beats the rule's stored chunkBy default (older clients that omit
  // chunkBy keep the stored default).
  const orderId = await moqWorld("SO-MAPPED-9", "TE-TEST-MPQPLAIN", [14000, 14000]);
  await client.db.execute(
    sql`UPDATE parts SET mpq = 7000 WHERE wcl_item_no = 'TE-TEST-MPQPLAIN'`
  );
  const order = await getPickingOrderDetail(client.db, orderId);
  const stored = mappedMatch({ ...BASIC_MAPPING, chunkBy: "mpq" });
  // Stored default applies when the request sends nothing (legacy clients).
  const defaulted = await buildMappedLabelPrintParams(
    { db: client.db, order, match: stored },
    {}
  );
  assert.equal(defaulted.length, 4);
  // Explicit OFF → one label per package (2 rows), qty = the package qty,
  // mpq field = the resolved master MPQ.
  const plain = await buildMappedLabelPrintParams(
    { db: client.db, order, match: stored },
    { chunkBy: "plain" }
  );
  assert.equal(plain.length, 2);
  assert.ok(plain.every((r) => r.params.qty === "14000 PCS/箱"));
  assert.ok(plain.every((r) => r.params.mpq === "7000"));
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

test("mapped render: rule mapping page/total/show_tail_box renders engine counters (owner report 2026-12-15)", async () => {
  const orderId = await moqWorld("SO-MAPPED-9", "TE-TEST-MAPPEDPT", [14000, 14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch({ caseNo: "[page] OF [total]", tail: "[show_tail_box]" }) },
    {}
  );
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.params.caseNo), ["1 OF 3", "2 OF 3", "3 OF 3"]);
  // Preloaded engine values render as strings here; finalizeRows still
  // appends the default engine fields (page/total strings, show_tail_box
  // boolean) since the mapping names none of them directly.
  assert.ok(rows.every((r) => r.params.tail === "true"));
  assert.equal(rows[0].params.page, "1");
  assert.equal(rows[0].params.total, "3");
});

test("mapped render: persistent counter block dispatch, no-reset continuation, db value stamps (owner 2026-12-21)", async () => {
  await client.db.execute(sql`
    INSERT INTO seq_counters (id, key, reset_schedule)
    VALUES (${randomUUID()}, 'test_counter_a', 'never')
  `);
  const orderId = await moqWorld("SO-COUNTER-1", "TE-TEST-COUNTER", [14000, 14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  const mapping = mappedMatch({ serial: "[seq(counter:test_counter_a)]" });
  const rows = await buildMappedLabelPrintParams({ db: client.db, order, match: mapping }, {});
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.params.serial), ["1", "2", "3"]);
  // One reservation for the whole run; the db counter advanced once, not per row.
  const after1 = await queryGet<{ value: number }>(
    client.db,
    sql`SELECT value FROM seq_counters WHERE key = 'test_counter_a'`
  );
  assert.equal(after1?.value, 3);
  // Second run: no reset (schedule 'never') → the next contiguous block.
  const rows2 = await buildMappedLabelPrintParams({ db: client.db, order, match: mapping }, {});
  assert.deepEqual(rows2.map((r) => r.params.serial), ["4", "5", "6"]);
});

test("mapped render: counter zero-pad 3 renders 007-style at render time only", async () => {
  await client.db.execute(sql`
    INSERT INTO seq_counters (id, key, reset_schedule)
    VALUES (${randomUUID()}, 'test_counter_pad', 'never')
  `);
  const orderId = await moqWorld("SO-COUNTER-2", "TE-TEST-COUNTERPAD", [14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch({ serial: "[seq(counter:test_counter_pad,3)]" }) },
    {}
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.params.serial), ["001", "002"]);
  const after = await queryGet<{ value: number }>(
    client.db,
    sql`SELECT value FROM seq_counters WHERE key = 'test_counter_pad'`
  );
  assert.equal(after?.value, 2);
});

test("mapped render: multiple counter keys in one run reserve separate blocks; same key in two params = same serial", async () => {
  await client.db.execute(sql`
    INSERT INTO seq_counters (id, key, reset_schedule) VALUES
      (${randomUUID()}, 'test_counter_m1', 'never'),
      (${randomUUID()}, 'test_counter_m2', 'never')
  `);
  const orderId = await moqWorld("SO-COUNTER-3", "TE-TEST-COUNTERMULTI", [14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    {
      db: client.db,
      order,
      match: mappedMatch({
        s1: "[seq(counter:test_counter_m1)]",
        s2: "[seq(counter:test_counter_m2,2)]",
        same: "[seq(counter:test_counter_m1,3)]",
      }),
    },
    {}
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.params.s1), ["1", "2"]);
  assert.deepEqual(rows.map((r) => r.params.s2), ["01", "02"]);
  // Same key referenced twice on one row: identical number, different pads.
  assert.deepEqual(rows.map((r) => r.params.same), ["001", "002"]);
  const m2 = await queryGet<{ value: number }>(
    client.db,
    sql`SELECT value FROM seq_counters WHERE key = 'test_counter_m2'`
  );
  assert.equal(m2?.value, 2);
});

test("mapped render: daily counter (days interval 1) resets when last_reset_on is yesterday", async () => {
  const orderId = await moqWorld("SO-COUNTER-4", "TE-TEST-COUNTERDAY", [14000, 14000]);
  await client.db.execute(sql`
    INSERT INTO seq_counters (id, key, value, reset_schedule, reset_interval, last_reset_on)
    VALUES (${randomUUID()}, 'test_counter_daily', 50, 'days', 1, CURRENT_DATE - 1)
  `);
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db: client.db, order, match: mappedMatch({ serial: "[seq(counter:test_counter_daily,3)]" }) },
    {}
  );
  assert.equal(rows.length, 2);
  // Lazy daily reset: value 50 from yesterday rolls back to 0 → serials 1, 2.
  assert.deepEqual(rows.map((r) => r.params.serial), ["001", "002"]);
  const after = await queryGet<{ value: number; lastResetOn: string }>(
    client.db,
    sql`SELECT value, last_reset_on AS "lastResetOn" FROM seq_counters WHERE key = 'test_counter_daily'`
  );
  assert.equal(after?.value, 2);
  assert.equal(after?.lastResetOn, new Date().toISOString().slice(0, 10));
});

test("mapped render: counter scope with a non-pool db handle fails with a clean 400", async () => {
  const orderId = await moqWorld("SO-COUNTER-5", "TE-TEST-COUNTERNODB", [14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  await assert.rejects(
    buildMappedLabelPrintParams(
      { db: {} as unknown as typeof client.db, order, match: mappedMatch({ serial: "[seq(counter:test_counter_a)]" }) },
      {}
    ),
    (e: unknown) => e instanceof HTTPException && e.message.includes("needs a database-backed print run")
  );
});

test("mapped render: unknown counter key surfaces nextSeqValues' 404 (rows are seeded)", async () => {
  const orderId = await moqWorld("SO-COUNTER-6", "TE-TEST-COUNTER404", [14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  await assert.rejects(
    buildMappedLabelPrintParams(
      { db: client.db, order, match: mappedMatch({ serial: "[seq(counter:test_counter_missing)]" }) },
      {}
    ),
    (e: unknown) => e instanceof HTTPException && e.message.includes("unknown_seq_key")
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

// ---------------------------------------------------------------------------
// Converter migration parity (spec 2026-12-02, converter-migration phase):
// the mappings the migration script writes (gd-rfdl-01 / yhft-ch-01) must
// produce the SAME rows as the code converters they replace.
// ---------------------------------------------------------------------------

import { buildLinkedLabelPrintParams } from "./labelPrintParams.js";

const GDRFDL_MAPPING_PARITY = {
  // 2026-12-04: the shipped gd-rfdl mapping carries chunkBy="mpq" + [qty]
  // expressions; parity below asserts chunkBy="moq" (converter semantics).
  chunkBy: "moq",
  custPartNo: "[cus_item_no]",
  qty: "[qty]",
  mpn: "[qty] PCS/箱",
  lotNo: "[lot_code]",
  orderNo: "[order_no]",
  iqcDate: "[print_date(yyyymmdd)]",
  // Byte parity with [custPartNo, "P", lotCode, qty].join("#") skipping empties
  // (in chunked rows qty = the chunk size, identical to the converter's moq).
  qrcode1: "[pipejoin('#',cus_item_no,'P',lot_code,qty)]",
  qrcode2: "[order_no]",
};

const YHFT_MAPPING_PARITY = {
  company: "四川芯智热控技术有限公司",
  supplier: "[customer_code]",
  field: "物料代码:",
  mpn: "[wcl_item_no]",
  npm2: "[drawing_no]",
  qty: "[qty] PCS",
  dateCode: "[date_code(slashDate)]",
  field3: "ROHS",
  batch: "[lot_code]",
  deliveryNum: "[order_no]",
  barcode: "[drawing_no]",
  partNo: "",
  qrcode1: "[pipejoin('|',drawing_no,lot_code,order_no)]",
  qrcode2: "[wcl_item_no]|[qty] PCS",
};

test("parity: gd-rfdl-01 converter ≡ its mapping (chunked item rows)", async () => {
  const orderId = await moqWorld("SO-PARITY-1", "TE-PARITY-GD", [14000, 14000, 14000, 14000]);
  const order = await getPickingOrderDetail(client.db, orderId);
  const converted = await buildLinkedLabelPrintParams({
    db: client.db,
    order,
    match: {
      ruleId: randomUUID(),
      name: "gd",
      labelType: "item",
      printTemplateId: "gd-rfdl-01",
      labelSource: "internal",
    },
  });
  const mapped = await buildLinkedLabelPrintParams({
    db: client.db,
    order,
    match: mappedMatch(GDRFDL_MAPPING_PARITY),
  });
  assert.equal(converted.length, mapped.length);
  assert.equal(mapped.length, 2);
  assert.deepEqual(mapped.map((r) => r.packageId), ["pkg-so-parity-1-2", "pkg-so-parity-1-4"]);
  for (const [i, m] of mapped.entries()) {
    // Same param keys (the mapped rows additionally carry show_tail_box —
    // templates bind by name and ignore extras).
    for (const key of Object.keys(converted[i].params)) {
      assert.equal(m.params[key], converted[i].params[key], key);
    }
  }
});

test("parity: yhft-ch-01 converter ≡ its mapping (item rows)", async () => {
  const wcl = "TE-PARITY-YHFT";
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, description)
    VALUES (${randomUUID()}, 'AMP-PARITY-YHFT', ${wcl}, 'YHFT', 'no codes')
  `);
  const lotId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO inventory_lots (id, org_id, sub_inventory_code, part_no, wcl_item_no, total_qty,
                                allocated_qty, date_code, lot_code, drawing_no, coo)
    VALUES (${lotId}, 2, 'STORE1', 'AMP-PARITY-YHFT', ${wcl}, 1000, 1000, '2610', 'LOT-Y1', 'DRAW-9', 'CN')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-PARITY-2', 'picking_finished', 'allocated')
  `);
  const itemId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${itemId}, ${orderId}, 'AMP-PARITY-YHFT', 1000, 1000, 1000, 'picked')
  `);
  // Item-bound package: the yhft converter's drawing_no lookup only sees
  // item-bound packages (its reel path leaves npm2 empty — known converter
  // limitation; the mapping engine resolves reel packages' lots too).
  await client.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       date_code, lot_code, coo)
    VALUES ('pkg-parity-yhft-1', ${itemId}, ${orderId}, ${wcl}, 'inventory_lot', ${lotId}, 1000,
            '2610', 'LOT-Y1', 'CN')
  `);

  const order = await getPickingOrderDetail(client.db, orderId);
  const converted = await buildLinkedLabelPrintParams({
    db: client.db,
    order,
    match: {
      ruleId: randomUUID(),
      name: "yhft",
      labelType: "item",
      printTemplateId: "yhft-ch-01",
      labelSource: "internal",
    },
  });
  const mapped = await buildLinkedLabelPrintParams({
    db: client.db,
    order,
    match: mappedMatch(YHFT_MAPPING_PARITY),
  });
  assert.equal(converted.length, 1);
  assert.equal(mapped.length, 1);
  for (const key of Object.keys(converted[0].params)) {
    assert.equal(mapped[0].params[key], converted[0].params[key], key);
  }
  // Spot-check the composed fields (drawing_no via the lot, slashDate date).
  assert.equal(mapped[0].params.npm2, "DRAW-9");
  assert.equal(mapped[0].params.dateCode, "2026/03/02");
  assert.equal(mapped[0].params.qrcode1, "DRAW-9|LOT-Y1|SO-PARITY-2");
});

test("validatePrintParams: generic date patterns pass, non-pattern garbage still fails", () => {
  assert.deepEqual(
    validatePrintParams({
      iqc: "[delivery_date(yyyy-mm-dd)]",
      slash: "[delivery_date(yyyy/mm/dd)]",
      eu: "[delivery_date(dd.mm.yyyy)]",
      short: "[delivery_date(mm/dd)]",
      dc: "[date_code(yyyy/mm/dd)]",
    }),
    { ok: true, errors: [] }
  );
  // Separators-only / spaces are not patterns → unknown transform.
  assert.ok(
    validatePrintParams({ a: "[delivery_date(///)]" }).errors[0].includes('unknown transform "///"')
  );
  assert.ok(
    validatePrintParams({ a: "[delivery_date(yyyy mm dd)]" }).errors[0].includes("unknown transform")
  );
});

test("renderExpression: date patterns reformat YYYY-MM-DD and week codes", () => {
  const row = {
    values: { delivery_date: "2026-12-08", date_code: "2649" },
  };
  // Explicit identity pattern.
  assert.equal(renderExpression("[delivery_date(yyyy-mm-dd)]", row, () => "1"), "2026-12-08");
  assert.equal(renderExpression("[delivery_date(yyyy/mm/dd)]", row, () => "1"), "2026/12/08");
  assert.equal(renderExpression("[delivery_date(dd.mm.yyyy)]", row, () => "1"), "08.12.2026");
  assert.equal(renderExpression("IQC [delivery_date(yyyymmdd)]", row, () => "1"), "IQC 20261208");
  // Week code (YYWW canonical) resolves to the week's Monday (wk49 2026 → 2026-11-30).
  assert.equal(renderExpression("[date_code(yyyy/mm/dd)]", row, () => "1"), "2026/11/30");
  // Non-date values pass through unchanged (named-transform convention).
  const odd = { values: { delivery_date: "TBD", date_code: "" } };
  assert.equal(renderExpression("[delivery_date(yyyy/mm/dd)]", odd, () => "1"), "TBD");
});
