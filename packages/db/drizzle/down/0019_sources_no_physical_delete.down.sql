-- Down migration for 0019_sources_no_physical_delete.sql
-- Removes only objects added by 0019; the 0009 seed protection
-- (sources_protect_seed_trg / protect_manual_owner_source) is untouched.
DROP TRIGGER IF EXISTS "sources_no_delete_trg" ON "sources";
DROP TRIGGER IF EXISTS "sources_no_truncate_trg" ON "sources";
DROP TRIGGER IF EXISTS "sources_protect_seed_config_trg" ON "sources";
DROP FUNCTION IF EXISTS "prevent_source_delete"();
DROP FUNCTION IF EXISTS "prevent_source_truncate"();
DROP FUNCTION IF EXISTS "protect_manual_owner_source_config"();
