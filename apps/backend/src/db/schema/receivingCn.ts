import { sql } from "drizzle-orm";
import { pgTable, text, varchar, integer, boolean, timestamp, index, uniqueIndex, foreignKey, jsonb } from "drizzle-orm/pg-core";
import { now } from "../now.js";
import { users, subInventories } from "./master.js";

// ---------------------------------------------------------------------------
// Customer receiving (CN) tables (spec
// docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md).
// Parallel world to the standard receiving flow: the external upstream-sync
// service writes these from the DocPal workflow output; our backend reads them
// for finalization + the dedicated CN put-away flow. Never joined with the
// standard receiving_orders chain.
// ---------------------------------------------------------------------------

// = CN receiving order (收貨確認及付款通知書); batch_no = the CN 編號.
export const receivingOrdersCn = pgTable(
  "receiving_orders_cn",
  {
    id: text("id").primaryKey(),
    batchNo: text("batch_no").notNull(), // CN 編號
    deliveryDate: timestamp("delivery_date", { mode: "date" }),
    orgId: integer("org_id").notNull().default(2), // 收货办公室, 2: HK
    dateCode: text("date_code"),
    status: text("status").notNull().default("pending"), // pending | scanning | in_hand | clear
    arrivedAt: timestamp("arrived_at", { mode: "date" }),
    arrivedBy: text("arrived_by").references(() => users.id),
    // Optional assignee (username, no FK): NULL = visible to everyone; set =
    // only that user sees the CN scan task on PDA.
    assignee: text("assignee"),
    // Shared CN scan ordering (2026-12-01): increments once per state-changing
    // scan/correction/finalize/reset. Never decreases, including admin reset.
    scanRevision: integer("scan_revision").notNull().default(0),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    batchNoIdx: index("idx_receiving_orders_cn_batch_no").on(t.batchNo),
    statusIdx: index("idx_receiving_orders_cn_status").on(t.status),
  })
);

export const receivingInvoicesCn = pgTable(
  "receiving_invoices_cn",
  {
    id: text("id").primaryKey(),
    receivingOrderId: text("receiving_order_id").notNull().references(() => receivingOrdersCn.id, { onDelete: "cascade" }),
    invoiceNo: text("invoice_no").notNull(),
    totalQty: integer("total_qty"),
    totalCtn: integer("total_ctn"),
    deliveryDate: timestamp("delivery_date", { mode: "date" }),
    orgId: integer("org_id").notNull().default(2),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  }
);

export const receivingInvoiceItemsCn = pgTable(
  "receiving_invoice_items_cn",
  {
    id: text("id").primaryKey(),
    receivingInvoiceId: text("receiving_invoice_id").notNull().references(() => receivingInvoicesCn.id, { onDelete: "cascade" }),
    // nullable in practice: the upstream sync writes unresolved part_no (OCR
    // could not resolve it) as NULL — the local column was relaxed externally;
    // matching rows carry wcl_item_no / po_no for the PDA scan step.
    partNo: text("part_no"),
    wclItemNo: text("wcl_item_no"),
    poNo: text("po_no"),
    poLine: text("po_line"),
    lineQty: integer("line_qty"),
    receivedQty: integer("received_qty").notNull().default(0),
    pickedQty: integer("picked_qty").notNull().default(0),
    putAwayQty: integer("put_away_qty").notNull().default(0),
    ctnNo: text("ctn_no"),
    // Upstream-managed (added by the sync service 2026-11): packing list number.
    packingListNum: varchar("packing_list_num", { length: 255 }),
    dateCode: text("date_code"),
    lotCode: text("lot_code"),
    coo: text("coo"),
    cow: text("cow"),
    drawingNo: text("drawing_no"),
    orgId: integer("org_id").notNull().default(2),
    subInventoryCode: text("sub_inventory_code"),
    // PDF-path receiving scan (spec
    // docs/superpowers/plans/2026-11-01-cn-receiving-scan.md): NULL scanStatus =
    // unresolved; ok | warning | error once resolved by the PDA scan step.
    scanStatus: text("scan_status"),
    scanQty: integer("scan_qty"),
    scanReason: text("scan_reason"), // qty_mismatch (auto warning) | short_ship | over_ship | wrong_part | expired | no_product_date | no_product_place | other (flag)
    scanNote: text("scan_note"),
    // CR-047: units of this line declared short by a partial flag (NULL +
    // error = whole line flagged). Finalize keeps min(scan_qty, line_qty) as
    // received when this is set on an error line.
    flagQty: integer("flag_qty"),
    scannedBy: text("scanned_by").references(() => users.id),
    scannedAt: timestamp("scanned_at", { mode: "date" }),
    reportedMismatch: boolean("reported_mismatch").notNull().default(false),
    mismatchReason: text("mismatch_reason"),
    mismatchQty: integer("mismatch_qty"),
    wrongPartNo: text("wrong_part_no"),
    mismatchText: text("mismatch_text"), // expired date code / other-reason text
    mismatchNote: text("mismatch_note"),
    additionalData: jsonb("additional_data"),
    orderData: jsonb("order_data"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    invoiceIdx: index("idx_receiving_invoice_items_cn_invoice").on(t.receivingInvoiceId),
    partIdx: index("idx_receiving_invoice_items_cn_part").on(t.partNo),
    subInvFk: foreignKey({ name: "receiving_invoice_items_cn_sub_inv_fk", columns: [t.orgId, t.subInventoryCode], foreignColumns: [subInventories.orgId, subInventories.secondaryInventoryName] }),
  })
);

