import { z } from "zod";
import { MANUAL_OWNER_OBSERVATION_URL } from "../sources/types.ts";
import {
  CLAIM_CONFIDENCES,
  CLAIM_CONFIDENCE_FILTERS,
  CLAIM_CONFIDENCE_REVIEW_REQUIRED_CODE,
  CLAIM_CREATE_ALLOWED_CONFIDENCE,
  CLAIM_DEFAULT_CONFIDENCE,
  CLAIM_EVIDENCE_LOCATOR_MAX_LENGTH,
  CLAIM_EVIDENCE_MAX_PER_REQUEST,
  CLAIM_EVIDENCE_QUOTE_MAX_LENGTH,
  CLAIM_EVIDENCE_URL_MAX_LENGTH,
  CLAIM_HISTORY_DEFAULT_PAGE_SIZE,
  CLAIM_HISTORY_MAX_PAGE,
  CLAIM_HISTORY_MAX_PAGE_SIZE,
  CLAIM_KEY_MAX_LENGTH,
  CLAIM_KEY_MIN_LENGTH,
  CLAIM_MANUAL_FORBIDDEN_CONFIDENCES,
  CLAIM_NOTES_MAX_LENGTH,
  CLAIM_REVIEW_CONFIRM_CONFIDENCES,
  CLAIM_REVIEW_DECISIONS,
  CLAIM_REVIEW_EVIDENCE_MAX,
  CLAIM_REVIEW_REASON_MAX_LENGTH,
  CLAIM_REVIEW_REASON_MIN_LENGTH,
  CLAIM_SUBJECT_COLUMNS,
  CLAIM_SUBJECT_TYPES,
  CLAIM_SUBJECT_TYPE_FILTERS,
  CLAIM_VALUE_MAX_JSON_CHARS,
  CLAIMS_DEFAULT_PAGE_SIZE,
  CLAIMS_MAX_PAGE,
  CLAIMS_MAX_PAGE_SIZE,
  type ClaimConfidence,
  type ClaimConfidencePolicyResult,
  type ClaimCreateConfidenceResult,
  type ClaimCreateInput,
  type ClaimEvidenceInput,
  type ClaimEvidenceSourceInfo,
  type ClaimHistoryQuery,
  type ClaimReviewConfirmations,
  type ClaimReviewDecision,
  type ClaimReviewDecisionResult,
  type ClaimReviewEvidenceInfo,
  type ClaimReviewInput,
  type ClaimReviewPolicyResult,
  type ClaimSubject,
  type ClaimSubjectType,
  type ClaimSubjectTypeFilter,
  type ClaimValidationIssue,
  type ClaimValidationResult,
  type ClaimsListQuery,
} from "./types.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAIM_KEY_PATTERN = new RegExp(
  `^[a-z][a-z0-9_.-]{${CLAIM_KEY_MIN_LENGTH - 1},${CLAIM_KEY_MAX_LENGTH - 1}}$`,
);
const POSITIVE_INT_PATTERN = /^\d{1,9}$/;
const ISO_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const URL_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/;

const CREATE_ALLOWED_KEYS = new Set([
  "subject",
  "claimKey",
  "value",
  "confidence",
  "notes",
  "evidence",
]);

/** Server-managed `claims` columns clients must never send. */
const CLAIM_SYSTEM_KEYS = new Set([
  "id",
  "createdAt",
  "created_at",
  "updatedAt",
  "updated_at",
  "verifiedAt",
  "verified_at",
  "verifiedBy",
  "verified_by",
  "needsReview",
  "needs_review",
  "needsReviewReason",
  "needs_review_reason",
  "needsReviewChangeEventId",
  "needs_review_change_event_id",
  "needsReviewAt",
  "needs_review_at",
  "claimHistory",
  "claim_history",
  "history",
  "evidenceCount",
  "evidence_count",
]);

/** T-203: server-managed review fields clients must never send. */
const REVIEW_SYSTEM_KEYS = new Set<string>([
  ...CLAIM_SYSTEM_KEYS,
  "claimId",
  "claim_id",
  "reviewerId",
  "reviewer_id",
  "reviewedBy",
  "reviewed_by",
  "reviewer",
  "actorId",
  "actor_id",
  "actorAccountId",
  "actor_account_id",
  "accountId",
  "account_id",
  "changedBy",
  "changed_by",
  "changeEventId",
  "change_event_id",
  "requestId",
  "request_id",
  "auditLog",
  "audit_log",
]);

const REVIEW_ALLOWED_KEYS = new Set([
  "decision",
  "confidence",
  "reason",
  "value",
  "evidenceIds",
  "criteriaConfirmed",
  "independenceConfirmed",
  "noContradictionConfirmed",
  "gameChangeConfirmed",
  "clearNeedsReview",
]);

