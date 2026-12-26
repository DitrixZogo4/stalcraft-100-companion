/**
 * T-204: pure validation stage of the claims importer.
 *
 * Document structure is validated once (file-level errors), then every record
 * is validated independently by reusing the existing claims creation rules
 * (`parseCreateClaimInput`), so imported claims obey exactly the same
 * `claimKey`, `subject`, `value`, `notes`, `confidence` and `evidence` rules
 * as claims created through the owner API. No database access happens here.
 */
import { CLAIM_KEY_MAX_LENGTH, CLAIM_SUBJECT_TYPES } from "../claims/types.ts";
import { parseCreateClaimInput } from "../claims/validation.ts";
import {
  CLAIM_IMPORT_FORMATS,
  CLAIM_IMPORT_KIND,
  CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD,
  CLAIM_IMPORT_MAX_RECORDS,
  CLAIM_IMPORT_RECORD_KEYS,
  CLAIM_IMPORT_ROOT_KEYS,
  CLAIM_IMPORT_SCHEMA_VERSION,
  type ClaimImportApplyRequest,
  type ClaimImportDocumentResult,
  type ClaimImportFormat,
  type ClaimImportIssue,
  type ClaimImportRequest,
  type ClaimImportRowValidation,
  type ClaimImportValidationResult,
} from "./types.ts";

/**
 * Server-managed fields (claims and review audit fields) that must never be
 * accepted from an import file. They are rejected with `immutable_field`
 * instead of being silently ignored.
 */
const IMPORT_SYSTEM_KEYS: ReadonlySet<string> = new Set([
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

const ROOT_KEY_SET: ReadonlySet<string> = new Set(CLAIM_IMPORT_ROOT_KEYS);
const RECORD_KEY_SET: ReadonlySet<string> = new Set(CLAIM_IMPORT_RECORD_KEYS);
const FORMAT_SET: ReadonlySet<string> = new Set(CLAIM_IMPORT_FORMATS);

/** Legacy polymorphic subject columns; records must use `subject` instead. */
const POLYMORPHIC_SUBJECT_KEYS: ReadonlySet<string> = new Set<string>(
  CLAIM_SUBJECT_TYPES.flatMap((type) => [
    type,
    type.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()),
  ]),
);

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Bounds a user-supplied field name before echoing it in a safe message. */
function safeFieldName(key: string): string {
  return key.replace(CONTROL_CHARS, "?").slice(0, 64);
}

/**
 * Converts the dotted Zod issue path (`evidence.0.sourceId`) into the import
 * report path format (`evidence[0].sourceId`).
 */
export function normalizeImportIssuePath(path: string): string {
  return path.replace(/\.(\d+)(?=\.|$)/g, "[$1]");
}

function dedupeIssues(issues: readonly ClaimImportIssue[]): ClaimImportIssue[] {
  const seen = new Set<string>();
  const result: ClaimImportIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.path}|${issue.code}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(issue);
  }
  return result;
}

/**
 * True when a value contains only JSON-compatible data (finite numbers, plain
 * objects/arrays, strings, booleans, null). YAML `.inf`/`.nan`, timestamps
 * resolved to objects, functions, bigints and cyclic alias structures are
 * rejected so `value` can never silently turn into `null` in `jsonb`.
 */
export function isJsonSafeImportValue(value: unknown, depth = 0): boolean {
  if (depth > 64) {
    return false;
  }
  if (value === null) {
    return true;
  }
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") {
    return true;
  }
  if (kind === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every((item) => isJsonSafeImportValue(item, depth + 1));
  }
  if (kind === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    return Object.values(value as Record<string, unknown>).every((item) =>
      isJsonSafeImportValue(item, depth + 1),
    );
  }
  return false;
}

function classifyDisallowedKey(
  key: string,
  issues: ClaimImportIssue[],
  options: { readonly allowPolymorphicSubjectHint?: boolean } = {},
): void {
  const safeKey = safeFieldName(key);
  if (options.allowPolymorphicSubjectHint === true && POLYMORPHIC_SUBJECT_KEYS.has(key)) {
    issues.push({
      path: safeKey,
      code: "subject_field_not_allowed",
      message: `Field "${safeKey}" is not accepted; use subject.type and subject.revisionId.`,
    });
    return;
  }
  if (IMPORT_SYSTEM_KEYS.has(key)) {
    issues.push({
      path: safeKey,
      code: "immutable_field",
      message: `Field "${safeKey}" is managed by the server and cannot be set.`,
    });
    return;
  }
  issues.push({
    path: safeKey,
    code: "unknown_field",
    message: `Unknown field "${safeKey}".`,
  });
}

