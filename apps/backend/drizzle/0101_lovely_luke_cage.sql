-- Cancel line transfer (spec 2026-12-09-cancel-line-transfer-design.md):
-- anchor each put-back row to the cancelled line it came from, so the line
-- grouping survives the transfer re-pointing picking_packages at the
-- replacement order's item. Idempotent (remote prod DBs are provisioned by
-- hand — same pattern as 0095/0099).
ALTER TABLE "put_back_task_items" ADD COLUMN IF NOT EXISTS "picking_item_id" text;
--> statement-breakpoint
-- Backfill pre-column rows: nothing could have been transferred before this
-- feature, so the package still points at its cancelled item.
UPDATE "put_back_task_items" pbi
SET "picking_item_id" = pp."picking_item_id"
FROM "picking_packages" pp
WHERE pp."id" = pbi."picking_package_id" AND pbi."picking_item_id" IS NULL;
