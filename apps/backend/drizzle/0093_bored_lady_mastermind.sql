ALTER TABLE "label_apply_records" ALTER COLUMN "label_print_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "label_apply_records" ALTER COLUMN "row_index" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "label_print_rules" ADD COLUMN "verify_config" jsonb;