CREATE TABLE "scan_part_exceptions" (
	"id" text PRIMARY KEY NOT NULL,
	"key_type" text NOT NULL,
	"source_key" text NOT NULL,
	"target_key" text NOT NULL,
	"brand" text,
	"note" text,
	"active" boolean DEFAULT true NOT NULL,
	"use_count" integer DEFAULT 0 NOT NULL,
	"last_used_date" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "chk_scan_part_exceptions_key_type" CHECK (key_type IN ('part_no', 'wcl_item_no'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "scan_part_exceptions_source_key_active_uq" ON "scan_part_exceptions" USING btree ("source_key") WHERE active;--> statement-breakpoint
CREATE INDEX "scan_part_exceptions_source_key_idx" ON "scan_part_exceptions" USING btree ("source_key");--> statement-breakpoint
-- Table-change feed for the external sync service (pattern of
-- sub_inventory_share_members in the 0000 baseline; the notify FUNCTION is
-- created there).
CREATE OR REPLACE TRIGGER sync_events_notify AFTER INSERT OR UPDATE OR DELETE ON "scan_part_exceptions" FOR EACH ROW EXECUTE FUNCTION sync_events_notify();