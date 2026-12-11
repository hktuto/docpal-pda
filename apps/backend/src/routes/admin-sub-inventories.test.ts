// Route-level tests for /admin/sub-inventories + /admin/sub-inventory-share-groups
// list scoping (flow config allowedOrgIds, spec
// 2026-09-01-flow-config-allowed-org-ids-design.md): [] = all orgs, non-empty =
// only those orgs. CRUD routes stay unfiltered. Dynamic app import so
// DATABASE_URL points at the test DB first (same pattern as
// src/routes/admin-flow-config.test.ts).

import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { queryGet } from "../db/query.js";
import { _setAllowedOrgIdsForTests, _resetFlowConfigForTests } from "../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../index.js"))["app"];
let token: string;

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
  delete process.env.FLOW_CONFIG;
  _resetFlowConfigForTests();
  await (await import("../config.js")).loadFlowConfig(client.db);
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;
});

afterEach(() => {
  _resetFlowConfigForTests();
});

function req(path: string, init?: RequestInit) {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init?.headers },
  });
}

const orgCount = async () =>
  (
    await queryGet<{ n: number }>(
      client.db,
      sql`SELECT COUNT(DISTINCT org_id)::int AS n FROM org_info`
    )
  )!.n;

test("GET /admin/sub-inventories: [] = all orgs, non-empty = scoped; CRUD stays unfiltered", async () => {
  await reseed(client);
  const totalOrgs = await orgCount();
  assert.ok(totalOrgs >= 1, "seed has sub-inventories");

  // [] = no filtering
  const all = await (await req("/admin/sub-inventories")).json();
  assert.equal(new Set(all.map((r: { orgId: number }) => r.orgId)).size, totalOrgs);

  // non-empty: only listed orgs survive
  _setAllowedOrgIdsForTests([99]);
  const scoped = await (await req("/admin/sub-inventories")).json();
  assert.deepEqual(scoped, []);

  // CRUD route (GET detail) is NOT scoped — an existing id stays reachable
  const first = all[0] as { orgId: number; secondaryInventoryName: string };
  const detail = await req(`/admin/sub-inventories/${first.orgId}:${first.secondaryInventoryName}`);
  assert.equal(detail.status, 200);

  _setAllowedOrgIdsForTests([first.orgId]);
  const visible = await (await req("/admin/sub-inventories")).json();
  assert.ok(visible.length >= 1);
  assert.ok(visible.every((r: { orgId: number }) => r.orgId === first.orgId));
});

test("GET /admin/sub-inventory-share-groups: mirrors the sub-inventory list scope", async () => {
  await reseed(client);
  // A share member on org 2, visible only when 2 is allowed (org_info row
  // first — the member table has a composite FK to it).
  await queryGet(
    client.db,
    sql`INSERT INTO org_info (id, org_id, secondary_inventory_name)
        VALUES ('test-subinv-share', 2, 'TESTSHARE')
        ON CONFLICT DO NOTHING`
  );
  await app.request("/admin/sub-inventory-share-groups/2:TESTSHARE", {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ shareGroup: "POOL1" }),
  });

  _setAllowedOrgIdsForTests([2]);
  let members = await (await req("/admin/sub-inventory-share-groups")).json();
  assert.ok(members.some((m: { orgId: number; code: string }) => m.orgId === 2 && m.code === "TESTSHARE"));

  _setAllowedOrgIdsForTests([99]);
  members = await (await req("/admin/sub-inventory-share-groups")).json();
  assert.ok(!members.some((m: { code: string }) => m.code === "TESTSHARE"));
});
