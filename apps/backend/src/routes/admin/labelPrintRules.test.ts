// Route-level tests for the label-print-rules verify settings (spec
// 2026-12-04-label-verify-template-decode-design.md): the validate-verify
// endpoint (grammar + sample trial parse) and the CRUD round-trip of
// verify_config (normalize hook rejects broken templates at save).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
});

function post(path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patch(path: string, body: unknown) {
  return app.request(path, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_CONFIG = {
  fields: [{ key: "part_no" }, { key: "qty" }],
  template: "P:[part_no];Q:[qty]",
  codeField: "qty",
  codeType: "qr",
};

test("validate-verify: syntax ok + sample trial parse returns the per-field table", async () => {
  const res = await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: VALID_CONFIG,
    sample: "P:640385-8;Q:2000",
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.parsed, { part_no: "640385-8", qty: "2000" });
});

test("validate-verify: parse failure surfaces the field + message", async () => {
  const res = await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: VALID_CONFIG,
    sample: "P:640385-8;X:2000",
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.ok(body.errors.length > 0);
});

test("validate-verify: grammar errors (unknown field / no identity field)", async () => {
  const unknownField = await (await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: { ...VALID_CONFIG, template: "P:[mystery]" },
  })).json();
  assert.equal(unknownField.ok, false);

  const noIdentity = await (await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: { fields: [{ key: "qty" }], template: "Q:[qty]" },
  })).json();
  assert.equal(noIdentity.ok, false);
});

