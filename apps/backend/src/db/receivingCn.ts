import { HTTPException } from "hono/http-exception";
import { sql, type SQL } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { AppDb } from "../db.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import {
  putAwayTasksCn,
  receivingCnWorkflows,
  receivingInvoiceItemsCn,
  receivingInvoicesCn,
  receivingOrdersCn,
  transactionLogs,
} from "./schema/index.js";
import { normalizePartNo } from "../decode/codecs.js";
import { emitEvent } from "./events.js";
import {
  deleteWorkflowAttachment,
  startProcess,
  uploadWorkflowFile,
} from "../docpalWorkflow.js";
import { docpalCnExcelWorkflowId, docpalCnPdfWorkflowId, putAwayConfig, receivingCnDirectPutAway } from "../config.js";
import { computeItemShelfSuggestions } from "./putaway.js";
import { bumpCnScanRevision, lockCnOrderRow } from "./cnScanConcurrency.js";
import { businessDateText } from "./dates.js";
import { kickCnGitConfirm } from "./receivingCnGitConfirm.js";
import { cancelActiveCnGitConfirmsTx } from "./receivingCnGitConfirm.js";

// ---------------------------------------------------------------------------
// Customer receiving (CN) upload domain (spec
// docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md).
// The admin uploads the customer receiving Excel + the verified rows; we
// forward both to DocPal (file upload → workflow kick) and track the workflow
// in receiving_cn_workflows. The status cron (src/jobs/receivingCnSync.ts)
// polls DocPal and, on completion, finalizes the CN order (written by the
// external upstream sync, matched by batch_no = CN 編號) and creates the
// dedicated CN put-away task.
// ---------------------------------------------------------------------------

export interface CnUploadItem {
  /** 1-based position of the row in the sheet's item table (passes through to
   *  the workflow's excel_result_data so downstream steps can restore the
   *  original row order); defaulted to the array position when absent. */
  index?: number;
  /** Wire contract: the sheet's 发货項 value (may be blank). */
  orderNo: string;
  /** 箱號 — the physical carton/CTN number (stored on the item's ctn_no). */
  ctnNo?: string;
  cartonNo?: string;
  partNo: string;
  /** Optional parts-master WCL 料號 the admin filled on the verify screen.
   *  Resolution prefers a unique wcl_item_no match; part_no and wcl_item_no
   *  are BOTH non-unique in the upstream-synced parts table, so an ambiguous
   *  key keeps the raw values (same rule as resolvePartByKey). */
  wclItemNo?: string;
  dateCode?: string;
  qty: number;
  weight?: string;
  office?: string;
  /** Wire contract: the sheet's 訂單號 value (required). */
  poNo?: string;
  remark?: string;
}

/** The verified excel_result_data the admin app sends alongside the file. */
export interface CnUploadPayload {
  receivedOffice?: string;
  supplier?: string;
  receiptNo?: string;
  invoiceNo?: string;
  receivedDate?: string;
  items: CnUploadItem[];
}

const HEADER_STRING_FIELDS = ["receivedOffice", "supplier", "receiptNo", "invoiceNo", "receivedDate"] as const;
const ITEM_STRING_FIELDS = ["orderNo", "ctnNo", "cartonNo", "partNo", "wclItemNo", "dateCode", "weight", "office", "poNo", "remark"] as const;

function headerString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HTTPException(400, { message: `invalid_payload: ${field} must be a string` });
  return value;
}

/** Validate one upload item (shared by the confirmation and manifest payload
 *  validators): wire contract — `poNo` carries the sheet's 訂單號 (always
 *  present), `orderNo` the 发货項 value (may be blank). */
function validateCnUploadItem(entry: unknown, i: number): CnUploadItem {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new HTTPException(400, { message: `invalid_payload: items[${i}] must be an object` });
  }
  const rawItem = entry as Record<string, unknown>;
  for (const field of ITEM_STRING_FIELDS) {
    const v = rawItem[field];
    if (v !== undefined && v !== null && typeof v !== "string" && typeof v !== "number") {
      throw new HTTPException(400, { message: `invalid_payload: items[${i}].${field} must be a string` });
    }
  }
  const partNo = typeof rawItem.partNo === "string" ? rawItem.partNo.trim() : "";
  const wclItemNo = typeof rawItem.wclItemNo === "string" ? rawItem.wclItemNo.trim() : "";
  const orderNo = typeof rawItem.orderNo === "string" ? rawItem.orderNo.trim() : "";
  const poNo = typeof rawItem.poNo === "string" ? rawItem.poNo.trim() : "";
  // Either key works — the truck manifest ships the sheet's OURP/NO. (a
  // wcl_item_no) as wclItemNo with a blank partNo (spec 2026-11-17); the
  // parts-master resolver prefers the wcl key anyway.
  if ((!partNo && !wclItemNo) || !poNo) {
    throw new HTTPException(400, { message: `invalid_payload: items[${i}] needs a non-empty partNo or wclItemNo, and poNo` });
  }
  const qty = typeof rawItem.qty === "number" ? rawItem.qty : Number(rawItem.qty);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new HTTPException(400, { message: `invalid_payload: items[${i}].qty must be a positive integer` });
  }
  let index: number | undefined;
  if (rawItem.index !== undefined && rawItem.index !== null) {
    index = typeof rawItem.index === "number" ? rawItem.index : Number(rawItem.index);
    if (!Number.isInteger(index) || index <= 0) {
      throw new HTTPException(400, { message: `invalid_payload: items[${i}].index must be a positive integer` });
    }
  }
  const item: CnUploadItem = { orderNo, partNo, qty };
  if (index !== undefined) item.index = index;
  else item.index = i + 1;
  for (const field of ITEM_STRING_FIELDS) {
    if (field === "partNo" || field === "orderNo") continue;
    const v = rawItem[field];
    if (v !== undefined && v !== null) item[field] = String(v);
  }
  return item;
}

/** Validate the verified upload payload; 400 invalid_payload on any deviation. */
export function validateCnPayload(raw: unknown): CnUploadPayload {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HTTPException(400, { message: "invalid_payload" });
  }
  const body = raw as Record<string, unknown>;
  const payload: CnUploadPayload = { items: [] };
  for (const field of HEADER_STRING_FIELDS) {
    const v = headerString(body[field], field);
    if (v !== undefined) (payload as unknown as Record<string, unknown>)[field] = v;
  }
  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: items must be a non-empty array" });
  }
  payload.items = body.items.map((entry, i) => validateCnUploadItem(entry, i));
  return payload;
}

// --- truck-manifest (HK) payload: one order, N invoices, arrived + put-away --
// Spec docs/superpowers/specs/2026-11-17-receiving-cn-manifest-single-order-
// design.md — the sheet is the verification: the created order skips the
// confirm/scan chain (received_qty = line_qty, status in_hand, put-away task
// in the same tx).

export interface CnManifestInvoice {
  /** The group's INVOICE NO — lands on the invoice row verbatim. */
  invoiceNo: string;
  /** Client-counted distinct cartons (merge-aware); optional. */
  totalCtn?: number;
  items: CnUploadItem[];
}

export interface CnManifestPayload {
  receivedOffice?: string;
  supplier?: string;
  /** Truck `Ref :` — the order-number prefix (`[WH]-[REF](-seq)`). */
  receiptNo?: string;
  receivedDate?: string;
  invoices: CnManifestInvoice[];
}

/** Validate a manifest payload; 400 invalid_payload on any deviation. */
export function validateCnManifestPayload(raw: unknown): CnManifestPayload {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HTTPException(400, { message: "invalid_payload" });
  }
  const body = raw as Record<string, unknown>;
  const payload: CnManifestPayload = { invoices: [] };
  for (const field of ["receivedOffice", "supplier", "receiptNo", "receivedDate"] as const) {
    const v = headerString(body[field], field);
    if (v !== undefined) (payload as unknown as Record<string, unknown>)[field] = v;
  }
  if (!Array.isArray(body.invoices) || body.invoices.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: invoices must be a non-empty array" });
  }
  payload.invoices = body.invoices.map((entry, i) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new HTTPException(400, { message: `invalid_payload: invoices[${i}] must be an object` });
    }
    const rawInv = entry as Record<string, unknown>;
    const invoiceNo = typeof rawInv.invoiceNo === "string" ? rawInv.invoiceNo.trim() : "";
    if (!invoiceNo) {
      throw new HTTPException(400, { message: `invalid_payload: invoices[${i}].invoiceNo must be non-empty` });
    }
    if (!Array.isArray(rawInv.items) || rawInv.items.length === 0) {
      throw new HTTPException(400, { message: `invalid_payload: invoices[${i}].items must be a non-empty array` });
    }
    let totalCtn: number | undefined;
    if (rawInv.totalCtn !== undefined && rawInv.totalCtn !== null) {
      totalCtn = typeof rawInv.totalCtn === "number" ? rawInv.totalCtn : Number(rawInv.totalCtn);
      if (!Number.isInteger(totalCtn) || totalCtn <= 0) {
        throw new HTTPException(400, { message: `invalid_payload: invoices[${i}].totalCtn must be a positive integer` });
      }
    }
    const invoice: CnManifestInvoice = {
      invoiceNo,
      items: rawInv.items.map((item, j) => validateCnUploadItem(item, j)),
    };
    if (totalCtn !== undefined) invoice.totalCtn = totalCtn;
    return invoice;
  });
  return payload;
}

// --- upload ------------------------------------------------------------------

export interface CnUploadActor {
  /** users.id (transaction_logs.actor_id FK). */
  id: string;
  username: string;
  displayName: string;
  /** users.email — from the DocPal profile at login; null when unknown. */
  email: string | null;
}

export interface CreateCnUploadInput {
  /** "excel" = phase 1 (verified rows sent along); "pdf" = phase 2 (DocPal
   *  OCR extracts the data inside the workflow — no payload). */
  phase: "excel" | "pdf";
  /** Uploaded files — excel always carries exactly one; pdf carries one or
   *  more (all kicked under the same workflow's `pdfFiles`). */
  files: { filename: string; mime: string; bytes: Uint8Array }[];
  /** Verified excel rows — required for phase "excel", omitted for "pdf". */
  payload?: CnUploadPayload;
  actor: CnUploadActor;
}

/** Correlation key for one CN upload: `CN-<YYYYMMDD>-<6 random uppercase
 *  alphanumerics>`. Travels inside the workflow payload; the upstream sync
 *  stamps it onto the CN order's batch_no so order ↔ workflow joins don't
 *  depend on the sheet's 編號 being unique. */
export function generateCnBatchNo(at: Date = new Date()): string {
  const ymd = [
    at.getFullYear(),
    String(at.getMonth() + 1).padStart(2, "0"),
    String(at.getDate()).padStart(2, "0"),
  ].join("");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // unambiguous set
  const bytes = randomBytes(6);
  const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  return `CN-${ymd}-${code}`;
}

/** Warehouse prefix for locally generated CN numbers: WAREHOUSE_CODE
 *  uppercased (default "hk"). Every warehouse instance numbers its CN orders
 *  locally in its own database, so without the prefix two warehouses mint
 *  the same `[brand]-yyyymmdd-seq` on the same day — the prefix makes every
 *  generated number globally unique across the fleet (spec
 *  docs/superpowers/specs/2026-11-19-cn-numbering-warehouse-prefix-design.md).
 *  Legacy unprefixed rows keep their old shape; the new prefixed namespace
 *  starts fresh (the strings can never collide). */
export function cnNumberPrefix(): string {
  return (process.env.WAREHOUSE_CODE ?? "hk").toUpperCase().replace(/[^A-Z0-9]/g, "") || "HK";
}

/** Next `[WH]-[brand]-yyyymmdd-[seq]` number in the shared CN numbering
 *  namespace (`WH` = this warehouse's cnNumberPrefix). Counts the max numeric
 *  suffix across every table the namespace spans —
 *  `receiving_invoices_cn.invoice_no` (manual receipts), `receiving_orders_cn.batch_no`
 *  (synced orders) and `receiving_cn_workflows.batch_no` (pdf uploads) — so a
 *  manual TE receipt and a TE pdf upload never collide on the same day. */
export async function nextCnBrandedNo(db: DbOrTx, brandRaw: string, at: Date = new Date()): Promise<string> {
  const brand = (brandRaw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const wh = cnNumberPrefix();
  const ymd = [
    at.getFullYear(),
    String(at.getMonth() + 1).padStart(2, "0"),
    String(at.getDate()).padStart(2, "0"),
  ].join("");
  const prefix = `${wh}-${brand}-${ymd}-`;
  // Serialize numbering per warehouse+brand+day: the MAX-then-insert scan
  // races under READ COMMITTED — two concurrent txs read the same max and
  // both take seq+1. The transaction-scoped advisory lock (released at
  // commit) makes every reservation of the same warehouse/brand/day mutually
  // exclusive. Callers MUST pass a tx (or reserve + insert the first
  // numbered row inside one tx) so the lock still covers the insert.
  await queryRun(db, sql`SELECT pg_advisory_xact_lock(hashtext(${`cn-numbering:${wh}-${brand}-${ymd}`}))`);
  const row = await queryGet<{ max: number | null }>(
    db,
    sql`SELECT MAX(CAST(split_part(no, '-', 4) AS integer)) AS max FROM (
          SELECT invoice_no AS no FROM receiving_invoices_cn WHERE invoice_no LIKE ${`${prefix}%`}
          UNION ALL SELECT batch_no FROM receiving_orders_cn WHERE batch_no LIKE ${`${prefix}%`}
          UNION ALL SELECT batch_no FROM receiving_cn_workflows WHERE batch_no LIKE ${`${prefix}%`}
        ) s
        WHERE no ~ ${`^${prefix}[0-9]+$`}`
  );
  return `${prefix}${String((row?.max ?? 0) + 1).padStart(2, "0")}`;
}

/** Next `[WH]-[truckRef](-seq)` order number for a manifest upload
 *  (spec 2026-11-17; `WH` = cnNumberPrefix). The ref (sheet `Ref :`) is
 *  sanitized to `[A-Z0-9-]` (blank → `CN`), the first candidate is
 *  suffix-free, repeats take `-2`, `-3`, … — checked against
 *  `receiving_orders_cn.batch_no`, the table the admin detail resolves by.
 *  Serialized per warehouse+ref with a transaction-scoped advisory lock. */
export async function nextCnTruckNo(db: DbOrTx, ref: string): Promise<string> {
  const wh = cnNumberPrefix();
  const clean = (ref || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 24) || "CN";
  await queryRun(db, sql`SELECT pg_advisory_xact_lock(hashtext(${`cn-truckno:${wh}-${clean}`}))`);
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? `${wh}-${clean}` : `${wh}-${clean}-${n + 1}`;
    const clash = await queryGet<{ id: string }>(
      db,
      sql`SELECT id FROM receiving_orders_cn WHERE batch_no = ${candidate} LIMIT 1`
    );
    if (!clash) return candidate;
  }
}

