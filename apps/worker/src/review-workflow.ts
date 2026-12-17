import type { DbClient } from "@stalcraft/db/client";
import {
  changeEvents,
  claims,
  impactItemReviewItems,
  impactItems,
  reviewItems,
} from "@stalcraft/db/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

export type ReviewItemStatus = Exclude<typeof reviewItems.$inferInsert.status, undefined>;
export type ReviewRevisionKind = Exclude<
  typeof reviewItems.$inferInsert.resolutionRevisionType,
  undefined | null
>;
export type ReviewSubjectType =
  | "claim"
  | "guide"
  | "quest"
  | "quest_step"
  | "quest_edge"
  | "step_condition"
  | "dialogue_option"
  | "map_marker"
  | "reward_campaign";

/** A domain error that a retry cannot fix. */
export class ReviewWorkflowError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ReviewWorkflowError";
    this.code = code;
  }
}

export interface ReviewResolutionRevisionInput {
  readonly type: ReviewRevisionKind;
  readonly id: string;
}

export interface ReviewItemSubject {
  readonly type: ReviewSubjectType;
  readonly id: string;
}

export interface ReviewItemChangeEvent {
  readonly id: string;
  readonly sourceId: string;
  readonly snapshotId: string;
  readonly previousSnapshotId: string | null;
  readonly severity: string;
  readonly summary: string;
  readonly detectedAt: Date;
  readonly status: string;
}

export interface ReviewItemImpactItem {
  readonly id: string;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly claimId: string | null;
  readonly reason: string;
  readonly result: string;
  readonly analyzedAt: Date;
}

export interface ReviewItemDetail {
  readonly id: string;
  readonly status: ReviewItemStatus;
  readonly reason: string;
  readonly changeEventId: string | null;
  readonly assignedTo: string | null;
  readonly resolutionNote: string | null;
  readonly createdAt: Date;
  readonly resolvedAt: Date | null;
  readonly subject: ReviewItemSubject;
  readonly changeEvent: ReviewItemChangeEvent | null;
  readonly impactItems: readonly ReviewItemImpactItem[];
  readonly resolutionRevision: ReviewResolutionRevisionInput | null;
}

type DbTransaction = Parameters<Parameters<DbClient["db"]["transaction"]>[0]>[0];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value: unknown, code: string, label: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new ReviewWorkflowError(code, `${label} must be a UUID.`);
  }
  return value;
}

const REVIEW_SUBJECT_COLUMNS = [
  { type: "claim", column: "claimId" },
  { type: "guide", column: "guideId" },
  { type: "quest", column: "questId" },
  { type: "quest_step", column: "questStepId" },
  { type: "quest_edge", column: "questEdgeId" },
  { type: "step_condition", column: "stepConditionId" },
  { type: "dialogue_option", column: "dialogueOptionId" },
  { type: "map_marker", column: "mapMarkerId" },
  { type: "reward_campaign", column: "rewardCampaignId" },
] as const;

type ReviewItemRow = typeof reviewItems.$inferSelect;

function resolveSubject(row: ReviewItemRow): ReviewItemSubject {
  for (const candidate of REVIEW_SUBJECT_COLUMNS) {
    const value = row[candidate.column];
    if (value) {
      return { type: candidate.type, id: value };
    }
  }
  throw new ReviewWorkflowError(
    "invalid_review_item",
    `review item ${row.id} has no subject entity.`,
  );
}

interface RevisionTableDescriptor {
  readonly tableName: string;
  readonly entityColumnName: string;
  readonly subjectType: ReviewSubjectType | null;
}

