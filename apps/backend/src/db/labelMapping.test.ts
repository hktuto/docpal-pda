// label_mapping — user-maintained lookup tables for label rules (owner
// 2026-12-08). Pure validation tests + DB integration via the mapped
// render engine.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  validateLabelMappingName,
  validateLabelMappingContent,
  validateLabelMappingKeyFields,
  validateLabelMappingValueFields,
  validateLabelLookups,
  parseLabelLookups,
  resolveLabelLookup,
  RESERVED_LOOKUPS_KEY,
} from "./labelMapping.js";
import {
  validatePrintParams,
  buildMappedLabelPrintParams,
  tokenizeExpression,
  type LabelPrintRuleMatch,
} from "./labelPrintMapping.js";
import { getPickingOrderDetail } from "./picking.js";
import { setupTestDb, type TestDb } from "./test-helper.js";

// ---------------------------------------------------------------------------
// Pure validators
// ---------------------------------------------------------------------------

test("validateLabelMappingName: slug-like names only", () => {
  assert.equal(validateLabelMappingName("rifeng_part_names"), null);
  assert.equal(validateLabelMappingName("MY-Table_2"), null);
  assert.ok(validateLabelMappingName("中文名"));
  assert.ok(validateLabelMappingName("with space"));
  assert.ok(validateLabelMappingName(""));
  assert.ok(validateLabelMappingName("x".repeat(65)));
  assert.ok(validateLabelMappingName(42));
});

test("validateLabelMappingContent: scalars and flat string objects pass; junk fails", () => {
  assert.deepEqual(
    validateLabelMappingContent({ "TE-A": "電阻", "TE-B": 123, "TE-C": { partName: "電容", code: 7 } }),
    []
  );
  assert.ok(validateLabelMappingContent([]).length > 0);
  assert.ok(validateLabelMappingContent("nope").length > 0);
  assert.ok(validateLabelMappingContent(null).length > 0);
  assert.ok(validateLabelMappingContent({ "": "x" }).length > 0);
  assert.ok(validateLabelMappingContent({ A: null }).length > 0);
  assert.ok(validateLabelMappingContent({ A: [1, 2] }).length > 0);
  assert.ok(validateLabelMappingContent({ A: { nested: { deep: "x" } } }).length > 0);
});

test("validateLabelMappingValueFields: optional ordered declaration (owner 2026-12-18)", () => {
  // Absent/null/empty = scalar mode.
  assert.equal(validateLabelMappingValueFields(undefined), null);
  assert.equal(validateLabelMappingValueFields(null), null);
  assert.equal(validateLabelMappingValueFields([]), null);
  assert.equal(validateLabelMappingValueFields(["partName", "code"]), null);
  // Junk: non-array, blank names, duplicates, "|" (the composite key
  // separator), over-long names, more than 16 fields.
  assert.ok(validateLabelMappingValueFields("partName")!.length > 0);
  assert.ok(validateLabelMappingValueFields(["partName", ""])!.length > 0);
  assert.ok(validateLabelMappingValueFields(["partName", "partName"])!.length > 0);
  assert.ok(validateLabelMappingValueFields(["part|Name"])!.length > 0);
  assert.ok(validateLabelMappingValueFields(["x".repeat(65)])!.length > 0);
  assert.ok(validateLabelMappingValueFields(Array.from({ length: 17 }, (_, i) => `f${i}`))!.length > 0);
});

test("validateLabelMappingContent with declared value_fields: flat objects ⊆ declaration only", () => {
  const declared = ["partName", "code"];
  assert.deepEqual(
    validateLabelMappingContent({ "TE-A": { partName: "電阻", code: "C-1" } }, declared),
    []
  );
  // Partial entries (blank unused fields omitted) pass.
  assert.deepEqual(validateLabelMappingContent({ "TE-B": { code: "C-2" } }, declared), []);
  // A declared table demands object values — scalars (incl. string-encoded
  // objects, the admin flatten bug) are rejected.
  assert.ok(validateLabelMappingContent({ "TE-A": "電阻" }, declared).length > 0);
  assert.ok(
    validateLabelMappingContent({ "TE-A": '{"partName":"電阻"}' }, declared).some((e) =>
      e.includes("flat object")
    )
  );
  // Undeclared entry / empty object / junk sub-values fail.
  assert.ok(validateLabelMappingContent({ "TE-A": { nope: "x" } }, declared).length > 0);
  assert.ok(validateLabelMappingContent({ "TE-A": {} }, declared).length > 0);
  assert.ok(validateLabelMappingContent({ "TE-A": { partName: { deep: 1 } } }, declared).length > 0);
  assert.ok(validateLabelMappingContent({ "TE-A": { partName: "" } }, declared).length > 0);
});

