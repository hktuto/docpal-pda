CREATE TABLE "internal_transfer_batch_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"transfer_order_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb NOT NULL,
	"promised_order_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "internal_transfer_batch_receipts" ADD CONSTRAINT "internal_transfer_batch_receipts_transfer_order_id_internal_transfer_orders_id_fk" FOREIGN KEY ("transfer_order_id") REFERENCES "public"."internal_transfer_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "internal_transfer_batch_receipts" ADD CONSTRAINT "internal_transfer_batch_receipts_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_internal_transfer_batch_receipts_order" ON "internal_transfer_batch_receipts" USING btree ("transfer_order_id");