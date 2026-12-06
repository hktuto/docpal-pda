-- picking_items.cust_part_no + sync_events.processed already exist on the
-- live DBs (HK 192.168.3.99 / SZ 192.168.6.99 / SH 192.168.36.99 + local dev)
-- — both were added by hand ahead of the repo (schema drift found 2026-12-19
-- by diffing the 0094 snapshot against the remote information_schema).
-- Idempotent ADD so the migration is a no-op there (pattern of 0002/0006/0007/0092).
ALTER TABLE "picking_items" ADD COLUMN IF NOT EXISTS "cust_part_no" varchar;--> statement-breakpoint
ALTER TABLE "sync_events" ADD COLUMN IF NOT EXISTS "processed" smallint;
