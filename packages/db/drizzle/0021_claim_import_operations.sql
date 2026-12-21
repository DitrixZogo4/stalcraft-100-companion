CREATE TABLE "claim_import_operation_rows" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"operation_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"claim_key" text,
	"status" text NOT NULL,
	"claim_id" uuid,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "claim_import_operation_rows_row_number_chk" CHECK ("claim_import_operation_rows"."row_number" >= 1),
	CONSTRAINT "claim_import_operation_rows_status_chk" CHECK ("claim_import_operation_rows"."status" in ('success', 'failed', 'not_processed')),
	CONSTRAINT "claim_import_operation_rows_success_claim_chk" CHECK ("claim_import_operation_rows"."status" <> 'success' or "claim_import_operation_rows"."claim_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "claim_import_operations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"account_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"request_digest" text NOT NULL,
	"format" text NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"report" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "claim_import_operations_status_chk" CHECK ("claim_import_operations"."status" in ('in_progress', 'completed', 'aborted')),
	CONSTRAINT "claim_import_operations_format_chk" CHECK ("claim_import_operations"."format" in ('json', 'yaml')),
	CONSTRAINT "claim_import_operations_digest_chk" CHECK (length("claim_import_operations"."request_digest") = 64),
	CONSTRAINT "claim_import_operations_report_chk" CHECK (("claim_import_operations"."status" = 'in_progress' and "claim_import_operations"."report" is null) or ("claim_import_operations"."status" <> 'in_progress' and "claim_import_operations"."report" is not null))
);
--> statement-breakpoint
ALTER TABLE "claim_import_operation_rows" ADD CONSTRAINT "claim_import_operation_rows_operation_id_claim_import_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."claim_import_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_import_operation_rows" ADD CONSTRAINT "claim_import_operation_rows_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_import_operations" ADD CONSTRAINT "claim_import_operations_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "claim_import_operation_rows_operation_row_uq" ON "claim_import_operation_rows" USING btree ("operation_id","row_number");--> statement-breakpoint
CREATE INDEX "claim_import_operation_rows_claim_idx" ON "claim_import_operation_rows" USING btree ("claim_id");--> statement-breakpoint
CREATE UNIQUE INDEX "claim_import_operations_account_key_uq" ON "claim_import_operations" USING btree ("account_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "claim_import_operations_account_created_idx" ON "claim_import_operations" USING btree ("account_id","created_at" DESC NULLS LAST);