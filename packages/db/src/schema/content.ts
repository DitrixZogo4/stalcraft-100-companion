import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts, changeEvents, gameVersions, sources } from "./core.ts";
import {
  confidenceEnum,
  conditionTypeEnum,
  consequenceTypeEnum,
  factionSideEnum,
  itemTypeEnum,
  questEdgeRelationEnum,
  questTypeEnum,
  rewardTypeEnum,
  sideScopeEnum,
  stepTypeEnum,
} from "./enums.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();
const archivedAt = () => timestamp("archived_at", { withTimezone: true });

const revisionCommon = () => ({
  revisionNo: integer("revision_no").notNull(),
  gameVersionId: uuid("game_version_id").references(() => gameVersions.id, {
    onDelete: "restrict",
  }),
  confidence: confidenceEnum("confidence").notNull().default("unconfirmed"),
  sourceId: uuid("source_id")
    .notNull()
    .references(() => sources.id, { onDelete: "restrict" }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  verifiedBy: uuid("verified_by").references(() => accounts.id, { onDelete: "set null" }),
  changeSummary: text("change_summary"),
  changeEventId: uuid("change_event_id").references(() => changeEvents.id, {
    onDelete: "set null",
  }),
  createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
  isCurrent: boolean("is_current").notNull().default(true),
  createdAt: createdAt(),
});

export const factions = pgTable("factions", {
  id: id(),
  code: text("code").notNull().unique(),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const factionRevisions = pgTable(
  "faction_revisions",
  {
    id: id(),
    factionId: uuid("faction_id")
      .notNull()
      .references(() => factions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    name: text("name").notNull(),
    side: factionSideEnum("side"),
    description: text("description"),
  },
  (t) => [
    unique("faction_revisions_faction_revision_uq").on(t.factionId, t.revisionNo),
    uniqueIndex("faction_revisions_current_uq")
      .on(t.factionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const items = pgTable("items", {
  id: id(),
  slug: text("slug").unique(),
  createdAt: createdAt(),
  archivedAt: archivedAt(),
});

export const itemRevisions = pgTable(
  "item_revisions",
  {
    id: id(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    name: text("name").notNull(),
    itemType: itemTypeEnum("item_type"),
    iconObjectKey: text("icon_object_key"),
    description: text("description"),
    externalId: text("external_id"),
    realm: text("realm"),
    category: text("category"),
    sourcePath: text("source_path"),
    upstreamCommitSha: text("upstream_commit_sha"),
    sourcePayload: jsonb("source_payload"),
  },
  (t) => [
    check(
      "item_revisions_realm_chk",
      sql`${t.realm} IS NULL OR ${t.realm} IN ('global', 'ru')`,
    ),
    check(
      "item_revisions_upstream_commit_sha_chk",
      sql`${t.upstreamCommitSha} IS NULL OR ${t.upstreamCommitSha} ~ '^[a-f0-9]{40}
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
`,
    ),
    unique("item_revisions_item_revision_uq").on(t.itemId, t.revisionNo),
    uniqueIndex("item_revisions_current_uq")
      .on(t.itemId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
`,
    ),
    uniqueIndex("item_revisions_current_uq")
      .on(t.itemId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
`,
    ),
    unique("item_revisions_item_revision_uq").on(t.itemId, t.revisionNo),
    uniqueIndex("item_revisions_current_uq")
      .on(t.itemId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
`,
    ),
    uniqueIndex("item_revisions_current_uq")
      .on(t.itemId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
`,
    ),
    unique("item_revisions_item_revision_uq").on(t.itemId, t.revisionNo),
    uniqueIndex("item_revisions_current_uq")
      .on(t.itemId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
`,
    ),
    uniqueIndex("item_revisions_current_uq")
      .on(t.itemId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
`,
    ),
    unique("item_revisions_item_revision_uq").on(t.itemId, t.revisionNo),
    uniqueIndex("item_revisions_current_uq")
      .on(t.itemId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const quests = pgTable("quests", {
  id: id(),
  slug: text("slug").notNull().unique(),
  questType: questTypeEnum("quest_type").notNull(),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const questRevisions = pgTable(
  "quest_revisions",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    summary: text("summary"),
    levelHint: text("level_hint"),
  },
  (t) => [
    unique("quest_revisions_quest_revision_uq").on(t.questId, t.revisionNo),
    uniqueIndex("quest_revisions_current_uq")
      .on(t.questId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questSteps = pgTable(
  "quest_steps",
  {
    id: id(),
    questId: uuid("quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "restrict" }),
    stepKey: text("step_key").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("quest_steps_quest_step_key_uq").on(t.questId, t.stepKey),
    unique("quest_steps_quest_position_uq").on(t.questId, t.position),
  ],
);

export const questStepRevisions = pgTable(
  "quest_step_revisions",
  {
    id: id(),
    questStepId: uuid("quest_step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    stepType: stepTypeEnum("step_type").notNull(),
  },
  (t) => [
    unique("quest_step_revisions_step_revision_uq").on(t.questStepId, t.revisionNo),
    uniqueIndex("quest_step_revisions_current_uq")
      .on(t.questStepId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const questEdges = pgTable(
  "quest_edges",
  {
    id: id(),
    fromQuestId: uuid("from_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    toQuestId: uuid("to_quest_id")
      .notNull()
      .references(() => quests.id, { onDelete: "cascade" }),
    relation: questEdgeRelationEnum("relation").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("quest_edges_from_to_relation_uq").on(t.fromQuestId, t.toQuestId, t.relation)],
);

export const questEdgeRevisions = pgTable(
  "quest_edge_revisions",
  {
    id: id(),
    questEdgeId: uuid("quest_edge_id")
      .notNull()
      .references(() => questEdges.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    condition: jsonb("condition"),
  },
  (t) => [
    unique("quest_edge_revisions_edge_revision_uq").on(t.questEdgeId, t.revisionNo),
    uniqueIndex("quest_edge_revisions_current_uq")
      .on(t.questEdgeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepConditions = pgTable(
  "step_conditions",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    conditionKey: text("condition_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_conditions_step_key_uq").on(t.stepId, t.conditionKey)],
);

export const stepConditionRevisions = pgTable(
  "step_condition_revisions",
  {
    id: id(),
    stepConditionId: uuid("step_condition_id")
      .notNull()
      .references(() => stepConditions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    conditionType: conditionTypeEnum("condition_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
  },
  (t) => [
    unique("step_condition_revisions_condition_revision_uq").on(t.stepConditionId, t.revisionNo),
    uniqueIndex("step_condition_revisions_current_uq")
      .on(t.stepConditionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const stepRewards = pgTable(
  "step_rewards",
  {
    id: id(),
    stepId: uuid("step_id")
      .notNull()
      .references(() => questSteps.id, { onDelete: "cascade" }),
    rewardKey: text("reward_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("step_rewards_step_key_uq").on(t.stepId, t.rewardKey)],
);

export const stepRewardRevisions = pgTable(
  "step_reward_revisions",
  {
    id: id(),
    stepRewardId: uuid("step_reward_id")
      .notNull()
      .references(() => stepRewards.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    amount: numeric("amount"),
    note: text("note"),
    isOptimal: boolean("is_optimal").notNull().default(false),
  },
  (t) => [
    unique("step_reward_revisions_reward_revision_uq").on(t.stepRewardId, t.revisionNo),
    uniqueIndex("step_reward_revisions_current_uq")
      .on(t.stepRewardId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueNodes = pgTable(
  "dialogue_nodes",
  {
    id: id(),
    dialogueId: uuid("dialogue_id").notNull(),
    questId: uuid("quest_id").references(() => quests.id, { onDelete: "restrict" }),
    stepId: uuid("step_id").references(() => questSteps.id, { onDelete: "restrict" }),
    nodeKey: text("node_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_nodes_dialogue_node_key_uq").on(t.dialogueId, t.nodeKey),
    index("dialogue_nodes_quest_idx").on(t.questId),
    index("dialogue_nodes_step_idx").on(t.stepId),
  ],
);

export const dialogueNodeRevisions = pgTable(
  "dialogue_node_revisions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    speaker: text("speaker").notNull(),
    npcName: text("npc_name"),
    text: text("text").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    unique("dialogue_node_revisions_node_revision_uq").on(t.nodeId, t.revisionNo),
    unique("dialogue_node_revisions_id_node_uq").on(t.id, t.nodeId),
    uniqueIndex("dialogue_node_revisions_current_uq")
      .on(t.nodeId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const dialogueOptions = pgTable(
  "dialogue_options",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => dialogueNodes.id, { onDelete: "cascade" }),
    optionKey: text("option_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [
    unique("dialogue_options_node_option_key_uq").on(t.nodeId, t.optionKey),
    unique("dialogue_options_id_node_uq").on(t.id, t.nodeId),
  ],
);

export const dialogueOptionRevisions = pgTable(
  "dialogue_option_revisions",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    text: text("text").notNull(),
    position: integer("position").notNull(),
    nextNodeId: uuid("next_node_id").references(() => dialogueNodes.id, { onDelete: "set null" }),
    requirement: jsonb("requirement"),
    isRecommended: boolean("is_recommended").notNull().default(false),
    recommendationReason: text("recommendation_reason"),
  },
  (t) => [
    unique("dialogue_option_revisions_option_revision_uq").on(t.optionId, t.revisionNo),
    unique("dialogue_option_revisions_id_option_uq").on(t.id, t.optionId),
    uniqueIndex("dialogue_option_revisions_current_uq")
      .on(t.optionId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const choiceConsequences = pgTable(
  "choice_consequences",
  {
    id: id(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => dialogueOptions.id, { onDelete: "cascade" }),
    consequenceKey: text("consequence_key").notNull(),
    createdAt: createdAt(),
    archivedAt: archivedAt(),
  },
  (t) => [unique("choice_consequences_option_key_uq").on(t.optionId, t.consequenceKey)],
);

export const choiceConsequenceRevisions = pgTable(
  "choice_consequence_revisions",
  {
    id: id(),
    choiceConsequenceId: uuid("choice_consequence_id")
      .notNull()
      .references(() => choiceConsequences.id, { onDelete: "restrict" }),
    ...revisionCommon(),
    consequenceType: consequenceTypeEnum("consequence_type").notNull(),
    targetQuestRevisionId: uuid("target_quest_revision_id").references(() => questRevisions.id, {
      onDelete: "restrict",
    }),
    targetStepRevisionId: uuid("target_step_revision_id").references(() => questStepRevisions.id, {
      onDelete: "restrict",
    }),
    targetItemRevisionId: uuid("target_item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    params: jsonb("params").notNull().default({}),
    description: text("description").notNull(),
    isPositive: boolean("is_positive"),
  },
  (t) => [
    unique("choice_consequence_revisions_consequence_revision_uq").on(
      t.choiceConsequenceId,
      t.revisionNo,
    ),
    uniqueIndex("choice_consequence_revisions_current_uq")
      .on(t.choiceConsequenceId)
      .where(sql`${t.isCurrent} = true`),
  ],
);
