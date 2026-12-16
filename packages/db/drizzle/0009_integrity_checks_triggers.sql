-- Hand-written integrity migration (reviewed): CHECK constraints, immutability /
-- append-only triggers, seed-source protection, reward claim status machine and
-- deferred claim-evidence validation. Schema shape is unchanged from DATA_MODEL.md.
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_region_code_chk" CHECK ("region_code" IS NULL OR "region_code" ~ '^[A-Z]{2}$');
--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_tier_chk" CHECK ("tier" BETWEEN 0 AND 4);
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_exactly_one_subject_chk" CHECK (
  num_nonnulls(
    "quest_revision_id",
    "quest_step_revision_id",
    "dialogue_option_revision_id",
    "choice_consequence_revision_id",
    "step_reward_revision_id",
    "quest_edge_revision_id",
    "step_condition_revision_id",
    "map_marker_revision_id",
    "collectible_revision_id",
    "item_revision_id",
    "faction_revision_id",
    "reward_campaign_revision_id"
  ) = 1
);
--> statement-breakpoint
ALTER TABLE "faction_revisions" ADD CONSTRAINT "faction_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "item_revisions" ADD CONSTRAINT "item_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "quest_revisions" ADD CONSTRAINT "quest_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "quest_step_revisions" ADD CONSTRAINT "quest_step_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "quest_edge_revisions" ADD CONSTRAINT "quest_edge_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "step_condition_revisions" ADD CONSTRAINT "step_condition_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_revision_no_chk" CHECK ("revision_no" >= 1);
--> statement-breakpoint
ALTER TABLE "quest_steps" ADD CONSTRAINT "quest_steps_position_chk" CHECK ("position" >= 0);
--> statement-breakpoint
ALTER TABLE "quest_edges" ADD CONSTRAINT "quest_edges_not_self_chk" CHECK ("from_quest_id" <> "to_quest_id");
--> statement-breakpoint
ALTER TABLE "step_reward_revisions" ADD CONSTRAINT "step_reward_revisions_reward_type_item_chk" CHECK ("reward_type" <> 'item' OR "item_revision_id" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "dialogue_node_revisions" ADD CONSTRAINT "dialogue_node_revisions_position_chk" CHECK ("position" >= 0);
--> statement-breakpoint
ALTER TABLE "dialogue_option_revisions" ADD CONSTRAINT "dialogue_option_revisions_position_chk" CHECK ("position" >= 0);
--> statement-breakpoint
ALTER TABLE "choice_consequence_revisions" ADD CONSTRAINT "choice_consequence_revisions_targets_chk" CHECK (num_nonnulls("target_quest_revision_id", "target_step_revision_id", "target_item_revision_id") <= 1);
--> statement-breakpoint
ALTER TABLE "map_sources" ADD CONSTRAINT "map_sources_location_chk" CHECK ("tile_url_template" IS NOT NULL OR "source_object_key" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_x_norm_chk" CHECK ("x_norm" BETWEEN 0 AND 1);
--> statement-breakpoint
ALTER TABLE "map_marker_revisions" ADD CONSTRAINT "map_marker_revisions_y_norm_chk" CHECK ("y_norm" BETWEEN 0 AND 1);
--> statement-breakpoint
ALTER TABLE "collectible_revisions" ADD CONSTRAINT "collectible_revisions_total_expected_chk" CHECK ("total_expected" IS NULL OR "total_expected" >= 0);
--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_version_no_chk" CHECK ("version_no" >= 1);
--> statement-breakpoint
ALTER TABLE "guide_versions" ADD CONSTRAINT "guide_versions_published_at_chk" CHECK ("status" <> 'published' OR "published_at" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_position_chk" CHECK ("position" >= 0);
--> statement-breakpoint
ALTER TABLE "guide_version_items" ADD CONSTRAINT "guide_version_items_type_ref_chk" CHECK (
  (item_type = 'quest' AND quest_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_step_revision_id, dialogue_option_revision_id, map_marker_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'quest_step' AND quest_step_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, dialogue_option_revision_id, map_marker_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'dialogue_option' AND dialogue_option_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, map_marker_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'map_marker' AND map_marker_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     collectible_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'collectible' AND collectible_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     map_marker_revision_id, reward_campaign_revision_id) = 0)
  OR (item_type = 'reward_campaign' AND reward_campaign_revision_id IS NOT NULL AND note IS NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     map_marker_revision_id, collectible_revision_id) = 0)
  OR (item_type = 'note' AND note IS NOT NULL
    AND num_nonnulls(quest_revision_id, quest_step_revision_id, dialogue_option_revision_id,
                     map_marker_revision_id, collectible_revision_id, reward_campaign_revision_id) = 0)
);
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_position_chk" CHECK ("position" >= 0);
--> statement-breakpoint
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_type_ref_chk" CHECK (
  (item_type = 'quest' AND quest_id IS NOT NULL
    AND num_nonnulls(step_id, marker_id, collectible_id, campaign_id) = 0)
  OR (item_type = 'quest_step' AND step_id IS NOT NULL
    AND num_nonnulls(quest_id, marker_id, collectible_id, campaign_id) = 0)
  OR (item_type = 'map_marker' AND marker_id IS NOT NULL
    AND num_nonnulls(quest_id, step_id, collectible_id, campaign_id) = 0)
  OR (item_type = 'collectible' AND collectible_id IS NOT NULL
    AND num_nonnulls(quest_id, step_id, marker_id, campaign_id) = 0)
  OR (item_type = 'reward_campaign' AND campaign_id IS NOT NULL
    AND num_nonnulls(quest_id, step_id, marker_id, collectible_id) = 0)
);
--> statement-breakpoint
ALTER TABLE "reward_campaign_revisions" ADD CONSTRAINT "reward_campaign_revisions_dates_chk" CHECK ("starts_at" IS NULL OR "ends_at" IS NULL OR "ends_at" > "starts_at");
--> statement-breakpoint
ALTER TABLE "reward_items" ADD CONSTRAINT "reward_items_position_chk" CHECK ("position" >= 0);
--> statement-breakpoint
ALTER TABLE "reward_items" ADD CONSTRAINT "reward_items_reward_type_item_chk" CHECK ("reward_type" <> 'item' OR "item_revision_id" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "reward_region_rules" ADD CONSTRAINT "reward_region_rules_country_code_chk" CHECK ("country_code" ~ '^[A-Z]{2}$');
--> statement-breakpoint
ALTER TABLE "character_collectibles" ADD CONSTRAINT "character_collectibles_count_chk" CHECK ("collected_count" >= 0);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "prevent_revision_content_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'revision rows are immutable and cannot be deleted (table %)', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF (to_jsonb(NEW) - 'is_current') IS DISTINCT FROM (to_jsonb(OLD) - 'is_current') THEN
    RAISE EXCEPTION 'revision content and provenance are immutable (table %)', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "faction_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "faction_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "item_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "item_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "quest_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "quest_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "quest_step_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "quest_step_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "quest_edge_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "quest_edge_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "step_condition_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "step_condition_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "step_reward_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "step_reward_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "dialogue_node_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "dialogue_node_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "dialogue_option_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "dialogue_option_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "choice_consequence_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "choice_consequence_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "map_marker_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "map_marker_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "collectible_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "collectible_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE TRIGGER "reward_campaign_revisions_immutable_trg" BEFORE UPDATE OR DELETE ON "reward_campaign_revisions" FOR EACH ROW EXECUTE FUNCTION "prevent_revision_content_change"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "prevent_mutation_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "source_snapshots_append_only_trg" BEFORE UPDATE OR DELETE ON "source_snapshots" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "claim_sources_append_only_trg" BEFORE UPDATE OR DELETE ON "claim_sources" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "claim_history_append_only_trg" BEFORE UPDATE OR DELETE ON "claim_history" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "guide_version_items_immutable_trg" BEFORE UPDATE OR DELETE ON "guide_version_items" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "reward_campaign_revocations_append_only_trg" BEFORE UPDATE OR DELETE ON "reward_campaign_revocations" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "promo_codes_immutable_trg" BEFORE UPDATE OR DELETE ON "promo_codes" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "reward_items_immutable_trg" BEFORE UPDATE OR DELETE ON "reward_items" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "reward_rules_immutable_trg" BEFORE UPDATE OR DELETE ON "reward_rules" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
CREATE TRIGGER "reward_region_rules_immutable_trg" BEFORE UPDATE OR DELETE ON "reward_region_rules" FOR EACH ROW EXECUTE FUNCTION "prevent_mutation_append_only"();
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TRIGGER "guide_versions_immutability_trg" BEFORE UPDATE OR DELETE ON "guide_versions" FOR EACH ROW EXECUTE FUNCTION "enforce_guide_version_immutability"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "protect_manual_owner_source"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.code = 'manual_owner_observation' THEN
      RAISE EXCEPTION 'seed source manual_owner_observation cannot be deleted' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.code = 'manual_owner_observation' THEN
    IF NEW.code IS DISTINCT FROM OLD.code
       OR NEW.is_active IS DISTINCT FROM true
       OR NEW.source_type IS DISTINCT FROM OLD.source_type
       OR NEW.tier IS DISTINCT FROM OLD.tier THEN
      RAISE EXCEPTION 'seed source manual_owner_observation cannot be deactivated or have protected fields changed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sources_protect_seed_trg" BEFORE UPDATE OR DELETE ON "sources" FOR EACH ROW EXECUTE FUNCTION "protect_manual_owner_source"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "enforce_reward_claim_status_transition"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('claimed', 'skipped') THEN
      RAISE EXCEPTION 'reward claim must be created with status claimed or skipped' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'account_reward_claims' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.account_id IS DISTINCT FROM OLD.account_id
       OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
       OR NEW.campaign_revision_id IS DISTINCT FROM OLD.campaign_revision_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'reward claim identity columns are immutable' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.character_id IS DISTINCT FROM OLD.character_id
       OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
       OR NEW.campaign_revision_id IS DISTINCT FROM OLD.campaign_revision_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'reward claim identity columns are immutable' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF (OLD.status = 'skipped' AND NEW.status = 'claimed')
     OR (OLD.status = 'claimed' AND NEW.status = 'used')
     OR (OLD.status = 'claimed' AND NEW.status = 'missed')
     OR (OLD.status = 'skipped' AND NEW.status = 'missed') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'invalid reward claim status transition: % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "account_reward_claims_status_trg" BEFORE INSERT OR UPDATE ON "account_reward_claims" FOR EACH ROW EXECUTE FUNCTION "enforce_reward_claim_status_transition"();
--> statement-breakpoint
CREATE TRIGGER "character_reward_claims_status_trg" BEFORE INSERT OR UPDATE ON "character_reward_claims" FOR EACH ROW EXECUTE FUNCTION "enforce_reward_claim_status_transition"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "check_claim_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_claim_id uuid;
  v_confidence "confidence";
  v_has_evidence boolean;
  v_has_non_manual boolean;
BEGIN
  IF TG_TABLE_NAME = 'claims' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN NULL;
    END IF;
    v_claim_id := NEW.id;
  ELSE
    IF TG_OP = 'DELETE' THEN
      v_claim_id := OLD.claim_id;
    ELSE
      v_claim_id := NEW.claim_id;
    END IF;
  END IF;

  SELECT confidence INTO v_confidence FROM claims WHERE id = v_claim_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_confidence = 'unconfirmed' THEN
    RETURN NULL;
  END IF;

  SELECT EXISTS (SELECT 1 FROM claim_sources WHERE claim_id = v_claim_id) INTO v_has_evidence;
  IF NOT v_has_evidence THEN
    RAISE EXCEPTION 'claim % with confidence % requires at least one claim_sources evidence row', v_claim_id, v_confidence USING ERRCODE = 'check_violation';
  END IF;

  IF v_confidence IN ('verified_official', 'verified_multi') THEN
    SELECT EXISTS (
      SELECT 1
      FROM claim_sources cs
      JOIN sources s ON s.id = cs.source_id
      WHERE cs.claim_id = v_claim_id
        AND s.code <> 'manual_owner_observation'
    ) INTO v_has_non_manual;
    IF NOT v_has_non_manual THEN
      RAISE EXCEPTION 'claim % confirmed only by manual_owner_observation cannot have confidence %', v_claim_id, v_confidence USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "claims_evidence_chk_trg" AFTER INSERT OR UPDATE OF "confidence" ON "claims" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "check_claim_evidence"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "claim_sources_evidence_chk_trg" AFTER INSERT OR DELETE ON "claim_sources" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "check_claim_evidence"();
