import { sql } from "drizzle-orm";
import {
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { sources } from "./core.ts";
import { characters } from "./characters.ts";
import { rewardCampaignRevisions, rewardCampaigns } from "./rewards.ts";
import { rewardClaimStatusEnum } from "./enums.ts";

const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();

export const characterEventParticipations = pgTable(
  "character_event_participations",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    eventCode: text("event_code").notNull(),
    participatedAt: timestamp("participated_at", { withTimezone: true }).notNull(),
    sourceId: uuid("source_id").references(() => sources.id, { onDelete: "set null" }),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("character_event_participations_character_event_uq").on(t.characterId, t.eventCode),
    index("character_event_participations_event_code_idx").on(t.eventCode),
  ],
);

export const characterRewardClaims = pgTable(
  "character_reward_claims",
  {
    id: id(),
    characterId: uuid("character_id")
      .notNull()
      .references(() => characters.id, { onDelete: "cascade" }),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => rewardCampaigns.id, { onDelete: "restrict" }),
    campaignRevisionId: uuid("campaign_revision_id")
      .notNull()
      .references(() => rewardCampaignRevisions.id, { onDelete: "restrict" }),
    status: rewardClaimStatusEnum("status").notNull().default("claimed"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    missedAt: timestamp("missed_at", { withTimezone: true }),
    skippedAt: timestamp("skipped_at", { withTimezone: true }),
    note: text("note"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("character_reward_claims_character_campaign_uq").on(t.characterId, t.campaignId),
    foreignKey({
      name: "character_reward_claims_revision_campaign_fk",
      columns: [t.campaignRevisionId, t.campaignId],
      foreignColumns: [rewardCampaignRevisions.id, rewardCampaignRevisions.campaignId],
    }).onDelete("restrict"),
  ],
);
