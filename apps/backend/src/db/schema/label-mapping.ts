import { pgTable, text, timestamp, jsonb } from "drizzle-orm/pg-core";
import { now } from "../now.js";

// User-maintained lookup tables for label print rules (spec owner 2026-12-08):
// one row per named mapping, referenced from a rule's print_params `lookups`
// block. key_field declares the catalog field the content keys join on
// (wcl_item_no / part_no); fields declares the value entries each content
// object carries — the admin detail page CRUDs content row-by-row against
// this shape instead of raw JSON. content stays a flat jsonb map; when
// `fields` is set every value must be a flat object keyed by those names.
export const labelMapping = pgTable("label_mapping", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description"),
  keyField: text("key_field"),
  fields: jsonb("fields"),
  content: jsonb("content").notNull(),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});
