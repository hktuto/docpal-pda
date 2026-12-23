// CN GIT confirm (owner decision 2026-12-23, feature spec in the task brief):
// when a CN order finishes receiving (PDA receiving-scan finalize OR the admin
// 確認收貨 confirm), the backend kicks a dedicated DocPal workflow so the user
// can hand-verify the batch — sending the batch data (excel_result_data) plus
// a freshly rendered 收貨確認及付款通知書 .xlsx (file_list_info).
//
// Rules:
// - DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID unset = feature silently OFF (one debug
//   log line; no kick, no error record).
// - DocPal failures never block the receiving confirm/finalize: the failure
//   lands on a receiving_cn_workflows tracking row (status failed, error text)
//   and is logged only.
// - batch_no = the order's existing CN 編號 (receiving_orders_cn.batch_no);
//   org_id = the order's own org_id; the creator triple = the actor.
// - Idempotent: an order with an ACTIVE (workflow_running) git_confirm row is
//   never kicked again. Resetting the order cancels its active git_confirm
//   rows so a re-finalize re-kicks.
// - Tracking rides the existing receiving_cn_workflows table with a new
//   phase value 'git_confirm' (columns fit; no migration). The status cron
//   polls these rows too — the git_confirm phase is completed/stamped
//   verbatim without the verify/finalize machinery (jobs/receivingCnSync.ts).

import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import type { DbOrTx } from "./query.js";
import { queryAll, queryGet, queryRun } from "./query.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import {
  receivingCnWorkflows,
  transactionLogs,
} from "./schema/index.js";
import { deleteWorkflowAttachment, startProcess, uploadWorkflowFile } from "../docpalWorkflow.js";
import { docpalCnGitConfigWorkflowId } from "../config.js";
import {
  buildCnReceivingConfirmXlsx,
  cnSupplierFromBatchNo,
  cnWarehouseOfficeName,
  compareNumericAware,
  type CnConfirmExportDetail,
  type CnConfirmExportItem,
} from "../export/cnReceivingConfirm.js";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type CnGitConfirmTrigger = "scan_finalize" | "admin_confirm";

export interface CnGitConfirmInput {
  batchNo: string;
  actorId: string;
  actorUsername: string;
  trigger: CnGitConfirmTrigger;
}

/** The warehouse instance's office name (收貨辦事處), WAREHOUSE_CODE → name. */
function instanceOfficeName(): string {
  return cnWarehouseOfficeName(process.env.WAREHOUSE_CODE ?? "hk");
}

interface CnGitConfirmOrderRow {
  id: string;
  batchNo: string;
  orgId: number | null;
  /** Date-only YYYY-MM-DD. */
  deliveryDate: string | null;
  scannedByNames: string | null;
}

interface CnGitConfirmItemRow {
  invoiceNo: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  ctnNo: string | null;
  packingListNum: string | null;
  dateCode: string | null;
  subInventoryCode: string | null;
  additionalData: Record<string, unknown> | null;
  orderData: Record<string, unknown> | null;
  scanStatus: string | null;
  scanQty: number | null;
  scanReason: string | null;
  scanNote: string | null;
}

interface CnWorkflowHeaderFallback {
  supplier: string | null;
  receiptNo: string | null;
  receivedDate: string | null;
}

