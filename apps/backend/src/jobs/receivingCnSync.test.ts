// CN receiving workflow-status cron (spec
// docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md +
// docs/superpowers/plans/2026-11-01-cn-receiving-scan.md):
// terminal-state handling — completed → finalizeCnOrder (order → scanning,
// NO put-away task — the PDA receiving-scan finalize creates it),
// failed/cancelled → status + error, and the not-yet-synced order case stays
// workflow_running for the next poll.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setupTestDb, reseed, TEST_DATABASE_URL, FAKE_DOCPAL_URL, type TestDb } from "../db/test-helper.js";
import { queryAll, queryGet } from "../db/query.js";
import { runReceivingCnSyncOnce } from "../jobs/receivingCnSync.js";
import { closeCnRemotePullClients } from "../db/receivingCnRemotePull.js";
import { _setCnReceivingForTests } from "../config.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;

let processStates: Record<string, string> = {};
let requests: { method: string; url: string }[] = [];
let fakeServer: Server;
let fakeUrl: string;

function startFake(): Promise<string> {
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "" });
    res.writeHead(200, { "Content-Type": "application/json" });
    const procId = (req.url ?? "").split("/").pop() ?? "proc-1";
    const state = processStates[procId] ?? "running";
    res.end(JSON.stringify({ code: 200, result: true, data: { id: procId, state: { type: state } } }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

/** Simulate the upstream sync writing the CN order world. */
async function seedCnOrder(batchNo: string): Promise<string> {
  const orderId = `cn-order-${batchNo}`;
  await client.db.execute(sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES (${orderId}, ${batchNo}, 'pending', 2)`);
  await client.db.execute(sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id) VALUES (${`cn-inv-${batchNo}`}, ${orderId}, 'INV-CN-1', 2)`);
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, received_qty, org_id, sub_inventory_code)
        VALUES (${`cn-item-${batchNo}`}, ${`cn-inv-${batchNo}`}, 'RK73B1JTTD181G', 'WCL/181G', 100, 2, 'STORE1')`
  );
  return orderId;
}

async function seedWorkflow(id: string, invoiceNo: string, processId = "proc-1", batchNo: string | null = null): Promise<void> {
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, filename, docpal_document_id, docpal_process_id, docpal_business_key, batch_no, status, payload, created_by)
        VALUES (${id}, 'excel', ${invoiceNo}, 'TE', 'TE.xls', 'doc-1', ${processId}, 'bk-1', ${batchNo}, 'workflow_running', '{}'::jsonb, 'operator')`
  );
}

before(async () => {
  fakeUrl = await startFake();
  client = await setupTestDb();
  process.env.DOCPAL_WORKFLOW_TOKEN = "workflow-service-token";
  _setCnReceivingForTests(true); // the cron no-ops while the receiving-cn step is off
});

async function withFake(fn: () => Promise<void>): Promise<void> {
  const saved = process.env.DOCPAL_URL;
  process.env.DOCPAL_URL = fakeUrl;
  try {
    await fn();
  } finally {
    process.env.DOCPAL_URL = saved ?? FAKE_DOCPAL_URL;
  }
}

test("cron: completed process parks the workflow in verify for admin review (order stays pending, NO put-away task)", async () => {
  await reseed(client);
  const orderId = await seedCnOrder("TE20261010-2");
  await seedWorkflow("wf-1", "TE20261010-2");
  processStates = { "proc-1": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);

    // Status is polled via the confirmed instance route.
    assert.ok(requests.some((r) => r.method === "GET" && r.url === "/oniflow/api/v1/processes/instance/proc-1"));

    // The order exists but the admin-verify gate keeps it pending — the
    // admin edits the pulled OCR items and presses 確認收貨 to start scanning.
    const order = await queryGet<{ status: string; arrivedAt: Date | null }>(
      client.db,
      sql`SELECT status, arrived_at AS "arrivedAt" FROM receiving_orders_cn WHERE id = ${orderId}`
    );
    assert.equal(order!.status, "pending");
    assert.ok(!order!.arrivedAt);

    // No put-away task yet — the PDA receiving-scan finalize creates it.
    const task = await queryGet<{ id: string }>(
      client.db,
      sql`SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId}`
    );
    assert.equal(task, undefined);

    const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-1'`);
    assert.equal(wf!.status, "verify");

    // Second tick: the workflow is no longer running — nothing re-runs.
    await runReceivingCnSyncOnce(client.db);
    assert.equal((await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`))!.status, "pending");
  });
});

test("cron: completed process but the CN order is not synced yet → stays workflow_running (retries next poll)", async () => {
  await reseed(client);
  await seedWorkflow("wf-2", "NOT-SYNCED-YET");
  processStates = { "proc-1": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-2'`);
    assert.equal(wf!.status, "workflow_running");
    const tasks = await queryAll<{ id: string }>(client.db, sql`SELECT id FROM put_away_tasks_cn`);
    assert.equal(tasks.length, 0);
  });
});

