// Route-level tests for /admin/label-mapping CRUD (owner 2026-12-08):
// list/get/create/update/delete with the content-shape validation. Dynamic
// app import so DATABASE_URL points at the test DB first (same pattern as
// custItemLookup.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";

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

function authed(method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("label-mapping CRUD: create → list → get → update → delete", async () => {
  await reseed(client);
  const created = await authed("POST", "/admin/label-mapping", {
    name: "rt_names",
    description: "route test",
    content: { "TE-1": "電阻", "TE-2": { partName: "電容" } },
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.name, "rt_names");

  const list = await authed("GET", "/admin/label-mapping");
  assert.equal(list.status, 200);
  assert.ok((await list.json()).mappings.some((m: { name: string }) => m.name === "rt_names"));

  const got = await authed("GET", "/admin/label-mapping/rt_names");
  assert.equal(got.status, 200);
  assert.equal((await got.json()).content["TE-1"], "電阻");

  const updated = await authed("PUT", "/admin/label-mapping/rt_names", {
    content: { "TE-1": "電阻 V2" },
    description: null,
  });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).content["TE-1"], "電阻 V2");

  const removed = await authed("DELETE", "/admin/label-mapping/rt_names");
  assert.equal(removed.status, 204);
  const gone = await authed("GET", "/admin/label-mapping/rt_names");
  assert.equal(gone.status, 404);
});

test("label-mapping validation: bad name / bad content / duplicate name → 400/409", async () => {
  await reseed(client);
  const badName = await authed("POST", "/admin/label-mapping", { name: "bad name!", content: {} });
  assert.equal(badName.status, 400);

  const badContent = await authed("POST", "/admin/label-mapping", {
    name: "rt_bad",
    content: { A: [1, 2] },
  });
  assert.equal(badContent.status, 400);

  const first = await authed("POST", "/admin/label-mapping", { name: "rt_dup", content: {} });
  assert.equal(first.status, 201);
  const dup = await authed("POST", "/admin/label-mapping", { name: "rt_dup", content: {} });
  assert.equal(dup.status, 409);

  const badPut = await authed("PUT", "/admin/label-mapping/rt_dup", { content: { A: { nested: { x: 1 } } } });
  assert.equal(badPut.status, 400);
});

test("label-mapping: keyFields declaration round-trips; content-only PUT keeps it", async () => {
  await reseed(client);
  const created = await authed("POST", "/admin/label-mapping", {
    name: "rt_typed",
    keyFields: ["wcl_item_no", "po_no"],
    content: { "TE-9|PO-1": "電感" },
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.deepEqual(body.keyFields, ["wcl_item_no", "po_no"]);

  // Content-only PUT keeps the declaration untouched.
  const okContent = await authed("PUT", "/admin/label-mapping/rt_typed", {
    content: { "TE-9|PO-1": "電感 V2" },
  });
  assert.equal(okContent.status, 200);
  const after = await okContent.json();
  assert.deepEqual(after.keyFields, ["wcl_item_no", "po_no"]);
  assert.equal(after.content["TE-9|PO-1"], "電感 V2");

  // Bad keyFields → 400.
  assert.equal((await authed("POST", "/admin/label-mapping", { name: "rt_bad2", keyFields: ["nope"], content: {} })).status, 400);
  assert.equal((await authed("POST", "/admin/label-mapping", { name: "rt_bad3", keyFields: "wcl_item_no", content: {} })).status, 400);
});

test("label-mapping: value_fields declaration round-trips; declared content shape enforced (owner 2026-12-18)", async () => {
  await reseed(client);
  const created = await authed("POST", "/admin/label-mapping", {
    name: "rt_multi",
    keyFields: ["wcl_item_no"],
    valueFields: ["partName", "code"],
    content: { "TE-1": { partName: "電阻", code: "C-1" } },
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.deepEqual(body.valueFields, ["partName", "code"]);

  // Declared mode rejects scalar / string-encoded-object values (the admin
  // flatten bug) and undeclared entries.
  assert.equal(
    (await authed("PUT", "/admin/label-mapping/rt_multi", { content: { "TE-1": "電阻" } })).status,
    400
  );
  assert.equal(
    (await authed("PUT", "/admin/label-mapping/rt_multi", { content: { "TE-1": '{"partName":"電阻"}' } })).status,
    400
  );
  assert.equal(
    (await authed("PUT", "/admin/label-mapping/rt_multi", { content: { "TE-1": { nope: "x" } } })).status,
    400
  );

  // Partial entries pass; the declaration round-trips through a content-only PUT.
  const okContent = await authed("PUT", "/admin/label-mapping/rt_multi", {
    content: { "TE-1": { code: "C-2" } },
  });
  assert.equal(okContent.status, 200);
  const after = await okContent.json();
  assert.deepEqual(after.valueFields, ["partName", "code"]);
  assert.deepEqual(after.content["TE-1"], { code: "C-2" });

  // Clearing the declaration (valueFields: []) puts the table back in
  // scalar mode — object values stay stored (legacy shape) until rewritten.
  const cleared = await authed("PUT", "/admin/label-mapping/rt_multi", { valueFields: [] });
  assert.equal(cleared.status, 200);
  const scalarMode = await authed("GET", "/admin/label-mapping/rt_multi");
  assert.deepEqual((await scalarMode.json()).valueFields, []);

  // Bad declarations → 400: duplicate / "|" separator / blank names.
  assert.equal((await authed("POST", "/admin/label-mapping", { name: "rt_bad4", valueFields: ["a", "a"], content: {} })).status, 400);
  assert.equal((await authed("POST", "/admin/label-mapping", { name: "rt_bad5", valueFields: ["a|b"], content: {} })).status, 400);
  assert.equal((await authed("POST", "/admin/label-mapping", { name: "rt_bad6", valueFields: [""], content: {} })).status, 400);
});