test("validateLabelMappingContent without declaration: string-encoded objects rejected (flatten bug)", () => {
  // The admin UI once JSON.stringify'd object values into a text input and
  // saved them back as plain strings — such values must never save again.
  assert.ok(
    validateLabelMappingContent({ "TE-A": '{"partName":"電阻"}' }).some((e) =>
      e.includes("string-encoded")
    )
  );
  assert.ok(validateLabelMappingContent({ "TE-A": "{bad json" }).length === 0);
  assert.ok(validateLabelMappingContent({ "TE-A": "[1,2]" }).length === 0);
  // Legit scalars still pass.
  assert.deepEqual(validateLabelMappingContent({ "TE-A": "電阻", "TE-B": "{" }), []);
});

test("validateLabelLookups: shape, catalog names and collisions", () => {
  assert.deepEqual(
    validateLabelLookups({
      partName: { table: "rifeng_names", from: "wcl_item_no", field: "partName" },
      alias: { table: "rifeng_names", from: "part_no" },
    }),
    []
  );
  // Unknown from field / bad table name / non-object def.
  assert.ok(
    validateLabelLookups({ a: { table: "t", from: "nope" } }).some((e) => e.includes("catalog field"))
  );
  assert.ok(
    validateLabelLookups({ a: { table: "bad name!", from: "part_no" } }).some((e) => e.includes("table"))
  );
  assert.ok(validateLabelLookups({ a: "nope" }).some((e) => e.includes("must be { table")));
  // Virtual name must not shadow a catalog field.
  assert.ok(
    validateLabelLookups({ qty: { table: "t", from: "part_no" } }).some((e) => e.includes("collides"))
  );
  // …nor an engine helper name (seq/pipejoin/slice — [slice(...)] is a
  // helper token, never a field reference).
  assert.ok(
    validateLabelLookups({ slice: { table: "t", from: "part_no" } }).some((e) => e.includes("engine helper"))
  );
  assert.ok(validateLabelLookups([]).length > 0);
});

test("validatePrintParams: the reserved lookups key validates by shape, not as an expression", () => {
  const ok = validatePrintParams({
    [RESERVED_LOOKUPS_KEY]: { partName: { table: "t", from: "wcl_item_no", field: "partName" } },
    label: "[partName] [qty]",
  });
  assert.deepEqual(ok, { ok: true, errors: [] });
  const bad = validatePrintParams({
    [RESERVED_LOOKUPS_KEY]: { partName: { table: "t", from: "nope" } },
    label: "[partName]",
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("lookups")));
});

test("resolveLabelLookup: string value, object value, missing key / field → blank", () => {
  const content = { "TE-A": "電阻", "TE-B": { partName: "電容", code: "C-1" } };
  assert.equal(resolveLabelLookup(content, "TE-A", undefined), "電阻");
  assert.equal(resolveLabelLookup(content, "TE-B", "partName"), "電容");
  assert.equal(resolveLabelLookup(content, "TE-B", undefined), "");
  assert.equal(resolveLabelLookup(content, "TE-B", "missingField"), "");
  assert.equal(resolveLabelLookup(content, "TE-MISSING", undefined), "");
  assert.equal(resolveLabelLookup(undefined, "TE-A", undefined), "");
  assert.equal(resolveLabelLookup(content, "TE-B", "code"), "C-1");
});

test("parseLabelLookups: absent → null, invalid shape → null", () => {
  assert.equal(parseLabelLookups(null), null);
  assert.equal(parseLabelLookups({ qty: "[qty]" }), null);
  assert.equal(parseLabelLookups({}), null);
  const ok = parseLabelLookups({ lookups: { a: { table: "t", from: "part_no" } }, qty: "[qty]" });
  assert.deepEqual(ok, { a: { table: "t", from: "part_no" } });
});

