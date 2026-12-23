// CN GIT confirm (owner decision 2026-12-23): when a CN order finishes
// receiving — the PDA receiving-scan finalize OR the admin 確認收貨 confirm —
// the backend kicks a dedicated DocPal workflow (excel_result_data + a
// rendered 收貨確認及付款通知書 .xlsx) and tracks it on receiving_cn_workflows
// (phase 'git_confirm'). Rules under test:
//   unset DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID → silently off;
//   both triggers kick; idempotent (no re-kick while active); a DocPal
//   failure never blocks the receiving call and lands on a failed tracking
//   row; admin reset cancels an active kick; the status cron completes a
//   git_confirm row verbatim (no verify/finalize machinery).
// The DocPal workflow calls go to a dedicated fake server (DOCPAL_URL is read
// at call time); the JWT comes from the shared fake-DocPal login.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import ExcelJS from "exceljs";
import { setupTestDb, reseed, TEST_DATABASE_URL, FAKE_DOCPAL_URL, type TestDb } from "../../db/test-helper.js";
import { _setCnReceivingForTests, _resetFlowConfigForTests, _setPickingShelfScanForTests } from "../../config.js";
import { queryAll, queryGet } from "../../db/query.js";
import { runReceivingCnSyncOnce } from "../../jobs/receivingCnSync.js";
import { buildCnReceivingConfirmXlsx } from "../../export/cnReceivingConfirm.js";
import type { CnConfirmExportDetail } from "../../export/cnReceivingConfirm.js";

// Legacy shelf-scan mode — these tests scan without a shelf (pattern of the
// admin/receivingCn tests).
before(() => _setPickingShelfScanForTests("off"));

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.WAREHOUSE_CODE = "hk";

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];

const GIT_WORKFLOW_ID = "cn-git-confirm-def-1";

// --- fake DocPal workflow server ----------------------------------------------

interface FakeWorkflowState {
  startFails: boolean;
  processState: string;
  requests: { method: string; url: string; body: string }[];
}

let fake: FakeWorkflowState;
let fakeServer: Server;
let fakeUrl: string;

function startFakeWorkflowServer(): Promise<string> {
  fake = { startFails: false, processState: "running", requests: [] };
  fakeServer = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      fake.requests.push({ method: req.method ?? "", url: req.url ?? "", body: raw });
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/api/docpal/workflow/upload/file") {
        return json(200, { code: 200, result: true, data: { id: "doc-git-1", name: "upload" } });
      }
      if (req.method === "DELETE" && url.startsWith("/api/docpal/workflow/task/attachment")) {
        return json(200, { code: 200, result: true, data: null });
      }
      if (req.method === "POST" && url === "/oniflow/api/v1/processes") {
        if (fake.startFails) return json(500, { code: 500, message: "process start exploded" });
        return json(201, { code: 201, data: { id: "proc-git-1", business_key: "bk-git-1" } });
      }
      if (req.method === "GET" && url.startsWith("/oniflow/api/v1/processes/")) {
        return json(200, { code: 200, result: true, data: { id: "proc-git-1", state: { type: fake.processState } } });
      }
      json(404, { message: "not found" });
    });
  });
  return new Promise((resolve) => {
    fakeServer.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`);
    });
  });
}

// --- helpers --------------------------------------------------------------------

async function login(username: string, password: string): Promise<string> {
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).token as string;
}

/** A scanning CN order (post admin-confirm, pre-finalize) with one fully
 *  scanned item — ready for the PDA finalize. */
async function seedScanningCnOrder(batchNo: string, poNo: string): Promise<{ orderId: string; itemId: string }> {
  const orderId = `git-order-${batchNo}`;
  const itemId = `git-item-${batchNo}`;
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id, arrived_at)
        VALUES (${orderId}, ${batchNo}, 'scanning', '2026-12-23', 2, NOW())`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, org_id)
        VALUES (${`git-inv-${batchNo}`}, ${orderId}, ${batchNo}, 100, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, po_no, po_line, line_qty,
               received_qty, ctn_no, packing_list_num, date_code, org_id, sub_inventory_code, scan_status, scan_qty)
        VALUES (${itemId}, ${`git-inv-${batchNo}`}, 'AMP(RK73B1JTTD181G)', 'WCL/181G', ${poNo}, '1', 100,
               100, 'CTN-7', 'PL-9', '2641', 14, 'GZSZ', 'ok', 100)`
  );
  return { orderId, itemId };
}

/** A pending CN order (pre admin-confirm). */
async function seedPendingCnOrder(batchNo: string, poNo: string): Promise<{ orderId: string; itemId: string }> {
  const orderId = `git-order-${batchNo}`;
  const itemId = `git-item-${batchNo}`;
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id)
        VALUES (${orderId}, ${batchNo}, 'pending', '2026-12-23', 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, org_id)
        VALUES (${`git-inv-${batchNo}`}, ${orderId}, ${batchNo}, 100, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, po_no, po_line, line_qty,
               received_qty, ctn_no, packing_list_num, date_code, org_id, sub_inventory_code)
        VALUES (${itemId}, ${`git-inv-${batchNo}`}, 'RK73B1JTTD181G', 'WCL/181G', ${poNo}, '1', 100,
               0, 'CTN-7', 'PL-9', '2641', 14, 'GZSZ')`
  );
  return { orderId, itemId };
}

