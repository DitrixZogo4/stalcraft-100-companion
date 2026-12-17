-- Down migration for 0012_job_runs_monitor_jobs.sql
ALTER TABLE IF EXISTS "job_runs" DROP CONSTRAINT IF EXISTS "job_runs_monitor_job_id_monitor_jobs_id_fk";
ALTER TABLE IF EXISTS "monitor_jobs" DROP CONSTRAINT IF EXISTS "monitor_jobs_last_run_id_job_runs_id_fk";
DROP TABLE IF EXISTS "job_runs";
DROP TABLE IF EXISTS "monitor_jobs";
DROP TYPE IF EXISTS "job_run_status";
DROP TYPE IF EXISTS "job_type";
