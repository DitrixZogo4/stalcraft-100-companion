import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts, changeEvents, gameVersions, sourceSnapshots, sources } from "./core.ts";
import {
  choiceConsequenceRevisions,
  dialogueOptionRevisions,
  factionRevisions,
  itemRevisions,
  questEdgeRevisions,
  questRevisions,
  questStepRevisions,
  stepConditionRevisions,
  stepRewardRevisions,
} from "./content.ts";
import { collectibleRevisions, mapMarkerRevisions } from "./map.ts";
import { rewardCampaignRevisions } from "./rewards.ts";
import { confidenceEnum } from "./enums.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();

export const claims = pgTable(
  "claims",
  {
    id: id(),
    claimKey: text("claim_key").notNull(),
    value: jsonb("value").notNull(),
    confidence: confidenceEnum("confidence").notNull().default("unconfirmed"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedBy: uuid("verified_by").references(() => accounts.id, { onDelete: "set null" }),
    gameVersionId: uuid("game_version_id").references(() => gameVersions.id, {
      onDelete: "restrict",
    }),
    notes: text("notes"),
    questRevisionId: uuid("quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    questStepRevisionId: uuid("quest_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    dialogueOptionRevisionId: uuid("dialogue_option_revision_id").references(
      () => dialogueOptionRevisions.id,
      { onDelete: "restrict" },
    ),
    choiceConsequenceRevisionId: uuid("choice_consequence_revision_id").references(
      () => choiceConsequenceRevisions.id,
      { onDelete: "restrict" },
    ),
    stepRewardRevisionId: uuid("step_reward_revision_id").references(() => stepRewardRevisions.id, {
      onDelete: "restrict",
    }),
    questEdgeRevisionId: uuid("quest_edge_revision_id").references(() => questEdgeRevisions.id, {
      onDelete: "restrict",
    }),
    stepConditionRevisionId: uuid("step_condition_revision_id").references(
      () => stepConditionRevisions.id,
      { onDelete: "restrict" },
    ),
    mapMarkerRevisionId: uuid("map_marker_revision_id").references(() => mapMarkerRevisions.id, {
      onDelete: "restrict",
    }),
    collectibleRevisionId: uuid("collectible_revision_id").references(
      () => collectibleRevisions.id,
      {
        onDelete: "restrict",
      },
    ),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    factionRevisionId: uuid("faction_revision_id").references(() => factionRevisions.id, {
      onDelete: "restrict",
    }),
    rewardCampaignRevisionId: uuid("reward_campaign_revision_id").references(
      () => rewardCampaignRevisions.id,
      { onDelete: "restrict" },
    ),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    needsReview: boolean("needs_review").notNull().default(false),
    needsReviewReason: text("needs_review_reason"),
    needsReviewChangeEventId: uuid("needs_review_change_event_id").references(
      () => changeEvents.id,
      {
        onDelete: "set null",
      },
    ),
    needsReviewAt: timestamp("needs_review_at", { withTimezone: true }),
  },
  (t) => [
    index("claims_needs_review_idx").on(t.needsReview),
    index("claims_needs_review_change_event_idx").on(t.needsReviewChangeEventId),
    index("claims_quest_revision_idx").on(t.questRevisionId),
    index("claims_quest_step_revision_idx").on(t.questStepRevisionId),
    index("claims_dialogue_option_revision_idx").on(t.dialogueOptionRevisionId),
    index("claims_choice_consequence_revision_idx").on(t.choiceConsequenceRevisionId),
    index("claims_step_reward_revision_idx").on(t.stepRewardRevisionId),
    index("claims_quest_edge_revision_idx").on(t.questEdgeRevisionId),
    index("claims_step_condition_revision_idx").on(t.stepConditionRevisionId),
    index("claims_map_marker_revision_idx").on(t.mapMarkerRevisionId),
    index("claims_collectible_revision_idx").on(t.collectibleRevisionId),
    index("claims_item_revision_idx").on(t.itemRevisionId),
    index("claims_faction_revision_idx").on(t.factionRevisionId),
    index("claims_reward_campaign_revision_idx").on(t.rewardCampaignRevisionId),
    index("claims_confidence_idx").on(t.confidence),
  ],
);

export const claimSources = pgTable(
  "claim_sources",
  {
    id: id(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    snapshotId: uuid("snapshot_id"),
    url: text("url").notNull(),
    quote: text("quote"),
    locator: text("locator"),
    seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("claim_sources_claim_source_idx").on(t.claimId, t.sourceId),
    foreignKey({
      name: "claim_sources_snapshot_same_source_fk",
      columns: [t.snapshotId, t.sourceId],
      foreignColumns: [sourceSnapshots.id, sourceSnapshots.sourceId],
    }).onDelete("restrict"),
  ],
);

/**
 * Immutable proof that a dialogue option revision is recommended because a
 * verified claim about the same option content has sufficient source evidence.
 * Claim confidence is checked again by the database when this row is inserted
 * and is checked at read time so later review downgrades deactivate the display.
 */
export const dialogueOptionRecommendations = pgTable(
  "dialogue_option_recommendations",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    optionRevisionId: uuid("option_revision_id")
      .notNull()
      .references(() => dialogueOptionRevisions.id, { onDelete: "restrict" }),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "restrict" }),
    evidenceSourceId: uuid("evidence_source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    unique("dialogue_option_recommendations_option_revision_uq").on(t.optionRevisionId),
    index("dialogue_option_recommendations_claim_idx").on(t.claimId),
    index("dialogue_option_recommendations_evidence_source_idx").on(t.evidenceSourceId),
  ],
);

export const claimHistory = pgTable(
  "claim_history",
  {
    id: id(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    oldValue: jsonb("old_value"),
    newValue: jsonb("new_value"),
    oldConfidence: confidenceEnum("old_confidence"),
    newConfidence: confidenceEnum("new_confidence"),
    reason: text("reason"),
    changedBy: uuid("changed_by").references(() => accounts.id, { onDelete: "set null" }),
    changeEventId: uuid("change_event_id").references(() => changeEvents.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (t) => [index("claim_history_claim_created_idx").on(t.claimId, t.createdAt)],
);
