import { sourcesErrorResponse } from "@/lib/sources/api";
import type { DialogueErrorCode, DialogueValidationIssue } from "@stalcraft/core";

export function dialogueValidationErrorResponse(
  error: string,
  issues: readonly DialogueValidationIssue[],
) {
  return sourcesErrorResponse(400, error, issues);
}

const STATUS: Readonly<Record<DialogueErrorCode, number>> = {
  not_found: 404,
  quest_not_found: 404,
  step_not_found: 404,
  node_not_found: 404,
  option_not_found: 404,
  consequence_not_found: 404,
  next_node_not_found: 422,
  target_revision_not_found: 422,
  source_not_found: 422,
  node_key_conflict: 409,
  option_key_conflict: 409,
  consequence_key_conflict: 409,
  recommendation_evidence_required: 409,
  invalid_consequence_target: 422,
  invalid_reference: 422,
};

export function dialogueMutationErrorResponse(error: DialogueErrorCode) {
  return sourcesErrorResponse(STATUS[error], error);
}

export function isDialogueUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
