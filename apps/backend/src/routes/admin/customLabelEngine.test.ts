// Route-level tests for the Custom Print Label engine flow (owner
// 2026-12-23): /admin/custom-label-prints/generate runs uploaded CSV rows
// through the picked label_print_rules (custom_inner / custom_outer) — CSV
// column resolve, MPQ chunking (non-divisible → 400 with part+mpq+qty), seq
// counter serials (weekly reset) — plus the v2 archive: same-hash reuse,
// order_no 409, cell-level row edit (same count keeps serials, grown count
// appends fresh serials, legacy payloads stay reprint-only).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { parts } from "../../db/schema/index.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

const HEADER = ["單號", "物料號", "數量", "LOTNO"];
const P1 = "CUSTOM-ENGINE-P1";
const P2 = "CUSTOM-ENGINE-P2";

const ROWS = [
  { 單號: "HK2612-0901", 物料號: P1, 數量: "4000", LOTNO: "L1" }, // 500 mpq → 8 chunks
  { 單號: "HK2612-0901", 物料號: P2, 數量: "750", LOTNO: "L2" }, // 250 mpq → 3 chunks
];

const INNER_PARAMS = {
  inv_no: "[單號]",
  order_no_shared: "[order_no]",
  part: "[物料號]",
  lot: "[LOTNO]",
  lot_upper: "[LOTNO(upper)]",
  part_no: "[part_no]",
  qty: "[qty]",
  reel: "71279[seq(counter:custom_label_weekly_serial,6)]",
};

const OUTER_PARAMS = {
  inv: "[單號]",
  part: "[物料號]",
  page: "[page]",
  total: "[total]",
};

const COUNTER_KEY = "custom_label_weekly_serial";

interface ApiResult {
  status: number;
  body: any;
}

async function call(method: string, path: string, body?: unknown): Promise<ApiResult> {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, body: parsed };
}

async function createRule(labelType: string, templateId: string, printParams: unknown): Promise<string> {
  const res = await call("POST", "/admin/label-print-rules", {
    name: `custom-engine-${labelType}`,
    labelType,
    conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "eq", value: "__never__" }] },
    printTemplateId: templateId,
    printParams,
    labelSource: "internal",
    active: true,
  });
  assert.equal(res.status, 201, `rule create failed: ${JSON.stringify(res.body)}`);
  return res.body.id;
}

async function counterValue(): Promise<number> {
  const res = await client.db.execute(
    sql`SELECT value FROM seq_counters WHERE key = ${COUNTER_KEY}`
  );
  const rows = (res as unknown as { rows: { value: number }[] }).rows ?? (res as unknown as { value: number }[]);
  return Number(rows[0].value);
}

async function resetCounter(value: number, lastResetOn: string | null): Promise<void> {
  await client.db.execute(
    sql`UPDATE seq_counters SET value = ${value}, last_reset_on = ${lastResetOn} WHERE key = ${COUNTER_KEY}`
  );
}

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
  await client.db.execute(sql`DELETE FROM label_print_rules WHERE name LIKE 'custom-engine-%'`);
  await client.db
    .insert(parts)
    .values([
      { id: "part-engine-1", brand: "BVS", partNo: "PN-1", wclItemNo: P1, mpq: "500" },
      { id: "part-engine-2", brand: "BVS", partNo: "PN-2", wclItemNo: P2, mpq: "250" },
    ])
    .onConflictDoNothing();
  await resetCounter(0, null);
});

test("rule CRUD accepts custom_inner / custom_outer label types; plain types reject unknown CSV fields", async () => {
  // Custom rules may reference CSV columns not in the catalog (validated
  // against the real upload header at generate time).
  const custom = await call("POST", "/admin/label-print-rules", {
    name: "custom-engine-any",
    labelType: "custom_inner",
    conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "eq", value: "__never__" }] },
    printTemplateId: "a4-lwxy-3-4",
    printParams: { x: "[某CSV欄]" },
    labelSource: "internal",
  });
  assert.equal(custom.status, 201);
  // Picking rules keep D7 strictness.
  const strict = await call("POST", "/admin/label-print-rules", {
    name: "custom-engine-strict",
    labelType: "item",
    conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "eq", value: "__never__" }] },
    printTemplateId: "a4-lwxy-3-4",
    printParams: { x: "[某CSV欄]" },
    labelSource: "internal",
  });
  assert.equal(strict.status, 400);
  assert.match(String(strict.body?.message ?? strict.body), /unknown field/);
});