const REVISION_TABLES: Record<ReviewRevisionKind, RevisionTableDescriptor> = {
  faction: {
    tableName: "faction_revisions",
    entityColumnName: "faction_id",
    subjectType: null,
  },
  item: { tableName: "item_revisions", entityColumnName: "item_id", subjectType: null },
  quest: { tableName: "quest_revisions", entityColumnName: "quest_id", subjectType: "quest" },
  quest_step: {
    tableName: "quest_step_revisions",
    entityColumnName: "quest_step_id",
    subjectType: "quest_step",
  },
  quest_edge: {
    tableName: "quest_edge_revisions",
    entityColumnName: "quest_edge_id",
    subjectType: "quest_edge",
  },
  step_condition: {
    tableName: "step_condition_revisions",
    entityColumnName: "step_condition_id",
    subjectType: "step_condition",
  },
  step_reward: {
    tableName: "step_reward_revisions",
    entityColumnName: "step_reward_id",
    subjectType: null,
  },
  dialogue_node: {
    tableName: "dialogue_node_revisions",
    entityColumnName: "node_id",
    subjectType: null,
  },
  dialogue_option: {
    tableName: "dialogue_option_revisions",
    entityColumnName: "option_id",
    subjectType: "dialogue_option",
  },
  choice_consequence: {
    tableName: "choice_consequence_revisions",
    entityColumnName: "choice_consequence_id",
    subjectType: null,
  },
  map_marker: {
    tableName: "map_marker_revisions",
    entityColumnName: "marker_id",
    subjectType: "map_marker",
  },
  collectible: {
    tableName: "collectible_revisions",
    entityColumnName: "collectible_id",
    subjectType: null,
  },
  reward_campaign: {
    tableName: "reward_campaign_revisions",
    entityColumnName: "campaign_id",
    subjectType: "reward_campaign",
  },
  guide_version: {
    tableName: "guide_versions",
    entityColumnName: "guide_id",
    subjectType: "guide",
  },
};

async function loadReviewItem(
  tx: DbTransaction,
  reviewItemId: string,
): Promise<ReviewItemDetail | null> {
  const [row] = await tx
    .select()
    .from(reviewItems)
    .where(eq(reviewItems.id, reviewItemId))
    .limit(1);
  if (!row) {
    return null;
  }
  const subject = resolveSubject(row);

  let changeEvent: ReviewItemChangeEvent | null = null;
  if (row.changeEventId) {
    const [event] = await tx
      .select({
        id: changeEvents.id,
        sourceId: changeEvents.sourceId,
        snapshotId: changeEvents.snapshotId,
        previousSnapshotId: changeEvents.previousSnapshotId,
        severity: changeEvents.severity,
        summary: changeEvents.summary,
        detectedAt: changeEvents.detectedAt,
        status: changeEvents.status,
      })
      .from(changeEvents)
      .where(eq(changeEvents.id, row.changeEventId))
      .limit(1);
    if (event) {
      changeEvent = event;
    }
  }

  const linkedImpactItems = await tx
    .select({
      id: impactItems.id,
      subjectType: impactItems.subjectType,
      subjectId: impactItems.subjectId,
      claimId: impactItems.claimId,
      reason: impactItems.reason,
      result: impactItems.result,
      analyzedAt: impactItems.analyzedAt,
    })
    .from(impactItemReviewItems)
    .innerJoin(impactItems, eq(impactItemReviewItems.impactItemId, impactItems.id))
    .where(eq(impactItemReviewItems.reviewItemId, reviewItemId))
    .orderBy(asc(impactItems.subjectType), asc(impactItems.subjectId));

  const resolutionRevision: ReviewResolutionRevisionInput | null =
    row.resolutionRevisionType && row.resolutionRevisionId
      ? { type: row.resolutionRevisionType, id: row.resolutionRevisionId }
      : null;

  return {
    id: row.id,
    status: row.status,
    reason: row.reason,
    changeEventId: row.changeEventId,
    assignedTo: row.assignedTo,
    resolutionNote: row.resolutionNote,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    subject,
    changeEvent,
    impactItems: linkedImpactItems,
    resolutionRevision,
  };
}

async function loadRevisionEntityId(
  tx: DbTransaction,
  type: ReviewRevisionKind,
  revisionId: string,
): Promise<string | null> {
  const descriptor = REVISION_TABLES[type];
  const result = await tx.execute<{ entity_id: string }>(
    sql`select ${sql.identifier(descriptor.entityColumnName)}::text as entity_id from ${sql.identifier(descriptor.tableName)} where "id" = ${revisionId} limit 1`,
  );
  return result.rows[0]?.entity_id ?? null;
}

type ClaimRow = typeof claims.$inferSelect;

