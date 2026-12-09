// Route-level tests for the Custom Print Label print archive
// (/admin/custom-label-prints — owner 2026-12-09): same-hash reuse, order_no
// overlap 409, list/get/delete. Dynamic app import so DATABASE_URL points at
// the test DB first (same pattern as custItemLookup.test.ts).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

const PAYLOAD = { smalllabel: [{ reelno: "71279W51000001" }], boxLabels: [{ page: "1" }] };

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
  await client.db.execute(sql`DELETE FROM custom_label_prints`);
});

interface ApiResult {
  status: number;
  body: any;
}

async function call(method: string, path: string, body?: unknown): Promise<ApiResult> {
  const res = await app.request(`/admin/custom-label-prints${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // 404 HTTPException answers are plain text — parse only JSON bodies.
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, body: parsed };
}

async function create(over: Record<string, unknown> = {}): Promise<ApiResult> {
  return call("POST", "", {
    orderNos: ["HK2612-0001"],
    contentHash: "hash-1",
    filename: "20261201_PC1.csv",
    payload: PAYLOAD,
    serialStart: 1,
    labelCount: 1,
    ...over,
  });
}

test("create → 201; same content hash → 200 reuse (no duplicate row)", async () => {
  const first = await create();
  assert.equal(first.status, 201);
  assert.equal(first.body.mode, "created");
  assert.equal(first.body.record.createdBy, "admin");

  const again = await create();
  assert.equal(again.status, 200);
  assert.equal(again.body.mode, "reuse");
  assert.equal(again.body.record.id, first.body.record.id);

  // Different hash but the SAME order_no → 409 with the blocking record.
  const conflict = await create({ contentHash: "hash-2", orderNos: ["HK2612-0002", "HK2612-0001"] });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, "order_already_printed");
  assert.equal(conflict.body.record.id, first.body.record.id);
  assert.ok(conflict.body.record.createdDate);

  // Different hash, disjoint order_nos → new batch.
  const other = await create({ contentHash: "hash-3", orderNos: ["SZ2612-0009"] });
  assert.equal(other.status, 201);

  const list = await call("GET", "");
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 2);
  // newest first, no payload column in the list
  assert.equal(list.body[0].id, other.body.record.id);
  assert.equal(list.body[0].payload, undefined);
  assert.deepEqual(list.body[0].orderNos, ["SZ2612-0009"]);
  assert.equal(list.body[0].serialStart, 1);
  assert.equal(list.body[0].labelCount, 1);

  // idempotent cleanup for the later blocks
  await client.db.execute(sql`DELETE FROM custom_label_prints`);
});

test("delete releases the order_no lock — re-upload allowed", async () => {
  const first = await create();
  assert.equal(first.status, 201);
  assert.equal((await create({ contentHash: "hash-2" })).status, 409);

  assert.equal((await call("DELETE", `/${first.body.record.id}`)).status, 200);
  assert.equal((await call("DELETE", `/${first.body.record.id}`)).status, 404);

  const again = await create({ contentHash: "hash-2" });
  assert.equal(again.status, 201);
  await client.db.execute(sql`DELETE FROM custom_label_prints`);
});

test("GET /:id returns the full payload; validation errors are 400", async () => {
  const created = await create({ serialStart: 51, labelCount: 3 });
  const id = created.body.record.id;
  const full = await call("GET", `/${id}`);
  assert.equal(full.status, 200);
  assert.deepEqual(full.body.payload, PAYLOAD);
  assert.equal(full.body.serialStart, 51);
  assert.equal((await call("GET", "/missing-id")).status, 404);

  for (const bad of [
    { orderNos: [], contentHash: "x", payload: PAYLOAD, serialStart: 1, labelCount: 1 },
    { orderNos: ["A"], contentHash: "", payload: PAYLOAD, serialStart: 1, labelCount: 1 },
    { orderNos: ["A"], contentHash: "x", payload: {}, serialStart: 1, labelCount: 1 },
    { orderNos: ["A"], contentHash: "x", payload: PAYLOAD, serialStart: -1, labelCount: 1 },
    { orderNos: ["A"], contentHash: "x", payload: PAYLOAD, serialStart: 1, labelCount: "x" },
  ]) {
    assert.equal((await call("POST", "", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call("POST", "/resolve", { orderNos: ["A"], contentHash: "x" })).status, 200);
  assert.equal((await call("POST", "/resolve", { orderNos: [], contentHash: "x" })).status, 400);
  await client.db.execute(sql`DELETE FROM custom_label_prints`);
});

test("resolve: reuse beats conflict; conflict reports the newest blocking record", async () => {
  const a = await create({ orderNos: ["A1"], contentHash: "hA", serialStart: 1 });
  const b = await create({ orderNos: ["B1"], contentHash: "hB", serialStart: 10 });
  assert.ok(a.status === 201 && b.status === 201);

  // same hash → reuse even though other orders exist
  const reuse = await call("POST", "/resolve", { orderNos: ["A1", "ZZ"], contentHash: "hA" });
  assert.equal(reuse.body.mode, "reuse");
  assert.equal(reuse.body.record.id, a.body.record.id);

  // overlap (not the hash) → conflict with the newest record
  const conflict = await call("POST", "/resolve", { orderNos: ["B1"], contentHash: "hC" });
  assert.equal(conflict.body.mode, "conflict");
  assert.equal(conflict.body.record.id, b.body.record.id);

  const fresh = await call("POST", "/resolve", { orderNos: ["C1"], contentHash: "hC" });
  assert.equal(fresh.body.mode, "new");
  assert.equal(fresh.body.record, null);
  await client.db.execute(sql`DELETE FROM custom_label_prints`);
});
