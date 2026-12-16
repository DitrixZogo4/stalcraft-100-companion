-- Down migration for 0001_core_base.sql
DROP TABLE IF EXISTS "sessions";
DROP TABLE IF EXISTS "game_versions";
DROP TABLE IF EXISTS "change_events";
DROP TABLE IF EXISTS "source_snapshots";
DROP TABLE IF EXISTS "sources";
DROP TABLE IF EXISTS "app_settings";
DROP TABLE IF EXISTS "accounts";
