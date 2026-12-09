-- Custom Print Label print archive (owner 2026-12-09, spec
-- docs/superpowers/specs/2026-12-09-custom-label-print-archive-design.md):
-- one row per uploaded batch; order_no lock + same-hash payload reuse.
-- Idempotent (pattern of 0097/0100): additive only — no wipe, no data
-- migration, safe to re-run against any DB lineage.
CREATE TABLE IF NOT EXISTS "custom_label_prints" (
	"id" text PRIMARY KEY NOT NULL,
	"order_nos" text[] NOT NULL,
	"content_hash" text NOT NULL,
	"filename" text,
	"payload" jsonb NOT NULL,
	"serial_start" integer NOT NULL,
	"label_count" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_custom_label_prints_hash" ON "custom_label_prints" USING btree ("content_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_custom_label_prints_order_nos" ON "custom_label_prints" USING gin (order_nos);