// ---------------------------------------------------------------------------
// Engine integration: virtual fields resolve per row at print time.
// ---------------------------------------------------------------------------

let client: TestDb;

test("label_mapping engine: virtual fields from string + object values; missing key prints blank", async () => {
  client = await setupTestDb();
  const wcl = `TE-LK-${randomUUID().slice(0, 8)}`;
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES (${randomUUID()}, 'AMP-TEST-LK', ${wcl}, 'TE', 100, 'MOQ=100')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-LK-1', 'picking_finished', 'allocated')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-LK', 100, 100, 100, 'picked')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_wcl_item_no, scanned_lot_code)
    VALUES ('pkg-lk-1', NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 100, ${wcl}, 'LOT-LK')
  `);
  await client.db.execute(sql`
    INSERT INTO label_mapping (id, name, description, key_fields, content)
    VALUES (${randomUUID()}, 'lk_test_names', 'test table', ${JSON.stringify(["wcl_item_no"])}::jsonb, ${JSON.stringify({
      [wcl]: { partName: "電阻 0603", alias: "R0603" },
      "TE-OTHER": "fallback-only",
    })}::jsonb)
  `);

  const match: LabelPrintRuleMatch = {
    ruleId: randomUUID(),
    name: "mapped-lookup-test",
    labelType: "item",
    printTemplateId: "mapped-lookup-tpl",
    labelSource: "internal",
    // No `from` on the entries — the engine joins on the table's declared
    // key_fields; explicit `from` stays supported as a single-field override.
    printParams: {
      [RESERVED_LOOKUPS_KEY]: {
        partName: { table: "lk_test_names", field: "partName" },
        alias: { table: "lk_test_names", field: "alias" },
        whole: { table: "lk_test_names", from: "part_no" },
      },
      a: "[partName]",
      b: "[alias]",
      c: "[whole]",
    },
  };
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams({ db: client.db, order, match }, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].params.a, "電阻 0603");
  assert.equal(rows[0].params.b, "R0603");
  // part_no is not a key in the table → blank, never a crash.
  assert.equal(rows[0].params.c, "");
});

test("label_mapping engine: unknown table name renders blanks (never blocks the run)", async () => {
  client = await setupTestDb();
  const wcl = `TE-LK-${randomUUID().slice(0, 8)}`;
  const orderId = randomUUID();
  await client.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES (${randomUUID()}, 'AMP-TEST-LK2', ${wcl}, 'TE', 100, 'MOQ=100')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-LK-2', 'picking_finished', 'allocated')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-LK2', 100, 100, 100, 'picked')
  `);
  await client.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_wcl_item_no, scanned_lot_code)
    VALUES ('pkg-lk-2', NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 100, ${wcl}, 'LOT-LK')
  `);
  const match: LabelPrintRuleMatch = {
    ruleId: randomUUID(),
    name: "mapped-lookup-missing-table",
    labelType: "item",
    printTemplateId: "mapped-lookup-tpl",
    labelSource: "internal",
    printParams: {
      [RESERVED_LOOKUPS_KEY]: { partName: { table: "no_such_table", from: "wcl_item_no" } },
      a: "[partName]",
      b: "[qty]",
    },
  };
  const order = await getPickingOrderDetail(client.db, orderId);
  const rows = await buildMappedLabelPrintParams({ db: client.db, order, match }, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].params.a, "");
  assert.equal(rows[0].params.b, "100");
});

test("validateLabelMappingKeyFields: 1-4 catalog fields, no dups", () => {
  assert.equal(validateLabelMappingKeyFields(["wcl_item_no"]), null);
  assert.equal(validateLabelMappingKeyFields(["wcl_item_no", "po_no"]), null);
  assert.equal(validateLabelMappingKeyFields([]), null);
  assert.equal(validateLabelMappingKeyFields(undefined), null);
  assert.ok(validateLabelMappingKeyFields("wcl_item_no"));
  assert.ok(validateLabelMappingKeyFields(["nope"]));
  assert.ok(validateLabelMappingKeyFields(["wcl_item_no", "wcl_item_no"]));
  assert.ok(validateLabelMappingKeyFields(["a", "b", "c", "d", "e"].map((_, i) => ["wcl_item_no", "part_no", "po_no", "order_no", "qty"][i])));
});

test("validateLabelLookups: from is optional (table key_fields are the default)", () => {
  assert.deepEqual(validateLabelLookups({ partName: { table: "t" } }), []);
  assert.deepEqual(validateLabelLookups({ partName: { table: "t", from: "wcl_item_no" } }), []);
  assert.ok(validateLabelLookups({ partName: { table: "t", from: "nope" } }).length > 0);
});

test("label_mapping engine: composite key_fields join with |", async () => {
  const client2 = await setupTestDb();
  const wcl = `TE-CK-${randomUUID().slice(0, 8)}`;
  const orderId = randomUUID();
  await client2.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES (${randomUUID()}, 'AMP-TEST-CK', ${wcl}, 'TE', 100, 'MOQ=100')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status, po_no)
    VALUES (${orderId}, 'SO-CK-1', 'picking_finished', 'allocated', 'PO-CK-1')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-CK', 100, 100, 100, 'picked')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_wcl_item_no, scanned_lot_code)
    VALUES ('pkg-ck-1', NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 100, ${wcl}, 'LOT-CK')
  `);
  await client2.db.execute(sql`
    INSERT INTO label_mapping (id, name, key_fields, content)
    VALUES (${randomUUID()}, 'lk_composite', ${JSON.stringify(["wcl_item_no", "po_no"])}::jsonb, ${JSON.stringify({
      [`${wcl}|PO-CK-1`]: "命中 composite",
      [`${wcl}|OTHER`]: "wrong po",
    })}::jsonb)
  `);
  const match: LabelPrintRuleMatch = {
    ruleId: randomUUID(),
    name: "mapped-lookup-composite",
    labelType: "item",
    printTemplateId: "mapped-lookup-tpl",
    labelSource: "internal",
    printParams: {
      [RESERVED_LOOKUPS_KEY]: { hit: { table: "lk_composite" } },
      a: "[hit]",
    },
  };
  const order = await getPickingOrderDetail(client2.db, orderId);
  const rows = await buildMappedLabelPrintParams({ db: client2.db, order, match }, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].params.a, "命中 composite");
});

