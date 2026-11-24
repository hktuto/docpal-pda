// Route-level tests for /admin/flow-config (spec
// 2026-08-12-admin-flow-config-design.md): GET shape, PUT validation,
// persistence to the warehouse_config row, and runtime apply (no restart).
// Dynamic app import so DATABASE_URL points at the test DB first (same
// pattern as src/auth/auth.test.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { queryGet } from "../db/query.js";
import { _resetFlowConfigForTests } from "../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
  delete process.env.FLOW_CONFIG; // dotenv may re-load it at app import; this suite tests the DB-row path
  _resetFlowConfigForTests();
  await (await import("../config.js")).loadFlowConfig(client.db);
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
});

after(() => {
  _resetFlowConfigForTests();
});

function req(path: string, init?: RequestInit) {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init?.headers },
  });
}

test("GET /admin/flow-config: effective config + stored row + envOverride", async () => {
  await reseed(client);
  const res = await req("/admin/flow-config");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.envOverride, false);
  assert.deepEqual(body.stored, {});
  assert.equal(body.config.putAway.autoCreateTasks, false); // default
  assert.equal(body.config.steps.picking.enabled, true);
  assert.deepEqual(body.config.allowedOrgIds, []); // default = all orgs
});

test("GET /admin/flow-config: env override active → form shows the stored row, envOverride=true", async () => {
  await reseed(client);
  process.env.FLOW_CONFIG = '{"steps":{"put-away":{"autoCreateTasks":true}}}';
  try {
    const res = await req("/admin/flow-config");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.envOverride, true);
    // The stored row ({}), not the env value — this is what the form edits.
    assert.equal(body.config.putAway.autoCreateTasks, false);
    assert.deepEqual(body.stored, {});
  } finally {
    delete process.env.FLOW_CONFIG;
  }
});

