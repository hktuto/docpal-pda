import { index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { now } from "../now.js";
import { users } from "./master.js";
import { labelPrints } from "./label-prints.js";
import { pickingPackages } from "./picking.js";

// Label apply records (spec 2026-11-28-labeling-apply-verify-design.md): one
// row per printed inner label APPLIED onto the goods (貼標) with its pairing
// verification. The picking package's label_verified flips true when every
// payload row of that package (across its prints) has an apply record.
export const labelApplyRecords = pgTable(
  "label_apply_records",
  {
    id: text("id").primaryKey(),
    labelPrintId: text("label_print_id").notNull().references(() => labelPrints.id),
    rowIndex: integer("row_index").notNull(),
    packageId: text("package_id").notNull().references(() => pickingPackages.id),
    /** The scanned product-reel identity paired at apply time (raw scan
     *  string; the pairing check compares decoded part keys). */
    productRaw: text("product_raw"),
    appliedBy: text("applied_by").references(() => users.id).notNull(),
    appliedAt: timestamp("applied_at", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    uniqueRow: uniqueIndex("idx_label_apply_print_row").on(t.labelPrintId, t.rowIndex),
    packageIdx: index("idx_label_apply_package").on(t.packageId),
  })
);
