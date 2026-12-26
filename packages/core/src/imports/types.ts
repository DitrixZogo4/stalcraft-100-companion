/**
 * T-204: versioned JSON/YAML claims importer — shared constants and types.
 *
 * The importer is split into independent stages:
 *   - `parse.ts`      — strict JSON / safe YAML text parsing (no schema logic);
 *   - `validation.ts` — document/record validation reusing the claims rules;
 *   - `preflight.ts`  — read-only database reference checks;
 *   - `service.ts`    — preview/apply orchestration using `createClaim`.
 *
 * Importer limits are explicit constants covered by tests and documented in
 * `docs/IMPORTS.md`.
 */
import type { ClaimCreateInput } from "../claims/types.ts";

/** Supported file formats (the file text is always processed in memory). */
export const CLAIM_IMPORT_FORMATS = ["json", "yaml"] as const;
export type ClaimImportFormat = (typeof CLAIM_IMPORT_FORMATS)[number];

export const CLAIM_IMPORT_SCHEMA_VERSION = 1;
export const CLAIM_IMPORT_KIND = "claims";

/** Import file size limit in bytes (256 KiB of UTF-8 text). */
export const CLAIM_IMPORT_MAX_FILE_BYTES = 256 * 1024;

/** Maximum number of records in one import file. */
export const CLAIM_IMPORT_MAX_RECORDS = 500;

/** Maximum number of evidence items per imported record. */
export const CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD = 20;

/**
 * Maximum number of YAML alias expansions in one document. Protects against
 * "billion laughs" style resource exhaustion; enforced when converting the
 * YAML document to plain JavaScript values.
 */
export const CLAIM_IMPORT_MAX_YAML_ALIASES = 50;

/** Maximum number of file-level issues reported for one parse. */
export const CLAIM_IMPORT_MAX_FILE_ISSUES = 10;

/** Top-level keys accepted in an import document. */
export const CLAIM_IMPORT_ROOT_KEYS = ["schemaVersion", "kind", "records"] as const;

/** Record keys accepted in one import record. */
export const CLAIM_IMPORT_RECORD_KEYS = [
  "claimKey",
  "subject",
  "value",
  "confidence",
  "notes",
  "evidence",
] as const;

/** Stable issue: field path relative to the record (or file root) + code. */
export interface ClaimImportIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/**
 * File-level failure codes: `file_too_large` maps to HTTP 413,
 * `idempotency_conflict` to 409 and `operation_pending` to a retryable 503
 * (the outcome of a record COMMIT could not be confirmed yet; the operation
 * stays `in_progress` and a retry with the same key reconciles it from the
 * durable operation journal).
 */
export type ClaimImportFileErrorCode =
  "invalid_file" | "file_too_large" | "idempotency_conflict" | "operation_pending";

/** Validated import document (records are validated independently later). */
export interface ClaimImportDocument {
  readonly schemaVersion: typeof CLAIM_IMPORT_SCHEMA_VERSION;
  readonly kind: typeof CLAIM_IMPORT_KIND;
  readonly records: readonly unknown[];
}

/** Request wrapper accepted by the preview API endpoint. */
export interface ClaimImportRequest {
  readonly format: ClaimImportFormat;
  readonly content: string;
}

/** Request wrapper accepted by the apply API endpoint (with idempotency key). */
export interface ClaimImportApplyRequest extends ClaimImportRequest {
  readonly idempotencyKey: string;
}

/**
 * Server-side idempotency options for one Apply intent. The key is scoped to
 * the owner account and bound to the SHA-256 digest of `format` + file text.
 */
export interface ClaimImportApplyOptions {
  readonly accountId: string;
  readonly idempotencyKey: string;
}

/** Result of validating one record; `claim` is set only when `issues` is empty. */
export interface ClaimImportRowValidation {
  readonly rowNumber: number;
  readonly claimKey: string | null;
  readonly claim: ClaimCreateInput | null;
  readonly issues: readonly ClaimImportIssue[];
}

export type ClaimImportRowStatus = "success" | "failed" | "not_processed";

export type ClaimImportMode = "preview" | "apply";

/** Row-level import report entry. */
export interface ClaimImportRowReport {
  readonly rowNumber: number;
  readonly claimKey: string | null;
  readonly status: ClaimImportRowStatus;
  /** Created claim id for a successfully applied record; `null` otherwise. */
  readonly claimId: string | null;
  readonly issues: readonly ClaimImportIssue[];
}

/**
 * Typed import report. `total = succeeded + failed + notProcessed` always
 * holds; `aborted` is true when processing stopped early after an unexpected
 * infrastructure error and the remaining rows are `not_processed`.
 */
export interface ClaimImportReport {
  readonly mode: ClaimImportMode;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly notProcessed: number;
  readonly aborted: boolean;
  readonly rows: readonly ClaimImportRowReport[];
}

export type ClaimImportFileResult =
  | { readonly ok: true; readonly report: ClaimImportReport }
  | {
      readonly ok: false;
      readonly error: ClaimImportFileErrorCode;
      readonly issues: readonly ClaimImportIssue[];
    };

export type ClaimImportParseResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error: ClaimImportFileErrorCode;
      readonly issues: readonly ClaimImportIssue[];
    };

export type ClaimImportDocumentResult =
  | { readonly ok: true; readonly document: ClaimImportDocument }
  | { readonly ok: false; readonly issues: readonly ClaimImportIssue[] };

export type ClaimImportValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly ClaimImportIssue[] };
