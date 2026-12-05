import { sql } from "drizzle-orm";
import { check, pgTable, text, integer, boolean, timestamp, jsonb } from "drizzle-orm/pg-core";
import { now } from "../now.js";

// Admin-managed rules that decide which print template a label print uses.
// conditions: { combinator: "and"|"or", conditions: [{ field, operator, value }] }
// — field ∈ org_id|sub_inventory|supplier|order_no|order_type|customer, operator ∈ eq|match
// (glob, `*` = any sequence), value non-empty string (org_id numeric).
// priority: first matching active rule wins (ascending).
// print_params (spec 2026-12-02-label-print-field-mapping-design): param name →
// expression string over the field catalog ("[field]", "[field(transform,arg)]",
// literal text). NULL/empty = code-converter fallback (unchanged behavior).
// chunking is a print-time request parameter, NOT stored here.
export const labelPrintRules = pgTable(
  "label_print_rules",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    labelType: text("label_type").notNull(), // carton | item_box | item
    conditions: jsonb("conditions").notNull(),
    printTemplateId: text("print_template_id").notNull(), // upstream print-service template slug
    // internal = we print; external = the customer provides the label (no print
    // button); auto_machine = the auto labeling machine prints it (2026-11-12).
    labelSource: text("label_source").notNull().default("internal"),
    // Admin-maintained field mapping (對照表): param name → expression. When
    // present, the mapping engine builds the rows (spec
    // 2026-12-02-label-print-field-mapping-design); absent → code converters.
    printParams: jsonb("print_params"),
    // Label verify settings (spec 2026-12-04-label-verify-template-decode-
    // design): { fields: [{key, role?}], template, codeField?, codeType? }.
    // NULL = legacy raw-exact-match pairing (labelRawOf); rules opt in one by
    // one through the admin editor (mandatory sample trial parse).
    verifyConfig: jsonb("verify_config"),
    priority: integer("priority").notNull().default(100),
    active: boolean("active").notNull().default(true),
    remark: text("remark"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    labelSourceCheck: check(
      "chk_label_print_rules_label_source",
      sql`label_source IN ('internal', 'external', 'auto_machine')`
    ),
  })
);
