-- Down migration for 0019_sources_no_physical_delete.sql
DROP TRIGGER IF EXISTS "sources_no_delete_trg" ON "sources";
DROP FUNCTION IF EXISTS "prevent_source_delete"();
