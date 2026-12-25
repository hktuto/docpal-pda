// Label verify template grammar (spec
// 2026-12-04-label-verify-template-decode-design.md) — pure unit tests, no DB.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dateCodeCompareKey,
  looseEqual,
  parseLabelWithTemplate,
  tokenizeVerifyTemplate,
  validateVerifyConfig,
} from "./labelVerify.js";

test("tokenize: prefix-marker template", () => {
  const tokens = tokenizeVerifyTemplate("P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)]");
  assert.deepEqual(tokens, [
    "P:",
    { kind: "field", key: "part_no", format: null, optional: false },
    ";Q:",
    { kind: "field", key: "qty", format: null, optional: false },
    ";DC:",
    { kind: "field", key: "date_code", format: "yyyymmdd", optional: false },
  ]);
});

test("tokenize: delimiter template + optional field", () => {
  const tokens = tokenizeVerifyTemplate("[part_no]:[date_code(yyww)]:[cus_item_no]?");
  assert.deepEqual(tokens, [
    { kind: "field", key: "part_no", format: null, optional: false },
    ":",
    { kind: "field", key: "date_code", format: "yyww", optional: false },
    ":",
    { kind: "field", key: "cus_item_no", format: null, optional: true },
  ]);
});

test("tokenize: syntax errors carry the position", () => {
  assert.throws(() => tokenizeVerifyTemplate("P:[part_no"), /unclosed "/);
  assert.throws(() => tokenizeVerifyTemplate("P:[not a field]"), /invalid field/);
});

test("parse: trailing literal anchor is asserted but excluded from the last capture", () => {
  const result = parseLabelWithTemplate(
    tokenizeVerifyTemplate("@U[batch_ref]@M[part_no]@Q[qty]@D[date_code(yymmdd)]@"),
    "@UX1@M640385-8@Q2000@D261207@"
  );
  assert.ok(result.ok);
  assert.deepEqual(result.parsed.values, {
    batch_ref: "X1",
    part_no: "640385-8",
    qty: "2000",
    date_code: "261207",
  });
});

const FIELDS = [
  { key: "part_no" },
  { key: "qty" },
  { key: "date_code" },
  { key: "cus_item_no" },
  { key: "batch_ref", role: "custom" },
];

function config(template: string) {
  return { fields: FIELDS, template, codeField: null, codeType: null };
}

test("parse: prefix-marker style", () => {
  const result = parseLabelWithTemplate(
    tokenizeVerifyTemplate("P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)]"),
    "P:640385-8;Q:2000;DC:20251204"
  );
  assert.ok(result.ok);
  assert.deepEqual(result.parsed.values, { part_no: "640385-8", qty: "2000", date_code: "20251204" });
});

test("parse: delimiter style", () => {
  const result = parseLabelWithTemplate(
    tokenizeVerifyTemplate("[part_no]:[date_code(yyyymmdd)]:[cus_item_no]"),
    "640385-8:20251204:CUS-1"
  );
  assert.ok(result.ok);
  assert.deepEqual(result.parsed.values, { part_no: "640385-8", date_code: "20251204", cus_item_no: "CUS-1" });
});

test("parse: optional field absent → null, present → value", () => {
  const tokens = tokenizeVerifyTemplate("P:[part_no];DC:[date_code]?");
  const miss = parseLabelWithTemplate(tokens, "P:640385-8");
  assert.ok(miss.ok);
  assert.deepEqual(miss.parsed.values, { part_no: "640385-8", date_code: null });
  const hit = parseLabelWithTemplate(tokens, "P:640385-8;DC:2550");
  assert.ok(hit.ok);
  assert.deepEqual(hit.parsed.values, { part_no: "640385-8", date_code: "2550" });
});

test("parse: required anchor missing → failure with the field", () => {
  const result = parseLabelWithTemplate(
    tokenizeVerifyTemplate("P:[part_no];Q:[qty]"),
    "P:640385-8;X:2000"
  );
  assert.ok(!result.ok);
  assert.equal(result.error.field, "qty");
});

test("parse: format mismatch → failure; optional format mismatch → null", () => {
  const required = parseLabelWithTemplate(
    tokenizeVerifyTemplate("P:[part_no];DC:[date_code(yyyymmdd)]"),
    "P:640385-8;DC:2550"
  );
  assert.ok(!required.ok);
  assert.equal(required.error.field, "date_code");
  const optional = parseLabelWithTemplate(
    tokenizeVerifyTemplate("P:[part_no];DC:[date_code(yyyymmdd)]?"),
    "P:640385-8;DC:2550"
  );
  assert.ok(optional.ok);
  assert.deepEqual(optional.parsed.values, { part_no: "640385-8", date_code: null });
});

test("parse: week format validates the week range", () => {
  const ok = parseLabelWithTemplate(
    tokenizeVerifyTemplate("P:[part_no];DC:[date_code(yyww)]"),
    "P:X;DC:2550"
  );
  assert.ok(ok.ok);
  const bad = parseLabelWithTemplate(
    tokenizeVerifyTemplate("P:[part_no];DC:[date_code(yyww)]"),
    "P:X;DC:2563"
  );
  assert.ok(!bad.ok);
});

test("validate: template must reference listed fields and an identity role", () => {
  assert.deepEqual(validateVerifyConfig(config("P:[part_no];Q:[qty]")), { ok: true, errors: [] });
  const unknownField = validateVerifyConfig(config("P:[mystery]"));
  assert.equal(unknownField.ok, false);
  assert.ok(unknownField.errors.some((e) => e.includes("mystery")));
  const noIdentity = validateVerifyConfig({ fields: [{ key: "qty" }], template: "Q:[qty]" });
  assert.equal(noIdentity.ok, false);
  assert.ok(noIdentity.errors.some((e) => e.includes("identity")));
  const dupKeys = validateVerifyConfig({ fields: [{ key: "part_no" }, { key: "part_no" }], template: "[part_no]" });
  assert.equal(dupKeys.ok, false);
  // codeType is free-form admin-entered text (2026-12: was the enum
  // qr|code128) — any non-empty string is accepted; only non-strings fail.
  assert.deepEqual(validateVerifyConfig({ ...config("[part_no]"), codeType: "pdf417" }), { ok: true, errors: [] });
  assert.deepEqual(validateVerifyConfig({ ...config("[part_no]"), codeType: "" }), { ok: true, errors: [] });
  const badCodeType = validateVerifyConfig({ ...config("[part_no]"), codeType: 42 });
  assert.equal(badCodeType.ok, false);
  const badFormat = validateVerifyConfig(config("P:[part_no(format?)][qty]"));
  assert.equal(badFormat.ok, false);
});

test("validate: role=\"custom\" is accepted; an empty role on a non-builtin key falls back to the key and is rejected", () => {
  // Custom (display only) — parsed + shown, never compared (BUG 2026-12-21:
  // remote SZ rule picked Custom but the old editor sent an empty role).
  assert.deepEqual(
    validateVerifyConfig({ fields: [{ key: "uis", role: "custom" }, { key: "print", role: "custom" }, { key: "part_no" }], template: "P:[part_no];UIS:[uis];PRINT:[print]" }),
    { ok: true, errors: [] }
  );
  // Empty role on a non-builtin key → roleOf() falls back to the key name.
  const emptyRole = validateVerifyConfig({ fields: [{ key: "uis" }, { key: "part_no" }], template: "P:[part_no];UIS:[uis]" });
  assert.equal(emptyRole.ok, false);
  assert.ok(emptyRole.errors.some((e) => e.includes('fields.uis: unknown role "uis"')));
});

test("dateCodeCompareKey reconciles week codes and exact dates", () => {
  // Week 50 of 2025 starts Monday 2025-12-15.
  assert.equal(dateCodeCompareKey("2550"), "20251208"); // week 50 of 2025 starts Mon 2025-12-08
  assert.equal(dateCodeCompareKey("2025-12-08"), "20251208");
  assert.equal(dateCodeCompareKey("20251215"), "20251215");
  assert.equal(dateCodeCompareKey("2550"), dateCodeCompareKey("2025-12-08"));
  assert.notEqual(dateCodeCompareKey("2549"), dateCodeCompareKey("2550"));
  assert.equal(dateCodeCompareKey("2550"), dateCodeCompareKey("2550"));
});

test("looseEqual: trim + case-insensitive, never equal when one side is empty", () => {
  assert.equal(looseEqual(" TW ", "tw"), true);
  assert.equal(looseEqual("", "TW"), false);
  assert.equal(looseEqual(null, null), false);
});

test("parse: generic date-pattern formats validate the captured shape", () => {
  const ok = parseLabelWithTemplate(
    tokenizeVerifyTemplate("D:[delivery_date(yyyy/mm/dd)]"),
    "D:2026/12/08"
  );
  assert.ok(ok.ok);
  assert.deepEqual(ok.parsed.values, { delivery_date: "2026/12/08" });
  // Wrong separator for the pattern → parse failure.
  const bad = parseLabelWithTemplate(
    tokenizeVerifyTemplate("D:[delivery_date(yyyy/mm/dd)]"),
    "D:2026-12-08"
  );
  assert.ok(!bad.ok);
  assert.equal(bad.error.field, "delivery_date");
});

test("validate: generic date-pattern formats are accepted on template fields", () => {
  const c = {
    fields: [{ key: "delivery_date", role: "custom" }, { key: "part_no" }],
    template: "P:[part_no];D:[delivery_date(yyyy/mm/dd)]",
  };
  assert.deepEqual(validateVerifyConfig(c), { ok: true, errors: [] });
  const badSep = validateVerifyConfig({
    ...c,
    template: "P:[part_no];D:[delivery_date(yyyy mm dd)]",
  });
  // Spaces are not valid pattern characters — the template itself fails to
  // tokenize (invalid field syntax), before format validation runs.
  assert.equal(badSep.ok, false);
});

test("dateCodeCompareKey compacts separator-ful exact dates", () => {
  assert.equal(dateCodeCompareKey("2026/12/08"), "20261208");
  assert.equal(dateCodeCompareKey("2026.12.08"), "20261208");
  assert.equal(dateCodeCompareKey("2026/12/08"), dateCodeCompareKey("2026-12-08"));
});

// ---------------------------------------------------------------------------
// Inline label_mapping lookup tokens (owner 2026-12-25): [@table] /
// [@table.field] — parsed like a field slot; the expected value resolves at
// compare time from the named table (miss → "skipped", never-block).
// ---------------------------------------------------------------------------

test("tokenize: inline lookup tokens [@table] / [@table.field], optional ? rides outside", () => {
  const tokens = tokenizeVerifyTemplate("X:[@CHANGDA-01-desc.customer_item_no];Y:[@lk_tbl]?");
  const lookup = tokens[1] as any;
  assert.equal(lookup.kind, "lookup");
  assert.equal(lookup.key, "@CHANGDA-01-desc.customer_item_no");
  assert.equal(lookup.table, "CHANGDA-01-desc");
  assert.equal(lookup.field, "customer_item_no");
  assert.equal(lookup.optional, false);
  const bare = tokens[3] as any;
  assert.equal(bare.kind, "lookup");
  assert.equal(bare.key, "@lk_tbl");
  assert.equal(bare.field, null);
  assert.equal(bare.optional, true);
  // Malformed inner keeps the tokenizer throw (save-time error).
  assert.throws(() => tokenizeVerifyTemplate("[@bad..x]"), /invalid field/);
  assert.throws(() => tokenizeVerifyTemplate("[@tbl.bad-field]"), /invalid field/);
});

test("parse: a lookup token consumes its slot like a field", () => {
  const tokens = tokenizeVerifyTemplate("P:[part_no];X:[@lk_tbl.desc];Q:[qty]");
  const result = parseLabelWithTemplate(tokens, "P:RK73B;X:電阻 0603;Q:1000");
  assert.ok(result.ok);
  assert.equal(result.parsed.values["@lk_tbl.desc"], "電阻 0603");
  // Optional lookup with the anchor missing → null (never an error).
  const opt = parseLabelWithTemplate(tokenizeVerifyTemplate("P:[part_no];X:[@lk_tbl]?"), "P:RK73B");
  assert.ok(opt.ok);
  assert.equal(opt.parsed.values["@lk_tbl"], null);
});

test("validate: lookup tokens need no field list entry; a lookup may stand in as the identity (owner 2026-12-25)", () => {
  // Lookup token beside a proper identity field → OK without listing it.
  assert.deepEqual(
    validateVerifyConfig({
      fields: [{ key: "part_no" }],
      template: "P:[part_no];X:[@lk_tbl.desc]",
    }),
    { ok: true, errors: [] }
  );
  // A template with ONLY lookup tokens is now VALID — the lookup stands in
  // as the identity via the table's reverse mapping (owner 2026-12-25).
  const onlyLookup = validateVerifyConfig({
    fields: [{ key: "qty" }],
    template: "Q:[qty];X:[@lk_tbl.desc]",
  });
  assert.deepEqual(onlyLookup, { ok: true, errors: [] });
  // A field token that is NOT an identity role, with no lookup → the
  // identity requirement still fires.
  const noIdentity = validateVerifyConfig({ fields: [{ key: "qty" }], template: "Q:[qty]" });
  assert.ok(noIdentity.errors.some((e) => e.includes("at least one identity field")));
  const none = validateVerifyConfig({ fields: [{ key: "qty" }], template: "literal only" });
  assert.ok(none.errors.some((e) => e.includes("no [field] tokens")));
});