const REVIEW_DECISION_CONFIDENCES: Readonly<
  Record<ClaimReviewDecision, readonly ClaimConfidence[]>
> = {
  confirm: CLAIM_REVIEW_CONFIRM_CONFIDENCES,
  reject: ["unconfirmed"],
  dispute: ["disputed"],
  mark_outdated: ["outdated"],
};

/**
 * T-203: single source of truth for allowed decision/confidence pairs.
 * Shared by payload parsing and the core review service so a direct service
 * call can never record a decision that contradicts the target confidence.
 */
export function checkClaimReviewDecision(
  decision: ClaimReviewDecision,
  confidence: ClaimConfidence,
): ClaimReviewDecisionResult {
  const allowed: readonly ClaimConfidence[] | undefined = REVIEW_DECISION_CONFIDENCES[decision];
  if (allowed === undefined || !allowed.includes(confidence)) {
    return { ok: false, error: "decision_confidence_mismatch" };
  }
  return { ok: true };
}

/** Legacy polymorphic revision columns; clients must use `subject` instead. */
const POLYMORPHIC_SUBJECT_KEYS = new Set<string>(
  CLAIM_SUBJECT_TYPES.flatMap((type) => [
    type,
    type.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()),
  ]),
);

const SUBJECT_ALLOWED_KEYS = new Set(["type", "revisionId"]);
const SUBJECT_SYSTEM_KEYS = new Set(["id", "createdAt", "created_at", "updatedAt", "updated_at"]);

const EVIDENCE_ALLOWED_KEYS = new Set([
  "sourceId",
  "snapshotId",
  "url",
  "quote",
  "locator",
  "seenAt",
]);

