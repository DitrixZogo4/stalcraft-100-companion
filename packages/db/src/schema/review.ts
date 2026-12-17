import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { accounts, changeEvents } from "./core.ts";
import { claims } from "./claims.ts";
import { dialogueOptions, questEdges, questSteps, quests, stepConditions } from "./content.ts";
import { guides } from "./guides.ts";
import { mapMarkers } from "./map.ts";
import { rewardCampaigns } from "./rewards.ts";
import { reviewItemStatusEnum, revisionKindEnum } from "./enums.ts";

/**
 * Review queue entry (T-702, DATA_MODEL.md §10).
 *
 * Exactly one typed entity link must be set; the CHECK constraint
 * `review_items_exactly_one_subject_chk` (num_nonnulls(...) = 1) is added in
 * migration 0014 following the hand-written integrity migration convention
 * (see 0009_integrity_checks_triggers.sql).
 *
 * Entity links are ON DELETE CASCADE: a review item cannot exist without its
 * subject (the CHECK forbids all-NULL), so deleting an entity removes the
 * tasks about it instead of leaving an invalid row. `change_event_id` and
 * `assigned_to` are ON DELETE SET NULL as specified by DATA_MODEL.md.
 *
 * Partial unique indexes on (entity, change_event_id) WHERE entity IS NOT NULL
 * prevent duplicate review items for the same (change event, entity) pair
 * under concurrent processing and also serve lookups by the entity FK column.
 */
export const reviewItems = pgTable(
  "review_items",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    changeEventId: uuid("change_event_id").references(() => changeEvents.id, {
      onDelete: "set null",
    }),
    reason: text("reason").notNull(),
    status: reviewItemStatusEnum("status").notNull().default("open"),
    assignedTo: uuid("assigned_to").references(() => accounts.id, { onDelete: "set null" }),
    resolutionNote: text("resolution_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "cascade" }),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "cascade" }),
    questStepId: uuid("quest_step_id").references(() => questSteps.id, { onDelete: "cascade" }),
    questEdgeId: uuid("quest_edge_id").references(() => questEdges.id, { onDelete: "cascade" }),
    stepConditionId: uuid("step_condition_id").references(() => stepConditions.id, {
      onDelete: "cascade",
    }),
    dialogueOptionId: uuid("dialogue_option_id").references(() => dialogueOptions.id, {
      onDelete: "cascade",
    }),
    guideId: uuid("guide_id").references(() => guides.id, { onDelete: "cascade" }),
    mapMarkerId: uuid("map_marker_id").references(() => mapMarkers.id, { onDelete: "cascade" }),
    rewardCampaignId: uuid("reward_campaign_id").references(() => rewardCampaigns.id, {
      onDelete: "cascade",
    }),
    resolutionRevisionType: revisionKindEnum("resolution_revision_type"),
    resolutionRevisionId: uuid("resolution_revision_id"),
  },
  (t) => [
    check(
      "review_items_exactly_one_subject_chk",
      sql`num_nonnulls(${t.claimId}, ${t.questId}, ${t.questStepId}, ${t.questEdgeId}, ${t.stepConditionId}, ${t.dialogueOptionId}, ${t.guideId}, ${t.mapMarkerId}, ${t.rewardCampaignId}) = 1`,
    ),
    check(
      "review_items_resolution_revision_chk",
      sql`(${t.resolutionRevisionType} IS NULL) = (${t.resolutionRevisionId} IS NULL)`,
    ),
    index("review_items_change_event_idx").on(t.changeEventId),
    index("review_items_assigned_to_idx").on(t.assignedTo),
    index("review_items_status_idx").on(t.status),
    uniqueIndex("review_items_claim_event_uq")
      .on(t.claimId, t.changeEventId)
      .where(sql`${t.claimId} IS NOT NULL`),
    uniqueIndex("review_items_quest_event_uq")
      .on(t.questId, t.changeEventId)
      .where(sql`${t.questId} IS NOT NULL`),
    uniqueIndex("review_items_quest_step_event_uq")
      .on(t.questStepId, t.changeEventId)
      .where(sql`${t.questStepId} IS NOT NULL`),
    uniqueIndex("review_items_quest_edge_event_uq")
      .on(t.questEdgeId, t.changeEventId)
      .where(sql`${t.questEdgeId} IS NOT NULL`),
    uniqueIndex("review_items_step_condition_event_uq")
      .on(t.stepConditionId, t.changeEventId)
      .where(sql`${t.stepConditionId} IS NOT NULL`),
    uniqueIndex("review_items_dialogue_option_event_uq")
      .on(t.dialogueOptionId, t.changeEventId)
      .where(sql`${t.dialogueOptionId} IS NOT NULL`),
    uniqueIndex("review_items_guide_event_uq")
      .on(t.guideId, t.changeEventId)
      .where(sql`${t.guideId} IS NOT NULL`),
    uniqueIndex("review_items_map_marker_event_uq")
      .on(t.mapMarkerId, t.changeEventId)
      .where(sql`${t.mapMarkerId} IS NOT NULL`),
    uniqueIndex("review_items_reward_campaign_event_uq")
      .on(t.rewardCampaignId, t.changeEventId)
      .where(sql`${t.rewardCampaignId} IS NOT NULL`),
  ],
);