/**
 * Upload flow per spec: file(s) → DocPal upload, kick the workflow definition
 * with the upload entries + the real-user creator variables, then one tx
 * inserting the tracking row (batch no in its own column; the stored payload
 * jsonb stays the verified data as sent by the client — `{}` for pdf) + audit
 * log. Phase shapes: "excel" adds `excelFiles` + `excel_result_data` (with the
 * generated batchNo); "pdf" adds `pdfFiles` only (DocPal OCR extracts the data
 * inside the workflow; the verify step is a later phase) and accepts multiple
 * PDFs — one DocPal document per file, all entries under one workflow kick.
 * The tracking row keeps the first document id and the ", "-joined filenames.
 * A kick failure after the uploads deletes the orphaned attachments before
 * the 502 escapes. For pdf the branded batch no is reserved and the tracking
 * row written BEFORE the uploads/kick (same short tx, advisory-locked) so two
 * concurrent uploads can never draw the same seq; the row's docpal ids are
 * filled in after the kick, and an upload/kick failure deletes the row.
 */
export async function createCnUpload(db: AppDb, input: CreateCnUploadInput): Promise<{ id: string }> {
  const definitionId = input.phase === "excel" ? docpalCnExcelWorkflowId() : docpalCnPdfWorkflowId();
  if (!definitionId) {
    throw new HTTPException(500, { message: "docpal_workflow_definition_not_configured" });
  }
  if (input.phase === "excel" && !input.payload) {
    throw new HTTPException(400, { message: "invalid_payload" });
  }
  if (input.files.length === 0) {
    throw new HTTPException(400, { message: "file_required" });
  }
  // pdf uploads are always TE and number like manual receipts
  // (`TE-yyyymmdd-seq`); the retired excel phase keeps the random CN- key.
  // For pdf the number is RESERVED under the advisory lock and the tracking
  // row is written in the same short tx — before the uploads + workflow kick
  // (seconds-long) that used to separate the MAX read from the insert, a
  // window in which two concurrent uploads read the same max and both took
  // the same seq. The placeholder row has NULL docpal ids, so the status cron
  // (which filters docpal_process_id IS NOT NULL) ignores it until the kick
  // fills them in; any upload/kick failure deletes the reservation.
  const id = newId();
  const at = now();
  const filename = input.files.map((f) => f.filename).join(", ");
  let batchNo: string;
  if (input.phase === "pdf") {
    batchNo = await db.transaction(async (tx) => {
      const no = await nextCnBrandedNo(tx, "TE", at);
      await tx.insert(receivingCnWorkflows).values({
        id,
        phase: input.phase,
        invoiceNo: null,
        supplier: null,
        filename,
        docpalDocumentId: null,
        docpalProcessId: null,
        docpalBusinessKey: null,
        batchNo: no,
        status: "workflow_running",
        payload: {},
        createdBy: input.actor.username,
        createdDate: at,
        lastUpdateDate: at,
      });
      await tx.insert(transactionLogs).values({
        id: newId(),
        entityType: "receiving_cn_workflow",
        entityId: id,
        fromState: null,
        toState: "workflow_running",
        actorId: input.actor.id,
        metadata: { phase: input.phase, filename },
        createdDate: at,
      });
      return no;
    });
  } else {
    batchNo = generateCnBatchNo();
  }
  // globalThis: this function's DocPal workflow `process` variable (below)
  // shadows the Node global.
  const warehouse = (globalThis.process.env.WAREHOUSE_CODE ?? "hk").toLowerCase();
  const warehouseToOrg = warehouse === "sz" ? 7 : warehouse === "sh" ? 5 : warehouse === "bj" ? 12 : 14;
  const fileEntries: {
    extension: string;
    file_name: string;
    id: string;
    mime_type: string;
    name: string;
    response: { data: { fileContent: { mime_type: string }; fileContentExtension: string; id: string; name: string } };
  }[] = [];
  const variables: Record<string, unknown> = {
    start_user_id: input.actor.username,
    batch_no: batchNo,
    org_id: warehouseToOrg,
    __system__user_creator_id: input.actor.username,
    __system__user_creator_name: input.actor.displayName,
    __system__user_creator_email: input.actor.email ?? null,
  };
  if (input.phase === "excel") {
    variables.excelFiles = fileEntries;
    variables.excel_result_data = [{ ...input.payload!, batchNo }];
  } else {
    variables.pdfFiles = fileEntries;
  }
  let process: { id: string; business_key?: string };
  try {
    for (const { filename: oneName, mime, bytes } of input.files) {
      const data = await uploadWorkflowFile(oneName, mime, bytes, oneName);
      const extension = oneName.includes(".") ? oneName.slice(oneName.lastIndexOf(".") + 1).toLowerCase() : "";
      const uploadName = typeof data.name === "string" && data.name ? data.name : oneName;
      fileEntries.push({
        extension,
        file_name: oneName,
        id: data.id,
        mime_type: mime,
        name: uploadName,
        response: {
          data: {
            fileContent: { mime_type: mime },
            fileContentExtension: extension,
            id: data.id,
            name: uploadName,
          },
        },
      });
    }
    console.log("variables", variables)
    process = await startProcess(definitionId, variables);
  } catch (e) {
    console.log('upload fail', e)
    // Upload/kick failure: the attachments are orphaned — best-effort cleanup,
    // and a pdf reservation row (written before the kick) is deleted.
    if (input.phase === "pdf") {
      await queryRun(
        db,
        sql`DELETE FROM receiving_cn_workflows WHERE id = ${id} AND docpal_process_id IS NULL`
      ).catch(() => undefined);
    }
    for (const entry of fileEntries) {
      await deleteWorkflowAttachment(entry.id).catch(() => undefined);
    }
    throw e;
  }
  if (input.phase === "pdf") {
    // The reservation row already exists — fill in the DocPal ids after the
    // kick (the cron skips it while docpal_process_id is NULL).
    await queryRun(
      db,
      sql`UPDATE receiving_cn_workflows SET docpal_document_id = ${fileEntries[0]!.id},
            docpal_process_id = ${process.id}, docpal_business_key = ${process.business_key ?? null},
            last_update_date = ${now()}
          WHERE id = ${id}`
    );
    return { id };
  }
  await db.transaction(async (tx) => {
    await tx.insert(receivingCnWorkflows).values({
      id,
      phase: input.phase,
      invoiceNo: input.payload?.invoiceNo ?? null,
      supplier: input.payload?.supplier ?? null,
      filename,
      docpalDocumentId: fileEntries[0]!.id,
      docpalProcessId: process.id,
      docpalBusinessKey: process.business_key ?? null,
      batchNo,
      status: "workflow_running",
      payload: input.payload ?? {},
      createdBy: input.actor.username,
      createdDate: at,
      lastUpdateDate: at,
    });
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: id,
      fromState: null,
      toState: "workflow_running",
      actorId: input.actor.id,
      metadata: { phase: input.phase, docpalProcessId: process.id, filename },
      createdDate: at,
    });
  });
  return { id };
}

// --- manual receipt (PDA 手動收貨) ---------------------------------------------
// Spec docs/superpowers/specs/2026-10-27-manual-receiving-pda-design.md: the
// PDA stages the task locally (order numbers + scanned label items) and commits
// it in one call — no DocPal workflow, no upstream sync. The tx writes the same
// _cn world finalizeCnOrder finalizes: order in_hand + arrived stamp, one
// invoice per order number, items at line_qty = received_qty = scanned qty,
// plus the dedicated CN put-away task.

export interface CnManualReceiptItemInput {
  partNo: string;
  qty: number;
  /** Client-resolved parts key (from the label parse); the parts master
   *  overrides both keys when the scan resolves to a master row, and the
   *  backend falls back to its own parts lookup when absent. */
  wclItemNo?: string;
  dateCode?: string;
  lotCode?: string;
  coo?: string;
  cow?: string;
  ctnNo?: string;
  supplierCode?: string;
  /** The task brand (one per task, from the first label's matched template) —
   *  drives the invoice_no/batch_no `[brand]-yyyymmdd-[seq]`; required on at
   *  least one item. */
  brand?: string;
  /** The scanned label text — traceability only (stored in additional_data). */
  raw?: string;
}

export interface CnManualReceiptOrderInput {
  /** The 訂單號 the operator typed — stored as po_no on its items and used to
   *  derive each item's org/sub-inventory. */
  orderNo: string;
  items: CnManualReceiptItemInput[];
}

const MANUAL_ITEM_STRING_FIELDS = [
  "wclItemNo",
  "dateCode",
  "lotCode",
  "coo",
  "cow",
  "ctnNo",
  "supplierCode",
  "brand",
  "raw",
] as const;

/** Validate the manual-receipt commit body; 400 invalid_payload on any deviation. */
export function validateCnManualReceipt(raw: unknown): CnManualReceiptOrderInput[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HTTPException(400, { message: "invalid_payload" });
  }
  const body = (raw as Record<string, unknown>).orders;
  if (!Array.isArray(body) || body.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: orders must be a non-empty array" });
  }
  const seenOrderNos = new Set<string>();
  return body.map((rawOrder, i) => {
    if (typeof rawOrder !== "object" || rawOrder === null || Array.isArray(rawOrder)) {
      throw new HTTPException(400, { message: `invalid_payload: orders[${i}] must be an object` });
    }
    const o = rawOrder as Record<string, unknown>;
    const orderNo = typeof o.orderNo === "string" ? o.orderNo.trim() : "";
    if (!orderNo) throw new HTTPException(400, { message: `invalid_payload: orders[${i}].orderNo must be non-empty` });
    const orderKey = orderNo.toUpperCase().replace(/\s+/g, "");
    if (seenOrderNos.has(orderKey)) {
      throw new HTTPException(400, { message: `invalid_payload: duplicate orderNo ${orderNo}` });
    }
    seenOrderNos.add(orderKey);
    if (!Array.isArray(o.items) || o.items.length === 0) {
      throw new HTTPException(400, { message: `invalid_payload: orders[${i}].items must be a non-empty array` });
    }
    const items = o.items.map((rawItem, j) => {
      if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
        throw new HTTPException(400, { message: `invalid_payload: orders[${i}].items[${j}] must be an object` });
      }
      const r = rawItem as Record<string, unknown>;
      const partNo = typeof r.partNo === "string" ? r.partNo.trim() : "";
      if (!partNo) {
        throw new HTTPException(400, { message: `invalid_payload: orders[${i}].items[${j}].partNo must be non-empty` });
      }
      const qty = typeof r.qty === "number" ? r.qty : Number(r.qty);
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new HTTPException(400, { message: `invalid_payload: orders[${i}].items[${j}].qty must be a positive integer` });
      }
      const item: CnManualReceiptItemInput = { partNo, qty };
      for (const field of MANUAL_ITEM_STRING_FIELDS) {
        const v = r[field];
        if (v === undefined || v === null) continue;
        if (typeof v !== "string") {
          throw new HTTPException(400, { message: `invalid_payload: orders[${i}].items[${j}].${field} must be a string` });
        }
        const trimmed = v.trim();
        if (trimmed !== "") item[field] = trimmed;
      }
      return item;
    });
    return { orderNo, items };
  });
}

/** SQL mirror of normalizePartNo (picking.ts): whitespace collapsed out,
 *  uppercase, TE "AMP(...)"/"TE-AMP(...)" wrapper unwrapped. */
const unwrappedPartCol = (col: SQL) =>
  sql`regexp_replace(upper(regexp_replace(${col}, '\\s', '', 'g')), '^(TE-)?AMP\\((.+)\\)$', '\\2')`;

/** OCR-confusable fold over the normalized key: O/0 → 0, I/L/1 → 1,
 *  S/5 → 5, B/8 → 8. Two-way: letters fold to digits, digits already sit in
 *  the canonical alphabet. Used ONLY as a second-chance match (after the
 *  exact normalized match fails) and only when the folded match is UNIQUE —
 *  a folded key hitting several master rows counts as no match, so an
 *  ambiguous l/1 or O/0 never silently rewrites a part number. */
const CONFUSABLE_FOLD: Record<string, string> = { O: "0", I: "1", L: "1", S: "5", B: "8" };
export function foldPartConfusables(key: string): string {
  return key.replace(/[OILSB]/g, (c) => CONFUSABLE_FOLD[c]!);
}
const foldedPartCol = (col: SQL) => sql`translate(${unwrappedPartCol(col)}, 'OILSB', '01158')`;

/** parts.wcl_item_no for a scanned part no — only on a unique space/case-
 *  insensitive match (either parts column), else NULL (parts.part_no is not
 *  unique; a bare unknown part stays text-only). */