const EVIDENCE_SYSTEM_KEYS = new Set([
  "id",
  "claimId",
  "claim_id",
  "createdAt",
  "created_at",
  "updatedAt",
  "updated_at",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function addClaimIssue(
  ctx: z.RefinementCtx,
  path: PropertyKey[],
  claimCode: string,
  message: string,
): void {
  ctx.addIssue({
    code: "custom",
    path,
    message,
    params: { claimCode },
  });
}

export function isValidClaimId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isClaimSubjectType(value: unknown): value is ClaimSubjectType {
  return typeof value === "string" && (CLAIM_SUBJECT_TYPES as readonly string[]).includes(value);
}

export function isManualObservationUrl(url: string): boolean {
  return url === MANUAL_OWNER_OBSERVATION_URL;
}

/**
 * Pure confidence policy shared by validation, the service and unit tests.
 *
 * - `unconfirmed` never requires evidence;
 * - any other confidence requires at least one evidence source;
 * - `verified_official` / `verified_multi` are forbidden when every evidence
 *   source is the manual owner observation seed.
 */
export function checkClaimConfidencePolicy(
  confidence: ClaimConfidence,
  evidenceSources: readonly Pick<ClaimEvidenceSourceInfo, "isManual">[],
): ClaimConfidencePolicyResult {
  if (confidence === "unconfirmed") {
    return { ok: true };
  }
  if (evidenceSources.length === 0) {
    return { ok: false, error: "confidence_requires_evidence" };
  }
  if (
    CLAIM_MANUAL_FORBIDDEN_CONFIDENCES.includes(confidence) &&
    evidenceSources.every((source) => source.isManual)
  ) {
    return { ok: false, error: "manual_only_confidence" };
  }
  return { ok: true };
}

/**
 * T-202 fail-closed creation policy: new claims are created only as
 * `unconfirmed`. Any other confidence value (`community`, `verified_official`,
 * `verified_multi`, `disputed`, `outdated`) is rejected with the stable code
 * `confidence_review_required`; confidence changes belong to the administrative
 * review process (T-203), not to claim creation or evidence appending.
 */
export function checkClaimCreateConfidence(
  confidence: ClaimConfidence,
): ClaimCreateConfidenceResult {
  if (confidence === CLAIM_CREATE_ALLOWED_CONFIDENCE) {
    return { ok: true };
  }
  return { ok: false, error: CLAIM_CONFIDENCE_REVIEW_REQUIRED_CODE };
}

/**
 * T-203 pure confidence policy for explicit administrative review decisions.
 * The database triggers from 0008/0009 stay the final protection; this policy
 * enforces the SOURCES.md criteria on the evidence the reviewer explicitly
 * referenced:
 *
 * - `unconfirmed` (reject) never requires evidence;
 * - any other confidence requires at least one evidence row on the claim;
 * - `verified_official`: a referenced non-manual S0 source + criteria check;
 * - `verified_multi`: >= 2 distinct non-manual S1-S2 `source_id`s (multiple
 *   evidence rows of one source count once) + criteria, independence and
 *   no-contradiction confirmations;
 * - `community`: a referenced S2-S3 source (manual observation is S3 and is
 *   allowed only here) + criteria and no-contradiction confirmations;
 * - `disputed`: referenced evidence from >= 2 distinct sources;
 * - `outdated`: explicit confirmation that a game/version change caused it.
 */
export function checkClaimReviewPolicy(
  confidence: ClaimConfidence,
  allEvidence: readonly Pick<
    ClaimReviewEvidenceInfo,
    "id" | "sourceId" | "sourceTier" | "isManual"
  >[],
  referencedEvidence: readonly Pick<
    ClaimReviewEvidenceInfo,
    "id" | "sourceId" | "sourceTier" | "isManual"
  >[],
  confirmations: ClaimReviewConfirmations,
): ClaimReviewPolicyResult {
  if (confidence === "unconfirmed") {
    return { ok: true };
  }
  if (allEvidence.length === 0) {
    return { ok: false, error: "confidence_requires_evidence" };
  }

  const nonManualReferenced = referencedEvidence.filter((evidence) => !evidence.isManual);

  if (confidence === "verified_official") {
    if (referencedEvidence.length === 0) {
      return { ok: false, error: "confidence_requires_evidence" };
    }
    if (!confirmations.criteriaConfirmed) {
      return { ok: false, error: "confidence_policy_failed" };
    }
    if (referencedEvidence.every((evidence) => evidence.isManual)) {
      return { ok: false, error: "manual_only_confidence" };
    }
    if (!nonManualReferenced.some((evidence) => evidence.sourceTier === 0)) {
      return { ok: false, error: "confidence_policy_failed" };
    }
    return { ok: true };
  }

  if (confidence === "verified_multi") {
    if (referencedEvidence.length === 0) {
      return { ok: false, error: "confidence_requires_evidence" };
    }
    if (
      !confirmations.criteriaConfirmed ||
      !confirmations.independenceConfirmed ||
      !confirmations.noContradictionConfirmed
    ) {
      return { ok: false, error: "confidence_policy_failed" };
    }
    if (referencedEvidence.every((evidence) => evidence.isManual)) {
      return { ok: false, error: "manual_only_confidence" };
    }
    const distinctSources = new Set(
      nonManualReferenced
        .filter((evidence) => evidence.sourceTier === 1 || evidence.sourceTier === 2)
        .map((evidence) => evidence.sourceId),
    );
    if (distinctSources.size < 2) {
      return { ok: false, error: "confidence_policy_failed" };
    }
    return { ok: true };
  }

  if (confidence === "community") {
    if (referencedEvidence.length === 0) {
      return { ok: false, error: "confidence_requires_evidence" };
    }
    if (!confirmations.criteriaConfirmed || !confirmations.noContradictionConfirmed) {
      return { ok: false, error: "confidence_policy_failed" };
    }
    if (
      !referencedEvidence.some((evidence) => evidence.sourceTier === 2 || evidence.sourceTier === 3)
    ) {
      return { ok: false, error: "confidence_policy_failed" };
    }
    return { ok: true };
  }

  if (confidence === "disputed") {
    if (referencedEvidence.length === 0) {
      return { ok: false, error: "confidence_requires_evidence" };
    }
    const distinctSources = new Set(referencedEvidence.map((evidence) => evidence.sourceId));
    if (distinctSources.size < 2) {
      return { ok: false, error: "confidence_policy_failed" };
    }
    return { ok: true };
  }

  // outdated: the reason is mandatory in validation; the reviewer must also
  // explicitly confirm that a game/version change caused it.
  if (!confirmations.gameChangeConfirmed) {
    return { ok: false, error: "confidence_policy_failed" };
  }
  return { ok: true };
}

const subjectSchema = z
  .looseObject({
    type: z.enum(CLAIM_SUBJECT_TYPES),
    revisionId: z.string().trim().regex(UUID_PATTERN, "revisionId must be a valid UUID."),
  })
  .superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (SUBJECT_ALLOWED_KEYS.has(key)) {
        continue;
      }
      if (SUBJECT_SYSTEM_KEYS.has(key)) {
        addClaimIssue(
          ctx,
          [key],
          "immutable_field",
          `Field "${key.slice(0, 64)}" is managed by the server and cannot be set.`,
        );
        continue;
      }
      addClaimIssue(
        ctx,
        [key.slice(0, 64)],
        "unknown_field",
        `Unknown subject field "${key.slice(0, 64)}".`,
      );
    }
  })
  .transform((value): ClaimSubject => ({
    type: value.type,
    revisionId: value.revisionId,
  }));

