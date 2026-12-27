-- T-304: allow a reviewed draft to be published exactly once without
-- making the snapshot, checksum, revision references or provenance mutable.
CREATE OR REPLACE FUNCTION "enforce_guide_version_immutability"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.published_at IS NOT NULL OR NEW.published_by IS NOT NULL THEN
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
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "guide_versions_immutability_trg" ON "guide_versions";
--> statement-breakpoint
CREATE TRIGGER "guide_versions_immutability_trg" BEFORE INSERT OR UPDATE OR DELETE ON "guide_versions" FOR EACH ROW EXECUTE FUNCTION "enforce_guide_version_immutability"();

--> statement-breakpoint
CREATE OR REPLACE FUNCTION "enforce_guide_snapshot_item_refs"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_version_id uuid;
  v_snapshot jsonb;
  v_snapshot_items jsonb;
  v_version_status text;
  v_snapshot_item jsonb;
  v_item record;
  v_expected_revision_id uuid;
  v_item_count integer;
  v_position_count integer;
BEGIN
  IF TG_TABLE_NAME = 'guide_versions' THEN
    v_version_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  ELSE
    v_version_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.guide_version_id ELSE NEW.guide_version_id END;
  END IF;

  SELECT content_snapshot, status::text
    INTO v_snapshot, v_version_status
    FROM guide_versions
   WHERE id = v_version_id;

  -- Draft deletion cascades to guide_version_items. There is no snapshot left
  -- to compare, so the deferred child trigger becomes a no-op.
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_snapshot_items := v_snapshot -> 'items';
  SELECT count(*)::integer
    INTO v_position_count
    FROM guide_version_items
   WHERE guide_version_id = v_version_id;

  -- Pre-T-304 published versions may have a legacy snapshot without an
  -- "items" array. Permit only their normal status-only retirement; the
  -- immutable-content trigger still protects the snapshot and pinned rows.
  IF v_snapshot_items IS NULL THEN
    IF TG_TABLE_NAME = 'guide_versions' AND TG_OP = 'UPDATE' THEN
      IF OLD.status IN ('published', 'needs_review', 'outdated')
         AND NEW.status IN ('needs_review', 'outdated', 'archived')
         AND OLD.content_snapshot IS NOT DISTINCT FROM NEW.content_snapshot THEN
        RETURN NULL;
      END IF;
    END IF;

    -- New/reviewed versions must always carry a self-contained items array.
    IF v_version_status IN ('in_review', 'published') OR v_position_count > 0 THEN
      RAISE EXCEPTION 'a guide version must have an explicit snapshot items array before review or publication'
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'guide_version_snapshot_items_match_trg';
    END IF;
    RETURN NULL;
  END IF;

  IF jsonb_typeof(v_snapshot_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'guide snapshot items must be a JSON array'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'guide_version_snapshot_items_match_trg';
  END IF;

  v_item_count := jsonb_array_length(v_snapshot_items);
  IF v_item_count <> v_position_count THEN
    RAISE EXCEPTION 'guide snapshot item count does not match pinned revision rows'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'guide_version_snapshot_items_match_trg';
  END IF;

  FOR v_item IN
    SELECT position, item_type, quest_revision_id, quest_step_revision_id,
           dialogue_option_revision_id, map_marker_revision_id,
           collectible_revision_id, reward_campaign_revision_id, note
      FROM guide_version_items
     WHERE guide_version_id = v_version_id
     ORDER BY position
  LOOP
    IF v_item.position >= v_item_count THEN
      RAISE EXCEPTION 'guide snapshot item positions must be contiguous and zero-based'
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'guide_version_snapshot_items_match_trg';
    END IF;

    v_snapshot_item := v_snapshot_items -> v_item.position;
    IF jsonb_typeof(v_snapshot_item) IS DISTINCT FROM 'object'
       OR v_snapshot_item ->> 'position' IS DISTINCT FROM v_item.position::text
       OR v_snapshot_item ->> 'itemType' IS DISTINCT FROM v_item.item_type::text THEN
      RAISE EXCEPTION 'guide snapshot item type or position does not match pinned revision row'
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'guide_version_snapshot_items_match_trg';
    END IF;

    v_expected_revision_id := CASE v_item.item_type
      WHEN 'quest' THEN v_item.quest_revision_id
      WHEN 'quest_step' THEN v_item.quest_step_revision_id
      WHEN 'dialogue_option' THEN v_item.dialogue_option_revision_id
      WHEN 'map_marker' THEN v_item.map_marker_revision_id
      WHEN 'collectible' THEN v_item.collectible_revision_id
      WHEN 'reward_campaign' THEN v_item.reward_campaign_revision_id
      ELSE NULL
    END;

    IF v_item.item_type = 'note' THEN
      IF v_snapshot_item ->> 'note' IS DISTINCT FROM v_item.note
         OR v_snapshot_item ? 'revisionId' THEN
        RAISE EXCEPTION 'guide snapshot note does not match pinned note row'
          USING ERRCODE = 'check_violation',
                CONSTRAINT = 'guide_version_snapshot_items_match_trg';
      END IF;
    ELSIF v_snapshot_item ->> 'revisionId' IS DISTINCT FROM v_expected_revision_id::text
          OR v_snapshot_item ? 'note' THEN
      RAISE EXCEPTION 'guide snapshot revision ID does not match pinned revision row'
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'guide_version_snapshot_items_match_trg';
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "guide_versions_snapshot_item_refs_trg"
AFTER INSERT OR UPDATE OR DELETE ON "guide_versions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "enforce_guide_snapshot_item_refs"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "guide_version_items_snapshot_item_refs_trg"
AFTER INSERT OR UPDATE OR DELETE ON "guide_version_items"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "enforce_guide_snapshot_item_refs"();

--> statement-breakpoint
CREATE OR REPLACE FUNCTION "prevent_guide_version_item_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'guide version items are immutable'
    USING ERRCODE = 'check_violation',
          CONSTRAINT = 'guide_version_items_immutable_trg';
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "guide_version_items_immutable_trg"
BEFORE UPDATE OR DELETE ON "guide_version_items"
FOR EACH ROW EXECUTE FUNCTION "prevent_guide_version_item_mutation"();
