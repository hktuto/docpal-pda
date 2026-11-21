ALTER TABLE "verify_tasks" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "verify_tasks" CASCADE;--> statement-breakpoint
ALTER TABLE "picking_tasks" DROP CONSTRAINT "chk_picking_tasks_step";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "status";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "carton_label_verified";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "carton_label_verified_at";--> statement-breakpoint
ALTER TABLE "shipping_boxes" DROP COLUMN "carton_label_verified_by";--> statement-breakpoint
ALTER TABLE "picking_tasks" ADD CONSTRAINT "chk_picking_tasks_step" CHECK (step IN ('labeling', 'label-printing', 'pack', 'packaging'));