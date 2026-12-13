import { index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { now } from "../now.js";
import { users } from "./master.js";

// 手動收貨 shared session (owner 2026-12-08): the manual-receiving task moved
// from PDA-local staging to a server session so several operators can scan
// into the SAME task at once (CN receiving scan's shared-PDA pattern:
// session row lock + scan_revision optimistic concurrency + SSE refresh).
// One OPEN session at a time — anyone opening the page joins it.
export const manualReceivingSessions = pgTable(
  "manual_receiving_sessions",
  {
    id: text("id").primaryKey(),
    status: text("status").notNull().default("open"), // open | completed | cancelled
    /** Task brand lock (first scanned label's brand) — drives the invoice
     *  numbering at completion; scans of another brand are rejected. */
    brand: text("brand"),
    supplierCode: text("supplier_code"),
    scanRevision: integer("scan_revision").notNull().default(0),
    createdBy: text("created_by").notNull().references(() => users.id),
    completedBy: text("completed_by").references(() => users.id),
    completedDate: timestamp("completed_date", { mode: "date" }),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    statusIdx: index("idx_manual_receiving_sessions_status").on(t.status),
  })
);

export const manualReceivingSessionOrders = pgTable(
  "manual_receiving_session_orders",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull().references(() => manualReceivingSessions.id, { onDelete: "cascade" }),
    /** The 訂單號 the operator typed — stored as po_no on the receipt items. */
    orderNo: text("order_no").notNull(),
    createdBy: text("created_by").notNull().references(() => users.id),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderNoUnique: uniqueIndex("idx_manual_receiving_session_orders_no").on(t.sessionId, t.orderNo),
  })
);

export const manualReceivingSessionItems = pgTable(
  "manual_receiving_session_items",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull().references(() => manualReceivingSessions.id, { onDelete: "cascade" }),
    orderId: text("order_id").notNull().references(() => manualReceivingSessionOrders.id, { onDelete: "cascade" }),
    partNo: text("part_no").notNull(),
    wclItemNo: text("wcl_item_no"),
    brand: text("brand"),
    supplierCode: text("supplier_code"),
    qty: integer("qty").notNull(),
    dateCode: text("date_code"),
    lotCode: text("lot_code"),
    coo: text("coo"),
    cow: text("cow"),
    /** The label's decoded supplier serial (owner rule 2026-12-13): raw dedup
     *  applies only to serial-bearing scans — the session-wide raw guard and
     *  the (session, raw) unique index are both serial-conditional. */
    serialNo: text("serial_no"),
    /** The verbatim scanned label — session-wide duplicate guard. */
    raw: text("raw"),
    scannedBy: text("scanned_by").notNull().references(() => users.id),
    /** Soft remove (mis-scan correction) — the row stays for audit and the
     *  duplicate guard ignores removed rows. */
    removedAt: timestamp("removed_at", { mode: "date" }),
    removedBy: text("removed_by").references(() => users.id),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    rawUnique: uniqueIndex("idx_manual_receiving_session_items_raw")
      .on(t.sessionId, t.raw)
      .where(sql`${t.raw} IS NOT NULL AND ${t.serialNo} IS NOT NULL AND ${t.removedAt} IS NULL`),
    sessionIdx: index("idx_manual_receiving_session_items_session").on(t.sessionId),
  })
);