test("CRUD: a broken verify_config is rejected at save; a valid one round-trips", async () => {
  const create = await app.request("/admin/label-print-rules", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "verify-rule",
      labelType: "item",
      labelSource: "external",
      conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-*" }] },
      printTemplateId: "tpl-x",
      verifyConfig: VALID_CONFIG,
    }),
  });
  assert.equal(create.status, 201);
  const rule = (await create.json()) as { id: string; verifyConfig: unknown };
  assert.deepEqual(rule.verifyConfig, VALID_CONFIG);

  // A template referencing a field outside the list must never save.
  const bad = await patch(`/admin/label-print-rules/${rule.id}`, {
    verifyConfig: { ...VALID_CONFIG, template: "P:[not_listed]" },
  });
  assert.equal(bad.status, 400);

  // Clearing verify_config → null (legacy raw-match fallback).
  const cleared = await patch(`/admin/label-print-rules/${rule.id}`, { verifyConfig: null });
  assert.equal(cleared.status, 200);
  const after = await (await app.request(`/admin/label-print-rules/${rule.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json();
  assert.equal(after.verifyConfig, null);
});

test("validate-verify: derive drafts derive from the draft print_params and trial-parse", async () => {
  const printParams = { qrcode1: "P:[part_no];Q:[qty];DC:[date_code]" };
  const derive = { source: "derive", qrParam: "qrcode1" };

  // No sample: returns the derived template + derived field list.
  const preview = await (await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: derive,
    printParams,
  })).json();
  assert.equal(preview.ok, true);
  assert.equal(preview.derivedTemplate, "P:[part_no];Q:[qty];DC:[date_code(yyww)]");
  assert.deepEqual(
    preview.derivedFields.map((f: any) => [f.key, f.role]),
    [["part_no", "part_no"], ["qty", "qty"], ["date_code", "date_code"]]
  );

  // With sample: the trial parse runs against the DERIVED template.
  const trial = await (await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: derive,
    printParams,
    sample: "P:640385-8;Q:2000;DC:2550",
  })).json();
  assert.equal(trial.ok, true);
  assert.deepEqual(trial.parsed, { part_no: "640385-8", qty: "2000", date_code: "2550" });

  // A non-derivable expression refuses with a named error.
  const pipe = await (await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: derive,
    printParams: { qrcode1: "[pipejoin('#',part_no,qty)]" },
  })).json();
  assert.equal(pipe.ok, false);
  assert.match(pipe.errors[0], /pipejoin/);

  // A designated param missing from the mapping is an error.
  const missing = await (await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: derive,
    printParams: { other: "[part_no]" },
  })).json();
  assert.equal(missing.ok, false);

  // fieldRoles overrides were removed 2026-12-07 — the old shape is an
  // unknown-key error at validate/save.
  const overridden = await (await post("/admin/label-print-rules/validate-verify", {
    verifyConfig: { ...derive, fieldRoles: { part_no: "wcl_item_no" } },
    printParams,
  })).json();
  assert.equal(overridden.ok, false);
  assert.match(overridden.errors[0], /fieldRoles/);
});

test("CRUD: a derive verify_config round-trips; saving without print_params is a 400", async () => {
  const deriveConfig = { source: "derive", qrParam: "qrcode1", codeType: "qr" };
  const bad = await post("/admin/label-print-rules", {
    name: "derive-rule",
    labelType: "item",
    labelSource: "internal",
    conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-*" }] },
    printTemplateId: "tpl-x",
    verifyConfig: deriveConfig,
  });
  assert.equal(bad.status, 400); // derive requires print_params in the request

  const create = await app.request("/admin/label-print-rules", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "derive-rule",
      labelType: "item",
      labelSource: "internal",
      conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-*" }] },
      printTemplateId: "tpl-x",
      printParams: { qrcode1: "P:[part_no];Q:[qty]" },
      verifyConfig: { ...deriveConfig, qrParam: "  qrcode1  " },
    }),
  });
  assert.equal(create.status, 201);
  const rule = (await create.json()) as { id: string; verifyConfig: Record<string, unknown> };
  assert.equal(rule.verifyConfig.source, "derive");
  assert.equal(rule.verifyConfig.qrParam, "qrcode1"); // trimmed

  // Editing the mapping to a non-derivable expression is allowed (verify
  // degrades at runtime) — but a derive save against it is rejected.
  const badPipe = await patch(`/admin/label-print-rules/${rule.id}`, {
    printParams: { qrcode1: "[pipejoin('#',part_no)]" },
    verifyConfig: deriveConfig,
  });
  assert.equal(badPipe.status, 400);
});

test("CRUD: codeType over the length cap is a save error", async () => {
  const res = await post("/admin/label-print-rules", {
    name: "code-type-cap",
    labelType: "item",
    labelSource: "external",
    conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-*" }] },
    printTemplateId: "tpl-x",
    verifyConfig: { ...VALID_CONFIG, codeType: "d".repeat(33) },
  });
  assert.equal(res.status, 400);
  // The CRUD hooks throw HTTPException — the body is the plain message.
  const body = await res.text();
  assert.match(body, /codeType/);
});

test("CRUD: codeType is free-form text — trimmed at save, blank → null", async () => {
  // Any non-empty string round-trips (was the qr|code128 enum before 2026-12).
  const create = await app.request("/admin/label-print-rules", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "verify-rule-freetext",
      labelType: "item",
      labelSource: "external",
      conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "match", value: "SO-*" }] },
      printTemplateId: "tpl-x",
      verifyConfig: { ...VALID_CONFIG, codeType: "  datamatrix  " },
    }),
  });
  assert.equal(create.status, 201);
  const rule = (await create.json()) as { id: string; verifyConfig: { codeType: string | null } };
  assert.equal(rule.verifyConfig.codeType, "datamatrix");

  // Whitespace-only → stored as null (inert; the PDA prompt falls back generic).
  const blank = await patch(`/admin/label-print-rules/${rule.id}`, {
    verifyConfig: { ...VALID_CONFIG, codeType: "   " },
  });
  assert.equal(blank.status, 200);
  const after = await (await app.request(`/admin/label-print-rules/${rule.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json() as { verifyConfig: { codeType: string | null } };
  assert.equal(after.verifyConfig.codeType, null);
});
