/**
 * T-202: typed claims and evidence service.
 *
 * Every claim is attached to exactly one typed revision of a game entity (12
 * variants) and has zero or more append-only `claim_sources` evidence rows.
 * The database guarantees (migrations 0008/0009) stay the final protection;
 * this module adds the application-level contract and stable domain errors.
 */

/** The 12 typed revision references a claim may point to (one and only one). */
export const CLAIM_SUBJECT_TYPES = [
  "quest_revision_id",
  "quest_step_revision_id",
  "dialogue_option_revision_id",
  "choice_consequence_revision_id",
  "step_reward_revision_id",
  "quest_edge_revision_id",
  "step_condition_revision_id",
  "map_marker_revision_id",
  "collectible_revision_id",
  "item_revision_id",
  "faction_revision_id",
  "reward_campaign_revision_id",
] as const;

export type ClaimSubjectType = (typeof CLAIM_SUBJECT_TYPES)[number];

/** Whitelisted mapping from subject type to the typed `claims` column. */
export const CLAIM_SUBJECT_COLUMNS: Readonly<Record<ClaimSubjectType, string>> = {
  quest_revision_id: "quest_revision_id",
  quest_step_revision_id: "quest_step_revision_id",
  dialogue_option_revision_id: "dialogue_option_revision_id",
  choice_consequence_revision_id: "choice_consequence_revision_id",
  step_reward_revision_id: "step_reward_revision_id",
  quest_edge_revision_id: "quest_edge_revision_id",
  step_condition_revision_id: "step_condition_revision_id",
  map_marker_revision_id: "map_marker_revision_id",
  collectible_revision_id: "collectible_revision_id",
  item_revision_id: "item_revision_id",
  faction_revision_id: "faction_revision_id",
  reward_campaign_revision_id: "reward_campaign_revision_id",
};

export const CLAIM_CONFIDENCES = [
  "verified_official",
  "verified_multi",
  "community",
  "unconfirmed",
  "disputed",
  "outdated",
] as const;

export type ClaimConfidence = (typeof CLAIM_CONFIDENCES)[number];

export const CLAIM_DEFAULT_CONFIDENCE: ClaimConfidence = "unconfirmed";

/**
 * T-202 fail-closed policy: the only confidence value accepted on claim
 * creation. Any other status requires the administrative confidence decision
 * process (T-203) with history and audit; the service never infers
 * officiality from URLs, names, `source_type`, `tier` or `is_active`.
 */
export const CLAIM_CREATE_ALLOWED_CONFIDENCE: ClaimConfidence = "unconfirmed";

/** Stable validation/domain code for rejected non-`unconfirmed` creates. */
export const CLAIM_CONFIDENCE_REVIEW_REQUIRED_CODE = "confidence_review_required";

/** Confidence values that require at least one non-manual evidence source. */
export const CLAIM_MANUAL_FORBIDDEN_CONFIDENCES: readonly ClaimConfidence[] = [
  "verified_official",
  "verified_multi",
];

export const CLAIM_KEY_MIN_LENGTH = 2;
export const CLAIM_KEY_MAX_LENGTH = 100;
export const CLAIM_NOTES_MAX_LENGTH = 2_000;
export const CLAIM_VALUE_MAX_JSON_CHARS = 8_192;

export const CLAIM_EVIDENCE_MAX_PER_REQUEST = 20;
export const CLAIM_EVIDENCE_MAX_PER_CLAIM = 100;
export const CLAIM_EVIDENCE_URL_MAX_LENGTH = 2_048;
export const CLAIM_EVIDENCE_QUOTE_MAX_LENGTH = 4_000;
export const CLAIM_EVIDENCE_LOCATOR_MAX_LENGTH = 1_000;

export const CLAIMS_DEFAULT_PAGE_SIZE = 20;
export const CLAIMS_MAX_PAGE_SIZE = 100;
export const CLAIMS_MAX_PAGE = 10_000;
export const CLAIMS_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

/** T-203: administrative review decisions and their stable policy constants. */
export const CLAIM_REVIEW_DECISIONS = ["confirm", "reject", "dispute", "mark_outdated"] as const;
export type ClaimReviewDecision = (typeof CLAIM_REVIEW_DECISIONS)[number];

