-- Down migration for 0022_seed_stalzone_item_database.sql
-- Sources are physically protected by migration 0019. This seed can only be
-- removed by an explicit migration rollback; foreign keys still prevent
-- deleting the source after snapshots or claims have begun referencing it.
ALTER TABLE "sources" DISABLE TRIGGER "sources_no_delete_trg";
DELETE FROM "sources" WHERE "code" = 'stalzone_item_database_github';
ALTER TABLE "sources" ENABLE TRIGGER "sources_no_delete_trg";
