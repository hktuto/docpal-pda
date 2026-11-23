CREATE TABLE "packaging_box_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"picking_order_id" text NOT NULL,
	"box_id" text NOT NULL,
	"box_size" text NOT NULL,
	"net_weight" real NOT NULL,
	"gross_weight" real NOT NULL,
	"coo" text,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "packaging_box_entries" ADD CONSTRAINT "packaging_box_entries_picking_order_id_picking_orders_id_fk" FOREIGN KEY ("picking_order_id") REFERENCES "public"."picking_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "packaging_box_entries" ADD CONSTRAINT "packaging_box_entries_box_id_shipping_boxes_id_fk" FOREIGN KEY ("box_id") REFERENCES "public"."shipping_boxes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_packaging_box_entries_order_box" ON "packaging_box_entries" USING btree ("picking_order_id","box_id");--> statement-breakpoint
CREATE INDEX "idx_packaging_box_entries_box" ON "packaging_box_entries" USING btree ("box_id");--> statement-breakpoint
