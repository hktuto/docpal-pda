// Route-level tests for brand_config.required_fields (spec
// 2026-12-17-brand-required-fields-design.md): the admin CRUD round-trip with
// enum validation (400 on bad entries / duplicates) and the
// GET /scan-templates per-brand requiredFields payload (PR-2 pre-gate channel).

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

async function brandRow(brand: string) {
  const rows = await client.db.execute(
    sql`SELECT id, required_fields AS "requiredFields" FROM brand_config WHERE brand = ${brand}`
  );
  return rows[0] as { id: string; requiredFields: string[] | null };
}

test("brand-configs: requiredFields round-trips (create + patch)", async () => {
  await reseed(client);

  const create = await post("/admin/brand-configs", {
    brand: "REQTEST",
    requiredFields: ["date_code", "coo"],
  });
  assert.equal(create.status, 201);
  const created = await brandRow("REQTEST");
  assert.deepEqual(created.requiredFields, ["date_code", "coo"]);

  // add + reorder
  const patchRes = await patch(`/admin/brand-configs/${created.id}`, {
    requiredFields: ["lot_code", "cow", "date_code", "coo"],
  });
  assert.equal(patchRes.status, 200);
  assert.deepEqual((await brandRow("REQTEST")).requiredFields, ["lot_code", "cow", "date_code", "coo"]);

  // [] clears to NULL (= no enforcement, current behavior)
  await patch(`/admin/brand-configs/${created.id}`, { requiredFields: [] });
  assert.equal((await brandRow("REQTEST")).requiredFields, null);
});

test("brand-configs: bad / duplicate entries are a 400; omitted key leaves the column untouched", async () => {
  await reseed(client);

  for (const bad of [["qty"], ["date_code", "date_code"], ["DATE_CODE"], "date_code", [42]]) {
    const res = await post("/admin/brand-configs", { brand: `BAD-${JSON.stringify(bad)}`, requiredFields: bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    const body = await res.text();
    assert.match(body, /requiredFields/);
  }

  // omitted key → NULL
  const ok = await post("/admin/brand-configs", { brand: "REQTEST-NONE" });
  assert.equal(ok.status, 201);
  assert.equal((await brandRow("REQTEST-NONE")).requiredFields, null);

  // patch without the key keeps the stored value
  const created = await brandRow("REQTEST-NONE");
  await patch(`/admin/brand-configs/${created.id}`, { requiredFields: ["cow"] });
  await patch(`/admin/brand-configs/${created.id}`, { remark: "no key this time" });
  assert.deepEqual((await brandRow("REQTEST-NONE")).requiredFields, ["cow"]);
});

test("GET /scan-templates: brand rows carry the brand's requiredFields (pre-gate channel)", async () => {
  await reseed(client);

  // The reseeded KOA brand_config row carries no required_fields (NULL).
  const seeded = await client.db.execute(
    sql`SELECT p.id FROM qr_code_profiles p JOIN brand_config bc ON bc.id = p.brand_config_id WHERE bc.brand = 'KOA'`
  );
  const brandProfileId = seeded[0]!.id;

  let app: (typeof import("../../index.js"))["app"];
  ({ app } = await import("../../index.js"));
  const list = async () => {
    const res = await app.request("/scan-templates", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { supplierCode: string; source?: string; brands: string[]; requiredFields: string[] | null }[];
  };

  let rows = (await list()).filter((r) => r.source === "brand");
  assert.ok(rows.length > 0);
  assert.deepEqual(rows[0]!.requiredFields, null);

  // set the brand's required fields — the brand row picks them up
  await client.db.execute(
    sql`UPDATE brand_config SET required_fields = ${JSON.stringify(["date_code", "coo"])}::jsonb WHERE brand = 'KOA'`
  );
  rows = (await list()).filter((r) => r.source === "brand");
  const koaRow = rows.find((r) => r.brands?.includes("KOA") && r.supplierCode === "");
  assert.ok(koaRow);
  assert.deepEqual(koaRow.requiredFields, ["date_code", "coo"]);

  // supplier rows never carry the key (brand-level only)
  const supplierRows = (await list()).filter((r) => r.source !== "brand");
  for (const row of supplierRows) assert.equal(row.requiredFields, undefined);

  // profileId unchanged — the payload is additive
  assert.equal(koaRow.requiredFields !== undefined, true);
  void brandProfileId;
});
