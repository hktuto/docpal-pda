// Admin CN receiving routes (spec
// docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md):
// payload validation, upload → workflow kick → tracking row, kick-failure
// attachment cleanup, list/detail. The DocPal workflow/file calls go to a
// dedicated fake server (DOCPAL_URL is read at call time); the admin JWT
// comes from the shared fake-DocPal login in test-helper.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setupTestDb, reseed, TEST_DATABASE_URL, FAKE_DOCPAL_URL, type TestDb } from "../../db/test-helper.js";
import postgres from "postgres";
import { _setCnReceivingForTests, _resetFlowConfigForTests, _setReceivingCnForTests } from "../../config.js";
import { cnNumberPrefix } from "../../db/receivingCn.js";
import { queryAll, queryGet } from "../../db/query.js";
import { transactionLogs } from "../../db/schema/index.js";
import { completeCnPutAwayTx } from "../../db/putawayCn.js";
import { _setPickingShelfScanForTests } from "../../config.js";

// Legacy shelf-scan mode for these tests — they predate the pickingShelfScan
// require-match default (2026-12-01) and scan without a shelf.
before(() => _setPickingShelfScanForTests("off"));


process.env.DATABASE_URL = TEST_DATABASE_URL;
// dotenv (via seed.ts) loads the local apps/backend/.env — stamp the HK
// default explicitly so an SZ dev checkout (WAREHOUSE_CODE=sz) doesn't
// re-seed the SZ world / prefix numbers SZ- (pattern of bugReports/pickingList
// tests).
process.env.WAREHOUSE_CODE = "hk";

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];

const WORKFLOW_TOKEN = "workflow-service-token";
const EXCEL_WORKFLOW_ID = "cn-excel-def-1";
const PDF_WORKFLOW_ID = "cn-pdf-def-1";

// --- fake DocPal workflow server ----------------------------------------------

interface FakeWorkflowState {
  startFails: boolean;
  processState: string;
  requests: { method: string; url: string; body: string; headers: Record<string, unknown> }[];
  /** Opt-in upload ids — shifted per upload when set; default is "doc-1". */
  docIds: string[];
}

let fake: FakeWorkflowState;
let fakeServer: Server;
let fakeUrl: string;

function startFakeWorkflowServer(): Promise<string> {
  fake = { startFails: false, processState: "running", requests: [], docIds: [] };
  fakeServer = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      fake.requests.push({ method: req.method ?? "", url: req.url ?? "", body: raw, headers: req.headers as Record<string, unknown> });
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/api/docpal/workflow/upload/file") {
        const id = fake.docIds.length > 0 ? fake.docIds.shift()! : "doc-1";
        return json(200, { code: 200, result: true, data: { id, name: "TE20261010-2.xls" } });
      }
      if (req.method === "DELETE" && url.startsWith("/api/docpal/workflow/task/attachment")) {
        return json(200, { code: 200, result: true, data: null });
      }
      if (req.method === "POST" && url === "/oniflow/api/v1/processes") {
        if (fake.startFails) return json(500, { code: 500, message: "process start exploded" });
        return json(201, { code: 201, data: { id: "proc-1", business_key: "bk-1", state: { type: fake.processState } } });
      }
      if (req.method === "GET" && url.startsWith("/oniflow/api/v1/processes/")) {
        return json(200, { code: 200, result: true, data: { id: "proc-1", state: { type: fake.processState } } });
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

function excelFile(overrides: Record<string, unknown> = {}) {
  return { filename: "TE20261010-2.xls", brand: "TE", payload: VALID_PAYLOAD, ...overrides };
}

async function postExcel(token: string, files: unknown[]) {
  return app.request("/admin/receiving-cn/excel", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ files }),
  });
}

const VALID_PAYLOAD = {
  receivedOffice: "HK",
  supplier: "TE",
  receiptNo: "",
  invoiceNo: "TE20261010-2",
  receivedDate: "2026-10-10",
  items: [
    {
      // Wire contract (swapped vs the sheet): orderNo carries the 发货項
      // value (blank is fine), poNo carries the 訂單號 (required).
      orderNo: "",
      cartonNo: "1",
      ctnNo: "CTN-1",
      partNo: "iC-HAUS-001",
      dateCode: "2641",
      qty: "500",
      weight: "1.5",
      office: "2",
      poNo: "329062100T3",
      remark: "",
    },
  ],
};

before(async () => {
  fakeUrl = await startFakeWorkflowServer();
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  process.env.DOCPAL_WORKFLOW_TOKEN = WORKFLOW_TOKEN;
  process.env.DOCPAL_CN_EXCEL_WORKFLOW_ID = EXCEL_WORKFLOW_ID;
  process.env.DOCPAL_CN_PDF_WORKFLOW_ID = PDF_WORKFLOW_ID;
  _setCnReceivingForTests(true); // the route guard 404s the whole surface when the step is off
});

after(() => {
  delete process.env.DOCPAL_WORKFLOW_TOKEN;
  delete process.env.DOCPAL_CN_EXCEL_WORKFLOW_ID;
  delete process.env.DOCPAL_CN_PDF_WORKFLOW_ID;
  _resetFlowConfigForTests();
  fakeServer.close();
});

// Every upload test points DOCPAL_URL at the workflow fake; tests that need the
// login fake restore it themselves.
async function withWorkflowFake(fn: () => Promise<void>): Promise<void> {
  const saved = process.env.DOCPAL_URL;
  process.env.DOCPAL_URL = fakeUrl;
  try {
    await fn();
  } finally {
    process.env.DOCPAL_URL = saved ?? FAKE_DOCPAL_URL;
  }
}

// --- validation -------------------------------------------------------------------

test("config gate: every /admin/receiving-cn route 404s while the receiving-cn step is off", async () => {
  await reseed(client);
  _setCnReceivingForTests(false);
  try {
    const token = await login("admin", "DocPalAdmin2026!");
    const list = await app.request("/admin/receiving-cn", { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(list.status, 404);
    const orders = await app.request("/admin/receiving-cn/orders", { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(orders.status, 404);
    const upload = await postExcel(token, [excelFile()]);
    assert.equal(upload.status, 404);
    assert.match(await upload.text(), /not_found/);
  } finally {
    _setCnReceivingForTests(true);
  }
});

test("excel upload: empty files array → 400 invalid_payload", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const missing = await postExcel(token, []);
  assert.equal(missing.status, 400);
  assert.match(await missing.text(), /files must be a non-empty array/);

  const notObject = await postExcel(token, ["nope"]);
  assert.equal(notObject.status, 400);
  assert.match(await notObject.text(), /files\[0\] must be an object/);
});

test("excel upload: invalid brand override → 400 invalid_payload", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  for (const brand of ["1KO", "KOA INC", "A".repeat(12)]) {
    const res = await postExcel(token, [excelFile({ brand })]);
    assert.equal(res.status, 400, String(brand));
    assert.match(await res.text(), /brand must match/);
  }
});

test("excel upload: blank brand derives from the first item's parts master", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await client.db.execute(
    sql`INSERT INTO parts (id, brand, part_no, wcl_item_no)
        VALUES ('p-derive-test', 'KOA', 'KOA+RK73H2BRTTD 4303F', 'WCL-KOA-DERIVE')`
  );
  const payload = {
    ...VALID_PAYLOAD,
    items: [{ ...VALID_PAYLOAD.items[0], brand: undefined, partNo: "KOA+RK73H2BRTTD 4303F" }],
  };
  const res = await postExcel(token, [excelFile({ brand: "", payload })]);
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { batchNo: string }[] };
  assert.match(orders[0].batchNo, /^HK-KOA-\d{8}-\d{2}$/); // [WH]-[brand]-yyyymmdd-seq

  // No unique parts-master brand → 400 naming the item.
  const bad = await postExcel(token, [
    excelFile({ brand: undefined, payload: { ...VALID_PAYLOAD, items: [{ ...VALID_PAYLOAD.items[0], partNo: "NO-SUCH-PART" }] } }),
  ]);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /no unique parts-master brand/);
});

test("excel upload: payload shape errors → 400 invalid_payload", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const cases: unknown[] = [
    { ...VALID_PAYLOAD, items: [] },
    { ...VALID_PAYLOAD, items: [{ ...VALID_PAYLOAD.items[0], partNo: "" }] },
    { ...VALID_PAYLOAD, items: [{ ...VALID_PAYLOAD.items[0], poNo: undefined }] },
    { ...VALID_PAYLOAD, items: [{ ...VALID_PAYLOAD.items[0], qty: 0 }] },
    { ...VALID_PAYLOAD, items: [{ ...VALID_PAYLOAD.items[0], qty: "abc" }] },
    { ...VALID_PAYLOAD, supplier: 42 },
  ];
  for (const payload of cases) {
    const res = await postExcel(token, [excelFile({ payload })]);
    assert.equal(res.status, 400, JSON.stringify(payload));
    assert.match(await res.text(), /invalid_payload/);
  }
});

// --- happy path -------------------------------------------------------------------

test("excel upload: one file → pending order + items + completed tracking row, no DocPal call", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postExcel(token, [excelFile()]);
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  assert.equal(orders.length, 1);
  const batchNo = orders[0].batchNo;
  assert.match(batchNo, /^HK-TE-\d{8}-\d{2}$/); // [WH]-[brand]-yyyymmdd-seq
  // The local path never touches the DocPal workflow server.
  assert.equal(fake.requests.length, 0);

  const order = await queryGet<{
    status: string;
    deliveryDate: Date;
    orgId: number;
    arrivedAt: Date | null;
  }>(
    client.db,
    sql`SELECT status, delivery_date AS "deliveryDate", org_id AS "orgId", arrived_at AS "arrivedAt"
        FROM receiving_orders_cn WHERE id = ${orders[0].id}`
  );
  assert.equal(order!.status, "pending");
  assert.equal(order!.orgId, 14); // 329-prefix po_no → GZSZ org
  assert.equal(order!.arrivedAt, null); // prepare/confirm stamps arrival later
  assert.equal(order!.deliveryDate.toISOString(), "2026-10-10T00:00:00.000Z"); // sheet 收貨日期

  const item = await queryGet<{
    poNo: string;
    poLine: string;
    partNo: string;
    lineQty: number;
    receivedQty: number;
    dateCode: string;
    ctnNo: string;
    orgId: number;
    subInventoryCode: string;
    additionalData: { source: string; filename: string; invoiceNo: string };
  }>(
    client.db,
    sql`SELECT po_no AS "poNo", po_line AS "poLine", part_no AS "partNo", line_qty AS "lineQty",
               received_qty AS "receivedQty", date_code AS "dateCode", ctn_no AS "ctnNo", org_id AS "orgId",
               sub_inventory_code AS "subInventoryCode", additional_data AS "additionalData"
        FROM receiving_invoice_items_cn WHERE receiving_invoice_id =
          (SELECT id FROM receiving_invoices_cn WHERE invoice_no = ${batchNo})`
  );
  // Swapped wire contract: poNo carries the 訂單號.
  assert.equal(item!.poNo, "329062100T3");
  assert.equal(item!.poLine, "1");
  assert.equal(item!.lineQty, 500);
  assert.equal(item!.receivedQty, 0); // the PDA scan fills it
  assert.equal(item!.dateCode, "2641");
  assert.equal(item!.ctnNo, "CTN-1"); // 箱號 → ctn_no
  assert.equal(item!.orgId, 14);
  assert.equal(item!.subInventoryCode, "GZSZ");
  assert.equal(item!.additionalData.source, "excel");
  assert.equal(item!.additionalData.invoiceNo, "TE20261010-2");

  const wf = await queryGet<{
    phase: string;
    status: string;
    invoiceNo: string;
    supplier: string;
    filename: string;
    docpalProcessId: string | null;
    batchNo: string;
    payload: { invoiceNo: string };
  }>(
    client.db,
    sql`SELECT phase, status, invoice_no AS "invoiceNo", supplier, filename,
               docpal_process_id AS "docpalProcessId", batch_no AS "batchNo", payload
        FROM receiving_cn_workflows WHERE batch_no = ${batchNo}`
  );
  assert.equal(wf!.phase, "excel");
  assert.equal(wf!.status, "completed");
  assert.equal(wf!.invoiceNo, "TE20261010-2"); // sheet 編號 kept for the list join
  assert.equal(wf!.supplier, "TE");
  assert.equal(wf!.docpalProcessId, null); // the status cron ignores this row
  assert.equal(wf!.payload.invoiceNo, "TE20261010-2");

  const logs = await queryAll<{ entity: string; toState: string }>(
    client.db,
    sql`SELECT entity_type AS entity, to_state AS "toState" FROM transaction_logs
        WHERE entity_id = ${orders[0].id} OR entity_id =
          (SELECT id FROM receiving_cn_workflows WHERE batch_no = ${batchNo})`
  );
  assert.deepEqual(logs.map((l) => `${l.entity}:${l.toState}`).sort(), [
    "receiving_cn_workflow:completed",
    "receiving_order_cn:pending",
  ]);
});