async function resolveWclItemNo(tx: DbOrTx, partNo: string): Promise<string | null> {
  const key = normalizePartNo(partNo);
  const rows = await queryAll<{ wclItemNo: string }>(
    tx,
    sql`SELECT wcl_item_no AS "wclItemNo" FROM parts
        WHERE ${unwrappedPartCol(sql`part_no`)} = ${key} OR ${unwrappedPartCol(sql`wcl_item_no`)} = ${key}
        GROUP BY wcl_item_no`
  );
  return rows.length === 1 ? rows[0].wclItemNo : null;
}

/** The parts-master row for any scanned key — a unique space/case-insensitive
 *  unwrapped match on EITHER parts column, else NULL. Used to backfill the
 *  canonical keys at manual-receipt commit and to derive the excel-upload
 *  numbering brand. */
async function resolvePartByKey(tx: DbOrTx, key: string): Promise<{ partNo: string; wclItemNo: string; brand: string } | null> {
  const k = normalizePartNo(key);
  const rows = await queryAll<{ partNo: string; wclItemNo: string; brand: string }>(
    tx,
    sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo", MAX(brand) AS brand FROM parts
        WHERE ${unwrappedPartCol(sql`part_no`)} = ${k} OR ${unwrappedPartCol(sql`wcl_item_no`)} = ${k}
        GROUP BY part_no, wcl_item_no`
  );
  return rows.length === 1 ? rows[0] : null;
}

/** The parts-master row for a wcl_item_no — only on a unique space/case-
 *  insensitive match, else NULL. A wcl_item_no edit applies the matched
 *  part_no alongside (the admin combobox picks wcl_item_no values). */
async function resolvePartByWclItemNo(tx: DbOrTx, wclItemNo: string): Promise<{ partNo: string; wclItemNo: string; brand: string } | null> {
  const key = normalizePartNo(wclItemNo);
  const rows = await queryAll<{ partNo: string; wclItemNo: string; brand: string }>(
    tx,
    sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo", MAX(brand) AS brand FROM parts
        WHERE ${unwrappedPartCol(sql`wcl_item_no`)} = ${key}
        GROUP BY part_no, wcl_item_no`
  );
  return rows.length === 1 ? rows[0] : null;
}

/** Canonical part keys for one remotely-pulled CN item (remote pull
 *  normalization): upstream OCR data often carries whitespace-only
 *  wcl_item_no mismatches — resolve both keys through the parts master using
 *  the shared normalized matchers (space/case-insensitive, TE
 *  AMP(...)/TE-AMP(...) unwrapped). A unique wcl_item_no match supplies the
 *  canonical wcl_item_no and backfills a blank part_no; a unique either-
 *  column match (wcl blank) fills both. Unmatched keys are trimmed only —
 *  no silent rewriting of genuinely different part numbers. */
export async function resolveCnPulledItemKeys(
  tx: DbOrTx,
  partNo: string | null,
  wclItemNo: string | null
): Promise<{ partNo: string | null; wclItemNo: string | null }> {
  let p = partNo?.trim() || null;
  let w = wclItemNo?.trim() || null;
  if (w) {
    const byWcl = await resolvePartByWclItemNo(tx, w);
    if (byWcl) {
      w = byWcl.wclItemNo;
      if (!p || normalizePartNo(p) === normalizePartNo(byWcl.partNo)) p = byWcl.partNo;
    }
  }
  if (!w && p) {
    const byKey = await resolvePartByKey(tx, p);
    if (byKey) {
      p = byKey.partNo;
      w = byKey.wclItemNo;
    }
  }
  // Second chance (OCR-confusable fold, unique-match only — see
  // foldPartConfusables): try the wcl key first, else the part key on
  // either column.
  if (w) {
    const rows = await queryAll<{ partNo: string; wclItemNo: string }>(
      tx,
      sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo" FROM parts
          WHERE ${foldedPartCol(sql`wcl_item_no`)} = ${foldPartConfusables(normalizePartNo(w))}
          GROUP BY part_no, wcl_item_no`
    );
    if (rows.length === 1) {
      w = rows[0].wclItemNo;
      if (!p || normalizePartNo(p) === normalizePartNo(rows[0].partNo)) p = rows[0].partNo;
    }
  } else if (p) {
    const rows = await queryAll<{ partNo: string; wclItemNo: string }>(
      tx,
      sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo" FROM parts
          WHERE ${foldedPartCol(sql`part_no`)} = ${foldPartConfusables(normalizePartNo(p))}
             OR ${foldedPartCol(sql`wcl_item_no`)} = ${foldPartConfusables(normalizePartNo(p))}
          GROUP BY part_no, wcl_item_no`
    );
    if (rows.length === 1) {
      p = rows[0].partNo;
      w = rows[0].wclItemNo;
    }
  }
  return { partNo: p, wclItemNo: w };
}

/** The parts-master row for one excel-upload item (all three wire modes): a
 *  unique wcl_item_no match wins, else a unique part_no match. part_no AND
 *  wcl_item_no are both non-unique in the upstream-synced parts table — the
 *  GROUP BY (part_no, wcl_item_no) collapses identical duplicate rows and
 *  treats every distinct variant as ambiguous, so an ambiguous or unknown
 *  key returns null and the caller keeps the raw wire values (never fans a
 *  join out, never guesses a master row). */
async function resolveCnUploadItemMaster(
  tx: DbOrTx,
  item: CnUploadItem
): Promise<{ partNo: string; wclItemNo: string; brand?: string } | null> {
  return (
    (item.wclItemNo ? await resolvePartByWclItemNo(tx, item.wclItemNo) : null) ??
    (await resolvePartByKey(tx, item.partNo))
  );
}

export interface CreateCnManualReceiptResult {
  id: string;
  batchNo: string;
  putAwayTaskId: string;
}

/** po_no prefix → the item's stock location (spec: 319/317 → 7/SZSZ1,
 *  329/327 → 14/GZSZ, 339/337 → 5/SHSZ, 349/347 → 12/BJSZ, else 7/STORE1). */
const MANUAL_ORG_SUB_RULES: { prefixes: string[]; orgId: number; subInventoryCode: string }[] = [
  { prefixes: ["319", "317"], orgId: 7, subInventoryCode: "SZSZ1" },
  { prefixes: ["329", "327"], orgId: 14, subInventoryCode: "GZSZ" },
  { prefixes: ["339", "337"], orgId: 5, subInventoryCode: "SHSZ" },
  { prefixes: ["349", "347"], orgId: 12, subInventoryCode: "BJSZ" },
];

/** SH instance override (WAREHOUSE_CODE=sh): every manual-receipt item lands
 *  in 5/SHSH1 regardless of the po_no prefix — the po-prefix table below
 *  carries the CN warehouses' pairs, which mean different org/sub pairs on
 *  the SH org tree. Same env reading as cnNumberPrefix() in this file. */
export function deriveCnManualOrgSub(poNo: string): { orgId: number; subInventoryCode: string } {
  if ((process.env.WAREHOUSE_CODE ?? "").toLowerCase() === "sh") {
    return { orgId: 5, subInventoryCode: "SHSH1" };
  }
  for (const rule of MANUAL_ORG_SUB_RULES) {
    if (rule.prefixes.some((p) => poNo.startsWith(p))) {
      return { orgId: rule.orgId, subInventoryCode: rule.subInventoryCode };
    }
  }
  return { orgId: 7, subInventoryCode: "STORE1" };
}

/** Commit one PDA manual-receiving task: one order + ONE invoice + items +
 *  the CN put-away task + audit + SSE, one tx. The task's single brand (first
 *  scanned item's) drives the invoice number `[brand]-yyyymmdd-[seq]` (seq =
 *  that brand's invoice count for the day + 1); batch_no = invoice_no;
 *  delivery_date = the creation day at 00:00:00 (the format the upstream sync
 *  writes); each order number lands on its items as
 *  po_no and derives their org/sub-inventory. */
export async function createCnManualReceipt(
  db: AppDb,
  input: { orders: CnManualReceiptOrderInput[]; actor: { id: string; username: string } }
): Promise<CreateCnManualReceiptResult> {
  const { orders, actor } = input;
  const brand = orders.flatMap((o) => o.items).find((item) => item.brand)?.brand;
  if (!brand) throw new HTTPException(400, { message: "invalid_payload: an item brand is required" });
  const orderId = newId();
  const invoiceId = newId();
  const taskId = newId();
  const at = now();
  // delivery_date stored as the creation day's UTC-midnight Date — the
  // postgres driver writes a Date's UTC wall-clock into the timestamp column,
  // so this lands as the `YYYY-MM-DD 00:00:00` literal the upstream sync uses
  // (a local-midnight Date would shift the day on non-UTC servers).
  const deliveryDate = new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  const orderOrgId = deriveCnManualOrgSub(orders[0].orderNo).orgId;
  let invoiceNo = "";

  await db.transaction(async (tx) => {
    invoiceNo = await nextCnBrandedNo(tx, brand, at);

    await tx.insert(receivingOrdersCn).values({
      id: orderId,
      batchNo: invoiceNo,
      deliveryDate,
      status: "in_hand",
      arrivedAt: at,
      arrivedBy: actor.id,
      orgId: orderOrgId,
      createdDate: at,
      lastUpdateDate: at,
    });
    await tx.insert(receivingInvoicesCn).values({
      id: invoiceId,
      receivingOrderId: orderId,
      invoiceNo,
      deliveryDate,
      totalQty: orders.reduce((s, o) => s + o.items.reduce((si, it) => si + it.qty, 0), 0),
      orgId: orderOrgId,
      createdDate: at,
      lastUpdateDate: at,
    });
    for (const order of orders) {
      const pair = deriveCnManualOrgSub(order.orderNo);
      for (const item of order.items) {
        // The parts master is authoritative once matched (same rule as
        // commitAdHocPutAway): the client-side single-brand derivation
        // (<brand>/<mpn>) is wrong for brands whose wcl key has a different
        // shape (TE-AMP(<pn>)) — overwrite both keys from the master so the
        // item joins stock lots keyed by the canonical forms.
        const master =
          (await resolvePartByKey(tx, item.partNo)) ??
          (item.wclItemNo ? await resolvePartByKey(tx, item.wclItemNo) : null);
        await tx.insert(receivingInvoiceItemsCn).values({
          id: newId(),
          receivingInvoiceId: invoiceId,
          partNo: master?.partNo ?? item.partNo,
          wclItemNo: master?.wclItemNo ?? item.wclItemNo ?? null,
          poNo: order.orderNo,
          lineQty: item.qty,
          receivedQty: item.qty,
          ctnNo: item.ctnNo ?? null,
          dateCode: item.dateCode ?? null,
          lotCode: item.lotCode ?? null,
          coo: item.coo ?? null,
          cow: item.cow ?? null,
          orgId: pair.orgId,
          subInventoryCode: pair.subInventoryCode,
          additionalData: {
            source: "manual",
            ...(item.raw ? { raw: item.raw } : {}),
            ...(item.supplierCode ? { supplierCode: item.supplierCode } : {}),
            scannedBy: actor.username,
          },
          createdDate: at,
          lastUpdateDate: at,
        });
      }
    }
    const derived = await cnOrderPair(tx, orderId);
    // Same pair rule as finalizeCnOrder: uniform item pair wins, else the
    // order's org with a NULL sub-inventory.
    await tx.insert(putAwayTasksCn).values({
      id: taskId,
      receivingOrderCnId: orderId,
      orgId: derived.orgId ?? orderOrgId,
      subInventoryCode: derived.subInventoryCode,
      status: "pending",
      createdDate: at,
      lastUpdateDate: at,
    });
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order_cn",
      entityId: orderId,
      fromState: null,
      toState: "in_hand",
      actorId: actor.id,
      metadata: { source: "manual", orderNos: orders.map((o) => o.orderNo) },
      createdDate: at,
    });
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "put_away_task_cn",
      entityId: taskId,
      fromState: null,
      toState: "pending",
      actorId: actor.id,
      metadata: { receivingOrderCnId: orderId },
      createdDate: at,
    });
    await emitEvent(tx, {
      type: "receiving_cn.completed",
      topics: ["/admin/receiving-cn", "/put-away-tasks"],
      data: { receivingOrderCnId: orderId, batchNo: invoiceNo, source: "manual" },
    });
  });
  return { id: orderId, batchNo: invoiceNo, putAwayTaskId: taskId };
}

// --- excel upload, decoded locally (spec
// docs/superpowers/specs/2026-11-08-receiving-cn-excel-local-upload-design.md) --
// The admin browser decodes the customer receiving Excel and posts the verified
// payload here; we write the SAME pending world the upstream sync writes for a
// pdf workflow — order `pending` + one invoice + items (line_qty = sheet qty,
// received_qty 0) — then the existing admin confirm → PDA 收貨掃描 → finalize
// chain runs unchanged. One tx for all files in the upload (all-or-nothing);
// each file also gets a `receiving_cn_workflows` tracking row (status
// completed, docpal ids NULL — the status cron only polls workflow_running
// rows with a process id, so it ignores these) so the admin list keeps
// showing supplier + the sheet 編號 via its batch_no join.

/** One excel-upload file entry. Default (confirmation / TE sheets): one
 *  pending order + one invoice, the confirm → PDA scan → finalize chain runs
 *  afterwards. `mode: "manifest"` (truck 車單, spec 2026-11-17): ONE order
 *  carrying every invoice, created already arrived (`in_hand`) with the CN
 *  put-away task in the same tx — no scan step. */
export type CnExcelFileInput =
  | { filename: string; mode?: undefined; brand?: string; payload: CnUploadPayload }
  | { filename: string; mode: "manifest"; payload: CnManifestPayload }
  | { filename: string; mode: "packlist"; brand?: string; payload: CnManifestPayload };