test("PUT /admin/flow-config: validates, persists, applies at runtime", async () => {
  await reseed(client);
  try {
    const payload = {
      steps: { "put-away": { autoCreateTasks: true, suggestShelf: "off" }, verify: { enabled: false } },
      allowedOrgIds: [2, 3],
    };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.applied, true);
    assert.equal(body.config.putAway.autoCreateTasks, true);
    assert.equal(body.config.putAway.suggestShelf, "off");
    assert.equal(body.config.steps.verify.enabled, false);
    assert.deepEqual(body.config.allowedOrgIds, [2, 3]);
    // persisted to the row
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    // runtime applied: a follow-up GET reflects it without restart
    const get = await (await req("/admin/flow-config")).json();
    assert.equal(get.config.putAway.autoCreateTasks, true);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: emits config.updated on /config for PDA refetch", async () => {
  await reseed(client);
  try {
    const res = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({ pdaViewConfig: { lists: { picking: { chip: "working_by_name" } } } }),
    });
    assert.equal(res.status, 200);
    const evt = await queryGet<{ topics: string[] }>(
      client.db,
      sql`SELECT topics FROM app_events WHERE type = 'config.updated' ORDER BY id DESC LIMIT 1`
    );
    assert.ok(evt, "config.updated event row exists");
    assert.deepEqual(evt!.topics, ["/config"]);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: dateCodeDisplayTemplate round-trips", async () => {
  await reseed(client);
  try {
    // GET default
    const get0 = await (await req("/admin/flow-config")).json();
    assert.equal(get0.config.dateCodeDisplayTemplate, "[date_code][coo]");
    // PUT a custom template
    const payload = { dateCodeDisplayTemplate: "[date_code]-[coo]" };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.config.dateCodeDisplayTemplate, "[date_code]-[coo]");
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    // runtime applied
    const get = await (await req("/admin/flow-config")).json();
    assert.equal(get.config.dateCodeDisplayTemplate, "[date_code]-[coo]");
    // invalid template rejected
    const bad = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify({ dateCodeDisplayTemplate: "" }) });
    assert.equal(bad.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: receivingOrderNameTemplate round-trips", async () => {
  await reseed(client);
  try {
    const get0 = await (await req("/admin/flow-config")).json();
    assert.equal(get0.config.receivingOrderNameTemplate, "[batch_no]");
    const payload = { receivingOrderNameTemplate: "[batch_no] · [invoice_no]" };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.config.receivingOrderNameTemplate, "[batch_no] · [invoice_no]");
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    // runtime applied
    const get = await (await req("/admin/flow-config")).json();
    assert.equal(get.config.receivingOrderNameTemplate, "[batch_no] · [invoice_no]");
    // invalid template rejected
    const bad = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify({ receivingOrderNameTemplate: "" }) });
    assert.equal(bad.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: pdaListTemplates round-trips and reaches GET /config", async () => {
  await reseed(client);
  try {
    const get0 = await (await req("/admin/flow-config")).json();
    assert.equal(get0.config.pdaListTemplates.receiving.title, "[name]");
    const payload = { pdaListTemplates: { receiving: { meta: "[invoice_no] · [batch_no]" } } };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.config.pdaListTemplates.receiving.meta, "[invoice_no] · [batch_no]");
    // untouched field of a touched list keeps the default
    assert.equal(body.config.pdaListTemplates.receiving.title, "[name]");
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    // runtime applied: the PDA-facing GET /config resolves the new meta
    const config = await (await req("/config")).json();
    assert.equal(config.listTemplates.receiving.meta, "[invoice_no] · [batch_no]");
    assert.equal(config.listTemplates.picking.title, "[order_no]");
    // invalid shapes rejected
    const bad = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({ pdaListTemplates: { "stock-search": { title: "x" } } }),
    });
    assert.equal(bad.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: pdaViewConfig round-trips and reaches GET /config", async () => {
  await reseed(client);
  try {
    const get0 = await (await req("/admin/flow-config")).json();
    assert.deepEqual(get0.config.pdaViewConfig, {});
    const payload = {
      pdaViewConfig: {
        lists: {
          receiving: { meta: ["[invoice_no] · [batch_no]", "[supplier_name]"], chip: "remaining_items" },
          "stock-search": { title: "[part_no]" },
        },
        receivingDetail: { defaultGrouping: "carton", itemFields: ["wcl_item_no", "box_id"] },
      },
    };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.config.pdaViewConfig, payload.pdaViewConfig);
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    // runtime applied: the PDA-facing GET /config resolves viewConfig
    const config = await (await req("/config")).json();
    assert.deepEqual(config.viewConfig.lists.receiving, {
      title: "[name]",
      meta: ["[invoice_no] · [batch_no]", "[supplier_name]"],
      chip: "remaining_items",
    });
    assert.equal(config.viewConfig.lists["stock-search"].title, "[part_no]");
    // untouched lists carry defaults
    assert.deepEqual(config.viewConfig.lists.picking, {
      title: "[order_no]",
      meta: ["[customer_code] · [po_no]"],
      chip: "status",
    });
    assert.equal(config.viewConfig.receivingDetail.defaultGrouping, "carton");
    assert.deepEqual(config.viewConfig.receivingDetail.itemFields, ["wcl_item_no", "box_id"]);
    assert.equal(config.viewConfig.pickingDetail.defaultGrouping, undefined);
    // invalid shapes rejected
    const bad = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({ pdaViewConfig: { receivingDetail: { itemFields: ["bogus"] } } }),
    });
    assert.equal(bad.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: legacy pdaListTemplates customization migrates into viewConfig", async () => {
  await reseed(client);
  try {
    const res = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({ pdaListTemplates: { receiving: { meta: "[invoice_no]" } } }),
    });
    assert.equal(res.status, 200);
    const config = await (await req("/config")).json();
    assert.deepEqual(config.viewConfig.lists.receiving, {
      title: "[name]",
      meta: ["[invoice_no]"],
      chip: "status",
    });
    // a pdaViewConfig.lists entry wins over the legacy key for that list
    const res2 = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({
        pdaListTemplates: { receiving: { meta: "[invoice_no]" } },
        pdaViewConfig: { lists: { receiving: { chip: "none" } } },
      }),
    });
    assert.equal(res2.status, 200);
    const config2 = await (await req("/config")).json();
    assert.deepEqual(config2.viewConfig.lists.receiving, {
      title: "[name]",
      meta: ["[supplier_name] · [delivery_date]"],
      chip: "none",
    });
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: receivingSubInventoryRules round-trips", async () => {
  await reseed(client);
  try {
    const payload = {
      receivingSubInventoryRules: [
        {
          orgIds: [140, 143, 120],
          patterns: [
            { poNoPattern: "319*", subInventoryCode: "SZHK2" },
            { poNoPattern: "11*W", subInventoryCode: "GZHK2" },
          ],
          default: "STORE1",
        },
      ],
    };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.config.receivingSubInventoryRules, payload.receivingSubInventoryRules);
    // persisted verbatim + a follow-up GET reflects it without restart
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    const get = await (await req("/admin/flow-config")).json();
    assert.deepEqual(get.config.receivingSubInventoryRules, payload.receivingSubInventoryRules);
    // legacy flat shape is accepted and normalized to a group
    const legacy = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({
        receivingSubInventoryRules: [{ orgIds: [140], poNoPrefix: "329", subInventoryCode: "GZHK2" }],
      }),
    });
    assert.equal(legacy.status, 200);
    assert.deepEqual((await legacy.json()).config.receivingSubInventoryRules, [
      { orgIds: [140], patterns: [{ poNoPattern: "329*", subInventoryCode: "GZHK2" }], default: null },
    ]);
    // invalid group shape → 400
    const bad = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({ receivingSubInventoryRules: [{ orgIds: [], patterns: [], default: null }] }),
    });
    assert.equal(bad.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: pickingFromSubinventoryOrgs round-trips", async () => {
  await reseed(client);
  try {
    const payload = {
      pickingFromSubinventoryOrgs: [
        { orgId: 143, fromSubinventories: ["SZHK2", "GZHK2", "SHHK2", "BJHK2"] },
        { orgId: 220, fromSubinventories: ["THHK2"] },
      ],
    };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.config.pickingFromSubinventoryOrgs, payload.pickingFromSubinventoryOrgs);
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    const get = await (await req("/admin/flow-config")).json();
    assert.deepEqual(get.config.pickingFromSubinventoryOrgs, payload.pickingFromSubinventoryOrgs);
    // duplicate from_subinventory across groups → 400
    const dup = await req("/admin/flow-config", {
      method: "PUT",
      body: JSON.stringify({
        pickingFromSubinventoryOrgs: [
          { orgId: 143, fromSubinventories: ["GZHK2"] },
          { orgId: 140, fromSubinventories: ["GZHK2"] },
        ],
      }),
    });
    assert.equal(dup.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: pickingShelfScan round-trips and reaches GET /config", async () => {
  await reseed(client);
  try {
    const get0 = await (await req("/admin/flow-config")).json();
    assert.equal(get0.config.pickingShelfScan, "require-match"); // default
    const payload = { pickingShelfScan: "require-any" };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).config.pickingShelfScan, "require-any");
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, payload);
    // runtime applied: the PDA-facing GET /config resolves it
    const config = await (await req("/config")).json();
    assert.equal(config.pickingShelfScan, "require-any");
    // invalid mode rejected
    const bad = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify({ pickingShelfScan: "sometimes" }) });
    assert.equal(bad.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: goods-verify mode round-trips and reaches GET /config", async () => {
  await reseed(client);
  try {
    const get0 = await (await req("/admin/flow-config")).json();
    assert.equal(get0.config.goodsVerify.mode, "confirm"); // default
    const payload = { steps: { "goods-verify": { enabled: true, mode: "count" } } };
    const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(payload) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).config.goodsVerify.mode, "count");
    // runtime applied: the PDA-facing GET /config resolves it
    const config = await (await req("/config")).json();
    assert.equal(config.goodsVerify.mode, "count");
    // invalid mode rejected
    const bad = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify({ steps: { "goods-verify": { mode: "sometimes" } } }) });
    assert.equal(bad.status, 400);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("PUT /admin/flow-config: invalid JSON shapes → 400, row untouched", async () => {
  await reseed(client);
  try {
    for (const bad of [
      { steps: { nope: { enabled: true } } }, // unknown step
      { steps: { picking: { enabled: "yes" } } }, // wrong type
      { steps: { "put-away": { suggestShelf: "magic" } } }, // bad enum
      { allowedOrgIds: "2" }, // not an array
      { allowedOrgIds: ["2"] }, // non-integer element
      { allowedOrgIds: [2.5] }, // non-integer element
      // conflict: put-away disabled + dock stock disallowed — stock could
      // never become allocatable
      { steps: { "put-away": { enabled: false }, picking: { allocation: { allowDockStock: false } } } },
    ]) {
      const res = await req("/admin/flow-config", { method: "PUT", body: JSON.stringify(bad) });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const row = await queryGet<{ value: unknown }>(
      client.db,
      sql`SELECT value FROM warehouse_config WHERE key = 'flow'`
    );
    assert.deepEqual(row!.value, {});
  } finally {
    _resetFlowConfigForTests();
  }
});
