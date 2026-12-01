import postgres from "postgres";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { createSql, patchTimestampHandling } from "./client.js";
import { receivingCnRemoteDbUrl, receivingCnRemoteSchema } from "../config.js";
import { now } from "./now.js";
import { resolveCnPulledItemKeys } from "./receivingCn.js";
import { receivingOrdersCn, receivingInvoicesCn, receivingInvoiceItemsCn } from "./schema/receivingCn.js";

// ---------------------------------------------------------------------------
// CN receiving direct remote pull (opt-in, spec: CN receiving trio pull).
// When a DocPal CN receiving workflow completes, the status cron calls
// pullCnOrderFromRemote to copy the CN order trio straight from the upstream
// database (REMOTE_CN_DB_URL) instead of waiting for the external sync
// service. Remote layout: same columns as the local trio, tables carry a
// "wms_" prefix and live in schema REMOTE_CN_DB_SCHEMA (default "demo"):
//   <schema>.wms_receiving_orders_cn / wms_receiving_invoices_cn /
//   wms_receiving_invoice_items_cn
//
// Matching: the completed workflow's batch_no (= CN 編號) selects the remote
// order row; its id selects the remote invoices, whose ids select the items.
// Local ids reuse the remote ids, so a later upstream-sync write of the same
// rows is an idempotent no-op (INSERT ... ON CONFLICT (id) DO NOTHING).
// Scan-user/arrived-by columns are nulled on insert: the remote user ids
// have no local users rows (FK safety).
//
// Blank item rows (part_no / wcl_item_no / po_no / ctn_no / line_qty all
// NULL upstream) are skipped on pull — the upstream workflow occasionally
// inserts an empty row that carries nothing to scan or match.
//
// Failures are log-only and return { pulled: false } — the caller falls
// through to finalizeCnOrder, which keeps retrying until the upstream sync
// delivers the rows (today's behavior).
// ---------------------------------------------------------------------------

interface RemoteCnOrderRow {
  id: string;
  batchNo: string;
  deliveryDate: Date | null;
  orgId: number;
  dateCode: string | null;
  status: string | null;
  createdDate: Date | null;
}

interface RemoteCnInvoiceRow {
  id: string;
  receivingOrderId: string;
  invoiceNo: string;
  totalQty: number | null;
  totalCtn: number | null;
  deliveryDate: Date | null;
  orgId: number;
}

interface RemoteCnItemRow {
  id: string;
  receivingInvoiceId: string;
  partNo: string | null;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number | null;
  ctnNo: string | null;
  packingListNum: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  orgId: number;
  subInventoryCode: string | null;
  reportedMismatch: boolean | null;
  mismatchReason: string | null;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchNote: string | null;
  additionalData: unknown;
  orderData: unknown;
}

/** Lazy remote clients keyed by connection URL (tests toggle the env). */
const remoteClients = new Map<string, ReturnType<typeof postgres>>();

function remoteSql(): ReturnType<typeof postgres> {
  const url = receivingCnRemoteDbUrl();
  if (!url) throw new Error("REMOTE_CN_DB_URL is not set");
  let client = remoteClients.get(url);
  if (!client) {
    client = createSql(url);
    client.options.max = 2; // small pool — one cron caller at a time
    patchTimestampHandling(client);
    remoteClients.set(url, client);
  }
  return client;
}

/** Quoted, sanitized schema identifier for raw remote queries. */
function remoteSchemaIdent(): string {
  const schema = receivingCnRemoteSchema();
  if (!/^[A-Za-z0-9_]+$/.test(schema)) {
    throw new Error(`REMOTE_CN_DB_SCHEMA contains invalid characters: "${schema}"`);
  }
  return `"${schema}"`;
}

/** Pull the CN trio for one batch_no from the remote DB into the local
 *  warehouse database. Returns whether an order row for the batch exists
 *  locally afterwards (already there, or pulled now). */
