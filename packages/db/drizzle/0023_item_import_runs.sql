-- Durable, owner-scoped state for long-running EXBO dataset previews.
ALTER TYPE "job_type" ADD VALUE IF NOT EXISTS 'item_import' BEFORE 'other';

CREATE TABLE "item_import_runs" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
  "account_id" uuid NOT NULL,
  "source_id" uuid NOT NULL,
  "queue_job_id" text,
  "status" text DEFAULT 'queued' NOT NULL,
  "preview" jsonb,
  "error_code" text,
  "error_message" text,
  "attempts" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "started_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  CONSTRAINT "item_import_runs_status_chk" CHECK ("status" in ('queued', 'running', 'succeeded', 'failed')),
  CONSTRAINT "item_import_runs_attempts_chk" CHECK ("attempts" >= 0),
  CONSTRAINT "item_import_runs_success_result_chk" CHECK ("status" <> 'succeeded' or ("preview" is not null and "completed_at" is not null and "error_code" is null and "error_message" is null)),
  CONSTRAINT "item_import_runs_failure_result_chk" CHECK ("status" <> 'failed' or ("preview" is null and "completed_at" is not null and "error_code" is not null and "error_message" is not null)),
  CONSTRAINT "item_import_runs_pending_result_chk" CHECK ("status" not in ('queued', 'running') or ("preview" is null and "completed_at" is null and "error_code" is null and "error_message" is null))
);
--> statement-breakpoint
ALTER TABLE "item_import_runs" ADD CONSTRAINT "item_import_runs_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "item_import_runs" ADD CONSTRAINT "item_import_runs_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "item_import_runs_queue_job_id_uq" ON "item_import_runs" USING btree ("queue_job_id");
--> statement-breakpoint
CREATE INDEX "item_import_runs_account_created_idx" ON "item_import_runs" USING btree ("account_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "item_import_runs_status_created_idx" ON "item_import_runs" USING btree ("status","created_at" DESC NULLS LAST);