/** The po/sub pairs the item FK + put-away-task FK need. */
async function seedDerivedOrgInfoPairs() {
  for (const [id, orgId, sub] of [
    ["test-orginfo-git-1", 14, "GZSZ"],
    ["test-orginfo-git-2", 7, "SZSZ1"],
  ] as const) {
    await client.db.execute(
      sql`INSERT INTO org_info (id, org_id, secondary_inventory_name) VALUES (${id}, ${orgId}, ${sub})
          ON CONFLICT ON CONSTRAINT org_info_org_subinv_unique DO NOTHING`
    );
  }
}

interface GitConfirmRow {
  id: string;
  status: string;
  error: string | null;
  docpalProcessId: string | null;
  docpalDocumentId: string | null;
  batchNo: string | null;
  payload: Record<string, unknown>;
}

/** The kick is fire-and-forget — poll until the batch's git_confirm row
 *  reaches the expected status (or any row exists when status omitted). */
async function waitForGitConfirmRow(batchNo: string, status?: string, timeoutMs = 5000): Promise<GitConfirmRow> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await queryAll<GitConfirmRow>(
      client.db,
      sql`SELECT id, status, error, docpal_process_id AS "docpalProcessId", docpal_document_id AS "docpalDocumentId",
                 batch_no AS "batchNo", payload
          FROM receiving_cn_workflows
          WHERE phase = 'git_confirm' AND batch_no = ${batchNo}
          ORDER BY created_date DESC`
    );
    const hit = status ? rows.find((r) => r.status === status) : rows[0];
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`no git_confirm row (${status ?? "any"}) for ${batchNo} within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function lastKickBody(): { start_user_id: string; definition_id: string; variables: Record<string, unknown> } {
  const kicks = fake.requests.filter((r) => r.method === "POST" && r.url === "/oniflow/api/v1/processes");
  assert.ok(kicks.length > 0, "no workflow kick was sent");
  return JSON.parse(kicks[kicks.length - 1].body);
}

before(async () => {
  fakeUrl = await startFakeWorkflowServer();
  process.env.RECEIVING_CN_SYNC = "off"; // the suite drives the cron pass itself
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  _setCnReceivingForTests(true);
});

after(() => {
  delete process.env.DOCPAL_WORKFLOW_TOKEN;
  delete process.env.DOCPAL_TENANT_ID;
  delete process.env.DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID;
  delete process.env.RECEIVING_CN_SYNC;
  _resetFlowConfigForTests();
  fakeServer.close();
});

/** Switch DOCPAL_URL to the workflow fake for the duration (the kick reads it
 *  at call time; restored only after the awaited poll). */
async function withWorkflowFake(fn: () => Promise<void>): Promise<void> {
  const saved = process.env.DOCPAL_URL;
  process.env.DOCPAL_URL = fakeUrl;
  process.env.DOCPAL_WORKFLOW_TOKEN = "git-test-token";
  process.env.DOCPAL_TENANT_ID = "demo";
  process.env.DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID = GIT_WORKFLOW_ID;
  try {
    await fn();
  } finally {
    process.env.DOCPAL_URL = saved ?? FAKE_DOCPAL_URL;
    delete process.env.DOCPAL_WORKFLOW_TOKEN;
    delete process.env.DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID;
  }
}

// --- config getter ---------------------------------------------------------------

test("unset DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID: finalize does NOT kick and records nothing", async () => {
  await reseed(client);
  await seedDerivedOrgInfoPairs();
  const { orderId } = await seedScanningCnOrder("HK-GIT-OFF-1", "329063176T3");
  const token = await login("operator", "DocPal2026!");
  fake.requests = [];
  // Feature env deliberately unset.
  const res = await app.request(`/receiving-cn/scan-tasks/${orderId}/finalize`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision: 0 }),
  });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 400));
  const kicks = fake.requests.filter((r) => r.url === "/oniflow/api/v1/processes");
  assert.equal(kicks.length, 0);
  const rows = await queryAll<unknown>(
    client.db,
    sql`SELECT id FROM receiving_cn_workflows WHERE phase = 'git_confirm'`
  );
  assert.equal(rows.length, 0);
});

// --- PDA scan finalize trigger ----------------------------------------------------

test("PDA scan finalize kicks the GIT confirm workflow: payload shape, batch_no/org/creator, items mapping", async () => {
  await reseed(client);
  await seedDerivedOrgInfoPairs();
  const { orderId } = await seedScanningCnOrder("HK-TE-20261223-31", "329063176T3");
  const token = await login("operator", "DocPal2026!");
  fake.requests = [];
  await withWorkflowFake(async () => {
    const res = await app.request(`/receiving-cn/scan-tasks/${orderId}/finalize`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: 0 }),
    });
    assert.equal(res.status, 200);
    const row = await waitForGitConfirmRow("HK-TE-20261223-31", "workflow_running");
    assert.equal(row.docpalProcessId, "proc-git-1");
    assert.equal(row.docpalDocumentId, "doc-git-1");

    const body = lastKickBody();
    assert.equal(body.definition_id, GIT_WORKFLOW_ID);
    assert.equal(body.start_user_id, "operator");
    const v = body.variables;
    assert.equal(v.batch_no, "HK-TE-20261223-31"); // the order's existing CN 編號
    assert.equal(v.org_id, 2); // the order's own org_id
    assert.equal(v.__system__user_creator_id, "operator");
    assert.equal(v.__system__user_creator_name, "Demo Operator");
    assert.equal(v.__system__user_creator_email, null);

    const entries = (v.excel_result_data as Record<string, unknown>[]) ?? [];
    assert.equal(entries.length, 1);
    assert.equal(entries[0].receivedOffice, "香港倉"); // WAREHOUSE_CODE=hk
    assert.equal(entries[0].supplier, "TE"); // workflow supplier fallback
    assert.equal(entries[0].invoiceNo, "HK-TE-20261223-31");
    assert.equal(entries[0].receivedDate, "2026-12-23");
    const items = entries[0].items as Record<string, unknown>[];
    assert.equal(items.length, 1);
    assert.equal(items[0].partNo, "AMP(RK73B1JTTD181G)"); // TE wrapper preserved, never normalized
    assert.equal(items[0].qty, 100); // received_qty
    assert.equal(items[0].cartonNo, "CTN-7");
    assert.equal(items[0].orderNo, "PL-9"); // packing-list no (jsonb orderNo absent)
    assert.equal(items[0].office, "GZSZ");
    assert.equal(items[0].poNo, "329063176T3");

    const files = (v.file_list_info as Record<string, unknown>[]) ?? [];
    assert.equal(files.length, 1);
    assert.equal(files[0].id, "doc-git-1");
    assert.equal(files[0].mime_type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(String(files[0].file_name).endsWith(".xlsx"), true);
  });
});

// --- admin confirm trigger ----------------------------------------------------------

test("admin confirm kicks the GIT confirm workflow (trigger admin_confirm)", async () => {
  await reseed(client);
  await seedDerivedOrgInfoPairs();
  await seedPendingCnOrder("HK-TE-20261223-32", "329063176T3");
  const token = await login("admin", "DocPalAdmin2026!");
  fake.requests = [];
  await withWorkflowFake(async () => {
    const res = await app.request("/admin/receiving-cn/orders/HK-TE-20261223-32/confirm", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200); // confirm itself is NOT blocked by DocPal
    const row = await waitForGitConfirmRow("HK-TE-20261223-32", "workflow_running");
    assert.equal(row.docpalProcessId, "proc-git-1");
    const body = lastKickBody();
    assert.equal(body.variables.batch_no, "HK-TE-20261223-32");
    assert.equal((row.payload as Record<string, unknown>).trigger, "admin_confirm");
  });
});

// --- idempotency ----------------------------------------------------------------------

test("idempotent: an active git_confirm workflow suppresses the second kick", async () => {
  await reseed(client);
  await seedDerivedOrgInfoPairs();
  const { orderId } = await seedScanningCnOrder("HK-GIT-DUP-1", "329063176T3");
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, batch_no, status, payload, created_by)
        VALUES ('git-active-1', 'git_confirm', 'HK-GIT-DUP-1', 'workflow_running', '{}', 'operator')`
  );
  const token = await login("operator", "DocPal2026!");
  fake.requests = [];
  await withWorkflowFake(async () => {
    const res = await app.request(`/receiving-cn/scan-tasks/${orderId}/finalize`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: 0 }),
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 400));
    const kicks = fake.requests.filter((r) => r.url === "/oniflow/api/v1/processes");
    assert.equal(kicks.length, 0); // deduped — no second kick
    const rows = await queryAll<unknown>(
      client.db,
      sql`SELECT id FROM receiving_cn_workflows WHERE phase = 'git_confirm' AND batch_no = 'HK-GIT-DUP-1'`
    );
    assert.equal(rows.length, 1);
  });
});