const evidenceUrlSchema = z
  .string()
  .trim()
  .min(1, `Evidence URL must contain 1 to ${CLAIM_EVIDENCE_URL_MAX_LENGTH} characters.`)
  .max(
    CLAIM_EVIDENCE_URL_MAX_LENGTH,
    `Evidence URL must contain 1 to ${CLAIM_EVIDENCE_URL_MAX_LENGTH} characters.`,
  )
  .superRefine((value, ctx) => {
    if (URL_FORBIDDEN_CHARS.test(value)) {
      addClaimIssue(
        ctx,
        [],
        "invalid_evidence_url",
        "Evidence URL must not contain whitespace or control characters.",
      );
      return;
    }
    if (value === MANUAL_OWNER_OBSERVATION_URL) {
      return;
    }
    if (value.toLowerCase().startsWith("manual:")) {
      addClaimIssue(
        ctx,
        [],
        "invalid_manual_url",
        `Manual observation evidence URL must be exactly ${MANUAL_OWNER_OBSERVATION_URL}.`,
      );
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      addClaimIssue(
        ctx,
        [],
        "invalid_evidence_url",
        "Evidence URL must be a valid absolute http(s) URL or the manual observation URL.",
      );
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      addClaimIssue(ctx, [], "invalid_evidence_url", "Evidence URL scheme must be http or https.");
      return;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      addClaimIssue(ctx, [], "invalid_evidence_url", "Evidence URL must not contain credentials.");
      return;
    }
    if (parsed.hostname.length === 0) {
      addClaimIssue(ctx, [], "invalid_evidence_url", "Evidence URL must contain a hostname.");
    }
  });

const optionalQuoteSchema = z
  .string()
  .trim()
  .max(
    CLAIM_EVIDENCE_QUOTE_MAX_LENGTH,
    `Quote must contain at most ${CLAIM_EVIDENCE_QUOTE_MAX_LENGTH} characters.`,
  )
  .nullable()
  .optional();

const optionalLocatorSchema = z
  .string()
  .trim()
  .max(
    CLAIM_EVIDENCE_LOCATOR_MAX_LENGTH,
    `Locator must contain at most ${CLAIM_EVIDENCE_LOCATOR_MAX_LENGTH} characters.`,
  )
  .nullable()
  .optional();

const seenAtSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (!ISO_DATETIME_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
      addClaimIssue(
        ctx,
        [],
        "invalid_seen_at",
        "seenAt must be an ISO-8601 datetime with a timezone (for example 2026-03-10T08:00:00Z).",
      );
    }
  })
  .nullable()
  .optional();

const evidenceSchema = z
  .looseObject({
    sourceId: z.string().trim().regex(UUID_PATTERN, "sourceId must be a valid UUID."),
    snapshotId: z
      .string()
      .trim()
      .regex(UUID_PATTERN, "snapshotId must be a valid UUID.")
      .nullable()
      .optional(),
    url: evidenceUrlSchema,
    quote: optionalQuoteSchema,
    locator: optionalLocatorSchema,
    seenAt: seenAtSchema,
  })
  .superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (EVIDENCE_ALLOWED_KEYS.has(key)) {
        continue;
      }
      if (EVIDENCE_SYSTEM_KEYS.has(key)) {
        addClaimIssue(
          ctx,
          [key],
          "immutable_field",
          `Field "${key.slice(0, 64)}" is managed by the server and cannot be set.`,
        );
        continue;
      }
      addClaimIssue(
        ctx,
        [key.slice(0, 64)],
        "unknown_field",
        `Unknown evidence field "${key.slice(0, 64)}".`,
      );
    }
    const hasQuote = typeof value.quote === "string" && value.quote.trim().length > 0;
    const hasLocator = typeof value.locator === "string" && value.locator.trim().length > 0;
    if (value.url === MANUAL_OWNER_OBSERVATION_URL && !hasQuote && !hasLocator) {
      addClaimIssue(
        ctx,
        [],
        "manual_observation_description_required",
        "Manual owner observation evidence requires a non-empty quote or locator describing what was observed.",
      );
    }
  })
  .transform((value): ClaimEvidenceInput => ({
    sourceId: value.sourceId,
    snapshotId: value.snapshotId ?? null,
    url: value.url,
    quote: typeof value.quote === "string" && value.quote.length > 0 ? value.quote : null,
    locator: typeof value.locator === "string" && value.locator.length > 0 ? value.locator : null,
    seenAt: typeof value.seenAt === "string" ? new Date(value.seenAt).toISOString() : null,
  }));

