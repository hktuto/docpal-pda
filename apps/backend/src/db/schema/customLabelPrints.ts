import { index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { now } from "../now.js";

// Custom Print Label print archive (owner 2026-12-09): one row per uploaded
// batch. The order_no is the lock — re-uploading an order whose batch is
// archived is rejected (409) until the old record is deleted, so a repeat
// upload never burns fresh weekly serials silently. A same-content-hash
// upload reuses the archived payload (REEL NO / QR serials stay identical
// across reprints); range prints and PDF downloads subset the stored payload.
// payload = the full printingParams source {smalllabel[], boxLabels[]} exactly
// as the admin page sent it to /print/dynamic (small = a4-lwxy-3-4 paged
// client-side, box = rohs-7 per box).
//
// Payload v2 (engine flow, owner 2026-12-23): version-tagged
// {version:2, header, rows, overrides, inner, outer} — built by the
// customLabelEngine from the label_print_rules picked in the confirm dialog
// (rule + template ids also lifted into the columns below); rows are the
// MPQ-chunked cell-edit contexts and inner/outer carry the rendered
// printingParams plus the seq_counters reservations, so a reprint reoutputs
// as-is and a row-count-changing edit appends fresh serials. Legacy rows
// (payload without version) keep the hardcoded a4-lwxy-3-4 / rohs-7 reprint
// path and are never migrated.
export const customLabelPrints = pgTable(
  "custom_label_prints",
  {
    id: text("id").primaryKey(),
    /** Every 單號 in the uploaded CSV (a truck manifest spans several). */
    orderNos: text("order_nos").array().notNull(),
    /** SHA-256 of the canonical parsed rows — the reuse key. */
    contentHash: text("content_hash").notNull(),
    filename: text("filename"),
    payload: jsonb("payload").notNull(),
    /** 內箱 / 外箱 rule + template picked in the confirm dialog (v2 only). */
    innerRuleId: text("inner_rule_id"),
    outerRuleId: text("outer_rule_id"),
    innerTemplateId: text("inner_template_id"),
    outerTemplateId: text("outer_template_id"),
    /** First weekly serial reserved for this batch (custom_label_weekly_serial). */
    serialStart: integer("serial_start").notNull(),
    /** Number of small labels in the batch (= serials consumed). */
    labelCount: integer("label_count").notNull(),
    createdBy: text("created_by").notNull(),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    hashIdx: index("idx_custom_label_prints_hash").on(t.contentHash),
    // Array-overlap lookups (any stored order_no blocks a new batch).
    orderNosIdx: index("idx_custom_label_prints_order_nos").using("gin", sql`order_nos`),
  })
);