const CLAIM_REVISION_LINKS = [
  { column: "questRevisionId", type: "quest" },
  { column: "questStepRevisionId", type: "quest_step" },
  { column: "dialogueOptionRevisionId", type: "dialogue_option" },
  { column: "choiceConsequenceRevisionId", type: "choice_consequence" },
  { column: "stepRewardRevisionId", type: "step_reward" },
  { column: "questEdgeRevisionId", type: "quest_edge" },
  { column: "stepConditionRevisionId", type: "step_condition" },
  { column: "mapMarkerRevisionId", type: "map_marker" },
  { column: "collectibleRevisionId", type: "collectible" },
  { column: "itemRevisionId", type: "item" },
  { column: "factionRevisionId", type: "faction" },
  { column: "rewardCampaignRevisionId", type: "reward_campaign" },
] as const satisfies ReadonlyArray<{
  readonly column: keyof ClaimRow;
  readonly type: ReviewRevisionKind;
}>;

/**
 * A resolution revision must belong to the exact review subject:
 * - concrete entity subject: same revision kind and same stable entity id;
 * - claim subject: same revision kind and same logical entity as the claim's
 *   single typed revision reference;
 * - guide subject: only a `guide_version` of the same guide.
 * Any other existing revision is rejected with `invalid_resolution_revision`.
 */
async function assertResolutionRevisionMatchesSubject(
  tx: DbTransaction,
  subject: ReviewItemSubject,
  resolutionRevision: ReviewResolutionRevisionInput,
  revisionEntityId: string,
): Promise<void> {
  const reject = (detail: string): never => {
    throw new ReviewWorkflowError(
      "invalid_resolution_revision",
      `Resolution revision ${resolutionRevision.type}:${resolutionRevision.id} ${detail}.`,
    );
  };

  if (subject.type === "guide") {
    if (resolutionRevision.type !== "guide_version" || revisionEntityId !== subject.id) {
      reject(`does not belong to review subject guide:${subject.id}`);
    }
    return;
  }

  if (subject.type === "claim") {
    const [claimRow] = await tx.select().from(claims).where(eq(claims.id, subject.id)).limit(1);
    if (!claimRow) {
      throw new ReviewWorkflowError(
        "invalid_review_item",
        `Review item claim subject ${subject.id} was not found.`,
      );
    }
    const link = CLAIM_REVISION_LINKS.find((candidate) => claimRow[candidate.column] !== null);
    if (!link) {
      return reject(`cannot be matched to claim:${subject.id} without a typed revision reference`);
    }
    if (resolutionRevision.type !== link.type) {
      reject(`has type ${resolutionRevision.type}, expected ${link.type} for claim:${subject.id}`);
    }
    const claimRevisionId = claimRow[link.column];
    if (typeof claimRevisionId !== "string") {
      return reject(`cannot be matched to claim:${subject.id}`);
    }
    const claimEntityId = await loadRevisionEntityId(tx, link.type, claimRevisionId);
    if (claimEntityId === null || claimEntityId !== revisionEntityId) {
      reject(`does not belong to the logical entity of claim:${subject.id}`);
    }
    return;
  }

  const descriptor = REVISION_TABLES[resolutionRevision.type];
  if (descriptor.subjectType !== subject.type || revisionEntityId !== subject.id) {
    reject(`does not belong to review subject ${subject.type}:${subject.id}`);
  }
}

/**
 * Returns a review task with its reason, change event, linked impact items
 * (claims/entities/guides) and resolution data. Review tasks are never deleted.
 */
export async function getReviewItem(
  client: DbClient,
  reviewItemId: string,
): Promise<ReviewItemDetail | null> {
  const id = requireUuid(reviewItemId, "invalid_review_item_id", "reviewItemId");
  return client.db.transaction(async (tx) => loadReviewItem(tx, id));
}

export interface StartReviewItemInput {
  readonly reviewItemId: string;
  readonly assignedTo?: string | null;
  readonly now?: Date;
}

