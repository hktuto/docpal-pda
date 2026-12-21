-- Idempotent ADD (pattern of 0096): a stale test-DB migration may have
-- already added the column.
ALTER TABLE "label_apply_records" ADD COLUMN IF NOT EXISTS "product_identity" text;
