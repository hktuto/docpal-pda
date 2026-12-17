import { pgTable, text, timestamp, jsonb } from "drizzle-orm/pg-core";
import { now } from "../now.js";

// User-maintained lookup tables for label print rules (spec owner 2026-12-08):
// one row per named mapping, referenced from a rule's print_params `lookups`
// block. key_fields declares WHICH catalog fields build the lookup key
// (one or several — a composite key joined with "|"); the mapped value is
// just the value (scalar, or a flat object for legacy multi-entry rows).
// The admin detail page CRUDs content row-by-row against the declared key
// columns instead of raw JSON.
//
// value_fields (owner 2026-12-18, multi-field values): optional declaration
// of the per-key value entry names, in display order. A table WITH a
// declaration is multi-field mode — every content value must be a flat
// object keyed ⊆ value_fields (the admin detail page renders one value
// column per declared field). A table WITHOUT one stays scalar mode
// (string/number values, or legacy flat objects). The engine is untouched:
// resolveLabelLookup already picks one entry from an object value via the
// lookups `field` picker.
export const labelMapping = pgTable("label_mapping", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description"),
  keyFields: jsonb("key_fields"),
  valueFields: jsonb("value_fields"),
  content: jsonb("content").notNull(),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});
