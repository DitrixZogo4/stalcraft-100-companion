-- Down migration for 0010_seed_manual_owner_observation.sql
-- The seed source is protected by a trigger; temporarily disable it on this
-- database to remove the seed row during an explicit rollback.

ALTER TABLE "sources" DISABLE TRIGGER "sources_protect_seed_trg";
DELETE FROM "sources" WHERE "code" = 'manual_owner_observation';
ALTER TABLE "sources" ENABLE TRIGGER "sources_protect_seed_trg";
