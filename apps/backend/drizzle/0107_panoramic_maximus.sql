-- Brand required_fields (spec
-- docs/superpowers/specs/2026-12-17-brand-required-fields-design.md):
-- per-brand REQUIRED batch fields on brand_config — string array of
-- {"date_code","coo","cow","lot_code"}; NULL / empty = no enforcement.
-- Idempotent (pattern of 0105): additive only — safe to re-run.
ALTER TABLE "brand_config" ADD COLUMN IF NOT EXISTS "required_fields" jsonb;
