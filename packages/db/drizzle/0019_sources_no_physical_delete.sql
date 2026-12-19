-- T-201: sources are a registry and are never deleted physically.
-- Ordinary sources are deactivated via is_active while keeping all related
-- data and history; the seed source manual_owner_observation keeps its
-- existing protection from 0009 (sources_protect_seed_trg), which is not
-- modified or replaced here.
CREATE OR REPLACE FUNCTION "prevent_source_delete"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'sources cannot be deleted physically (source code %); deactivate the source via is_active instead', OLD.code USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sources_no_delete_trg" BEFORE DELETE ON "sources" FOR EACH ROW EXECUTE FUNCTION "prevent_source_delete"();
