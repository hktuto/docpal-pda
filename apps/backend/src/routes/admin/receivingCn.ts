import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { db } from "../../db.js";
import { actorFrom } from "../../auth/middleware.js";
import { cnReceiving } from "../../config.js";
import { queryGet } from "../../db/query.js";
import { sql } from "drizzle-orm";
import {
  confirmCnOrder,
  createCnExcelUploads,
  createCnUpload,
  deleteCnWorkflow,
  getCnOrderDetail,
  getCnWorkflow,
  listCnOrders,
  listCnWorkflows,
  listCnOrderLogs,
  prepareCnOrderDetail,
  resetCnOrder,
  updateCnReceivingItemFields,
  validateCnManifestPayload,
  validateCnPayload,
} from "../../db/receivingCn.js";
import type { CnExcelFileInput } from "../../db/receivingCn.js";
import type { OrderLogsParams } from "../../db/receiving.js";

// Customer receiving (CN) upload tracking (spec
// docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md):
// the admin console's tracking list + the upload endpoints. PDF uploads
// (phase 2) upload the scanned PDF and let DocPal OCR extract the data
// inside the workflow; Excel uploads (spec
// docs/superpowers/specs/2026-11-08-receiving-cn-excel-local-upload-design.md)
// are decoded LOCALLY in the admin browser and create the pending CN orders
// directly — no workflow. All calls carry the admin JWT (mounted under
// /admin); actor comes from the token.

export const adminReceivingCnRoute = new Hono();

// The whole CN surface is config-gated: with the `receiving-cn` flow step off
// (the default) every route 404s, matching the PDA /put-away-cn gating — a
// warehouse runs either the standard or the CN flow, so the API stays
// invisible until the admin enables the step.
// NB: the guard must stay scoped to /receiving-cn — this router is mounted at
// adminRoute's "/", and a use("*") here runs (in registration order) before
// every sibling admin route registered later, 404-ing e.g. GET /admin/users
// whenever the CN step is off.
adminReceivingCnRoute.use("/receiving-cn", async (c, next) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  await next();
});
adminReceivingCnRoute.use("/receiving-cn/*", async (c, next) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  await next();
});

// Tracking list, newest first. ?status= filters (repeatable), ?page=&pageSize=
// for server paging → {rows, total}.
adminReceivingCnRoute.get("/receiving-cn", async (c) => {
  const repeated = c.req.queries("status");
  const single = c.req.query("status");
  const status = repeated ?? (single ? [single] : undefined);
  return c.json(
    await listCnWorkflows(db, {
      status,
      page: Number(c.req.query("page") ?? 1),
      pageSize: Number(c.req.query("pageSize") ?? 20),
    }),
    200
  );
});

// Order-centric list: paged receiving_orders_cn rows + "pending" placeholders
// for workflows whose order hasn't synced yet → {rows, total, pending}.
// `?search=` ILIKE-filters both sections (batch_no / workflow invoice_no /
// supplier). Registered BEFORE /receiving-cn/:id — Hono's param route would
// otherwise capture the literal "orders".
adminReceivingCnRoute.get("/receiving-cn/orders", async (c) => {
  const repeated = c.req.queries("status");
  const single = c.req.query("status");
  return c.json(
    await listCnOrders(db, {
      page: Number(c.req.query("page") ?? 1),
      pageSize: Number(c.req.query("pageSize") ?? 20),
      search: c.req.query("search"),
      // Any-of order-status filter (repeatable ?status= params, or one
      // comma-joined value).
      status: repeated ?? (single ? single.split(",").map((s) => s.trim()).filter(Boolean) : undefined),
    }),
    200
  );
});

// One CN order by batch_no: order + invoices + items (invoice no on each
// item) + the put-away task. 404 receiving_cn_order_not_found — a pending-only
// workflow has no order yet (the list chip carries its status). Opening the
// detail first runs the pending-order prepare (item org/sub from po_no +
// arrival stamp) so the admin always sees the normalized record.
adminReceivingCnRoute.get("/receiving-cn/orders/:batchNo", async (c) => {
  const batchNo = c.req.param("batchNo");
  await prepareCnOrderDetail(db, batchNo, actorFrom(c).id);
  return c.json(await getCnOrderDetail(db, batchNo), 200);
});

// Admin confirm of a pending CN order (the pdf path's scan-start moment):
// pending → scanning + arrival stamp; the PDA receiving-scan step fills
// received_qty and creates the CN put-away task on finalize. 404
// receiving_cn_order_not_found; 409 order_not_pending.
adminReceivingCnRoute.post("/receiving-cn/orders/:batchNo/confirm", async (c) => {
  const actor = actorFrom(c);
  return c.json(
    await confirmCnOrder(db, c.req.param("batchNo"), { id: actor.id, username: actor.username }),
    200
  );
});

// "Reset order" on the CN order detail (spec
// docs/superpowers/specs/2026-11-07-admin-order-reset-design.md): clear every
// item's scan state + received/picked/put-away qty, delete the scan events
// and the CN put-away task, order → pending. 404 receiving_cn_order_not_found;
// 409 order_already_clear.
adminReceivingCnRoute.post("/receiving-cn/orders/:batchNo/reset", async (c) => {
  const actor = actorFrom(c);
  return c.json(
    await resetCnOrder(db, c.req.param("batchNo"), { id: actor.id, username: actor.username }),
    200
  );
});