/** Insert one KOA packlist file's order + N invoices + items into tx — the
 *  multi-invoice twin of insertCnManifestOrderTx (spec
 *  docs/superpowers/specs/2026-11-24-receiving-cn-koa-packlist-upload-design.md):
 *  each Packlist group becomes one invoice row on the SAME order. `direct:
 *  false` (default — receivingCn.directPutAway off) keeps the pending twin:
 *  the order stays `pending` with received_qty 0 and no put-away task — the
 *  admin confirm → PDA scan → finalize chain runs afterwards (the scan is
 *  order-centric, so N invoices need no scan changes). `direct: true`
 *  (owner decision 2026-12-15: the switch covers ALL uploads, packlist is no
 *  longer exempt) takes the manifest semantics: the order lands in_hand +
 *  arrived with received_qty = line_qty everywhere and the CN put-away task
 *  rides the same tx — no scan step. Order number = branded namespace either
 *  way, brand from the admin entry or the first item's parts-master brand
 *  (same rule as the TE excel path). */
async function insertCnPacklistOrderTx(
  tx: DbOrTx,
  file: { filename: string; brand?: string; payload: CnManifestPayload },
  actor: { id: string; username: string },
  direct: boolean
): Promise<{ orderId: string; batchNo: string }> {
  const at = now();
  const payload = file.payload;
  let brand = file.brand;
  if (!brand) {
    const first = payload.invoices[0]!.items[0]!;
    const master = await resolveCnUploadItemMaster(tx, first);
    brand = (master?.brand ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!brand) {
      throw new HTTPException(400, {
        message: `invalid_payload: brand — first item ${first.partNo} has no unique parts-master brand; set the brand explicitly`,
      });
    }
  }
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(payload.receivedDate ?? "");
  const deliveryDate = dm
    ? new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])))
    : new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  const batchNo = await nextCnBrandedNo(tx, brand, at);
  const orderId = newId();
  const orderOrgId = deriveCnManualOrgSub(payload.invoices[0]!.items[0]!.poNo!).orgId;
  await tx.insert(receivingOrdersCn).values({
    id: orderId,
    batchNo,
    deliveryDate,
    status: direct ? "in_hand" : "pending",
    // direct put-away: the packlist is the verification (manifest semantics)
    // — stamp the arrival right away (same shape as the manifest path).
    ...(direct ? { arrivedAt: at, arrivedBy: actor.id } : {}),
    orgId: orderOrgId,
    createdDate: at,
    lastUpdateDate: at,
  });
  for (const inv of payload.invoices) {
    const invoiceId = newId();
    await tx.insert(receivingInvoicesCn).values({
      id: invoiceId,
      receivingOrderId: orderId,
      invoiceNo: inv.invoiceNo,
      deliveryDate,
      totalQty: inv.items.reduce((s, i) => s + i.qty, 0),
      totalCtn: inv.totalCtn ?? null,
      orgId: deriveCnManualOrgSub(inv.items[0]!.poNo!).orgId,
      createdDate: at,
      lastUpdateDate: at,
    });
    for (const item of inv.items) {
      const master = await resolveCnUploadItemMaster(tx, item);
      const pair = deriveCnManualOrgSub(item.poNo!);
      await tx.insert(receivingInvoiceItemsCn).values({
        id: newId(),
        receivingInvoiceId: invoiceId,
        partNo: master?.partNo ?? (item.partNo || item.wclItemNo || ""),
        wclItemNo: master?.wclItemNo ?? item.wclItemNo ?? null,
        poNo: item.poNo,
        poLine: String(item.index ?? 0),
        lineQty: item.qty,
        // direct: received as-declared (the packlist is the verification);
        // pending: the PDA scan fills these.
        receivedQty: direct ? item.qty : 0,
        dateCode: item.dateCode ?? null,
        ctnNo: item.ctnNo ?? null,
        additionalData: {
          source: "excel-packlist",
          filename: file.filename,
          invoiceNo: inv.invoiceNo,
        },
        orgId: pair.orgId,
        subInventoryCode: pair.subInventoryCode,
        createdDate: at,
        lastUpdateDate: at,
      });
    }
  }
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "receiving_order_cn",
    entityId: orderId,
    fromState: null,
    toState: direct ? "in_hand" : "pending",
    actorId: actor.id,
    metadata: {
      source: "excel-packlist",
      filename: file.filename,
      invoiceNos: payload.invoices.map((i) => i.invoiceNo),
      ...(direct ? { directPutAway: true } : {}),
    },
    createdDate: at,
  });
  if (direct) {
    // Manifest semantics: the CN put-away task rides the same tx, with the
    // same pair rule as the scan finalize / manual receipt (uniform item
    // pair wins, else the order's org with a NULL sub-inventory).
    const derived = await cnOrderPair(tx, orderId);
    const taskId = newId();
    await tx.insert(putAwayTasksCn).values({
      id: taskId,
      receivingOrderCnId: orderId,
      orgId: derived.orgId ?? orderOrgId,
      subInventoryCode: derived.subInventoryCode,
      status: "pending",
      createdDate: at,
      lastUpdateDate: at,
    });
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "put_away_task_cn",
      entityId: taskId,
      fromState: null,
      toState: "pending",
      actorId: actor.id,
      metadata: { receivingOrderCnId: orderId },
      createdDate: at,
    });
  }
  return { orderId, batchNo };
}

/** Insert one file's order + invoice + items into tx — the pending twin of
 *  createCnManualReceipt (shares its numbering/org-derivation helpers).
 *  `direct: true` (flow config receivingCn.directPutAway, owner decision
 *  2026-12-14) switches the file to the manifest semantics
 *  (insertCnManifestOrderTx): the order lands in_hand + arrived and every
 *  item is received as-declared (received_qty = line_qty) with the CN
 *  put-away task in the same tx — the admin confirm → PDA scan chain is
 *  skipped. The admin verify screen only sends verified rows, so there is
 *  no per-row gate to honor. */
async function insertCnExcelOrderTx(
  tx: DbOrTx,
  file: { filename: string; brand?: string; payload: CnUploadPayload },
  actor: { id: string; username: string },
  direct: boolean
): Promise<{ orderId: string; batchNo: string }> {
  const at = now();
  const payload = file.payload;
  // Numbering brand: admin override, else the first item's parts-master brand
  // (uploads are single-brand by convention — spec 2026-11-08). Sanitized so
  // the `[brand]-yyyymmdd-seq` regex in nextCnBrandedNo keeps matching.
  let brand = file.brand;
  if (!brand) {
    const first = await resolveCnUploadItemMaster(tx, payload.items[0]);
    brand = (first?.brand ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!brand) {
      throw new HTTPException(400, {
        message: `invalid_payload: brand — first item ${payload.items[0].partNo} has no unique parts-master brand; set the brand explicitly`,
      });
    }
  }
  // Group items by 訂單號 (wire `poNo`) — the same order→po_no shape the manual
  // receipt commits. Empty groups are impossible (validateCnPayload requires
  // non-empty poNo per item).
  const groups = new Map<string, CnUploadItem[]>();
  for (const item of payload.items) {
    const list = groups.get(item.poNo!);
    if (list) list.push(item);
    else groups.set(item.poNo!, [item]);
  }
  const orderNos = [...groups.keys()];
  // Sheet 收貨日期 → UTC-midnight Date (the `YYYY-MM-DD 00:00:00` literal the
  // sync writes); missing/invalid falls back to the creation day, like manual.
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(payload.receivedDate ?? "");
  const deliveryDate = dm
    ? new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])))
    : new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  const batchNo = await nextCnBrandedNo(tx, brand, at);
  const orderId = newId();
  const invoiceId = newId();
  const orderOrgId = deriveCnManualOrgSub(orderNos[0]).orgId;
  await tx.insert(receivingOrdersCn).values({
    id: orderId,
    batchNo,
    deliveryDate,
    status: direct ? "in_hand" : "pending",
    // direct put-away: the sheet is the verification (manifest semantics) —
    // stamp the arrival right away (same shape as the manifest/manual paths).
    ...(direct ? { arrivedAt: at, arrivedBy: actor.id } : {}),
    orgId: orderOrgId,
    createdDate: at,
    lastUpdateDate: at,
  });
  await tx.insert(receivingInvoicesCn).values({
    id: invoiceId,
    receivingOrderId: orderId,
    invoiceNo: batchNo,
    deliveryDate,
    totalQty: payload.items.reduce((s, i) => s + i.qty, 0),
    // shortcut: total_ctn left NULL — the merge-aware carton sum exists only
    // client-side before submit; fill it if a consumer needs the count.
    orgId: orderOrgId,
    createdDate: at,
    lastUpdateDate: at,
  });
  for (const [orderNo, items] of groups) {
    const pair = deriveCnManualOrgSub(orderNo);
    for (const item of items) {
      const master = await resolveCnUploadItemMaster(tx, item);
      await tx.insert(receivingInvoiceItemsCn).values({
        id: newId(),
        receivingInvoiceId: invoiceId,
        partNo: master?.partNo ?? (item.partNo || item.wclItemNo || ""),
        wclItemNo: master?.wclItemNo ?? item.wclItemNo ?? null,
        poNo: orderNo,
        poLine: String(item.index ?? 0),
        lineQty: item.qty,
        receivedQty: direct ? item.qty : 0,
        dateCode: item.dateCode ?? null,
        ctnNo: item.ctnNo ?? null,
        // shortcut: 发货項/箱数/重量/辦事處/備註 are not item columns — they
        // live on the tracking row's payload jsonb.
        additionalData: {
          source: "excel",
          filename: file.filename,
          ...(payload.invoiceNo ? { invoiceNo: payload.invoiceNo } : {}),
        },
        orgId: pair.orgId,
        subInventoryCode: pair.subInventoryCode,
        createdDate: at,
        lastUpdateDate: at,
      });
    }
  }
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "receiving_order_cn",
    entityId: orderId,
    fromState: null,
    toState: direct ? "in_hand" : "pending",
    actorId: actor.id,
    metadata: { source: "excel", filename: file.filename, orderNos, ...(direct ? { directPutAway: true } : {}) },
    createdDate: at,
  });
  if (direct) {
    // Manifest semantics: the CN put-away task rides the same tx, with the
    // same pair rule as the scan finalize / manual receipt (uniform item
    // pair wins, else the order's org with a NULL sub-inventory).
    const derived = await cnOrderPair(tx, orderId);
    const taskId = newId();
    await tx.insert(putAwayTasksCn).values({
      id: taskId,
      receivingOrderCnId: orderId,
      orgId: derived.orgId ?? orderOrgId,
      subInventoryCode: derived.subInventoryCode,
      status: "pending",
      createdDate: at,
      lastUpdateDate: at,
    });
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "put_away_task_cn",
      entityId: taskId,
      fromState: null,
      toState: "pending",
      actorId: actor.id,
      metadata: { receivingOrderCnId: orderId },
      createdDate: at,
    });
  }
  return { orderId, batchNo };
}

/** Insert one manifest file's order + N invoices + items + the CN put-away
 *  task into tx — the in_hand twin of createCnManualReceipt: the supplier's
 *  truck manifest is the verification, so every line is received as-declared
 *  (received_qty = line_qty, scan columns untouched) and the order lands
 *  arrived with its put-away task already pending. Order number =
 *  `[WH]-[truckRef](-seq)`; each invoice row keeps its real INVOICE NO. */
async function insertCnManifestOrderTx(
  tx: DbOrTx,
  file: { filename: string; payload: CnManifestPayload },
  actor: { id: string; username: string }
): Promise<{ orderId: string; batchNo: string }> {
  const at = now();
  const payload = file.payload;
  // Sheet Date : → UTC-midnight Date (the `YYYY-MM-DD 00:00:00` literal the
  // sync writes); missing/invalid falls back to the creation day, like excel.
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(payload.receivedDate ?? "");
  const deliveryDate = dm
    ? new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])))
    : new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  const batchNo = await nextCnTruckNo(tx, payload.receiptNo ?? "");
  const orderId = newId();
  const orderOrgId = deriveCnManualOrgSub(payload.invoices[0]!.items[0]!.poNo!).orgId;
  await tx.insert(receivingOrdersCn).values({
    id: orderId,
    batchNo,
    deliveryDate,
    status: "in_hand",
    arrivedAt: at,
    arrivedBy: actor.id,
    orgId: orderOrgId,
    createdDate: at,
    lastUpdateDate: at,
  });
  for (const inv of payload.invoices) {
    const invoiceId = newId();
    await tx.insert(receivingInvoicesCn).values({
      id: invoiceId,
      receivingOrderId: orderId,
      invoiceNo: inv.invoiceNo,
      deliveryDate,
      totalQty: inv.items.reduce((s, i) => s + i.qty, 0),
      totalCtn: inv.totalCtn ?? null,
      orgId: deriveCnManualOrgSub(inv.items[0]!.poNo!).orgId,
      createdDate: at,
      lastUpdateDate: at,
    });
    for (const item of inv.items) {
      // The parts master is authoritative once matched (same rule as the
      // excel path) so the item joins stock lots keyed by the canonical forms.
      const master = await resolveCnUploadItemMaster(tx, item);
      const pair = deriveCnManualOrgSub(item.poNo!);
      await tx.insert(receivingInvoiceItemsCn).values({
        id: newId(),
        receivingInvoiceId: invoiceId,
        partNo: master?.partNo ?? (item.partNo || item.wclItemNo || ""),
        wclItemNo: master?.wclItemNo ?? item.wclItemNo ?? null,
        poNo: item.poNo,
        poLine: String(item.index ?? 0),
        lineQty: item.qty,
        receivedQty: item.qty,
        dateCode: item.dateCode ?? null,
        ctnNo: item.ctnNo ?? null,
        // 发货項/箱数/重量/辦事處/備註 are not item columns — they live on the
        // tracking row's payload jsonb.
        additionalData: {
          source: "excel-manifest",
          filename: file.filename,
          invoiceNo: inv.invoiceNo,
        },
        orgId: pair.orgId,
        subInventoryCode: pair.subInventoryCode,
        createdDate: at,
        lastUpdateDate: at,
      });
    }
  }
  const derived = await cnOrderPair(tx, orderId);
  // Same pair rule as the scan finalize / manual receipt: uniform item pair
  // wins, else the order's org with a NULL sub-inventory.
  const taskId = newId();
  await tx.insert(putAwayTasksCn).values({
    id: taskId,
    receivingOrderCnId: orderId,
    orgId: derived.orgId ?? orderOrgId,
    subInventoryCode: derived.subInventoryCode,
    status: "pending",
    createdDate: at,
    lastUpdateDate: at,
  });
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "receiving_order_cn",
    entityId: orderId,
    fromState: null,
    toState: "in_hand",
    actorId: actor.id,
    metadata: { source: "excel-manifest", filename: file.filename, invoiceNos: payload.invoices.map((i) => i.invoiceNo) },
    createdDate: at,
  });
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: "put_away_task_cn",
    entityId: taskId,
    fromState: null,
    toState: "pending",
    actorId: actor.id,
    metadata: { receivingOrderCnId: orderId },
    createdDate: at,
  });
  return { orderId, batchNo };
}

