import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { claims } from "./claims.ts";
import { changeEvents, sourceSnapshots, sources } from "./core.ts";
import { impactOutcomeEnum, impactSubjectTypeEnum } from "./enums.ts";
import { reviewItems } from "./review.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);

/**
 * Impact analysis run for one change event (T-703).
 *
 * One row per `change_event` (`impact_analyses_change_event_uq`), written in
 * the same transaction as the affected-object records, so a redelivered or
 * concurrent analysis cannot create a second run or duplicate links.
 */
export const impactAnalyses = pgTable(
  "impact_analyses",
  {
    id: id(),
    changeEventId: uuid("change_event_id")
      .notNull()
      .references(() => changeEvents.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict" }),
    previousSnapshotId: uuid("previous_snapshot_id").references(() => sourceSnapshots.id, {
      onDelete: "restrict",
    }),
    analyzedAt: timestamp("analyzed_at", { withTimezone: true }).notNull(),
    claimsCount: integer("claims_count").notNull().default(0),
    entitiesCount: integer("entities_count").notNull().default(0),
    guidesCount: integer("guides_count").notNull().default(0),
    reviewItemsCreated: integer("review_items_created").notNull().default(0),
    reviewItemsExisting: integer("review_items_existing").notNull().default(0),
  },
  (t) => [
    unique("impact_analyses_change_event_uq").on(t.changeEventId),
    index("impact_analyses_source_idx").on(t.sourceId),
  ],
);

/**
 * One affected object recorded by an impact analysis (T-703).
 *
 * `subject_id` is the stable id of the original entity (claim, guide, quest,
 * quest step, ...). It is polymorphic by design because the model has several
 * independent entity tables; `subject_type` identifies the table. The unique
 * key `(change_event_id, subject_type, subject_id)` keeps repeated analysis of
 * the same event idempotent.
 */
export const impactItems = pgTable(
  "impact_items",
  {
    id: id(),
    analysisId: uuid("analysis_id")
      .notNull()
      .references(() => impactAnalyses.id, { onDelete: "cascade" }),
    changeEventId: uuid("change_event_id")
      .notNull()
      .references(() => changeEvents.id, { onDelete: "cascade" }),
    subjectType: impactSubjectTypeEnum("subject_type").notNull(),
    subjectId: uuid("subject_id").notNull(),
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    result: impactOutcomeEnum("result").notNull(),
    analyzedAt: timestamp("analyzed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    unique("impact_items_event_subject_uq").on(t.changeEventId, t.subjectType, t.subjectId),
    index("impact_items_analysis_idx").on(t.analysisId),
    index("impact_items_subject_idx").on(t.subjectType, t.subjectId),
    index("impact_items_claim_idx").on(t.claimId),
  ],
);

/** Many-to-many link between an affected object and its review tasks. */
export const impactItemReviewItems = pgTable(
  "impact_item_review_items",
  {
    id: id(),
    impactItemId: uuid("impact_item_id")
      .notNull()
      .references(() => impactItems.id, { onDelete: "cascade" }),
    reviewItemId: uuid("review_item_id")
      .notNull()
      .references(() => reviewItems.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique("impact_item_review_items_pair_uq").on(t.impactItemId, t.reviewItemId),
    index("impact_item_review_items_review_item_idx").on(t.reviewItemId),
  ],
);
