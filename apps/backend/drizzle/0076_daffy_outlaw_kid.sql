-- Pack-at-verify phase 2 (2026-11-21): measuring_finished ≡ picking_finished
-- post-phase-1 (nothing flips to it anymore); flip stragglers before the
-- code drops the enum value.
UPDATE "picking_orders" SET "status" = 'picking_finished', "last_update_date" = now() WHERE "status" = 'measuring_finished';--> statement-breakpoint
-- box_size_list / net_weight_formula are KEPT (operator decision 2026-11-22:
-- the masters are still needed after the measuring flow retires). DBs that
-- already ran the original 0076 get them back manually from
-- /tmp/box_size_backup_20261122.sql.
ALTER TABLE "shipping_boxes" DROP CONSTRAINT "shipping_boxes_source_shelf_box_id_shelf_boxes_id_fk";
--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "gross_weight";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "net_weight";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "destination_country";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "box_size";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "source_shelf_box_id";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "assignee";