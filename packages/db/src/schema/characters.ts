import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts, gameVersions } from "./core.ts";
import {
  dialogueNodeRevisions,
  dialogueNodes,
  dialogueOptionRevisions,
  dialogueOptions,
  factions,
  questSteps,
  quests,
} from "./content.ts";
import { guideVersions } from "./guides.ts";
import { collectibles, mapMarkers } from "./map.ts";
import { rewardCampaigns } from "./rewards.ts";
import {
  characterSideEnum,
  checklistItemTypeEnum,
  checklistScopeEnum,
  questProgressStatusEnum,
  stepProgressStatusEnum,
} from "./enums.ts";

const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();

export const characters = pgTable(
  "characters",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    side: characterSideEnum("side").notNull(),
    notes: text("notes"),
    isArchived: boolean("is_archived").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("characters_account_archived_idx").on(t.accountId, t.isArchived)],
);

export const characterFactions = pgTable(
  "character_factions",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    factionId: uuid("faction_id")
      .notNull()
      .references(() => factions.id, { onDelete: "restrict" }),
    selectedAt: timestamp("selected_at", { withTimezone: true }).notNull(),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    isCurrent: boolean("is_current").notNull().default(true),
    note: text("note"),
  },
  (t) => [
    unique("character_factions_character_faction_selected_uq").on(
      t.characterId,
      t.factionId,
      t.selectedAt,
    ),
    uniqueIndex("character_factions_current_uq")
      .on(t.characterId)
      .where(sql`${t.isCurrent} = true`),
    index("character_factions_faction_idx").on(t.factionId),
  ],
);

export const playthroughs = pgTable(
  "playthroughs",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    guideVersionId: uuid("guide_version_id").references(() => guideVersions.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
  },
  (t) => [
    unique("playthroughs_id_character_uq").on(t.id, t.characterId),
    uniqueIndex("playthroughs_active_uq")
      .on(t.characterId)
      .where(sql`${t.isActive} = true`),
    index("playthroughs_character_idx").on(t.characterId),
  ],
);