/** Commit one local excel upload: all files in one tx (orders + tracking rows
 *  + audit + SSE). 400s come from the route-side validators. */
export async function createCnExcelUploads(
  db: AppDb,
  input: { files: CnExcelFileInput[]; actor: { id: string; username: string } }
): Promise<{ orders: { id: string; batchNo: string }[] }> {
  const { files, actor } = input;
  const out: { orders: { id: string; batchNo: string }[] } = { orders: [] };
  // Direct put-away switch (flow config receivingCn.directPutAway, owner
  // decisions 2026-12-14 + 2026-12-15): mode-less excel files AND packlist
  // files skip the confirm → PDA scan chain like a manifest (all uploads put
  // away directly — the packlist exemption contradicted the switch's intent).
  // Manifest files are already direct.
  const anyDirect = files.some((f) => f.mode === undefined && receivingCnDirectPutAway());
  await db.transaction(async (tx) => {
    const at = now();
    for (const file of files) {
      const { orderId, batchNo } =
        file.mode === "manifest"
          ? await insertCnManifestOrderTx(tx, file, actor)
          : file.mode === "packlist"
            ? await insertCnPacklistOrderTx(tx, file, actor, receivingCnDirectPutAway())
            : await insertCnExcelOrderTx(tx, file, actor, receivingCnDirectPutAway());
      out.orders.push({ id: orderId, batchNo });
      const wfId = newId();
      await tx.insert(receivingCnWorkflows).values({
        id: wfId,
        phase: "excel",
        invoiceNo: file.mode ? null : (file.payload.invoiceNo ?? null),
        supplier: file.payload.supplier ?? null,
        filename: file.filename,
        batchNo,
        status: "completed",
        payload: file.payload,
        createdBy: actor.username,
        createdDate: at,
        lastUpdateDate: at,
      });
      // Same shape as finalizeCnOrder's workflow log, so the order's audit
      // trail shows the upload.
      await tx.insert(transactionLogs).values({
        id: newId(),
        entityType: "receiving_cn_workflow",
        entityId: wfId,
        fromState: null,
        toState: "completed",
        actorId: actor.id,
        metadata: {
          receivingOrderCnId: orderId,
          source: file.mode ? (file.mode === "manifest" ? "excel-manifest" : "excel-packlist") : "excel",
          filename: file.filename,
        },
        createdDate: at,
      });
    }
    // A manifest file (or a direct-put-away excel file) creates its put-away
    // task in the same tx — the PDA put-away list reloads on /put-away-tasks,
    // so the topic rides along.
    const anyManifest = files.some((f) => f.mode === "manifest");
    await emitEvent(tx, {
      type: "receiving_cn.updated",
      topics: ["/admin/receiving-cn", ...(anyManifest || anyDirect ? ["/put-away-tasks" as const] : [])],
      data: { source: "excel", batchNos: out.orders.map((o) => o.batchNo) },
    });
  });
  return out;
}

// --- reads -------------------------------------------------------------------


export type CnWorkflowRow = typeof receivingCnWorkflows.$inferSelect;

export interface ListCnWorkflowsResult {
  rows: CnWorkflowRow[];
  total: number;
}

/** Tracking list, newest first; ?status filter (single or repeated). */
export async function listCnWorkflows(
  db: AppDb,
  { status, page = 1, pageSize = 20 }: { status?: string[]; page?: number; pageSize?: number }
): Promise<ListCnWorkflowsResult> {
  const statuses = status?.map((s) => s.trim()).filter(Boolean) ?? [];
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safePageSize = Number.isInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, 200) : 20;
  const rows = await queryAll<CnWorkflowRow & { totalCount: number }>(
    db,
    sql`SELECT id, phase, invoice_no AS "invoiceNo", supplier, filename,
               docpal_document_id AS "docpalDocumentId", docpal_process_id AS "docpalProcessId",
               docpal_business_key AS "docpalBusinessKey", batch_no AS "batchNo", status, payload, error,
               created_by AS "createdBy", created_date AS "createdDate", last_update_date AS "lastUpdateDate",
               COUNT(*) OVER()::int AS "totalCount"
        FROM receiving_cn_workflows
        WHERE TRUE
        ${statuses.length ? sql`AND status IN (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)})` : sql``}
        ORDER BY created_date DESC, id
        LIMIT ${safePageSize} OFFSET ${(safePage - 1) * safePageSize}`
  );
  return {
    rows: rows.map(({ totalCount: _t, ...row }) => row),
    total: rows[0]?.totalCount ?? 0,
  };
}

/** One tracking row (detail incl. payload items); 404 receiving_cn_workflow_not_found. */
export async function getCnWorkflow(db: AppDb, id: string): Promise<CnWorkflowRow> {
  const row = await queryGet<CnWorkflowRow>(
    db,
    sql`SELECT id, phase, invoice_no AS "invoiceNo", supplier, filename,
               docpal_document_id AS "docpalDocumentId", docpal_process_id AS "docpalProcessId",
               docpal_business_key AS "docpalBusinessKey", batch_no AS "batchNo", status, payload, error,
               created_by AS "createdBy", created_date AS "createdDate", last_update_date AS "lastUpdateDate"
        FROM receiving_cn_workflows WHERE id = ${id}`
  );
  if (!row) throw new HTTPException(404, { message: "receiving_cn_workflow_not_found" });
  return row;
}

// --- order-centric reads (admin list) -----------------------------------------

export interface CnOrderListRow {
  kind: "order";
  batchNo: string;
  invoiceNo: string | null;
  supplier: string | null;
  status: string;
  /** Date-only YYYY-MM-DD (delivery_date holds a UTC wall-clock timestamp;
   *  selects render ::date::text so clients never shift days). */
  deliveryDate: string | null;
  arrivedAt: Date | null;
  arrivedBy: string | null;
  /** users.display_name of arrivedBy (NULL when unset/unknown). */
  arrivedByName: string | null;
  putAwayStatus: string | null;
  docpalBusinessKey: string | null;
  /** true = the latest workflow for this batch is parked in `verify` — the
   *  order was pulled/created but the admin has not confirmed it yet
   *  (確認收貨 on the detail page flips the workflow to completed). */
  verifyPending: boolean;
  createdDate: Date;
}

export interface CnPendingOrderRow {
  kind: "pending";
  /** receiving_cn_workflows id — the remove-failed-upload action targets it. */
  id: string;
  /** NULL until DocPal returns data (invoice_no/batch_no unstamped) — the
   *  list shows `filename` as the placeholder identity (2026-12-08). */
  batchNo: string | null;
  invoiceNo: string | null;
  supplier: string | null;
  filename: string | null;
  status: string;
  error: string | null;
  docpalBusinessKey: string | null;
  createdDate: Date;
}

export interface ListCnOrdersResult {
  rows: CnOrderListRow[];
  total: number;
  pending: CnPendingOrderRow[];
}

/**
 * The admin CN list, order-centric: `rows` pages receiving_orders_cn newest
 * first (matched workflow joined on the generated batch_no, legacy fallback
 * on invoice_no; put-away task status alongside). `pending` lists running
 * uploads whose order hasn't synced yet (any workflow status — DocPal
 * currently never reports terminal states), newest first, not paged.
 * `search` (trimmed) ILIKE-filters BOTH sections across batch_no / the
 * matched workflow's invoice_no / supplier; `total` reflects the filter.
 */
export async function listCnOrders(
  db: AppDb,
  { page = 1, pageSize = 20, search, status }: { page?: number; pageSize?: number; search?: string; status?: string[] } = {}
): Promise<ListCnOrdersResult> {
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safePageSize = Number.isInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, 200) : 20;
  const term = search?.trim();
  const like = term ? `%${term}%` : null;
  // Any-of order-status filter (repeated ?status= params). Only applies to
  // the synced order rows.
  const statuses = status?.map((s) => s.trim()).filter(Boolean) ?? [];
  // Upload placeholders have no order status — they are *in-flight* work and
  // follow the active view. Show them when the filter is empty OR overlaps
  // the in-flight status set (pending/scanning/in_hand); hide them only when
  // the filter is entirely terminal/completed (e.g. completed-only [clear]).
  const IN_FLIGHT_CN_STATUSES = new Set(["pending", "scanning", "in_hand"]);
  const pendingVisible =
    statuses.length === 0 || statuses.some((s) => IN_FLIGHT_CN_STATUSES.has(s));
  const rows = await queryAll<CnOrderListRow & { totalCount: number }>(
    db,
    sql`SELECT ro.batch_no AS "batchNo",
               wf.invoice_no AS "invoiceNo", wf.supplier, ro.status,
               ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate", ro.arrived_at AS "arrivedAt", ro.arrived_by AS "arrivedBy",
               ua.display_name AS "arrivedByName",
               t.status AS "putAwayStatus", wf.docpal_business_key AS "docpalBusinessKey",
               ro.created_date AS "createdDate",
               COUNT(*) OVER()::int AS "totalCount"
        FROM receiving_orders_cn ro
        LEFT JOIN put_away_tasks_cn t ON t.receiving_order_cn_id = ro.id
        LEFT JOIN users ua ON ua.id = ro.arrived_by
        LEFT JOIN LATERAL (
          SELECT invoice_no, supplier, docpal_business_key, status = 'verify' AS "verifyPending"
          FROM receiving_cn_workflows
          WHERE batch_no = ro.batch_no
             OR (batch_no IS NULL AND invoice_no = ro.batch_no)
          ORDER BY created_date DESC LIMIT 1
        ) wf ON true
        WHERE TRUE
        ${like ? sql`AND (ro.batch_no ILIKE ${like}
                    OR wf.invoice_no ILIKE ${like}
                    OR wf.supplier ILIKE ${like})` : sql``}
        ${statuses.length ? sql`AND ro.status IN (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)})` : sql``}
        ORDER BY ro.created_date DESC, ro.id
        LIMIT ${safePageSize} OFFSET ${(safePage - 1) * safePageSize}`
  );
  const pending = pendingVisible
    ? await queryAll<Omit<CnPendingOrderRow, "kind" | "status"> & { status: string }>(
        db,
        sql`SELECT wf.id,
               COALESCE(batch_no, invoice_no) AS "batchNo",
               invoice_no AS "invoiceNo", supplier, filename, status, error,
               docpal_business_key AS "docpalBusinessKey", created_date AS "createdDate"
        FROM receiving_cn_workflows wf
        -- Fresh uploads have neither batch_no nor invoice_no yet (DocPal
        -- hasn't returned data) — they must STILL list as pending
        -- placeholders (2026-12-08), identified by filename.
        WHERE NOT EXISTS (
            SELECT 1 FROM receiving_orders_cn ro
            WHERE ro.batch_no = COALESCE(wf.batch_no, wf.invoice_no)
          )
          ${like ? sql`AND (wf.batch_no ILIKE ${like}
                      OR wf.invoice_no ILIKE ${like}
                      OR wf.filename ILIKE ${like}
                      OR wf.supplier ILIKE ${like})` : sql``}
        ORDER BY created_date DESC, id`
      )
    : [];
  return {
    rows: rows.map(({ totalCount: _t, ...row }) => ({ ...row, kind: "order" as const })),
    total: rows[0]?.totalCount ?? 0,
    // UI-facing status: uploads in flight show as "processing" (DocPal
    // currently never reports terminal states anyway); anything else passes
    // through verbatim.
    pending: pending.map((row) => ({
      ...row,
      kind: "pending" as const,
      status: row.status === "workflow_running" ? "processing" : row.status,
    })),
  };
}

export interface CnOrderDetailItem {
  id: string;
  receivingInvoiceId: string;
  invoiceNo: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  putAwayQty: number;
  ctnNo: string | null;
  packingListNum: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  orgId: number;
  subInventoryCode: string | null;
  /** PDA receiving-scan outcome (null = unresolved): ok | warning | error. */
  scanStatus: string | null;
  /** Physically scanned qty (NULL until scanned). */
  scanQty: number | null;
  /** qty_mismatch | short_ship | over_ship | wrong_part | expired | other … */
  scanReason: string | null;
  scanNote: string | null;
  /** users.id of the last scanner (join users for the display name). */
  scannedBy: string | null;
  /** On-hand stock this order's CN put-away created for the item, summed per
   *  shelf/box (from the PUT_AWAY ledger rows carrying the CN item id in
   *  metadata). Empty until put-away completes. */
  putAwayLocations: { shelfCode: string | null; boxId: string | null; qty: number }[];
  /** Advisory shelf: the admin override (additional_data.suggestedShelf) when
   *  set, else the computed suggestion (same helper as the CN task detail). */
  suggestedShelf: string | null;
  additionalData: Record<string, unknown> | null;
  orderData: Record<string, unknown> | null;
}