test("excel upload: multi-file → N pending orders, same-brand numbering continues", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postExcel(token, [
    excelFile({ brand: "koa", payload: { ...VALID_PAYLOAD, invoiceNo: "KOA-001" } }),
    excelFile({ filename: "收货确认2.xls", brand: "KOA", payload: { ...VALID_PAYLOAD, invoiceNo: "KOA-002" } }),
  ]);
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  const ymd = new Date().getFullYear().toString() + String(new Date().getMonth() + 1).padStart(2, "0") + String(new Date().getDate()).padStart(2, "0");
  assert.equal(orders[0].batchNo, `HK-KOA-${ymd}-01`); // brand uppercased, WH prefix
  assert.equal(orders[1].batchNo, `HK-KOA-${ymd}-02`);
  const n = await queryGet<{ c: number }>(client.db, sql`SELECT COUNT(*)::int AS c FROM receiving_orders_cn`);
  assert.equal(n!.c, 2);
});

test("excel upload: 訂單號 groups route their own org/sub; order org = first group", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const payload = {
    ...VALID_PAYLOAD,
    receivedDate: "not-a-date", // falls back to the creation day
    items: [
      { ...VALID_PAYLOAD.items[0], poNo: "329062100T3" }, // → 14/GZSZ
      { ...VALID_PAYLOAD.items[0], poNo: "339062100T3", index: 2 }, // → 5/SHSZ
    ],
  };
  const res = await postExcel(token, [excelFile({ payload })]);
  assert.equal(res.status, 201);
  const { batchNo } = ((await res.json()) as { orders: { id: string; batchNo: string }[] }).orders[0];
  const items = await queryAll<{ poNo: string; orgId: number; sub: string }>(
    client.db,
    sql`SELECT i.po_no AS "poNo", i.org_id AS "orgId", i.sub_inventory_code AS sub
        FROM receiving_invoice_items_cn i
        JOIN receiving_invoices_cn v ON v.id = i.receiving_invoice_id
        WHERE v.invoice_no = ${batchNo} ORDER BY i.po_no`
  );
  assert.deepEqual(items, [
    { poNo: "329062100T3", orgId: 14, sub: "GZSZ" },
    { poNo: "339062100T3", orgId: 5, sub: "SHSZ" },
  ]);
  const order = await queryGet<{ orgId: number; deliveryDate: Date }>(
    client.db,
    sql`SELECT org_id AS "orgId", delivery_date AS "deliveryDate" FROM receiving_orders_cn WHERE batch_no = ${batchNo}`
  );
  const today = new Date();
  const expected = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  assert.equal(order!.deliveryDate.getTime(), expected); // invalid sheet date → creation day
});

// --- truck-manifest (HK) upload: one order, N invoices, arrived + put-away --
// Spec docs/superpowers/specs/2026-11-17-receiving-cn-manifest-single-order-
// design.md

function manifestFile(overrides: Record<string, unknown> = {}) {
  return { filename: "CSZ00-manifest.xls", mode: "manifest", payload: VALID_MANIFEST_PAYLOAD, ...overrides };
}

const VALID_MANIFEST_PAYLOAD = {
  receiptNo: "CSZ00",
  receivedDate: "2026-11-02",
  invoices: [
    {
      invoiceNo: "TE20261010-2",
      totalCtn: 3,
      items: [
        { orderNo: "", cartonNo: "1", ctnNo: "C1", partNo: "iC-HAUS-001", qty: "500", poNo: "329062100T3" },
        { orderNo: "", cartonNo: "1", ctnNo: "C2", partNo: "iC-HAUS-001", qty: "700", poNo: "329062100T4", index: 2 },
      ],
    },
    {
      invoiceNo: "KOA261029K2",
      totalCtn: 1,
      items: [{ orderNo: "", cartonNo: "1", ctnNo: "C3", partNo: "iC-HAUS-001", qty: "300", poNo: "329062100T5" }],
    },
  ],
};

function ymdToday(): string {
  const d = new Date();
  return d.getFullYear().toString() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
}

// Manifest batch_no = [WH]-[Ref](-seq) — WH follows WAREHOUSE_CODE, so the
// expectations read it at runtime instead of hardcoding a prefix. Lazy:
// dotenv/config only loads when the server module graph is imported.
const wh = () => cnNumberPrefix();

