CREATE TYPE "public"."backup_run_status" AS ENUM('running', 'ok', 'error');--> statement-breakpoint
CREATE TYPE "public"."backup_type" AS ENUM('db_full', 'db_incremental', 'storage_manifest', 'user_export', 'verify_restore');--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"backup_type" "backup_type" NOT NULL,
	"job_run_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"status" "backup_run_status" DEFAULT 'running' NOT NULL,
	"object_key" text,
	"size_bytes" bigint,
	"checksum" text,
	"note" text
);
--> statement-breakpoint
ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_job_run_id_job_runs_id_fk" FOREIGN KEY ("job_run_id") REFERENCES "public"."job_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backup_runs_type_started_at_idx" ON "backup_runs" USING btree ("backup_type","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "backup_runs_status_idx" ON "backup_runs" USING btree ("status");