export interface CnOrderDetail {
  order: {
    id: string;
    batchNo: string;
    status: string;
    /** Date-only YYYY-MM-DD (see CnOrderListRow). */
    deliveryDate: string | null;
    arrivedAt: Date | null;
    arrivedBy: string | null;
    /** users.display_name of arrivedBy (NULL when unset/unknown). */
    arrivedByName: string | null;
    /** Display names of every user who scanned this order's items (distinct,
     *  comma-joined; NULL until the PDA scan step writes scanned_by). The
     *  admin detail/Excel export use it as the 收貨人 line. */
    scannedByNames: string | null;
    orgId: number;
    dateCode: string | null;
    createdDate: Date;
  };
  invoices: { id: string; invoiceNo: string; totalQty: number | null; totalCtn: number | null; /** Date-only YYYY-MM-DD. */ deliveryDate: string | null }[];
  items: CnOrderDetailItem[];
  putAway: { id: string; status: string } | null;
  /** The matched upload workflow (newest batch_no match, legacy invoice_no
   *  fallback). The _cn tables don't carry the sheet's header fields — the
   *  Excel export falls back to these. */
  workflow: {
    supplier: string | null;
    receivedOffice: string | null;
    receiptNo: string | null;
    invoiceNo: string | null;
    receivedDate: string | null;
  } | null;
}

/** One CN order by batch_no with its invoices/items/put-away task; a
 *  pending-only workflow (no synced order) 404s — the UI shows the list chip. */
export async function getCnOrderDetail(db: AppDb, batchNo: string): Promise<CnOrderDetail> {
  const order = await queryGet<CnOrderDetail["order"]>(
    db,
    sql`SELECT ro.id, ro.batch_no AS "batchNo", ro.status, ${businessDateText(sql`ro.delivery_date`)} AS "deliveryDate",
               ro.arrived_at AS "arrivedAt", ro.arrived_by AS "arrivedBy",
               ua.display_name AS "arrivedByName",
               (SELECT string_agg(DISTINCT u.display_name, ', ') FROM receiving_invoice_items_cn rii2
                 JOIN receiving_invoices_cn ri2 ON ri2.id = rii2.receiving_invoice_id
                 JOIN users u ON u.id = rii2.scanned_by
                 WHERE ri2.receiving_order_id = ro.id) AS "scannedByNames",
               ro.org_id AS "orgId", ro.date_code AS "dateCode", ro.created_date AS "createdDate"
        FROM receiving_orders_cn ro
        LEFT JOIN users ua ON ua.id = ro.arrived_by
        WHERE ro.batch_no = ${batchNo}
        ORDER BY ro.created_date DESC LIMIT 1`
  );
  if (!order) throw new HTTPException(404, { message: "receiving_cn_order_not_found" });
  const invoices = await queryAll<CnOrderDetail["invoices"][number]>(
    db,
    sql`SELECT id, invoice_no AS "invoiceNo", total_qty AS "totalQty", total_ctn AS "totalCtn",
               ${businessDateText(sql`delivery_date`)} AS "deliveryDate"
        FROM receiving_invoices_cn
        WHERE receiving_order_id = ${order.id}
        ORDER BY invoice_no, id`
  );
  const rawItems = await queryAll<Omit<CnOrderDetailItem, "putAwayLocations" | "suggestedShelf"> & { itemOrgId: number | null; itemSubInventoryCode: string | null }>(
    db,
    sql`SELECT rii.id, rii.receiving_invoice_id AS "receivingInvoiceId", ri.invoice_no AS "invoiceNo",
               rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo", rii.po_no AS "poNo", rii.po_line AS "poLine",
               rii.line_qty AS "lineQty", rii.received_qty AS "receivedQty", rii.put_away_qty AS "putAwayQty",
               rii.ctn_no AS "ctnNo", rii.packing_list_num AS "packingListNum",
               rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
               rii.coo, rii.cow, rii.org_id AS "orgId", rii.sub_inventory_code AS "subInventoryCode",
               rii.scan_status AS "scanStatus", rii.scan_qty AS "scanQty",
               rii.scan_reason AS "scanReason", rii.scan_note AS "scanNote",
               rii.scanned_by AS "scannedBy",
               rii.additional_data AS "additionalData", rii.order_data AS "orderData",
               rii.org_id AS "itemOrgId", rii.sub_inventory_code AS "itemSubInventoryCode"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${order.id}
        ORDER BY ri.invoice_no, rii.po_no, rii.po_line, rii.id`
  );
  const suggestions =
    putAwayConfig().suggestShelf !== "off"
      ? await computeItemShelfSuggestions(db, rawItems)
      : new Map<string, { shelfCode: string | null }>();
  const items: CnOrderDetailItem[] = rawItems.map((it) => {
    const override = it.additionalData?.suggestedShelf;
    const { itemOrgId: _o, itemSubInventoryCode: _si, ...row } = it;
    return {
      ...row,
      putAwayLocations: [],
      suggestedShelf:
        typeof override === "string" && override.trim() !== "" ? override : (suggestions.get(it.partNo)?.shelfCode ?? null),
    };
  });
  // Per-item put-away locations from this order's CN ledger rows (the CN item
  // id rides in metadata.receivingInvoiceItemCnId — see completeCnPutAwayTx).
  const locations = await queryAll<{ itemId: string; shelfCode: string | null; boxId: string | null; qty: number }>(
    db,
    sql`SELECT it.metadata->>'receivingInvoiceItemCnId' AS "itemId",
               it.shelf_code AS "shelfCode", it.box_id AS "boxId", SUM(it.qty_delta)::int AS qty
        FROM inventory_transactions it
        WHERE it.reference_type = 'receiving_order_cn' AND it.reference_id = ${order.id}
          AND it.qty_type = 'on_hand' AND it.qty_delta > 0
          AND it.metadata->>'receivingInvoiceItemCnId' IS NOT NULL
        GROUP BY 1, 2, 3`
  );
  const byItem = new Map<string, { shelfCode: string | null; boxId: string | null; qty: number }[]>();
  for (const loc of locations) {
    const list = byItem.get(loc.itemId) ?? [];
    list.push({ shelfCode: loc.shelfCode, boxId: loc.boxId, qty: loc.qty });
    byItem.set(loc.itemId, list);
  }
  for (const it of items) it.putAwayLocations = byItem.get(it.id) ?? [];
  const putAway = await queryGet<{ id: string; status: string }>(
    db,
    sql`SELECT id, status FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${order.id}`
  );
  // Header-field fallback source: the matched upload workflow's payload
  // carries the verified 收貨辦事處/供應商/發票號碼/收貨日期 the _cn tables lack.
  const wf = await queryGet<{ supplier: string | null; payload: Record<string, unknown> | null }>(
    db,
    sql`SELECT supplier, payload FROM receiving_cn_workflows
        WHERE batch_no = ${order.batchNo} OR (batch_no IS NULL AND invoice_no = ${order.batchNo})
        ORDER BY created_date DESC LIMIT 1`
  );
  const payloadStr = (key: string): string | null => {
    const v = wf?.payload?.[key];
    return typeof v === "string" && v.trim() !== "" ? v : null;
  };
  return {
    order,
    invoices,
    items,
    putAway: putAway ?? null,
    workflow: wf
      ? {
          supplier: wf.supplier,
          receivedOffice: payloadStr("receivedOffice"),
          receiptNo: payloadStr("receiptNo"),
          invoiceNo: payloadStr("invoiceNo"),
          receivedDate: payloadStr("receivedDate"),
        }
      : null,
  };
}

/** Re-derive every item's org/sub-inventory from its po_no prefix rules
 *  (deriveCnManualOrgSub). Items whose derived pair is missing from org_info
 *  are skipped (kept on the upstream pair) so a master-data gap never breaks
 *  the detail page. */
async function rederiveCnItemOrgSubTx(tx: AppDb, orderId: string, at: Date): Promise<void> {
  const items = await queryAll<{ id: string; poNo: string | null }>(
    tx,
    sql`SELECT rii.id, rii.po_no AS "poNo"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId} AND rii.po_no IS NOT NULL AND rii.po_no <> ''`
  );
  for (const item of items) {
    const pair = deriveCnManualOrgSub(item.poNo!);
    const known = await queryGet<{ n: number }>(
      tx,
      sql`SELECT COUNT(*)::int AS n FROM org_info
          WHERE org_id = ${pair.orgId} AND secondary_inventory_name = ${pair.subInventoryCode}`
    );
    if (!known?.n) continue;
    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items_cn
          SET org_id = ${pair.orgId}, sub_inventory_code = ${pair.subInventoryCode}, last_update_date = ${at}
          WHERE id = ${item.id}
            AND (org_id IS DISTINCT FROM ${pair.orgId} OR sub_inventory_code IS DISTINCT FROM ${pair.subInventoryCode})`
    );
  }
}

/**
 * Pending-order cleanup, run when the admin opens the order detail: the pdf
 * workflow never finalizes, so the synced order sits at `pending` until the
 * admin confirms it. Opening the detail normalizes the record — item
 * org/sub-inventory from the po_no prefix rules, and the arrival stamp
 * (arrived_at / arrived_by, filled only when NULL). No-op for non-pending
 * orders. Never throws on unknown batch_no — and never blocks on a row lock
 * held by the upstream sync (lock_timeout → silently skipped, retried next
 * open).
 */
export async function prepareCnOrderDetail(db: AppDb, batchNo: string, actorId: string | null): Promise<void> {
  const order = await queryGet<{ id: string; status: string }>(
    db,
    sql`SELECT id, status FROM receiving_orders_cn WHERE batch_no = ${batchNo} ORDER BY created_date DESC LIMIT 1`
  );
  if (!order || order.status !== "pending") return;
  const at = now();
  try {
    await db.transaction(async (tx) => {
      // The upstream sync's CN upsert (INSERT ... ON CONFLICT DO UPDATE) holds
      // row locks on these tables while it runs — every few minutes, for as
      // long as a batch takes. This prepare is best-effort normalization, so
      // fail fast on a lock wait (code 55P03) instead of stalling the admin
      // detail GET until the client times out; the next open retries.
      await queryRun(tx, sql`SET LOCAL lock_timeout = '2s'`);
      await rederiveCnItemOrgSubTx(tx, order.id, at);
      // Skip the no-op rewrite once the arrival stamp exists — otherwise every
      // detail open takes a row lock on the order and races the sync.
      await queryRun(
        tx,
        sql`UPDATE receiving_orders_cn
            SET arrived_at = COALESCE(arrived_at, ${at}),
                arrived_by = COALESCE(arrived_by, ${actorId}),
                last_update_date = ${at}
            WHERE id = ${order.id} AND arrived_at IS NULL`
      );
    });
  } catch (err) {
    // drizzle rethrows as DrizzleQueryError — the SQLSTATE lives on .cause.
    const code = (err as { code?: string }).code ?? (err as { cause?: { code?: string } }).cause?.code;
    if (code === "55P03") return;
    throw err;
  }
}

/**
 * Admin confirm of a pending CN order (spec phase 2 + the CN receiving scan
 * plan): the pdf path no longer receives here — the order moves to `scanning`
 * (+ arrived stamp) and waits for the PDA receiving-scan step, which fills
 * received_qty and creates the put-away task on finalize. Re-runs the po_no
 * cleanup, audit row + receiving_cn.scan_started SSE. 404
 * receiving_cn_order_not_found; 409 order_not_pending unless pending.
 */
export async function confirmCnOrder(
  db: AppDb,
  batchNo: string,
  actor: { id: string; username: string }
): Promise<{ id: string; batchNo: string; putAwayTaskId: string | null }> {
  const order = await queryGet<{ id: string; status: string; orgId: number; dateCode: string | null }>(
    db,
    sql`SELECT id, status, org_id AS "orgId", date_code AS "dateCode" FROM receiving_orders_cn
        WHERE batch_no = ${batchNo} ORDER BY created_date DESC LIMIT 1`
  );
  if (!order) throw new HTTPException(404, { message: "receiving_cn_order_not_found" });
  if (order.status !== "pending") throw new HTTPException(409, { message: "order_not_pending" });
  await db.transaction(async (tx) => {
    const at = now();
    await rederiveCnItemOrgSubTx(tx, order.id, at);
    await startCnReceivingScanTx(tx, order, actor.id, at, { source: "admin_confirm" });
    // Flip any parked `verify` workflow for this batch to completed (the
    // post-pull admin-verify gate): the admin confirmed the pulled order on
    // the detail page.
    await tx
      .update(receivingCnWorkflows)
      .set({ status: "completed", error: null, lastUpdateDate: at })
      .where(
        sql`status = 'verify' AND COALESCE(batch_no, invoice_no) = ${batchNo}`
      );
    await emitEvent(tx, {
      type: "receiving_cn.scan_started",
      topics: ["/admin/receiving-cn", "/receiving-cn-scan-tasks"],
      data: { receivingOrderCnId: order.id, batchNo, source: "admin_confirm" },
    });
  });
  // CN GIT confirm (owner decision 2026-12-23): fire-and-forget AFTER the tx
  // — a DocPal failure is recorded on a failed receiving_cn_workflows row and
  // never blocks the admin confirm.
  void kickCnGitConfirm(db, {
    batchNo,
    actorId: actor.id,
    actorUsername: actor.username,
    trigger: "admin_confirm",
  });

  return { id: order.id, batchNo, putAwayTaskId: null };
}

/**
 * Admin "Reset order" (spec 2026-11-07-admin-order-reset-design.md): return a
 * CN order to its initial state so the flow can be re-tested. Every invoice
 * item's scan columns go back to unresolved (same shape as the per-item
 * scan_reset) and received_qty / picked_qty / put_away_qty are zeroed; the
 * order's scan events and its CN put-away task are deleted; the order goes
 * back to `pending` with the arrival stamps cleared. 404
 * receiving_cn_order_not_found; 409 order_already_clear when the order is
 * `clear` — its stock is already in inventory_lots, out of scope for a reset
 * (the put-away task can only be pending at reset time).
 */
export async function resetCnOrder(
  db: AppDb,
  batchNo: string,
  actor: { id: string; username: string }
): Promise<{ id: string; batchNo: string; previousStatus: string }> {
  const located = await queryGet<{ id: string }>(
    db,
    sql`SELECT id FROM receiving_orders_cn
        WHERE batch_no = ${batchNo} ORDER BY created_date DESC LIMIT 1`
  );
  if (!located) throw new HTTPException(404, { message: "receiving_cn_order_not_found" });
  let previousStatus = "";
  await db.transaction(async (tx) => {
    const order = await lockCnOrderRow(tx, located.id);
    if (!order) throw new HTTPException(404, { message: "receiving_cn_order_not_found" });
    if (order.status === "clear") throw new HTTPException(409, { message: "order_already_clear" });
    previousStatus = order.status;
    const at = now();
    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items_cn rii
          SET scan_status = NULL,
              scan_qty = NULL,
              scan_reason = NULL,
              scan_note = NULL,
              flag_qty = NULL,
              scanned_by = NULL,
              scanned_at = NULL,
              reported_mismatch = false,
              mismatch_reason = NULL,
              mismatch_qty = NULL,
              wrong_part_no = NULL,
              mismatch_note = NULL,
              mismatch_text = NULL,
              received_qty = 0,
              picked_qty = 0,
              put_away_qty = 0,
              last_update_date = ${at}
          FROM receiving_invoices_cn ri
          WHERE rii.receiving_invoice_id = ri.id AND ri.receiving_order_id = ${order.id}`
    );
    await queryRun(
      tx,
      sql`UPDATE receiving_cn_scan_events
          SET removed_at = ${at}, removed_by = ${actor.id}, last_update_date = ${at}
          WHERE order_id = ${order.id} AND removed_at IS NULL`
    );
    await queryRun(tx, sql`DELETE FROM put_away_tasks_cn WHERE receiving_order_cn_id = ${order.id}`);
    await queryRun(
      tx,
      sql`UPDATE receiving_orders_cn
          SET status = 'pending', arrived_at = NULL, arrived_by = NULL, last_update_date = ${at}
          WHERE id = ${order.id}`
    );
    const revision = await bumpCnScanRevision(tx, order.id, at);
    // CN GIT confirm: the reset withdraws the confirmed data — cancel any
    // active git_confirm workflow for this batch so a later re-finalize
    // re-kicks instead of being deduped away (owner decision 2026-12-23).
    await cancelActiveCnGitConfirmsTx(tx, batchNo, actor.id, at);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order_cn",
      entityId: order.id,
      fromState: previousStatus,
      toState: "pending",
      actorId: actor.id,
      metadata: { reset: true, scanRevision: revision },
      createdDate: at,
    });
    await emitEvent(tx, {
      type: "receiving_cn.updated",
      topics: ["/admin/receiving-cn", "/receiving-cn-scan-tasks", "/put-away-tasks"],
      data: { receivingOrderCnId: order.id, batchNo, reset: true, revision, actorId: actor.id },
    });
  });
  return { id: located.id, batchNo, previousStatus };
}