// --- failure does not block, and is recorded --------------------------------------------

test("DocPal kick failure: finalize/confirm still 200, workflow error recorded", async () => {
  await reseed(client);
  await seedDerivedOrgInfoPairs();
  const { orderId } = await seedScanningCnOrder("HK-GIT-FAIL-1", "329063176T3");
  const token = await login("operator", "DocPal2026!");
  fake.requests = [];
  await withWorkflowFake(async () => {
    fake.startFails = true;
    try {
      const res = await app.request(`/receiving-cn/scan-tasks/${orderId}/finalize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: 0 }),
      });
      assert.equal(res.status, 200); // the receiving finalize is NOT blocked
      const detail = (await res.json()) as { putAwayTaskId: string | null };
      assert.ok(detail.putAwayTaskId); // the put-away task still landed
      const row = await waitForGitConfirmRow("HK-GIT-FAIL-1", "failed");
      assert.equal(row.docpalProcessId, null);
      assert.match(row.error ?? "", /process start exploded|docpal_workflow/);
      // The orphaned attachment was cleaned up.
      const deletes = fake.requests.filter((r) => r.method === "DELETE" && r.url.startsWith("/api/docpal/workflow/task/attachment"));
      assert.equal(deletes.length, 1);
    } finally {
      fake.startFails = false;
    }
  });
});

// --- admin reset cancels an active kick ---------------------------------------------------

test("admin reset cancels the batch's active git_confirm workflow", async () => {
  await reseed(client);
  await seedDerivedOrgInfoPairs();
  const { orderId } = await seedScanningCnOrder("HK-GIT-RST-1", "329063176T3");
  // A finalized order (in_hand) so the reset has something to reset.
  await client.db.execute(sql`UPDATE receiving_orders_cn SET status = 'in_hand' WHERE id = ${orderId}`);
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, batch_no, status, payload, created_by)
        VALUES ('git-reset-1', 'git_confirm', 'HK-GIT-RST-1', 'workflow_running', '{}', 'operator')`
  );
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await app.request("/admin/receiving-cn/orders/HK-GIT-RST-1/reset", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const row = await queryGet<{ status: string; error: string | null }>(
    client.db,
    sql`SELECT status, error FROM receiving_cn_workflows WHERE id = 'git-reset-1'`
  );
  assert.equal(row!.status, "cancelled");
  assert.match(row!.error ?? "", /reset/);
});

// --- status cron: git_confirm rows complete verbatim ---------------------------------------

test("cron: a completed git_confirm workflow is completed WITHOUT verify/finalize", async () => {
  await reseed(client);
  await seedDerivedOrgInfoPairs();
  const { orderId } = await seedScanningCnOrder("HK-GIT-CRON-1", "329063176T3");
  await client.db.execute(sql`UPDATE receiving_orders_cn SET status = 'in_hand' WHERE id = ${orderId}`);
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, batch_no, status, payload, created_by, docpal_process_id)
        VALUES ('git-cron-1', 'git_confirm', 'HK-GIT-CRON-1', 'workflow_running', '{}', 'operator', 'proc-git-1')`
  );
  fake.requests = [];
  await withWorkflowFake(async () => {
    fake.processState = "completed";
    try {
      await runReceivingCnSyncOnce(client.db);
    } finally {
      fake.processState = "running";
    }
    const row = await queryGet<{ status: string; error: string | null }>(
      client.db,
      sql`SELECT status, error FROM receiving_cn_workflows WHERE id = 'git-cron-1'`
    );
    assert.equal(row!.status, "completed"); // stamped completed directly
    assert.equal(row!.error, null);
    // The order was NOT touched by the finalize machinery.
    const order = await queryGet<{ status: string }>(
      client.db,
      sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`
    );
    assert.equal(order!.status, "in_hand");
  });
});

