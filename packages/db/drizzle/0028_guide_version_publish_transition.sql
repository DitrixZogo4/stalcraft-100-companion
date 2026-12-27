-- T-304: allow a reviewed draft to be published exactly once without
-- making the snapshot, checksum, revision references or provenance mutable.
CREATE OR REPLACE FUNCTION "enforce_guide_version_immutability"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'published' OR NEW.published_at IS NOT NULL OR NEW.published_by IS NOT NULL THEN
      RAISE EXCEPTION 'guide versions must be inserted as drafts without publication metadata'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.published_at IS NOT NULL OR OLD.status = 'published' THEN
      RAISE EXCEPTION 'published guide version cannot be deleted' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- Snapshot, version identity and provenance are immutable from INSERT onward.
  -- Publication metadata is the only one-time exception, during review approval.
  IF NEW.guide_id IS DISTINCT FROM OLD.guide_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.game_version_id IS DISTINCT FROM OLD.game_version_id
     OR NEW.change_summary IS DISTINCT FROM OLD.change_summary
     OR NEW.content_snapshot IS DISTINCT FROM OLD.content_snapshot
     OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.change_event_id IS DISTINCT FROM OLD.change_event_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'guide version content and identity are immutable' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.published_at IS DISTINCT FROM OLD.published_at
     OR NEW.published_by IS DISTINCT FROM OLD.published_by THEN
    IF OLD.status <> 'in_review'
       OR NEW.status <> 'published'
       OR OLD.published_at IS NOT NULL
       OR NEW.published_at IS NULL THEN
      RAISE EXCEPTION 'publication metadata can only be set once when an in-review guide version is published'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.status = 'published' AND OLD.status <> 'published' THEN
    IF OLD.status <> 'in_review' OR NEW.published_at IS NULL THEN
      RAISE EXCEPTION 'only an in-review guide version with a publication timestamp can be published'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF OLD.status = 'draft' AND NEW.status NOT IN ('draft', 'in_review') THEN
    RAISE EXCEPTION 'draft guide version can only remain draft or enter review'
      USING ERRCODE = 'check_violation';
  ELSIF OLD.status = 'in_review' AND NEW.status NOT IN ('in_review', 'published') THEN
    RAISE EXCEPTION 'in-review guide version can only remain in review or be published'
      USING ERRCODE = 'check_violation';
  ELSIF OLD.status = 'published' AND NEW.status NOT IN ('published', 'needs_review', 'outdated', 'archived') THEN
    RAISE EXCEPTION 'published guide version can only move to needs_review, outdated or archived'
      USING ERRCODE = 'check_violation';
  ELSIF OLD.status = 'needs_review' AND NEW.status NOT IN ('needs_review', 'outdated', 'archived') THEN
    RAISE EXCEPTION 'guide version needing review can only remain needs_review, become outdated or be archived'
      USING ERRCODE = 'check_violation';
  ELSIF OLD.status = 'outdated' AND NEW.status NOT IN ('outdated', 'archived') THEN
    RAISE EXCEPTION 'outdated guide version can only remain outdated or be archived'
      USING ERRCODE = 'check_violation';
  ELSIF OLD.status = 'archived' AND NEW.status <> 'archived' THEN
    RAISE EXCEPTION 'archived guide version cannot be reactivated'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "guide_versions_immutability_trg" ON "guide_versions";
--> statement-breakpoint
CREATE TRIGGER "guide_versions_immutability_trg" BEFORE INSERT OR UPDATE OR DELETE ON "guide_versions" FOR EACH ROW EXECUTE FUNCTION "enforce_guide_version_immutability"();
