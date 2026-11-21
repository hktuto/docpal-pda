// Task assignee (spec 2026-11-01-task-assignee-design.md): PDA list/detail
// endpoints filter by the optional assignee column (NULL = everyone, set =
// only that username), and the admin GET /admin/task-assignments +
// PATCH /admin/task-assignment surface manages the assignments.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { setupTestDb, reseed, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { _setCnReceivingForTests, _resetFlowConfigForTests } from "../config.js";
import { queryGet } from "../db/query.js";
import { setTaskAssignee } from "../db/taskAssignments.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../index.js"))["app"];

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../index.js"));
  _setCnReceivingForTests(true); // the receiving-cn surface 404s while off
});

after(() => {
  _resetFlowConfigForTests();
});

async function login(username: string, password: string): Promise<string> {
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token as string;
}

async function call(
  token: string,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
) {
  return app.request(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// --- picking ---------------------------------------------------------------

async function seedPickingOrder(id: string, orderNo: string): Promise<void> {
  await client.db.execute(
    sql`INSERT INTO picking_orders (id, order_no, status) VALUES (${id}, ${orderNo}, 'pending')`
  );
}

test("picking: assignee filters the list + detail; NULL is visible to everyone", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  await seedPickingOrder("po-assignee-1", "SO-ASSIGNEE-1");

  const idsOf = async (token: string) =>
    ((await (await call(token, "GET", "/picking-orders")).json()) as { rows: { id: string; assignee: string | null }[] }).rows.map(
      (r) => r.id
    );

  // NULL assignee → both users see it (and the row carries assignee: null).
  assert.ok((await idsOf(operator)).includes("po-assignee-1"));
  assert.ok((await idsOf(admin)).includes("po-assignee-1"));

  // Assign to operator via the admin API.
  const set = await call(admin, "PATCH", "/admin/task-assignment", {
    flow: "picking",
    id: "po-assignee-1",
    assignee: "operator",
  });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { ok: true, flow: "picking", id: "po-assignee-1", assignee: "operator" });

  assert.ok((await idsOf(operator)).includes("po-assignee-1"));
  assert.ok(!(await idsOf(admin)).includes("po-assignee-1"));
  const row = ((await (await call(operator, "GET", "/picking-orders")).json()) as {
    rows: { id: string; assignee: string | null }[];
  }).rows.find((r) => r.id === "po-assignee-1");
  assert.equal(row!.assignee, "operator");

  // Detail: the assignee reads it; anyone else gets a plain 404.
  assert.equal((await call(operator, "GET", "/picking-orders/po-assignee-1")).status, 200);
  const denied = await call(admin, "GET", "/picking-orders/po-assignee-1");
  assert.equal(denied.status, 404);
  assert.match(await denied.text(), /picking_order_not_found/);

  // Clearing the assignment makes it visible to everyone again.
  const cleared = await call(admin, "PATCH", "/admin/task-assignment", {
    flow: "picking",
    id: "po-assignee-1",
    assignee: null,
  });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).assignee, null);
  assert.ok((await idsOf(admin)).includes("po-assignee-1"));
});

// BUG-042: admin-console requests carry `X-Client: admin` and stay unfiltered
// (visibilityUsername returns undefined); assignee scoping is caller-based, so
// the same token without the header (PDA) is still filtered.
test("picking: X-Client: admin sees assignee-scoped rows; plain PDA callers stay scoped", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  await seedPickingOrder("po-assignee-4", "SO-ASSIGNEE-4");
  await client.db.execute(sql`UPDATE picking_orders SET assignee = 'operator' WHERE id = 'po-assignee-4'`);

  const idsOf = async (token: string, extra?: Record<string, string>) =>
    ((await (await call(token, "GET", "/picking-orders", undefined, extra)).json()) as {
      rows: { id: string }[];
    }).rows.map((r) => r.id);

  // Admin console call: list + detail unfiltered for a non-assignee admin.
  const adminConsole = { "X-Client": "admin" };
  assert.ok((await idsOf(admin, adminConsole)).includes("po-assignee-4"));
  assert.equal((await call(admin, "GET", "/picking-orders/po-assignee-4", undefined, adminConsole)).status, 200);
  assert.equal(
    (await call(admin, "GET", "/picking-orders/po-assignee-4/label-print-rules", undefined, adminConsole)).status,
    200
  );

  // Same admin token as a plain PDA caller still hides/404s the row; the
  // assignee (operator) sees it on both paths.
  assert.ok(!(await idsOf(admin)).includes("po-assignee-4"));
  assert.equal((await call(admin, "GET", "/picking-orders/po-assignee-4")).status, 404);
  assert.ok((await idsOf(operator, adminConsole)).includes("po-assignee-4"));
  assert.ok((await idsOf(operator)).includes("po-assignee-4"));
});

