-- Apply-list supersede semantics (2026-12-08): batch/inline/reprint marker.
ALTER TABLE "label_prints" ADD COLUMN IF NOT EXISTS "print_mode" text;
