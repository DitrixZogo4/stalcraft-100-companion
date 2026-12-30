import { createHash } from "node:crypto";
import { isChoiceConsequenceTargetValid } from "@stalcraft/core";
import type { DbClient } from "@stalcraft/db/client";
import * as schema from "@stalcraft/db/schema";
import { sql } from "drizzle-orm";

const {
  factionRevisions,
  itemRevisions,
  questRevisions,
  questStepRevisions,
  questEdgeRevisions,
  stepConditionRevisions,
  stepRewardRevisions,
  dialogueNodeRevisions,
  dialogueOptionRevisions,
  choiceConsequenceRevisions,
  mapMarkerRevisions,
  collectibleRevisions,
  rewardCampaignRevisions,
  guideVersions,
  guideVersionItems,
} = schema;

export const REVISION_ENTITY_TYPES = [
  "faction",
  "item",
  "quest",
  "quest_step",
  "quest_edge",
  "step_condition",
  "step_reward",
  "dialogue_node",
  "dialogue_option",
  "choice_consequence",
  "map_marker",
  "collectible",
  "reward_campaign",
] as const;

export type RevisionEntityType = (typeof REVISION_ENTITY_TYPES)[number];

export type RevisionConfidence = Exclude<
  typeof factionRevisions.$inferInsert.confidence,
  undefined
>;

/** A validation error that retrying cannot fix. */
export class RevisionValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RevisionValidationError";
    this.code = code;
  }
}

export interface RevisionCommonInput {
  readonly sourceId: string;
  readonly changeSummary: string;
  readonly changeEventId?: string | null;
  readonly gameVersionId?: string | null;
  readonly confidence?: RevisionConfidence;
  readonly verifiedAt?: Date | null;
  readonly verifiedBy?: string | null;
  readonly createdBy?: string | null;
  readonly now?: Date;
}

type FactionContent = Pick<typeof factionRevisions.$inferInsert, "name" | "side" | "description">;
type ItemContent = Pick<
  typeof itemRevisions.$inferInsert,
  "name" | "itemType" | "iconObjectKey" | "description"
>;
type QuestContent = Pick<typeof questRevisions.$inferInsert, "title" | "summary" | "levelHint">;
type QuestStepContent = Pick<
  typeof questStepRevisions.$inferInsert,
  "title" | "description" | "stepType"
>;
type QuestEdgeContent = Pick<typeof questEdgeRevisions.$inferInsert, "condition">;
type StepConditionContent = Pick<
  typeof stepConditionRevisions.$inferInsert,
  "conditionType" | "params" | "description"
>;
type StepRewardContent = Pick<
  typeof stepRewardRevisions.$inferInsert,
  "itemRevisionId" | "rewardType" | "amount" | "note" | "isOptimal"
>;
type DialogueNodeContent = Pick<
  typeof dialogueNodeRevisions.$inferInsert,
  "speaker" | "npcName" | "text" | "position"
>;
type DialogueOptionContent = Pick<
  typeof dialogueOptionRevisions.$inferInsert,
  "text" | "position" | "nextNodeId" | "requirement" | "isRecommended" | "recommendationReason"
>;
type ChoiceConsequenceContent = Pick<
  typeof choiceConsequenceRevisions.$inferInsert,
  | "consequenceType"
  | "targetQuestRevisionId"
  | "targetStepRevisionId"
  | "targetItemRevisionId"
  | "params"
  | "description"
  | "isPositive"
>;
type MapMarkerContent = Pick<
  typeof mapMarkerRevisions.$inferInsert,
  | "markerType"
  | "title"
  | "description"
  | "xNorm"
  | "yNorm"
  | "regionCode"
  | "questId"
  | "questStepId"
  | "collectibleId"
>;
type CollectibleContent = Pick<
  typeof collectibleRevisions.$inferInsert,
  "title" | "category" | "description" | "totalExpected"
>;
type RewardCampaignContent = Pick<
  typeof rewardCampaignRevisions.$inferInsert,
  "title" | "description" | "startsAt" | "endsAt" | "publishedAt"
>;