const claimKeySchema = z
  .string()
  .trim()
  .min(
    CLAIM_KEY_MIN_LENGTH,
    `claimKey must contain ${CLAIM_KEY_MIN_LENGTH} to ${CLAIM_KEY_MAX_LENGTH} characters.`,
  )
  .max(
    CLAIM_KEY_MAX_LENGTH,
    `claimKey must contain ${CLAIM_KEY_MIN_LENGTH} to ${CLAIM_KEY_MAX_LENGTH} characters.`,
  )
  .regex(
    CLAIM_KEY_PATTERN,
    `claimKey must match ^[a-z][a-z0-9_.-]{${CLAIM_KEY_MIN_LENGTH - 1},${CLAIM_KEY_MAX_LENGTH - 1}}$ (lowercase letters, digits, "_", "." or "-").`,
  );

const notesSchema = z
  .string()
  .trim()
  .max(CLAIM_NOTES_MAX_LENGTH, `Notes must contain at most ${CLAIM_NOTES_MAX_LENGTH} characters.`)
  .nullable()
  .optional();

const createClaimSchema = z
  .looseObject({
    subject: subjectSchema,
    claimKey: claimKeySchema,
    value: z.unknown(),
    confidence: z.enum(CLAIM_CONFIDENCES).optional(),
    notes: notesSchema,
    evidence: z
      .array(evidenceSchema)
      .max(
        CLAIM_EVIDENCE_MAX_PER_REQUEST,
        `At most ${CLAIM_EVIDENCE_MAX_PER_REQUEST} evidence items are allowed per request.`,
      )
      .optional(),
  })
  .superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (CREATE_ALLOWED_KEYS.has(key)) {
        continue;
      }
      if (POLYMORPHIC_SUBJECT_KEYS.has(key)) {
        addClaimIssue(
          ctx,
          [key.slice(0, 64)],
          "subject_field_not_allowed",
          `Field "${key.slice(0, 64)}" is not accepted; use subject.type and subject.revisionId.`,
        );
        continue;
      }
      if (CLAIM_SYSTEM_KEYS.has(key)) {
        addClaimIssue(
          ctx,
          [key],
          "immutable_field",
          `Field "${key.slice(0, 64)}" is managed by the server and cannot be set.`,
        );
        continue;
      }
      addClaimIssue(
        ctx,
        [key.slice(0, 64)],
        "unknown_field",
        `Unknown field "${key.slice(0, 64)}".`,
      );
    }

    if (!Object.hasOwn(value, "value") || value.value === undefined) {
      addClaimIssue(ctx, ["value"], "invalid_value", "value is required and must be a JSON value.");
    } else if (value.value === null) {
      addClaimIssue(ctx, ["value"], "invalid_value", "value must not be null.");
    } else {
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(value.value);
      } catch {
        serialized = undefined;
      }
      if (serialized === undefined) {
        addClaimIssue(ctx, ["value"], "invalid_value", "value must be JSON-serializable.");
      } else if (serialized.length > CLAIM_VALUE_MAX_JSON_CHARS) {
        addClaimIssue(
          ctx,
          ["value"],
          "value_too_large",
          `value must serialize to at most ${CLAIM_VALUE_MAX_JSON_CHARS} characters.`,
        );
      }
    }

    const confidence = value.confidence ?? CLAIM_DEFAULT_CONFIDENCE;
    if (confidence !== CLAIM_CREATE_ALLOWED_CONFIDENCE) {
      addClaimIssue(
        ctx,
        ["confidence"],
        CLAIM_CONFIDENCE_REVIEW_REQUIRED_CODE,
        `confidence "${confidence}" cannot be set when creating a claim; new claims are created as "${CLAIM_CREATE_ALLOWED_CONFIDENCE}" and confidence is assigned only through the administrative review process (T-203).`,
      );
    }
  })
  .transform((value): ClaimCreateInput => {
    const evidence = value.evidence ?? [];
    return {
      subject: value.subject,
      claimKey: value.claimKey,
      value: value.value,
      confidence: value.confidence ?? CLAIM_DEFAULT_CONFIDENCE,
      notes: typeof value.notes === "string" && value.notes.length > 0 ? value.notes : null,
      evidence,
    };
  });

const claimsListQuerySchema = z.object({
  confidence: z.enum(CLAIM_CONFIDENCE_FILTERS).optional(),
  subjectType: z.enum(CLAIM_SUBJECT_TYPE_FILTERS).optional(),
  page: z
    .string()
    .regex(POSITIVE_INT_PATTERN, `page must be an integer between 1 and ${CLAIMS_MAX_PAGE}.`)
    .transform((value) => Number(value))
    .pipe(
      z
        .number()
        .int()
        .min(1, `page must be an integer between 1 and ${CLAIMS_MAX_PAGE}.`)
        .max(CLAIMS_MAX_PAGE, `page must be an integer between 1 and ${CLAIMS_MAX_PAGE}.`),
    )
    .optional(),
  pageSize: z
    .string()
    .regex(
      POSITIVE_INT_PATTERN,
      `pageSize must be an integer between 1 and ${CLAIMS_MAX_PAGE_SIZE}.`,
    )
    .transform((value) => Number(value))
    .pipe(
      z
        .number()
        .int()
        .min(1, `pageSize must be an integer between 1 and ${CLAIMS_MAX_PAGE_SIZE}.`)
        .max(
          CLAIMS_MAX_PAGE_SIZE,
          `pageSize must be an integer between 1 and ${CLAIMS_MAX_PAGE_SIZE}.`,
        ),
    )
    .optional(),
});