// CR-046: one row per physical label scan on a CN scan task. The aggregate
// credit is still the invoice-line `scan_qty` (this table records HOW each
// scan got there: FIFO per-line takes), so a single scan can be individually
// removed. Rows only exist for scans after this migration — legacy partial
// state cannot be attributed to events.
export const receivingCnScanEvents = pgTable(
  "receiving_cn_scan_events",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id").notNull().references(() => receivingOrdersCn.id, { onDelete: "cascade" }),
    qty: integer("qty").notNull(), // total credited (= sum of takes)
    raw: text("raw"),
    takes: jsonb("takes").$type<{ itemId: string; qty: number }[]>().notNull(), // per-line FIFO credit
    clientScanId: text("client_scan_id"), // nullable for pre-shared-scan rows
    requestHash: text("request_hash"),
    serialNo: text("serial_no"),
    source: text("source").notNull(), // scan | manual; migration backfills legacy rows
    overQty: integer("over_qty").notNull().default(0),
    removedAt: timestamp("removed_at", { mode: "date" }),
    removedBy: text("removed_by").references(() => users.id),
    scannedBy: text("scanned_by").references(() => users.id),
    scannedAt: timestamp("scanned_at", { mode: "date" }),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderIdx: index("idx_receiving_cn_scan_events_order").on(t.orderId),
    // Request IDs remain reserved after removal so a delayed retry cannot
    // recreate a deliberately reversed scan.
    orderClientScanUq: uniqueIndex("idx_receiving_cn_scan_events_order_client_scan")
      .on(t.orderId, t.clientScanId)
      .where(sql`${t.clientScanId} IS NOT NULL`),
    // CN business rule (2026-12-01): no-serial/manual labels are repeatable.
    // Only an active exact raw label with a decoded serial is deduplicated.
    orderSerialRawUq: uniqueIndex("idx_receiving_cn_scan_events_order_serial_raw")
      .on(t.orderId, t.raw)
      .where(sql`${t.raw} IS NOT NULL AND ${t.serialNo} IS NOT NULL AND ${t.removedAt} IS NULL`),
  })
);

