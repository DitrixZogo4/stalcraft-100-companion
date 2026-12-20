-- Down migration for 0020_audit_log.sql
-- Removes only the audit_log table (and its trigger/index/constraint) added by
-- 0020; the 0009 function prevent_mutation_append_only() is shared with other
-- append-only tables and is intentionally kept.
DROP TRIGGER IF EXISTS "audit_log_append_only_trg" ON "audit_log";
DROP TABLE IF EXISTS "audit_log";
