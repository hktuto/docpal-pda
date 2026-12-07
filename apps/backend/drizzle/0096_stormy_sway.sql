-- Idempotent ADD: a stale test-DB migration (the pre-regeneration 0096 draft)
-- already added the columns (pattern of 0002/0006/0007/0092).
ALTER TABLE "picking_packages" ADD COLUMN IF NOT EXISTS "reel_identity" text;--> statement-breakpoint
ALTER TABLE "label_apply_records" ADD COLUMN IF NOT EXISTS "label_identity" text;