test("direct @table form: validatePrintParams accepts it, engine resolves the whole param", async () => {
  const client2 = await setupTestDb();
  assert.deepEqual(validatePrintParams({ partName: "@lk_direct_tbl" }), { ok: true, errors: [] });

  const wcl = `TE-DT-${randomUUID().slice(0, 8)}`;
  const orderId = randomUUID();
  await client2.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES (${randomUUID()}, 'AMP-TEST-DT', ${wcl}, 'TE', 100, 'MOQ=100')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-DT-1', 'picking_finished', 'allocated')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-DT', 100, 100, 100, 'picked')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_wcl_item_no, scanned_lot_code)
    VALUES ('pkg-dt-1', NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 100, ${wcl}, 'LOT-DT')
  `);
  await client2.db.execute(sql`
    INSERT INTO label_mapping (id, name, key_fields, content)
    VALUES (${randomUUID()}, 'lk_direct_tbl', ${JSON.stringify(["wcl_item_no"])}::jsonb, ${JSON.stringify({
      [wcl]: "電阻 0603",
      "TE-OBJ": { partName: "object-value-renders-blank" },
    })}::jsonb)
  `);
  const match: LabelPrintRuleMatch = {
    ruleId: randomUUID(),
    name: "mapped-direct-lookup",
    labelType: "item",
    printTemplateId: "mapped-direct-tpl",
    labelSource: "internal",
    printParams: { partName: "@lk_direct_tbl", qtyText: "[qty] PCS" },
  };
  const order = await getPickingOrderDetail(client2.db, orderId);
  const rows = await buildMappedLabelPrintParams({ db: client2.db, order, match }, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].params.partName, "電阻 0603");
  assert.equal(rows[0].params.qtyText, "100 PCS");
});

test("validatePrintParams: @table.field direct form shape checks (owner 2026-12-21)", () => {
  // Valid shapes: bare @table (existing) and @table.field.
  assert.deepEqual(validatePrintParams({ a: "@lk_direct_tbl", b: "@CHANGDA-01-desc.desc" }), {
    ok: true,
    errors: [],
  });
  // Bad field charset (hyphen not allowed in the field part).
  assert.ok(validatePrintParams({ a: "@lk_direct_tbl.bad-field" }).errors[0].includes("invalid @table[.field]"));
  // Double dot / trailing dot.
  assert.ok(validatePrintParams({ a: "@lk_direct_tbl.a.b" }).errors[0].includes("invalid @table[.field]"));
  assert.ok(validatePrintParams({ a: "@lk_direct_tbl." }).errors[0].includes("invalid @table[.field]"));
  // Expressions with spaces/brackets are NOT @-lookup shaped — untouched
  // (literal rendering, as before).
  assert.deepEqual(validatePrintParams({ a: "@ foo", b: "x@tbl.f" }), { ok: true, errors: [] });
});

test("direct @table.field form: object value renders the entry, scalar/missing render blank (owner 2026-12-21)", async () => {
  const client2 = await setupTestDb();
  const wcl = `TE-DF-${randomUUID().slice(0, 8)}`;
  const orderId = randomUUID();
  await client2.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES (${randomUUID()}, 'AMP-TEST-DF', ${wcl}, 'TE', 100, 'MOQ=100')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-DF-1', 'picking_finished', 'allocated')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-DF', 100, 100, 100, 'picked')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_wcl_item_no, scanned_lot_code)
    VALUES ('pkg-df-1', NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 100, ${wcl}, 'LOT-DF')
  `);
  await client2.db.execute(sql`
    INSERT INTO label_mapping (id, name, key_fields, content)
    VALUES (${randomUUID()}, 'lk_obj_tbl', ${JSON.stringify(["wcl_item_no"])}::jsonb, ${JSON.stringify({
      [wcl]: { desc: "電阻 0603", alias: "R0603" },
    })}::jsonb)
  `);
  await client2.db.execute(sql`
    INSERT INTO label_mapping (id, name, key_fields, content)
    VALUES (${randomUUID()}, 'lk_scalar_tbl', ${JSON.stringify(["wcl_item_no"])}::jsonb, ${JSON.stringify({
      [wcl]: "plain-scalar",
    })}::jsonb)
  `);
  const match: LabelPrintRuleMatch = {
    ruleId: randomUUID(),
    name: "mapped-direct-field-lookup",
    labelType: "item",
    printTemplateId: "mapped-direct-tpl",
    labelSource: "internal",
    printParams: {
      a: "@lk_obj_tbl.desc",
      b: "@lk_obj_tbl.no_entry",
      c: "@lk_scalar_tbl.desc",
      // Bare @table regression: object value still renders blank.
      plain: "@lk_obj_tbl",
      // Expression form is untouched.
      qtyText: "[qty] PCS",
    },
  };
  const order = await getPickingOrderDetail(client2.db, orderId);
  const rows = await buildMappedLabelPrintParams({ db: client2.db, order, match }, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].params.a, "電阻 0603");
  // Missing entry on an object value → blank (miss convention).
  assert.equal(rows[0].params.b, "");
  // Scalar table value hit with a .field form → blank (warns on console).
  assert.equal(rows[0].params.c, "");
  // Bare @table unchanged: object value → blank.
  assert.equal(rows[0].params.plain, "");
  assert.equal(rows[0].params.qtyText, "100 PCS");
});

