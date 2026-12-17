CREATE TYPE "public"."job_run_status" AS ENUM('running', 'ok', 'error', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."job_type" AS ENUM('source_monitor', 'change_detect', 'impact_analyze', 'backup', 'export', 'link_check', 'promo_expiry', 'other');--> statement-breakpoint
CREATE TABLE "job_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"job_type" "job_type" NOT NULL,
	"monitor_job_id" uuid,
	"queue_job_id" text,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"status" "job_run_status" DEFAULT 'running' NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"source_id" uuid NOT NULL,
	"schedule_cron" text NOT NULL,
	"is_enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_run_id" uuid,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_jobs_source_id_schedule_cron_unique" UNIQUE("source_id","schedule_cron")
);
--> statement-breakpoint
ALTER TABLE "job_runs" ADD CONSTRAINT "job_runs_monitor_job_id_monitor_jobs_id_fk" FOREIGN KEY ("monitor_job_id") REFERENCES "public"."monitor_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_jobs" ADD CONSTRAINT "monitor_jobs_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_jobs" ADD CONSTRAINT "monitor_jobs_last_run_id_job_runs_id_fk" FOREIGN KEY ("last_run_id") REFERENCES "public"."job_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_runs_job_type_started_at_idx" ON "job_runs" USING btree ("job_type","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "job_runs_monitor_job_id_started_at_idx" ON "job_runs" USING btree ("monitor_job_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "job_runs_status_idx" ON "job_runs" USING btree ("status");