/**
 * Validates the root of an import document: object root, allowed keys only,
 * `schemaVersion = 1`, `kind = "claims"` and a bounded `records` array.
 */
export function validateClaimImportDocument(value: unknown): ClaimImportDocumentResult {
  if (!isPlainObject(value)) {
    return {
      ok: false,
      issues: [
        {
          path: "",
          code: "invalid_file",
          message: "The import file root must be an object with schemaVersion, kind and records.",
        },
      ],
    };
  }

  const issues: ClaimImportIssue[] = [];
  for (const key of Object.keys(value)) {
    if (!ROOT_KEY_SET.has(key)) {
      classifyDisallowedKey(key, issues);
    }
  }

  if (value.schemaVersion === undefined) {
    issues.push({
      path: "schemaVersion",
      code: "unsupported_schema_version",
      message: `schemaVersion is required and must be ${CLAIM_IMPORT_SCHEMA_VERSION}.`,
    });
  } else if (value.schemaVersion !== CLAIM_IMPORT_SCHEMA_VERSION) {
    issues.push({
      path: "schemaVersion",
      code: "unsupported_schema_version",
      message: `Unsupported schemaVersion; only version ${CLAIM_IMPORT_SCHEMA_VERSION} is supported.`,
    });
  }

  if (value.kind === undefined) {
    issues.push({
      path: "kind",
      code: "invalid_kind",
      message: `kind is required and must be "${CLAIM_IMPORT_KIND}".`,
    });
  } else if (value.kind !== CLAIM_IMPORT_KIND) {
    issues.push({
      path: "kind",
      code: "invalid_kind",
      message: `kind must be "${CLAIM_IMPORT_KIND}".`,
    });
  }

  const records = value.records;
  if (!Array.isArray(records)) {
    issues.push({
      path: "records",
      code: "invalid_file",
      message: "records must be an array of import records.",
    });
  } else if (records.length > CLAIM_IMPORT_MAX_RECORDS) {
    issues.push({
      path: "records",
      code: "too_many_records",
      message: `At most ${CLAIM_IMPORT_MAX_RECORDS} records are allowed per import file.`,
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues: dedupeIssues(issues) };
  }

  return {
    ok: true,
    document: {
      schemaVersion: CLAIM_IMPORT_SCHEMA_VERSION,
      kind: CLAIM_IMPORT_KIND,
      records: records as readonly unknown[],
    },
  };
}

function claimKeyForReport(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const cleaned = raw.replace(CONTROL_CHARS, "").trim().slice(0, CLAIM_KEY_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Validates one import record. Importer-specific rules layered on top of the
 * existing claim creation validation:
 *   - `evidence` is required and must contain 1..20 items;
 *   - `confidence` is optional and may only be `unconfirmed` (or omitted,
 *     which defaults to `unconfirmed`); any other value is rejected by the
 *     shared claims validation with `confidence_review_required`;
 *   - `value` must contain only JSON-compatible data;
 *   - server/system fields are rejected with `immutable_field`.
 */
export function validateClaimImportRecord(
  raw: unknown,
  rowNumber: number,
): ClaimImportRowValidation {
  if (!isPlainObject(raw)) {
    return {
      rowNumber,
      claimKey: null,
      claim: null,
      issues: [{ path: "", code: "invalid_record", message: "Import record must be an object." }],
    };
  }

  const issues: ClaimImportIssue[] = [];
  const reportedRootPaths = new Set<string>();
  for (const key of Object.keys(raw)) {
    if (RECORD_KEY_SET.has(key)) {
      continue;
    }
    reportedRootPaths.add(key);
    classifyDisallowedKey(key, issues, { allowPolymorphicSubjectHint: true });
  }

  const rawEvidence = raw.evidence;
  let evidenceTooMany = false;
  if (rawEvidence === undefined || (Array.isArray(rawEvidence) && rawEvidence.length === 0)) {
    issues.push({
      path: "evidence",
      code: "evidence_required",
      message: "At least one evidence item is required for each imported claim.",
    });
  } else if (
    Array.isArray(rawEvidence) &&
    rawEvidence.length > CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD
  ) {
    evidenceTooMany = true;
    issues.push({
      path: "evidence",
      code: "evidence_limit_exceeded",
      message: `At most ${CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD} evidence items are allowed per imported record.`,
    });
  }

  if (Object.hasOwn(raw, "value") && !isJsonSafeImportValue(raw.value)) {
    issues.push({
      path: "value",
      code: "invalid_value",
      message: "value must contain only JSON-compatible values.",
    });
  }

  const parsed = parseCreateClaimInput(raw);
  if (!parsed.success) {
    for (const issue of parsed.issues) {
      const path = normalizeImportIssuePath(issue.path);
      const rootKey = issue.path.split(".")[0] ?? "";
      // Unknown/system root fields were already classified by the importer.
      if (reportedRootPaths.has(rootKey) && path === rootKey) {
        continue;
      }
      // Replace the generic evidence array-size error with the stable code.
      if (evidenceTooMany && path === "evidence" && issue.code === "invalid_evidence") {
        continue;
      }
      issues.push({ path, code: issue.code, message: issue.message });
    }
  }

  const deduped = dedupeIssues(issues);
  if (deduped.length > 0 || !parsed.success) {
    return {
      rowNumber,
      claimKey: claimKeyForReport(raw.claimKey),
      claim: null,
      issues:
        deduped.length > 0
          ? deduped
          : [{ path: "", code: "invalid_record", message: "Import record is invalid." }],
    };
  }

  return {
    rowNumber,
    claimKey: parsed.data.claimKey,
    claim: parsed.data,
    issues: [],
  };
}

/** Validates every record independently; order defines the 1-based rowNumber. */
export function validateClaimImportRecords(
  rawRecords: readonly unknown[],
): readonly ClaimImportRowValidation[] {
  return rawRecords.map((raw, index) => validateClaimImportRecord(raw, index + 1));
}

const IDEMPOTENCY_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True for a canonical UUID string usable as an Apply idempotency key. The
 * client generates one random UUID per Apply intent; the server scopes it to
 * the owner account and binds it to the request digest.
 */
export function isClaimImportIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY_PATTERN.test(value);
}

function parseRequestWrapper(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
): { issues: ClaimImportIssue[]; format: ClaimImportFormat; content: string } {
  if (!isPlainObject(raw)) {
    return {
      issues: [{ path: "", code: "invalid_body", message: "Request body must be a JSON object." }],
      format: "json",
      content: "",
    };
  }
  const issues: ClaimImportIssue[] = [];
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      issues.push({
        path: safeFieldName(key),
        code: "unknown_field",
        message: `Unknown field "${safeFieldName(key)}".`,
      });
    }
  }
  const format = raw.format;
  if (typeof format !== "string" || !FORMAT_SET.has(format)) {
    issues.push({
      path: "format",
      code: "invalid_format",
      message: 'format must be "json" or "yaml".',
    });
  }
  const content = raw.content;
  if (typeof content !== "string") {
    issues.push({
      path: "content",
      code: "invalid_content",
      message: "content must be a string containing the import file text.",
    });
  }
  return {
    issues,
    format: typeof format === "string" ? (format as ClaimImportFormat) : "json",
    content: typeof content === "string" ? content : "",
  };
}

