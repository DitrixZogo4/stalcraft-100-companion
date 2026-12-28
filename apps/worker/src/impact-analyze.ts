import type { DbClient } from "@stalcraft/db/client";
import {
  changeEvents,
  choiceConsequenceRevisions,
  claimHistory,
  claimSources,
  claims,
  collectibleRevisions,
  dialogueOptionRevisions,
  factionRevisions,
  guideVersionItems,
  guideVersions,
  impactAnalyses,
  impactItemReviewItems,
  impactItems,
  itemRevisions,
  mapMarkerRevisions,
  questEdgeRevisions,
  questEdges,
  questRevisions,
  questStepRevisions,
  questSteps,
  reviewItems,
  rewardCampaignRevisions,
  sources,
  stepConditionRevisions,
  stepConditions,
  stepRewardRevisions,
  stepRewards,
} from "@stalcraft/db/schema";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { fromDrizzle, type DrizzleTransactionLike, type PgBoss } from "pg-boss";
import type { Logger } from "./logger.ts";
import {
  buildImpactPlan,
  type ImpactEntitySubjectType,
  type ImpactPlanClaimInput,
  type ImpactPlanGuideInput,
  type ImpactSubjectType,
} from "./impact-analyzer.ts";
import { IMPACT_ANALYZE_QUEUE } from "./queues.ts";
import type { TrackedJobDefinition } from "./run-job.ts";

export interface ImpactAnalyzeJobData {
  readonly changeEventId: string;
  readonly sourceId: string;
  readonly snapshotId: string;
}

/** A payload/state error that retrying cannot fix. */
export class PermanentImpactAnalyzeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PermanentImpactAnalyzeError";
    this.code = code;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new PermanentImpactAnalyzeError(
      "invalid_payload",
      `impact_analyze payload.${field} must be a UUID.`,
    );
  }
  return value;
}

export function parseImpactAnalyzeJobData(data: unknown): ImpactAnalyzeJobData {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new PermanentImpactAnalyzeError(
      "invalid_payload",
      "impact_analyze payload must be an object.",
    );
  }
  const record = data as Record<string, unknown>;
  return {
    changeEventId: requireUuid(record, "changeEventId"),
    sourceId: requireUuid(record, "sourceId"),
    snapshotId: requireUuid(record, "snapshotId"),
  };
}

export function shouldRetryImpactAnalyzeError(error: unknown): boolean {
  if (error instanceof PermanentImpactAnalyzeError) {
    return false;
  }
  return true;
}

export interface ImpactAnalyzeStats {
  readonly [key: string]: unknown;
  readonly changeEventId: string;
  readonly sourceId: string;
  readonly snapshotId: string;
  readonly skipped?: boolean;
  readonly reason?: string;
  readonly duplicate?: boolean;
  readonly analysisId?: string;
  readonly linkedClaims?: number;
  readonly claimsMarked?: number;
  readonly claimsAlreadyNeedsReview?: number;
  readonly entitiesRecorded?: number;
  readonly guidesFlagged?: number;
  readonly guideVersionsFlagged?: number;
  readonly reviewItemsCreated?: number;
  readonly reviewItemsExisting?: number;
  readonly impactItems?: number;
  readonly reviewItemLinks?: number;
}

type DbTransaction = Parameters<Parameters<DbClient["db"]["transaction"]>[0]>[0];

const CLAIM_REVISION_FIELDS = [
  { field: "questRevisionId", subjectType: "quest" },
  { field: "questStepRevisionId", subjectType: "quest_step" },
  { field: "dialogueOptionRevisionId", subjectType: "dialogue_option" },
  { field: "choiceConsequenceRevisionId", subjectType: "choice_consequence" },
  { field: "stepRewardRevisionId", subjectType: "step_reward" },
  { field: "questEdgeRevisionId", subjectType: "quest_edge" },
  { field: "stepConditionRevisionId", subjectType: "step_condition" },
  { field: "mapMarkerRevisionId", subjectType: "map_marker" },
  { field: "collectibleRevisionId", subjectType: "collectible" },
  { field: "itemRevisionId", subjectType: "item" },
  { field: "factionRevisionId", subjectType: "faction" },
  { field: "rewardCampaignRevisionId", subjectType: "reward_campaign" },
] as const;

interface ClaimRow {
  readonly id: string;
  readonly claimKey: string;
  readonly questRevisionId: string | null;
  readonly questStepRevisionId: string | null;
  readonly dialogueOptionRevisionId: string | null;
  readonly choiceConsequenceRevisionId: string | null;
  readonly stepRewardRevisionId: string | null;
  readonly questEdgeRevisionId: string | null;
  readonly stepConditionRevisionId: string | null;
  readonly mapMarkerRevisionId: string | null;
  readonly collectibleRevisionId: string | null;
  readonly itemRevisionId: string | null;
  readonly factionRevisionId: string | null;
  readonly rewardCampaignRevisionId: string | null;
}

