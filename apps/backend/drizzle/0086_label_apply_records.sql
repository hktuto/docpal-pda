-- label_apply_records: one row per printed inner label APPLIED onto the
-- goods (貼標) with pairing verification — spec
-- docs/superpowers/specs/2026-11-28-labeling-apply-verify-design.md
CREATE TABLE IF NOT EXISTS "label_apply_records" (
  "id" text PRIMARY KEY,
  "label_print_id" text NOT NULL REFERENCES "label_prints"("id"),
  "row_index" integer NOT NULL,
  "package_id" text NOT NULL REFERENCES "picking_packages"("id"),
  "product_raw" text,
  "applied_by" text NOT NULL REFERENCES "users"("id"),
  "applied_at" timestamp NOT NULL DEFAULT now(),
  "created_date" timestamp NOT NULL DEFAULT now(),
  "last_update_date" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "label_apply_row_unique" UNIQUE ("label_print_id", "row_index")
);
CREATE INDEX "idx_label_apply_package" ON "label_apply_records" ("package_id");
