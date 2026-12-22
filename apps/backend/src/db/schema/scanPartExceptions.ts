import { pgTable, text, integer, boolean, timestamp, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { now } from "../now.js";

// Scan part-identity exception map (spec 2026-12-22-scan-part-exceptions-design.md,
// owner decision 2026-12-22): QR labels whose decoded part key (part_no /
// wcl_item_no) matches NO parts-master row — long-tail 1:1 identities the
// sync never carries. Admins add one row per exception ("source key → target
// wcl_item_no", PURELY MANUAL — no automatic learning); the scan flows try
// this table as the LAST net after every normal resolver (NCC drawno / TE
// candidates) and before failing with part_not_found / no_match.
//
// source_key is stored ALREADY NORMALIZED (normalizePartNo, decode/codecs.ts
// — whitespace stripped, uppercased, TE AMP(...) unwrapped) so lookups are a
// plain equality against the normalized scan key. target_key must normalize
// onto ≥1 existing parts.wcl_item_no row — enforced at save time by the
// backend (an FK is impossible: wcl_item_no is not unique on upstream-synced
// DBs). active=false retires a mapping (soft-off, never physically deleted).
export const scanPartExceptions = pgTable("scan_part_exceptions", {
  id: text("id").primaryKey(),
  // Which scan group the source key came from: 'wcl_item_no' (the label's
  // WCL item no group / derived <brand>/<mpn>) or 'part_no' (the bare MPN).
  keyType: text("key_type").notNull(),
  // The scanned identity as normalized (lookup key — exact match only, no
  // substring/fuzzy).
  sourceKey: text("source_key").notNull(),
  // The parts.wcl_item_no this identity maps to.
  targetKey: text("target_key").notNull(),
  // Optional brand of the target part (auto-filled from the parts row at
  // save; display/review aid only — matching never reads it).
  brand: text("brand"),
  note: text("note"),
  // Soft-off flag — retired mappings stay visible for review.
  active: boolean("active").notNull().default(true),
  // How many scans this mapping has served (incremented in the same tx that
  // consumes the hit).
  useCount: integer("use_count").notNull().default(0),
  lastUsedDate: timestamp("last_used_date", { mode: "date", withTimezone: true }),
  createdBy: text("created_by").notNull(),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  updatedBy: text("updated_by"),
}, (t) => [
  // One ACTIVE mapping per source key — a scan identity must resolve to
  // exactly one target (partial index: inactive rows don't block re-adding).
  uniqueIndex("scan_part_exceptions_source_key_active_uq").on(t.sourceKey).where(sql`active`),
  // Plain lookup index for the scan-time exact match.
  index("scan_part_exceptions_source_key_idx").on(t.sourceKey),
  check("chk_scan_part_exceptions_key_type", sql`key_type IN ('part_no', 'wcl_item_no')`),
]);
