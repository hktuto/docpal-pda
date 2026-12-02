CREATE TABLE "brand_config" (
	"id" text PRIMARY KEY NOT NULL,
	"brand" text NOT NULL,
	"barcode_types" text[],
	"outdated_limit_months" integer,
	"date_code_format" text,
	"remark" text,
	"creation_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "brand_config_brand_unique" UNIQUE("brand")
);
--> statement-breakpoint
CREATE TABLE "qr_code_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"brand_config_id" text NOT NULL,
	"name" text NOT NULL,
	"qr_template" text NOT NULL,
	"qr_template_config" jsonb,
	"qr_type" text,
	"qty_encoding" text,
	"date_code_encoding" text,
	"priority" integer DEFAULT 1 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"creation_date" timestamp DEFAULT now() NOT NULL,
	"last_update_date" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "supplier_profiles" ADD COLUMN "qr_profile_id" text;--> statement-breakpoint
ALTER TABLE "qr_code_profiles" ADD CONSTRAINT "qr_code_profiles_brand_config_id_brand_config_id_fk" FOREIGN KEY ("brand_config_id") REFERENCES "public"."brand_config"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_profiles" ADD CONSTRAINT "supplier_profiles_qr_profile_id_qr_code_profiles_id_fk" FOREIGN KEY ("qr_profile_id") REFERENCES "public"."qr_code_profiles"("id") ON DELETE no action ON UPDATE no action;