function fallbackIssueCode(path: string): string {
  if (path === "") {
    return "invalid_body";
  }
  if (/^evidence\.\d+$/.test(path)) {
    return "invalid_evidence";
  }
  switch (path) {
    case "subject":
      return "invalid_subject";
    case "claimKey":
      return "invalid_claim_key";
    case "value":
      return "invalid_value";
    case "confidence":
      return "invalid_confidence";
    case "decision":
      return "invalid_decision";
    case "reason":
      return "review_reason_required";
    case "evidenceIds":
      return "invalid_evidence_ids";
    case "criteriaConfirmed":
    case "independenceConfirmed":
    case "noContradictionConfirmed":
    case "gameChangeConfirmed":
    case "clearNeedsReview":
      return "invalid_confirmation";
    case "notes":
      return "invalid_notes";
    case "evidence":
      return "invalid_evidence";
    case "subjectType":
      return "invalid_subject_type";
    case "page":
      return "invalid_page";
    case "pageSize":
      return "invalid_page_size";
    default:
      break;
  }
  const lastSegment = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1) : path;
  switch (lastSegment) {
    case "type":
      return "invalid_subject_type";
    case "revisionId":
      return "invalid_subject_revision_id";
    case "sourceId":
      return "invalid_source_id";
    case "snapshotId":
      return "invalid_snapshot_id";
    case "url":
      return "invalid_evidence_url";
    case "quote":
      return "invalid_quote";
    case "locator":
      return "invalid_locator";
    case "seenAt":
      return "invalid_seen_at";
    default:
      return "invalid_value";
  }
}

