import { pgTable, text, timestamp, jsonb } from "drizzle-orm/pg-core";
import { now } from "../now.js";

// User-maintained lookup tables for label print rules (spec owner 2026-12-08):
// one row per named mapping, referenced from a rule's print_params `lookups`
// block. key_fields declares WHICH catalog fields build the lookup key
// (one or several — a composite key joined with "|"); the mapped value is
// just the value (scalar, or a flat object for legacy multi-entry rows).
// The admin detail page CRUDs content row-by-row against the declared key
// columns instead of raw JSON.
export const labelMapping = pgTable("label_mapping", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description"),
  keyFields: jsonb("key_fields"),
  content: jsonb("content").notNull(),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});