// --- pack -----------------------------------------------------------------

/** Pack-ready order: picking_finished with an unboxed package (remaining pack
 *  work), assignee via the picking_tasks side row (step='pack'). */
async function seedPackOrder(orderId: string): Promise<void> {
  const itemId = `item-${orderId}`;
  await client.db.execute(sql`INSERT INTO picking_orders (id, order_no, status, created_date, last_update_date)
      VALUES (${orderId}, 'SO-PACK-ASSIGNEE', 'picking_finished', now(), now())`);
  await client.db.execute(sql`INSERT INTO picking_items (id, picking_order_id, part_no, qty, picked_qty, created_date, last_update_date)
      VALUES (${itemId}, ${orderId}, 'RK73H1JTTD1002F', 10, 10, now(), now())`);
  await client.db.execute(sql`INSERT INTO picking_packages (id, picking_item_id, picking_part_no, picking_order_id, source_type, source_id, qty, created_date, last_update_date)
      VALUES (${`pkg-${orderId}`}, ${itemId}, 'RK73H1JTTD1002F', ${orderId}, 'inventory_lot', 'pack-src', 10, now(), now())`);
}

test("pack: assignee (picking_tasks step='pack') filters the queue + detail; NULL is visible to everyone", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  await seedPackOrder("po-pack-assignee-1");

  const idsOf = async (token: string) =>
    ((await (await call(token, "GET", "/pack-orders")).json()) as { rows: { id: string }[] }).rows.map((r) => r.id);

  assert.ok((await idsOf(operator)).includes("po-pack-assignee-1"));
  assert.ok((await idsOf(admin)).includes("po-pack-assignee-1"));

  await client.db.execute(
    sql`INSERT INTO picking_tasks (id, picking_order_id, step, assignee, created_date, last_update_date)
        VALUES (${`pt-${'po-pack-assignee-1'}`}, 'po-pack-assignee-1', 'pack', 'operator', now(), now())`
  );
  assert.ok((await idsOf(operator)).includes("po-pack-assignee-1"));
  assert.ok(!(await idsOf(admin)).includes("po-pack-assignee-1"));

  const detail = await call(operator, "GET", "/pack-orders/po-pack-assignee-1");
  assert.equal(detail.status, 200);
  assert.equal(((await detail.json()) as { order: { assignee: string } }).order.assignee, "operator");
  const denied = await call(admin, "GET", "/pack-orders/po-pack-assignee-1");
  assert.equal(denied.status, 404);
  assert.match(await denied.text(), /pack_order_not_found/);
});

// --- receiving-cn scan tasks -------------------------------------------------

