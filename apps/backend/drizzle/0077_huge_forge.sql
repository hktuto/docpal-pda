DROP INDEX "idx_pack_scans_order_raw";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_pack_scans_order_raw" ON "pack_scans" USING btree ("picking_order_id","picking_package_id","raw");