function mapZodIssues(error: z.ZodError): ClaimValidationIssue[] {
  const mapped: ClaimValidationIssue[] = [];
  const seen = new Set<string>();
  for (const issue of error.issues) {
    const path = issue.path.map(String).join(".");
    let code: string;
    if (issue.code === "custom") {
      const explicit = (issue.params as { claimCode?: unknown } | undefined)?.claimCode;
      code = typeof explicit === "string" ? explicit : fallbackIssueCode(path);
    } else {
      code = fallbackIssueCode(path);
    }
    const dedupeKey = `${path}|${code}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    mapped.push({ path, code, message: issue.message });
  }
  return mapped;
}

export function parseCreateClaimInput(raw: unknown): ClaimValidationResult<ClaimCreateInput> {
  if (!isPlainObject(raw)) {
    return {
      success: false,
      issues: [{ path: "", code: "invalid_body", message: "Request body must be a JSON object." }],
    };
  }
  const parsed = createClaimSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  return { success: true, data: parsed.data };
}

export function parseClaimEvidenceInput(raw: unknown): ClaimValidationResult<ClaimEvidenceInput> {
  if (!isPlainObject(raw)) {
    return {
      success: false,
      issues: [{ path: "", code: "invalid_body", message: "Request body must be a JSON object." }],
    };
  }
  const parsed = evidenceSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  return { success: true, data: parsed.data };
}

const reviewEvidenceIdSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (!UUID_PATTERN.test(value)) {
      addClaimIssue(ctx, [], "invalid_evidence_id", "Each evidenceIds entry must be a valid UUID.");
    }
  });

const reviewClaimSchema = z
  .looseObject({
    decision: z.enum(CLAIM_REVIEW_DECISIONS),
    confidence: z.enum(CLAIM_CONFIDENCES),
    reason: z.string(),
    value: z.unknown().optional(),
    evidenceIds: z
      .array(reviewEvidenceIdSchema)
      .max(
        CLAIM_REVIEW_EVIDENCE_MAX,
        `At most ${CLAIM_REVIEW_EVIDENCE_MAX} evidence ids are allowed per review.`,
      )
      .optional(),
    criteriaConfirmed: z.boolean().optional(),
    independenceConfirmed: z.boolean().optional(),
    noContradictionConfirmed: z.boolean().optional(),
    gameChangeConfirmed: z.boolean().optional(),
    clearNeedsReview: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (REVIEW_ALLOWED_KEYS.has(key)) {
        continue;
      }
      if (REVIEW_SYSTEM_KEYS.has(key)) {
        addClaimIssue(
          ctx,
          [key.slice(0, 64)],
          "immutable_field",
          `Field "${key.slice(0, 64)}" is managed by the server and cannot be set.`,
        );
        continue;
      }
      addClaimIssue(
        ctx,
        [key.slice(0, 64)],
        "unknown_field",
        `Unknown field "${key.slice(0, 64)}".`,
      );
    }

    const reason = value.reason.trim();
    if (reason.length === 0) {
      addClaimIssue(ctx, ["reason"], "review_reason_required", "A review reason is required.");
    } else if (reason.length < CLAIM_REVIEW_REASON_MIN_LENGTH) {
      addClaimIssue(
        ctx,
        ["reason"],
        "review_reason_required",
        `Review reason must contain at least ${CLAIM_REVIEW_REASON_MIN_LENGTH} characters.`,
      );
    } else if (reason.length > CLAIM_REVIEW_REASON_MAX_LENGTH) {
      addClaimIssue(
        ctx,
        ["reason"],
        "review_reason_too_long",
        `Review reason must contain at most ${CLAIM_REVIEW_REASON_MAX_LENGTH} characters.`,
      );
    }

    if (Object.hasOwn(value, "value")) {
      if (value.value === undefined || value.value === null) {
        addClaimIssue(ctx, ["value"], "invalid_value", "value must be a non-null JSON value.");
      } else {
        let serialized: string | undefined;
        try {
          serialized = JSON.stringify(value.value);
        } catch {
          serialized = undefined;
        }
        if (serialized === undefined) {
          addClaimIssue(ctx, ["value"], "invalid_value", "value must be JSON-serializable.");
        } else if (serialized.length > CLAIM_VALUE_MAX_JSON_CHARS) {
          addClaimIssue(
            ctx,
            ["value"],
            "value_too_large",
            `value must serialize to at most ${CLAIM_VALUE_MAX_JSON_CHARS} characters.`,
          );
        }
      }
    }

    const evidenceIds = value.evidenceIds ?? [];
    const seenIds = new Set<string>();
    for (const id of evidenceIds) {
      if (seenIds.has(id)) {
        addClaimIssue(
          ctx,
          ["evidenceIds"],
          "duplicate_evidence_id",
          "evidenceIds must not contain duplicates.",
        );
        break;
      }
      seenIds.add(id);
    }

    if (!checkClaimReviewDecision(value.decision, value.confidence).ok) {
      addClaimIssue(
        ctx,
        ["confidence"],
        "decision_confidence_mismatch",
        `Decision "${value.decision}" cannot assign confidence "${value.confidence}".`,
      );
    }

    const isConfirm = (CLAIM_REVIEW_CONFIRM_CONFIDENCES as readonly string[]).includes(
      value.confidence,
    );
    if (isConfirm) {
      if (evidenceIds.length === 0) {
        addClaimIssue(
          ctx,
          ["evidenceIds"],
          "review_evidence_required",
          "A confirming review requires explicit evidenceIds reviewed by the owner.",
        );
      }
      if (value.criteriaConfirmed !== true) {
        addClaimIssue(
          ctx,
          ["criteriaConfirmed"],
          "review_confirmation_required",
          "The owner must explicitly confirm that the selected evidence was reviewed and meets the criteria of the target confidence.",
        );
      }
    }
    if (value.confidence === "verified_multi") {
      if (value.independenceConfirmed !== true) {
        addClaimIssue(
          ctx,
          ["independenceConfirmed"],
          "independence_confirmation_required",
          "verified_multi requires explicit confirmation that the distinct sources are independent.",
        );
      }
      if (value.noContradictionConfirmed !== true) {
        addClaimIssue(
          ctx,
          ["noContradictionConfirmed"],
          "no_contradiction_confirmation_required",
          "verified_multi requires explicit confirmation that the sources do not contradict each other.",
        );
      }
    }
    if (value.confidence === "community" && value.noContradictionConfirmed !== true) {
      addClaimIssue(
        ctx,
        ["noContradictionConfirmed"],
        "no_contradiction_confirmation_required",
        "community requires explicit confirmation that there is no contradiction with S0-S1 sources.",
      );
    }
    if (value.confidence === "disputed" && evidenceIds.length < 2) {
      addClaimIssue(
        ctx,
        ["evidenceIds"],
        "review_evidence_required",
        "A disputed review requires at least two evidence rows from conflicting sources.",
      );
    }
    if (value.confidence === "outdated" && value.gameChangeConfirmed !== true) {
      addClaimIssue(
        ctx,
        ["gameChangeConfirmed"],
        "game_change_confirmation_required",
        "outdated requires explicit confirmation that the reason is a game or version change.",
      );
    }
  })
  .transform((value): ClaimReviewInput => ({
    decision: value.decision,
    confidence: value.confidence,
    reason: value.reason.trim(),
    hasValue: Object.hasOwn(value, "value"),
    value: value.value,
    evidenceIds: value.evidenceIds ?? [],
    criteriaConfirmed: value.criteriaConfirmed === true,
    independenceConfirmed: value.independenceConfirmed === true,
    noContradictionConfirmed: value.noContradictionConfirmed === true,
    gameChangeConfirmed: value.gameChangeConfirmed === true,
    clearNeedsReview: value.clearNeedsReview === true,
  }));

/** Parses and validates an owner review payload (never accepts reviewer ids). */
export function parseReviewClaimInput(raw: unknown): ClaimValidationResult<ClaimReviewInput> {
  if (!isPlainObject(raw)) {
    return {
      success: false,
      issues: [{ path: "", code: "invalid_body", message: "Request body must be a JSON object." }],
    };
  }
  const parsed = reviewClaimSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  return { success: true, data: parsed.data };
}

const claimHistoryQuerySchema = z.object({
  page: z
    .string()
    .regex(POSITIVE_INT_PATTERN, `page must be an integer between 1 and ${CLAIM_HISTORY_MAX_PAGE}.`)
    .transform((value) => Number(value))
    .pipe(
      z
        .number()
        .int()
        .min(1, `page must be an integer between 1 and ${CLAIM_HISTORY_MAX_PAGE}.`)
        .max(
          CLAIM_HISTORY_MAX_PAGE,
          `page must be an integer between 1 and ${CLAIM_HISTORY_MAX_PAGE}.`,
        ),
    )
    .optional(),
  pageSize: z
    .string()
    .regex(
      POSITIVE_INT_PATTERN,
      `pageSize must be an integer between 1 and ${CLAIM_HISTORY_MAX_PAGE_SIZE}.`,
    )
    .transform((value) => Number(value))
    .pipe(
      z
        .number()
        .int()
        .min(1, `pageSize must be an integer between 1 and ${CLAIM_HISTORY_MAX_PAGE_SIZE}.`)
        .max(
          CLAIM_HISTORY_MAX_PAGE_SIZE,
          `pageSize must be an integer between 1 and ${CLAIM_HISTORY_MAX_PAGE_SIZE}.`,
        ),
    )
    .optional(),
});

export function parseClaimHistoryQuery(
  raw: Record<string, unknown> | URLSearchParams,
): ClaimValidationResult<ClaimHistoryQuery> {
  const parsed = claimHistoryQuerySchema.safeParse(normalizeRawQuery(raw));
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  return {
    success: true,
    data: {
      page: parsed.data.page ?? 1,
      pageSize: parsed.data.pageSize ?? CLAIM_HISTORY_DEFAULT_PAGE_SIZE,
    },
  };
}

export function defaultClaimHistoryQuery(): ClaimHistoryQuery {
  return { page: 1, pageSize: CLAIM_HISTORY_DEFAULT_PAGE_SIZE };
}

function normalizeRawQuery(
  raw: Record<string, unknown> | URLSearchParams,
): Record<string, unknown> {
  let source: Record<string, unknown>;
  if (raw instanceof URLSearchParams) {
    const collected: Record<string, unknown> = {};
    for (const key of new Set(raw.keys())) {
      const value = raw.get(key);
      if (value !== null) {
        collected[key] = value;
      }
    }
    source = collected;
  } else {
    source = raw;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(source)) {
    const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        normalized[key] = trimmed;
      }
      continue;
    }
    if (value !== undefined && value !== null) {
      normalized[key] = value;
    }
  }
  return normalized;
}

export function parseClaimsListQuery(
  raw: Record<string, unknown> | URLSearchParams,
): ClaimValidationResult<ClaimsListQuery> {
  const parsed = claimsListQuerySchema.safeParse(normalizeRawQuery(raw));
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  const data = parsed.data;
  return {
    success: true,
    data: {
      confidence: (data.confidence ?? "all") as ClaimConfidence | "all",
      subjectType: (data.subjectType ?? "all") as ClaimSubjectTypeFilter,
      page: data.page ?? 1,
      pageSize: data.pageSize ?? CLAIMS_DEFAULT_PAGE_SIZE,
    },
  };
}

export function defaultClaimsListQuery(): ClaimsListQuery {
  return {
    confidence: "all",
    subjectType: "all",
    page: 1,
    pageSize: CLAIMS_DEFAULT_PAGE_SIZE,
  };
}

/** Whitelisted subject column for SQL; throws for unknown subject types. */
export function claimSubjectColumn(type: ClaimSubjectType): string {
  const column = CLAIM_SUBJECT_COLUMNS[type];
  if (!column) {
    throw new Error(`Unsupported claim subject type: ${String(type)}`);
  }
  return column;
}