async function seedCnScanningOrder(id: string, batchNo: string): Promise<void> {
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES (${id}, ${batchNo}, 'scanning', 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id)
        VALUES (${`inv-${id}`}, ${id}, ${`INV-${batchNo}`}, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, line_qty, received_qty, org_id, sub_inventory_code)
        VALUES (${`item-${id}`}, ${`inv-${id}`}, 'PART-A', 10, 0, 2, 'STORE1')`
  );
}

test("receiving-cn scan tasks: assignee filters list + detail; NULL visible to everyone", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  await seedCnScanningOrder("cn-assignee-1", "CN-ASSIGNEE-1");

  const idsOf = async (token: string) =>
    ((await (await call(token, "GET", "/receiving-cn/scan-tasks")).json()) as { id: string }[]).map((r) => r.id);

  assert.ok((await idsOf(operator)).includes("cn-assignee-1"));
  assert.ok((await idsOf(admin)).includes("cn-assignee-1"));

  await client.db.execute(sql`UPDATE receiving_orders_cn SET assignee = 'admin' WHERE id = 'cn-assignee-1'`);
  assert.ok(!(await idsOf(operator)).includes("cn-assignee-1"));
  assert.ok((await idsOf(admin)).includes("cn-assignee-1"));

  const denied = await call(operator, "GET", "/receiving-cn/scan-tasks/cn-assignee-1");
  assert.equal(denied.status, 404);
  assert.match(await denied.text(), /receiving_cn_scan_task_not_found/);
  const detail = await call(admin, "GET", "/receiving-cn/scan-tasks/cn-assignee-1");
  assert.equal(detail.status, 200);
  assert.equal(((await detail.json()) as { order: { assignee: string } }).order.assignee, "admin");
});

// --- admin API ---------------------------------------------------------------

test("admin task-assignments: GET lists open tasks per flow; unknown flow → 400", async () => {
  await reseed(client);
  const admin = await login("admin", "DocPalAdmin2026!");
  await seedPickingOrder("po-assignee-2", "SO-ASSIGNEE-2");
  await seedPackOrder("po-pack-assignee-2");
  await setTaskAssignee(client.db, { flow: "pack", id: "po-pack-assignee-2", assignee: "operator", actorId: null });

  const picking = await call(admin, "GET", "/admin/task-assignments?flow=picking");
  assert.equal(picking.status, 200);
  const pickingRows = (await picking.json()) as { id: string; label: string; status: string; assignee: string | null }[];
  const row = pickingRows.find((r) => r.id === "po-assignee-2");
  assert.ok(row);
  assert.equal(row!.label, "SO-ASSIGNEE-2");
  assert.equal(row!.status, "pending");
  assert.equal(row!.assignee, null);

  // Admin sees rows regardless of assignee.
  const pack = await call(admin, "GET", "/admin/task-assignments?flow=pack");
  const packRows = (await pack.json()) as { id: string; label: string; assignee: string | null }[];
  const vrow = packRows.find((r) => r.id === "po-pack-assignee-2");
  assert.ok(vrow);
  assert.equal(vrow!.label, "SO-PACK-ASSIGNEE");
  assert.equal(vrow!.assignee, "operator");

  for (const bad of ["/admin/task-assignments?flow=nope", "/admin/task-assignments"]) {
    const res = await call(admin, "GET", bad);
    assert.equal(res.status, 400, bad);
    assert.match(await res.text(), /unknown_flow/);
  }
});

test("admin PATCH task-assignment: validation + 404 unknown id; set persists and clears", async () => {
  await reseed(client);
  const admin = await login("admin", "DocPalAdmin2026!");
  await seedPickingOrder("po-assignee-3", "SO-ASSIGNEE-3");

  const badFlow = await call(admin, "PATCH", "/admin/task-assignment", { flow: "nope", id: "x", assignee: "operator" });
  assert.equal(badFlow.status, 400);
  assert.match(await badFlow.text(), /unknown_flow/);

  const badAssignee = await call(admin, "PATCH", "/admin/task-assignment", { flow: "picking", id: "po-assignee-3", assignee: 5 });
  assert.equal(badAssignee.status, 400);
  assert.match(await badAssignee.text(), /assignee must be a string/);

  const missing = await call(admin, "PATCH", "/admin/task-assignment", { flow: "picking", id: "nope", assignee: "operator" });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /task_not_found/);

  const set = await call(admin, "PATCH", "/admin/task-assignment", { flow: "picking", id: "po-assignee-3", assignee: "operator" });
  assert.equal(set.status, 200);
  const stored = await queryGet<{ assignee: string | null }>(
    client.db,
    sql`SELECT assignee FROM picking_orders WHERE id = 'po-assignee-3'`
  );
  assert.equal(stored!.assignee, "operator");

  // Audit row: from/to the assignee values.
  const audit = await queryGet<{ fromState: string | null; toState: string }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState" FROM transaction_logs
        WHERE entity_type = 'picking_order' AND entity_id = 'po-assignee-3'
        ORDER BY created_date DESC LIMIT 1`
  );
  assert.equal(audit!.fromState, null);
  assert.equal(audit!.toState, "admin_edit");

  // "" clears, same as null.
  const cleared = await call(admin, "PATCH", "/admin/task-assignment", { flow: "picking", id: "po-assignee-3", assignee: "" });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).assignee, null);
  assert.equal(
    (await queryGet<{ assignee: string | null }>(client.db, sql`SELECT assignee FROM picking_orders WHERE id = 'po-assignee-3'`))!
      .assignee,
    null
  );
});

