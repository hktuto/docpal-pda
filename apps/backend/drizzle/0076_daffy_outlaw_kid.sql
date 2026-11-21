-- Pack-at-verify phase 2 (2026-11-21): measuring_finished ≡ picking_finished
-- post-phase-1 (nothing flips to it anymore); flip stragglers before the
-- code drops the enum value.
UPDATE "picking_orders" SET "status" = 'picking_finished', "last_update_date" = now() WHERE "status" = 'measuring_finished';--> statement-breakpoint
ALTER TABLE "box_size_list" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "net_weight_formula" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "box_size_list" CASCADE;--> statement-breakpoint
DROP TABLE "net_weight_formula" CASCADE;--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP CONSTRAINT "shipping_boxes_source_shelf_box_id_shelf_boxes_id_fk";
--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "gross_weight";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "net_weight";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "destination_country";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "box_size";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "source_shelf_box_id";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "assignee";