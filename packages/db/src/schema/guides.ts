import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { accounts, changeEvents, gameVersions, sources } from "./core.ts";
import { factions } from "./content.ts";
import { collectibleRevisions } from "./map.ts";
import { rewardCampaignRevisions } from "./rewards.ts";
import { dialogueOptionRevisions, questRevisions, questStepRevisions } from "./content.ts";
import { mapMarkerRevisions } from "./map.ts";
import { guideItemTypeEnum, guideStatusEnum, guideTypeEnum, sideScopeEnum } from "./enums.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();
const archivedAt = () => timestamp("archived_at", { withTimezone: true });

export const guides = pgTable("guides", {
  id: id(),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  guideType: guideTypeEnum("guide_type").notNull(),
  factionId: uuid("faction_id").references(() => factions.id, { onDelete: "restrict" }),
  sideScope: sideScopeEnum("side_scope").notNull().default("any"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  archivedAt: archivedAt(),
});

export const guideVersions = pgTable(
  "guide_versions",
  {
    id: id(),
    guideId: uuid("guide_id")
      .notNull()
      .references(() => guides.id, { onDelete: "restrict" }),
    versionNo: integer("version_no").notNull(),
    gameVersionId: uuid("game_version_id").references(() => gameVersions.id, {
      onDelete: "restrict",
    }),
    status: guideStatusEnum("status").notNull(),
    changeSummary: text("change_summary"),
    contentSnapshot: jsonb("content_snapshot").notNull(),
    contentHash: text("content_hash").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedBy: uuid("published_by").references(() => accounts.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    changeEventId: uuid("change_event_id").references(() => changeEvents.id, {
      onDelete: "set null",
    }),
    createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
  },
  (t) => [
    unique("guide_versions_guide_version_uq").on(t.guideId, t.versionNo),
    index("guide_versions_guide_version_desc_idx").on(t.guideId, t.versionNo.desc()),
    index("guide_versions_status_idx").on(t.status),
    index("guide_versions_source_idx").on(t.sourceId),
  ],
);

export const guideVersionItems = pgTable(
  "guide_version_items",
  {
    id: id(),
    guideVersionId: uuid("guide_version_id")
      .notNull()
      .references(() => guideVersions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    itemType: guideItemTypeEnum("item_type").notNull(),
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
    mapMarkerRevisionId: uuid("map_marker_revision_id").references(() => mapMarkerRevisions.id, {
      onDelete: "restrict",
    }),
    collectibleRevisionId: uuid("collectible_revision_id").references(
      () => collectibleRevisions.id,
      {
        onDelete: "restrict",
      },
    ),
    rewardCampaignRevisionId: uuid("reward_campaign_revision_id").references(
      () => rewardCampaignRevisions.id,
      { onDelete: "restrict" },
    ),
    note: text("note"),
  },
  (t) => [
    unique("guide_version_items_version_position_uq").on(t.guideVersionId, t.position),
    index("guide_version_items_quest_revision_idx").on(t.questRevisionId),
    index("guide_version_items_quest_step_revision_idx").on(t.questStepRevisionId),
    index("guide_version_items_dialogue_option_revision_idx").on(t.dialogueOptionRevisionId),
    index("guide_version_items_map_marker_revision_idx").on(t.mapMarkerRevisionId),
    index("guide_version_items_collectible_revision_idx").on(t.collectibleRevisionId),
    index("guide_version_items_reward_campaign_revision_idx").on(t.rewardCampaignRevisionId),
  ],
);