// --- order audit logs -----------------------------------------------------------------

/** Reuse the standard log row/params/page shapes (src/db/receiving.ts). */
import type { TransactionLogRow, OrderLogsParams, OrderLogsPage } from "./receiving.js";

const CN_LOG_SORTS: Record<string, SQL> = {
  createdDate: sql`tl.created_date`,
  actorName: sql`u.display_name`,
  toState: sql`tl.to_state`,
};

/** CN mirror of receiving.ts's logsQueryParts: `scope` scopes to one order,
 *  `q` adds the ILIKE predicate, sort whitelist createdDate/actorName/toState. */
function cnLogsQueryParts(params: OrderLogsParams | undefined, scope: SQL) {
  const q = params?.q?.trim();
  const like = `%${(q ?? "").replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const where = q
    ? sql`(${scope}) AND (u.display_name ILIKE ${like} OR tl.from_state ILIKE ${like} OR tl.to_state ILIKE ${like} OR tl.entity_type ILIKE ${like} OR tl.metadata::text ILIKE ${like})`
    : scope;
  const col = CN_LOG_SORTS[params?.sort ?? ""] ?? CN_LOG_SORTS.createdDate;
  const dir = params?.dir === "asc" ? sql`ASC` : sql`DESC`;
  return { where, orderBy: sql`ORDER BY ${col} ${dir} NULLS LAST, tl.id ${dir}` };
}

/**
 * Audit trail for one CN receiving order, mirroring listReceivingOrderLogs:
 * order-level rows (receiving_order_cn), the order's invoice-item rows
 * (receiving_invoice_item_cn — item edits etc., carrying the item's part no
 * as `partNo`), and the order-referencing task/workflow rows (finalize writes
 * put_away_task_cn + receiving_cn_workflow rows with the order id in their
 * metadata). Newest first by default; with `params.page` set returns
 * `{rows, total}`, otherwise the full array. 404 when the order is absent.
 */
export async function listCnOrderLogs(
  db: AppDb,
  batchNo: string,
  params?: OrderLogsParams
): Promise<TransactionLogRow[] | OrderLogsPage> {
  const order = await queryGet<{ id: string }>(
    db,
    sql`SELECT id FROM receiving_orders_cn WHERE batch_no = ${batchNo} ORDER BY created_date DESC LIMIT 1`
  );
  if (!order) throw new HTTPException(404, { message: "receiving_cn_order_not_found" });
  const { where, orderBy } = cnLogsQueryParts(
    params,
    sql`(tl.entity_type = 'receiving_order_cn' AND tl.entity_id = ${order.id})
        OR (tl.entity_type = 'receiving_invoice_item_cn' AND tl.entity_id IN (
              SELECT rii.id FROM receiving_invoice_items_cn rii
              JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
              WHERE ri.receiving_order_id = ${order.id}))
        OR (tl.entity_type = 'put_away_task_cn' AND tl.metadata->>'receivingOrderCnId' = ${order.id})
        OR (tl.entity_type = 'receiving_cn_workflow' AND tl.metadata->>'receivingOrderCnId' = ${order.id})`
  );
  const from = sql`FROM transaction_logs tl
        LEFT JOIN users u ON u.id = tl.actor_id
        LEFT JOIN receiving_invoice_items_cn rii
          ON tl.entity_type = 'receiving_invoice_item_cn' AND rii.id = tl.entity_id
        WHERE ${where}`;
  const select = sql`SELECT tl.id, tl.entity_type AS "entityType", tl.entity_id AS "entityId",
               tl.from_state AS "fromState", tl.to_state AS "toState",
               tl.actor_id AS "actorId", u.display_name AS "actorName",
               rii.part_no AS "partNo",
               tl.metadata, tl.created_date AS "createdDate"`;
  if (params?.page !== undefined) {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 50));
    const [rows, count] = await Promise.all([
      queryAll<TransactionLogRow & { partNo: string | null }>(
        db,
        sql`${select} ${from} ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`
      ),
      queryGet<{ total: number }>(db, sql`SELECT COUNT(*)::int AS total ${from}`),
    ]);
    return { rows, total: count?.total ?? 0 };
  }
  return queryAll<TransactionLogRow & { partNo: string | null }>(db, sql`${select} ${from} ${orderBy}`);
}

// --- admin item edit ----------------------------------------------------------------

/** Editable fields on a CN receiving invoice item (camelCase → column) —
 *  mirrors the standard flow's RECEIVING_ITEM_FIELDS
 *  (src/db/adminedits.ts). */
const CN_ITEM_FIELDS = {
  partNo: "part_no",
  wclItemNo: "wcl_item_no",
  poNo: "po_no",
  dateCode: "date_code",
  lotCode: "lot_code",
  coo: "coo",
  cow: "cow",
  ctnNo: "ctn_no",
  packingListNum: "packing_list_num",
} as const;

export type CnItemField = keyof typeof CN_ITEM_FIELDS;

export interface CnItemRow {
  id: string;
  receivingInvoiceId: string;
  invoiceNo: string | null;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  lineQty: number | null;
  receivedQty: number;
  putAwayQty: number;
  ctnNo: string | null;
  packingListNum: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  orgId: number;
  subInventoryCode: string | null;
}

const CN_ITEM_SELECT = sql`SELECT rii.id, rii.receiving_invoice_id AS "receivingInvoiceId", ri.invoice_no AS "invoiceNo",
               rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo", rii.po_no AS "poNo", rii.line_qty AS "lineQty",
               rii.received_qty AS "receivedQty", rii.put_away_qty AS "putAwayQty",
               rii.ctn_no AS "ctnNo", rii.packing_list_num AS "packingListNum",
               rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
               rii.coo, rii.cow, rii.org_id AS "orgId", rii.sub_inventory_code AS "subInventoryCode"
        FROM receiving_invoice_items_cn rii
        LEFT JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id`;

/** Set (or clear with null) editable fields on one CN receiving invoice item.
 *  One tx; one transaction_logs audit row per actually-changed field
 *  (to_state "admin_edit", metadata field/from/to — same pattern as the
 *  standard updateReceivingItemFields). `subInventory` validates the value
 *  against the item's org pair in org_info (the composite FK target);
 *  null/"" clears the nullable column. `suggestedShelf` read-modify-writes
 *  the override inside additional_data (null/"" clears the key back to the
 *  computed suggestion); free-text, advisory only. A `wclItemNo` change wins
 *  over `partNo`: a unique parts-master match supplies the canonical
 *  wcl_item_no and applies its part_no; a bare `partNo` change re-resolves
 *  wcl_item_no (NULL when ambiguous). Returns the updated row. */
export async function updateCnReceivingItemFields(
  db: AppDb,
  input: {
    itemId: string;
    fields: Partial<Record<CnItemField, string | null>>;
    actorId: string | null;
    /** Positive integer; received_qty follows while it is still 0. */
    lineQty?: number;
    subInventory?: string | null;
    suggestedShelf?: string | null;
  }
): Promise<CnItemRow> {
  const keys = (Object.keys(CN_ITEM_FIELDS) as CnItemField[]).filter((k) => k in input.fields);
  const hasSubInventory = input.subInventory !== undefined;
  const hasSuggestedShelf = input.suggestedShelf !== undefined;
  const hasLineQty = input.lineQty !== undefined;
  if (keys.length === 0 && !hasSubInventory && !hasSuggestedShelf && !hasLineQty)
    throw new HTTPException(400, { message: "no_fields" });

  await db.transaction(async (tx) => {
    const parent = await queryGet<{ orderId: string }>(
      tx,
      sql`SELECT ri.receiving_order_id AS "orderId"
          FROM receiving_invoice_items_cn rii
          JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
          WHERE rii.id = ${input.itemId}`
    );
    if (!parent) throw new HTTPException(404, { message: "receiving_cn_item_not_found" });
    const order = await lockCnOrderRow(tx, parent.orderId);
    if (!order) throw new HTTPException(404, { message: "receiving_cn_order_not_found" });
    const structural =
      hasLineQty || keys.some((key) => key === "partNo" || key === "wclItemNo" || key === "poNo");
    if (order.status === "scanning" && structural) {
      throw new HTTPException(409, { message: "order_scanning_edit_locked" });
    }

    const existing = await queryGet<
      Record<string, string | null> & {
        partNo: string;
        wclItemNo: string | null;
        orgId: number;
        lineQty: number | null;
        receivedQty: number;
        additionalData: Record<string, unknown> | null;
      }
    >(
      tx,
      sql`SELECT part_no AS "partNo", wcl_item_no AS "wclItemNo", org_id AS "orgId",
                 po_no AS "poNo", line_qty AS "lineQty", received_qty AS "receivedQty",
                 date_code AS "dateCode", lot_code AS "lotCode", coo, cow, ctn_no AS "ctnNo",
                 packing_list_num AS "packingListNum",
                 sub_inventory_code AS "subInventoryCode", additional_data AS "additionalData"
          FROM receiving_invoice_items_cn WHERE id = ${input.itemId}`
    );
    if (!existing) throw new HTTPException(404, { message: "receiving_cn_item_not_found" });
    if (input.subInventory !== null && input.subInventory !== undefined) {
      const pair = await queryGet<{ n: number }>(
        tx,
        sql`SELECT COUNT(*)::int AS n FROM org_info
            WHERE org_id = ${existing.orgId} AND secondary_inventory_name = ${input.subInventory}`
      );
      if (!pair?.n) throw new HTTPException(400, { message: "invalid_sub_inventory" });
    }
    const itemMeta: Record<string, unknown> = { partNo: existing.partNo };
    if (existing.wclItemNo) itemMeta.wclItemNo = existing.wclItemNo;

    const wclChange = "wclItemNo" in input.fields ? input.fields.wclItemNo : undefined;
    const partNoChange = "partNo" in input.fields ? input.fields.partNo : undefined;
    const matchedPart = wclChange ? await resolvePartByWclItemNo(tx, wclChange) : null;
    const resolvedWcl =
      wclChange === undefined && partNoChange ? await resolveWclItemNo(tx, partNoChange) : undefined;
    const directKeys = keys.filter((k) => k !== "wclItemNo" && !(k === "partNo" && wclChange !== undefined));
    const at = now();
    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items_cn SET ${sql.join(
        [
          ...directKeys.map((k) => sql`${sql.raw(CN_ITEM_FIELDS[k])} = ${input.fields[k] ?? null}`),
          ...(wclChange !== undefined ? [sql`wcl_item_no = ${matchedPart?.wclItemNo ?? wclChange}`] : []),
          ...(matchedPart ? [sql`part_no = ${matchedPart.partNo}`] : []),
          ...(wclChange === undefined && partNoChange !== undefined
            ? [sql`wcl_item_no = ${resolvedWcl ?? null}`]
            : []),
          ...(hasLineQty
            ? [
                sql`line_qty = ${input.lineQty!}`,
                sql`received_qty = CASE WHEN received_qty = 0 THEN ${input.lineQty!} ELSE received_qty END`,
              ]
            : []),
          ...(hasSubInventory ? [sql`sub_inventory_code = ${input.subInventory ?? null}`] : []),
          ...(hasSuggestedShelf
            ? input.suggestedShelf === null
              ? [sql`additional_data = additional_data - 'suggestedShelf'`]
              : [sql`additional_data = jsonb_set(COALESCE(additional_data, '{}'::jsonb), '{suggestedShelf}', to_jsonb(${input.suggestedShelf}::text))`]
            : []),
        ],
        sql`, `
      )}, last_update_date = ${at} WHERE id = ${input.itemId}`
    );
    const existingOverride = existing.additionalData?.suggestedShelf;
    const auditEntries: { field: string; from: string | null; to: string | null }[] = directKeys.map((k) => ({
      field: CN_ITEM_FIELDS[k],
      from: existing[k],
      to: input.fields[k] ?? null,
    }));
    if (wclChange !== undefined) {
      auditEntries.push({
        field: "wcl_item_no",
        from: existing.wclItemNo,
        to: matchedPart?.wclItemNo ?? wclChange,
      });
      if (matchedPart) auditEntries.push({ field: "part_no", from: existing.partNo, to: matchedPart.partNo });
    } else if (partNoChange !== undefined) {
      auditEntries.push({ field: "wcl_item_no", from: existing.wclItemNo, to: resolvedWcl ?? null });
    }
    if (hasLineQty) {
      auditEntries.push({
        field: "line_qty",
        from: existing.lineQty === null ? null : String(existing.lineQty),
        to: String(input.lineQty!),
      });
    }
    if (hasSubInventory) {
      auditEntries.push({ field: "sub_inventory_code", from: existing.subInventoryCode, to: input.subInventory ?? null });
    }
    if (hasSuggestedShelf) {
      auditEntries.push({
        field: "suggested_shelf",
        from: typeof existingOverride === "string" ? existingOverride : null,
        to: input.suggestedShelf ?? null,
      });
    }
    for (const entry of auditEntries) {
      if (entry.from === entry.to) continue;
      await tx.insert(transactionLogs).values({
        id: newId(),
        entityType: "receiving_invoice_item_cn",
        entityId: input.itemId,
        fromState: null,
        toState: "admin_edit",
        actorId: input.actorId,
        metadata: { ...itemMeta, field: entry.field, from: entry.from, to: entry.to },
        createdDate: at,
      });
    }
    if (order.status === "scanning") {
      const revision = await bumpCnScanRevision(tx, order.id, at);
      await emitEvent(tx, {
        type: "receiving_cn.updated",
        topics: ["/admin/receiving-cn", "/receiving-cn-scan-tasks"],
        data: { receivingOrderCnId: order.id, revision, actorId: input.actorId, itemId: input.itemId },
      });
    }
  });
  const row = await queryGet<CnItemRow>(db, sql`${CN_ITEM_SELECT} WHERE rii.id = ${input.itemId}`);
  return row!;
}

