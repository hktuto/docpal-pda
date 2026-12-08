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

test("label-mapping: keyField/fields declarations round-trip and gate the content shape", async () => {
  await reseed(client);
  const created = await authed("POST", "/admin/label-mapping", {
    name: "rt_typed",
    keyField: "wcl_item_no",
    fields: ["partName"],
    content: { "TE-9": { partName: "電感" } },
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(body.keyField, "wcl_item_no");
  assert.deepEqual(body.fields, ["partName"]);

  // Content violating the declared fields → 400.
  const badContent = await authed("PUT", "/admin/label-mapping/rt_typed", {
    content: { "TE-9": "電感" },
  });
  assert.equal(badContent.status, 400);

  // Content-only PUT keeps the declaration untouched.
  const okContent = await authed("PUT", "/admin/label-mapping/rt_typed", {
    content: { "TE-9": { partName: "電感 V2" } },
  });
  assert.equal(okContent.status, 200);
  const after = await okContent.json();
  assert.equal(after.keyField, "wcl_item_no");
  assert.deepEqual(after.fields, ["partName"]);
  assert.equal(after.content["TE-9"].partName, "電感 V2");

  // Bad keyField / fields → 400.
  assert.equal((await authed("POST", "/admin/label-mapping", { name: "rt_bad2", keyField: "nope", content: {} })).status, 400);
  assert.equal((await authed("POST", "/admin/label-mapping", { name: "rt_bad3", fields: ["ok", "bad!"], content: {} })).status, 400);
});
