/**
 * T-303: source-linked dialogue trees, options, consequences and evidence-gated recommendations.
 */

export const DIALOGUE_LIST_DEFAULT_PAGE_SIZE = 20;
export const DIALOGUE_LIST_PAGE_SIZES = [10, 20, 50] as const;
export const DIALOGUE_LIST_MAX_PAGE_SIZE = 50;
export const DIALOGUE_LIST_MAX_PAGE = 10_000;

export const DIALOGUE_NODE_SPEAKERS = ["npc", "player", "system", "narrator", "other"] as const;
export type DialogueSpeaker = (typeof DIALOGUE_NODE_SPEAKERS)[number];

export const CHOICE_CONSEQUENCE_TYPES = [
  "reward",
  "reputation",
  "quest_unlock",
  "quest_block",
  "dialogue_change",
  "item",
  "other",
] as const;
export type ChoiceConsequenceType = (typeof CHOICE_CONSEQUENCE_TYPES)[number];

export interface DialogueNodeRevisionInput {
  readonly speaker: DialogueSpeaker;
  readonly npcName: string | null;
  readonly text: string;
  readonly position: number;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface DialogueCreateInput extends DialogueNodeRevisionInput {
  readonly questId: string | null;
  readonly stepId: string | null;
  readonly nodeKey: string;
}

export interface DialogueNodeCreateInput extends DialogueNodeRevisionInput {
  readonly nodeKey: string;
  readonly stepId: string | null;
}

export interface DialogueOptionRevisionInput {
  readonly text: string;
  readonly position: number;
  readonly nextNodeId: string | null;
  readonly requirement: Record<string, unknown> | null;
  readonly isRecommended: boolean;
  readonly recommendationReason: string | null;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface DialogueOptionCreateInput extends DialogueOptionRevisionInput {
  readonly optionKey: string;
}

export interface ChoiceConsequenceRevisionInput {
  readonly consequenceType: ChoiceConsequenceType;
  readonly targetQuestRevisionId: string | null;
  readonly targetStepRevisionId: string | null;
  readonly targetItemRevisionId: string | null;
  readonly params: Record<string, unknown>;
  readonly description: string;
  readonly isPositive: boolean | null;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface ChoiceConsequenceCreateInput extends ChoiceConsequenceRevisionInput {
  readonly consequenceKey: string;
}

export interface DialogueListQuery {
  readonly search: string;
  readonly page: number;
  readonly pageSize: number;
}

export interface DialogueNodeRevisionSummary {
  readonly id: string;
  readonly revisionNo: number;
  readonly speaker: DialogueSpeaker;
  readonly npcName: string | null;
  readonly text: string;
  readonly position: number;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
}

export interface DialogueClaimSummary {
  readonly id: string;
  readonly claimKey: string;
  readonly confidence: string;
  readonly evidenceCount: number;
}

export interface DialogueOptionRevisionSummary {
  readonly id: string;
  readonly revisionNo: number;
  readonly text: string;
  readonly position: number;
  readonly nextNodeId: string | null;
  readonly nextNodeKey: string | null;
  readonly requirement: Record<string, unknown> | null;
  readonly isRecommended: boolean;
  readonly recommendationReason: string | null;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
  readonly supportingClaims: readonly DialogueClaimSummary[];
}

export interface ChoiceConsequenceRevisionSummary {
  readonly id: string;
  readonly revisionNo: number;
  readonly consequenceType: ChoiceConsequenceType;
  readonly targetQuestRevisionId: string | null;
  readonly targetStepRevisionId: string | null;
  readonly targetItemRevisionId: string | null;
  readonly params: Record<string, unknown>;
  readonly description: string;
  readonly isPositive: boolean | null;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
}

export interface ChoiceConsequenceSummary {
  readonly id: string;
  readonly consequenceKey: string;
  readonly revision: ChoiceConsequenceRevisionSummary | null;
}

export interface DialogueOptionSummary {
  readonly id: string;
  readonly optionKey: string;
  readonly revision: DialogueOptionRevisionSummary | null;
  readonly consequences: readonly ChoiceConsequenceSummary[];
}

export interface DialogueNodeSummary {
  readonly id: string;
  readonly nodeKey: string;
  readonly questId: string | null;
  readonly questSlug: string | null;
  readonly stepId: string | null;
  readonly stepKey: string | null;
  readonly createdAt: string;
  readonly revision: DialogueNodeRevisionSummary | null;
  readonly options: readonly DialogueOptionSummary[];
}

export interface DialogueSummary {
  readonly dialogueId: string;
  readonly questId: string | null;
  readonly questSlug: string | null;
  readonly nodeCount: number;
  readonly optionCount: number;
  readonly updatedAt: string;
  readonly firstLine: string | null;
}

export interface DialogueListPage {
  readonly generatedAt: string;
  readonly query: DialogueListQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly DialogueSummary[];
}

export interface DialogueDetail {
  readonly dialogueId: string;
  readonly questId: string | null;
  readonly questSlug: string | null;
  readonly nodes: readonly DialogueNodeSummary[];
}

export interface DialogueValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type DialogueValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly DialogueValidationIssue[] };

export type DialogueErrorCode =
  | "not_found"
  | "source_not_found"
  | "quest_not_found"
  | "step_not_found"
  | "node_not_found"
  | "option_not_found"
  | "consequence_not_found"
  | "next_node_not_found"
  | "target_revision_not_found"
  | "node_key_conflict"
  | "option_key_conflict"
  | "consequence_key_conflict"
  | "recommendation_evidence_required"
  | "invalid_reference";

export type DialogueMutationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DialogueErrorCode };

export interface DialogueCreatedRecord {
  readonly dialogueId: string;
  readonly nodeId: string;
  readonly nodeKey: string;
  readonly revisionId: string;
  readonly revisionNo: number;
}

export interface DialogueNodeCreatedRecord {
  readonly dialogueId: string;
  readonly nodeId: string;
  readonly nodeKey: string;
  readonly revisionId: string;
}

export interface DialogueOptionCreatedRecord {
  readonly id: string;
  readonly nodeId: string;
  readonly optionKey: string;
  readonly revisionId: string;
}

export interface DialogueConsequenceCreatedRecord {
  readonly id: string;
  readonly optionId: string;
  readonly consequenceKey: string;
  readonly revisionId: string;
}

export interface DialogueRevisionCreatedRecord {
  readonly id: string;
  readonly revisionNo: number;
}
export const CONSEQUENCE_TYPES = [
  "reward",
  "reputation",
  "quest_unlock",
  "quest_block",
  "dialogue_change",
  "item",
  "other",
] as const;
export const DIALOGUE_LIST_MAX_PAGE_SIZE = 50;
export const DIALOGUE_LIST_MAX_PAGE = 10_000;

export const DIALOGUE_NODE_SPEAKERS = ["npc", "player", "system", "narrator", "other"] as const;
export type DialogueSpeaker = (typeof DIALOGUE_NODE_SPEAKERS)[number];

export const CHOICE_CONSEQUENCE_TYPES = [
  "reward",
  "reputation",
  "quest_unlock",
  "quest_block",
  "dialogue_change",
  "item",
  "other",
] as const;
export type ChoiceConsequenceType = (typeof CHOICE_CONSEQUENCE_TYPES)[number];

export interface DialogueNodeRevisionInput {
  readonly speaker: DialogueSpeaker;
  readonly npcName: string | null;
  readonly text: string;
  readonly position: number;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface DialogueCreateInput extends DialogueNodeRevisionInput {
  readonly questId: string | null;
  readonly stepId: string | null;
  readonly nodeKey: string;
}

export interface DialogueNodeCreateInput extends DialogueNodeRevisionInput {
  readonly nodeKey: string;
  readonly stepId: string | null;
}

export interface DialogueOptionRevisionInput {
  readonly text: string;
  readonly position: number;
  readonly nextNodeId: string | null;
  readonly requirement: Record<string, unknown> | null;
  readonly isRecommended: boolean;
  readonly recommendationReason: string | null;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface DialogueOptionCreateInput extends DialogueOptionRevisionInput {
  readonly optionKey: string;
}

export interface ChoiceConsequenceRevisionInput {
  readonly consequenceType: ChoiceConsequenceType;
  readonly targetQuestRevisionId: string | null;
  readonly targetStepRevisionId: string | null;
  readonly targetItemRevisionId: string | null;
  readonly params: Record<string, unknown>;
  readonly description: string;
  readonly isPositive: boolean | null;
  readonly sourceId: string;
  readonly changeSummary: string | null;
}

export interface ChoiceConsequenceCreateInput extends ChoiceConsequenceRevisionInput {
  readonly consequenceKey: string;
}

export interface DialogueListQuery {
  readonly search: string;
  readonly page: number;
  readonly pageSize: number;
}

export interface DialogueNodeRevisionSummary {
  readonly id: string;
  readonly revisionNo: number;
  readonly speaker: DialogueSpeaker;
  readonly npcName: string | null;
  readonly text: string;
  readonly position: number;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
}

export interface DialogueClaimSummary {
  readonly id: string;
  readonly claimKey: string;
  readonly confidence: string;
  readonly evidenceCount: number;
}

export interface DialogueOptionRevisionSummary {
  readonly id: string;
  readonly revisionNo: number;
  readonly text: string;
  readonly position: number;
  readonly nextNodeId: string | null;
  readonly nextNodeKey: string | null;
  readonly requirement: Record<string, unknown> | null;
  readonly isRecommended: boolean;
  readonly recommendationReason: string | null;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
  readonly supportingClaims: readonly DialogueClaimSummary[];
}

export interface ChoiceConsequenceRevisionSummary {
  readonly id: string;
  readonly revisionNo: number;
  readonly consequenceType: ChoiceConsequenceType;
  readonly targetQuestRevisionId: string | null;
  readonly targetStepRevisionId: string | null;
  readonly targetItemRevisionId: string | null;
  readonly params: Record<string, unknown>;
  readonly description: string;
  readonly isPositive: boolean | null;
  readonly confidence: string;
  readonly sourceId: string;
  readonly createdAt: string;
}

export interface ChoiceConsequenceSummary {
  readonly id: string;
  readonly consequenceKey: string;
  readonly revision: ChoiceConsequenceRevisionSummary | null;
}

export interface DialogueOptionSummary {
  readonly id: string;
  readonly optionKey: string;
  readonly revision: DialogueOptionRevisionSummary | null;
  readonly consequences: readonly ChoiceConsequenceSummary[];
}

export interface DialogueNodeSummary {
  readonly id: string;
  readonly nodeKey: string;
  readonly questId: string | null;
  readonly questSlug: string | null;
  readonly stepId: string | null;
  readonly stepKey: string | null;
  readonly createdAt: string;
  readonly revision: DialogueNodeRevisionSummary | null;
  readonly options: readonly DialogueOptionSummary[];
}

export interface DialogueSummary {
  readonly dialogueId: string;
  readonly questId: string | null;
  readonly questSlug: string | null;
  readonly nodeCount: number;
  readonly optionCount: number;
  readonly updatedAt: string;
  readonly firstLine: string | null;
}

export interface DialogueListPage {
  readonly generatedAt: string;
  readonly query: DialogueListQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly DialogueSummary[];
}

export interface DialogueDetail {
  readonly dialogueId: string;
  readonly questId: string | null;
  readonly questSlug: string | null;
  readonly nodes: readonly DialogueNodeSummary[];
}

export interface DialogueValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type DialogueValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly DialogueValidationIssue[] };

export type DialogueErrorCode =
  | "not_found"
  | "source_not_found"
  | "quest_not_found"
  | "step_not_found"
  | "node_not_found"
  | "option_not_found"
  | "consequence_not_found"
  | "next_node_not_found"
  | "target_revision_not_found"
  | "node_key_conflict"
  | "option_key_conflict"
  | "consequence_key_conflict"
  | "recommendation_evidence_required"
  | "invalid_reference";

export type DialogueMutationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DialogueErrorCode };

export interface DialogueCreatedRecord {
  readonly dialogueId: string;
  readonly nodeId: string;
  readonly nodeKey: string;
  readonly revisionId: string;
  readonly revisionNo: number;
}

export interface DialogueNodeCreatedRecord {
  readonly dialogueId: string;
  readonly nodeId: string;
  readonly nodeKey: string;
  readonly revisionId: string;
}

export interface DialogueOptionCreatedRecord {
  readonly id: string;
  readonly nodeId: string;
  readonly optionKey: string;
  readonly revisionId: string;
}

export interface DialogueConsequenceCreatedRecord {
  readonly id: string;
  readonly optionId: string;
  readonly consequenceKey: string;
  readonly revisionId: string;
}

export interface DialogueRevisionCreatedRecord {
  readonly id: string;
  readonly revisionNo: number;
}
