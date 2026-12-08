CREATE TABLE IF NOT EXISTS "manual_receiving_session_items" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"order_id" text NOT NULL,
	"part_no" text NOT NULL,
	"wcl_item_no" text,
	"brand" text,
	"supplier_code" text,
	"qty" integer NOT NULL,
	"date_code" text,
	"lot_code" text,
	"coo" text,
	"cow" text,
	"raw" text,
	"scanned_by" text NOT NULL,
	"removed_at" timestamp,
	"removed_by" text,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "manual_receiving_session_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"order_no" text NOT NULL,
	"created_by" text NOT NULL,
	"created_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "manual_receiving_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"brand" text,
	"supplier_code" text,
	"scan_revision" integer DEFAULT 0 NOT NULL,
	"created_by" text NOT NULL,
	"completed_by" text,
	"completed_date" timestamp,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_session_items_session_id_manual_receiving_sessions_id_fk') THEN
		ALTER TABLE "manual_receiving_session_items" ADD CONSTRAINT "manual_receiving_session_items_session_id_manual_receiving_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."manual_receiving_sessions"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_session_items_order_id_manual_receiving_session_orders_id_fk') THEN
		ALTER TABLE "manual_receiving_session_items" ADD CONSTRAINT "manual_receiving_session_items_order_id_manual_receiving_session_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."manual_receiving_session_orders"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_session_items_scanned_by_users_id_fk') THEN
		ALTER TABLE "manual_receiving_session_items" ADD CONSTRAINT "manual_receiving_session_items_scanned_by_users_id_fk" FOREIGN KEY ("scanned_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_session_items_removed_by_users_id_fk') THEN
		ALTER TABLE "manual_receiving_session_items" ADD CONSTRAINT "manual_receiving_session_items_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_session_orders_session_id_manual_receiving_sessions_id_fk') THEN
		ALTER TABLE "manual_receiving_session_orders" ADD CONSTRAINT "manual_receiving_session_orders_session_id_manual_receiving_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."manual_receiving_sessions"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_session_orders_created_by_users_id_fk') THEN
		ALTER TABLE "manual_receiving_session_orders" ADD CONSTRAINT "manual_receiving_session_orders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_sessions_created_by_users_id_fk') THEN
		ALTER TABLE "manual_receiving_sessions" ADD CONSTRAINT "manual_receiving_sessions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manual_receiving_sessions_completed_by_users_id_fk') THEN
		ALTER TABLE "manual_receiving_sessions" ADD CONSTRAINT "manual_receiving_sessions_completed_by_users_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_manual_receiving_session_items_raw" ON "manual_receiving_session_items" USING btree ("session_id","raw") WHERE "manual_receiving_session_items"."raw" IS NOT NULL AND "manual_receiving_session_items"."removed_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_manual_receiving_session_items_session" ON "manual_receiving_session_items" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_manual_receiving_session_orders_no" ON "manual_receiving_session_orders" USING btree ("session_id","order_no");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_manual_receiving_sessions_status" ON "manual_receiving_sessions" USING btree ("status");