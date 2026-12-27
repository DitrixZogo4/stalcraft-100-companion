-- Restore the pre-T-304 guide-version immutability rule.
CREATE OR REPLACE FUNCTION "enforce_guide_version_immutability"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.published_at IS NOT NULL OR OLD.status = 'published' THEN
      RAISE EXCEPTION 'published guide version cannot be deleted' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.guide_id IS DISTINCT FROM OLD.guide_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.game_version_id IS DISTINCT FROM OLD.game_version_id
     OR NEW.content_snapshot IS DISTINCT FROM OLD.content_snapshot
     OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
     OR NEW.published_at IS DISTINCT FROM OLD.published_at
     OR NEW.published_by IS DISTINCT FROM OLD.published_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.change_event_id IS DISTINCT FROM OLD.change_event_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'guide version content and identity are immutable' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'published' THEN
    IF NEW.status NOT IN ('needs_review', 'outdated', 'archived') THEN
      RAISE EXCEPTION 'published guide version status can only change to needs_review, outdated or archived' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "guide_versions_immutability_trg" ON "guide_versions";
--> statement-breakpoint
CREATE TRIGGER "guide_versions_immutability_trg" BEFORE UPDATE OR DELETE ON "guide_versions" FOR EACH ROW EXECUTE FUNCTION "enforce_guide_version_immutability"();

--> statement-breakpoint
DROP TRIGGER IF EXISTS "guide_version_items_snapshot_item_refs_trg" ON "guide_version_items";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "guide_versions_snapshot_item_refs_trg" ON "guide_versions";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "enforce_guide_snapshot_item_refs"();

--> statement-breakpoint
DROP TRIGGER IF EXISTS "guide_version_items_immutable_trg" ON "guide_version_items";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "prevent_guide_version_item_mutation"();
