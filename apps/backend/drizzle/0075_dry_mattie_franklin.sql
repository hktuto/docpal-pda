ALTER TABLE "pack_scans" ALTER COLUMN "shipping_box_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "picking_orders" ADD COLUMN "pack_confirmed_at" timestamp;--> statement-breakpoint
ALTER TABLE "picking_orders" ADD COLUMN "pack_confirmed_by" text;