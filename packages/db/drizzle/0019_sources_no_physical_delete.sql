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
--> statement-breakpoint
-- TRUNCATE does not fire row-level DELETE triggers, so block it explicitly.
-- Statement-level triggers cannot access OLD/NEW; this function only raises.
CREATE OR REPLACE FUNCTION "prevent_source_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'sources cannot be truncated physically; deactivate the source via is_active instead' USING ERRCODE = 'check_violation';
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sources_no_truncate_trg" BEFORE TRUNCATE ON "sources" FOR EACH STATEMENT EXECUTE FUNCTION "prevent_source_truncate"();
--> statement-breakpoint
-- Additive protection for the manual seed: 0009 already protects code,
-- is_active, source_type, tier and deletion, but not url/fetch_config.
-- Changing those could turn the manual seed into an HTTP-pollable source.
CREATE OR REPLACE FUNCTION "protect_manual_owner_source_config"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.code = 'manual_owner_observation' THEN
    IF NEW.url IS DISTINCT FROM OLD.url
       OR NEW.fetch_config IS DISTINCT FROM OLD.fetch_config THEN
      RAISE EXCEPTION 'seed source manual_owner_observation cannot have url or fetch_config changed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sources_protect_seed_config_trg" BEFORE UPDATE ON "sources" FOR EACH ROW EXECUTE FUNCTION "protect_manual_owner_source_config"();