// Audit trail (transaction_logs) for one CN order: order rows + its
// invoice-item rows (+ the finalize task/workflow rows referencing the order).
// Optional ?page/?pageSize/?q/?sort/?dir — same convention as the standard
// GET /admin/receiving-orders/:id/logs (sort whitelist createdDate, actorName,
// toState); without them the full array is returned.
function logParams(c: { req: { query: (name: string) => string | undefined } }): OrderLogsParams {
  const page = c.req.query("page");
  const q = (c.req.query("q") ?? "").trim();
  const sort = c.req.query("sort");
  const rawDir = c.req.query("dir");
  const dir: "asc" | "desc" | undefined = rawDir === "asc" || rawDir === "desc" ? rawDir : undefined;
  return {
    page: page !== undefined ? Math.max(1, Number(page) || 1) : undefined,
    pageSize: Math.min(200, Math.max(1, Number(c.req.query("pageSize")) || 50)),
    q: q || undefined,
    sort,
    dir,
  };
}

adminReceivingCnRoute.get("/receiving-cn/orders/:batchNo/logs", async (c) => {
  const params = logParams(c);
  if (params.page === undefined && !params.q) return c.json(await listCnOrderLogs(db, c.req.param("batchNo")));
  return c.json(await listCnOrderLogs(db, c.req.param("batchNo"), params));
});

// Editable fields on one CN receiving invoice item (part no, wcl item no,
// po no, qty, date code, lot code, COO, COW, CTN no, sub-inventory, suggested
// shelf override) — mirrors the standard flow's PATCH
// /admin/receiving-invoice-items/:id. `null` or "" clears a string field;
// absent keys stay unchanged; a non-null subInventory must exist in org_info
// for the item's org; lineQty must be a positive integer (received_qty
// follows while still 0). A wclItemNo change wins over partNo: a unique
// parts-master match supplies the canonical wcl_item_no AND applies its
// part_no; a bare partNo change re-resolves wcl_item_no (NULL when no unique
// match). suggestedShelf persists inside additional_data (override; cleared
// back to the computed suggestion with null/""). Returns the updated item row.
const CN_ITEM_EDITABLE = ["partNo", "wclItemNo", "poNo", "dateCode", "lotCode", "coo", "cow", "ctnNo", "packingListNum"] as const;
const CN_ITEM_SUB_INVENTORY = "subInventory";
const CN_ITEM_SUGGESTED_SHELF = "suggestedShelf";

// Empty bodies parse as {} (same convention as the flow routes).
async function readJson<T>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

function parseNullableString(body: Record<string, unknown>, key: string): string | null | undefined {
  if (!(key in body)) return undefined;
  const v = body[key];
  if (v !== null && typeof v !== "string") throw new HTTPException(400, { message: `${key} must be a string` });
  return v === null || v.trim() === "" ? null : v.trim();
}

adminReceivingCnRoute.patch("/receiving-cn/items/:id", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const fields: Record<string, string | null> = {};
  for (const k of CN_ITEM_EDITABLE) {
    const parsed = parseNullableString(body, k);
    if (parsed !== undefined) fields[k] = parsed;
  }
  const subInventory = parseNullableString(body, CN_ITEM_SUB_INVENTORY);
  const suggestedShelf = parseNullableString(body, CN_ITEM_SUGGESTED_SHELF);
  let lineQty: number | undefined;
  if ("lineQty" in body) {
    const v = body.lineQty;
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
      throw new HTTPException(400, { message: "lineQty must be a positive integer" });
    }
    lineQty = v;
  }
  if (Object.keys(fields).length === 0 && subInventory === undefined && suggestedShelf === undefined && lineQty === undefined)
    throw new HTTPException(400, {
      message: `at least one of ${[...CN_ITEM_EDITABLE, "lineQty", CN_ITEM_SUB_INVENTORY, CN_ITEM_SUGGESTED_SHELF].join(", ")} is required`,
    });
  return c.json(
    await updateCnReceivingItemFields(db, {
      itemId: c.req.param("id"),
      fields,
      actorId: actorFrom(c).id,
      lineQty,
      subInventory,
      suggestedShelf,
    }),
    200
  );
});

// One tracking row incl. the verified payload items.
adminReceivingCnRoute.get("/receiving-cn/:id", async (c) => {
  return c.json(await getCnWorkflow(db, c.req.param("id")), 200);
});

// Remove a terminal failed/cancelled upload's tracking row (the admin list's
// "Remove" action — the workflow is dead, its row only clutters the list).
// 404 receiving_cn_workflow_not_found; 409 workflow_not_removable for
// running/verify/completed rows.
adminReceivingCnRoute.delete("/receiving-cn/workflows/:id", async (c) => {
  const actor = actorFrom(c);
  return c.json(await deleteCnWorkflow(db, c.req.param("id"), { id: actor.id, username: actor.username }), 200);
});