test("manifest upload: one file → ONE in_hand order + N invoices + put-away task, no scan step", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postExcel(token, [manifestFile()]);
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  assert.equal(orders.length, 1);
  const orderId = orders[0].id;
  assert.equal(orders[0].batchNo, `${wh()}-CSZ00`); // truck Ref : + warehouse prefix

  const order = await queryGet<{ status: string; orgId: number; arrivedAt: Date | null; arrivedBy: string | null; deliveryDate: Date }>(
    client.db,
    sql`SELECT status, org_id AS "orgId", arrived_at AS "arrivedAt", arrived_by AS "arrivedBy",
               delivery_date AS "deliveryDate"
        FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  assert.equal(order!.status, "in_hand"); // created arrived — the sheet is the verification
  assert.ok(order!.arrivedAt);
  assert.ok(order!.arrivedBy);
  assert.equal(order!.orgId, 14); // first item's 329-prefix po_no → GZSZ org
  assert.equal(order!.deliveryDate.toISOString(), "2026-11-02T00:00:00.000Z");

  const invoices = await queryAll<{ invoiceNo: string; totalQty: number; totalCtn: number | null }>(
    client.db,
    sql`SELECT invoice_no AS "invoiceNo", total_qty AS "totalQty", total_ctn AS "totalCtn"
        FROM receiving_invoices_cn WHERE receiving_order_id = ${orderId} ORDER BY invoice_no`
  );
  assert.deepEqual(invoices, [
    { invoiceNo: "KOA261029K2", totalQty: 300, totalCtn: 1 },
    { invoiceNo: "TE20261010-2", totalQty: 1200, totalCtn: 3 },
  ]);

  const items = await queryAll<{ invoiceNo: string; poNo: string; lineQty: number; receivedQty: number; additionalData: { source: string; invoiceNo: string } }>(
    client.db,
    sql`SELECT ri.invoice_no AS "invoiceNo", i.po_no AS "poNo", i.line_qty AS "lineQty",
               i.received_qty AS "receivedQty", i.additional_data AS "additionalData"
        FROM receiving_invoice_items_cn i
        JOIN receiving_invoices_cn ri ON ri.id = i.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} ORDER BY i.po_no`
  );
  assert.equal(items.length, 3);
  assert.ok(items.every((i) => i.receivedQty === i.lineQty)); // received as-declared
  assert.ok(items.every((i) => i.additionalData.source === "excel-manifest"));
  assert.deepEqual(
    items.map((i) => `${i.invoiceNo}:${i.poNo}`),
    ["TE20261010-2:329062100T3", "TE20261010-2:329062100T4", "KOA261029K2:329062100T5"]
  );

  const task = await queryGet<{ status: string; orgId: number | null; sub: string | null }>(
    client.db,
    sql`SELECT status, org_id AS "orgId", sub_inventory_code AS sub
        FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId}`
  );
  assert.equal(task!.status, "pending");
  assert.deepEqual([task!.orgId, task!.sub], [14, "GZSZ"]); // uniform item pair

  const wf = await queryGet<{ status: string; invoiceNo: string | null; payload: { invoices: unknown[] } }>(
    client.db,
    sql`SELECT status, invoice_no AS "invoiceNo", payload FROM receiving_cn_workflows WHERE batch_no = ${orders[0].batchNo}`
  );
  assert.equal(wf!.status, "completed");
  assert.equal(wf!.invoiceNo, null); // no single sheet 編號 — invoices live in the payload
  assert.equal(wf!.payload.invoices.length, 2);

  const logs = await queryAll<{ entity: string; toState: string }>(
    client.db,
    sql`SELECT entity_type AS entity, to_state AS "toState" FROM transaction_logs
        WHERE entity_id = ${orderId} OR entity_id IN
          (SELECT id FROM receiving_cn_workflows WHERE batch_no = ${orders[0].batchNo})
          OR entity_id IN (SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId})`
  );
  assert.deepEqual(logs.map((l) => `${l.entity}:${l.toState}`).sort(), [
    "put_away_task_cn:pending",
    "receiving_cn_workflow:completed",
    "receiving_order_cn:in_hand",
  ]);
});

test("manifest upload: same truck ref again → -2 suffix", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const first = await postExcel(token, [manifestFile()]);
  assert.equal(first.status, 201);
  const second = await postExcel(token, [manifestFile({ filename: "CSZ00-manifest-2.xls" })]);
  assert.equal(second.status, 201);
  const { orders } = (await second.json()) as { orders: { id: string; batchNo: string }[] };
  assert.equal(orders[0].batchNo, `${wh()}-CSZ00-2`);
});

test("manifest upload: mixed item org/sub pairs → put-away task keeps order org with NULL sub", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const payload = {
    ...VALID_MANIFEST_PAYLOAD,
    invoices: [
      { invoiceNo: "INV-A", items: [{ ...VALID_MANIFEST_PAYLOAD.invoices[0].items[0] }] }, // 329 → 14/GZSZ
      { invoiceNo: "INV-B", items: [{ ...VALID_MANIFEST_PAYLOAD.invoices[0].items[0], poNo: "339062100T9" }] }, // 339 → 5/SHSZ
    ],
  };
  const res = await postExcel(token, [manifestFile({ payload })]);
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  const task = await queryGet<{ orgId: number | null; sub: string | null }>(
    client.db,
    sql`SELECT org_id AS "orgId", sub_inventory_code AS sub
        FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orders[0].id}`
  );
  assert.deepEqual([task!.orgId, task!.sub], [14, null]); // mixed pair → order org, NULL sub
});

test("manifest upload: mixed submit stays all-or-nothing — TE file failure rolls the manifest order back", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const badTe = excelFile({ payload: { ...VALID_PAYLOAD, items: [{ ...VALID_PAYLOAD.items[0], poNo: "" }] } });
  const res = await postExcel(token, [manifestFile(), badTe]);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /invalid_payload/);
  const n = await queryGet<{ c: number }>(client.db, sql`SELECT COUNT(*)::int AS c FROM receiving_orders_cn`);
  assert.equal(n!.c, 0); // the manifest order was rolled back with it
});

// --- direct put-away switch (flow config receivingCn.directPutAway, owner
// decision 2026-12-14): ordinary mode-less excel files skip the admin confirm
// → PDA scan chain like a manifest (order in_hand + received_qty = line_qty
// + the CN put-away task in the same tx). Manifest files are already direct;
// Packlist files follow the switch too (owner decision 2026-12-15: all
// uploads put away directly — the packlist exemption contradicted the
// switch's intent): in_hand + received as-declared + the CN put-away task in
// the same tx, N invoices kept. Switch off = the packlist stays pending.

test("direct put-away ON: ordinary excel upload → in_hand order + received as-declared + put-away task, one tx", async () => {
  await reseed(client);
  _setReceivingCnForTests({ directPutAway: true });
  try {
    const token = await login("admin", "DocPalAdmin2026!");
    const res = await postExcel(token, [excelFile()]);
    assert.equal(res.status, 201);
    const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
    const orderId = orders[0].id;

    const order = await queryGet<{ status: string; arrivedAt: Date | null; arrivedBy: string | null }>(
      client.db,
      sql`SELECT status, arrived_at AS "arrivedAt", arrived_by AS "arrivedBy" FROM receiving_orders_cn WHERE id = ${orderId}`
    );
    assert.equal(order!.status, "in_hand"); // the sheet is the verification
    assert.ok(order!.arrivedAt);
    assert.ok(order!.arrivedBy);

    const item = await queryGet<{ lineQty: number; receivedQty: number }>(
      client.db,
      sql`SELECT line_qty AS "lineQty", received_qty AS "receivedQty" FROM receiving_invoice_items_cn
          WHERE receiving_invoice_id = (SELECT id FROM receiving_invoices_cn WHERE receiving_order_id = ${orderId})`
    );
    assert.equal(item!.receivedQty, item!.lineQty); // received as-declared

    const task = await queryGet<{ status: string; orgId: number | null; sub: string | null }>(
      client.db,
      sql`SELECT status, org_id AS "orgId", sub_inventory_code AS sub
          FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId}`
    );
    assert.equal(task!.status, "pending");
    assert.deepEqual([task!.orgId, task!.sub], [14, "GZSZ"]); // uniform item pair

    const logs = await queryAll<{ entity: string; toState: string }>(
      client.db,
      sql`SELECT entity_type AS entity, to_state AS "toState" FROM transaction_logs
          WHERE entity_id = ${orderId} OR entity_id IN
            (SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId})`
    );
    assert.deepEqual(logs.map((l) => `${l.entity}:${l.toState}`).sort(), [
      "put_away_task_cn:pending",
      "receiving_order_cn:in_hand",
    ]);

    // Tracking row unchanged: completed, no DocPal process — the status cron
    // never sees this order (no workflow_running row), so there is no
    // finalize/verify interaction at all.
    const wf = await queryGet<{ status: string; docpalProcessId: string | null }>(
      client.db,
      sql`SELECT status, docpal_process_id AS "docpalProcessId" FROM receiving_cn_workflows WHERE batch_no = ${orders[0].batchNo}`
    );
    assert.equal(wf!.status, "completed");
    assert.equal(wf!.docpalProcessId, null);
  } finally {
    _setReceivingCnForTests({ directPutAway: false });
  }
});

test("direct put-away ON: mixed po groups → put-away task keeps the order org with NULL sub", async () => {
  await reseed(client);
  _setReceivingCnForTests({ directPutAway: true });
  try {
    const token = await login("admin", "DocPalAdmin2026!");
    const payload = {
      ...VALID_PAYLOAD,
      items: [
        { ...VALID_PAYLOAD.items[0], poNo: "329062100T3" }, // → 14/GZSZ
        { ...VALID_PAYLOAD.items[0], poNo: "339062100T3", index: 2 }, // → 5/SHSZ
      ],
    };
    const res = await postExcel(token, [excelFile({ payload })]);
    assert.equal(res.status, 201);
    const { orders } = (await res.json()) as { orders: { id: string }[] };
    const task = await queryGet<{ orgId: number | null; sub: string | null }>(
      client.db,
      sql`SELECT org_id AS "orgId", sub_inventory_code AS sub
          FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orders[0].id}`
    );
    assert.deepEqual([task!.orgId, task!.sub], [14, null]); // mixed pair → order org, NULL sub
  } finally {
    _setReceivingCnForTests({ directPutAway: false });
  }
});

test("direct put-away ON: packlist upload → in_hand order + received as-declared + put-away task, N invoices kept", async () => {
  await reseed(client);
  _setReceivingCnForTests({ directPutAway: true });
  try {
    const token = await login("admin", "DocPalAdmin2026!");
    const res = await postExcel(token, [packlistFile()]);
    assert.equal(res.status, 201);
    const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
    const orderId = orders[0].id;
    // Packlist numbering rule unchanged: branded namespace.
    assert.match(orders[0].batchNo, /^HK-KOA-\d{8}-\d{2}$/);

    const order = await queryGet<{ status: string; arrivedAt: Date | null; arrivedBy: string | null }>(
      client.db,
      sql`SELECT status, arrived_at AS "arrivedAt", arrived_by AS "arrivedBy" FROM receiving_orders_cn WHERE id = ${orderId}`
    );
    assert.equal(order!.status, "in_hand"); // the packlist is the verification
    assert.ok(order!.arrivedAt);
    assert.ok(order!.arrivedBy);

    // N invoices kept, every line received as-declared (received_qty = line_qty).
    const items = await queryAll<{ receivedQty: number; lineQty: number }>(
      client.db,
      sql`SELECT i.received_qty AS "receivedQty", i.line_qty AS "lineQty" FROM receiving_invoice_items_cn i
          JOIN receiving_invoices_cn ri ON ri.id = i.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orderId}`
    );
    assert.equal(items.length, 3); // same N-invoice structure as pending packlist
    assert.ok(items.every((i) => i.receivedQty === i.lineQty));
    const invoices = await queryGet<{ c: number }>(
      client.db,
      sql`SELECT COUNT(*)::int AS c FROM receiving_invoices_cn WHERE receiving_order_id = ${orderId}`
    );
    assert.equal(invoices!.c, 2);

    const task = await queryGet<{ status: string; orgId: number | null; sub: string | null }>(
      client.db,
      sql`SELECT status, org_id AS "orgId", sub_inventory_code AS sub
          FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId}`
    );
    assert.equal(task!.status, "pending");
    assert.deepEqual([task!.orgId, task!.sub], [5, "SHSZ"]); // uniform 339* pair

    const logs = await queryAll<{ entity: string; toState: string }>(
      client.db,
      sql`SELECT entity_type AS entity, to_state AS "toState" FROM transaction_logs
          WHERE entity_id = ${orderId} OR entity_id IN
            (SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId})`
    );
    assert.deepEqual(logs.map((l) => `${l.entity}:${l.toState}`).sort(), [
      "put_away_task_cn:pending",
      "receiving_order_cn:in_hand",
    ]);
  } finally {
    _setReceivingCnForTests({ directPutAway: false });
  }
});

test("direct put-away OFF: packlist upload keeps its pending flow (regression)", async () => {
  await reseed(client);
  _setReceivingCnForTests({ directPutAway: false });
  try {
    const token = await login("admin", "DocPalAdmin2026!");
    const res = await postExcel(token, [packlistFile()]);
    assert.equal(res.status, 201);
    const { orders } = (await res.json()) as { orders: { id: string }[] };
    const order = await queryGet<{ status: string; arrivedAt: Date | null }>(
      client.db,
      sql`SELECT status, arrived_at AS "arrivedAt" FROM receiving_orders_cn WHERE id = ${orders[0].id}`
    );
    assert.equal(order!.status, "pending");
    assert.equal(order!.arrivedAt, null);
    const item = await queryGet<{ receivedQty: number }>(
      client.db,
      sql`SELECT received_qty AS "receivedQty" FROM receiving_invoice_items_cn i
          JOIN receiving_invoices_cn ri ON ri.id = i.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orders[0].id} LIMIT 1`
    );
    assert.equal(item!.receivedQty, 0); // the scan fills these
    const task = await queryGet<{ c: number }>(
      client.db,
      sql`SELECT COUNT(*)::int AS c FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orders[0].id}`
    );
    assert.equal(task!.c, 0);
  } finally {
    _setReceivingCnForTests({ directPutAway: false });
  }
});

test("manifest upload: payload shape errors → 400 invalid_payload", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const missingInvoices = await postExcel(token, [manifestFile({ payload: { receiptNo: "CSZ00" } })]);
  assert.equal(missingInvoices.status, 400);
  assert.match(await missingInvoices.text(), /invoices must be a non-empty array/);
  const blankInvoiceNo = await postExcel(token, [
    manifestFile({ payload: { ...VALID_MANIFEST_PAYLOAD, invoices: [{ invoiceNo: " ", items: VALID_MANIFEST_PAYLOAD.invoices[0].items }] } }),
  ]);
  assert.equal(blankInvoiceNo.status, 400);
  assert.match(await blankInvoiceNo.text(), /invoiceNo must be non-empty/);
  const badMode = await postExcel(token, [excelFile({ mode: "something" })]);
  assert.equal(badMode.status, 400);
  assert.match(await badMode.text(), /mode must be "manifest" or "packlist"/);
});

// --- KOA packlist (HK) upload: one PENDING order, N invoices, scan chain —
// Spec docs/superpowers/specs/2026-11-24-receiving-cn-koa-packlist-upload-
// design.md

function packlistFile(overrides: Record<string, unknown> = {}) {
  return { filename: "KOA-packlist.xlsx", mode: "packlist", brand: "KOA", payload: VALID_PACKLIST_PAYLOAD, ...overrides };
}

const VALID_PACKLIST_PAYLOAD = {
  receivedDate: "2026-11-04",
  invoices: [
    {
      invoiceNo: "2026032515",
      totalCtn: 3,
      items: [
        { orderNo: "339A08365K2", ctnNo: "8500", cartonNo: "1", partNo: "iC-HAUS-001", qty: "300000", poNo: "339A08365K2" },
        { orderNo: "339084533K2", ctnNo: "8502", cartonNo: "1", partNo: "iC-HAUS-001", qty: "30000", poNo: "339084533K2", index: 2 },
      ],
    },
    {
      invoiceNo: "2026032545",
      totalCtn: 1,
      items: [{ orderNo: "339083898K2-1", ctnNo: "W6336", cartonNo: "1", partNo: "iC-HAUS-001", qty: "70000", poNo: "339083898K2-1" }],
    },
  ],
};

test("packlist upload: one file → ONE pending order + N invoices, no put-away task, scan chain follows", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postExcel(token, [packlistFile()]);
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  assert.equal(orders.length, 1);
  const orderId = orders[0].id;
  const ymd = ymdToday();
  assert.equal(orders[0].batchNo, `HK-KOA-${ymd}-01`); // branded numbering, brand = KOA, WH prefix

  const order = await queryGet<{ status: string; arrivedAt: Date | null; deliveryDate: Date }>(
    client.db,
    sql`SELECT status, arrived_at AS "arrivedAt", delivery_date AS "deliveryDate"
        FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  assert.equal(order!.status, "pending"); // NOT arrived — unlike the manifest
  assert.equal(order!.arrivedAt, null);
  assert.equal(order!.deliveryDate.toISOString(), "2026-11-04T00:00:00.000Z");

  const invoices = await queryAll<{ invoiceNo: string; totalQty: number; totalCtn: number | null }>(
    client.db,
    sql`SELECT invoice_no AS "invoiceNo", total_qty AS "totalQty", total_ctn AS "totalCtn"
        FROM receiving_invoices_cn WHERE receiving_order_id = ${orderId} ORDER BY invoice_no`
  );
  assert.deepEqual(invoices, [
    { invoiceNo: "2026032515", totalQty: 330000, totalCtn: 3 },
    { invoiceNo: "2026032545", totalQty: 70000, totalCtn: 1 },
  ]);

  const items = await queryAll<{ invoiceNo: string; poNo: string; lineQty: number; receivedQty: number; additionalData: { source: string } }>(
    client.db,
    sql`SELECT ri.invoice_no AS "invoiceNo", i.po_no AS "poNo", i.line_qty AS "lineQty",
               i.received_qty AS "receivedQty", i.additional_data AS "additionalData"
        FROM receiving_invoice_items_cn i
        JOIN receiving_invoices_cn ri ON ri.id = i.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} ORDER BY i.po_no`
  );
  assert.equal(items.length, 3);
  assert.ok(items.every((i) => i.receivedQty === 0)); // pending — the scan fills these
  assert.ok(items.every((i) => i.additionalData.source === "excel-packlist"));
  // ORDER BY i.po_no (ASCII): 339083898K2-1 < 339084533K2 < 339A08365K2
  assert.deepEqual(
    items.map((i) => `${i.invoiceNo}:${i.poNo}`),
    ["2026032545:339083898K2-1", "2026032515:339084533K2", "2026032515:339A08365K2"]
  );

  // No put-away task yet — it comes from the scan finalize.
  const task = await queryGet<{ c: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS c FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${orderId}`
  );
  assert.equal(task!.c, 0);

  // The admin confirm chain runs on a multi-invoice pending order.
  const confirm = await app.request(`/admin/receiving-cn/orders/${orders[0].batchNo}/confirm`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  assert.equal(confirm.status, 200);
  const after = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  assert.equal(after!.status, "scanning");

  const wf = await queryGet<{ status: string; invoiceNo: string | null; payload: { invoices: unknown[] } }>(
    client.db,
    sql`SELECT status, invoice_no AS "invoiceNo", payload FROM receiving_cn_workflows WHERE batch_no = ${orders[0].batchNo}`
  );
  assert.equal(wf!.status, "completed");
  assert.equal(wf!.invoiceNo, null);
  assert.equal(wf!.payload.invoices.length, 2);
});

test("packlist upload: blank brand derives from the first item's parts-master brand", async () => {
  await reseed(client);
  // iC-HAUS-001 has no seeded master — insert one (same pattern as the TE
  // blank-brand test) so the brand can derive from the first item.
  await client.db.execute(
    sql`INSERT INTO parts (id, brand, part_no, wcl_item_no)
        VALUES ('p-packlist-derive', 'iC-HAUS', 'iC-HAUS-001', 'WCL-IC-HAUS-DERIVE')`
  );
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postExcel(token, [packlistFile({ brand: undefined })]);
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  // iC-HAUS-001's master brand (uppercase, sanitized) prefixes the number,
  // behind the warehouse prefix (spec 2026-11-19-cn-numbering-warehouse-prefix).
  assert.match(orders[0].batchNo, /^HK-ICHAUS-\d{8}-01$/);
});

test("packlist upload: wcl_item_no resolves the canonical keys; ambiguous part_no keeps the raw key", async () => {
  await reseed(client);
  // Both part_no AND wcl_item_no are non-unique in the upstream-synced parts
  // table — make part RK73B1ETTP103J ambiguous by adding a second row under a
  // different wcl_item_no (same shape as the UAT remote's duplicates).
  await client.db.execute(sql`INSERT INTO parts (id, part_no, wcl_item_no, brand, creation_date, last_update_date)
      VALUES ('00000000-0000-4000-8000-00000000c001', 'RK73B1ETTP103J', 'DUP-WCL-VARIANT', 'OTHER', now(), now())`);
  const token = await login("admin", "DocPalAdmin2026!");
  const payload = {
    ...VALID_PACKLIST_PAYLOAD,
    invoices: [
      {
        invoiceNo: "2026032515",
        items: [
          // wcl_item_no filled on the verify screen → unique wcl match wins
          // even though part_no alone is now ambiguous; canonical keys stored.
          { orderNo: "339A08365K2", ctnNo: "8500", cartonNo: "1", partNo: "RK73B1ETTP103J", wclItemNo: "KOA+RK73B1ETTP 103J", qty: "300000", poNo: "339A08365K2" },
          // part_no-only on the ambiguous part → master null, raw key kept
          { orderNo: "339084533K2", ctnNo: "8502", cartonNo: "1", partNo: "RK73B1ETTP103J", qty: "30000", poNo: "339084533K2", index: 2 },
          // unknown part → raw key kept, wcl null
          { orderNo: "339083898K2-1", ctnNo: "W6336", cartonNo: "1", partNo: "NOPE-1", qty: "70000", poNo: "339083898K2-1", index: 3 },
        ],
      },
    ],
  };
  const res = await postExcel(token, [packlistFile({ brand: undefined, payload })]); // blank brand — derives from the first item's wcl match
  assert.equal(res.status, 201);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  // Brand derived from the first item's unique wcl match (KOA+TCG → KOATCG).
  assert.match(orders[0].batchNo, /KOATCG-\d{8}-01$/);
  const items = await queryAll<{ poNo: string; partNo: string; wclItemNo: string | null }>(
    client.db,
    sql`SELECT i.po_no AS "poNo", i.part_no AS "partNo", i.wcl_item_no AS "wclItemNo"
        FROM receiving_invoice_items_cn i
        JOIN receiving_invoices_cn ri ON ri.id = i.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orders[0].id} ORDER BY i.po_no`
  );
  assert.deepEqual(items, [
    { poNo: "339083898K2-1", partNo: "NOPE-1", wclItemNo: null }, // unknown → raw kept
    { poNo: "339084533K2", partNo: "RK73B1ETTP103J", wclItemNo: null }, // ambiguous part_no → raw kept
    { poNo: "339A08365K2", partNo: "RK73B1ETTP103J", wclItemNo: "KOA+RK73B1ETTP 103J" }, // unique wcl wins
  ]);
});

test("packlist upload: bad brand → 400; mixed submit stays all-or-nothing", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const badBrand = await postExcel(token, [packlistFile({ brand: "koa x" })]);
  assert.equal(badBrand.status, 400);
  assert.match(await badBrand.text(), /brand must match/);

  const badTe = excelFile({ payload: { ...VALID_PAYLOAD, items: [{ ...VALID_PAYLOAD.items[0], poNo: "" }] } });
  const res = await postExcel(token, [packlistFile(), badTe]);
  assert.equal(res.status, 400);
  const n = await queryGet<{ c: number }>(
    client.db,
    sql`SELECT COUNT(*)::int AS c FROM receiving_orders_cn WHERE batch_no LIKE 'KOA-%'`
  );
  assert.equal(n!.c, 0); // the packlist order was rolled back with it
});

test("excel upload: created pending order flows through the admin confirm chain", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postExcel(token, [excelFile()]);
  const { orders } = (await res.json()) as { orders: { id: string; batchNo: string }[] };
  const confirm = await app.request(`/admin/receiving-cn/orders/${orders[0].batchNo}/confirm`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(confirm.status, 200);
  const order = await queryGet<{ status: string }>(
    client.db,
    sql`SELECT status FROM receiving_orders_cn WHERE batch_no = ${orders[0].batchNo}`
  );
  assert.equal(order!.status, "scanning"); // the PDA 收貨掃描 step takes it from here
});

// --- pdf upload (phase 2) ------------------------------------------------------

function pdfForm(opts: { withFile?: boolean; name?: string; type?: string } = {}): FormData {
  const form = new FormData();
  if (opts.withFile !== false) {
    form.append(
      "file",
      new Blob(["%PDF-1.4 fake"], { type: opts.type ?? "application/pdf" }),
      opts.name ?? "TE扫描原件1.pdf"
    );
  }
  return form;
}

async function postPdf(token: string, form: FormData) {
  return app.request("/admin/receiving-cn/pdf", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
}

test("pdf upload: missing file → 400 file_required", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postPdf(token, pdfForm({ withFile: false }));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /file_required/);
});

test("pdf upload: non-pdf file → 400 invalid_file_type", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await postPdf(token, pdfForm({ name: "TE20261010-2.xls", type: "application/vnd.ms-excel" }));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /invalid_file_type/);
});

test("pdf upload: definition id unset → 500 docpal_workflow_definition_not_configured", async (t) => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  // The pdf id falls back to the excel id — both must be unset for the 500.
  delete process.env.DOCPAL_CN_PDF_WORKFLOW_ID;
  delete process.env.DOCPAL_CN_EXCEL_WORKFLOW_ID;
  t.after(() => {
    process.env.DOCPAL_CN_PDF_WORKFLOW_ID = PDF_WORKFLOW_ID;
    process.env.DOCPAL_CN_EXCEL_WORKFLOW_ID = EXCEL_WORKFLOW_ID;
  });
  await withWorkflowFake(async () => {
    const res = await postPdf(token, pdfForm());
    assert.equal(res.status, 500);
    assert.match(await res.text(), /docpal_workflow_definition_not_configured/);
  });
});

test("pdf upload: upload + kick → 201 tracking row; kick carries pdfFiles and no excel_result_data", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  fake.requests = []; // the fake accumulates across tests — ignore earlier kicks
  await withWorkflowFake(async () => {
    const res = await postPdf(token, pdfForm());
    assert.equal(res.status, 201);
    const { id } = (await res.json()) as { id: string };

    const row = await queryGet<{
      phase: string;
      status: string;
      invoiceNo: string | null;
      supplier: string | null;
      filename: string;
      docpalDocumentId: string;
      docpalProcessId: string;
      batchNo: string;
      createdBy: string;
      payload: Record<string, unknown>;
    }>(
      client.db,
      sql`SELECT phase, status, invoice_no AS "invoiceNo", supplier, filename,
                 docpal_document_id AS "docpalDocumentId", docpal_process_id AS "docpalProcessId",
                 batch_no AS "batchNo", created_by AS "createdBy", payload
          FROM receiving_cn_workflows WHERE id = ${id}`
    );
    assert.equal(row!.phase, "pdf");
    assert.equal(row!.status, "workflow_running");
    assert.equal(row!.invoiceNo, null); // unknown until the OCR/verify step
    assert.equal(row!.supplier, null);
    assert.equal(row!.filename, "TE扫描原件1.pdf");
    assert.equal(row!.docpalDocumentId, "doc-1");
    assert.equal(row!.docpalProcessId, "proc-1");
    assert.match(row!.batchNo, /^HK-TE-\d{8}-01$/); // pdf uploads number like manual receipts
    assert.equal(row!.createdBy, "admin");
    assert.deepEqual(row!.payload, {}); // no verified payload in phase 2

    // The workflow kick carried the file entry under pdfFiles (the DocPal
    // contract), the batch_no correlation key, and the creator variables.
    const startReq = fake.requests.find((r) => r.method === "POST" && r.url === "/oniflow/api/v1/processes");
    assert.ok(startReq);
    const startBody = JSON.parse(startReq!.body);
    assert.equal(startBody.definition_id, PDF_WORKFLOW_ID);
    assert.equal(startBody.start_user_id, "admin");
    assert.equal(startBody.variables.start_user_id, "admin");
    assert.equal(startBody.variables.__system__user_creator_id, "admin");
    assert.equal(startBody.variables.__system__user_creator_name, "Demo Admin");
    assert.equal(startBody.variables.batch_no, row!.batchNo);
    assert.equal(startBody.variables.excelFiles, undefined);
    assert.equal(startBody.variables.excel_result_data, undefined);
    const pdf = startBody.variables.pdfFiles?.[0];
    assert.ok(pdf);
    assert.equal(pdf.id, "doc-1");
    assert.equal(pdf.file_name, "TE扫描原件1.pdf");
    assert.equal(pdf.mime_type, "application/pdf");
    assert.equal(pdf.extension, "pdf");
    assert.equal(pdf.response.data.id, "doc-1");
    assert.equal(pdf.response.data.fileContent.mime_type, "application/pdf");
    assert.equal(pdf.response.data.fileContentExtension, "pdf");
  });
});

test("pdf upload: multiple files → one kick carrying every entry under pdfFiles", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  fake.requests = [];
  fake.docIds = ["doc-a", "doc-b"];
  try {
    await withWorkflowFake(async () => {
      const form = new FormData();
      form.append("file", new Blob(["%PDF-1.4 a"], { type: "application/pdf" }), "TE扫描原件1.pdf");
      form.append("file", new Blob(["%PDF-1.4 b"], { type: "application/pdf" }), "TE扫描原件2.pdf");
      const res = await postPdf(token, form);
      assert.equal(res.status, 201);
      const { id } = (await res.json()) as { id: string };

      // Both files uploaded to DocPal (one document each), one process kick.
      const uploads = fake.requests.filter((r) => r.method === "POST" && r.url === "/api/docpal/workflow/upload/file");
      assert.equal(uploads.length, 2);
      const kicks = fake.requests.filter((r) => r.method === "POST" && r.url === "/oniflow/api/v1/processes");
      assert.equal(kicks.length, 1);

      const row = await queryGet<{ filename: string; docpalDocumentId: string; batchNo: string }>(
        client.db,
        sql`SELECT filename, docpal_document_id AS "docpalDocumentId", batch_no AS "batchNo"
            FROM receiving_cn_workflows WHERE id = ${id}`
      );
      assert.equal(row!.filename, "TE扫描原件1.pdf, TE扫描原件2.pdf");
      assert.equal(row!.docpalDocumentId, "doc-a"); // first document id
      assert.match(row!.batchNo, /^HK-TE-\d{8}-01$/);

      const startBody = JSON.parse(kicks[0]!.body);
      assert.equal(startBody.variables.batch_no, row!.batchNo);
      const pdfs = startBody.variables.pdfFiles;
      assert.equal(pdfs.length, 2);
      assert.equal(pdfs[0].id, "doc-a");
      assert.equal(pdfs[0].file_name, "TE扫描原件1.pdf");
      assert.equal(pdfs[1].id, "doc-b");
      assert.equal(pdfs[1].file_name, "TE扫描原件2.pdf");
    });
  } finally {
    fake.docIds = [];
  }
});

test("pdf upload: kick failure with multiple files deletes every orphaned attachment → 502", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  fake.requests = [];
  fake.docIds = ["doc-a", "doc-b"];
  fake.startFails = true;
  try {
    await withWorkflowFake(async () => {
      const form = new FormData();
      form.append("file", new Blob(["%PDF-1.4 a"], { type: "application/pdf" }), "a.pdf");
      form.append("file", new Blob(["%PDF-1.4 b"], { type: "application/pdf" }), "b.pdf");
      const res = await postPdf(token, form);
      assert.equal(res.status, 502);
      const deletes = fake.requests.filter(
        (r) => r.method === "DELETE" && r.url.startsWith("/api/docpal/workflow/task/attachment?attachmentId=")
      );
      assert.equal(deletes.length, 2);
      assert.ok(deletes.some((r) => r.url.endsWith("attachmentId=doc-a")));
      assert.ok(deletes.some((r) => r.url.endsWith("attachmentId=doc-b")));
      const count = await queryGet<{ n: number }>(client.db, sql`SELECT COUNT(*)::int AS n FROM receiving_cn_workflows`);
      assert.equal(count!.n, 0);
    });
  } finally {
    fake.docIds = [];
    fake.startFails = false;
  }
});

// --- list / detail ------------------------------------------------------------------

test("list + detail: status filter, paging, payload round-trip", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  // Read-side fixture: tracking rows as the DocPal upload path writes them
  // (the local excel path now creates completed rows — covered by its own tests).
  for (const [i, no] of ["TE20261010-2", "TE20261010-3"].entries()) {
    await client.db.execute(
      sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, filename,
               docpal_document_id, docpal_process_id, docpal_business_key, batch_no, status, payload, created_by, created_date)
          VALUES (${"wf-list-" + i}, 'excel', ${no}, 'TE', ${no + ".xls"}, 'doc-1', 'proc-1', 'bk-1',
                  ${"CN-20261010-00000" + i}, 'workflow_running',
                  ${JSON.stringify({ ...VALID_PAYLOAD, invoiceNo: no, items: [{ ...VALID_PAYLOAD.items[0], qty: 500 }] })}::jsonb, 'admin',
                  now() + ${i} * interval '1 second')`
    );
  }

  const all = await app.request("/admin/receiving-cn?page=1&pageSize=10", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(all.status, 200);
  const allBody = (await all.json()) as { rows: { id: string; invoiceNo: string }[]; total: number };
  assert.equal(allBody.total, 2);
  assert.equal(allBody.rows[0].invoiceNo, "TE20261010-3"); // newest first

  const filtered = await app.request("/admin/receiving-cn?status=completed", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(((await filtered.json()) as { total: number }).total, 0);
  const running = await app.request("/admin/receiving-cn?status=workflow_running", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(((await running.json()) as { total: number }).total, 2);

  const detail = await app.request(`/admin/receiving-cn/${allBody.rows[0].id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(detail.status, 200);
  const detailBody = (await detail.json()) as { invoiceNo: string; payload: { items: { partNo: string; qty: number }[] } };
  assert.equal(detailBody.invoiceNo, "TE20261010-3");
  assert.equal(detailBody.payload.items[0].partNo, "iC-HAUS-001");
  assert.equal(detailBody.payload.items[0].qty, 500); // validated qty is a number on the wire
});

test("detail: unknown id → 404 receiving_cn_workflow_not_found", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await app.request("/admin/receiving-cn/00000000-0000-4000-8000-000000000000", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /receiving_cn_workflow_not_found/);
});

// --- order-centric list / detail ------------------------------------------------------

/** Simulate the upstream sync writing a CN order (stamped with the workflow's
 *  generated batch_no) + its invoice/item world. */
async function seedCnOrderByBatch(batchNo: string, opts: { withTask?: boolean } = {}): Promise<string> {
  const orderId = `cn-order-${batchNo}`;
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id, arrived_at, arrived_by)
        VALUES (${orderId}, ${batchNo}, 'in_hand', '2026-10-10', 2, now(), (SELECT id FROM users WHERE username = 'operator'))`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, total_ctn, org_id)
        VALUES (${`cn-inv-${batchNo}`}, ${orderId}, 'INV-CN-1', 100, 2, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, po_no, line_qty, received_qty, date_code, org_id, sub_inventory_code)
        VALUES (${`cn-item-${batchNo}`}, ${`cn-inv-${batchNo}`}, 'RK73B1JTTD181G', 'WCL/181G', 'PO-1', 100, 100, '2641', 2, 'STORE1')`
  );
  if (opts.withTask) {
    await client.db.execute(
      sql`INSERT INTO put_away_tasks_cn (id, receiving_order_cn_id, org_id, sub_inventory_code, status)
          VALUES (${`cn-task-${batchNo}`}, ${orderId}, 2, 'STORE1', 'pending')`
    );
  }
  return orderId;
}

test("orders list: synced order row (kind order) + unmatched workflow in pending; no duplicates", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const orderBatchNo = "CN-20261010-AAAAAA";
  const pendingBatchNo = "CN-20261010-BBBBBB";
  const insertWf = (id: string, batchNo: string, no: string, status: string) =>
    client.db.execute(
      sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, filename,
               docpal_document_id, docpal_process_id, docpal_business_key, batch_no, status, payload, created_by, created_date)
          VALUES (${id}, 'excel', ${no}, 'TE', ${no + ".xls"}, 'doc-1', ${"proc-" + id}, 'bk-1', ${batchNo},
                  ${status}, '{}'::jsonb, 'admin', now() + ${batchNo === pendingBatchNo ? 1 : 0} * interval '1 second')`
    );
  // Workflow whose order the upstream sync has written (stamped with its
  // batch_no) + its put-away task, and a running one whose order is missing.
  await insertWf("wf-matched", orderBatchNo, "TE20261010-2", "workflow_running");
  await seedCnOrderByBatch(orderBatchNo, { withTask: true });
  await insertWf("wf-running", pendingBatchNo, "TE20261010-3", "workflow_running");

  const res = await app.request("/admin/receiving-cn/orders", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    rows: {
      kind: string;
      batchNo: string;
      invoiceNo: string;
      supplier: string;
      status: string;
      putAwayStatus: string | null;
      docpalBusinessKey: string | null;
      arrivedByName: string | null;
    }[];
    total: number;
    pending: {
      kind: string;
      batchNo: string;
      invoiceNo: string;
      status: string;
      error: string | null;
      docpalBusinessKey: string | null;
    }[];
  };
  assert.equal(body.total, 1);
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].kind, "order");
  assert.equal(body.rows[0].batchNo, orderBatchNo);
  assert.equal(body.rows[0].invoiceNo, "TE20261010-2"); // from the matched workflow
  assert.equal(body.rows[0].supplier, "TE");
  assert.equal(body.rows[0].status, "in_hand");
  assert.equal(body.rows[0].putAwayStatus, "pending");
  assert.equal(body.rows[0].docpalBusinessKey, "bk-1");
  assert.equal(body.rows[0].arrivedByName, "Demo Operator"); // users join on arrived_by

  assert.equal(body.pending.length, 1);
  assert.equal(body.pending[0].kind, "pending");
  assert.equal(body.pending[0].status, "processing");
  assert.equal(body.pending[0].invoiceNo, "TE20261010-3");
  assert.match(body.pending[0].batchNo, /^CN-\d{8}-[A-Z2-9]{6}$/);
  assert.notEqual(body.pending[0].batchNo, orderBatchNo);
});