function jsonbString(obj: Record<string, unknown> | null | undefined, key: string): string {
  const v = obj?.[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : "";
}

/** 備註 short codes from the PDA scan outcome (same rule as the admin export). */
function scanRemark(it: CnGitConfirmItemRow): string {
  const parts: string[] = [];
  if (it.scanStatus === "warning") parts.push(it.scanReason ?? "qty_mismatch");
  else if (it.scanStatus === "error" && it.scanReason) parts.push(it.scanReason);
  if (it.scanNote) parts.push(it.scanNote);
  return parts.join(" / ");
}

/** Read the finalized order's data and build BOTH wire shapes: the
 *  excel_result_data entries (one per invoice — owner payload shape) and the
 *  export detail for the 收貨確認及付款通知書 .xlsx. Header fields follow the
 *  admin CN detail payload (workflow-row fallback → supplier/receiptNo/
 *  receivedDate); item fields mirror the detail's same-name columns:
 *  partNo kept RAW (TE AMP(...) wrapper preserved, never normalized), qty =
 *  received_qty, orderNo = the item's 发货項 (jsonb orderNo → packing-list
 *  no), cartonNo = ctn_no, office = sub_inventory_code, poNo = po_no. */
async function buildCnGitConfirmData(
  db: AppDb,
  batchNo: string
): Promise<{ order: CnGitConfirmOrderRow; items: CnGitConfirmItemRow[]; header: CnWorkflowHeaderFallback } | null> {
  const order = await queryGet<CnGitConfirmOrderRow>(
    db,
    sql`SELECT ro.id, ro.batch_no AS "batchNo", ro.org_id AS "orgId",
               to_char(ro.delivery_date, 'YYYY-MM-DD') AS "deliveryDate",
               (SELECT string_agg(DISTINCT u.display_name, ', ') FROM receiving_invoice_items_cn rii2
                 JOIN receiving_invoices_cn ri2 ON ri2.id = rii2.receiving_invoice_id
                 JOIN users u ON u.id = rii2.scanned_by
                 WHERE ri2.receiving_order_id = ro.id) AS "scannedByNames"
        FROM receiving_orders_cn ro
        WHERE ro.batch_no = ${batchNo}
        ORDER BY ro.created_date DESC LIMIT 1`
  );
  if (!order) return null;
  const items = await queryAll<CnGitConfirmItemRow>(
    db,
    sql`SELECT ri.invoice_no AS "invoiceNo",
               rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo",
               rii.po_no AS "poNo", rii.po_line AS "poLine",
               rii.line_qty AS "lineQty", rii.received_qty AS "receivedQty",
               rii.ctn_no AS "ctnNo", rii.packing_list_num AS "packingListNum",
               rii.date_code AS "dateCode", rii.sub_inventory_code AS "subInventoryCode",
               rii.additional_data AS "additionalData", rii.order_data AS "orderData",
               rii.scan_status AS "scanStatus", rii.scan_qty AS "scanQty",
               rii.scan_reason AS "scanReason", rii.scan_note AS "scanNote"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${order.id}`
  );
  // Header-field fallback: the matched upload workflow's payload carries the
  // sheet's receipt no / received date / supplier (same source as the admin
  // detail's workflow block).
  const wf = await queryGet<{ payload: Record<string, unknown> | null }>(
    db,
    sql`SELECT payload FROM receiving_cn_workflows
        WHERE phase <> 'git_confirm'
          AND (batch_no = ${batchNo} OR (batch_no IS NULL AND invoice_no = ${batchNo}))
        ORDER BY created_date DESC LIMIT 1`
  );
  const p = wf?.payload ?? null;
  const str = (key: string): string | null => {
    const v = p?.[key];
    return typeof v === "string" && v.trim() !== "" ? v : null;
  };
  return {
    order,
    items,
    header: {
      supplier: str("supplier") || cnSupplierFromBatchNo(batchNo) || null,
      receiptNo: str("receiptNo"),
      receivedDate: str("receivedDate"),
    },
  };
}

/** Owner payload shape: one entry per invoice — header + items. */
function buildExcelResultData(
  order: CnGitConfirmOrderRow,
  items: CnGitConfirmItemRow[],
  header: CnWorkflowHeaderFallback
): Record<string, unknown>[] {
  // Group by invoice, preserving the invoice order of the rows.
  const groups = new Map<string, CnGitConfirmItemRow[]>();
  for (const it of items) {
    const list = groups.get(it.invoiceNo) ?? [];
    list.push(it);
    groups.set(it.invoiceNo, list);
  }
  return [...groups.entries()].map(([invoiceNo, groupItems]) => {
    const sorted = [...groupItems].sort((a, b) => {
      const al = a.poLine?.trim() ?? "";
      const bl = b.poLine?.trim() ?? "";
      if (!al && !bl) return 0;
      if (!al) return 1;
      if (!bl) return -1;
      return compareNumericAware(al, bl);
    });
    return {
      receivedOffice: instanceOfficeName(),
      supplier: header.supplier ?? "",
      receiptNo: header.receiptNo ?? "",
      invoiceNo,
      receivedDate: order.deliveryDate ?? header.receivedDate ?? "",
      items: sorted.map((it, i) => ({
        index: i + 1,
        // 发货項: the jsonb orderNo first, then the packing-list number
        // (owner 2026-12-10 — the jsonb is nearly always empty).
        orderNo:
          jsonbString(it.orderData, "orderNo") || jsonbString(it.additionalData, "orderNo") || it.packingListNum || "",
        cartonNo: it.ctnNo ?? "",
        // partNo stays RAW — the TE AMP(...) wrapper is preserved, never
        // normalized (same rule as the admin export's 型號 fallback chain).
        partNo: it.partNo,
        dateCode: it.dateCode ?? "",
        qty: it.receivedQty,
        weight: "",
        office: it.subInventoryCode ?? "",
        poNo: it.poNo ?? "",
        remark: scanRemark(it),
      })),
    };
  });
}

function toExportDetail(
  order: CnGitConfirmOrderRow,
  items: CnGitConfirmItemRow[],
  header: CnWorkflowHeaderFallback
): CnConfirmExportDetail {
  const exportItems: CnConfirmExportItem[] = items.map((it) => ({
    invoiceNo: it.invoiceNo,
    partNo: it.partNo,
    wclItemNo: it.wclItemNo,
    poNo: it.poNo,
    poLine: it.poLine,
    lineQty: it.lineQty,
    receivedQty: it.receivedQty,
    ctnNo: it.ctnNo,
    packingListNum: it.packingListNum,
    dateCode: it.dateCode,
    subInventoryCode: it.subInventoryCode,
    suggestedShelf: null,
    additionalData: it.additionalData,
    orderData: it.orderData,
    scanStatus: it.scanStatus,
    scanQty: it.scanQty,
    scanReason: it.scanReason,
    scanNote: it.scanNote,
  }));
  return {
    order: { batchNo: order.batchNo, deliveryDate: order.deliveryDate, scannedByNames: order.scannedByNames },
    items: exportItems,
    workflow: {
      supplier: header.supplier,
      receivedOffice: instanceOfficeName(),
      receiptNo: header.receiptNo,
      invoiceNo: header.receiptNo,
      receivedDate: header.receivedDate,
    },
  };
}

/** Failure record (never throws): one failed tracking row + audit log + SSE,
 *  same shape as markCnWorkflowTerminal. Reused for BOTH a DocPal kick
 *  failure (attachments cleaned up by the caller) and an excel-generation
 *  failure (nothing was kicked). */
async function recordGitConfirmFailure(
  db: AppDb,
  input: CnGitConfirmInput,
  orderId: string,
  error: unknown
): Promise<void> {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error(`[cn-git-confirm] kick failed (batch ${input.batchNo}, trigger ${input.trigger}):`, message);
  try {
    const at = now();
    const id = newId();
    await db.transaction(async (tx) => {
      await tx.insert(receivingCnWorkflows).values({
        id,
        phase: "git_confirm",
        invoiceNo: input.batchNo,
        supplier: null,
        filename: null,
        docpalDocumentId: null,
        docpalProcessId: null,
        docpalBusinessKey: null,
        batchNo: input.batchNo,
        status: "failed",
        payload: { trigger: input.trigger },
        error: message,
        createdBy: input.actorUsername,
        createdDate: at,
        lastUpdateDate: at,
      });
      await tx.insert(transactionLogs).values({
        id: newId(),
        entityType: "receiving_cn_workflow",
        entityId: id,
        fromState: null,
        toState: "failed",
        actorId: input.actorId,
        metadata: { gitConfirm: true, trigger: input.trigger, receivingOrderCnId: orderId, error: message },
        createdDate: at,
      });
      await emitEvent(tx, {
        type: "receiving_cn.failed",
        topics: ["/admin/receiving-cn"],
        data: { workflowId: id, gitConfirm: true, batchNo: input.batchNo, error: message },
      });
    });
  } catch (recordErr) {
    console.error("[cn-git-confirm] failed to record the failure row", recordErr);
  }
}

/**
 * Kick the CN GIT confirm workflow for one finalized/confirmed order.
 * Fire-and-forget from the trigger points — NEVER throws (DocPal failures are
 * recorded on a failed tracking row and logged; the receiving flow continues).
 */
export async function kickCnGitConfirm(db: AppDb, input: CnGitConfirmInput): Promise<void> {
  const definitionId = docpalCnGitConfigWorkflowId();
  if (!definitionId) {
    console.log(`[cn-git-confirm] DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID unset — feature off, skip (batch ${input.batchNo})`);
    return;
  }
  try {
    // Idempotency: an order with an active git_confirm workflow is never
    // kicked again (both trigger paths can fire for the same order).
    const active = await queryGet<{ id: string }>(
      db,
      sql`SELECT id FROM receiving_cn_workflows
          WHERE phase = 'git_confirm' AND status = 'workflow_running' AND batch_no = ${input.batchNo}
          LIMIT 1`
    );
    if (active) {
      console.log(`[cn-git-confirm] batch ${input.batchNo} already has an active git_confirm workflow (${active.id}) — skip`);
      return;
    }
    const data = await buildCnGitConfirmData(db, input.batchNo);
    if (!data) {
      console.warn(`[cn-git-confirm] order ${input.batchNo} not found — skip (trigger ${input.trigger})`);
      return;
    }
    const actor = await queryGet<{ displayName: string; email: string | null }>(
      db,
      sql`SELECT display_name AS "displayName", email FROM users WHERE id = ${input.actorId}`
    );
    const actorName = actor?.displayName ?? input.actorUsername;
    const actorEmail = actor?.email ?? null;

    const excelResultData = buildExcelResultData(data.order, data.items, data.header);
    const filename = `收貨確認-${input.batchNo}.xlsx`;
    const bytes = await buildCnReceivingConfirmXlsx(toExportDetail(data.order, data.items, data.header));

    const upload = await uploadWorkflowFile(filename, XLSX_MIME, bytes, filename);
    const fileEntry = {
      extension: "xlsx",
      file_name: filename,
      id: upload.id,
      mime_type: XLSX_MIME,
      name: typeof upload.name === "string" && upload.name ? upload.name : filename,
      response: {
        data: {
          fileContent: { mime_type: XLSX_MIME },
          fileContentExtension: "xlsx",
          id: upload.id,
          name: typeof upload.name === "string" && upload.name ? upload.name : filename,
        },
      },
    };
    const variables: Record<string, unknown> = {
      start_user_id: input.actorUsername,
      batch_no: input.batchNo,
      org_id: data.order.orgId,
      __system__user_creator_id: input.actorUsername,
      __system__user_creator_name: actorName,
      __system__user_creator_email: actorEmail,
      excel_result_data: excelResultData,
      file_list_info: [fileEntry],
    };
    let process: { id: string; business_key?: string };
    try {
      process = await startProcess(definitionId, variables);
    } catch (kickErr) {
      // The uploaded attachment is orphaned — best-effort cleanup, then the
      // failure row.
      await deleteWorkflowAttachment(upload.id).catch(() => undefined);
      throw kickErr;
    }

    const at = now();
    await db.transaction(async (tx) => {
      await tx.insert(receivingCnWorkflows).values({
        id: newId(),
        phase: "git_confirm",
        invoiceNo: input.batchNo,
        supplier: data.header.supplier,
        filename,
        docpalDocumentId: upload.id,
        docpalProcessId: process.id,
        docpalBusinessKey: process.business_key ?? null,
        batchNo: input.batchNo,
        status: "workflow_running",
        payload: { trigger: input.trigger, excelResultData },
        createdBy: input.actorUsername,
        createdDate: at,
        lastUpdateDate: at,
      });
    });
    console.log(`[cn-git-confirm] kicked workflow ${process.id} for batch ${input.batchNo} (trigger ${input.trigger})`);
  } catch (err) {
    // The order row may not have resolved yet — look it up best-effort for
    // the audit metadata; the failure record itself never throws.
    const orderId = await queryGet<{ id: string }>(
      db,
      sql`SELECT id FROM receiving_orders_cn WHERE batch_no = ${input.batchNo} ORDER BY created_date DESC LIMIT 1`
    )
      .then((r) => r?.id ?? "")
      .catch(() => "");
    await recordGitConfirmFailure(db, input, orderId ?? "", err);
  }
}

/**
 * Order reset (resetCnOrder tx): cancel this batch's ACTIVE git_confirm rows
 * — the confirmation was withdrawn with the received data, so a later
 * re-finalize kicks a fresh workflow instead of being deduped away. Same
 * audit/SSE shape as markCnWorkflowTerminal.
 */
export async function cancelActiveCnGitConfirmsTx(
  tx: DbOrTx,
  batchNo: string,
  actorId: string | null,
  at: Date
): Promise<void> {
  const rows = await queryAll<{ id: string }>(
    tx,
    sql`SELECT id FROM receiving_cn_workflows
        WHERE phase = 'git_confirm' AND status = 'workflow_running' AND batch_no = ${batchNo}`
  );
  for (const row of rows) {
    await queryRun(
      tx,
      sql`UPDATE receiving_cn_workflows
          SET status = 'cancelled', error = 'order reset — confirmation withdrawn', last_update_date = ${at}
          WHERE id = ${row.id}`
    );
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_cn_workflow",
      entityId: row.id,
      fromState: "workflow_running",
      toState: "cancelled",
      actorId,
      metadata: { gitConfirm: true, reset: true, batchNo },
      createdDate: at,
    });
    await emitEvent(tx, {
      type: "receiving_cn.cancelled",
      topics: ["/admin/receiving-cn"],
      data: { workflowId: row.id, gitConfirm: true, batchNo, reset: true },
    });
  }
}