// ---------------------------------------------------------------------------
// Inline lookup tokens: [@table] / [@table.field] mixed inside one
// expression (owner request 2026-12-25, BUG-079 follow-up). The standalone
// "@table[.field]" whole-param form and the lookups block stay compatible.
// ---------------------------------------------------------------------------

test("tokenizeExpression: inline [@table] / [@table.field] tokens parse beside [field] tokens", () => {
  const tokens = tokenizeExpression("[@CHANGDA-01-desc.customer_item_no]$E7$[qty]");
  // Leading empty literal is the tokenizer's pre-existing convention.
  assert.deepEqual((tokens[1] as any).lookup, { table: "CHANGDA-01-desc", field: "customer_item_no" });
  assert.equal(tokens[2], "$E7$");
  assert.equal((tokens[3] as any).field, "qty");
  // Bare [@table] (scalar form).
  const bare = tokenizeExpression("x[@lk_tbl]y");
  assert.deepEqual((bare[1] as any).lookup, { table: "lk_tbl", field: null });
});

test("validatePrintParams: inline [@table.field] accepted; malformed bracket rejected at save time", () => {
  assert.deepEqual(
    validatePrintParams({ a: "[@CHANGDA-01-desc.customer_item_no]$E7$[qty]" }),
    { ok: true, errors: [] }
  );
  // Bad charset in table (dot in table name) → tokenizer throws → save error.
  assert.ok(validatePrintParams({ a: "[@bad..x]" }).errors.length > 0);
  // Bad charset in field (hyphen not allowed in the field part).
  assert.ok(validatePrintParams({ a: "[@lk_tbl.bad-field]" }).errors.length > 0);
});