test("orders list: ?status= any-of filter on order rows; pending placeholders follow the active view", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("CN-20261010-AAAAAA");
  await seedCnOrderByBatch("CN-20261010-CCCCCC");
  await client.db.execute(
    sql`UPDATE receiving_orders_cn SET status = 'clear' WHERE batch_no IN ('CN-20261010-AAAAAA', 'CN-20261010-CCCCCC')`
  );
  // A running upload placeholder (no synced order yet).
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, filename,
             docpal_document_id, docpal_process_id, docpal_business_key, status, payload, created_by)
        VALUES ('wf-filter', 'excel', 'TE20261010-9', 'TE', 'TE.xls', 'doc-7', 'proc-7', 'bk-7',
                'workflow_running', '{}'::jsonb, 'admin')`
  );

  // No filter → both orders + the placeholder.
  const all = await app.request("/admin/receiving-cn/orders", { headers: { Authorization: `Bearer ${token}` } });
  const allBody = (await all.json()) as { total: number; pending: unknown[] };
  assert.equal(allBody.total, 2);
  assert.equal(allBody.pending.length, 1);

  // Single status: only the matching order rows, placeholder hidden.
  const inHand = await app.request("/admin/receiving-cn/orders?status=clear", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const inHandBody = (await inHand.json()) as { total: number; rows: { batchNo: string }[]; pending: unknown[] };
  assert.equal(inHandBody.total, 2);
  assert.deepEqual(inHandBody.rows.map((r) => r.batchNo).sort(), ["CN-20261010-AAAAAA", "CN-20261010-CCCCCC"]);
  assert.equal(inHandBody.pending.length, 0);

  // Any-of (comma-joined): unknown statuses simply match nothing on the
  // order rows, but the filter overlaps the in-flight set (pending) → the
  // placeholder still lists (2026-12-16: placeholders are in-flight work,
  // hidden only by an all-terminal filter).
  const none = await app.request("/admin/receiving-cn/orders?status=in_hand&status=pending", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const noneBody = (await none.json()) as { total: number; pending: unknown[] };
  assert.equal(noneBody.total, 0);
  assert.equal(noneBody.pending.length, 1);

  // Full in-flight view ([pending,scanning,in_hand]) → placeholder visible.
  const inFlight = await app.request(
    "/admin/receiving-cn/orders?status=pending&status=scanning&status=in_hand",
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  const inFlightBody = (await inFlight.json()) as { total: number; pending: unknown[] };
  assert.equal(inFlightBody.total, 0);
  assert.equal(inFlightBody.pending.length, 1);
});

test("orders list: legacy workflow (no batch_no) matched to its order via invoice_no fallback", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("TE-LEGACY-1");
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, filename, docpal_document_id, docpal_process_id, docpal_business_key, status, payload, created_by)
        VALUES ('wf-legacy', 'excel', 'TE-LEGACY-1', 'TE', 'TE.xls', 'doc-9', 'proc-9', 'bk-9', 'workflow_running', '{}'::jsonb, 'admin')`
  );
  const res = await app.request("/admin/receiving-cn/orders", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await res.json()) as {
    rows: { batchNo: string; invoiceNo: string; docpalBusinessKey: string | null }[];
    total: number;
    pending: { batchNo: string }[];
  };
  assert.equal(body.total, 1);
  assert.equal(body.rows[0].batchNo, "TE-LEGACY-1"); // fallback key = invoice_no
  assert.equal(body.rows[0].invoiceNo, "TE-LEGACY-1");
  assert.equal(body.rows[0].docpalBusinessKey, "bk-9");
  assert.equal(body.pending.length, 0); // matched — not pending
});