test("cron: completed process + remote pull finds no wms order → workflow fails immediately (fail-fast)", async () => {
  await reseed(client);
  await seedWorkflow("wf-nf", "NOT-IN-REMOTE", "proc-nf");
  processStates = { "proc-nf": "completed" };

  // Scratch "remote" schema: the pull queries <schema>.wms_receiving_orders_cn
  // and finds zero rows → definitive not_found → fail fast (upstream agreement
  // 2026-12-01: a completed workflow means the remote order row must exist).
  const savedUrl = process.env.REMOTE_CN_DB_URL;
  const savedSchema = process.env.REMOTE_CN_DB_SCHEMA;
  await client.db.execute(sql`CREATE SCHEMA IF NOT EXISTS cn_remote_test`);
  await client.db.execute(
    sql`CREATE TABLE IF NOT EXISTS cn_remote_test.wms_receiving_orders_cn (
      id text PRIMARY KEY, batch_no text, delivery_date date, org_id int,
      date_code text, status text, created_date timestamptz)`
  );
  process.env.REMOTE_CN_DB_URL = TEST_DATABASE_URL;
  process.env.REMOTE_CN_DB_SCHEMA = "cn_remote_test";
  try {
    await withFake(async () => {
      await runReceivingCnSyncOnce(client.db);
      const wf = await queryGet<{ status: string; error: string | null }>(
        client.db,
        sql`SELECT status, error FROM receiving_cn_workflows WHERE id = 'wf-nf'`
      );
      assert.equal(wf!.status, "failed");
      assert.match(wf!.error ?? "", /not found in remote DB/);
    });
  } finally {
    if (savedUrl === undefined) delete process.env.REMOTE_CN_DB_URL;
    else process.env.REMOTE_CN_DB_URL = savedUrl;
    if (savedSchema === undefined) delete process.env.REMOTE_CN_DB_SCHEMA;
    else process.env.REMOTE_CN_DB_SCHEMA = savedSchema;
    await closeCnRemotePullClients();
    await client.db.execute(sql`DROP SCHEMA cn_remote_test CASCADE`);
  }
});

test("cron: failed/cancelled process states → workflow failed/cancelled with error", async () => {
  await reseed(client);
  await seedWorkflow("wf-3", "TE-FAIL-1", "proc-fail");
  await seedWorkflow("wf-4", "TE-CANCEL-1", "proc-cancel");
  await withFake(async () => {
    processStates = { "proc-fail": "failed", "proc-cancel": "cancelled" };
    await runReceivingCnSyncOnce(client.db);
    const failed = await queryGet<{ status: string; error: string | null }>(
      client.db,
      sql`SELECT status, error FROM receiving_cn_workflows WHERE id = 'wf-3'`
    );
    assert.equal(failed!.status, "failed");
    assert.match(failed!.error ?? "", /failed/);

    const cancelled = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-4'`);
    assert.equal(cancelled!.status, "cancelled");
  });
});

test("cron: running process → no change", async () => {
  await reseed(client);
  await seedWorkflow("wf-5", "TE-RUNNING-1");
  processStates = { "proc-1": "running" };
  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-5'`);
    assert.equal(wf!.status, "workflow_running");
  });
});

test("cron: completed process parks the workflow in verify when matched by the generated batch_no (invoice_no differs)", async () => {
  await reseed(client);
  const orderId = await seedCnOrder("CN-20261010-ABC123");
  await seedWorkflow("wf-6", "TE20261010-2", "proc-6", "CN-20261010-ABC123"); // batch_no wins over invoice_no
  processStates = { "proc-6": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`);
    assert.equal(order!.status, "pending"); // admin-verify gate
    const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-6'`);
    assert.equal(wf!.status, "verify");
  });
});

