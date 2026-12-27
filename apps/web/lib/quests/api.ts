import {
  sourcesErrorResponse,
} from "@/lib/sources/api";
import type { QuestErrorCode, QuestValidationIssue } from "@stalcraft/core";

export function questValidationErrorResponse(
  error: string,
  issues: readonly QuestValidationIssue[],
) {
  return sourcesErrorResponse(400, error, issues);
}

const QUEST_ERROR_STATUS: Readonly<Record<QuestErrorCode, number>> = {
  not_found: 404,
  quest_not_found: 404,
  step_not_found: 404,
  edge_not_found: 404,
  condition_not_found: 404,
  reward_not_found: 404,
  source_not_found: 422,
  faction_not_found: 422,
  item_revision_not_found: 422,
  slug_conflict: 409,
  step_key_conflict: 409,
  edge_conflict: 409,
  condition_key_conflict: 409,
  reward_key_conflict: 409,
  dependency_cycle: 409,
  invalid_source: 422,
  invalid_reference: 422,
};

export function questMutationErrorResponse(error: QuestErrorCode) {
  return sourcesErrorResponse(QUEST_ERROR_STATUS[error], error);
}

export function isQuestUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
