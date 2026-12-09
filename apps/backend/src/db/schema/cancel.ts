import { sql } from "drizzle-orm";
import { pgTable, text, varchar, integer, bigint, timestamp, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { now } from "../now.js";
import { pickingOrders, pickingItems, pickingPackages } from "./picking.js";
import { internalTransferOrders } from "./internal-transfer.js";

// ---------------------------------------------------------------------------
// Cancel-invoice ingest + put-back queue (spec
// docs/superpowers/specs/2026-11-07-cancel-invoice-putback-design.md).
// The upstream publishes `public.cancel_invoice` / `public.cancel_invoice_tn`
// (externally-managed, no schema/migration — same precedent as
// wcl_part_drawno). cancel_records is OUR ingest log: it keys the idempotency
// dedupe, stores the outcome the admin reads, and holds the sync watermark
// (source_ts), so nothing is ever re-applied. No FKs to the cancel tables —
// an external writer owns them (allocationSnapshot precedent).
// ---------------------------------------------------------------------------

export const cancelRecords = pgTable(
  "cancel_records",
  {
    id: text("id").primaryKey(),
    /** Upstream source table + row id — the dedupe key. */
    source: varchar("source", { length: 24 }).notNull(), // cancel_invoice | cancel_invoice_tn
    sourceId: text("source_id").notNull(),
    /** Copied lookup keys (audit — what the upstream row said). */
    piInvoiceNum: text("pi_invoice_num"),
    tnNumber: text("tn_number"),
    tnLineId: bigint("tn_line_id", { mode: "number" }),
    orgId: integer("org_id"),
    /** What we matched; both NULL for outcome no_match. */
    pickingOrderId: text("picking_order_id").references(() => pickingOrders.id, { onDelete: "set null" }),
    pickingItemId: text("picking_item_id").references(() => pickingItems.id, { onDelete: "set null" }),
    /** TN line cancels that matched an internal transfer order (spec
     *  2026-11-23-cancel-tn-release-transfer-promises-design.md) — the admin
     *  ingest log links the TN cell to the transfer order detail. */
    transferOrderId: text("transfer_order_id").references(() => internalTransferOrders.id, { onDelete: "set null" }),
    outcome: text("outcome").notNull(), // cancelled | cancelled_with_putback | ignored | no_match | error
    message: text("message"),
    /** The corrected invoice the office raised instead of the cancelled one
     *  (admin-entered, spec 2026-11-09 change below): traceability only — no
     *  FK, the replacement order may not be synced in yet. Set together with
     *  the put-back confirm, which releases the awaiting tasks to the PDA. */
    replacementOrderNo: text("replacement_order_no"),
    /** greatest(created_date, last_update_date) of the source row at processing time — also the watermark. */
    sourceTs: timestamp("source_ts", { mode: "date" }).notNull(),
    /** done = final; error = retried on the next cron pass. */
    status: text("status").notNull().default("done"), // done | error
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    sourceUq: uniqueIndex("idx_cancel_records_source").on(t.source, t.sourceId),
    outcomeIdx: index("idx_cancel_records_outcome").on(t.outcome),
  })
);

// Put-back tasks: stock already picked for a cancelled order/item has to go
// physically back onto a shelf. The picked packages are kept (they are the
// record of what was picked); this queue is the move instruction. assignee
// follows the queue convention (NULL = visible to everyone).
// `awaiting` = created by the cancel cron but NOT work yet — the admin
// confirms the cancel on /cancel-records (optionally with the replacement
// invoice) and the task flips to `pending`. The PDA list and the admin
// task-assignment query both select `pending`, so awaiting tasks are invisible
// to operators until then (spec 2026-11-07, confirm gate 2026-11-09).
export const putBackTasks = pgTable(
  "put_back_tasks",
  {
    id: text("id").primaryKey(),
    cancelSource: varchar("cancel_source", { length: 24 }).notNull(),
    cancelSourceId: text("cancel_source_id").notNull(),
    pickingOrderId: text("picking_order_id").notNull().references(() => pickingOrders.id, { onDelete: "cascade" }),
    // TN line cancels set this; "" = whole-order (invoice) cancel. Text with
    // no FK ("" can never match a row) and NOT NULL so the unique index below
    // never treats two whole-order tasks as distinct.
    pickingItemId: text("picking_item_id").notNull().default(""),
    status: text("status").notNull().default("pending"), // pending | completed | transferred (all lines moved to a replacement order)
    assignee: text("assignee"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    /** Idempotent task creation — one task per cancel row + order (+ item). */
    cancelUq: uniqueIndex("idx_put_back_tasks_cancel").on(t.cancelSource, t.cancelSourceId, t.pickingOrderId, t.pickingItemId),
    statusIdx: index("idx_put_back_tasks_status").on(t.status),
  })
);