test("cron: mixed-item order parks in verify for admin review (the put-away pair derivation lives in the scan finalize)", async () => {
  await reseed(client);
  await client.db.execute(sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id) VALUES ('cn-order-mixed', 'CN-MIXED-1', 'pending', 2)`);
  await client.db.execute(sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id) VALUES ('cn-inv-mixed', 'cn-order-mixed', 'INV-MIXED', 2)`);
  await client.db.execute(sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, received_qty, org_id, sub_inventory_code)
      VALUES ('cn-item-mixed-1', 'cn-inv-mixed', 'PART-A', 100, 2, 'STORE1')`);
  await client.db.execute(sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, received_qty, org_id, sub_inventory_code)
      VALUES ('cn-item-mixed-2', 'cn-inv-mixed', 'PART-B', 50, 2, NULL)`);
  await seedWorkflow("wf-8", "TE-MIXED-1", "proc-8", "CN-MIXED-1");
  processStates = { "proc-8": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = 'cn-order-mixed'`);
    assert.equal(order!.status, "pending"); // admin-verify gate
    const tasks = await queryAll<{ id: string }>(
      client.db,
      sql`SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = 'cn-order-mixed'`
    );
    assert.equal(tasks.length, 0);
  });
});

test("cron: verify parking leaves received_qty and date_code untouched (the scan fills them)", async () => {
  await reseed(client);
  await client.db.execute(sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id, date_code) VALUES ('cn-order-rcv', 'CN-RCV-1', 'pending', 2, '2640')`);
  await client.db.execute(sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id) VALUES ('cn-inv-rcv', 'cn-order-rcv', 'INV-RCV', 2)`);
  await client.db.execute(sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, line_qty, received_qty, org_id, sub_inventory_code)
      VALUES ('cn-item-rcv-1', 'cn-inv-rcv', 'PART-A', 500, 0, 2, 'STORE1')`);
  await client.db.execute(sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, line_qty, received_qty, date_code, org_id, sub_inventory_code)
      VALUES ('cn-item-rcv-2', 'cn-inv-rcv', 'PART-B', 600, 550, '2634', 2, 'STORE1')`);
  await seedWorkflow("wf-9", "TE-RCV-1", "proc-9", "CN-RCV-1");
  processStates = { "proc-9": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = 'cn-order-rcv'`);
    assert.equal(order!.status, "pending"); // admin-verify gate
    const rows = await queryAll<{ id: string; receivedQty: number; dateCode: string | null }>(
      client.db,
      sql`SELECT id, received_qty AS "receivedQty", date_code AS "dateCode"
          FROM receiving_invoice_items_cn WHERE receiving_invoice_id = 'cn-inv-rcv' ORDER BY id`
    );
    assert.deepEqual(rows, [
      { id: "cn-item-rcv-1", receivedQty: 0, dateCode: null }, // no fill anymore
      { id: "cn-item-rcv-2", receivedQty: 550, dateCode: "2634" },
    ]);
  });
});

test("cron: receiving-cn step disabled → no DocPal poll, workflow stays workflow_running", async () => {
  await reseed(client);
  await seedWorkflow("wf-off", "TE-OFF-1", "proc-off");
  processStates = { "proc-off": "completed" };

  _setCnReceivingForTests(false);
  try {
    await withFake(async () => {
      const beforeRequests = requests.length;
      await runReceivingCnSyncOnce(client.db);
      assert.equal(requests.length, beforeRequests); // no getProcess call
      const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-off'`);
      assert.equal(wf!.status, "workflow_running");
    });
  } finally {
    _setCnReceivingForTests(true);
  }
});

