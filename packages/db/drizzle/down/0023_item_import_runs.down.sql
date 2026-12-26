-- Down migration for 0023_item_import_runs.sql
-- The item_import label is retained in the job_type ENUM because PostgreSQL
-- does not support safely removing a committed enum value. Full schema rollback
-- drops the enum with the original foundation migration.
DROP TABLE IF EXISTS "item_import_runs";