// CN put-away scan-label identity (spec 2026-12-17-cn-putaway-scan-dedup-design.md):
// one row per COMMITTED physical label on a CN put-away order — a label split
// FIFO across lines of the same part, and a whole-carton scan, are each ONE
// row with per-line takes. The CN batch commit's cross-session duplicate
// guard: the PDA's session-local serial/raw sets only cover one page visit,
// so committed labels must stay rejected after the operator leaves and
// returns. Unlike receiving_cn_scan_events there is no removed_at — a
// committed CN put-away piece is physical stock and is never un-scanned.
export const putAwayCnScanEvents = pgTable(
  "put_away_cn_scan_events",
  {
    id: text("id").primaryKey(),
    receivingOrderCnId: text("receiving_order_cn_id").notNull()
      .references(() => receivingOrdersCn.id, { onDelete: "cascade" }),
    qty: integer("qty").notNull(), // total committed (= sum of takes)
    raw: text("raw"), // verbatim scanned label string (item QR / carton barcode)
    // Serial-fallback scope; NULL for carton events spanning several parts.
    partNo: text("part_no"),
    // The label's effective lot (2026-12-18 part+lot serial-guard scope —
    // KOA serials repeat across lots too); NULL for older rows / no lot.
    lotCode: text("lot_code"),
    takes: jsonb("takes").$type<{ itemId: string; qty: number }[]>().notNull(), // per-line credit
    serialNo: text("serial_no"), // decoded supplier serial (raw-less labels)
    scannedBy: text("scanned_by").references(() => users.id),
    scannedAt: timestamp("scanned_at", { mode: "date" }),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderIdx: index("idx_put_away_cn_scan_events_order").on(t.receivingOrderCnId),
    // The verbatim scanned string is the physical-label identity — a
    // committed repeat is a double-scan of the same label regardless of
    // whether the label decoded a serial.
    orderRawUq: uniqueIndex("idx_put_away_cn_scan_events_order_raw")
      .on(t.receivingOrderCnId, t.raw)
      .where(sql`${t.raw} IS NOT NULL AND ${t.serialNo} IS NOT NULL`),
    // KOA caveat (serial segment values repeat across parts/lots of one
    // delivery): the serial fallback is scoped to the same part and only
    // applies to raw-less labels — same rule as the standard put-away.
    orderPartSerialUq: uniqueIndex("idx_put_away_cn_scan_events_order_part_serial")
      .on(t.receivingOrderCnId, t.partNo, t.serialNo)
      .where(sql`${t.raw} IS NULL AND ${t.serialNo} IS NOT NULL`),
  })
);

// Dedicated CN put-away task — does NOT touch put_away_tasks.
export const putAwayTasksCn = pgTable(
  "put_away_tasks_cn",
  {
    id: text("id").primaryKey(),
    receivingOrderCnId: text("receiving_order_cn_id").notNull()
      .references(() => receivingOrdersCn.id, { onDelete: "cascade" }),
    orgId: integer("org_id"), // uniform pair from the order's items, NULL when mixed
    subInventoryCode: text("sub_inventory_code"),
    status: text("status").notNull().default("pending"), // pending | completed
    assignee: text("assignee"), // optional assignee username — NULL = visible to everyone
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderUq: uniqueIndex("idx_put_away_tasks_cn_order").on(t.receivingOrderCnId),
    statusIdx: index("idx_put_away_tasks_cn_status").on(t.status),
    subInvFk: foreignKey({ name: "put_away_tasks_cn_sub_inv_fk", columns: [t.orgId, t.subInventoryCode], foreignColumns: [subInventories.orgId, subInventories.secondaryInventoryName] }),
  })
);

// Upload tracking: one row per DocPal workflow kick (excel phase today, pdf in
// phase 2); the status cron polls DocPal and finalizes on completion.
export const receivingCnWorkflows = pgTable(
  "receiving_cn_workflows",
  {
    id: text("id").primaryKey(),
    phase: text("phase").notNull(), // excel | pdf
    invoiceNo: text("invoice_no"), // CN 編號 = batch_no (finalize matches on it)
    supplier: text("supplier"),
    filename: text("filename"),
    docpalDocumentId: text("docpal_document_id"),
    docpalProcessId: text("docpal_process_id"),
    docpalBusinessKey: text("docpal_business_key"),
    /** Generated correlation key (CN-YYYYMMDD-XXXXXX) — travels inside the
     *  workflow payload; the upstream sync stamps it onto the CN order's
     *  batch_no so the admin list can join order ↔ workflow. NULL on rows
     *  predating the column (those match by invoice_no). */
    batchNo: text("batch_no"),
    /** Set by the status cron on the first pass that sees the DocPal process
     *  terminal-completed but cannot finalize yet (CN order not pulled/synced
     *  at that moment). A workflow older than
     *  RECEIVING_CN_FINALIZE_MAX_AGE_SEC past this stamp is marked failed —
     *  no unbounded stuck rows on the admin tracking list. */
    workflowCompletedDate: timestamp("workflow_completed_date", { mode: "date" }),
    status: text("status").notNull().default("workflow_running"), // workflow_running | completed | failed | cancelled
    payload: jsonb("payload").notNull(), // the verified payload object (sent to DocPal as excel_result_data: [payload])
    error: text("error"),
    createdBy: text("created_by").notNull(),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    statusIdx: index("idx_receiving_cn_workflows_status").on(t.status),
    processIdx: index("idx_receiving_cn_workflows_process").on(t.docpalProcessId),
  })
);
