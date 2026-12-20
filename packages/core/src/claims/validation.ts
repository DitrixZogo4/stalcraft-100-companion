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
  CLAIM_KEY_MAX_LENGTH,
  CLAIM_KEY_MIN_LENGTH,
  CLAIM_MANUAL_FORBIDDEN_CONFIDENCES,
  CLAIM_NOTES_MAX_LENGTH,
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
