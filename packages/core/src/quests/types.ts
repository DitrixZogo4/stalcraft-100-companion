/**
 * T-302: owner-managed quests, dependency chains, steps, conditions and rewards.
 * Every fact is stored as a source-linked immutable revision.
 */

export const QUEST_TYPES = [
  "main",
  "side",
  "faction",
  "daily",
  "event",
  "collection",
  "other",
] as const;
export type QuestType = (typeof QUEST_TYPES)[number];

export const QUEST_SIDE_SCOPES = ["any", "stalker", "bandit"] as const;
export type QuestSideScope = (typeof QUEST_SIDE_SCOPES)[number];

export const QUEST_STEP_TYPES = [
  "talk",
  "visit",
  "collect",
  "kill",
  "deliver",
  "choose",
  "use",
  "other",
] as const;
export type QuestStepType = (typeof QUEST_STEP_TYPES)[number];

export const QUEST_EDGE_RELATIONS = ["prerequisite", "unlocks", "excludes", "alternative"] as const;
export type QuestEdgeRelation = (typeof QUEST_EDGE_RELATIONS)[number];

export const STEP_CONDITION_TYPES = [
  "has_item",
  "choice_made",
  "quest_done",
  "faction",
  "reputation",
  "other",
] as const;
export type StepConditionType = (typeof STEP_CONDITION_TYPES)[number];

export const STEP_REWARD_TYPES = [
  "item",
  "currency",
  "reputation",
  "experience",
  "cosmetic",
  "access",
  "other",
] as const;
export type StepRewardType = (typeof STEP_REWARD_TYPES)[number];

export const QUEST_LIST_DEFAULT_PAGE_SIZE = 20;
export const QUEST_LIST_MAX_PAGE_SIZE = 100;
export const QUEST_LIST_MAX_PAGE = 10_000;
export const QUEST_LIST_PAGE_SIZES = [10, 20, 50, 100] as const;

export interface QuestRevisionInput {
  readonly title: string;
  readonly summary: string | null;
  readonly levelHint: string | null;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface QuestCreateInput extends QuestRevisionInput {
  readonly slug: string;
  readonly questType: QuestType;
  readonly sideScope: QuestSideScope;
  readonly factionId: string | null;
}

export interface QuestStepRevisionInput {
  readonly title: string;
  readonly description: string;
  readonly stepType: QuestStepType;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface QuestStepCreateInput extends QuestStepRevisionInput {
  readonly stepKey: string;
}

export interface QuestEdgeRevisionInput {
  readonly condition: Record<string, unknown> | null;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface QuestEdgeCreateInput extends QuestEdgeRevisionInput {
  readonly toQuestId: string;
  readonly relation: QuestEdgeRelation;
}

export interface StepConditionRevisionInput {
  readonly conditionType: StepConditionType;
  readonly params: Record<string, unknown>;
  readonly description: string | null;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface StepConditionCreateInput extends StepConditionRevisionInput {
  readonly conditionKey: string;
}

export interface StepRewardRevisionInput {
  readonly rewardType: StepRewardType;
  readonly itemRevisionId: string | null;
  readonly amount: string | null;
  readonly note: string | null;
  readonly isOptimal: boolean;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface StepRewardCreateInput extends StepRewardRevisionInput {
  readonly rewardKey: string;
}

export interface QuestListQuery {
  readonly search: string;
  readonly page: number;
  readonly pageSize: number;
}

export interface QuestListRevision {
  readonly id: string;
  readonly revisionNo: number;
  readonly title: string;
  readonly summary: string | null;
  readonly levelHint: string | null;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
}

export interface QuestSummary {
  readonly id: string;
  readonly slug: string;
  readonly questType: QuestType;
  readonly sideScope: QuestSideScope;
  readonly factionId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: QuestListRevision | null;
  readonly stepCount: number;
}

export interface QuestListPage {
  readonly generatedAt: string;
  readonly query: QuestListQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly QuestSummary[];
}

export interface QuestStepRevision {
  readonly id: string;
  readonly revisionNo: number;
  readonly title: string;
  readonly description: string;
  readonly stepType: QuestStepType;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
}

export interface StepConditionSummary {
  readonly id: string;
  readonly conditionKey: string;
  readonly revision: {
    readonly id: string;
    readonly revisionNo: number;
    readonly conditionType: StepConditionType;
    readonly params: Record<string, unknown>;
    readonly description: string | null;
    readonly confidence: string;
    readonly sourceId: string;
    readonly createdAt: string;
  } | null;
}

export interface StepRewardSummary {
  readonly id: string;
  readonly rewardKey: string;
  readonly revision: {
    readonly id: string;
    readonly revisionNo: number;
    readonly rewardType: StepRewardType;
    readonly itemRevisionId: string | null;
    readonly itemName: string | null;
    readonly amount: string | null;
    readonly note: string | null;
    readonly isOptimal: boolean;
    readonly confidence: string;
    readonly sourceId: string;
    readonly createdAt: string;
  } | null;
}

export interface QuestStepSummary {
  readonly id: string;
  readonly stepKey: string;
  readonly position: number;
  readonly createdAt: string;
  readonly revision: QuestStepRevision | null;
  readonly conditions: readonly StepConditionSummary[];
  readonly rewards: readonly StepRewardSummary[];
}

export interface QuestEdgeSummary {
  readonly id: string;
  readonly fromQuestId: string;
  readonly fromQuestSlug: string;
  readonly toQuestId: string;
  readonly toQuestSlug: string;
  readonly relation: QuestEdgeRelation;
  readonly revision: {
    readonly id: string;
    readonly revisionNo: number;
    readonly condition: Record<string, unknown> | null;
    readonly confidence: string;
    readonly sourceId: string;
    readonly createdAt: string;
  } | null;
}

export interface QuestDetail extends QuestSummary {
  readonly steps: readonly QuestStepSummary[];
  readonly outgoingEdges: readonly QuestEdgeSummary[];
  readonly incomingEdges: readonly QuestEdgeSummary[];
}

export interface QuestValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type QuestValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly QuestValidationIssue[] };

export type QuestErrorCode =
  | "not_found"
  | "source_not_found"
  | "faction_not_found"
  | "quest_not_found"
  | "step_not_found"
  | "edge_not_found"
  | "condition_not_found"
  | "reward_not_found"
  | "item_revision_not_found"
  | "slug_conflict"
  | "step_key_conflict"
  | "edge_conflict"
  | "condition_key_conflict"
  | "reward_key_conflict"
  | "dependency_cycle"
  | "invalid_source"
  | "invalid_reference";

export type QuestMutationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: QuestErrorCode };

export interface QuestCreatedRecord {
  readonly id: string;
  readonly slug: string;
  readonly revisionId: string;
  readonly revisionNo: number;
}

export interface QuestRevisionCreatedRecord {
  readonly id: string;
  readonly revisionNo: number;
  readonly title: string;
}

export interface QuestStepCreatedRecord {
  readonly id: string;
  readonly questId: string;
  readonly stepKey: string;
  readonly position: number;
  readonly revisionId: string;
}

export interface QuestEdgeCreatedRecord {
  readonly id: string;
  readonly fromQuestId: string;
  readonly toQuestId: string;
  readonly relation: QuestEdgeRelation;
  readonly revisionId: string;
}

export interface StepConditionCreatedRecord {
  readonly id: string;
  readonly stepId: string;
  readonly conditionKey: string;
  readonly revisionId: string;
}

export interface StepRewardCreatedRecord {
  readonly id: string;
  readonly stepId: string;
  readonly rewardKey: string;
  readonly revisionId: string;
}
