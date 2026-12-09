-- Cancel line transfer audit (spec 2026-12-09-cancel-line-transfer-design.md,
-- enhancement 2026-12-09): one row per transferred cancelled line — packages
-- moved onto the replacement order (packages_count > 0) or released stock
-- allocated onto the target line (packages_count = 0). The picking order
-- detail reads it for the 已轉去 / 接收自 links. Idempotent (remote prod DBs
-- are provisioned by hand — same pattern as 0095/0101).
CREATE TABLE IF NOT EXISTS "cancel_line_transfers" (
	"id" text PRIMARY KEY NOT NULL,
	"cancel_record_id" text NOT NULL,
	"source_picking_item_id" text NOT NULL,
	"target_order_id" text NOT NULL,
	"target_item_id" text NOT NULL,
	"qty" integer DEFAULT 0 NOT NULL,
	"packages_count" integer DEFAULT 0 NOT NULL,
	"actor_id" text,
	"created_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cancel_line_transfers_cancel_record_id_cancel_records_id_fk') THEN
		ALTER TABLE "cancel_line_transfers" ADD CONSTRAINT "cancel_line_transfers_cancel_record_id_cancel_records_id_fk" FOREIGN KEY ("cancel_record_id") REFERENCES "public"."cancel_records"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cancel_line_transfers_source_picking_item_id_picking_items_id_fk') THEN
		ALTER TABLE "cancel_line_transfers" ADD CONSTRAINT "cancel_line_transfers_source_picking_item_id_picking_items_id_fk" FOREIGN KEY ("source_picking_item_id") REFERENCES "public"."picking_items"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cancel_line_transfers_target_order_id_picking_orders_id_fk') THEN
		ALTER TABLE "cancel_line_transfers" ADD CONSTRAINT "cancel_line_transfers_target_order_id_picking_orders_id_fk" FOREIGN KEY ("target_order_id") REFERENCES "public"."picking_orders"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cancel_line_transfers_target_item_id_picking_items_id_fk') THEN
		ALTER TABLE "cancel_line_transfers" ADD CONSTRAINT "cancel_line_transfers_target_item_id_picking_items_id_fk" FOREIGN KEY ("target_item_id") REFERENCES "public"."picking_items"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cancel_line_transfers_source" ON "cancel_line_transfers" USING btree ("source_picking_item_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cancel_line_transfers_target" ON "cancel_line_transfers" USING btree ("target_order_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cancel_line_transfers_record" ON "cancel_line_transfers" USING btree ("cancel_record_id");
