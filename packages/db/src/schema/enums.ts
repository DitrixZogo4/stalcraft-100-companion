import { pgEnum } from "drizzle-orm/pg-core";

export const sourceTypeEnum = pgEnum("source_type", [
  "official_site",
  "official_news",
  "official_social",
  "patch_notes",
  "wiki",
  "community_guide",
  "video",
  "owner_observation",
  "other",
]);

export const confidenceEnum = pgEnum("confidence", [
  "verified_official",
  "verified_multi",
  "community",
  "unconfirmed",
  "disputed",
  "outdated",
]);

export const factionSideEnum = pgEnum("faction_side", ["stalker", "bandit", "neutral"]);

export const characterSideEnum = pgEnum("character_side", ["stalker", "bandit"]);

export const itemTypeEnum = pgEnum("item_type", [
  "weapon",
  "armor",
  "artifact",
  "consumable",
  "currency",
  "cosmetic",
  "collectible",
  "other",
]);

export const questTypeEnum = pgEnum("quest_type", [
  "main",
  "side",
  "faction",
  "daily",
  "event",
  "collection",
  "other",
]);

export const sideScopeEnum = pgEnum("side_scope", ["any", "stalker", "bandit"]);

export const stepTypeEnum = pgEnum("step_type", [
  "talk",
  "visit",
  "collect",
  "kill",
  "deliver",
  "choose",
  "use",
  "other",
]);

export const questEdgeRelationEnum = pgEnum("quest_edge_relation", [
  "prerequisite",
  "unlocks",
  "excludes",
  "alternative",
]);

export const conditionTypeEnum = pgEnum("condition_type", [
  "has_item",
  "choice_made",
  "quest_done",
  "faction",
  "reputation",
  "other",
]);

export const rewardTypeEnum = pgEnum("reward_type", [
  "item",
  "currency",
  "reputation",
  "experience",
  "cosmetic",
  "access",
  "other",
]);

export const consequenceTypeEnum = pgEnum("consequence_type", [
  "reward",
  "reputation",
  "quest_unlock",
  "quest_block",
  "dialogue_change",
  "item",
  "other",
]);

export const guideTypeEnum = pgEnum("guide_type", [
  "walkthrough",
  "quest",
  "faction",
  "collectibles",
  "promo",
  "other",
]);

export const guideStatusEnum = pgEnum("guide_status", [
  "draft",
  "in_review",
  "published",
  "needs_review",
  "outdated",
  "archived",
]);

export const guideItemTypeEnum = pgEnum("guide_item_type", [
  "quest",
  "quest_step",
  "dialogue_option",
  "map_marker",
  "collectible",
  "reward_campaign",
  "note",
]);

export const layerTypeEnum = pgEnum("layer_type", [
  "base_map",
  "region",
  "underground",
  "markers",
  "heatmap",
  "custom",
]);

export const markerTypeEnum = pgEnum("marker_type", [
  "stash",
  "secret",
  "collectible",
  "npc",
  "quest_point",
  "promo",
  "other",
]);

export const rewardCampaignKindEnum = pgEnum("reward_campaign_kind", [
  "promo_code",
  "giveaway",
  "event_reward",
  "login_bonus",
  "twitch_drop",
  "other",
]);

export const rewardRuleTypeEnum = pgEnum("reward_rule_type", [
  "once_per_account",
  "once_per_character",
  "new_characters_only",
  "event_participation",
]);

export const regionRuleModeEnum = pgEnum("region_rule_mode", ["allow", "deny"]);

export const rewardClaimStatusEnum = pgEnum("reward_claim_status", [
  "claimed",
  "used",
  "missed",
  "skipped",
]);

export const questProgressStatusEnum = pgEnum("quest_progress_status", [
  "not_started",
  "in_progress",
  "done",
  "skipped",
  "blocked",
]);

export const stepProgressStatusEnum = pgEnum("step_progress_status", [
  "not_started",
  "done",
  "skipped",
]);

export const checklistScopeEnum = pgEnum("checklist_scope", [
  "full",
  "faction",
  "collection",
  "custom",
]);

export const checklistItemTypeEnum = pgEnum("checklist_item_type", [
  "quest",
  "quest_step",
  "map_marker",
  "collectible",
  "reward_campaign",
]);

export const changeEventSeverityEnum = pgEnum("change_event_severity", [
  "info",
  "minor",
  "major",
  "critical",
]);

export const changeEventStatusEnum = pgEnum("change_event_status", [
  "new",
  "triaged",
  "processed",
  "ignored",
]);

export const jobTypeEnum = pgEnum("job_type", [
  "source_monitor",
  "change_detect",
  "impact_analyze",
  "backup",
  "export",
  "link_check",
  "promo_expiry",
  "item_import",
  "other",
]);

export const jobRunStatusEnum = pgEnum("job_run_status", ["running", "ok", "error", "skipped"]);

export const backupTypeEnum = pgEnum("backup_type", [
  "db_full",
  "db_incremental",
  "storage_manifest",
  "user_export",
  "verify_restore",
]);

export const backupRunStatusEnum = pgEnum("backup_run_status", ["running", "ok", "error"]);

export const reviewItemStatusEnum = pgEnum("review_item_status", [
  "open",
  "in_progress",
  "resolved",
  "rejected",
]);

export const impactSubjectTypeEnum = pgEnum("impact_subject_type", [
  "claim",
  "guide",
  "quest",
  "quest_step",
  "quest_edge",
  "step_condition",
  "step_reward",
  "dialogue_option",
  "choice_consequence",
  "map_marker",
  "collectible",
  "item",
  "faction",
  "reward_campaign",
]);

export const impactOutcomeEnum = pgEnum("impact_outcome", ["needs_review", "recorded"]);

export const revisionKindEnum = pgEnum("revision_kind", [
  "faction",
  "item",
  "quest",
  "quest_step",
  "quest_edge",
  "step_condition",
  "step_reward",
  "dialogue_node",
  "dialogue_option",
  "choice_consequence",
  "map_marker",
  "collectible",
  "reward_campaign",
  "guide_version",
]);