test("orders detail: order + invoices + items (invoiceNo per item) + putAway", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("TE-DETAIL-1", { withTask: true });
  const res = await app.request("/admin/receiving-cn/orders/TE-DETAIL-1", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    order: { id: string; batchNo: string; status: string; orgId: number; arrivedAt: string | null; arrivedByName: string };
    invoices: { id: string; invoiceNo: string; totalQty: number }[];
    items: { id: string; receivingInvoiceId: string; invoiceNo: string; partNo: string; receivedQty: number; putAwayQty: number; orgId: number; subInventoryCode: string }[];
    putAway: { id: string; status: string } | null;
  };
  assert.equal(body.order.batchNo, "TE-DETAIL-1");
  assert.equal(body.order.status, "in_hand");
  assert.equal(body.order.orgId, 2);
  assert.ok(body.order.arrivedAt);
  assert.equal(body.order.arrivedByName, "Demo Operator");
  assert.equal(body.invoices.length, 1);
  assert.equal(body.invoices[0].invoiceNo, "INV-CN-1");
  assert.equal(body.invoices[0].totalQty, 100);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].invoiceNo, "INV-CN-1"); // invoice no carried on the item
  assert.equal(body.items[0].partNo, "RK73B1JTTD181G");
  assert.equal(body.items[0].receivedQty, 100);
  assert.equal(body.items[0].subInventoryCode, "STORE1");
  assert.ok(body.putAway);
  assert.equal(body.putAway!.status, "pending");
});