/** Positive confidences that set `verified_at`/`verified_by` on the server. */
export const CLAIM_POSITIVE_CONFIDENCES: readonly ClaimConfidence[] = [
  "verified_official",
  "verified_multi",
  "community",
];

/** Confidences a `confirm` decision may assign. */
export const CLAIM_REVIEW_CONFIRM_CONFIDENCES: readonly ClaimConfidence[] =
  CLAIM_POSITIVE_CONFIDENCES;

export const CLAIM_REVIEW_REASON_MIN_LENGTH = 10;
export const CLAIM_REVIEW_REASON_MAX_LENGTH = 2_000;
export const CLAIM_REVIEW_EVIDENCE_MAX = 100;

/** Audit trail constants for claim review decisions. */
export const CLAIM_REVIEW_ACTION = "claim.reviewed" as const;
export const CLAIM_REVIEW_ENTITY_TYPE = "claim" as const;

export const CLAIM_HISTORY_DEFAULT_PAGE_SIZE = 20;
export const CLAIM_HISTORY_MAX_PAGE_SIZE = 100;
export const CLAIM_HISTORY_MAX_PAGE = 10_000;
export const CLAIM_HISTORY_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

export const CLAIM_CONFIDENCE_FILTERS = ["all", ...CLAIM_CONFIDENCES] as const;
export type ClaimConfidenceFilter = (typeof CLAIM_CONFIDENCE_FILTERS)[number];

export const CLAIM_SUBJECT_TYPE_FILTERS = ["all", ...CLAIM_SUBJECT_TYPES] as const;
export type ClaimSubjectTypeFilter = (typeof CLAIM_SUBJECT_TYPE_FILTERS)[number];

/** Discriminated union: `type` selects the single typed revision column. */
export interface ClaimSubject {
  readonly type: ClaimSubjectType;
  readonly revisionId: string;
}

/** Validated evidence payload ready to be written to `claim_sources`. */
export interface ClaimEvidenceInput {
  readonly sourceId: string;
  readonly snapshotId: string | null;
  readonly url: string;
  readonly quote: string | null;
  readonly locator: string | null;
  /** ISO-8601 timestamp; `null` means "use the server time at insert". */
  readonly seenAt: string | null;
}

export interface ClaimCreateInput {
  readonly subject: ClaimSubject;
  readonly claimKey: string;
  readonly value: unknown;
  readonly confidence: ClaimConfidence;
  readonly notes: string | null;
  readonly evidence: readonly ClaimEvidenceInput[];
}

/** Stored evidence row returned to the owner API (no secrets or raw keys). */
export interface ClaimEvidenceRecord {
  readonly id: string;
  readonly claimId: string;
  readonly sourceId: string;
  readonly snapshotId: string | null;
  readonly url: string;
  readonly quote: string | null;
  readonly locator: string | null;
  readonly seenAt: string;
}

export interface ClaimSummary {
  readonly id: string;
  readonly claimKey: string;
  readonly value: unknown;
  readonly confidence: ClaimConfidence;
  readonly subject: ClaimSubject;
  readonly notes: string | null;
  readonly needsReview: boolean;
  readonly evidenceCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClaimDetail extends ClaimSummary {
  readonly evidence: readonly ClaimEvidenceRecord[];
}

export interface ClaimsListQuery {
  readonly confidence: ClaimConfidenceFilter;
  readonly subjectType: ClaimSubjectTypeFilter;
  readonly page: number;
  readonly pageSize: number;
}

export interface ClaimsListPage {
  readonly generatedAt: string;
  readonly query: ClaimsListQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly ClaimSummary[];
}

export interface ClaimValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type ClaimValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly ClaimValidationIssue[] };

/** Stable domain error codes returned by the claims service and API. */
export type ClaimErrorCode =
  | "not_found"
  | "source_not_found"
  | "snapshot_not_found"
  | "snapshot_source_mismatch"
  | "subject_not_found"
  | "manual_source_url_mismatch"
  | "manual_url_requires_manual_source"
  | "manual_observation_description_required"
  | "confidence_requires_evidence"
  | "manual_only_confidence"
  | "confidence_review_required"
  | "evidence_limit_exceeded"
  | "evidence_not_found"
  | "confidence_policy_failed"
  | "decision_confidence_mismatch"
  | "reviewer_not_found";

