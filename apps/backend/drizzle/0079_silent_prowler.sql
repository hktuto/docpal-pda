-- Transfer-promise direct pick (2026-11-23): links a diverted
-- internal_transfer_packages row to the picking package that consumed it —
-- the marker that excludes diverted qty from the transfer finish's
-- materialization and drives the picking-side reversal.
ALTER TABLE "internal_transfer_packages" ADD COLUMN "picking_package_id" text;--> statement-breakpoint
ALTER TABLE "internal_transfer_packages" ADD CONSTRAINT "internal_transfer_packages_picking_package_id_picking_packages_id_fk" FOREIGN KEY ("picking_package_id") REFERENCES "public"."picking_packages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_internal_transfer_packages_picking_package" ON "internal_transfer_packages" ("picking_package_id");