/** Token user + users.display_name/email for the workflow creator variables. */
async function cnUploadActor(c: Context): Promise<{ id: string; username: string; displayName: string; email: string | null }> {
  const tokenUser = actorFrom(c);
  const row = await queryGet<{ displayName: string; email: string | null }>(
    db,
    sql`SELECT display_name AS "displayName", email FROM users WHERE id = ${tokenUser.id}`
  );
  return { id: tokenUser.id, username: tokenUser.username, displayName: row?.displayName ?? tokenUser.username, email: row?.email ?? null };
}

// Excel upload (reworked 2026-11-08: decoded LOCALLY in the admin browser —
// spec docs/superpowers/specs/2026-11-08-receiving-cn-excel-local-upload-design.md):
// JSON {files: [{filename, brand?, payload}]} → one tx creates the pending CN
// orders + completed tracking rows directly (no DocPal workflow; the admin
// confirm + PDA receiving-scan steps follow). N files in one upload = N
// orders, all-or-nothing; `brand` optional — blank derives from the first
// item's parts-master brand. 400 invalid_payload on shape errors.
// NB: createCnUpload's "excel" phase remains in the domain but no route uses
// it — the old DocPal excel workflow was retired with this cutover.
const CN_BRAND_RE = /^[A-Z][A-Z0-9]{1,9}$/;
adminReceivingCnRoute.post("/receiving-cn/excel", async (c) => {
  const body = await readJson<{ files?: unknown }>(c);
  if (!Array.isArray(body.files) || body.files.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: files must be a non-empty array" });
  }
  const files = body.files.map((raw, i): CnExcelFileInput => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new HTTPException(400, { message: `invalid_payload: files[${i}] must be an object` });
    }
    const f = raw as Record<string, unknown>;
    const filename = typeof f.filename === "string" && f.filename.trim() ? f.filename.trim() : "upload.xls";
    // Truck-manifest (HK) file: one order with N invoices, created arrived
    // with its put-away task (spec 2026-11-17). No brand — the order number
    // comes from the truck Ref :, not the branded namespace.
    if (f.mode === "manifest") {
      return { filename, mode: "manifest", payload: validateCnManifestPayload(f.payload) };
    }
    // KOA packlist file (spec 2026-11-24): same invoices[] payload shape as
    // the manifest, but the order stays pending — brand names the order
    // number (optional, derives from the first item's parts-master brand).
    if (f.mode === "packlist") {
      let packBrand: string | undefined;
      if (typeof f.brand === "string" && f.brand.trim() !== "") {
        packBrand = f.brand.trim().toUpperCase();
        if (!CN_BRAND_RE.test(packBrand)) {
          throw new HTTPException(400, { message: `invalid_payload: files[${i}].brand must match ${CN_BRAND_RE}` });
        }
      }
      return { filename, mode: "packlist", ...(packBrand ? { brand: packBrand } : {}), payload: validateCnManifestPayload(f.payload) };
    }
    if (f.mode !== undefined) {
      throw new HTTPException(400, { message: `invalid_payload: files[${i}].mode must be "manifest" or "packlist"` });
    }
    let brand: string | undefined;
    if (typeof f.brand === "string" && f.brand.trim() !== "") {
      brand = f.brand.trim().toUpperCase();
      if (!CN_BRAND_RE.test(brand)) {
        throw new HTTPException(400, { message: `invalid_payload: files[${i}].brand must match ${CN_BRAND_RE}` });
      }
    }
    return { filename, ...(brand ? { brand } : {}), payload: validateCnPayload(f.payload) };
  });
  const result = await createCnExcelUploads(db, { files, actor: actorFrom(c) });
  return c.json(result, 201);
});

// PDF upload (phase 2): multipart file(s) only — no verified payload; DocPal
// OCR extracts the receiving data inside the workflow (the verify step comes
// later). One or more PDFs per upload (repeat the `file` field); the kick
// sends all file entries under variables.pdfFiles. 400 file_required /
// invalid_file_type; 502 docpal_workflow: ...; 500
// docpal_workflow_token_not_configured / docpal_workflow_definition_not_configured.
adminReceivingCnRoute.post("/receiving-cn/pdf", async (c) => {
  const body = await c.req.parseBody({ all: true });
  const raw = body.file;
  const files = (Array.isArray(raw) ? raw : raw !== undefined ? [raw] : []).filter(
    (f): f is File => f instanceof File
  );
  if (files.length === 0) throw new HTTPException(400, { message: "file_required" });
  const inputs: { filename: string; mime: string; bytes: Uint8Array }[] = [];
  for (const file of files) {
    const filename = file.name || "upload.pdf";
    if (file.type !== "application/pdf" && !filename.toLowerCase().endsWith(".pdf")) {
      throw new HTTPException(400, { message: "invalid_file_type" });
    }
    inputs.push({ filename, mime: file.type || "application/pdf", bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  const result = await createCnUpload(db, {
    phase: "pdf",
    files: inputs,
    actor: await cnUploadActor(c),
  });
  return c.json(result, 201);
});
