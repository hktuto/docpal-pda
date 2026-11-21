CREATE TABLE "pack_scans" (
	"id" text PRIMARY KEY NOT NULL,
	"picking_order_id" text NOT NULL,
	"picking_package_id" text NOT NULL,
	"shipping_box_id" text,
	"raw" text NOT NULL,
	"part_no" text NOT NULL,
	"wcl_item_no" text,
	"date_code" text,
	"lot_code" text,
	"coo" text,
	"cow" text,
	"qty" integer NOT NULL,
	"actor_id" text,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pack_scans" ADD CONSTRAINT "pack_scans_picking_order_id_picking_orders_id_fk" FOREIGN KEY ("picking_order_id") REFERENCES "public"."picking_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_scans" ADD CONSTRAINT "pack_scans_picking_package_id_picking_packages_id_fk" FOREIGN KEY ("picking_package_id") REFERENCES "public"."picking_packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_scans" ADD CONSTRAINT "pack_scans_shipping_box_id_shipping_boxes_id_fk" FOREIGN KEY ("shipping_box_id") REFERENCES "public"."shipping_boxes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_pack_scans_order" ON "pack_scans" USING btree ("picking_order_id");--> statement-breakpoint
CREATE INDEX "idx_pack_scans_box" ON "pack_scans" USING btree ("shipping_box_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_pack_scans_order_raw" ON "pack_scans" USING btree ("picking_order_id","raw");