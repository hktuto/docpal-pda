// Route-level tests for POST /admin/shelves/batch-import — in-file duplicate
// codes are reported as skipped rows instead of failing the whole tx with a
// unique-violation 500 (found via a real 6楼库位 import with repeated codes).

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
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
  token = (await res.json()).token as string;
});

beforeEach(async () => {
  await reseed(client);
});

function req(path: string, init?: RequestInit) {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init?.headers },
  });
}

test("batch import: duplicate code inside the payload is skipped, valid rows still commit", async () => {
  const shelves = [
    { code: "IMP-DUP-1", displayName: "first" },
    { code: "IMP-DUP-1", displayName: "second" },
    { code: "IMP-DUP-2", displayName: "ok" },
  ];
  const res = await req("/admin/shelves/batch-import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shelves }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { created: number; skipped: number; errors: { code: string; message: string }[] };
  assert.equal(body.created, 2);
  assert.equal(body.skipped, 1);
  assert.deepEqual(body.errors, [{ code: "IMP-DUP-1", message: "duplicate code in import file" }]);
});
