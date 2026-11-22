-- Journal-registered replay of the hand-written 0027 hotfix (never added to
-- _journal.json, so fresh databases missed the columns; IF NOT EXISTS keeps
-- it idempotent for every environment that already has them).
ALTER TABLE "internal_transfer_items" ADD COLUMN IF NOT EXISTS "po_no" text;--> statement-breakpoint
ALTER TABLE "internal_transfer_orders" ADD COLUMN IF NOT EXISTS "customer_name" text;