test("orders detail: unknown batchNo → 404 receiving_cn_order_not_found", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const res = await app.request("/admin/receiving-cn/orders/NO-SUCH-BATCH", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /receiving_cn_order_not_found/);
});

// --- search ---------------------------------------------------------------------------

test("orders search: filters order rows by batch_no (total reflects filter)", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("CN-20261010-AAAAAA");
  await seedCnOrderByBatch("CN-20261010-BBBBBB");
  // Unmatched workflow so pending exists (should be filtered out by this term).
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, docpal_process_id, status, payload, created_by)
        VALUES ('wf-s1', 'excel', 'TE-PENDING-1', 'TE', 'proc-s1', 'workflow_running', '{}'::jsonb, 'admin')`
  );

  const res = await app.request("/admin/receiving-cn/orders?search=aaaaaa", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    rows: { batchNo: string }[];
    total: number;
    pending: { batchNo: string }[];
  };
  assert.equal(body.total, 1);
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].batchNo, "CN-20261010-AAAAAA"); // ILIKE — case-insensitive
  assert.equal(body.pending.length, 0);
});

test("orders search: term matching the pending's invoice_no → order rows empty, pending filtered to it", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("CN-20261010-CCCCCC");
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, docpal_process_id, status, payload, created_by)
        VALUES ('wf-s2', 'excel', 'TE-PENDING-2', 'TE', 'proc-s2', 'workflow_running', '{}'::jsonb, 'admin')`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, docpal_process_id, status, payload, created_by)
        VALUES ('wf-s3', 'excel', 'TE-OTHER-3', 'SUPPLIER-X', 'proc-s3', 'workflow_running', '{}'::jsonb, 'admin')`
  );

  const res = await app.request("/admin/receiving-cn/orders?search=pending-2", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await res.json()) as {
    rows: { batchNo: string }[];
    total: number;
    pending: { invoiceNo: string }[];
  };
  assert.equal(body.total, 0);
  assert.equal(body.rows.length, 0);
  assert.equal(body.pending.length, 1);
  assert.equal(body.pending[0].invoiceNo, "TE-PENDING-2");

  // Same term also matches the supplier column on the other workflow.
  const bySupplier = await app.request("/admin/receiving-cn/orders?search=supplier-x", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const supplierBody = (await bySupplier.json()) as { total: number; pending: { invoiceNo: string }[] };
  assert.equal(supplierBody.total, 0);
  assert.equal(supplierBody.pending.length, 1);
  assert.equal(supplierBody.pending[0].invoiceNo, "TE-OTHER-3");
});

test("orders search: non-matching term → empty rows and pending", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("CN-20261010-DDDDDD");
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, docpal_process_id, status, payload, created_by)
        VALUES ('wf-s4', 'excel', 'TE-PENDING-4', 'proc-s4', 'workflow_running', '{}'::jsonb, 'admin')`
  );
  const res = await app.request("/admin/receiving-cn/orders?search=zzz-no-match", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await res.json()) as { rows: unknown[]; total: number; pending: unknown[] };
  assert.equal(body.total, 0);
  assert.deepEqual(body.rows, []);
  assert.deepEqual(body.pending, []);
});

// --- item edit ------------------------------------------------------------------------

async function itemIdOf(batchNo: string): Promise<string> {
  return `cn-item-${batchNo}`;
}

test("item edit: PATCH sets dateCode + clears coo; absent keys unchanged; audit row written", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("TE-EDIT-1");
  // Give the seeded item a coo so clearing it is a real change (audit row).
  await client.db.execute(sql`UPDATE receiving_invoice_items_cn SET coo = 'JP' WHERE id = ${await itemIdOf("TE-EDIT-1")}`);
  const itemId = await itemIdOf("TE-EDIT-1");
  const res = await app.request(`/admin/receiving-cn/items/${itemId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dateCode: " 2652 ", coo: null }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    id: string;
    receivingInvoiceId: string;
    invoiceNo: string;
    partNo: string;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    ctnNo: string | null;
    receivedQty: number;
    putAwayQty: number;
    orgId: number;
    subInventoryCode: string;
  };
  assert.equal(body.id, itemId);
  assert.equal(body.invoiceNo, "INV-CN-1"); // joined from the invoice
  assert.equal(body.dateCode, "2652"); // trimmed
  assert.equal(body.coo, null); // cleared
  assert.equal(body.lotCode, null); // absent key unchanged (seed has none)
  assert.equal(body.cow, null);
  assert.equal(body.ctnNo, null);
  assert.equal(body.receivedQty, 100);

  // Audit rows: one per actually-changed field.
  const logs = await queryAll<{ toState: string; metadata: { field: string; from: string | null; to: string | null } }>(
    client.db,
    sql`SELECT to_state AS "toState", metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND entity_id = ${itemId}
        ORDER BY created_date`
  );
  assert.deepEqual(logs.map((l) => l.toState), ["admin_edit", "admin_edit"]);
  assert.deepEqual(
    logs.map((l) => l.metadata.field),
    ["date_code", "coo"]
  );
  assert.equal(logs[0].metadata.from, "2641");
  assert.equal(logs[0].metadata.to, "2652");

  // "" also clears; a no-change field writes no audit row.
  const res2 = await app.request(`/admin/receiving-cn/items/${itemId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dateCode: "2652", ctnNo: "CTN-7" }),
  });
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as { dateCode: string | null; ctnNo: string | null };
  assert.equal(body2.dateCode, "2652"); // unchanged value → no new audit row for it
  assert.equal(body2.ctnNo, "CTN-7");
  const logs2 = await queryAll<{ metadata: { field: string } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND entity_id = ${itemId}`
  );
  assert.deepEqual(logs2.map((l) => l.metadata.field).sort(), ["coo", "ctn_no", "date_code"]);
});

test("item edit: unknown id → 404; empty body → 400; non-string value → 400", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const missing = await app.request("/admin/receiving-cn/items/nope", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dateCode: "2652" }),
  });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /receiving_cn_item_not_found/);

  await seedCnOrderByBatch("TE-EDIT-2");
  const empty = await app.request(`/admin/receiving-cn/items/${await itemIdOf("TE-EDIT-2")}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(empty.status, 400);

  const badType = await app.request(`/admin/receiving-cn/items/${await itemIdOf("TE-EDIT-2")}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dateCode: 42 }),
  });
  assert.equal(badType.status, 400);
  assert.match(await badType.text(), /dateCode must be a string/);
});

test("item edit: subInventory sets after org_info validation, clears via null, audits the field", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("TE-SUBINV-1");
  const itemId = await itemIdOf("TE-SUBINV-1");

  // Seed a second sub-inventory for the item's org (2).
  await client.db.execute(
    sql`INSERT INTO org_info (id, org_id, secondary_inventory_name) VALUES ('test-orginfo-cn-1', 2, 'CNSTORE9')`
  );

  // Invalid pair (org 2 has no NOPE-SUB) → 400.
  const bad = await app.request(`/admin/receiving-cn/items/${itemId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ subInventory: "NOPE-SUB" }),
  });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /invalid_sub_inventory/);

  // Set the valid pair (trimmed).
  const set = await app.request(`/admin/receiving-cn/items/${itemId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ subInventory: "  CNSTORE9  " }),
  });
  assert.equal(set.status, 200);
  const setBody = (await set.json()) as { subInventoryCode: string };
  assert.equal(setBody.subInventoryCode, "CNSTORE9");

  // Clear via null.
  const cleared = await app.request(`/admin/receiving-cn/items/${itemId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ subInventory: null }),
  });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json() as { subInventoryCode: string | null }).subInventoryCode, null);

  const logs = await queryAll<{ metadata: { field: string; from: string | null; to: string | null } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND entity_id = ${itemId}
        ORDER BY created_date`
  );
  const subLogs = logs.filter((l) => l.metadata.field === "sub_inventory_code");
  assert.equal(subLogs.length, 2);
  assert.equal(subLogs[0].metadata.from, "STORE1");
  assert.equal(subLogs[0].metadata.to, "CNSTORE9");
  assert.equal(subLogs[1].metadata.to, null);
});

// --- order audit logs -----------------------------------------------------------------

async function patchItem(token: string, itemId: string, body: unknown): Promise<void> {
  const res = await app.request(`/admin/receiving-cn/items/${itemId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
}

test("order logs: order + item-edit (+ task/workflow) rows, partNo on item rows", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const orderId = await seedCnOrderByBatch("TE-LOGS-1", { withTask: true });
  const itemId = await itemIdOf("TE-LOGS-1");
  await patchItem(token, itemId, { dateCode: "2652" });
  // What finalizeCnOrder writes for real (covered in the cron tests): an
  // order transition row + a task-creation row referencing the order in its
  // metadata.
  const operatorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`))!.id;
  await client.db.insert(transactionLogs).values([
    {
      id: "tl-cn-order-1",
      entityType: "receiving_order_cn",
      entityId: orderId,
      fromState: "pending",
      toState: "in_hand",
      actorId: operatorId,
    },
    {
      id: "tl-cn-task-1",
      entityType: "put_away_task_cn",
      entityId: "cn-task-TE-LOGS-1",
      toState: "pending",
      metadata: { receivingOrderCnId: orderId },
      actorId: operatorId,
    },
  ]);

  const res = await app.request("/admin/receiving-cn/orders/TE-LOGS-1/logs", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const rows = (await res.json()) as {
    entityType: string;
    toState: string;
    partNo: string | null;
    actorName: string | null;
  }[];
  const byType = new Map(rows.map((r) => [r.entityType, r]));
  assert.ok(byType.has("receiving_order_cn")); // finalize order transition
  assert.ok(byType.has("receiving_invoice_item_cn")); // the item edit
  assert.ok(byType.has("put_away_task_cn")); // task creation, matched via metadata
  const itemRow = byType.get("receiving_invoice_item_cn")!;
  assert.equal(itemRow.partNo, "RK73B1JTTD181G"); // item display = part no
  assert.equal(itemRow.toState, "admin_edit");
  assert.equal(itemRow.actorName, "Demo Admin");

  // Unknown batch → 404.
  const missing = await app.request("/admin/receiving-cn/orders/NO-SUCH/logs", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /receiving_cn_order_not_found/);
});

test("order logs: paged mode respects page/pageSize; q filters actor/metadata", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const orderId = await seedCnOrderByBatch("TE-LOGS-2");
  const itemId = await itemIdOf("TE-LOGS-2");
  await patchItem(token, itemId, { dateCode: "2652" });
  await patchItem(token, itemId, { ctnNo: "CTN-9" });
  await client.db.execute(
    sql`INSERT INTO transaction_logs (id, entity_type, entity_id, from_state, to_state)
        VALUES ('tl-cn-order-2', 'receiving_order_cn', ${orderId}, 'pending', 'in_hand')`
  );

  const paged = await app.request("/admin/receiving-cn/orders/TE-LOGS-2/logs?page=1&pageSize=2", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(paged.status, 200);
  const pageBody = (await paged.json()) as { rows: { entityType: string }[]; total: number };
  assert.equal(pageBody.rows.length, 2); // pageSize cap
  assert.equal(pageBody.total, 3); // order transition + 2 item edits

  // q without page → full filtered array (same convention as the standard
  // /admin/receiving-orders/:id/logs).
  const q = await app.request("/admin/receiving-cn/orders/TE-LOGS-2/logs?q=ctn_no", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(q.status, 200);
  const qRows = (await q.json()) as { metadata: { field: string } }[];
  assert.ok(Array.isArray(qRows));
  assert.ok(qRows.length >= 1);
  assert.ok(qRows.every((r) => JSON.stringify(r.metadata).includes("ctn_no")));

  const qActor = await app.request("/admin/receiving-cn/orders/TE-LOGS-2/logs?q=Demo Admin", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const qActorRows = (await qActor.json()) as { actorName: string | null }[];
  assert.ok(Array.isArray(qActorRows));
  assert.ok(qActorRows.length >= 2); // both item edits by Demo Admin
  assert.ok(qActorRows.every((r) => r.actorName === "Demo Admin"));
});

// --- detail enrichments: putAwayLocations + suggestedShelf + jsonb passthrough ----------

interface CnDetailItem {
  id: string;
  partNo: string;
  putAwayQty: number;
  putAwayLocations: { shelfCode: string | null; boxId: string | null; qty: number }[];
  suggestedShelf: string | null;
  additionalData: Record<string, unknown> | null;
  orderData: Record<string, unknown> | null;
}

async function getDetailItem(token: string, batchNo: string): Promise<CnDetailItem> {
  const res = await app.request(`/admin/receiving-cn/orders/${batchNo}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { items: CnDetailItem[] };
  return body.items[0];
}

test("order detail: putAwayLocations from the CN ledger after put-away; empty before", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("TE-PA-LOC-1", { withTask: true });
  const itemId = await itemIdOf("TE-PA-LOC-1");

  // Nothing put away yet → empty locations.
  const before = await getDetailItem(token, "TE-PA-LOC-1");
  assert.deepEqual(before.putAwayLocations, []);

  // Real CN put-away (same path putawayCn.test.ts exercises) writes the
  // on-hand ledger rows carrying the CN item id in metadata.
  const operatorId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`))!.id;
  const taskId = "cn-task-TE-PA-LOC-1";
  await client.db.transaction(async (tx) =>
    completeCnPutAwayTx(tx, { taskId, items: [{ itemId, qty: 60, shelfCode: "A0103" }], actorId: operatorId })
  );

  const after = await getDetailItem(token, "TE-PA-LOC-1");
  assert.equal(after.putAwayQty, 60);
  assert.deepEqual(after.putAwayLocations, [{ shelfCode: "A0103", boxId: null, qty: 60 }]);
});

test("order detail: suggestedShelf = computed default, PATCH override wins, null clears back to computed", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedCnOrderByBatch("TE-SHELF-1");
  const itemId = await itemIdOf("TE-SHELF-1");
  // Seed an order_data jsonb to verify passthrough fidelity.
  await client.db.execute(
    sql`UPDATE receiving_invoice_items_cn SET order_data = '{"upstream":true}'::jsonb WHERE id = ${itemId}`
  );

  // No override → the computed advisory suggestion (seed stock history for
  // RK73B1JTTD181G is at A0102 — same expectation as the standard put-away
  // task detail tests).
  const computed = await getDetailItem(token, "TE-SHELF-1");
  assert.equal(computed.suggestedShelf, "A0102");
  assert.deepEqual(computed.orderData, { upstream: true });

  // Set the override.
  await patchItem(token, itemId, { suggestedShelf: "  A0999 " });
  const overridden = await getDetailItem(token, "TE-SHELF-1");
  assert.equal(overridden.suggestedShelf, "A0999"); // trimmed
  assert.equal(overridden.additionalData?.suggestedShelf, "A0999");
  assert.deepEqual(overridden.orderData, { upstream: true }); // untouched keys survive

  // "" also clears.
  await patchItem(token, itemId, { suggestedShelf: "" });
  const cleared = await getDetailItem(token, "TE-SHELF-1");
  assert.equal(cleared.suggestedShelf, "A0102"); // back to computed
  assert.equal(cleared.additionalData?.suggestedShelf, undefined);

  // Audit rows for the override set + clear.
  const logs = await queryAll<{ metadata: { field: string; from: string | null; to: string | null } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND entity_id = ${itemId}
        ORDER BY created_date`
  );
  const shelfLogs = logs.filter((l) => l.metadata.field === "suggested_shelf");
  assert.equal(shelfLogs.length, 2);
  assert.deepEqual(
    shelfLogs.map((l) => [l.metadata.from, l.metadata.to]),
    [
      [null, "A0999"],
      ["A0999", null],
    ]
  );
});

