-- Down migration for 0015_impact_analysis.sql
CREATE OR REPLACE FUNCTION "enforce_guide_version_immutability"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'published' THEN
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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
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
DROP TABLE IF EXISTS "impact_item_review_items";
DROP TABLE IF EXISTS "impact_items";
DROP TABLE IF EXISTS "impact_analyses";
ALTER TABLE "review_items" DROP CONSTRAINT IF EXISTS "review_items_resolution_revision_chk";
ALTER TABLE "review_items" DROP COLUMN IF EXISTS "resolution_revision_id";
ALTER TABLE "review_items" DROP COLUMN IF EXISTS "resolution_revision_type";
ALTER TABLE "claims" DROP CONSTRAINT IF EXISTS "claims_needs_review_change_event_id_change_events_id_fk";
DROP INDEX IF EXISTS "claims_needs_review_change_event_idx";
DROP INDEX IF EXISTS "claims_needs_review_idx";
ALTER TABLE "claims" DROP COLUMN IF EXISTS "needs_review_at";
ALTER TABLE "claims" DROP COLUMN IF EXISTS "needs_review_change_event_id";
ALTER TABLE "claims" DROP COLUMN IF EXISTS "needs_review_reason";
ALTER TABLE "claims" DROP COLUMN IF EXISTS "needs_review";
ALTER TABLE "guide_versions" DROP CONSTRAINT IF EXISTS "guide_versions_created_by_accounts_id_fk";
ALTER TABLE "guide_versions" DROP CONSTRAINT IF EXISTS "guide_versions_change_event_id_change_events_id_fk";
ALTER TABLE "guide_versions" DROP CONSTRAINT IF EXISTS "guide_versions_source_id_sources_id_fk";
DROP INDEX IF EXISTS "guide_versions_source_idx";
ALTER TABLE "guide_versions" DROP COLUMN IF EXISTS "created_by";
ALTER TABLE "guide_versions" DROP COLUMN IF EXISTS "change_event_id";
ALTER TABLE "guide_versions" DROP COLUMN IF EXISTS "source_id";
DROP TYPE IF EXISTS "revision_kind";
DROP TYPE IF EXISTS "impact_subject_type";
DROP TYPE IF EXISTS "impact_outcome";
