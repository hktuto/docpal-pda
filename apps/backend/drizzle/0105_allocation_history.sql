-- Allocation history archive (owner decision 2026-12-13, plan A): one row per
-- deleted allocation — or per shrunk-away qty portion — written by every
-- release / steal / wipe / scan-consumption site inside its own transaction
-- (src/db/allocationHistory.ts). Denormalized display fields (part/shelf/lot/
-- date-code/COO/COW) keep released/picked lines readable in the admin picking
-- detail even after the allocations row (and later its source rows) are gone.
-- `id` is a fresh gen_random_uuid() (NOT the allocation id — allocation_id
-- keeps the original for tracing). No FKs: history must survive the deletion
-- of the rows it references.
-- Idempotent (pattern of 0097/0100/0103): additive only — safe to re-run
-- against any DB lineage.
CREATE TABLE IF NOT EXISTS "allocation_history" (
	"id" text PRIMARY KEY NOT NULL,
	"allocation_id" text NOT NULL,
	"picking_order_id" text NOT NULL,
	"picking_item_id" text NOT NULL,
	"qty" integer NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"inventory_lot_id" text,
	"receiving_invoice_item_id" text,
	"receiving_order_id" text,
	"internal_transfer_item_id" text,
	"part_no" text,
	"shelf_code" text,
	"lot_code" text,
	"date_code" text,
	"coo" text,
	"cow" text,
	"reason" text NOT NULL,
	"actor_id" text,
	"archived_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_allocation_history_picking_item" ON "allocation_history" USING btree ("picking_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_allocation_history_picking_order" ON "allocation_history" USING btree ("picking_order_id");
