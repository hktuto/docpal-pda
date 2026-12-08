CREATE TABLE "put_away_cn_scan_events" (
	"id" text PRIMARY KEY NOT NULL,
	"receiving_order_cn_id" text NOT NULL,
	"qty" integer NOT NULL,
	"raw" text,
	"part_no" text,
	"takes" jsonb NOT NULL,
	"serial_no" text,
	"scanned_by" text,
	"scanned_at" timestamp,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "put_away_cn_scan_events" ADD CONSTRAINT "put_away_cn_scan_events_receiving_order_cn_id_receiving_orders_cn_id_fk" FOREIGN KEY ("receiving_order_cn_id") REFERENCES "public"."receiving_orders_cn"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "put_away_cn_scan_events" ADD CONSTRAINT "put_away_cn_scan_events_scanned_by_users_id_fk" FOREIGN KEY ("scanned_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_put_away_cn_scan_events_order" ON "put_away_cn_scan_events" USING btree ("receiving_order_cn_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_put_away_cn_scan_events_order_raw" ON "put_away_cn_scan_events" USING btree ("receiving_order_cn_id","raw") WHERE "put_away_cn_scan_events"."raw" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_put_away_cn_scan_events_order_part_serial" ON "put_away_cn_scan_events" USING btree ("receiving_order_cn_id","part_no","serial_no") WHERE "put_away_cn_scan_events"."raw" IS NULL AND "put_away_cn_scan_events"."serial_no" IS NOT NULL;