/**
 * Validates the JSON request wrapper `{ format, content }` of the preview
 * endpoint. Unknown wrapper fields are rejected instead of ignored.
 */
export function parseClaimImportRequestInput(
  raw: unknown,
): ClaimImportValidationResult<ClaimImportRequest> {
  const parsed = parseRequestWrapper(raw, new Set(["format", "content"]));
  if (parsed.issues.length > 0) {
    return { success: false, issues: dedupeIssues(parsed.issues) };
  }
  return { success: true, data: { format: parsed.format, content: parsed.content } };
}

/**
 * Validates the JSON request wrapper `{ format, content, idempotencyKey }` of
 * the apply endpoint. `idempotencyKey` must be a UUID string; it is normalized
 * to lowercase before use.
 */
export function parseClaimImportApplyRequestInput(
  raw: unknown,
): ClaimImportValidationResult<ClaimImportApplyRequest> {
  const parsed = parseRequestWrapper(raw, new Set(["format", "content", "idempotencyKey"]));
  const issues = [...parsed.issues];
  const idempotencyKey = isPlainObject(raw) ? raw.idempotencyKey : undefined;
  if (!isClaimImportIdempotencyKey(idempotencyKey)) {
    issues.push({
      path: "idempotencyKey",
      code: "invalid_idempotency_key",
      message: "idempotencyKey must be a UUID string that identifies one apply operation.",
    });
  }
  if (issues.length > 0) {
    return { success: false, issues: dedupeIssues(issues) };
  }
  return {
    success: true,
    data: {
      format: parsed.format,
      content: parsed.content,
      idempotencyKey: (idempotencyKey as string).toLowerCase(),
    },
  };
}

/** Type guard used by the web layer to narrow validated request data. */
export function isClaimImportFormat(value: unknown): value is ClaimImportFormat {
  return typeof value === "string" && FORMAT_SET.has(value);
}
