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

// ---- per-side chunking (owner 2026-12-23): outer rule chunkMode "box" ----

// Owner revision 2026-12-23: box boundaries come from the **箱序列**
// column ("N of M"), NOT 物品序列 = 1 — 物品序列 counts items per ORDER
// (continuous across boxes within one order), so rows are sorted
// (單號 → 箱序號 → 物品序列, numeric) and a (單號, 箱序號) change opens a
// new box. Upload below is deliberately out of order (box2 + order 0902
// rows first) to prove the sort. Grouping key = (單號 × 箱序號 ×
// 物料號 × lot_code) — the same box index under a different order never
// merges.
const BOX_HEADER = ["單號", "物料號", "數量", "物品序列", "箱序列", "LOTNO"];
const BOX_ROWS = [
  { 單號: "HK2612-0902", 物料號: P1, 數量: "3000", 物品序列: "1", 箱序列: "1 of 1", LOTNO: "L1" }, // 0902 box1 P1|L1 3000 (same box index as 0901's box1 — never merges)
  { 單號: "HK2612-0901", 物料號: P1, 數量: "1000", 物品序列: "5", 箱序列: "2 of 2", LOTNO: "L2" }, // 0901 box2 P1|L2 1000
  { 單號: "HK2612-0901", 物料號: P1, 數量: "4000", 物品序列: "1", 箱序列: "1 of 2", LOTNO: "L1" }, // 0901 box1 P1|L1 4000
  { 單號: "HK2612-0901", 物料號: P1, 數量: "500", 物品序列: "6", 箱序列: "2 of 2", LOTNO: "L2" }, // 0901 box2 P1|L2 1500
  { 單號: "HK2612-0901", 物料號: P2, 數量: "1500", 物品序列: "3", 箱序列: "1 of 2", LOTNO: "L2" }, // 0901 box1 P2|L2 1500
  { 單號: "HK2612-0901", 物料號: P1, 數量: "2000", 物品序列: "2", 箱序列: "1 of 2", LOTNO: "L1" }, // 0901 box1 P1|L1 6000
  { 單號: "HK2612-0901", 物料號: P1, 數量: "1000", 物品序列: "4", 箱序列: "1 of 2", LOTNO: "L1" }, // 0901 box1 P1|L1 7000 (merge; 物品序列 1..6 continuous across boxes)
];

const BOX_OUTER_PARAMS = {
  inv: "[單號]",
  part: "[物料號]",
  lot: "[LOTNO]",
  qty: "[qty]",
  page: "[page]",
  total: "[total]",
  box: "OUT[seq(counter:kyokuto_box_serial,4)]",
};

async function createBoxOuterRule(): Promise<string> {
  return createRule("custom_outer", "rohs-7", { ...BOX_OUTER_PARAMS, chunkMode: "box" });
}

async function boxSerialValue(): Promise<number> {
  const res = await client.db.execute(
    sql`SELECT value FROM seq_counters WHERE key = 'kyokuto_box_serial'`
  );
  const rows = (res as unknown as { rows: { value: number }[] }).rows ?? (res as unknown as { value: number }[]);
  return rows[0] ? Number(rows[0].value) : 0;
}

test("rule CRUD: chunkMode box accepted; bad chunkMode rejected", async () => {
  const good = await call("POST", "/admin/label-print-rules", {
    name: "custom-engine-chunk-good",
    labelType: "custom_outer",
    conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "eq", value: "__never__" }] },
    printTemplateId: "rohs-7",
    printParams: { x: "[物料號]", chunkMode: "box" },
    labelSource: "internal",
  });
  assert.equal(good.status, 201);
  const bad = await call("POST", "/admin/label-print-rules", {
    name: "custom-engine-chunk-bad",
    labelType: "custom_outer",
    conditions: { combinator: "and", conditions: [{ field: "order_no", operator: "eq", value: "__never__" }] },
    printTemplateId: "rohs-7",
    printParams: { x: "[物料號]", chunkMode: "boxx" },
    labelSource: "internal",
  });
  assert.equal(bad.status, 400);
  assert.match(String(bad.body?.message ?? bad.body), /chunkMode/);
});