/** Audit of one cancel line transfer (spec
 *  2026-12-09-cancel-line-transfer-design.md, enhancement 2026-12-09):
 *  written by BOTH transfer paths — packages moved onto the replacement
 *  order (packagesCount > 0) and un-picked released stock allocated onto the
 *  target line (packagesCount = 0, qty = what the scoped allocate run landed).
 *  The picking order detail reads it for the 已轉去 / 接收自 links. */
export const cancelLineTransfers = pgTable(
  "cancel_line_transfers",
  {
    id: text("id").primaryKey(),
    cancelRecordId: text("cancel_record_id").notNull().references(() => cancelRecords.id, { onDelete: "cascade" }),
    /** The cancelled line the stock/plan belongs to. */
    sourcePickingItemId: text("source_picking_item_id").notNull().references(() => pickingItems.id, { onDelete: "cascade" }),
    targetOrderId: text("target_order_id").notNull().references(() => pickingOrders.id, { onDelete: "cascade" }),
    targetItemId: text("target_item_id").notNull().references(() => pickingItems.id, { onDelete: "cascade" }),
    /** Packages path: Σ package qty; allocate path: what the scoped run
     *  allocated (updated after the run — the transfer tx writes 0 first). */
    qty: integer("qty").notNull().default(0),
    /** Packages path: package rows moved; allocate path: 0 (nothing physical). */
    packagesCount: integer("packages_count").notNull().default(0),
    /** Admin username — plain text, no FK (assignee convention: survives
     *  DocPal re-provisioning). */
    actorId: text("actor_id"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    sourceIdx: index("idx_cancel_line_transfers_source").on(t.sourcePickingItemId),
    targetIdx: index("idx_cancel_line_transfers_target").on(t.targetOrderId),
    recordIdx: index("idx_cancel_line_transfers_record").on(t.cancelRecordId),
  })
);

export const putBackTaskItems = pgTable(
  "put_back_task_items",
  {
    id: text("id").primaryKey(),
    putBackTaskId: text("put_back_task_id").notNull().references(() => putBackTasks.id, { onDelete: "cascade" }),
    /** The physical picked unit this row returns — unique: a package is never put back twice. */
    pickingPackageId: text("picking_package_id").notNull().references(() => pickingPackages.id, { onDelete: "cascade" }),
    /** The cancelled line the package was picked for, recorded at ingest.
     *  Anchors the row to its cancel line even after a cancel-line transfer
     *  (spec 2026-12-09-cancel-line-transfer-design.md) re-points
     *  picking_packages at the replacement order's item. NULL on rows
     *  ingested before the column existed (backfilled by migration 0101). */
    pickingItemId: text("picking_item_id"),
    partNo: text("part_no").notNull(),
    wclItemNo: text("wcl_item_no"),
    qty: integer("qty").notNull(),
    dateCode: text("date_code"),
    lotCode: text("lot_code"),
    coo: text("coo"),
    cow: text("cow"),
    /** Where the stock came from (NULL for dock-sourced picks — the operator picks the shelf). */
    shelfCode: text("shelf_code"),
    orgId: integer("org_id"),
    subInventoryCode: text("sub_inventory_code"),
    status: text("status").notNull().default("pending"), // pending | put_back | transferred (moved to a replacement order, never returns to a shelf)
    /** Actual shelf the stock landed on (set on completion). */
    doneShelfCode: text("done_shelf_code"),
    doneAt: timestamp("done_at", { mode: "date" }),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    taskIdx: index("idx_put_back_task_items_task").on(t.putBackTaskId),
    packageUq: uniqueIndex("idx_put_back_task_items_package").on(t.pickingPackageId),
    qtyCheck: check("chk_put_back_task_items_qty", sql`qty > 0`),
  })
);
