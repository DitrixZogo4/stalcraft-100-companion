/**
 * T-204: claims import orchestration — Preview (dry-run) and Apply.
 *
 * Both modes re-parse and re-validate the uploaded file on the server. Records
 * are processed independently: an invalid or failing record never cancels the
 * processing of the other records, and there is no file-wide transaction.
 *
 * Apply creates every valid record through the existing `createClaim` service
 * (one transaction per record, all existing checks and DB constraints stay in
 * force). The importer never writes to `claims`/`claim_sources` directly,
 * never promotes confidence above `unconfirmed`, never calls `reviewClaim`,
 * never touches sources and never performs any network requests.
 */
import type { DbClient } from "@stalcraft/db/client";
import { createClaim } from "../claims/service.ts";
import type { ClaimCreateInput, ClaimErrorCode } from "../claims/types.ts";
import { MANUAL_OWNER_OBSERVATION_URL } from "../sources/types.ts";
import { parseClaimImportSource } from "./parse.ts";
import { checkClaimImportRecordReferences } from "./preflight.ts";
import {
  CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD,
  type ClaimImportFileResult,
  type ClaimImportFormat,
  type ClaimImportIssue,
  type ClaimImportMode,
  type ClaimImportReport,
  type ClaimImportRowReport,
  type ClaimImportRowValidation,
} from "./types.ts";
import { validateClaimImportDocument, validateClaimImportRecords } from "./validation.ts";

/** Safe, stable messages for domain errors surfaced per import record. */
const CLAIM_IMPORT_ERROR_MESSAGES: Readonly<Record<ClaimErrorCode, string>> = {
  not_found: "Claim was not found.",
  source_not_found: "Source does not exist.",
  snapshot_not_found: "Snapshot does not exist.",
  snapshot_source_mismatch: "Snapshot belongs to a different source.",
  subject_not_found: "Subject revision does not exist.",
  manual_source_url_mismatch: `Manual owner observation evidence URL must be exactly ${MANUAL_OWNER_OBSERVATION_URL}.`,
  manual_url_requires_manual_source:
    "Manual observation URL is only allowed for the manual_owner_observation source.",
  manual_observation_description_required:
    "Manual owner observation evidence requires a non-empty quote or locator.",
  confidence_requires_evidence: "Confidence above unconfirmed requires at least one evidence item.",
  manual_only_confidence: "Manual owner observation evidence cannot support this confidence.",
  confidence_review_required: 'New claims can only be imported with confidence "unconfirmed".',
  evidence_limit_exceeded: `At most ${CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD} evidence items are allowed per imported record.`,
  evidence_not_found: "Evidence was not found.",
  confidence_policy_failed: "Confidence policy check failed.",
  decision_confidence_mismatch: "Review decision does not match the target confidence.",
  reviewer_not_found: "Reviewer account was not found.",
};

const INTERNAL_RECORD_MESSAGE = "The record could not be processed because of an internal error.";

/** Safe English message for a domain error code (never a raw DB error). */
export function claimImportErrorMessage(error: ClaimErrorCode): string {
  return CLAIM_IMPORT_ERROR_MESSAGES[error] ?? "The record could not be imported.";
}

/**
 * Best-effort field path for a domain error returned by `createClaim` when
 * the read-only preflight could not predict it (for example a concurrent
 * change between preflight and insert).
 */
export function claimImportErrorPath(error: ClaimErrorCode): string {
  switch (error) {
    case "subject_not_found":
      return "subject.revisionId";
    case "confidence_review_required":
    case "confidence_requires_evidence":
    case "manual_only_confidence":
      return "confidence";
    case "source_not_found":
    case "snapshot_not_found":
    case "snapshot_source_mismatch":
    case "manual_source_url_mismatch":
    case "manual_url_requires_manual_source":
    case "manual_observation_description_required":
    case "evidence_limit_exceeded":
      return "evidence";
    default:
      return "";
  }
}

function internalFailureRow(validation: ClaimImportRowValidation): ClaimImportRowReport {
  return {
    rowNumber: validation.rowNumber,
    claimKey: validation.claimKey,
    status: "failed",
    claimId: null,
    issues: [{ path: "", code: "internal", message: INTERNAL_RECORD_MESSAGE }],
  };
}