test("generate: outer box mode sorts (單號 → 箱序號 → 物品序列), groups (order × box × part × lot), qty summed, serial per outer label; inner stays MPQ", async () => {
  // Rows are seeded, never auto-created (unknown keys 404) — reset to 0.
  await client.db.execute(
    sql`INSERT INTO seq_counters (id, key, value, reset_schedule)
        VALUES ('seq-kyokuto-box-test', 'kyokuto_box_serial', 0, 'never')
        ON CONFLICT (key) DO UPDATE SET value = 0, last_reset_on = NULL`
  );
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const outerId = await createBoxOuterRule();
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: BOX_HEADER,
    rows: BOX_ROWS,
    innerRuleId: innerId,
    outerRuleId: outerId,
    filename: "box.csv",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { payload, labelCount, outerLabelCount } = res.body;
  // Inner: MPQ chunks unchanged (P1 0901 4000→8, 2000→4, 1000→2, 1000→2, 500→1; P2 1500→6; P1 0902 3000→6).
  assert.equal(payload.rows.length, 29);
  assert.equal(labelCount, 29);
  assert.deepEqual(payload.sourceRows, BOX_ROWS);
  // Outer: 4 labels — 0901 box1 P1|L1 7000 (non-adjacent merge), 0901 box1
  // P2|L2 1500, 0901 box2 P1|L2 1500, 0902 box1 P1|L1 3000 (same box index,
  // different order → separate label).
  assert.equal(outerLabelCount, 4);
  assert.equal(payload.outer.rendered.length, 4);
  assert.deepEqual(payload.outer.rendered[0], {
    inv: "HK2612-0901",
    part: P1,
    lot: "L1",
    qty: "7000",
    page: "1",
    total: "4",
    box: "OUT0001",
    show_tail_box: true,
  });
  assert.equal(payload.outer.rendered[1].part, P2);
  assert.equal(payload.outer.rendered[1].qty, "1500");
  assert.equal(payload.outer.rendered[1].box, "OUT0002");
  assert.deepEqual(
    { ...payload.outer.rendered[2], page: undefined, total: undefined, show_tail_box: undefined },
    { inv: "HK2612-0901", part: P1, lot: "L2", qty: "1500", page: undefined, total: undefined, show_tail_box: undefined, box: "OUT0003" }
  );
  assert.deepEqual(
    { ...payload.outer.rendered[3], page: undefined, total: undefined, show_tail_box: undefined },
    { inv: "HK2612-0902", part: P1, lot: "L1", qty: "3000", page: undefined, total: undefined, show_tail_box: undefined, box: "OUT0004" }
  );
  // One serial per outer label, its own counter block; inner keeps its own.
  assert.deepEqual(payload.outer.serials, [{ key: "kyokuto_box_serial", blocks: [{ start: 1, count: 4 }] }]);
  assert.deepEqual(payload.inner.serials, [{ key: COUNTER_KEY, blocks: [{ start: res.body.serialStart, count: 29 }] }]);
  assert.equal(await boxSerialValue(), 4);
  // The chunkMode reserved key never leaks into the rendered params.
  assert.ok(!("chunkMode" in payload.outer.rendered[0]));
  assert.equal(payload.outer.printParams.chunkMode, "box");
});

test("generate: outer box mode without the 物品序列 column → 400 item_sequence_missing", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const outerId = await createBoxOuterRule();
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: HEADER, // no 物品序列
    rows: ROWS,
    innerRuleId: innerId,
    outerRuleId: outerId,
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "item_sequence_missing");
  assert.deepEqual(res.body.detail, { part: "", row: 0, qty: 0 });
});

test("generate: outer box mode without the 箱序列 column → 400 box_sequence_missing", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const outerId = await createBoxOuterRule();
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: [...BOX_HEADER.filter((h) => h !== "箱序列")], // 物品序列 present, 箱序列 absent
    rows: BOX_ROWS.map((r) => {
      const { 箱序列: _drop, ...rest } = r;
      return rest;
    }),
    innerRuleId: innerId,
    outerRuleId: outerId,
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "box_sequence_missing");
  assert.deepEqual(res.body.detail, { part: "", row: 0, qty: 0 });
});

test("generate: box mode rejects a 箱序列 value that parses as neither N of M nor a bare number → 400 box_sequence_invalid", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const outerId = await createBoxOuterRule();
  const res = await call("POST", "/admin/custom-label-prints/generate", {
    header: BOX_HEADER,
    rows: [{ 單號: "HK2612-0901", 物料號: P1, 數量: "4000", 物品序列: "1", 箱序列: "BOX-2", LOTNO: "L1" }],
    innerRuleId: innerId,
    outerRuleId: outerId,
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "box_sequence_invalid");
  assert.deepEqual(res.body.detail, { part: P1, row: 1, qty: 4000 });
});

test("row edit with box outer: inner serials follow the edit; outer re-derives from sourceRows untouched", async () => {
  const innerId = await createRule("custom_inner", "a4-lwxy-3-4", INNER_PARAMS);
  const outerId = await createBoxOuterRule();
  const gen = await call("POST", "/admin/custom-label-prints/generate", {
    header: BOX_HEADER,
    rows: BOX_ROWS,
    innerRuleId: innerId,
    outerRuleId: outerId,
  });
  const saved = await call("POST", "/admin/custom-label-prints", {
    orderNos: [`HK2612-BOX-${Date.now()}`],
    contentHash: `box-${Date.now()}`,
    payload: gen.body.payload,
    serialStart: gen.body.serialStart,
    labelCount: gen.body.labelCount,
  });
  assert.equal(saved.status, 201);
  const id = saved.body.record.id;
  const outerStart: number = gen.body.payload.outer.serials[0].blocks[0].start;
  const before = await boxSerialValue();
  const outerBefore = gen.body.payload.outer.rendered;

  // Same inner row count, cell edited: outer re-derived from sourceRows —
  // rendered rows + serial blocks identical, no outer serial reservation.
  const rows = gen.body.payload.rows.map((r: Record<string, string>) => ({ ...r, LOTNO: "L9" }));
  const same = await call("PUT", `/admin/custom-label-prints/${id}/rows`, { rows });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.payload.inner.rendered[0].lot, "L9");
  assert.deepEqual(same.body.payload.outer.rendered, outerBefore);
  assert.deepEqual(same.body.payload.outer.serials, [{ key: "kyokuto_box_serial", blocks: [{ start: outerStart, count: 4 }] }]);
  assert.equal(await boxSerialValue(), before);

  // Inner grown by one row: a fresh INNER serial block appends; the outer
  // side (box mode) is unaffected — boxes are physical reality.
  const grown = [...rows, { ...rows[0], LOTNO: "L10" }];
  const grownRes = await call("PUT", `/admin/custom-label-prints/${id}/rows`, { rows: grown });
  assert.equal(grownRes.status, 200);
  assert.equal(grownRes.body.payload.inner.serials[0].blocks.length, 2);
  assert.equal(grownRes.body.payload.outer.rendered.length, 4);
  assert.deepEqual(grownRes.body.payload.outer.serials, [{ key: "kyokuto_box_serial", blocks: [{ start: outerStart, count: 4 }] }]);
  assert.equal(await boxSerialValue(), before);
});