export type CreateRevisionRequest =
  | ({
      readonly entityType: "faction";
      readonly entityId: string;
      readonly content: FactionContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "item";
      readonly entityId: string;
      readonly content: ItemContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "quest";
      readonly entityId: string;
      readonly content: QuestContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "quest_step";
      readonly entityId: string;
      readonly content: QuestStepContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "quest_edge";
      readonly entityId: string;
      readonly content: QuestEdgeContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "step_condition";
      readonly entityId: string;
      readonly content: StepConditionContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "step_reward";
      readonly entityId: string;
      readonly content: StepRewardContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "dialogue_node";
      readonly entityId: string;
      readonly content: DialogueNodeContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "dialogue_option";
      readonly entityId: string;
      readonly content: DialogueOptionContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "choice_consequence";
      readonly entityId: string;
      readonly content: ChoiceConsequenceContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "map_marker";
      readonly entityId: string;
      readonly content: MapMarkerContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "collectible";
      readonly entityId: string;
      readonly content: CollectibleContent;
    } & RevisionCommonInput)
  | ({
      readonly entityType: "reward_campaign";
      readonly entityId: string;
      readonly content: RewardCampaignContent;
    } & RevisionCommonInput);

export interface CreatedRevision {
  readonly entityType: RevisionEntityType;
  readonly entityId: string;
  readonly revisionId: string;
  readonly revisionNo: number;
  readonly sourceId: string;
  readonly changeEventId: string | null;
  readonly changeSummary: string;
  readonly isCurrent: true;
  readonly createdAt: Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value: unknown, code: string, label: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new RevisionValidationError(code, `${label} must be a UUID.`);
  }
  return value;
}

function requireOptionalUuid(
  value: string | null | undefined,
  code: string,
  label: string,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return requireUuid(value, code, label);
}

/**
 * A revision is created only from explicit, confirmed content. An empty
 * object (or missing content) is rejected: a source change alone is never
 * enough to create a revision.
 */
export function assertConfirmedRevisionContent(
  content: unknown,
): asserts content is Record<string, unknown> {
  if (content === null || typeof content !== "object" || Array.isArray(content)) {
    throw new RevisionValidationError(
      "empty_content",
      "A new revision requires a non-empty confirmed content object.",
    );
  }
  const definedKeys = Object.keys(content as Record<string, unknown>).filter(
    (key) => (content as Record<string, unknown>)[key] !== undefined,
  );
  if (definedKeys.length === 0) {
    throw new RevisionValidationError(
      "empty_content",
      "A new revision requires confirmed content; an empty content object is not allowed.",
    );
  }
}

export function nextRevisionNumber(existingRevisionNumbers: readonly number[]): number {
  let max = 0;
  for (const value of existingRevisionNumbers) {
    if (Number.isInteger(value) && value > max) {
      max = value;
    }
  }
  return max + 1;
}

function requireInserted<T>(row: T | undefined): T {
  if (row === undefined) {
    throw new Error("createRevision failed to insert a revision row.");
  }
  return row;
}

const REVISION_DESCRIPTORS: Record<
  RevisionEntityType,
  { readonly tableName: string; readonly entityColumnName: string }
> = {
  faction: { tableName: "faction_revisions", entityColumnName: "faction_id" },
  item: { tableName: "item_revisions", entityColumnName: "item_id" },
  quest: { tableName: "quest_revisions", entityColumnName: "quest_id" },
  quest_step: { tableName: "quest_step_revisions", entityColumnName: "quest_step_id" },
  quest_edge: { tableName: "quest_edge_revisions", entityColumnName: "quest_edge_id" },
  step_condition: { tableName: "step_condition_revisions", entityColumnName: "step_condition_id" },
  step_reward: { tableName: "step_reward_revisions", entityColumnName: "step_reward_id" },
  dialogue_node: { tableName: "dialogue_node_revisions", entityColumnName: "node_id" },
  dialogue_option: { tableName: "dialogue_option_revisions", entityColumnName: "option_id" },
  choice_consequence: {
    tableName: "choice_consequence_revisions",
    entityColumnName: "choice_consequence_id",
  },
  map_marker: { tableName: "map_marker_revisions", entityColumnName: "marker_id" },
  collectible: { tableName: "collectible_revisions", entityColumnName: "collectible_id" },
  reward_campaign: { tableName: "reward_campaign_revisions", entityColumnName: "campaign_id" },
};

