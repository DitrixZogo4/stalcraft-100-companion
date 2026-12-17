import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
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
import { itemRevisions } from "./content.ts";
import {
  confidenceEnum,
  regionRuleModeEnum,
  rewardCampaignKindEnum,
  rewardClaimStatusEnum,
  rewardRuleTypeEnum,
  rewardTypeEnum,
} from "./enums.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();

export const rewardCampaigns = pgTable("reward_campaigns", {
  id: id(),
  slug: text("slug").notNull().unique(),
  kind: rewardCampaignKindEnum("kind").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const rewardCampaignRevisions = pgTable(
  "reward_campaign_revisions",
  {
    id: id(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => rewardCampaigns.id, { onDelete: "restrict" }),
    revisionNo: integer("revision_no").notNull(),
    gameVersionId: uuid("game_version_id").references(() => gameVersions.id, {
      onDelete: "restrict",
    }),
    title: text("title").notNull(),
    description: text("description"),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    confidence: confidenceEnum("confidence").notNull().default("unconfirmed"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedBy: uuid("verified_by").references(() => accounts.id, { onDelete: "set null" }),
    changeSummary: text("change_summary"),
    changeEventId: uuid("change_event_id").references(() => changeEvents.id, {
      onDelete: "set null",
    }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    isCurrent: boolean("is_current").notNull().default(true),
    createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("reward_campaign_revisions_id_campaign_uq").on(t.id, t.campaignId),
    unique("reward_campaign_revisions_campaign_revision_uq").on(t.campaignId, t.revisionNo),
    uniqueIndex("reward_campaign_revisions_current_uq")
      .on(t.campaignId)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const rewardCampaignRevocations = pgTable(
  "reward_campaign_revocations",
  {
    id: id(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => rewardCampaigns.id, { onDelete: "restrict" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }).notNull(),
    reason: text("reason"),
    sourceId: uuid("source_id").references(() => sources.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("reward_campaign_revocations_campaign_revoked_idx").on(t.campaignId, t.revokedAt)],
);

export const promoCodes = pgTable(
  "promo_codes",
  {
    id: id(),
    campaignRevisionId: uuid("campaign_revision_id")
      .notNull()
      .references(() => rewardCampaignRevisions.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    codeNormalized: text("code_normalized").notNull(),
    redeemUrl: text("redeem_url"),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("promo_codes_revision_code_normalized_uq").on(t.campaignRevisionId, t.codeNormalized),
  ],
);

export const rewardItems = pgTable(
  "reward_items",
  {
    id: id(),
    campaignRevisionId: uuid("campaign_revision_id")
      .notNull()
      .references(() => rewardCampaignRevisions.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    rewardType: rewardTypeEnum("reward_type").notNull(),
    itemRevisionId: uuid("item_revision_id").references(() => itemRevisions.id, {
      onDelete: "restrict",
    }),
    amount: numeric("amount"),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    // T-608: reward_type = 'item' requires item_revision_id (0009 check) and
    // reward_type <> 'item' forbids item_revision_id (migration 0016).
    check(
      "reward_items_reward_type_non_item_chk",
      sql`${t.rewardType} = 'item' OR ${t.itemRevisionId} IS NULL`,
    ),
    index("reward_items_campaign_revision_idx").on(t.campaignRevisionId),
  ],
);

export const rewardRules = pgTable(
  "reward_rules",
  {
    id: id(),
    campaignRevisionId: uuid("campaign_revision_id")
      .notNull()
      .references(() => rewardCampaignRevisions.id, { onDelete: "cascade" }),
    ruleType: rewardRuleTypeEnum("rule_type").notNull(),
    params: jsonb("params").notNull().default({}),
    description: text("description"),
    createdAt: createdAt(),
  },
  (t) => [index("reward_rules_revision_rule_type_idx").on(t.campaignRevisionId, t.ruleType)],
);

export const rewardRegionRules = pgTable(
  "reward_region_rules",
  {
    id: id(),
    campaignRevisionId: uuid("campaign_revision_id")
      .notNull()
      .references(() => rewardCampaignRevisions.id, { onDelete: "cascade" }),
    mode: regionRuleModeEnum("mode").notNull(),
    countryCode: text("country_code").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("reward_region_rules_revision_mode_country_uq").on(
      t.campaignRevisionId,
      t.mode,
      t.countryCode,
    ),
    index("reward_region_rules_campaign_revision_idx").on(t.campaignRevisionId),
  ],
);

export const accountRewardClaims = pgTable(
  "account_reward_claims",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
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
    unique("account_reward_claims_account_campaign_uq").on(t.accountId, t.campaignId),
    foreignKey({
      name: "account_reward_claims_revision_campaign_fk",
      columns: [t.campaignRevisionId, t.campaignId],
      foreignColumns: [rewardCampaignRevisions.id, rewardCampaignRevisions.campaignId],
    }).onDelete("restrict"),
  ],
);