function notProcessedRow(validation: ClaimImportRowValidation): ClaimImportRowReport {
  return {
    rowNumber: validation.rowNumber,
    claimKey: validation.claimKey,
    status: "not_processed",
    claimId: null,
    issues: [],
  };
}

function failedRow(
  validation: ClaimImportRowValidation,
  issues: readonly ClaimImportIssue[],
): ClaimImportRowReport {
  return {
    rowNumber: validation.rowNumber,
    claimKey: validation.claimKey,
    status: "failed",
    claimId: null,
    issues,
  };
}

/**
 * Shared Preview/Apply pipeline. Preview only reads from the database
 * (reference checks) and never calls `createClaim`; Apply calls `createClaim`
 * once per valid record. An unexpected infrastructure error stops further
 * processing safely: the failing row is `failed` with the stable `internal`
 * code (no stack trace, no raw DB error, no secrets) and all remaining rows
 * are reported as `not_processed`.
 */
async function runClaimsImport(
  client: DbClient,
  content: string,
  format: ClaimImportFormat,
  mode: ClaimImportMode,
): Promise<ClaimImportFileResult> {
  const parsed = parseClaimImportSource(content, format);
  if (!parsed.ok) {
    return parsed;
  }
  const documentResult = validateClaimImportDocument(parsed.value);
  if (!documentResult.ok) {
    return { ok: false, error: "invalid_file", issues: documentResult.issues };
  }
  const validations = validateClaimImportRecords(documentResult.document.records);

  const rows: ClaimImportRowReport[] = [];
  let succeeded = 0;
  let failed = 0;
  let notProcessed = 0;
  let aborted = false;

  for (const validation of validations) {
    if (aborted) {
      rows.push(notProcessedRow(validation));
      notProcessed += 1;
      continue;
    }
    const claim: ClaimCreateInput | null = validation.claim;
    if (claim === null) {
      rows.push(failedRow(validation, validation.issues));
      failed += 1;
      continue;
    }
    try {
      const referenceIssues = await checkClaimImportRecordReferences(client, claim);
      if (referenceIssues.length > 0) {
        rows.push(failedRow(validation, referenceIssues));
        failed += 1;
        continue;
      }
      if (mode === "preview") {
        rows.push({
          rowNumber: validation.rowNumber,
          claimKey: validation.claimKey,
          status: "success",
          claimId: null,
          issues: [],
        });
        succeeded += 1;
        continue;
      }
      const result = await createClaim(client, claim);
      if (result.ok) {
        rows.push({
          rowNumber: validation.rowNumber,
          claimKey: validation.claimKey,
          status: "success",
          claimId: result.claim.id,
          issues: [],
        });
        succeeded += 1;
      } else {
        rows.push(
          failedRow(validation, [
            {
              path: claimImportErrorPath(result.error),
              code: result.error,
              message: claimImportErrorMessage(result.error),
            },
          ]),
        );
        failed += 1;
      }
    } catch {
      aborted = true;
      rows.push(internalFailureRow(validation));
      failed += 1;
    }
  }

  const report: ClaimImportReport = {
    mode,
    total: rows.length,
    succeeded,
    failed,
    notProcessed,
    aborted,
    rows,
  };
  return { ok: true, report };
}

/**
 * Preview / dry-run: parses, validates the document and every record, runs
 * read-only reference checks and returns the full report. Nothing is written
 * to the database and `createClaim` is never called.
 */
export async function previewClaimsImport(
  client: DbClient,
  content: string,
  format: ClaimImportFormat,
): Promise<ClaimImportFileResult> {
  return runClaimsImport(client, content, format, "preview");
}

/**
 * Apply: re-parses and re-validates the file on the server, then imports each
 * valid record independently through `createClaim` (one transaction per
 * record). Imported claims are always created as `unconfirmed`.
 */
export async function applyClaimsImport(
  client: DbClient,
  content: string,
  format: ClaimImportFormat,
): Promise<ClaimImportFileResult> {
  return runClaimsImport(client, content, format, "apply");
}