/**
 * Creates the next immutable entity revision from explicit confirmed content.
 *
 * In one transaction serialized per entity:
 * 1. existing revisions are read `FOR UPDATE` to compute `revision_no = max + 1`;
 * 2. the current revision's `is_current` flag is cleared (the only column the
 *    immutability trigger allows to change);
 * 3. the new revision is inserted with `is_current = true`, `source_id NOT NULL`,
 *    `change_event_id` when linked and `change_summary`.
 *
 * Any failure (invalid `source_id`, constraint violation, ...) rolls back both
 * the flag change and the insert, leaving the previous current revision intact.
 * Old revision rows are never updated beyond `is_current` and never deleted.
 */
export async function createRevision(
  client: DbClient,
  request: CreateRevisionRequest,
): Promise<CreatedRevision> {
  const entityId = requireUuid(request.entityId, "invalid_entity_id", "entityId");
  const sourceId = requireUuid(request.sourceId, "invalid_source_id", "sourceId");
  const changeEventId = requireOptionalUuid(
    request.changeEventId,
    "invalid_change_event_id",
    "changeEventId",
  );
  const gameVersionId = requireOptionalUuid(
    request.gameVersionId,
    "invalid_game_version_id",
    "gameVersionId",
  );
  const verifiedBy = requireOptionalUuid(request.verifiedBy, "invalid_verified_by", "verifiedBy");
  const createdBy = requireOptionalUuid(request.createdBy, "invalid_created_by", "createdBy");
  if (typeof request.changeSummary !== "string" || request.changeSummary.trim() === "") {
    throw new RevisionValidationError(
      "change_summary_required",
      "A new revision requires a non-empty changeSummary.",
    );
  }
  assertConfirmedRevisionContent(request.content);
  if (
    request.entityType === "choice_consequence" &&
    !isChoiceConsequenceTargetValid(request.content)
  ) {
    throw new RevisionValidationError(
      "invalid_consequence_target",
      "Choice consequence target fields do not match the consequence type.",
    );
  }
  const now = request.now ?? new Date();
  const descriptor = REVISION_DESCRIPTORS[request.entityType];

  return client.db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('stalcraft.revision'), hashtext(${`${request.entityType}:${entityId}`}::text))`,
    );

    const existingResult = await tx.execute<{ revision_no: number }>(
      sql`select "revision_no" from ${sql.identifier(descriptor.tableName)} where ${sql.identifier(descriptor.entityColumnName)} = ${entityId} order by "revision_no" desc for update`,
    );
    const nextRevisionNo = nextRevisionNumber(
      existingResult.rows.map((row) => Number(row.revision_no)),
    );

    await tx.execute(
      sql`update ${sql.identifier(descriptor.tableName)} set "is_current" = false where ${sql.identifier(descriptor.entityColumnName)} = ${entityId} and "is_current" = true`,
    );

    const common = {
      revisionNo: nextRevisionNo,
      sourceId,
      changeSummary: request.changeSummary,
      changeEventId,
      gameVersionId,
      confidence: request.confidence ?? ("unconfirmed" as const),
      verifiedAt: request.verifiedAt ?? null,
      verifiedBy,
      createdBy,
      isCurrent: true,
      createdAt: now,
    };

    let revisionId: string;
    switch (request.entityType) {
      case "faction": {
        const [row] = await tx
          .insert(factionRevisions)
          .values({ factionId: entityId, ...common, ...request.content })
          .returning({ id: factionRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "item": {
        const [row] = await tx
          .insert(itemRevisions)
          .values({ itemId: entityId, ...common, ...request.content })
          .returning({ id: itemRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "quest": {
        const [row] = await tx
          .insert(questRevisions)
          .values({ questId: entityId, ...common, ...request.content })
          .returning({ id: questRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "quest_step": {
        const [row] = await tx
          .insert(questStepRevisions)
          .values({ questStepId: entityId, ...common, ...request.content })
          .returning({ id: questStepRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "quest_edge": {
        const [row] = await tx
          .insert(questEdgeRevisions)
          .values({ questEdgeId: entityId, ...common, ...request.content })
          .returning({ id: questEdgeRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "step_condition": {
        const [row] = await tx
          .insert(stepConditionRevisions)
          .values({ stepConditionId: entityId, ...common, ...request.content })
          .returning({ id: stepConditionRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "step_reward": {
        const [row] = await tx
          .insert(stepRewardRevisions)
          .values({ stepRewardId: entityId, ...common, ...request.content })
          .returning({ id: stepRewardRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "dialogue_node": {
        const [row] = await tx
          .insert(dialogueNodeRevisions)
          .values({ nodeId: entityId, ...common, ...request.content })
          .returning({ id: dialogueNodeRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "dialogue_option": {
        const [row] = await tx
          .insert(dialogueOptionRevisions)
          .values({ optionId: entityId, ...common, ...request.content })
          .returning({ id: dialogueOptionRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "choice_consequence": {
        const [row] = await tx
          .insert(choiceConsequenceRevisions)
          .values({ choiceConsequenceId: entityId, ...common, ...request.content })
          .returning({ id: choiceConsequenceRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "map_marker": {
        const [row] = await tx
          .insert(mapMarkerRevisions)
          .values({ markerId: entityId, ...common, ...request.content })
          .returning({ id: mapMarkerRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "collectible": {
        const [row] = await tx
          .insert(collectibleRevisions)
          .values({ collectibleId: entityId, ...common, ...request.content })
          .returning({ id: collectibleRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
      case "reward_campaign": {
        const [row] = await tx
          .insert(rewardCampaignRevisions)
          .values({ campaignId: entityId, ...common, ...request.content })
          .returning({ id: rewardCampaignRevisions.id });
        revisionId = requireInserted(row).id;
        break;
      }
    }

    return {
      entityType: request.entityType,
      entityId,
      revisionId,
      revisionNo: nextRevisionNo,
      sourceId,
      changeEventId,
      changeSummary: request.changeSummary,
      isCurrent: true as const,
      createdAt: now,
    };
  });
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      result[key] = canonicalize(record[key]);
    }
    return result;
  }
  return value;
}

/** Deterministic SHA-256 of a guide content snapshot. */
export function computeGuideContentHash(snapshot: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(snapshot)))
    .digest("hex");
}

export type GuideVersionItemType =
  | "quest"
  | "quest_step"
  | "dialogue_option"
  | "map_marker"
  | "collectible"
  | "reward_campaign"
  | "note";

export interface GuideVersionItemInput {
  readonly itemType: GuideVersionItemType;
  readonly questRevisionId?: string | null;
  readonly questStepRevisionId?: string | null;
  readonly dialogueOptionRevisionId?: string | null;
  readonly mapMarkerRevisionId?: string | null;
  readonly collectibleRevisionId?: string | null;
  readonly rewardCampaignRevisionId?: string | null;
  readonly note?: string | null;
}

export interface CreateGuideDraftInput {
  readonly guideId: string;
  readonly sourceId: string;
  readonly changeSummary: string;
  readonly contentSnapshot: Record<string, unknown>;
  readonly items: readonly GuideVersionItemInput[];
  readonly changeEventId?: string | null;
  readonly createdBy?: string | null;
  readonly gameVersionId?: string | null;
  readonly contentHash?: string;
  readonly now?: Date;
}

export interface CreatedGuideDraft {
  readonly guideId: string;
  readonly guideVersionId: string;
  readonly versionNo: number;
  readonly status: "draft";
  readonly sourceId: string;
  readonly changeEventId: string | null;
  readonly changeSummary: string;
  readonly contentHash: string;
  readonly createdAt: Date;
}

function assertGuideSnapshotItemsMatch(
  snapshot: Readonly<Record<string, unknown>>,
  items: readonly GuideVersionItemInput[],
): void {
  const snapshotItems = snapshot.items;
  if (!Array.isArray(snapshotItems) || snapshotItems.length !== items.length) {
    throw new RevisionValidationError(
      "snapshot_reference_mismatch",
      "Guide snapshot items must match the pinned revision references.",
    );
  }

  for (const [position, item] of items.entries()) {
    const snapshotItem = snapshotItems[position];
    if (
      snapshotItem === null ||
      typeof snapshotItem !== "object" ||
      Array.isArray(snapshotItem) ||
      (snapshotItem as Record<string, unknown>).position !== position ||
      (snapshotItem as Record<string, unknown>).itemType !== item.itemType
    ) {
      throw new RevisionValidationError(
        "snapshot_reference_mismatch",
        "Guide snapshot item type and position must match its pinned item.",
      );
    }
    const record = snapshotItem as Record<string, unknown>;
    if (item.itemType === "note") {
      if (record.note !== (item.note ?? null) || "revisionId" in record) {
        throw new RevisionValidationError(
          "snapshot_reference_mismatch",
          "Guide snapshot note must match its pinned note item.",
        );
      }
      continue;
    }
    const revisionId =
      item.questRevisionId ??
      item.questStepRevisionId ??
      item.dialogueOptionRevisionId ??
      item.mapMarkerRevisionId ??
      item.collectibleRevisionId ??
      item.rewardCampaignRevisionId;
    if (typeof revisionId !== "string" || record.revisionId !== revisionId || "note" in record) {
      throw new RevisionValidationError(
        "snapshot_reference_mismatch",
        "Guide snapshot revision ID must match its pinned item.",
      );
    }
  }
}

/**
 * Creates a new immutable `guide_versions` row in `draft` status from explicit
 * confirmed content. Existing versions (including their `content_snapshot`
 * and `content_hash`) are never modified. The new version stores `source_id`
 * NOT NULL, optional `change_event_id`, `change_summary` and `created_by`.
 * T-703 never publishes this draft: publication stays a separate explicit step.
 */
export async function createGuideDraftVersion(
  client: DbClient,
  input: CreateGuideDraftInput,
): Promise<CreatedGuideDraft> {
  const guideId = requireUuid(input.guideId, "invalid_guide_id", "guideId");
  const sourceId = requireUuid(input.sourceId, "invalid_source_id", "sourceId");
  const changeEventId = requireOptionalUuid(
    input.changeEventId,
    "invalid_change_event_id",
    "changeEventId",
  );
  const createdBy = requireOptionalUuid(input.createdBy, "invalid_created_by", "createdBy");
  const gameVersionId = requireOptionalUuid(
    input.gameVersionId,
    "invalid_game_version_id",
    "gameVersionId",
  );
  if (typeof input.changeSummary !== "string" || input.changeSummary.trim() === "") {
    throw new RevisionValidationError(
      "change_summary_required",
      "A new guide version requires a non-empty changeSummary.",
    );
  }
  assertConfirmedRevisionContent(input.contentSnapshot);
  const contentSnapshot = input.contentSnapshot;
  assertGuideSnapshotItemsMatch(contentSnapshot, input.items);
  const contentHash = computeGuideContentHash(contentSnapshot);
  if (input.contentHash !== undefined && input.contentHash !== contentHash) {
    throw new RevisionValidationError(
      "content_hash_mismatch",
      "Provided contentHash does not match the canonical SHA-256 of contentSnapshot.",
    );
  }
  const now = input.now ?? new Date();

  return client.db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('stalcraft.guide_version'), hashtext(${guideId}::text))`,
    );
    const existingResult = await tx.execute<{ version_no: number }>(
      sql`select "version_no" from "guide_versions" where "guide_id" = ${guideId} order by "version_no" desc for update`,
    );
    const versionNo = nextRevisionNumber(existingResult.rows.map((row) => Number(row.version_no)));
    const [row] = await tx
      .insert(guideVersions)
      .values({
        guideId,
        versionNo,
        gameVersionId,
        status: "draft",
        changeSummary: input.changeSummary,
        contentSnapshot,
        contentHash,
        publishedAt: null,
        publishedBy: null,
        createdAt: now,
        sourceId,
        changeEventId,
        createdBy,
      })
      .returning({
        id: guideVersions.id,
        versionNo: guideVersions.versionNo,
        status: guideVersions.status,
      });
    if (!row) {
      throw new Error("createGuideDraftVersion failed to create a guide_versions row.");
    }
    if (input.items.length > 0) {
      await tx.insert(guideVersionItems).values(
        input.items.map((item, position) => ({
          guideVersionId: row.id,
          position,
          itemType: item.itemType,
          questRevisionId: item.questRevisionId ?? null,
          questStepRevisionId: item.questStepRevisionId ?? null,
          dialogueOptionRevisionId: item.dialogueOptionRevisionId ?? null,
          mapMarkerRevisionId: item.mapMarkerRevisionId ?? null,
          collectibleRevisionId: item.collectibleRevisionId ?? null,
          rewardCampaignRevisionId: item.rewardCampaignRevisionId ?? null,
          note: item.note ?? null,
        })),
      );
    }
    return {
      guideId,
      guideVersionId: row.id,
      versionNo: row.versionNo,
      status: "draft" as const,
      sourceId,
      changeEventId,
      changeSummary: input.changeSummary,
      contentHash,
      createdAt: now,
    };
  });
}