/** Moves an open review task to `in_progress` (idempotent while not terminal). */
export async function startReviewItem(
  client: DbClient,
  input: StartReviewItemInput,
): Promise<ReviewItemDetail> {
  const id = requireUuid(input.reviewItemId, "invalid_review_item_id", "reviewItemId");
  const assignedTo =
    input.assignedTo === undefined || input.assignedTo === null
      ? null
      : requireUuid(input.assignedTo, "invalid_assignee", "assignedTo");

  return client.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(reviewItems)
      .set({
        status: "in_progress",
        ...(input.assignedTo !== undefined ? { assignedTo } : {}),
      })
      .where(and(eq(reviewItems.id, id), inArray(reviewItems.status, ["open", "in_progress"])))
      .returning({ id: reviewItems.id });
    if (!updated) {
      const [existing] = await tx
        .select({ id: reviewItems.id })
        .from(reviewItems)
        .where(eq(reviewItems.id, id))
        .limit(1);
      if (!existing) {
        throw new ReviewWorkflowError("review_item_not_found", `Review item ${id} was not found.`);
      }
      throw new ReviewWorkflowError(
        "invalid_status_transition",
        `Review item ${id} is already resolved or rejected.`,
      );
    }
    const detail = await loadReviewItem(tx, id);
    if (!detail) {
      throw new ReviewWorkflowError("review_item_not_found", `Review item ${id} was not found.`);
    }
    return detail;
  });
}

interface CompleteReviewInput {
  readonly reviewItemId: string;
  readonly resolutionNote: string;
  readonly resolutionRevision?: ReviewResolutionRevisionInput | null;
  readonly now?: Date;
}

async function completeReviewItem(
  client: DbClient,
  input: CompleteReviewInput,
  status: "resolved" | "rejected",
): Promise<ReviewItemDetail> {
  const id = requireUuid(input.reviewItemId, "invalid_review_item_id", "reviewItemId");
  if (typeof input.resolutionNote !== "string" || input.resolutionNote.trim() === "") {
    throw new ReviewWorkflowError(
      "resolution_note_required",
      "Resolving or rejecting a review item requires a non-empty resolutionNote.",
    );
  }
  const resolutionNote = input.resolutionNote.trim();
  const resolutionRevision = input.resolutionRevision ?? null;
  if (resolutionRevision) {
    requireUuid(resolutionRevision.id, "invalid_resolution_revision", "resolutionRevision.id");
    if (!(resolutionRevision.type in REVISION_TABLES)) {
      throw new ReviewWorkflowError(
        "invalid_resolution_revision",
        `Unknown resolution revision type: ${String(resolutionRevision.type)}.`,
      );
    }
  }
  const now = input.now ?? new Date();

  return client.db.transaction(async (tx) => {
    const current = await loadReviewItem(tx, id);
    if (!current) {
      throw new ReviewWorkflowError("review_item_not_found", `Review item ${id} was not found.`);
    }

    if (resolutionRevision) {
      const revisionEntityId = await loadRevisionEntityId(
        tx,
        resolutionRevision.type,
        resolutionRevision.id,
      );
      if (revisionEntityId === null) {
        throw new ReviewWorkflowError(
          "revision_not_found",
          `Resolution revision ${resolutionRevision.type}:${resolutionRevision.id} was not found.`,
        );
      }
      await assertResolutionRevisionMatchesSubject(
        tx,
        current.subject,
        resolutionRevision,
        revisionEntityId,
      );
    }

    const [updated] = await tx
      .update(reviewItems)
      .set({
        status,
        resolutionNote,
        resolvedAt: now,
        resolutionRevisionType: resolutionRevision?.type ?? null,
        resolutionRevisionId: resolutionRevision?.id ?? null,
      })
      .where(and(eq(reviewItems.id, id), inArray(reviewItems.status, ["open", "in_progress"])))
      .returning({ id: reviewItems.id });
    if (!updated) {
      throw new ReviewWorkflowError(
        "invalid_status_transition",
        `Review item ${id} is already ${current.status}.`,
      );
    }

    const detail = await loadReviewItem(tx, id);
    if (!detail) {
      throw new ReviewWorkflowError("review_item_not_found", `Review item ${id} was not found.`);
    }
    return detail;
  });
}

/**
 * Marks a review task `resolved` with a resolution note and optional link to a
 * specific created revision. It does not auto-confirm linked claims or
 * auto-publish guides: those stay separate explicit actions. The row and its
 * history are preserved.
 */
export async function resolveReviewItem(
  client: DbClient,
  input: CompleteReviewInput,
): Promise<ReviewItemDetail> {
  return completeReviewItem(client, input, "resolved");
}

/**
 * Marks a review task `rejected` with a resolution note and optional revision
 * link. The row is preserved; no claim or guide is auto-confirmed.
 */
export async function rejectReviewItem(
  client: DbClient,
  input: CompleteReviewInput,
): Promise<ReviewItemDetail> {
  return completeReviewItem(client, input, "rejected");
}
