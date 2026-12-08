import { pgTable, text, timestamp, jsonb } from "drizzle-orm/pg-core";
import { now } from "../now.js";

// User-maintained lookup tables for label print rules (spec owner 2026-12-08):
// one row per named mapping, referenced from a rule's print_params `lookups`
// block. content is a flat jsonb map — key = the business key a rule joins on
// (wcl_item_no / part_no), value = a string or a flat object of strings (one
// row can feed several virtual fields via a `field` selector).
export const labelMapping = pgTable("label_mapping", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description"),
  content: jsonb("content").notNull(),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});