test("generate: CSV resolve + MPQ chunking + serial block + transforms + engine page/total", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const outerId = await createRule("custom_outer", "rohs-7", OUTER_PARAMS);
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: ROWS,
    innerRuleId: innerId,
    outerRuleId: outerId,
    filename: "engine.csv",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { payload, orderNos, labelCount, serialStart } = res.body;
  assert.deepEqual(orderNos, ["HK2612-0901"]);
  assert.equal(labelCount, 11); // 8 + 3 chunk rows
  assert.equal(serialStart, 1);

  assert.equal(payload.version, 2);
  assert.deepEqual(payload.header, HEADER);
  assert.equal(payload.rows.length, 11);
  assert.equal(payload.inner.templateId, "a4-lwxy-3-4");
  assert.equal(payload.outer.templateId, "rohs-7");
  assert.deepEqual(payload.inner.serials, [{ key: COUNTER_KEY, blocks: [{ start: 1, count: 11 }] }]);

  // CSV columns resolve verbatim; qty is the chunk qty; part_no enriched.
  // order_no (shared name) renders the 單號 value — same as [單號].
  assert.deepEqual(
    { ...payload.inner.rendered[0], page: undefined, total: undefined, show_tail_box: undefined },
    { inv_no: "HK2612-0901", order_no_shared: "HK2612-0901", part: P1, lot: "L1", lot_upper: "L1", part_no: "PN-1", qty: "500", reel: "71279000001", page: undefined, total: undefined, show_tail_box: undefined }
  );
  assert.equal(payload.inner.rendered[0].order_no_shared, payload.inner.rendered[0].inv_no);
  // Serial per chunked row, zero-padded 6.
  assert.equal(payload.inner.rendered[10].reel, "71279000011");
  // Outer rule: engine page/total appended.
  assert.equal(payload.outer.rendered[0].page, "1");
  assert.equal(payload.outer.rendered[0].total, "11");
  assert.equal(payload.outer.rendered.length, 11);
  // Counter consumed one block of 11.
  assert.equal(await counterValue(), 11);
});

test("generate: per-part MPQ overrides win over the parts master", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: [{ 單號: "HK2612-0901", 物料號: P1, 數量: "4000", LOTNO: "L1" }],
    innerRuleId: innerId,
    overrides: [{ partKey: P1, mpq: 200 }],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.labelCount, 20);
  assert.equal(res.body.payload.rows[0].qty, "200");
  assert.equal(res.body.payload.rows[0].mpq, "200");
});

test("generate: MPQ not divisible → 400 with part + mpq + qty; missing MPQ → 400", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const bad = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: [{ 單號: "HK2612-0901", 物料號: P1, 數量: "300", LOTNO: "L1" }],
    innerRuleId: innerId,
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "mpq_not_divisible");
  assert.deepEqual(bad.body.detail, { part: P1, mpq: 500, qty: 300, row: 1 });

  const unknownPart = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: [{ 單號: "HK2612-0901", 物料號: "NO-SUCH-PART", 數量: "100", LOTNO: "L1" }],
    innerRuleId: innerId,
  });
  assert.equal(unknownPart.status, 400);
  assert.equal(unknownPart.body.error, "mpq_missing");
  assert.equal(unknownPart.body.detail.part, "NO-SUCH-PART");
});

test("generate: unknown CSV field in the rule → 400 naming the field", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", {
    x: "[唔存在嘅欄]",
  });
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: ROWS,
    innerRuleId: innerId,
  });
  assert.equal(res.status, 400);
  assert.match(String(res.body?.message ?? res.body), /unknown field "唔存在嘅欄"/);
});

