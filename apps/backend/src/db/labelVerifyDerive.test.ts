// Verify template derivation from a print_params QR expression (spec
// 2026-12-06-verify-template-derive-from-qr-param-design.md) — pure unit
// tests, no DB.

import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveVerifyTemplateFromExpression, effectiveDeriveConfig, validateVerifyConfigDraft } from "./labelVerifyDerive.js";
import {
  MAX_CODE_TYPE_LENGTH,
  validateVerifyConfig,
  dateCodeCompareKey,
  parseLabelWithTemplate,
  tokenizeVerifyTemplate,
  unshiftOffsetPatternValues,
} from "./labelVerify.js";

test("derive: flat prefix-marker expression mirrors into a template", () => {
  const r = deriveVerifyTemplateFromExpression("P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)];C:[batch_ref]");
  assert.ok(r.ok);
  assert.equal(r.derived.template, "P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)];C:[batch_ref]");
  assert.deepEqual(r.derived.fields, [
    { key: "part_no" },
    { key: "qty" },
    { key: "date_code" },
    { key: "batch_ref", role: "custom" },
  ]);
});

test("derive: delimiter style + literal-only suffix", () => {
  const r = deriveVerifyTemplateFromExpression("[cus_item_no]#P#[lot_code]#[qty] PCS");
  assert.ok(r.ok);
  assert.equal(r.derived.template, "[cus_item_no]#P#[lot_code]#[qty] PCS");
  assert.deepEqual(r.derived.fields, [
    { key: "cus_item_no" },
    { key: "lot_code" },
    { key: "qty" },
  ]);
});

test("derive: transform names carry over as format specifiers", () => {
  const r = deriveVerifyTemplateFromExpression("[part_no]-[delivery_date(yymmdd)]-[print_date(slashDate)]");
  assert.ok(r.ok);
  assert.equal(r.derived.template, "[part_no]-[delivery_date(yymmdd)]-[print_date(slashDate)]");
});

test("derive: untransformed [date_code] auto-fills the yyww format", () => {
  const r = deriveVerifyTemplateFromExpression("P:[part_no];DC:[date_code]");
  assert.ok(r.ok);
  assert.equal(r.derived.template, "P:[part_no];DC:[date_code(yyww)]");
});

test("derive: date pattern with a day offset carries the offset into the format specifier", () => {
  const r = deriveVerifyTemplateFromExpression("P:[part_no];DC:[date_code(yyyymmdd,364)]");
  assert.ok(r.ok);
  assert.equal(r.derived.template, "P:[part_no];DC:[date_code(yyyymmdd,364)]");
  // +364 normalizes to 364; a negative offset keeps its sign.
  const plus = deriveVerifyTemplateFromExpression("[delivery_date(yyyy-mm-dd,+364)]");
  assert.ok(plus.ok);
  assert.equal(plus.derived.template, "[delivery_date(yyyy-mm-dd,364)]");
  const neg = deriveVerifyTemplateFromExpression("[delivery_date(yyyy/mm/dd,-7)]");
  assert.ok(neg.ok);
  assert.equal(neg.derived.template, "[delivery_date(yyyy/mm/dd,-7)]");
  // The derived template passes the standard verify validation.
  assert.deepEqual(validateVerifyConfig(r.derived), { ok: true, errors: [] });
});

test("derive: offset round trip — the printed value parses back and un-shifts to the underlying date", () => {
  const r = deriveVerifyTemplateFromExpression("P:[part_no];DC:[date_code(yyyymmdd,364)]");
  assert.ok(r.ok);
  const tokens = tokenizeVerifyTemplate(r.derived.template);
  // Printed render for canonical date_code 2648 (YYWW base): the week's
  // Monday 2026-11-23 + 364 days → 2027-11-22, cross-year (render vector in
  // labelPrintMapping.test.ts). The scan re-parses the shifted date, then
  // the offset unwinds to the underlying date before compare.
  const parsed = parseLabelWithTemplate(tokens, "P:ABC;DC:20271122");
  assert.ok(parsed.ok);
  unshiftOffsetPatternValues(tokens, parsed.parsed.values);
  assert.equal(parsed.parsed.values.date_code, "2026-11-23");
  // The underlying date compares equal to the canonical YYWW week code.
  assert.equal(dateCodeCompareKey(parsed.parsed.values.date_code), dateCodeCompareKey("2648"));
});