// --- CR-048 picking_tasks step assignees --------------------------------------

test("labeling: PATCH flow writes picking_tasks and scopes the PDA queue; picking keeps po.assignee", async () => {
  await reseed(client);
  const operator = await login("operator", "DocPal2026!");
  const admin = await login("admin", "DocPalAdmin2026!");
  await seedPickingOrder("po-step-1", "SO-STEP-1");
  await client.db.execute(
    sql`UPDATE picking_orders SET status = 'picking_finished', labeling_pending = true, label_printing_pending = true
        WHERE id = 'po-step-1'`
  );

  // PATCH flow=labeling upserts a picking_tasks row keyed (order, step).
  const set = await call(admin, "PATCH", "/admin/task-assignment", {
    flow: "labeling",
    id: "po-step-1",
    assignee: "operator",
  });
  assert.equal(set.status, 200);

  // Re-PATCH replaces in place (upsert: still one row, now admin-assigned).
  await call(admin, "PATCH", "/admin/task-assignment", { flow: "labeling", id: "po-step-1", assignee: "admin" });
  const stored = await queryGet<{ rows: number; assignee: string | null }>(
    client.db,
    sql`SELECT COUNT(*)::int AS rows, MAX(assignee) AS assignee FROM picking_tasks
        WHERE picking_order_id = 'po-step-1' AND step = 'labeling'`
  );
  assert.equal(stored!.rows, 1);
  assert.equal(stored!.assignee, "admin");

  const idsOf = async (path: string, token: string, extra?: Record<string, string>) =>
    ((await (await call(token, "GET", path, undefined, extra)).json()) as { rows: { id: string }[] }).rows.map((r) => r.id);

  // Labeling queue is scoped by the STEP assignee (now admin): a different
  // PDA user hides, while X-Client: admin stays unfiltered (BUG-042 pattern).
  assert.ok(!(await idsOf("/labeling-orders", operator)).includes("po-step-1"));
  assert.ok((await idsOf("/labeling-orders", admin, { "X-Client": "admin" })).includes("po-step-1"));

  // Label-printing is an independent step: no picking_tasks row → visible to
  // everyone; the admin sees both queues on a plain PDA call too.
  assert.ok((await idsOf("/label-printing-orders", operator)).includes("po-step-1"));
  assert.ok((await idsOf("/labeling-orders", admin)).includes("po-step-1"));

  // The picking queue still filters on picking_orders.assignee (unset) — the
  // labeling-side assignment changes nothing there.
  assert.ok((await idsOf("/picking-orders", operator)).includes("po-step-1"));
  assert.ok((await idsOf("/picking-orders", admin)).includes("po-step-1"));

  // Unknown picking order → 404 like the other flows.
  const missing = await call(admin, "PATCH", "/admin/task-assignment", { flow: "labeling", id: "nope", assignee: "operator" });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /task_not_found/);
});
