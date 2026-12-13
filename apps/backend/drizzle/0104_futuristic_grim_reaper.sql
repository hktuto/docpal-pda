-- Raw-dedup scope change (owner 2026-12-13, OKAYA case): raw dedup applies
-- ONLY to scans that decoded a serial — serial-less brands (OKAYA) print two
-- different reels with byte-identical raw strings, so the plain (…, raw)
-- unique guards false-rejected the second physical reel. Every raw unique
-- index gains `serial_no IS NOT NULL` (pattern already shipped for
-- receiving_cn_scan_events in 0088); the code pre-checks gate the same way
-- and the remaining-qty cap stays the over-receipt protection. pack_scans +
-- manual_receiving_session_items gain a serial_no column to make their guards
-- serial-conditional. 0088's index already matches — untouched here.
-- Idempotent (pattern of 0098/0097/0100): DROP IF EXISTS + re-CREATE and
-- ADD COLUMN IF NOT EXISTS — safe to re-run against any DB lineage.
DROP INDEX IF EXISTS "idx_receiving_scan_labels_order_raw";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_put_away_cn_scan_events_order_raw";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_pack_scans_order_raw";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_shelf_box_items_raw";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_manual_receiving_session_items_raw";--> statement-breakpoint
ALTER TABLE "pack_scans" ADD COLUMN IF NOT EXISTS "serial_no" text;--> statement-breakpoint
ALTER TABLE "manual_receiving_session_items" ADD COLUMN IF NOT EXISTS "serial_no" text;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_receiving_scan_labels_order_raw" ON "receiving_scan_labels" USING btree ("receiving_order_id","raw") WHERE "receiving_scan_labels"."raw" IS NOT NULL AND "receiving_scan_labels"."serial_no" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_put_away_cn_scan_events_order_raw" ON "put_away_cn_scan_events" USING btree ("receiving_order_cn_id","raw") WHERE "put_away_cn_scan_events"."raw" IS NOT NULL AND "put_away_cn_scan_events"."serial_no" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_pack_scans_order_raw" ON "pack_scans" USING btree ("picking_order_id","picking_package_id","raw") WHERE "pack_scans"."serial_no" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_shelf_box_items_raw" ON "shelf_box_items" USING btree ("raw") WHERE "shelf_box_items"."raw" IS NOT NULL AND "shelf_box_items"."serial_no" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_manual_receiving_session_items_raw" ON "manual_receiving_session_items" USING btree ("session_id","raw") WHERE "manual_receiving_session_items"."raw" IS NOT NULL AND "manual_receiving_session_items"."serial_no" IS NOT NULL AND "manual_receiving_session_items"."removed_at" IS NULL;