export const characterQuestStatus = pgTable(
  "character_quest_status",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    status: questProgressStatusEnum("status").notNull().default("not_started"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    note: text("note"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("character_quest_status_character_quest_uq").on(t.characterId, t.questId),
    index("character_quest_status_character_status_idx").on(t.characterId, t.status),
  ],
);

export const characterStepProgress = pgTable(
  "character_step_progress",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    status: stepProgressStatusEnum("status").notNull().default("not_started"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique("character_step_progress_character_step_uq").on(t.characterId, t.stepId)],
);

export const characterChoices = pgTable(
  "character_choices",
  {
    id: id(),
    playthroughId: uuid("playthrough_id")
      .notNull()
      .references(() => playthroughs.id, { onDelete: "cascade" }),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    dialogueNodeId: uuid("dialogue_node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    dialogueNodeRevisionId: uuid("dialogue_node_revision_id")
      .notNull()
      .references(() => dialogueNodeRevisions.id, { onDelete: "restrict" }),
    dialogueOptionId: uuid("dialogue_option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    dialogueOptionRevisionId: uuid("dialogue_option_revision_id")
      .notNull()
      .references(() => dialogueOptionRevisions.id, { onDelete: "restrict" }),
    gameVersionId: uuid("game_version_id").references(() => gameVersions.id, {
      onDelete: "restrict",
    }),
    chosenAt: timestamp("chosen_at", { withTimezone: true }).notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("character_choices_playthrough_node_uq").on(t.playthroughId, t.dialogueNodeId),
    index("character_choices_character_idx").on(t.characterId),
    index("character_choices_node_idx").on(t.dialogueNodeId),
    index("character_choices_node_revision_idx").on(t.dialogueNodeRevisionId),
    index("character_choices_option_revision_idx").on(t.dialogueOptionRevisionId),
    foreignKey({
      name: "character_choices_option_node_fk",
      columns: [t.dialogueOptionId, t.dialogueNodeId],
      foreignColumns: [dialogueOptions.id, dialogueOptions.nodeId],
    }).onDelete("restrict"),
    foreignKey({
      name: "character_choices_option_revision_option_fk",
      columns: [t.dialogueOptionRevisionId, t.dialogueOptionId],
      foreignColumns: [dialogueOptionRevisions.id, dialogueOptionRevisions.optionId],
    }).onDelete("restrict"),
    foreignKey({
      name: "character_choices_node_revision_node_fk",
      columns: [t.dialogueNodeRevisionId, t.dialogueNodeId],
      foreignColumns: [dialogueNodeRevisions.id, dialogueNodeRevisions.nodeId],
    }).onDelete("restrict"),
    foreignKey({
      name: "character_choices_playthrough_character_fk",
      columns: [t.playthroughId, t.characterId],
      foreignColumns: [playthroughs.id, playthroughs.characterId],
    }).onDelete("cascade"),
  ],
);

export const characterMarkers = pgTable(
  "character_markers",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    markerId: uuid("marker_id")
      .notNull()
      .references(() => mapMarkers.id, { onDelete: "restrict" }),
    found: boolean("found").notNull().default(false),
    foundAt: timestamp("found_at", { withTimezone: true }),
  },
  (t) => [unique("character_markers_character_marker_uq").on(t.characterId, t.markerId)],
);

export const characterCollectibles = pgTable(
  "character_collectibles",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    collectibleId: uuid("collectible_id")
      .notNull()
      .references(() => collectibles.id, { onDelete: "restrict" }),
    collectedCount: integer("collected_count").notNull().default(0),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    unique("character_collectibles_character_collectible_uq").on(
      t.characterId,
      t.collectibleId,
    ),
  ],
);

export const checklists = pgTable("checklists", {
  id: id(),
  characterId: uuid("character_id")
    .notNull()
    .references(() => characters.id, { onDelete: "cascade" }),
  guideVersionId: uuid("guide_version_id").references(() => guideVersions.id, {
    onDelete: "set null",
  }),
  scope: checklistScopeEnum("scope").notNull(),
  createdAt: createdAt(),
});

export const checklistItems = pgTable(
  "checklist_items",
  {
    id: id(),
    checklistId: uuid("checklist_id")
      .notNull()
      .references(() => checklists.id, { onDelete: "cascade" }),
    itemType: checklistItemTypeEnum("item_type").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    markerId: uuid("marker_id").references(() => mapMarkers.id, { onDelete: "restrict" }),
    collectibleId: uuid("collectible_id").references(() => collectibles.id, {
      onDelete: "restrict",
    }),
    campaignId: uuid("campaign_id").references(() => rewardCampaigns.id, {
      onDelete: "restrict",
    }),
    isDone: boolean("is_done").notNull().default(false),
    doneAt: timestamp("done_at", { withTimezone: true }),
    position: integer("position").notNull(),
  },
  (t) => [
    uniqueIndex("checklist_items_quest_uq")
      .on(t.checklistId, t.questId)
      .where(sql`${t.questId} IS NOT NULL`),
    uniqueIndex("checklist_items_step_uq")
      .on(t.checklistId, t.stepId)
      .where(sql`${t.stepId} IS NOT NULL`),
    uniqueIndex("checklist_items_marker_uq")
      .on(t.checklistId, t.markerId)
      .where(sql`${t.markerId} IS NOT NULL`),
    uniqueIndex("checklist_items_collectible_uq")
      .on(t.checklistId, t.collectibleId)
      .where(sql`${t.collectibleId} IS NOT NULL`),
    uniqueIndex("checklist_items_campaign_uq")
      .on(t.checklistId, t.campaignId)
      .where(sql`${t.campaignId} IS NOT NULL`),
  ],
);