export type ClaimMutationResult =
  | { readonly ok: true; readonly claim: ClaimDetail }
  | { readonly ok: false; readonly error: ClaimErrorCode };

/** Validated administrative review payload (reviewer id comes from the session). */
export interface ClaimReviewInput {
  readonly decision: ClaimReviewDecision;
  readonly confidence: ClaimConfidence;
  readonly reason: string;
  /** True when the reviewer explicitly supplied a corrected claim value. */
  readonly hasValue: boolean;
  readonly value: unknown;
  readonly evidenceIds: readonly string[];
  readonly criteriaConfirmed: boolean;
  readonly independenceConfirmed: boolean;
  readonly noContradictionConfirmed: boolean;
  readonly gameChangeConfirmed: boolean;
  readonly clearNeedsReview: boolean;
}

/** Trusted server-side review context; never taken from the request body. */
export interface ClaimReviewContext {
  readonly reviewerAccountId: string;
  readonly requestId: string | null;
}

export interface ClaimHistoryRecord {
  readonly id: string;
  readonly claimId: string;
  readonly oldValue: unknown;
  readonly newValue: unknown;
  readonly oldConfidence: ClaimConfidence | null;
  readonly newConfidence: ClaimConfidence | null;
  readonly reason: string | null;
  readonly changedBy: string | null;
  readonly changedByDisplayName: string | null;
  readonly changeEventId: string | null;
  readonly createdAt: string;
}

export interface ClaimHistoryQuery {
  readonly page: number;
  readonly pageSize: number;
}

export interface ClaimHistoryPage {
  readonly generatedAt: string;
  readonly claimId: string;
  readonly query: ClaimHistoryQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly ClaimHistoryRecord[];
}

export type ClaimReviewResult =
  | {
      readonly ok: true;
      readonly claim: ClaimReviewDetail;
      readonly history: ClaimHistoryRecord;
    }
  | { readonly ok: false; readonly error: ClaimErrorCode };

/** Safe snapshot summary shown next to evidence (no raw storage keys). */
export interface ClaimEvidenceSnapshotSummary {
  readonly id: string;
  readonly fetchedAt: string;
  readonly url: string;
  readonly httpStatus: number;
  readonly contentHash: string;
  readonly normalizedTextLength: number | null;
}

/** Evidence row enriched with safe source metadata for the review UI. */
export interface ClaimEvidenceReviewRecord extends ClaimEvidenceRecord {
  readonly sourceCode: string;
  readonly sourceTitle: string;
  readonly sourceTier: number;
  readonly sourceIsActive: boolean;
  readonly sourceIsManual: boolean;
  readonly snapshot: ClaimEvidenceSnapshotSummary | null;
}

/** Owner review view of a claim: current confidence, flags and evidence. */
export interface ClaimReviewDetail extends ClaimSummary {
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
  readonly needsReviewReason: string | null;
  readonly needsReviewAt: string | null;
  readonly evidence: readonly ClaimEvidenceReviewRecord[];
}

/** Minimal evidence facts used by the pure review confidence policy. */
export interface ClaimReviewEvidenceInfo {
  readonly id: string;
  readonly sourceId: string;
  readonly sourceTier: number;
  readonly isManual: boolean;
}

export interface ClaimReviewConfirmations {
  readonly criteriaConfirmed: boolean;
  readonly independenceConfirmed: boolean;
  readonly noContradictionConfirmed: boolean;
  readonly gameChangeConfirmed: boolean;
}

export type ClaimReviewPolicyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error:
        "confidence_requires_evidence" | "manual_only_confidence" | "confidence_policy_failed";
    };

export type ClaimReviewDecisionResult =
  { readonly ok: true } | { readonly ok: false; readonly error: "decision_confidence_mismatch" };

/** Resolved source facts needed for manual/confidence policy checks. */
export interface ClaimEvidenceSourceInfo {
  readonly sourceId: string;
  readonly sourceCode: string;
  readonly isActive: boolean;
  readonly isManual: boolean;
}

export type ClaimConfidencePolicyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: "confidence_requires_evidence" | "manual_only_confidence";
    };

export type ClaimCreateConfidenceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: typeof CLAIM_CONFIDENCE_REVIEW_REQUIRED_CODE };