test("archive: create → same hash reuse → order_no overlap 409", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const gen = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: ROWS,
    innerRuleId: innerId,
  });
  const payload = gen.body.payload;
  const created = await call("POST", "/admin/custom-label-prints", {
    orderNos: gen.body.orderNos,
    contentHash: "engine-hash-1",
    filename: "engine.csv",
    payload,
    serialStart: gen.body.serialStart,
    labelCount: gen.body.labelCount,
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.record.innerRuleId, innerId);

  const resolve = await call("POST", "/admin/custom-label-prints/resolve", {
    orderNos: gen.body.orderNos,
    contentHash: "engine-hash-1",
  });
  assert.equal(resolve.body.mode, "reuse");
  const overlap = await call("POST", "/admin/custom-label-prints/resolve", {
    orderNos: gen.body.orderNos,
    contentHash: "engine-hash-2",
  });
  assert.equal(overlap.body.mode, "conflict");

  // GET returns the payload verbatim (reprint as-is, v2 or legacy).
  const got = await call("GET", `/admin/custom-label-prints/${created.body.record.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.payload.version, 2);
  assert.equal(got.body.payload.inner.rendered.length, 11);
});

test("row edit: same count keeps serials; grown count appends fresh serials; legacy 409", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const gen = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: ROWS,
    innerRuleId: innerId,
  });
  const saved = await call("POST", "/admin/custom-label-prints", {
    orderNos: [`HK2612-EDIT-${Date.now()}`],
    contentHash: `engine-edit-${Date.now()}`,
    payload: gen.body.payload,
    serialStart: gen.body.serialStart,
    labelCount: gen.body.labelCount,
  });
  assert.equal(saved.status, 201);
  const id = saved.body.record.id;
  const genStart: number = gen.body.serialStart;
  const genReel0: string = gen.body.payload.inner.rendered[0].reel;
  const before = await counterValue();

  // Same row count, cell changed: serials reused verbatim, no reservation.
  const rows = gen.body.payload.rows.map((r: Record<string, string>) => ({ ...r, LOTNO: "L9" }));
  const same = await call("PUT", `/admin/custom-label-prints/${id}/rows`, { rows });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.payload.inner.rendered[0].lot, "L9");
  assert.equal(same.body.payload.inner.rendered[0].reel, genReel0);
  assert.deepEqual(same.body.payload.inner.serials, [{ key: COUNTER_KEY, blocks: [{ start: genStart, count: 11 }] }]);
  assert.equal(await counterValue(), before);

  // One row added: a fresh appended block; old serials stay live.
  const grown = [...rows, { ...rows[0], LOTNO: "L10" }];
  const grownRes = await call("PUT", `/admin/custom-label-prints/${id}/rows`, { rows: grown });
  assert.equal(grownRes.status, 200);
  assert.deepEqual(grownRes.body.payload.inner.serials, [
    { key: COUNTER_KEY, blocks: [{ start: genStart, count: 11 }, { start: before + 1, count: 1 }] },
  ]);
  assert.equal(grownRes.body.payload.inner.rendered[11].reel, `71279${String(before + 1).padStart(6, "0")}`);
  assert.equal(grownRes.body.payload.inner.rendered[0].reel, genReel0);
  assert.equal(await counterValue(), before + 1);

  // Row removed: no further reservation; tail serial left unused.
  const shrunk = grownRes.body.payload.rows.slice(0, 5);
  const shrunkRes = await call("PUT", `/admin/custom-label-prints/${id}/rows`, { rows: shrunk });
  assert.equal(shrunkRes.status, 200);
  assert.equal(shrunkRes.body.payload.inner.rendered.length, 5);
  assert.equal(await counterValue(), before + 1);

  // Legacy payload: PUT is rejected (reprint-only), GET keeps the shape.
  const legacy = await call("POST", "/admin/custom-label-prints", {
    orderNos: [`HK2612-LEGACY-${Date.now()}`],
    contentHash: `legacy-${Date.now()}`,
    payload: { smalllabel: [{ reelno: "71279W51000001" }], boxLabels: [{ page: "1" }] },
    serialStart: 1,
    labelCount: 1,
  });
  assert.equal(legacy.status, 201);
  const legacyPut = await call("PUT", `/admin/custom-label-prints/${legacy.body.record.id}/rows`, {
    rows: [{ 單號: "x" }],
  });
  assert.equal(legacyPut.status, 409);
  const legacyGet = await call("GET", `/admin/custom-label-prints/${legacy.body.record.id}`);
  assert.deepEqual(legacyGet.body.payload, { smalllabel: [{ reelno: "71279W51000001" }], boxLabels: [{ page: "1" }] });
});

test("serial weekly reset: an old anchor resets the counter to 1 on the next generate", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  // Anchor deep in the past → the lazy weekly reset fires on first use.
  await resetCounter(999, "2026-01-05");
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER,
    rows: [{ 單號: "HK2612-0901", 物料號: P2, 數量: "250", LOTNO: "L2" }],
    innerRuleId: innerId,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.serialStart, 1);
  assert.equal(res.body.payload.inner.rendered[0].reel, "71279000001");
  assert.equal(await counterValue(), 1);
});