// --- pdf batch numbering + pending prepare + admin confirm ------------------------

/** Seed a PENDING CN order (the pdf path before the admin confirm): no arrival
 *  stamp, item received_qty 0, po_no as given. */
async function seedPendingCnOrder(batchNo: string, poNo: string): Promise<{ orderId: string; itemId: string }> {
  const orderId = `cn-order-${batchNo}`;
  const itemId = `cn-item-${batchNo}`;
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id)
        VALUES (${orderId}, ${batchNo}, 'pending', '2026-10-10', 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoices_cn (id, receiving_order_id, invoice_no, total_qty, org_id)
        VALUES (${`cn-inv-${batchNo}`}, ${orderId}, ${batchNo}, 100, 2)`
  );
  await client.db.execute(
    sql`INSERT INTO receiving_invoice_items_cn (id, receiving_invoice_id, part_no, wcl_item_no, po_no, line_qty, received_qty, org_id, sub_inventory_code)
        VALUES (${itemId}, ${`cn-inv-${batchNo}`}, 'RK73B1JTTD181G', 'WCL/181G', ${poNo}, 100, 0, 2, 'STORE1')`
  );
  return { orderId, itemId };
}

/** The po_no prefix rules write org/sub pairs the item FK needs in org_info. */
async function seedDerivedOrgInfoPairs() {
  for (const [id, orgId, sub] of [
    ["test-orginfo-cn-1", 14, "GZSZ"],
    ["test-orginfo-cn-2", 7, "SZSZ1"],
  ] as const) {
    await client.db.execute(
      sql`INSERT INTO org_info (id, org_id, secondary_inventory_name) VALUES (${id}, ${orgId}, ${sub})
          ON CONFLICT ON CONSTRAINT org_info_org_subinv_unique DO NOTHING`
    );
  }
}

test("pdf upload: batch_no numbers TE-yyyymmdd-seq, continuing the shared namespace", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const ymd = new Date().toLocaleDateString("sv-SE").replaceAll("-", ""); // local YYYYMMDD
  // A same-day TE number already taken elsewhere in the namespace (a synced
  // order) — the next pdf upload continues after it.
  await client.db.execute(
    sql`INSERT INTO receiving_orders_cn (id, batch_no, status, delivery_date, org_id)
        VALUES ('cn-order-seq-taken', ${`HK-TE-${ymd}-04`}, 'in_hand', '2026-10-10', 2)`
  );
  fake.requests = [];
  await withWorkflowFake(async () => {
    const res = await postPdf(token, pdfForm());
    assert.equal(res.status, 201);
    const { id } = (await res.json()) as { id: string };
    const row = await queryGet<{ batchNo: string }>(
      client.db,
      sql`SELECT batch_no AS "batchNo" FROM receiving_cn_workflows WHERE id = ${id}`
    );
    assert.equal(row!.batchNo, `HK-TE-${ymd}-05`);
  });
});

test("order detail prepare: pending order — items re-derived from po_no, arrival stamped; in_hand untouched", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedDerivedOrgInfoPairs();
  await seedPendingCnOrder("TE-PREP-1", "329063176T3"); // → org 14 / GZSZ

  const res = await app.request("/admin/receiving-cn/orders/TE-PREP-1", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const detail = (await res.json()) as {
    order: { status: string; arrivedAt: string | null; arrivedBy: string | null };
    items: { poNo: string; orgId: number; subInventoryCode: string }[];
  };
  assert.equal(detail.order.status, "pending"); // prepare does NOT confirm
  assert.ok(detail.order.arrivedAt);
  const adminId = (await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'admin'`))!.id;
  assert.equal(detail.order.arrivedBy, adminId);
  assert.equal(detail.items[0].orgId, 14);
  assert.equal(detail.items[0].subInventoryCode, "GZSZ");

  // A non-pending order is left alone.
  await seedCnOrderByBatch("TE-PREP-2");
  const before = await queryGet<{ arrivedAt: string }>(
    client.db,
    sql`SELECT arrived_at AS "arrivedAt" FROM receiving_orders_cn WHERE batch_no = 'TE-PREP-2'`
  );
  const res2 = await app.request("/admin/receiving-cn/orders/TE-PREP-2", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res2.status, 200);
  const after = await queryGet<{ arrivedAt: string }>(
    client.db,
    sql`SELECT arrived_at AS "arrivedAt" FROM receiving_orders_cn WHERE batch_no = 'TE-PREP-2'`
  );
  assert.equal(new Date(after!.arrivedAt).getTime(), new Date(before!.arrivedAt).getTime());
});

test("order detail prepare: sync holding the order row lock — GET returns without stamping and retries next open; stamped order not rewritten", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedDerivedOrgInfoPairs();
  const { orderId } = await seedPendingCnOrder("TE-PREP-LOCK", "329063176T3");

  // Simulate the upstream sync mid-batch: a second connection holds the order
  // row lock that the prepare's UPDATE would need (single-connection client
  // so postgres.js allows manual transaction control).
  const lockSql = postgres(TEST_DATABASE_URL, { max: 1, prepare: false });
  await lockSql.unsafe("BEGIN");
  await lockSql.unsafe(`SELECT 1 FROM receiving_orders_cn WHERE id = '${orderId}' FOR UPDATE`);

  const t0 = Date.now();
  const res = await app.request("/admin/receiving-cn/orders/TE-PREP-LOCK", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 200);
  assert.ok(elapsed < 10_000, `detail GET stalled ${elapsed}ms behind the held lock`);
  const detail = (await res.json()) as { order: { arrivedAt: string | null } };
  assert.equal(detail.order.arrivedAt, null); // prepare skipped on lock wait — retried next open

  await lockSql.unsafe("ROLLBACK");
  await lockSql.end();

  const res2 = await app.request("/admin/receiving-cn/orders/TE-PREP-LOCK", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res2.status, 200);
  const detail2 = (await res2.json()) as { order: { arrivedAt: string | null } };
  assert.ok(detail2.order.arrivedAt); // stamped once the lock is released

  // A stamped pending order is not rewritten on every detail open.
  const before = await queryGet<{ at: string }>(
    client.db,
    sql`SELECT last_update_date AS "at" FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  await new Promise((r) => setTimeout(r, 1100)); // last_update_date would move if rewritten
  const res3 = await app.request("/admin/receiving-cn/orders/TE-PREP-LOCK", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res3.status, 200);
  const after = await queryGet<{ at: string }>(
    client.db,
    sql`SELECT last_update_date AS "at" FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  assert.equal(new Date(after!.at).getTime(), new Date(before!.at).getTime());
});