test("derive: yyww transform maps to the verify yyww format", () => {
  const r = deriveVerifyTemplateFromExpression("31071[delivery_date(yyww)]-[cus_item_no]");
  assert.ok(r.ok);
  assert.equal(r.derived.template, "31071[delivery_date(yyww)]-[cus_item_no]");
  assert.deepEqual(r.derived.fields, [
    { key: "delivery_date", role: "custom" },
    { key: "cus_item_no" },
  ]);
  // The derived template passes the standard verify validation (yyww is a
  // known FORMAT_PATTERNS entry).
  assert.deepEqual(validateVerifyConfig({ ...r.derived }), { ok: true, errors: [] });
  // The printed value parses back under the derived template and compares
  // through dateCodeCompareKey (week code vs exact date reconcile).
  const tokens = tokenizeVerifyTemplate(r.derived.template);
  const parsed = parseLabelWithTemplate(tokens, "310712649-CUST-1");
  assert.ok(parsed.ok);
  assert.equal(parsed.parsed.values.delivery_date, "2649");
  assert.equal(parsed.parsed.values.cus_item_no, "CUST-1");
  assert.equal(dateCodeCompareKey(parsed.parsed.values.delivery_date), dateCodeCompareKey("2649"));
});

test("derive: non-invertible structures are rejected with a named error", () => {
  const pipe = deriveVerifyTemplateFromExpression("[pipejoin('#',cus_item_no,'P',lot_code,qty)]");
  assert.equal(pipe.ok, false);
  assert.match(pipe.error, /pipejoin/);
  const seq = deriveVerifyTemplateFromExpression("[seq(run)];[part_no]");
  assert.equal(seq.ok, false);
  assert.match(seq.error, /seq/);
  // slice cuts characters away — no inverse parse; same rejection.
  const slice = deriveVerifyTemplateFromExpression("[slice(cus_item_no,-3)]");
  assert.equal(slice.ok, false);
  assert.match(slice.error, /slice/);
  // Persistent counter scopes are engine counters too — same rejection.
  const counter = deriveVerifyTemplateFromExpression("[seq(counter:changda_daily_serial,3)];[part_no]");
  assert.equal(counter.ok, false);
  assert.match(counter.error, /seq/);
  const dup = deriveVerifyTemplateFromExpression("[part_no];[part_no]");
  assert.equal(dup.ok, false);
  assert.match(dup.error, /twice/);
  const literal = deriveVerifyTemplateFromExpression("JUST-LITERALS");
  assert.equal(literal.ok, false);
  assert.match(literal.error, /no \[field\]/);
  const badSyntax = deriveVerifyTemplateFromExpression("P:[part_no");
  assert.equal(badSyntax.ok, false);
  assert.match(badSyntax.error, /expression:/);
});

test("effectiveDeriveConfig: auto-matched roles and validates the result", () => {
  const base = { source: "derive", qrParam: "qrcode1" };
  const params = { qrcode1: "P:[part_no];Q:[qty];X:[order_no]" };
  // order_no is not a builtin role name → derives as custom (display-only).
  const plain = effectiveDeriveConfig(base as never, params);
  assert.ok("config" in plain);
  assert.deepEqual(plain.config.fields, [{ key: "part_no" }, { key: "qty" }, { key: "order_no", role: "custom" }]);
});

