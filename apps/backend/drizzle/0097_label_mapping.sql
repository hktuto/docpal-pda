-- User-maintained lookup tables for label print rules (owner 2026-12-08).
-- key_fields: the catalog fields that build the lookup key (composite keys
-- joined with "|"); content is a flat map of that key → value.
CREATE TABLE "label_mapping" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"key_fields" jsonb,
	"content" jsonb NOT NULL,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "label_mapping_name_unique" UNIQUE("name")
);
