-- Keep the reviewed EXBO source inactive until a separate approval change is reviewed.
-- The generic source registry must not accidentally enable the normal monitor adapter.
CREATE OR REPLACE FUNCTION "protect_exbo_item_source"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.code = 'stalzone_item_database_github' THEN
    IF NEW.code IS DISTINCT FROM OLD.code
       OR NEW.url IS DISTINCT FROM 'https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main'
       OR NEW.source_type IS DISTINCT FROM 'official_site'::source_type
       OR NEW.tier IS DISTINCT FROM 0
       OR NEW.fetch_config IS DISTINCT FROM '{"adapter":"http","timeoutMs":15000,"maxResponseBytes":1048576,"maxRedirects":2,"rateLimitPerMinute":1}'::jsonb
       OR NEW.is_active IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'EXBO item source must remain inactive with its reviewed upstream identity and fetch policy'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sources_protect_exbo_item_source_trg"
  BEFORE UPDATE ON "sources"
  FOR EACH ROW
  EXECUTE FUNCTION "protect_exbo_item_source"();