test("confirm: pending → scanning (NO received fill, NO put-away task); 409 when not pending; 404 unknown", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedDerivedOrgInfoPairs();
  await seedPendingCnOrder("TE-CONF-1", "329063176T3");

  const res = await app.request("/admin/receiving-cn/orders/TE-CONF-1/confirm", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { id: string; batchNo: string; putAwayTaskId: string | null };
  assert.equal(body.batchNo, "TE-CONF-1");
  assert.equal(body.putAwayTaskId, null); // the scan finalize creates the task

  const order = await queryGet<{ status: string; arrivedAt: string | null; arrivedBy: string | null }>(
    client.db,
    sql`SELECT status, arrived_at AS "arrivedAt", arrived_by AS "arrivedBy"
        FROM receiving_orders_cn WHERE batch_no = 'TE-CONF-1'`
  );
  assert.equal(order!.status, "scanning"); // awaits the PDA receiving scan
  assert.ok(order!.arrivedAt);
  assert.ok(order!.arrivedBy);
  const item = await queryGet<{ receivedQty: number; orgId: number; subInventoryCode: string }>(
    client.db,
    sql`SELECT received_qty AS "receivedQty", org_id AS "orgId", sub_inventory_code AS "subInventoryCode"
        FROM receiving_invoice_items_cn WHERE id = 'cn-item-TE-CONF-1'`
  );
  assert.equal(item!.receivedQty, 0); // untouched until the scan finalize
  assert.equal(item!.orgId, 14); // po_no cleanup ran on confirm too
  assert.equal(item!.subInventoryCode, "GZSZ");
  const tasks = await queryAll<{ id: string }>(
    client.db,
    sql`SELECT id FROM put_away_tasks_cn WHERE receiving_order_cn_id = 'cn-order-TE-CONF-1'`
  );
  assert.equal(tasks.length, 0);
  const logs = await queryAll<{ entityType: string; toState: string }>(
    client.db,
    sql`SELECT entity_type AS "entityType", to_state AS "toState" FROM transaction_logs
        WHERE entity_type = 'receiving_order_cn' AND entity_id = 'cn-order-TE-CONF-1' ORDER BY created_date`
  );
  assert.deepEqual(
    logs.map((l) => [l.entityType, l.toState]),
    [["receiving_order_cn", "scanning"]]
  );

  // Second confirm → 409; unknown batch → 404.
  const again = await app.request("/admin/receiving-cn/orders/TE-CONF-1/confirm", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(again.status, 409);
  assert.match(await again.text(), /order_not_pending/);
  const missing = await app.request("/admin/receiving-cn/orders/NOPE/confirm", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(missing.status, 404);
});

test("item edit: partNo re-resolves wcl_item_no; poNo + lineQty set; received_qty follows while 0", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await seedPendingCnOrder("TE-EDIT-1", "PO-1");
  const itemId = "cn-item-TE-EDIT-1";

  await patchItem(token, itemId, { partNo: "  NEW-PART-9 ", poNo: "319000001T1", lineQty: 55 });
  const row = await queryGet<{ partNo: string; wclItemNo: string | null; poNo: string; lineQty: number; receivedQty: number }>(
    client.db,
    sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo", po_no AS "poNo",
               line_qty AS "lineQty", received_qty AS "receivedQty"
        FROM receiving_invoice_items_cn WHERE id = ${itemId}`
  );
  assert.equal(row!.partNo, "NEW-PART-9");
  assert.equal(row!.wclItemNo, null); // no parts-master match → cleared
  assert.equal(row!.poNo, "319000001T1");
  assert.equal(row!.lineQty, 55);
  assert.equal(row!.receivedQty, 55); // was 0 → follows line_qty

  const logs = await queryAll<{ metadata: { field: string; from: string | null; to: string | null } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND entity_id = ${itemId}
        ORDER BY created_date`
  );
  const fields = logs.map((l) => l.metadata.field);
  assert.ok(fields.includes("part_no"));
  assert.ok(fields.includes("wcl_item_no"));
  assert.ok(fields.includes("po_no"));
  assert.ok(fields.includes("line_qty"));

  // lineQty validation.
  const bad = await app.request(`/admin/receiving-cn/items/${itemId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ lineQty: 0 }),
  });
  assert.equal(bad.status, 400);
});

test("item edit: wclItemNo change applies the matched part_no; unknown wcl leaves part_no", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await client.db.execute(
    sql`INSERT INTO parts (id, brand, part_no, wcl_item_no, description)
        VALUES ('test-part-434j', 'KOA', 'P-434J', 'WCL/434J', 'test part')`
  );
  await seedPendingCnOrder("TE-EDIT-2", "PO-1");
  const itemId = "cn-item-TE-EDIT-2";

  // A master-known wcl: canonical wcl stored + part_no applied alongside.
  await patchItem(token, itemId, { wclItemNo: "wcl/434j" }); // case-insensitive match
  const row = await queryGet<{ partNo: string; wclItemNo: string }>(
    client.db,
    sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo" FROM receiving_invoice_items_cn WHERE id = ${itemId}`
  );
  assert.equal(row!.wclItemNo, "WCL/434J");
  assert.equal(row!.partNo, "P-434J");

  // An unknown wcl: stored as typed, part_no untouched.
  await patchItem(token, itemId, { wclItemNo: "WCL/NOPE" });
  const row2 = await queryGet<{ partNo: string; wclItemNo: string }>(
    client.db,
    sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo" FROM receiving_invoice_items_cn WHERE id = ${itemId}`
  );
  assert.equal(row2!.wclItemNo, "WCL/NOPE");
  assert.equal(row2!.partNo, "P-434J");

  const logs = await queryAll<{ metadata: { field: string; from: string | null; to: string | null } }>(
    client.db,
    sql`SELECT metadata FROM transaction_logs
        WHERE entity_type = 'receiving_invoice_item_cn' AND entity_id = ${itemId}
        ORDER BY created_date`
  );
  const partLog = logs.find((l) => l.metadata.field === "part_no");
  assert.deepEqual([partLog?.metadata.from, partLog?.metadata.to], ["RK73B1JTTD181G", "P-434J"]);
  const wclLogs = logs.filter((l) => l.metadata.field === "wcl_item_no");
  assert.deepEqual(
    wclLogs.map((l) => [l.metadata.from, l.metadata.to]),
    [
      ["WCL/181G", "WCL/434J"],
      ["WCL/434J", "WCL/NOPE"],
    ]
  );
});

// --- remove a terminal failed/cancelled upload ---------------------------------

test("delete workflow: 404 unknown id, 409 non-terminal, failed/cancelled removable + audit row", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  const insertWf = (id: string, batchNo: string, no: string, status: string) =>
    client.db.execute(
      sql`INSERT INTO receiving_cn_workflows (id, phase, invoice_no, supplier, filename,
               docpal_document_id, docpal_process_id, docpal_business_key, batch_no, status, payload, error, created_by)
          VALUES (${id}, 'pdf', ${no}, 'TE', ${no + ".pdf"}, 'doc-1', ${"proc-" + id}, 'bk-1', ${batchNo},
                  ${status}, '{}'::jsonb, ${status === "failed" ? "remote not found" : null}, 'admin')`
    );
  await insertWf("wf-del-running", "CN-DEL-RUN", "TE-DEL-1", "workflow_running");
  await insertWf("wf-del-failed", "CN-DEL-FAIL", "TE-DEL-2", "failed");
  await insertWf("wf-del-cancelled", "CN-DEL-CANCEL", "TE-DEL-3", "cancelled");

  // 404 — unknown id.
  const res404 = await app.request("/admin/receiving-cn/workflows/wf-nope", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res404.status, 404);

  // 409 — a running workflow is never removable.
  const res409 = await app.request("/admin/receiving-cn/workflows/wf-del-running", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res409.status, 409);
  // HTTPException's default response is the plain-text snake_code message.
  assert.match(await res409.text(), /workflow_not_removable/);

  // 200 — the failed row is removed; an audit row keeps its context.
  const resOk = await app.request("/admin/receiving-cn/workflows/wf-del-failed", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(resOk.status, 200);
  const gone = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM receiving_cn_workflows WHERE id = 'wf-del-failed'`
  );
  assert.equal(gone, undefined);
  const audit = await queryGet<{ fromState: string; toState: string; metadata: { batchNo: string; invoiceNo: string; error: string } }>(
    client.db,
    sql`SELECT from_state AS "fromState", to_state AS "toState", metadata FROM transaction_logs
        WHERE entity_type = 'receiving_cn_workflow' AND entity_id = 'wf-del-failed'`
  );
  assert.equal(audit!.fromState, "failed");
  assert.equal(audit!.toState, "deleted");
  assert.equal(audit!.metadata.batchNo, "CN-DEL-FAIL");
  assert.equal(audit!.metadata.invoiceNo, "TE-DEL-2");
  assert.equal(audit!.metadata.error, "remote not found");

  // 200 — cancelled rows are removable too.
  const resCancelled = await app.request("/admin/receiving-cn/workflows/wf-del-cancelled", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(resCancelled.status, 200);

  // The running row is untouched by the other deletes.
  const running = await queryGet<{ id: string }>(
    client.db,
    sql`SELECT id FROM receiving_cn_workflows WHERE id = 'wf-del-running'`
  );
  assert.ok(running);
});

// 2026-12-08 owner report: a freshly uploaded workflow (DocPal hasn't
// returned data — batch_no AND invoice_no both NULL) was invisible in the
// admin list until the sync stamped a key. It must list as a pending
// placeholder identified by its filename.
test("orders list: fresh upload with NULL batch/invoice shows as a pending placeholder", async () => {
  await reseed(client);
  const token = await login("admin", "DocPalAdmin2026!");
  await client.db.execute(
    sql`INSERT INTO receiving_cn_workflows (id, phase, filename, docpal_process_id, status, payload, created_by)
        VALUES ('wf-fresh-1', 'pdf', 'shipper-20261208.pdf', 'proc-fresh-1', 'workflow_running', '{}'::jsonb, 'admin')`
  );

  const res = await app.request("/admin/receiving-cn/orders", {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    pending: { id: string; batchNo: string | null; filename: string | null; status: string }[];
  };
  const row = body.pending.find((p) => p.id === "wf-fresh-1");
  assert.ok(row, "fresh upload must appear in pending");
  assert.equal(row.batchNo, null);
  assert.equal(row.filename, "shipper-20261208.pdf");
  assert.equal(row.status, "processing"); // workflow_running → UI "processing"

  // Filename participates in the search filter.
  const hit = await app.request("/admin/receiving-cn/orders?search=shipper-2026", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const hitBody = (await hit.json()) as { pending: { id: string }[] };
  assert.ok(hitBody.pending.some((p) => p.id === "wf-fresh-1"));
  const miss = await app.request("/admin/receiving-cn/orders?search=nomatchxyz", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const missBody = (await miss.json()) as { pending: { id: string }[] };
  assert.equal(missBody.pending.some((p) => p.id === "wf-fresh-1"), false);
});