test("cron: completed process + order already directly put away (in_hand + task) → workflow completes, order untouched", async () => {
  await reseed(client);
  // Simulate the direct-put-away world (manifest upload or the
  // receivingCn.directPutAway excel switch): order in_hand + items received
  // as-declared + the single CN put-away task.
  await client.db.execute(sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id, arrived_at)
      VALUES ('cn-order-direct', 'CN-DIRECT-1', 'in_hand', 2, now())`);
  await client.db.execute(sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id)
      VALUES ('cn-inv-direct', 'cn-order-direct', 'INV-DIRECT', 2)`);
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, line_qty, received_qty, org_id, sub_inventory_code)
        VALUES ('cn-item-direct-1', 'cn-inv-direct', 'PART-A', 100, 100, 2, 'STORE1')`
  );
  await client.db.execute(sql`INSERT INTO put_away_tasks_cn (id, receiving_order_cn_id, org_id, sub_inventory_code, status)
      VALUES ('cn-task-direct', 'cn-order-direct', 2, 'STORE1', 'pending')`);
  await seedWorkflow("wf-direct", "TE-DIRECT-1", "proc-direct", "CN-DIRECT-1");
  processStates = { "proc-direct": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    // The workflow completes instead of parking in verify…
    const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-direct'`);
    assert.equal(wf!.status, "completed");
    // …and the order is untouched: still in_hand, received_qty stays, the
    // single task is not duplicated.
    const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = 'cn-order-direct'`);
    assert.equal(order!.status, "in_hand");
    const item = await queryGet<{ receivedQty: number }>(client.db, sql`SELECT received_qty AS "receivedQty" FROM receiving_invoice_items_cn WHERE id = 'cn-item-direct-1'`);
    assert.equal(item!.receivedQty, 100);
    const tasks = await queryAll<{ id: string }>(client.db, sql`SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = 'cn-order-direct'`);
    assert.equal(tasks.length, 1);
  });
});

test("cron: direct PACKLIST upload order (branded batch_no, N invoices) already directly put away → workflow completes, order untouched", async () => {
  await reseed(client);
  // Same world the direct packlist upload (switch ON) creates: in_hand order
  // keyed by its branded batch_no, N invoice groups, all lines received
  // as-declared, one CN put-away task. The cnOrderDirectlyPutAway guard keys
  // off batch_no + status + task only — no source-specific handling needed.
  await client.db.execute(sql`INSERT INTO receiving_orders_cn (id, batch_no, status, org_id, arrived_at)
      VALUES ('cn-order-pack-direct', 'HK-KOA-20261216-01', 'in_hand', 5, now())`);
  await client.db.execute(sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, org_id)
      VALUES ('cn-inv-pack-1', 'cn-order-pack-direct', '2026032515', 5),
             ('cn-inv-pack-2', 'cn-order-pack-direct', '2026032545', 5)`);
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, line_qty, received_qty, org_id, sub_inventory_code)
        VALUES ('cn-item-pack-1', 'cn-inv-pack-1', 'PART-A', 300000, 300000, 5, 'SHSZ'),
               ('cn-item-pack-2', 'cn-inv-pack-1', 'PART-B', 30000, 30000, 5, 'SHSZ'),
               ('cn-item-pack-3', 'cn-inv-pack-2', 'PART-C', 70000, 70000, 5, 'SHSZ')`
  );
  await client.db.execute(sql`INSERT INTO put_away_tasks_cn (id, receiving_order_cn_id, org_id, sub_inventory_code, status)
      VALUES ('cn-task-pack-direct', 'cn-order-pack-direct', 5, 'SHSZ', 'pending')`);
  await seedWorkflow("wf-pack-direct", "TE-PACK-DIRECT-1", "proc-pack-direct", "HK-KOA-20261216-01");
  processStates = { "proc-pack-direct": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-pack-direct'`);
    assert.equal(wf!.status, "completed"); // no verify parking
    const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = 'cn-order-pack-direct'`);
    assert.equal(order!.status, "in_hand");
    const items = await queryAll<{ receivedQty: number }>(client.db, sql`SELECT received_qty AS "receivedQty" FROM receiving_invoice_items_cn WHERE receiving_invoice_id LIKE 'cn-inv-pack%' ORDER BY id`);
    assert.deepEqual(items.map((i) => i.receivedQty), [300000, 30000, 70000]); // untouched
    const tasks = await queryAll<{ id: string }>(client.db, sql`SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = 'cn-order-pack-direct'`);
    assert.equal(tasks.length, 1); // no double task
  });
});

test("cron: legacy workflow without batch_no parks in verify via invoice_no fallback", async () => {
  await reseed(client);
  const orderId = await seedCnOrder("TE-LEGACY-FALLBACK");
  await seedWorkflow("wf-7", "TE-LEGACY-FALLBACK", "proc-7"); // batch_no NULL
  processStates = { "proc-7": "completed" };

  await withFake(async () => {
    await runReceivingCnSyncOnce(client.db);
    const order = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`);
    assert.equal(order!.status, "pending"); // admin-verify gate
    const wf = await queryGet<{ status: string }>(client.db, sql`SELECT status FROM receiving_cn_workflows WHERE id = 'wf-7'`);
    assert.equal(wf!.status, "verify");
  });
});