async function loadRevisionEntityIds(
  tx: DbTransaction,
  subjectType: ImpactEntitySubjectType,
  revisionIds: readonly string[],
): Promise<Map<string, string>> {
  if (revisionIds.length === 0) {
    return new Map();
  }
  const ids = [...revisionIds];
  switch (subjectType) {
    case "quest": {
      const rows = await tx
        .select({ id: questRevisions.id, entityId: questRevisions.questId })
        .from(questRevisions)
        .where(inArray(questRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "quest_step": {
      const rows = await tx
        .select({ id: questStepRevisions.id, entityId: questStepRevisions.questStepId })
        .from(questStepRevisions)
        .where(inArray(questStepRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "quest_edge": {
      const rows = await tx
        .select({ id: questEdgeRevisions.id, entityId: questEdgeRevisions.questEdgeId })
        .from(questEdgeRevisions)
        .where(inArray(questEdgeRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "step_condition": {
      const rows = await tx
        .select({ id: stepConditionRevisions.id, entityId: stepConditionRevisions.stepConditionId })
        .from(stepConditionRevisions)
        .where(inArray(stepConditionRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "step_reward": {
      const rows = await tx
        .select({ id: stepRewardRevisions.id, entityId: stepRewardRevisions.stepRewardId })
        .from(stepRewardRevisions)
        .where(inArray(stepRewardRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "dialogue_option": {
      const rows = await tx
        .select({ id: dialogueOptionRevisions.id, entityId: dialogueOptionRevisions.optionId })
        .from(dialogueOptionRevisions)
        .where(inArray(dialogueOptionRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "choice_consequence": {
      const rows = await tx
        .select({
          id: choiceConsequenceRevisions.id,
          entityId: choiceConsequenceRevisions.choiceConsequenceId,
        })
        .from(choiceConsequenceRevisions)
        .where(inArray(choiceConsequenceRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "map_marker": {
      const rows = await tx
        .select({ id: mapMarkerRevisions.id, entityId: mapMarkerRevisions.markerId })
        .from(mapMarkerRevisions)
        .where(inArray(mapMarkerRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "collectible": {
      const rows = await tx
        .select({ id: collectibleRevisions.id, entityId: collectibleRevisions.collectibleId })
        .from(collectibleRevisions)
        .where(inArray(collectibleRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "item": {
      const rows = await tx
        .select({ id: itemRevisions.id, entityId: itemRevisions.itemId })
        .from(itemRevisions)
        .where(inArray(itemRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "faction": {
      const rows = await tx
        .select({ id: factionRevisions.id, entityId: factionRevisions.factionId })
        .from(factionRevisions)
        .where(inArray(factionRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
    case "reward_campaign": {
      const rows = await tx
        .select({ id: rewardCampaignRevisions.id, entityId: rewardCampaignRevisions.campaignId })
        .from(rewardCampaignRevisions)
        .where(inArray(rewardCampaignRevisions.id, ids));
      return new Map(rows.map((row) => [row.id, row.entityId]));
    }
  }
}

interface GuideDependencyRow {
  readonly guideId: string;
  readonly guideVersionId: string;
  readonly questRevisionId: string | null;
  readonly questStepRevisionId: string | null;
  readonly dialogueOptionRevisionId: string | null;
  readonly mapMarkerRevisionId: string | null;
  readonly collectibleRevisionId: string | null;
  readonly rewardCampaignRevisionId: string | null;
}

interface GuideDependencyExpansion {
  readonly revisionIds: ReadonlySet<string>;
  readonly claimIdsByRevisionId: ReadonlyMap<string, ReadonlySet<string>>;
}

async function expandGuideDependencyRevisions(
  tx: DbTransaction,
  revisionIdsByType: ReadonlyMap<ImpactEntitySubjectType, ReadonlySet<string>>,
  revisionToClaimIds: ReadonlyMap<string, readonly string[]>,
): Promise<GuideDependencyExpansion> {
  const revisionIds = new Set<string>();
  const claimIdsByRevisionId = new Map<string, Set<string>>();

  const addDependency = (revisionId: string, claimIds: Iterable<string>): void => {
    revisionIds.add(revisionId);
    const linkedClaims = claimIdsByRevisionId.get(revisionId) ?? new Set<string>();
    for (const claimId of claimIds) linkedClaims.add(claimId);
    claimIdsByRevisionId.set(revisionId, linkedClaims);
  };

  for (const ids of revisionIdsByType.values()) {
    for (const revisionId of ids) {
      addDependency(revisionId, revisionToClaimIds.get(revisionId) ?? []);
    }
  }

  // A quest-edge revision changes the dependency graph between its two quests.
  // Any historical quest revision in a guide snapshot can therefore depend on
  // that edge, not only a direct claim revision for the edge itself.
  const questEdgeIds = [...(revisionIdsByType.get("quest_edge") ?? [])];
  if (questEdgeIds.length > 0) {
    const edgeRows = await tx
      .select({
        revisionId: questEdgeRevisions.id,
        fromQuestId: questEdges.fromQuestId,
        toQuestId: questEdges.toQuestId,
      })
      .from(questEdgeRevisions)
      .innerJoin(questEdges, eq(questEdgeRevisions.questEdgeId, questEdges.id))
      .where(inArray(questEdgeRevisions.id, questEdgeIds));
    const claimsByQuestId = new Map<string, Set<string>>();
    for (const row of edgeRows) {
      const claimIds = revisionToClaimIds.get(row.revisionId) ?? [];
      for (const questId of [row.fromQuestId, row.toQuestId]) {
        const linkedClaims = claimsByQuestId.get(questId) ?? new Set<string>();
        for (const claimId of claimIds) linkedClaims.add(claimId);
        claimsByQuestId.set(questId, linkedClaims);
      }
    }
    const questIds = [...claimsByQuestId.keys()];
    if (questIds.length > 0) {
      const questRevisionRows = await tx
        .select({ id: questRevisions.id, questId: questRevisions.questId })
        .from(questRevisions)
        .where(inArray(questRevisions.questId, questIds));
      for (const row of questRevisionRows) {
        addDependency(row.id, claimsByQuestId.get(row.questId) ?? []);
      }

      // Guides can pin a quest step without a separate quest item. A changed
      // prerequisite still affects those snapshots, so include every historical
      // step revision belonging to either endpoint quest.
      const questStepRevisionRows = await tx
        .select({ id: questStepRevisions.id, questId: questSteps.questId })
        .from(questStepRevisions)
        .innerJoin(questSteps, eq(questStepRevisions.questStepId, questSteps.id))
        .where(inArray(questSteps.questId, questIds));
      for (const row of questStepRevisionRows) {
        addDependency(row.id, claimsByQuestId.get(row.questId) ?? []);
      }
    }
  }

  // Step conditions and rewards are nested inside a quest step. Guide snapshots
  // may pin either that step revision or the containing quest revision, so both
  // historical reference levels must be considered when those child records
  // change.
  const claimsByStepId = new Map<string, Set<string>>();
  const stepConditionIds = [...(revisionIdsByType.get("step_condition") ?? [])];
  if (stepConditionIds.length > 0) {
    const conditionRows = await tx
      .select({
        revisionId: stepConditionRevisions.id,
        stepId: stepConditions.stepId,
      })
      .from(stepConditionRevisions)
      .innerJoin(stepConditions, eq(stepConditionRevisions.stepConditionId, stepConditions.id))
      .where(inArray(stepConditionRevisions.id, stepConditionIds));
    for (const row of conditionRows) {
      const linkedClaims = claimsByStepId.get(row.stepId) ?? new Set<string>();
      for (const claimId of revisionToClaimIds.get(row.revisionId) ?? []) {
        linkedClaims.add(claimId);
      }
      claimsByStepId.set(row.stepId, linkedClaims);
    }
  }

  const stepRewardIds = [...(revisionIdsByType.get("step_reward") ?? [])];
  if (stepRewardIds.length > 0) {
    const rewardRows = await tx
      .select({
        revisionId: stepRewardRevisions.id,
        stepId: stepRewards.stepId,
      })
      .from(stepRewardRevisions)
      .innerJoin(stepRewards, eq(stepRewardRevisions.stepRewardId, stepRewards.id))
      .where(inArray(stepRewardRevisions.id, stepRewardIds));
    for (const row of rewardRows) {
      const linkedClaims = claimsByStepId.get(row.stepId) ?? new Set<string>();
      for (const claimId of revisionToClaimIds.get(row.revisionId) ?? []) {
        linkedClaims.add(claimId);
      }
      claimsByStepId.set(row.stepId, linkedClaims);
    }
  }

  const stepIds = [...claimsByStepId.keys()];
  if (stepIds.length > 0) {
    const stepRows = await tx
      .select({ id: questSteps.id, questId: questSteps.questId })
      .from(questSteps)
      .where(inArray(questSteps.id, stepIds));
    const questIds = new Set<string>();
    for (const row of stepRows) questIds.add(row.questId);

    const [stepRevisionRows, questRevisionRows] = await Promise.all([
      tx
        .select({ id: questStepRevisions.id, questStepId: questStepRevisions.questStepId })
        .from(questStepRevisions)
        .where(inArray(questStepRevisions.questStepId, stepIds)),
      tx
        .select({ id: questRevisions.id, questId: questRevisions.questId })
        .from(questRevisions)
        .where(inArray(questRevisions.questId, [...questIds])),
    ]);

    for (const row of stepRevisionRows) {
      addDependency(row.id, claimsByStepId.get(row.questStepId) ?? []);
    }
    for (const row of stepRows) {
      const claimIds = claimsByStepId.get(row.id) ?? new Set<string>();
      for (const questRevision of questRevisionRows) {
        if (questRevision.questId === row.questId) {
          addDependency(questRevision.id, claimIds);
        }
      }
    }
  }

  return { revisionIds, claimIdsByRevisionId };
}

async function loadGuideDependencies(
  tx: DbTransaction,
  revisionIds: readonly string[],
): Promise<GuideDependencyRow[]> {
  if (revisionIds.length === 0) {
    return [];
  }
  const ids = [...revisionIds];
  return tx
    .select({
      guideId: guideVersions.guideId,
      guideVersionId: guideVersions.id,
      questRevisionId: guideVersionItems.questRevisionId,
      questStepRevisionId: guideVersionItems.questStepRevisionId,
      dialogueOptionRevisionId: guideVersionItems.dialogueOptionRevisionId,
      mapMarkerRevisionId: guideVersionItems.mapMarkerRevisionId,
      collectibleRevisionId: guideVersionItems.collectibleRevisionId,
      rewardCampaignRevisionId: guideVersionItems.rewardCampaignRevisionId,
    })
    .from(guideVersionItems)
    .innerJoin(guideVersions, eq(guideVersionItems.guideVersionId, guideVersions.id))
    .where(
      and(
        inArray(guideVersions.status, ["published", "needs_review"]),
        or(
          inArray(guideVersionItems.questRevisionId, ids),
          inArray(guideVersionItems.questStepRevisionId, ids),
          inArray(guideVersionItems.dialogueOptionRevisionId, ids),
          inArray(guideVersionItems.mapMarkerRevisionId, ids),
          inArray(guideVersionItems.collectibleRevisionId, ids),
          inArray(guideVersionItems.rewardCampaignRevisionId, ids),
        ),
      ),
    );
}

async function ensureReviewItem(
  tx: DbTransaction,
  input: {
    readonly changeEventId: string;
    readonly reason: string;
    readonly createdAt: Date;
    readonly claimId?: string;
    readonly guideId?: string;
  },
): Promise<{ readonly id: string; readonly created: boolean }> {
  const inserted = await tx
    .insert(reviewItems)
    .values({
      changeEventId: input.changeEventId,
      reason: input.reason,
      status: "open",
      createdAt: input.createdAt,
      ...(input.claimId !== undefined ? { claimId: input.claimId } : {}),
      ...(input.guideId !== undefined ? { guideId: input.guideId } : {}),
    })
    .onConflictDoNothing()
    .returning({ id: reviewItems.id });
  const createdRow = inserted[0];
  if (createdRow) {
    return { id: createdRow.id, created: true };
  }
  const condition =
    input.claimId !== undefined
      ? and(
          eq(reviewItems.changeEventId, input.changeEventId),
          eq(reviewItems.claimId, input.claimId),
        )
      : input.guideId !== undefined
        ? and(
            eq(reviewItems.changeEventId, input.changeEventId),
            eq(reviewItems.guideId, input.guideId),
          )
        : null;
  if (!condition) {
    throw new Error("impact_analyze review item target is missing.");
  }
  const [existing] = await tx
    .select({ id: reviewItems.id })
    .from(reviewItems)
    .where(condition)
    .limit(1);
  if (!existing) {
    throw new Error("impact_analyze review item conflict winner was not found.");
  }
  return { id: existing.id, created: false };
}

export interface ImpactAnalyzeDeps {
  readonly client: DbClient;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

/**
 * T-703 impact analysis for one change event.
 *
 * All writes happen in one transaction serialized by a per-event advisory
 * lock, so concurrent or redelivered runs cannot duplicate records or lose
 * links:
 * 1. claims linked to the changed source via `claim_sources` get
 *    `needs_review = true` (plus a `claim_history` audit row on the actual
 *    false -> true transition) and an `open` review task;
 * 2. the entity each claim points to is recorded in `impact_items` with the
 *    reason and triggering claim (the immutable revision is never touched);
 * 3. guide versions whose `guide_version_items` reference an affected claim's
 *    revision switch from `published` to `needs_review` and get a review task;
 * 4. one `impact_analyses` row per event stores counts and analysis time.
 *
 * The analyzer never creates entity revisions or guide versions: a source
 * change is not proof of a new game fact.
 */
export async function analyzeChangeEvent(
  deps: ImpactAnalyzeDeps,
  data: ImpactAnalyzeJobData,
  context: { readonly jobRunId?: string } = {},
): Promise<{ readonly status?: "skipped"; readonly stats: ImpactAnalyzeStats }> {
  const { client, logger } = deps;
  const now = deps.now ?? (() => new Date());

  return client.db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('stalcraft.impact_analyze'), hashtext(${data.changeEventId}::text))`,
    );

    const [event] = await tx
      .select({
        id: changeEvents.id,
        sourceId: changeEvents.sourceId,
        snapshotId: changeEvents.snapshotId,
        previousSnapshotId: changeEvents.previousSnapshotId,
      })
      .from(changeEvents)
      .where(eq(changeEvents.id, data.changeEventId))
      .limit(1);

    if (!event) {
      return {
        status: "skipped" as const,
        stats: {
          changeEventId: data.changeEventId,
          sourceId: data.sourceId,
          snapshotId: data.snapshotId,
          skipped: true,
          reason: "change_event_not_found",
        } satisfies ImpactAnalyzeStats,
      };
    }
    if (event.sourceId !== data.sourceId) {
      throw new PermanentImpactAnalyzeError(
        "source_mismatch",
        "impact_analyze payload.sourceId does not match change_events.source_id.",
      );
    }
    if (event.snapshotId !== data.snapshotId) {
      throw new PermanentImpactAnalyzeError(
        "snapshot_mismatch",
        "impact_analyze payload.snapshotId does not match change_events.snapshot_id.",
      );
    }

    const [existingAnalysis] = await tx
      .select({
        id: impactAnalyses.id,
        claimsCount: impactAnalyses.claimsCount,
        entitiesCount: impactAnalyses.entitiesCount,
        guidesCount: impactAnalyses.guidesCount,
        reviewItemsCreated: impactAnalyses.reviewItemsCreated,
        reviewItemsExisting: impactAnalyses.reviewItemsExisting,
      })
      .from(impactAnalyses)
      .where(eq(impactAnalyses.changeEventId, event.id))
      .limit(1);

    if (existingAnalysis) {
      logger?.info("impact_analyze_duplicate", {
        changeEventId: event.id,
        sourceId: event.sourceId,
        analysisId: existingAnalysis.id,
        jobRunId: context.jobRunId,
      });
      return {
        stats: {
          changeEventId: event.id,
          sourceId: event.sourceId,
          snapshotId: event.snapshotId,
          duplicate: true,
          analysisId: existingAnalysis.id,
          linkedClaims: existingAnalysis.claimsCount,
          claimsMarked: 0,
          claimsAlreadyNeedsReview: existingAnalysis.claimsCount,
          entitiesRecorded: existingAnalysis.entitiesCount,
          guidesFlagged: existingAnalysis.guidesCount,
          guideVersionsFlagged: 0,
          reviewItemsCreated: 0,
          reviewItemsExisting:
            existingAnalysis.reviewItemsCreated + existingAnalysis.reviewItemsExisting,
          impactItems:
            existingAnalysis.claimsCount +
            existingAnalysis.entitiesCount +
            existingAnalysis.guidesCount,
          reviewItemLinks: 0,
        } satisfies ImpactAnalyzeStats,
      };
    }

    const [source] = await tx
      .select({ id: sources.id, code: sources.code })
      .from(sources)
      .where(eq(sources.id, event.sourceId))
      .limit(1);
    if (!source) {
      return {
        status: "skipped" as const,
        stats: {
          changeEventId: event.id,
          sourceId: event.sourceId,
          snapshotId: event.snapshotId,
          skipped: true,
          reason: "source_not_found",
        } satisfies ImpactAnalyzeStats,
      };
    }

    // Only claims actually linked to the changed source through claim_sources.
    const linkedClaims = await tx
      .selectDistinct({
        id: claims.id,
        claimKey: claims.claimKey,
        questRevisionId: claims.questRevisionId,
        questStepRevisionId: claims.questStepRevisionId,
        dialogueOptionRevisionId: claims.dialogueOptionRevisionId,
        choiceConsequenceRevisionId: claims.choiceConsequenceRevisionId,
        stepRewardRevisionId: claims.stepRewardRevisionId,
        questEdgeRevisionId: claims.questEdgeRevisionId,
        stepConditionRevisionId: claims.stepConditionRevisionId,
        mapMarkerRevisionId: claims.mapMarkerRevisionId,
        collectibleRevisionId: claims.collectibleRevisionId,
        itemRevisionId: claims.itemRevisionId,
        factionRevisionId: claims.factionRevisionId,
        rewardCampaignRevisionId: claims.rewardCampaignRevisionId,
      })
      .from(claims)
      .innerJoin(claimSources, eq(claimSources.claimId, claims.id))
      .where(eq(claimSources.sourceId, event.sourceId))
      .orderBy(claims.id);

    const revisionIdsByType = new Map<ImpactEntitySubjectType, Set<string>>();
    for (const claim of linkedClaims as readonly ClaimRow[]) {
      for (const { field, subjectType } of CLAIM_REVISION_FIELDS) {
        const revisionId = claim[field];
        if (!revisionId) continue;
        const bucket = revisionIdsByType.get(subjectType) ?? new Set<string>();
        bucket.add(revisionId);
        revisionIdsByType.set(subjectType, bucket);
      }
    }

    const entityIdsByRevision = new Map<string, string>();
    for (const [subjectType, ids] of revisionIdsByType) {
      const resolved = await loadRevisionEntityIds(tx, subjectType, [...ids]);
      for (const [revisionId, entityId] of resolved) {
        entityIdsByRevision.set(`${subjectType}:${revisionId}`, entityId);
      }
    }

    const revisionToClaimIds = new Map<string, string[]>();
    const claimInputs: ImpactPlanClaimInput[] = [];
    for (const claim of linkedClaims as readonly ClaimRow[]) {
      let subject: ImpactPlanClaimInput["subject"] = null;
      for (const { field, subjectType } of CLAIM_REVISION_FIELDS) {
        const revisionId = claim[field];
        if (!revisionId) continue;
        const claimIds = revisionToClaimIds.get(revisionId) ?? [];
        claimIds.push(claim.id);
        revisionToClaimIds.set(revisionId, claimIds);
        const entityId = entityIdsByRevision.get(`${subjectType}:${revisionId}`);
        if (entityId) {
          subject = { subjectType, entityId, revisionId };
        }
      }
      claimInputs.push({ id: claim.id, claimKey: claim.claimKey, subject });
    }

    const existingReviewItems = await tx
      .select({
        id: reviewItems.id,
        claimId: reviewItems.claimId,
        guideId: reviewItems.guideId,
      })
      .from(reviewItems)
      .where(eq(reviewItems.changeEventId, event.id));
    const existingByClaim = new Map<string, string>();
    const existingByGuide = new Map<string, string>();
    for (const item of existingReviewItems) {
      if (item.claimId) existingByClaim.set(item.claimId, item.id);
      if (item.guideId) existingByGuide.set(item.guideId, item.id);
    }

    const guideDependencies = await expandGuideDependencyRevisions(
      tx,
      revisionIdsByType,
      revisionToClaimIds,
    );
    const guideRows = await loadGuideDependencies(tx, [...guideDependencies.revisionIds]);
    interface GuideAccumulator {
      readonly guideVersionIds: Set<string>;
      readonly matchedRevisionIds: Set<string>;
      readonly claimIds: Set<string>;
    }
    const guideMap = new Map<string, GuideAccumulator>();
    for (const row of guideRows) {
      const matched = new Set<string>();
      for (const revisionId of [
        row.questRevisionId,
        row.questStepRevisionId,
        row.dialogueOptionRevisionId,
        row.mapMarkerRevisionId,
        row.collectibleRevisionId,
        row.rewardCampaignRevisionId,
      ]) {
        if (revisionId && guideDependencies.revisionIds.has(revisionId)) {
          matched.add(revisionId);
        }
      }
      if (matched.size === 0) continue;
      const acc = guideMap.get(row.guideId) ?? {
        guideVersionIds: new Set<string>(),
        matchedRevisionIds: new Set<string>(),
        claimIds: new Set<string>(),
      };
      acc.guideVersionIds.add(row.guideVersionId);
      for (const revisionId of matched) {
        acc.matchedRevisionIds.add(revisionId);
        for (const claimId of guideDependencies.claimIdsByRevisionId.get(revisionId) ?? []) {
          acc.claimIds.add(claimId);
        }
      }
      guideMap.set(row.guideId, acc);
    }
    const guideInputs: ImpactPlanGuideInput[] = [...guideMap.entries()].map(([guideId, acc]) => ({
      guideId,
      guideVersionIds: [...acc.guideVersionIds],
      matchedRevisionIds: [...acc.matchedRevisionIds],
      claimIds: [...acc.claimIds],
    }));

    const plan = buildImpactPlan({
      claims: claimInputs,
      guides: guideInputs,
      existingReviewItemIdsByClaim: existingByClaim,
      existingReviewItemIdsByGuide: existingByGuide,
    });

    const analyzedAt = now();
    let reviewItemsCreated = 0;
    let reviewItemsExisting = 0;
    let claimsMarked = 0;
    const claimReviewItemIds = new Map<string, string>();
    const guideReviewItemIds = new Map<string, string>();

    for (const item of plan.claimItems) {
      let reviewItemId = item.existingReviewItemId;
      if (reviewItemId) {
        reviewItemsExisting += 1;
      } else {
        const ensured = await ensureReviewItem(tx, {
          changeEventId: event.id,
          reason: item.reason,
          createdAt: analyzedAt,
          claimId: item.subjectId,
        });
        reviewItemId = ensured.id;
        if (ensured.created) reviewItemsCreated += 1;
        else reviewItemsExisting += 1;
      }
      claimReviewItemIds.set(item.subjectId, reviewItemId);

      const updated = await tx
        .update(claims)
        .set({
          needsReview: true,
          needsReviewReason: item.reason,
          needsReviewChangeEventId: event.id,
          needsReviewAt: analyzedAt,
          updatedAt: analyzedAt,
        })
        .where(and(eq(claims.id, item.subjectId), eq(claims.needsReview, false)))
        .returning({ id: claims.id });
      if (updated.length > 0) {
        claimsMarked += 1;
        await tx.insert(claimHistory).values({
          claimId: item.subjectId,
          oldValue: { needsReview: false },
          newValue: { needsReview: true },
          reason: item.reason,
          changeEventId: event.id,
          createdAt: analyzedAt,
        });
      }
    }

    let guideVersionsFlagged = 0;
    for (const item of plan.guideItems) {
      const updatedVersions = await tx
        .update(guideVersions)
        .set({ status: "needs_review" })
        .where(
          and(
            inArray(guideVersions.id, [...item.guideVersionIds]),
            eq(guideVersions.status, "published"),
          ),
        )
        .returning({ id: guideVersions.id });
      guideVersionsFlagged += updatedVersions.length;

      let reviewItemId = item.existingReviewItemId;
      if (reviewItemId) {
        reviewItemsExisting += 1;
      } else {
        const ensured = await ensureReviewItem(tx, {
          changeEventId: event.id,
          reason: item.reason,
          createdAt: analyzedAt,
          guideId: item.subjectId,
        });
        reviewItemId = ensured.id;
        if (ensured.created) reviewItemsCreated += 1;
        else reviewItemsExisting += 1;
      }
      guideReviewItemIds.set(item.subjectId, reviewItemId);
    }

    const [analysis] = await tx
      .insert(impactAnalyses)
      .values({
        changeEventId: event.id,
        sourceId: event.sourceId,
        snapshotId: event.snapshotId,
        previousSnapshotId: event.previousSnapshotId,
        analyzedAt,
        claimsCount: plan.claimItems.length,
        entitiesCount: plan.entityItems.length,
        guidesCount: plan.guideItems.length,
        reviewItemsCreated,
        reviewItemsExisting,
      })
      .returning({ id: impactAnalyses.id });
    if (!analysis) {
      throw new Error("impact_analyze failed to create an impact_analyses row.");
    }

    let impactItemCount = 0;
    let reviewItemLinks = 0;
    const insertImpactItem = async (input: {
      readonly subjectType: ImpactSubjectType;
      readonly subjectId: string;
      readonly claimId: string | null;
      readonly reason: string;
      readonly result: "needs_review" | "recorded";
      readonly reviewItemIds: readonly string[];
    }): Promise<void> => {
      const [row] = await tx
        .insert(impactItems)
        .values({
          analysisId: analysis.id,
          changeEventId: event.id,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          claimId: input.claimId,
          reason: input.reason,
          result: input.result,
          analyzedAt,
        })
        .returning({ id: impactItems.id });
      if (!row) {
        throw new Error("impact_analyze failed to create an impact_items row.");
      }
      impactItemCount += 1;
      for (const reviewItemId of new Set(input.reviewItemIds)) {
        await tx.insert(impactItemReviewItems).values({
          impactItemId: row.id,
          reviewItemId,
        });
        reviewItemLinks += 1;
      }
    };

    for (const item of plan.claimItems) {
      const reviewItemId = claimReviewItemIds.get(item.subjectId);
      await insertImpactItem({
        subjectType: "claim",
        subjectId: item.subjectId,
        claimId: item.claimId,
        reason: item.reason,
        result: "needs_review",
        reviewItemIds: reviewItemId ? [reviewItemId] : [],
      });
    }

    for (const item of plan.entityItems) {
      const reviewItemIds = item.claimIds
        .map((claimId) => claimReviewItemIds.get(claimId))
        .filter((id): id is string => id !== undefined);
      await insertImpactItem({
        subjectType: item.subjectType,
        subjectId: item.subjectId,
        claimId: item.claimId || null,
        reason: item.reason,
        result: "recorded",
        reviewItemIds,
      });
    }

    for (const item of plan.guideItems) {
      const reviewItemId = guideReviewItemIds.get(item.subjectId);
      await insertImpactItem({
        subjectType: "guide",
        subjectId: item.subjectId,
        claimId: null,
        reason: item.reason,
        result: "needs_review",
        reviewItemIds: reviewItemId ? [reviewItemId] : [],
      });
    }

    logger?.info("impact_analyzed", {
      changeEventId: event.id,
      sourceId: event.sourceId,
      snapshotId: event.snapshotId,
      analysisId: analysis.id,
      linkedClaims: plan.claimItems.length,
      claimsMarked,
      entitiesRecorded: plan.entityItems.length,
      guidesFlagged: plan.guideItems.length,
      guideVersionsFlagged,
      reviewItemsCreated,
      reviewItemsExisting,
      impactItems: impactItemCount,
      reviewItemLinks,
      jobRunId: context.jobRunId,
    });

    return {
      stats: {
        changeEventId: event.id,
        sourceId: event.sourceId,
        snapshotId: event.snapshotId,
        analysisId: analysis.id,
        linkedClaims: plan.claimItems.length,
        claimsMarked,
        claimsAlreadyNeedsReview: plan.claimItems.length - claimsMarked,
        entitiesRecorded: plan.entityItems.length,
        guidesFlagged: plan.guideItems.length,
        guideVersionsFlagged,
        reviewItemsCreated,
        reviewItemsExisting,
        impactItems: impactItemCount,
        reviewItemLinks,
      } satisfies ImpactAnalyzeStats,
    };
  });
}

export function createImpactAnalyzeDefinition(
  deps: ImpactAnalyzeDeps,
): TrackedJobDefinition<ImpactAnalyzeJobData> {
  return {
    queueName: IMPACT_ANALYZE_QUEUE,
    jobType: "impact_analyze",
    parse: parseImpactAnalyzeJobData,
    shouldRetry: shouldRetryImpactAnalyzeError,
    execute(data, context) {
      return analyzeChangeEvent(deps, data, { jobRunId: context.jobRunId });
    },
  };
}

export interface EnqueueImpactAnalyzeResult {
  readonly queueJobId?: string;
  readonly existingState?: string;
  readonly requeued?: boolean;
}

/**
 * Enqueues impact analysis for a change event inside the caller's transaction.
 * The deterministic job id equals the change event id, so there is at most one
 * analysis job per event. `boss.send()` returning `null` means a job with this
 * id already exists; its actual state is checked and a terminally failed job
 * is re-queued safely (the analysis itself is idempotent).
 */
export async function enqueueImpactAnalyzeInTx(
  tx: DrizzleTransactionLike,
  boss: PgBoss,
  data: ImpactAnalyzeJobData,
  logger?: Logger,
): Promise<EnqueueImpactAnalyzeResult> {
  const db = fromDrizzle(tx, sql);
  const jobId = await boss.send(IMPACT_ANALYZE_QUEUE, data, {
    db,
    id: data.changeEventId,
  });
  if (jobId) {
    logger?.info("impact_analyze_job_enqueued", {
      changeEventId: data.changeEventId,
      sourceId: data.sourceId,
      snapshotId: data.snapshotId,
      queueJobId: jobId,
    });
    return { queueJobId: jobId };
  }

  const inspector = boss as Partial<Pick<PgBoss, "getJobById" | "retry">>;
  if (typeof inspector.getJobById !== "function") {
    logger?.info("impact_analyze_job_existing", {
      changeEventId: data.changeEventId,
      state: "unknown",
    });
    return { existingState: "unknown" };
  }

  let existing = await inspector.getJobById(IMPACT_ANALYZE_QUEUE, data.changeEventId, { db });
  if (!existing) {
    const retryJobId = await boss.send(IMPACT_ANALYZE_QUEUE, data, {
      db,
      id: data.changeEventId,
    });
    if (retryJobId) {
      logger?.info("impact_analyze_job_enqueued", {
        changeEventId: data.changeEventId,
        sourceId: data.sourceId,
        snapshotId: data.snapshotId,
        queueJobId: retryJobId,
      });
      return { queueJobId: retryJobId };
    }
    existing = await inspector.getJobById(IMPACT_ANALYZE_QUEUE, data.changeEventId, { db });
    if (!existing) {
      throw new Error("impact_analyze job conflicted on send() but could not be found afterwards.");
    }
  }

  if (existing.state === "failed" && typeof inspector.retry === "function") {
    const retried = await inspector.retry(IMPACT_ANALYZE_QUEUE, data.changeEventId, { db });
    if (retried.affected > 0) {
      logger?.info("impact_analyze_job_retried", {
        changeEventId: data.changeEventId,
        queueJobId: data.changeEventId,
        previousState: existing.state,
      });
      return { queueJobId: data.changeEventId, existingState: "failed", requeued: true };
    }
    existing = await inspector.getJobById(IMPACT_ANALYZE_QUEUE, data.changeEventId, { db });
    if (!existing) {
      throw new Error("impact_analyze job disappeared while being retried.");
    }
  }

  if (
    existing.state === "created" ||
    existing.state === "active" ||
    existing.state === "retry" ||
    existing.state === "completed"
  ) {
    logger?.info("impact_analyze_job_existing", {
      changeEventId: data.changeEventId,
      queueJobId: data.changeEventId,
      state: existing.state,
    });
    return { queueJobId: data.changeEventId, existingState: existing.state };
  }

  throw new Error(
    `impact_analyze job for change event ${data.changeEventId} is in unrecoverable state ${existing.state}.`,
  );
}
