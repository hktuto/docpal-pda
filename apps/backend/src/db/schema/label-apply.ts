import { index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { now } from "../now.js";
import { users } from "./master.js";
import { labelPrints } from "./label-prints.js";
import { pickingPackages } from "./picking.js";

// Label apply records (spec 2026-11-28-labeling-apply-verify-design.md): one
// row per printed inner label APPLIED onto the goods (貼標) with its pairing
// verification. The picking package's label_verified flips true when every
// payload row of that package (across its prints) has an apply record.
// Since 2026-12-04 the label linkage is nullable: an external (customer)
// label verify writes a NULL-pair row keyed by package only — several per
// package are allowed (the qty budget, not a unique constraint, drives
// completion; spec 2026-12-04-label-verify-template-decode-design.md).
export const labelApplyRecords = pgTable(
  "label_apply_records",
  {
    id: text("id").primaryKey(),
    labelPrintId: text("label_print_id").references(() => labelPrints.id),
    rowIndex: integer("row_index"),
    packageId: text("package_id").notNull().references(() => pickingPackages.id),
    /** The scanned product-reel identity paired at apply time (raw scan
     *  string; the pairing check compares decoded part keys). */
    productRaw: text("product_raw"),
    /** Qty credited by this apply (the payload row's qty for internal
     *  applies; the parsed label qty for external ones — the per-package
     *  budget completion sums it; spec 2026-12-04). NULL on legacy rows. */
    qty: integer("qty"),
    /** Composite reel-label identity (2026-12 KOA duplicate-scan fix):
     *  "part|LOT|SERIAL|qty" (buildReelIdentity) — the external budget branch
     *  dedupes on this so re-scanning one physical label never double-credits
     *  the budget. NULL for internal applies (their uniqueness rides the
     *  payload-row linkage) and applies without a full decoded identity. */
    labelIdentity: text("label_identity"),
    /** Composite PRODUCT-reel identity (owner 2026-12-21): "part|LOT|SERIAL"
     *  (buildProductReelIdentity — three segments, empty-lot sentinel, no qty;
     *  serial 唔全單唯一 so the pair needs part+lot+serial). The external
     *  pairing branch dedupes on this so re-scanning one product reel never
     *  pairs a second label against it (409 product_already_paired). NULL on
     *  internal applies (multi-label-per-reel is legitimate there) and
     *  applies whose product raw decodes no serial. */
    productIdentity: text("product_identity"),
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