test("effectiveDeriveConfig: missing param / non-derivable expression degrade", () => {
  const missing = effectiveDeriveConfig({ source: "derive", qrParam: "nope" } as never, { qrcode1: "[part_no]" });
  assert.ok(!("config" in missing));
  const pipe = effectiveDeriveConfig({ source: "derive", qrParam: "qrcode1" } as never, {
    qrcode1: "[pipejoin('#',part_no,qty)]",
  });
  assert.ok(!("config" in pipe));
});

test("validateVerifyConfigDraft: derive shape validates against the draft print_params", () => {
  const config = { source: "derive", qrParam: "qrcode1" };
  const good = validateVerifyConfigDraft(config, { qrcode1: "P:[part_no];Q:[qty]" });
  assert.equal(good.ok, true);
  assert.equal(good.derivedTemplate, "P:[part_no];Q:[qty]");

  const noParam = validateVerifyConfigDraft(config, { other: "[part_no]" });
  assert.equal(noParam.ok, false);
  assert.ok(noParam.errors[0]!.includes("qrcode1"));

  const pipejoin = validateVerifyConfigDraft(config, { qrcode1: "[pipejoin('#',part_no)]" });
  assert.equal(pipejoin.ok, false);

  const noPrintParams = validateVerifyConfigDraft(config, undefined);
  assert.equal(noPrintParams.ok, true); // shape-only without mapping context

  // fieldRoles was removed 2026-12-07 — any occurrence is an unknown key
  // error (there are no legacy rows carrying it; verified across warehouses).
  const fieldRoles = validateVerifyConfigDraft({ ...config, fieldRoles: { part_no: "mystery" } }, {
    qrcode1: "P:[part_no]",
  });
  assert.equal(fieldRoles.ok, false);
  assert.match(fieldRoles.errors[0]!, /fieldRoles/);
});

test("validateVerifyConfigDraft: manual shape delegates unchanged", () => {
  const manual = { fields: [{ key: "part_no" }], template: "P:[part_no]" };
  assert.deepEqual(validateVerifyConfigDraft(manual, { qrcode1: "[part_no]" }), {
    ok: true,
    errors: [],
  });
});

test("codeType: length cap is a save error, never a silent truncation", () => {
  const ok = validateVerifyConfigDraft(
    { fields: [{ key: "part_no" }], template: "P:[part_no]", codeType: "d".repeat(MAX_CODE_TYPE_LENGTH) },
    undefined
  );
  assert.equal(ok.ok, true);
  const over = validateVerifyConfigDraft(
    { fields: [{ key: "part_no" }], template: "P:[part_no]", codeType: "d".repeat(MAX_CODE_TYPE_LENGTH + 1) },
    undefined
  );
  assert.equal(over.ok, false);
  assert.match(over.errors[0]!, /32 characters/);
});

test("derive: generic date-pattern transforms mirror to themselves", () => {
  const result = deriveVerifyTemplateFromExpression("[part_no];[delivery_date(yyyy/mm/dd)]");
  assert.ok(result.ok);
  assert.equal(result.derived.template, "[part_no];[delivery_date(yyyy/mm/dd)]");
  assert.deepEqual(result.derived.fields, [{ key: "part_no" }, { key: "delivery_date", role: "custom" }]);
  // The mirrored template passes the same validation as a hand-typed one.
  assert.deepEqual(validateVerifyConfig({ ...result.derived }), { ok: true, errors: [] });
});

// Admin draft validator: a manual template with inline lookup tokens passes
// (owner 2026-12-25) — the draft path validates the same as the stored one.
test("validateVerifyConfigDraft: manual template with inline [@table.field] tokens", () => {
  assert.deepEqual(
    validateVerifyConfigDraft(
      { fields: [{ key: "part_no" }, { key: "qty" }], template: "P:[part_no];X:[@CHANGDA-01-desc.customer_item_no];Q:[qty]" },
      { qrcode1: "P:[part_no];Q:[qty]" }
    ),
    { ok: true, errors: [] }
  );
});