// --- finalize (cron) ----------------------------------------------------------

/** The CN order's item-derived uniform stock-location pair (orderPair mirror
 *  over the _cn tables): the single DISTINCT item pair, NULL when mixed.
 *  Shared with the CN receiving-scan finalize (put-away task insert). */
export async function cnOrderPair(
  tx: DbOrTx,
  orderCnId: string
): Promise<{ orgId: number | null; subInventoryCode: string | null }> {
  const rows = await queryAll<{ orgId: number | null; subInventoryCode: string | null }>(
    tx,
    sql`SELECT DISTINCT rii.org_id AS "orgId", rii.sub_inventory_code AS "subInventoryCode"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderCnId}`
  );
  if (rows.length === 1) return rows[0];
  return { orgId: null, subInventoryCode: null };
}

/** The scan-start moment shared by the workflow finalize (cron) and the admin
 *  confirm: stamp the order `scanning` + arrived with the audit row — NO
 *  received_qty fill and NO put-away task; the PDA receiving-scan step
 *  (src/db/receivingCnScan.ts) produces those on finalize. `orderLogMetadata`
 *  rides on the order's log row. */
async function startCnReceivingScanTx(
  tx: AppDb,
  order: { id: string; status: string; orgId: number; dateCode: string | null },
  actorId: string | null,
  at: Date,
  orderLogMetadata: Record<string, unknown>
): Promise<void> {
  const changed = await queryGet<{ id: string }>(
    tx,
    sql`UPDATE receiving_orders_cn
        SET status = 'scanning', arrived_at = COALESCE(arrived_at, ${at}),
            arrived_by = COALESCE(${actorId}, arrived_by), last_update_date = ${at}
        WHERE id = ${order.id} AND status <> 'scanning'
        RETURNING id`
  );
  if (changed) {
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order_cn",
      entityId: order.id,
      fromState: order.status,
      toState: "scanning",
      actorId,
      metadata: orderLogMetadata,
      createdDate: at,
    });
  }
}

/**
 * Workflow-terminal completion (spec + the CN receiving scan plan): the
 * upstream sync has written the CN order stamped with the workflow's batch_no
 * — if not there yet, return false so the cron retries on the next poll.
 * Workflows predating the batch_no column (NULL) fall back to the legacy
 * invoice_no match. One tx: order → scanning (+arrived stamp), audit logs,
 * workflow → completed, SSE. The PDA receiving-scan step takes it from there.
 * Idempotency guard (direct put-away switch, owner decision 2026-12-14): an
 * order already past pending (in_hand via the manifest / directPutAway excel
 * upload, clear, scanning) is NOT flipped to scanning — the workflow just
 * completes, so received_qty / the existing put-away task stay untouched.
 */
export async function finalizeCnOrder(db: AppDb, workflowRow: CnWorkflowRow, actorId: string | null): Promise<boolean> {
  const matchKey = workflowRow.batchNo ?? workflowRow.invoiceNo;
  if (!matchKey) return false;
  const order = await queryGet<{ id: string; status: string; orgId: number; dateCode: string | null }>(
    db,
    sql`SELECT id, status, org_id AS "orgId", date_code AS "dateCode" FROM receiving_orders_cn
        WHERE batch_no = ${matchKey}
        ORDER BY created_date DESC LIMIT 1`
  );
  if (!order) return false;

  await db.transaction(async (tx) => {
    const at = now();
    if (order.status === "pending") {
      await startCnReceivingScanTx(tx, order, actorId, at, { workflowId: workflowRow.id });
    }
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: workflowRow.id,
      fromState: workflowRow.status,
      toState: "completed",
      actorId,
      metadata: { receivingOrderCnId: order.id },
      createdDate: at,
    });
    await tx
      .update(receivingCnWorkflows)
      .set({ status: "completed", error: null, lastUpdateDate: at })
      .where(sql`id = ${workflowRow.id}`);
    await emitEvent(tx, {
      type: "receiving_cn.scan_started",
      topics: ["/admin/receiving-cn", "/receiving-cn-scan-tasks"],
      data: { workflowId: workflowRow.id, receivingOrderCnId: order.id },
    });
  });
  return true;
}

/** Workflow-terminal failure/cancellation (cron): stamp status + error, audit
 *  log, SSE so the admin tracking list reloads. */
export async function markCnWorkflowTerminal(
  db: AppDb,
  input: { id: string; status: "failed" | "cancelled"; error: string | null; actorId: string | null }
): Promise<void> {
  const at = now();
  await db.transaction(async (tx) => {
    await tx
      .update(receivingCnWorkflows)
      .set({ status: input.status, error: input.error, lastUpdateDate: at })
      .where(sql`id = ${input.id}`);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: input.id,
      fromState: "workflow_running",
      toState: input.status,
      actorId: input.actorId,
      metadata: input.error ? { error: input.error } : {},
      createdDate: at,
    });
    await emitEvent(tx, {
      type: `receiving_cn.${input.status}`,
      topics: ["/admin/receiving-cn"],
      data: { workflowId: input.id, error: input.error },
    });
  });
}

/** The CN order for a completed workflow has been pulled/created locally —
 *  park the workflow in `verify` instead of finalizing: an admin reviews/edits
 *  the order on the detail page (part_no / wcl_item_no / …) and presses the
 *  existing 確認收貨 button (confirmCnOrder), which flips the workflow to
 *  completed. Audit log + SSE so the tracking list reloads. */
export async function markCnWorkflowVerify(db: AppDb, workflowId: string): Promise<void> {
  const at = now();
  await db.transaction(async (tx) => {
    await tx
      .update(receivingCnWorkflows)
      .set({ status: "verify", error: null, lastUpdateDate: at })
      .where(sql`id = ${workflowId} AND status = 'workflow_running'`);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: workflowId,
      fromState: "workflow_running",
      toState: "verify",
      actorId: null,
      metadata: {},
      createdDate: at,
    });
    await emitEvent(tx, {
      type: "receiving_cn.verify",
      topics: ["/admin/receiving-cn"],
      data: { workflowId },
    });
  });
}

/** True when the CN order matched by batch_no is already in_hand WITH its
 *  put-away task — the direct put-away path (truck-manifest upload or the
 *  receivingCn.directPutAway excel switch, owner decision 2026-12-14) has
 *  already done all the receiving work. The status cron treats such an order
 *  as terminal: the workflow completes instead of parking in verify (no
 *  double task — idx_put_away_tasks_cn_order is UNIQUE — and no scan-state
 *  flip / received_qty reset). */
export async function cnOrderDirectlyPutAway(db: AppDb, batchNo: string): Promise<boolean> {
  const row = await queryGet<{ status: string; task: string | null }>(
    db,
    sql`SELECT ro.status, t.id AS task FROM receiving_orders_cn ro
        LEFT JOIN put_away_tasks_cn t ON t.receiving_order_cn_id = ro.id
        WHERE ro.batch_no = ${batchNo}
        ORDER BY ro.created_date DESC LIMIT 1`
  );
  return row?.status === "in_hand" && Boolean(row?.task);
}

/** Cron path: a completed workflow's CN order is already directly put away —
 *  complete the workflow WITHOUT parking it in verify and WITHOUT touching
 *  the order (no scan-start flip, no received_qty change, no double task).
 *  Audit log + SSE so the tracking list reloads. */
export async function completeCnWorkflowForDirectOrder(db: AppDb, workflowRow: CnWorkflowRow): Promise<void> {
  const at = now();
  await db.transaction(async (tx) => {
    await tx
      .update(receivingCnWorkflows)
      .set({ status: "completed", error: null, lastUpdateDate: at })
      .where(sql`id = ${workflowRow.id} AND status = 'workflow_running'`);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: workflowRow.id,
      fromState: workflowRow.status,
      toState: "completed",
      actorId: null,
      metadata: { directPutAway: true },
      createdDate: at,
    });
    await emitEvent(tx, {
      type: "receiving_cn.completed",
      topics: ["/admin/receiving-cn"],
      data: { workflowId: workflowRow.id, directPutAway: true },
    });
  });
}

/** Cron path for a git_confirm workflow reaching terminal-completed: just
 *  complete the tracking row — NO verify/finalize/remote-pull machinery (the
 *  GIT confirm is a notification to DocPal, not an upload awaiting a synced
 *  order). Audit log + SSE so the tracking list reloads. */
export async function completeCnGitConfirmWorkflow(db: AppDb, workflowRow: CnWorkflowRow): Promise<void> {
  const at = now();
  await db.transaction(async (tx) => {
    await tx
      .update(receivingCnWorkflows)
      .set({ status: "completed", error: null, lastUpdateDate: at })
      .where(sql`id = ${workflowRow.id} AND status = 'workflow_running'`);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: workflowRow.id,
      fromState: workflowRow.status,
      toState: "completed",
      actorId: null,
      metadata: { gitConfirm: true },
      createdDate: at,
    });
    await emitEvent(tx, {
      type: "receiving_cn.completed",
      topics: ["/admin/receiving-cn"],
      data: { workflowId: workflowRow.id, gitConfirm: true },
    });
  });
}

/**
 * Remove a terminal failed/cancelled upload's tracking row (admin list
 * "Remove" action): the workflow is dead — no order ever arrived — so the row
 * only clutters the list. 404 receiving_cn_workflow_not_found; 409
 * workflow_not_removable unless the status is failed/cancelled (running,
 * verify and completed rows are never deletable). The transaction_logs audit
 * row survives the delete and keeps the batch/invoice/error context.
 */
export async function deleteCnWorkflow(
  db: AppDb,
  workflowId: string,
  actor: { id: string; username: string }
): Promise<{ id: string }> {
  await db.transaction(async (tx) => {
    const wf = await queryGet<{ id: string; status: string; batchNo: string | null; invoiceNo: string | null; error: string | null }>(
      tx,
      sql`SELECT id, status, batch_no AS "batchNo", invoice_no AS "invoiceNo", error
          FROM receiving_cn_workflows WHERE id = ${workflowId}`
    );
    if (!wf) throw new HTTPException(404, { message: "receiving_cn_workflow_not_found" });
    if (wf.status !== "failed" && wf.status !== "cancelled") {
      throw new HTTPException(409, { message: "workflow_not_removable" });
    }
    await queryRun(tx, sql`DELETE FROM receiving_cn_workflows WHERE id = ${workflowId}`);
    const at = now();
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: workflowId,
      fromState: wf.status,
      toState: "deleted",
      actorId: actor.id,
      metadata: { batchNo: wf.batchNo, invoiceNo: wf.invoiceNo, error: wf.error },
      createdDate: at,
    });
    await emitEvent(tx, {
      type: "receiving_cn.updated",
      topics: ["/admin/receiving-cn"],
      data: { workflowId, deleted: true, actorId: actor.id },
    });
  });
  return { id: workflowId };
}
