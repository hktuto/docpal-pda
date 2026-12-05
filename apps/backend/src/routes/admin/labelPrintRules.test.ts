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
