-- picking_items.cust_po_number already exists on the live DBs
-- (HK 192.168.3.99 / SZ 192.168.6.99 / SH 192.168.36.99) — added by hand
-- ahead of the repo. Idempotent ADD so the migration is a no-op there
-- (pattern of 0095).
ALTER TABLE "picking_items" ADD COLUMN IF NOT EXISTS "cust_po_number" varchar;
