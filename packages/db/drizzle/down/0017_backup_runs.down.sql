-- Down migration for 0017_backup_runs.sql
DROP INDEX IF EXISTS "backup_runs_status_idx";
DROP INDEX IF EXISTS "backup_runs_type_started_at_idx";
DROP TABLE IF EXISTS "backup_runs";
DROP TYPE IF EXISTS "backup_run_status";
DROP TYPE IF EXISTS "backup_type";
