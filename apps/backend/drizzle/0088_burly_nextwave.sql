ALTER TABLE "receiving_cn_scan_events" ADD COLUMN "client_scan_id" text;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ADD COLUMN "request_hash" text;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ADD COLUMN "serial_no" text;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ADD COLUMN "source" text;--> statement-breakpoint
UPDATE "receiving_cn_scan_events" SET "source" = CASE WHEN "raw" IS NULL THEN 'manual' ELSE 'scan' END;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ALTER COLUMN "source" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ADD COLUMN "over_qty" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ADD COLUMN "removed_at" timestamp;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ADD COLUMN "removed_by" text;--> statement-breakpoint
ALTER TABLE "receiving_orders_cn" ADD COLUMN "scan_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "receiving_cn_scan_events" ADD CONSTRAINT "receiving_cn_scan_events_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_receiving_cn_scan_events_order_client_scan" ON "receiving_cn_scan_events" USING btree ("order_id","client_scan_id") WHERE "receiving_cn_scan_events"."client_scan_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_receiving_cn_scan_events_order_serial_raw" ON "receiving_cn_scan_events" USING btree ("order_id","raw") WHERE "receiving_cn_scan_events"."raw" IS NOT NULL AND "receiving_cn_scan_events"."serial_no" IS NOT NULL AND "receiving_cn_scan_events"."removed_at" IS NULL;