export async function pullCnOrderFromRemote(
  db: AppDb,
  batchNo: string,
): Promise<{ pulled: boolean; reason?: string }> {
  if (!receivingCnRemoteDbUrl()) return { pulled: false, reason: "off" };
  try {
    const existing = await db
      .select({ id: receivingOrdersCn.id })
      .from(receivingOrdersCn)
      .where(sql`batch_no = ${batchNo}`)
      .limit(1);
    if (existing.length > 0) return { pulled: true };

    const remote = remoteSql();
    const sch = remoteSchemaIdent();
    const orders = await remote.unsafe<RemoteCnOrderRow[]>(
      `SELECT id, batch_no AS "batchNo", delivery_date AS "deliveryDate", org_id AS "orgId",` +
      ` date_code AS "dateCode", status, created_date AS "createdDate"` +
      ` FROM ${sch}.wms_receiving_orders_cn WHERE batch_no = $1` +
      ` ORDER BY created_date DESC, id`,
      [batchNo]
    );
    if (orders.length === 0) return { pulled: false, reason: "not_found" };
    if (orders.length > 1) {
      console.warn(`receiving-cn remote pull: batch_no ${batchNo} matched ${orders.length} remote orders — pulling all`);
    }

    for (const order of orders) {
      const invoices = await remote.unsafe<RemoteCnInvoiceRow[]>(
        `SELECT id, receiving_order_id AS "receivingOrderId", invoice_no AS "invoiceNo",` +
        ` total_qty AS "totalQty", total_ctn AS "totalCtn",` +
        ` delivery_date AS "deliveryDate", org_id AS "orgId"` +
        ` FROM ${sch}.wms_receiving_invoices_cn WHERE receiving_order_id = $1` +
        ` ORDER BY created_date, id`,
        [order.id]
      );
      const pulledItems = invoices.length
        ? await remote.unsafe<RemoteCnItemRow[]>(
            `SELECT id, receiving_invoice_id AS "receivingInvoiceId", part_no AS "partNo",` +
            ` wcl_item_no AS "wclItemNo", po_no AS "poNo", po_line AS "poLine",` +
            ` line_qty AS "lineQty", received_qty AS "receivedQty",` +
            ` ctn_no AS "ctnNo", packing_list_num AS "packingListNum",` +
            ` date_code AS "dateCode", lot_code AS "lotCode", coo, cow,` +
            ` drawing_no AS "drawingNo", org_id AS "orgId",` +
            ` sub_inventory_code AS "subInventoryCode",` +
            ` reported_mismatch AS "reportedMismatch",` +
            ` mismatch_reason AS "mismatchReason", mismatch_qty AS "mismatchQty",` +
            ` wrong_part_no AS "wrongPartNo",` +
            ` mismatch_note AS "mismatchNote",` +
            ` additional_data AS "additionalData", order_data AS "orderData"` +
            ` FROM ${sch}.wms_receiving_invoice_items_cn` +
            ` WHERE receiving_invoice_id = ANY($1::text[])` +
            ` ORDER BY created_date, id`,
            [invoices.map((i: RemoteCnInvoiceRow) => i.id)]
          )
        : [];
      // Upstream occasionally emits a blank row (all identifying columns
      // NULL) into wms_receiving_invoice_items_cn — drop it before insert:
      // it carries nothing to scan or match and pollutes the invoice.
      const isBlank = (v: string | null | undefined) => v == null || v.trim() === "";
      const items = pulledItems.filter(
        (item: RemoteCnItemRow) =>
          !(
            isBlank(item.partNo) &&
            isBlank(item.wclItemNo) &&
            isBlank(item.poNo) &&
            isBlank(item.ctnNo) &&
            item.lineQty == null
          )
      );
      if (pulledItems.length !== items.length) {
        console.warn(
          `receiving-cn remote pull: batch_no ${order.batchNo} skipped ${pulledItems.length - items.length} blank item row(s) from remote DB`
        );
      }

      const at = now();
      await db.transaction(async (tx) => {
        await tx
          .insert(receivingOrdersCn)
          .values({
            id: order.id,
            batchNo: order.batchNo,
            deliveryDate: order.deliveryDate,
            orgId: order.orgId,
            dateCode: order.dateCode,
            status: order.status ?? "pending",
            // arrived_at/arrived_by/assignee stay local-managed: remote user
            // ids have no local users row (FK).
            createdDate: order.createdDate ?? at,
            lastUpdateDate: at,
          })
          .onConflictDoNothing({ target: receivingOrdersCn.id });
        if (invoices.length) {
          await tx
            .insert(receivingInvoicesCn)
            .values(
              invoices.map((inv: RemoteCnInvoiceRow) => ({
                id: inv.id,
                receivingOrderId: inv.receivingOrderId,
                invoiceNo: inv.invoiceNo,
                totalQty: inv.totalQty,
                totalCtn: inv.totalCtn,
                deliveryDate: inv.deliveryDate,
                orgId: inv.orgId,
                createdDate: at,
                lastUpdateDate: at,
              }))
            )
            .onConflictDoNothing({ target: receivingInvoicesCn.id });
        }
        if (items.length) {
          const invoiceOrgById = new Map(invoices.map((i: RemoteCnInvoiceRow) => [i.id, i.orgId]));
          // Normalize the part keys against the parts master before insert:
          // whitespace-only wcl_item_no mismatches resolve to the canonical
          // keys (resolveCnPulledItemKeys), so admin matching works without
          // manual space cleanup.
          const canonicalKeys = new Map<string, { partNo: string | null; wclItemNo: string | null }>();
          for (const item of items) {
            canonicalKeys.set(
              item.id,
              await resolveCnPulledItemKeys(tx, item.partNo, item.wclItemNo)
            );
          }
          await tx
            .insert(receivingInvoiceItemsCn)
            .values(
              items.map((item: RemoteCnItemRow) => ({
                id: item.id,
                receivingInvoiceId: item.receivingInvoiceId,
                partNo: canonicalKeys.get(item.id)?.partNo ?? item.partNo,
                wclItemNo: canonicalKeys.get(item.id)?.wclItemNo ?? item.wclItemNo,
                poNo: item.poNo,
                poLine: item.poLine,
                lineQty: item.lineQty,
                receivedQty: item.receivedQty ?? 0,
                // picked/put-away counts stay local-managed
                ctnNo: item.ctnNo,
                packingListNum: item.packingListNum,
                dateCode: item.dateCode,
                lotCode: item.lotCode,
                coo: item.coo,
                cow: item.cow,
                drawingNo: item.drawingNo,
                // some remote items carry NULL org_id — inherit the invoice's,
                // else the order's (both NOT NULL remotely)
                orgId: item.orgId ?? invoiceOrgById.get(item.receivingInvoiceId) ?? order.orgId,
                subInventoryCode: item.subInventoryCode,
                // scan_status/scan_qty/… are local PDA-scan-step columns — the
                // remote table does not carry them; leave NULL for the scan step.
                reportedMismatch: item.reportedMismatch ?? false,
                mismatchReason: item.mismatchReason,
                mismatchQty: item.mismatchQty,
                wrongPartNo: item.wrongPartNo,
                mismatchNote: item.mismatchNote,
                additionalData: item.additionalData ?? null,
                orderData: item.orderData ?? null,
                createdDate: at,
                lastUpdateDate: at,
              }))
            )
            .onConflictDoNothing({ target: receivingInvoiceItemsCn.id });
        }
      });
    }
    console.log(`receiving-cn remote pull: pulled batch_no ${batchNo} (${orders.length} order(s)) from remote DB`);
    return { pulled: true };
  } catch (err) {
    console.error(`receiving-cn remote pull: batch_no ${batchNo} failed — falling back to upstream sync`, err);
    return { pulled: false, reason: "error" };
  }
}

/** Close any open remote pull clients (tests / shutdown). */
export async function closeCnRemotePullClients(): Promise<void> {
  for (const [url, client] of remoteClients) {
    remoteClients.delete(url);
    await client.end({ timeout: 1 }).catch(() => {});
  }
}