test("inline [@table.field] render: mixed with literals + [qty], miss/scalar/object blanks (owner 2026-12-25)", async () => {
  const client2 = await setupTestDb();
  const wcl = `TE-IL-${randomUUID().slice(0, 8)}`;
  const orderId = randomUUID();
  await client2.db.execute(sql`
    INSERT INTO parts (id, part_no, wcl_item_no, brand, moq, description)
    VALUES (${randomUUID()}, 'AMP-TEST-IL', ${wcl}, 'TE', 100, 'MOQ=100')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_orders (id, order_no, status, allocation_status)
    VALUES (${orderId}, 'SO-IL-1', 'picking_finished', 'allocated')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, allocated_qty, status)
    VALUES (${randomUUID()}, ${orderId}, 'AMP-TEST-IL', 100, 100, 100, 'picked')
  `);
  await client2.db.execute(sql`
    INSERT INTO picking_packages
      (id, picking_item_id, picking_order_id, picking_part_no, source_type, source_id, qty,
       scanned_wcl_item_no, scanned_lot_code)
    VALUES ('pkg-il-1', NULL, ${orderId}, ${wcl}, 'inventory_lot', ${randomUUID()}, 100, ${wcl}, 'LOT-IL')
  `);
  await client2.db.execute(sql`
    INSERT INTO label_mapping (id, name, key_fields, content)
    VALUES (${randomUUID()}, 'lk_obj_tbl', ${JSON.stringify(["wcl_item_no"])}::jsonb, ${JSON.stringify({
      [wcl]: { desc: "電阻 0603", alias: "R0603" },
    })}::jsonb)
  `);
  await client2.db.execute(sql`
    INSERT INTO label_mapping (id, name, key_fields, content)
    VALUES (${randomUUID()}, 'lk_scalar_tbl', ${JSON.stringify(["wcl_item_no"])}::jsonb, ${JSON.stringify({
      [wcl]: "plain-scalar",
    })}::jsonb)
  `);
  const match: LabelPrintRuleMatch = {
    ruleId: randomUUID(),
    name: "mapped-inline-lookup",
    labelType: "item",
    printTemplateId: "mapped-inline-tpl",
    labelSource: "internal",
    printParams: {
      // The owner's ask: @lookup tokens mixed inside one expression.
      mixed: "[@lk_obj_tbl.desc]$E7$[qty]$E7-[@lk_scalar_tbl]",
      // Missing entry on an object value → blank, literals survive.
      miss: "[@lk_obj_tbl.no_entry]#tail",
      // Bare inline token on a scalar table → the scalar value.
      bareScalar: "[@lk_scalar_tbl]",
      // Bare inline token on an object table → blank (no single shape).
      bareObject: "[@lk_obj_tbl]",
      // .field on a scalar value → blank (warns on console).
      fieldOnScalar: "[@lk_scalar_tbl.desc]",
      // Unknown table → blank (never blocks the run).
      unknownTable: "[@no_such_table]x",
      // Old whole-param forms unchanged.
      direct: "@lk_obj_tbl.alias",
      qtyText: "[qty] PCS",
    },
  };
  const order = await getPickingOrderDetail(client2.db, orderId);
  const rows = await buildMappedLabelPrintParams({ db: client2.db, order, match }, {});
  assert.equal(rows.length, 1);
  const p = rows[0].params;
  assert.equal(p.mixed, `電阻 0603$E7$100$E7-plain-scalar`);
  assert.equal(p.miss, "#tail");
  assert.equal(p.bareScalar, "plain-scalar");
  assert.equal(p.bareObject, "");
  assert.equal(p.fieldOnScalar, "");
  assert.equal(p.unknownTable, "x");
  assert.equal(p.direct, "R0603");
  assert.equal(p.qtyText, "100 PCS");
});