// --- excel generation shape -----------------------------------------------------------

test("buildCnReceivingConfirmXlsx: bytes parse back with one item row per item", async () => {
  const detail: CnConfirmExportDetail = {
    order: { batchNo: "HK-TE-20261223-01", deliveryDate: "2026-12-23", scannedByNames: "Demo Operator" },
    items: [
      {
        invoiceNo: "HK-TE-20261223-01", partNo: "AMP(X)", wclItemNo: "WCL/X", poNo: "329063176T3", poLine: "1",
        lineQty: 100, receivedQty: 100, ctnNo: "CTN-1", packingListNum: "PL-1", dateCode: "2641",
        subInventoryCode: "GZSZ", suggestedShelf: null, additionalData: null, orderData: null,
        scanStatus: "ok", scanQty: 100, scanReason: null, scanNote: null,
      },
      {
        invoiceNo: "HK-TE-20261223-01", partNo: "AMP(Y)", wclItemNo: "WCL/Y", poNo: "329063176T3", poLine: "2",
        lineQty: 50, receivedQty: 50, ctnNo: "CTN-2", packingListNum: "PL-2", dateCode: "2641",
        subInventoryCode: "GZSZ", suggestedShelf: null, additionalData: null, orderData: null,
        scanStatus: "warning", scanQty: 45, scanReason: "qty_mismatch", scanNote: "短裝5",
      },
    ],
    workflow: null,
  };
  const bytes = await buildCnReceivingConfirmXlsx(detail, { warehouseCode: "hk" });
  assert.ok(bytes.length > 0);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes.slice().buffer as ArrayBuffer);
  const ws = wb.getWorksheet("收貨確認及付款通知書");
  assert.ok(ws);
  // 6 header rows + 1 column header + 2 item rows + totals/notes/footer = aoa length.
  assert.equal(ws.actualRowCount >= 10, true);
  assert.equal(ws.getCell("A1").text, "收貨確認及付款通知書");
  // First item row: 型號 = wcl_item_no, 實貨數 = scanned qty.
  const itemHeaderRow = 8; // aoa row 7 (title, 編號, blank, office, supplier, invoice, 收貨人 rows before the header)
  assert.equal(ws.getRow(itemHeaderRow).getCell(4).text, "型號");
  assert.equal(ws.getRow(itemHeaderRow + 1).getCell(4).text, "WCL/X");
  assert.equal(ws.getRow(itemHeaderRow + 1).getCell(7).text, "100");
  assert.equal(ws.getRow(itemHeaderRow + 2).getCell(4).text, "WCL/Y");
  assert.equal(ws.getRow(itemHeaderRow + 2).getCell(10).text, "qty_mismatch / 短裝5");
});
