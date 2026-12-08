-- User-maintained lookup tables for label print rules (owner 2026-12-08).
-- key_fields: the catalog fields that build the lookup key (composite keys
-- joined with "|"); content is a flat map of that key → value.
-- Idempotent (pattern of 0002/0006/0092/0096): the earlier 0097/0098 drafts
-- were applied to some dev DBs before the squash — CREATE IF NOT EXISTS +
-- column adds/drops bring every lineage to the same final shape.
CREATE TABLE IF NOT EXISTS "label_mapping" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"key_fields" jsonb,
	"content" jsonb NOT NULL,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "label_mapping_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "label_mapping" ADD COLUMN IF NOT EXISTS "key_fields" jsonb;
--> statement-breakpoint
ALTER TABLE "label_mapping" DROP COLUMN IF NOT EXISTS "key_field";
--> statement-breakpoint
ALTER TABLE "label_mapping" DROP COLUMN IF NOT EXISTS "fields";