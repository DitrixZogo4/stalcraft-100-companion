import { sourcesErrorResponse } from "@/lib/sources/api";
import type { GuideErrorCode, GuideValidationIssue } from "@stalcraft/core";

const STATUS: Readonly<Record<GuideErrorCode, number>> = {
  invalid_input: 400,
  invalid_snapshot: 400,
  content_hash_mismatch: 409,
  snapshot_reference_mismatch: 422,
  guide_not_found: 404,
  source_not_found: 422,
  slug_conflict: 409,
  version_not_found: 404,
  version_state_conflict: 409,
  invalid_reference: 422,
};

export function guideValidationErrorResponse(
  error: string,
  issues: readonly GuideValidationIssue[],
) {
  return sourcesErrorResponse(400, error, issues);
}

export function guideMutationErrorResponse(error: GuideErrorCode) {
  return sourcesErrorResponse(STATUS[error], error);
}

export function isGuideUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function isGuideSlug(value: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 80;
}
