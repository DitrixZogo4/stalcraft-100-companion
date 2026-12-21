/**
 * T-204: claims import orchestration — Preview (dry-run) and Apply.
 *
 * Both modes re-parse and re-validate the uploaded file on the server. Records
 * are processed independently: an invalid or failing record never cancels the
 * processing of the other records, and there is no file-wide transaction.
 *
 * Apply is idempotent per owner account and idempotency key:
 *   - the key is bound to the SHA-256 digest of the format and file text;
 *   - a completed (or safely aborted) operation returns its stored report
 *     without touching the database again;
 *   - an `in_progress` operation (for example after a lost response or a
 *     process restart) is resumed under a PostgreSQL advisory lock: rows that
 *     were already recorded are reused and never imported twice;
 *   - the same key with a different digest is rejected as a conflict;
 *   - concurrent requests with the same key are serialized by the advisory
 *     lock, so only one of them performs the import.
 *
 * Every valid record is created through the existing claims write path
 * (`createClaimInTransaction`, wrapped by `createClaim` for non-import
 * callers): one transaction per record containing the claim, its evidence and
 * the operation row. The claim detail is read back before COMMIT, so a claim
 * that was committed can never be reported as failed. If COMMIT itself fails
 * (for example the acknowledgement is lost after PostgreSQL committed), the
 * durable operation journal (`claim_import_operation_rows` keyed by
 * `operation_id` + `row_number`) is consulted instead of assuming a rollback:
 * a recorded `success` row with its `claim_id` is recovered as success, a
 * reliably confirmed absence is treated as uncommitted, and an unreachable
 * database leaves the operation `in_progress` with a safe retryable
 * `operation_pending` error instead of persisting a report that could
 * contradict the database. The importer never writes to
 * `claims`/`claim_sources` directly, never promotes confidence above
 * `unconfirmed`, never calls `reviewClaim`, never touches sources and never
 * performs any network requests.
 */
import { createHash } from "node:crypto";
import type { DbClient, PgPoolClient } from "@stalcraft/db/client";
import { createClaimInTransaction } from "../claims/service.ts";
import type { ClaimCreateInput, ClaimErrorCode } from "../claims/types.ts";
import { MANUAL_OWNER_OBSERVATION_URL } from "../sources/types.ts";
import { parseClaimImportSource } from "./parse.ts";
import { checkClaimImportRecordReferences } from "./preflight.ts";
import {
  CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD,
  type ClaimImportApplyOptions,
  type ClaimImportFileErrorCode,
  type ClaimImportFileResult,
  type ClaimImportFormat,
  type ClaimImportIssue,
  type ClaimImportReport,
  type ClaimImportRowReport,
  type ClaimImportRowValidation,
} from "./types.ts";
import {
  isClaimImportIdempotencyKey,
  validateClaimImportDocument,
  validateClaimImportRecords,
} from "./validation.ts";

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

export const CLAIM_IMPORT_IDEMPOTENCY_CONFLICT_MESSAGE =
  "This idempotencyKey was already used for a different import file.";

export const CLAIM_IMPORT_OPERATION_PENDING_MESSAGE =
  "The import operation result is not confirmed yet. Retry with the same idempotencyKey.";

const INSERT_OPERATION_ROW_SQL = `
  insert into claim_import_operation_rows
    (operation_id, row_number, claim_key, status, claim_id, issues, created_at)
  values ($1, $2, $3, $4, $5, $6::jsonb, now())
`;

/** Safe English message for a domain error code (never a raw DB error). */
export function claimImportErrorMessage(error: ClaimErrorCode): string {
  return CLAIM_IMPORT_ERROR_MESSAGES[error] ?? "The record could not be imported.";
}

/**
 * Best-effort field path for a domain error returned by the claims write path
 * when the read-only preflight could not predict it (for example a concurrent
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

/**
 * Digest that binds an Apply idempotency key to the exact format and file
 * text. Two requests with the same key are the same operation only when their
 * digests match.
 */
export function claimImportRequestDigest(format: ClaimImportFormat, content: string): string {
  return createHash("sha256")
    .update(format, "utf8")
    .update("\n", "utf8")
    .update(content, "utf8")
    .digest("hex");
}

function conflictResult(): ClaimImportFileResult {
  return {
    ok: false,
    error: "idempotency_conflict",
    issues: [
      {
        path: "idempotencyKey",
        code: "idempotency_conflict",
        message: CLAIM_IMPORT_IDEMPOTENCY_CONFLICT_MESSAGE,
      },
    ],
  };
}

/**
 * Safe retryable result for an unconfirmed record COMMIT: the database could
 * not be reached to reconcile the durable journal, so the operation stays
 * `in_progress` and no final report is persisted or returned. A retry with
 * the same idempotency key and digest recovers the real outcome from the
 * journal without importing the record twice.
 */
function pendingResult(): ClaimImportFileResult {
  return {
    ok: false,
    error: "operation_pending",
    issues: [
      {
        path: "idempotencyKey",
        code: "operation_pending",
        message: CLAIM_IMPORT_OPERATION_PENDING_MESSAGE,
      },
    ],
  };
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

function successRow(
  validation: ClaimImportRowValidation,
  claimId: string | null,
): ClaimImportRowReport {
  return {
    rowNumber: validation.rowNumber,
    claimKey: validation.claimKey,
    status: "success",
    claimId,
    issues: [],
  };
}

function prepareImport(
  content: string,
  format: ClaimImportFormat,
):
  | { readonly ok: true; readonly validations: readonly ClaimImportRowValidation[] }
  | {
      readonly ok: false;
      readonly error: ClaimImportFileErrorCode;
      readonly issues: readonly ClaimImportIssue[];
    } {
  const parsed = parseClaimImportSource(content, format);
  if (!parsed.ok) {
    return parsed;
  }
  const documentResult = validateClaimImportDocument(parsed.value);
  if (!documentResult.ok) {
    return { ok: false, error: "invalid_file", issues: documentResult.issues };
  }
  return { ok: true, validations: validateClaimImportRecords(documentResult.document.records) };
}

/**
 * Preview / dry-run: parses, validates the document and every record, runs
 * read-only reference checks and returns the full report. Nothing is written
 * to the database and the claims write path is never called.
 */
export async function previewClaimsImport(
  client: DbClient,
  content: string,
  format: ClaimImportFormat,
): Promise<ClaimImportFileResult> {
  const prepared = prepareImport(content, format);
  if (!prepared.ok) {
    return prepared;
  }
  const rows: ClaimImportRowReport[] = [];
  let succeeded = 0;
  let failed = 0;
  let notProcessed = 0;
  let aborted = false;

  for (const validation of prepared.validations) {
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
      const referenceIssues = await checkClaimImportRecordReferences(client.pool, claim);
      if (referenceIssues.length > 0) {
        rows.push(failedRow(validation, referenceIssues));
        failed += 1;
        continue;
      }
      rows.push(successRow(validation, null));
      succeeded += 1;
    } catch {
      aborted = true;
      rows.push(internalFailureRow(validation));
      failed += 1;
    }
  }

  const report: ClaimImportReport = {
    mode: "preview",
    total: rows.length,
    succeeded,
    failed,
    notProcessed,
    aborted,
    rows,
  };
  return { ok: true, report };
}

type OperationReservation =
  | { readonly kind: "ready"; readonly operationId: string }
  | { readonly kind: "conflict" }
  | { readonly kind: "stored"; readonly report: ClaimImportReport };

interface OperationStateRow {
  readonly id: string;
  readonly request_digest: string;
  readonly status: string;
  readonly report: unknown;
}

interface StoredOperationRow {
  readonly row_number: number;
  readonly claim_key: string | null;
  readonly status: string;
  readonly claim_id: string | null;
  readonly issues: unknown;
}

function isStoredRowStatus(value: unknown): value is "success" | "failed" | "not_processed" {
  return value === "success" || value === "failed" || value === "not_processed";
}

function parseStoredIssues(value: unknown): ClaimImportIssue[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const issues: ClaimImportIssue[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.path === "string" &&
      typeof candidate.code === "string" &&
      typeof candidate.message === "string"
    ) {
      issues.push({ path: candidate.path, code: candidate.code, message: candidate.message });
    }
  }
  return issues;
}

/** Validates the stored JSON report before returning it to a retry. */
function parseStoredReport(value: unknown): ClaimImportReport | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.mode !== "apply" ||
    typeof candidate.total !== "number" ||
    typeof candidate.succeeded !== "number" ||
    typeof candidate.failed !== "number" ||
    typeof candidate.notProcessed !== "number" ||
    typeof candidate.aborted !== "boolean" ||
    !Array.isArray(candidate.rows)
  ) {
    return null;
  }
  const rows: ClaimImportRowReport[] = [];
  for (const item of candidate.rows) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return null;
    }
    const row = item as Record<string, unknown>;
    if (
      typeof row.rowNumber !== "number" ||
      !(row.claimKey === null || typeof row.claimKey === "string") ||
      !isStoredRowStatus(row.status) ||
      !(row.claimId === null || typeof row.claimId === "string") ||
      !Array.isArray(row.issues)
    ) {
      return null;
    }
    rows.push({
      rowNumber: row.rowNumber,
      claimKey: row.claimKey,
      status: row.status,
      claimId: row.claimId,
      issues: parseStoredIssues(row.issues),
    });
  }
  return {
    mode: "apply",
    total: candidate.total,
    succeeded: candidate.succeeded,
    failed: candidate.failed,
    notProcessed: candidate.notProcessed,
    aborted: candidate.aborted,
    rows,
  };
}

/**
 * Reserves the operation row for `(accountId, idempotencyKey)` in a short
 * transaction. Returns `ready` for a new or resumable operation, `conflict`
 * when the key was already used with a different digest, or `stored` when a
 * finished operation already has its report.
 */
async function reserveImportOperation(
  conn: PgPoolClient,
  accountId: string,
  idempotencyKey: string,
  digest: string,
  format: ClaimImportFormat,
): Promise<OperationReservation> {
  await conn.query("begin");
  try {
    const inserted = await conn.query<{ id: string }>(
      `insert into claim_import_operations
         (account_id, idempotency_key, request_digest, format, status, created_at, updated_at)
       values ($1, $2, $3, $4, 'in_progress', now(), now())
       on conflict (account_id, idempotency_key) do nothing
       returning id`,
      [accountId, idempotencyKey, digest, format],
    );
    const newId = inserted.rows[0]?.id;
    if (newId) {
      await conn.query("commit");
      return { kind: "ready", operationId: newId };
    }

    const existing = await conn.query<OperationStateRow>(
      `select id, request_digest, status, report
         from claim_import_operations
        where account_id = $1 and idempotency_key = $2
        for update`,
      [accountId, idempotencyKey],
    );
    const row = existing.rows[0];
    await conn.query("commit");
    if (!row) {
      throw new Error("Import operation reservation returned no row.");
    }
    if (row.request_digest !== digest) {
      return { kind: "conflict" };
    }
    if (row.status === "completed" || row.status === "aborted") {
      const report = parseStoredReport(row.report);
      if (!report) {
        throw new Error("Stored import operation report is invalid.");
      }
      return { kind: "stored", report };
    }
    return { kind: "ready", operationId: row.id };
  } catch (error) {
    await conn.query("rollback").catch(() => {});
    throw error;
  }
}

async function recordOperationRow(
  conn: PgPoolClient,
  operationId: string,
  row: ClaimImportRowReport,
): Promise<void> {
  await conn.query(
    `${INSERT_OPERATION_ROW_SQL}
     on conflict (operation_id, row_number) do nothing`,
    [operationId, row.rowNumber, row.claimKey, row.status, row.claimId, JSON.stringify(row.issues)],
  );
}

type RowReconciliation =
  | { readonly kind: "recorded"; readonly row: ClaimImportRowReport }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown" };

/**
 * Reads the durable journal row for one record (`operation_id` + `row_number`,
 * never `claim_key`) after an error in the record transaction. `absent` means
 * the query succeeded and proved that no journal row was committed; `unknown`
 * means the database could not be queried and the actual outcome is not known.
 */
async function reconcileOperationRow(
  conn: PgPoolClient,
  operationId: string,
  rowNumber: number,
): Promise<RowReconciliation> {
  try {
    const result = await conn.query<StoredOperationRow>(
      `select row_number, claim_key, status, claim_id, issues
         from claim_import_operation_rows
        where operation_id = $1 and row_number = $2`,
      [operationId, rowNumber],
    );
    const stored = result.rows[0];
    if (!stored) {
      return { kind: "absent" };
    }
    if (stored.status === "success" && typeof stored.claim_id === "string") {
      return {
        kind: "recorded",
        row: {
          rowNumber: stored.row_number,
          claimKey: stored.claim_key,
          status: "success",
          claimId: stored.claim_id,
          issues: [],
        },
      };
    }
    if (stored.status === "failed") {
      return {
        kind: "recorded",
        row: {
          rowNumber: stored.row_number,
          claimKey: stored.claim_key,
          status: "failed",
          claimId: null,
          issues: parseStoredIssues(stored.issues),
        },
      };
    }
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * Persists the final operation state. Failures are swallowed: every processed
 * row is already durably recorded in `claim_import_operation_rows`, so a retry
 * with the same key rebuilds the exact same report from those rows without
 * creating any claim twice.
 */
async function finalizeImportOperation(
  conn: PgPoolClient,
  operationId: string,
  status: "completed" | "aborted",
  report: ClaimImportReport,
): Promise<void> {
  try {
    await conn.query(
      `update claim_import_operations
          set status = $2, report = $3::jsonb, updated_at = now(), completed_at = now()
        where id = $1 and status = 'in_progress'`,
      [operationId, status, JSON.stringify(report)],
    );
  } catch {
    // See the function comment: rows are the source of truth for a retry.
  }
}

function buildReport(rows: readonly ClaimImportRowReport[], aborted: boolean): ClaimImportReport {
  let succeeded = 0;
  let failed = 0;
  let notProcessed = 0;
  for (const row of rows) {
    if (row.status === "success") {
      succeeded += 1;
    } else if (row.status === "failed") {
      failed += 1;
    } else {
      notProcessed += 1;
    }
  }
  return {
    mode: "apply",
    total: rows.length,
    succeeded,
    failed,
    notProcessed,
    aborted,
    rows: [...rows],
  };
}

/**
 * Safe report for an unexpected infrastructure error: rows already completed
 * keep their real status, the row being processed becomes `failed` with the
 * stable `internal` code and all remaining rows are `not_processed`.
 */
function buildAbortedReport(
  validations: readonly ClaimImportRowValidation[],
  processedRows: readonly ClaimImportRowReport[],
  failingIndex: number,
): ClaimImportReport {
  const rows: ClaimImportRowReport[] = [...processedRows];
  for (let index = processedRows.length; index < validations.length; index += 1) {
    const validation = validations[index]!;
    if (index === failingIndex) {
      rows.push(internalFailureRow(validation));
    } else {
      rows.push(notProcessedRow(validation));
    }
  }
  return buildReport(rows, true);
}

/**
 * Apply: re-parses and re-validates the file on the server, then imports each
 * valid record independently in its own transaction through the existing
 * claims write path. The operation is idempotent per owner account and key;
 * see the module comment for the protocol.
 */
export async function applyClaimsImport(
  client: DbClient,
  content: string,
  format: ClaimImportFormat,
  options: ClaimImportApplyOptions,
): Promise<ClaimImportFileResult> {
  if (!isClaimImportIdempotencyKey(options.idempotencyKey)) {
    return {
      ok: false,
      error: "invalid_file",
      issues: [
        {
          path: "idempotencyKey",
          code: "invalid_idempotency_key",
          message: "idempotencyKey must be a UUID string that identifies one apply operation.",
        },
      ],
    };
  }
  const prepared = prepareImport(content, format);
  if (!prepared.ok) {
    return prepared;
  }
  const validations = prepared.validations;
  const idempotencyKey = options.idempotencyKey.toLowerCase();
  const digest = claimImportRequestDigest(format, content);

  let conn: PgPoolClient;
  try {
    conn = await client.pool.connect();
  } catch {
    // The database is unreachable before any operation row exists: nothing
    // was written, report the first record as an internal failure and stop.
    return { ok: true, report: buildAbortedReport(validations, [], 0) };
  }
  let lockedOperationId: string | null = null;
  let operationId: string | null = null;
  let destroyConnection = false;
  const rows: ClaimImportRowReport[] = [];
  let failingIndex = 0;

  try {
    const reservation = await reserveImportOperation(
      conn,
      options.accountId,
      idempotencyKey,
      digest,
      format,
    );
    if (reservation.kind === "conflict") {
      return conflictResult();
    }
    if (reservation.kind === "stored") {
      return { ok: true, report: reservation.report };
    }
    operationId = reservation.operationId;

    // Session-level advisory lock on the dedicated connection: concurrent
    // requests with the same key wait here and then observe the finished
    // operation instead of running a second import. If this process dies, the
    // connection closes and PostgreSQL releases the lock automatically.
    await conn.query("select pg_advisory_lock(hashtextextended($1::text, 0))", [operationId]);
    lockedOperationId = operationId;

    // Re-read the operation under the lock: another request may have finished
    // it while this one was waiting.
    const currentResult = await conn.query<OperationStateRow>(
      `select id, request_digest, status, report
         from claim_import_operations
        where id = $1`,
      [operationId],
    );
    const current = currentResult.rows[0];
    if (!current) {
      throw new Error("Import operation disappeared.");
    }
    if (current.request_digest !== digest) {
      return conflictResult();
    }
    if (current.status === "completed" || current.status === "aborted") {
      const stored = parseStoredReport(current.report);
      if (!stored) {
        throw new Error("Stored import operation report is invalid.");
      }
      return { ok: true, report: stored };
    }

    // Resume support: rows already durably recorded for this operation are
    // reused as-is and never imported again.
    const recordedResult = await conn.query<StoredOperationRow>(
      `select row_number, claim_key, status, claim_id, issues
         from claim_import_operation_rows
        where operation_id = $1
        order by row_number`,
      [operationId],
    );
    const recorded = new Map<number, ClaimImportRowReport>();
    for (const storedRow of recordedResult.rows) {
      if (storedRow.status === "success" && typeof storedRow.claim_id === "string") {
        recorded.set(storedRow.row_number, {
          rowNumber: storedRow.row_number,
          claimKey: storedRow.claim_key,
          status: "success",
          claimId: storedRow.claim_id,
          issues: [],
        });
      } else if (storedRow.status === "failed") {
        recorded.set(storedRow.row_number, {
          rowNumber: storedRow.row_number,
          claimKey: storedRow.claim_key,
          status: "failed",
          claimId: null,
          issues: parseStoredIssues(storedRow.issues),
        });
      }
    }

    for (let index = 0; index < validations.length; index += 1) {
      const validation = validations[index]!;
      failingIndex = index;

      const existing = recorded.get(validation.rowNumber);
      if (existing) {
        rows.push(existing);
        continue;
      }

      const claim: ClaimCreateInput | null = validation.claim;
      if (claim === null) {
        const invalidRow = failedRow(validation, validation.issues);
        await recordOperationRow(conn, operationId, invalidRow);
        recorded.set(validation.rowNumber, invalidRow);
        rows.push(invalidRow);
        continue;
      }

      const referenceIssues = await checkClaimImportRecordReferences(conn, claim);
      if (referenceIssues.length > 0) {
        const unresolvedRow = failedRow(validation, referenceIssues);
        await recordOperationRow(conn, operationId, unresolvedRow);
        recorded.set(validation.rowNumber, unresolvedRow);
        rows.push(unresolvedRow);
        continue;
      }

      // One transaction per record: claim + evidence (through the shared
      // claims write path, read back before COMMIT) + the operation row commit
      // or roll back together.
      await conn.query("begin");
      let transactionOpen = true;
      try {
        const created = await createClaimInTransaction(conn, claim);
        if (!created.ok) {
          await conn.query("rollback");
          transactionOpen = false;
          const rejectedRow = failedRow(validation, [
            {
              path: claimImportErrorPath(created.error),
              code: created.error,
              message: claimImportErrorMessage(created.error),
            },
          ]);
          await recordOperationRow(conn, operationId, rejectedRow);
          recorded.set(validation.rowNumber, rejectedRow);
          rows.push(rejectedRow);
          continue;
        }
        const appliedRow = successRow(validation, created.claim.id);
        await conn.query(INSERT_OPERATION_ROW_SQL, [
          operationId,
          appliedRow.rowNumber,
          appliedRow.claimKey,
          appliedRow.status,
          appliedRow.claimId,
          JSON.stringify(appliedRow.issues),
        ]);
        await conn.query("commit");
        transactionOpen = false;
        recorded.set(validation.rowNumber, appliedRow);
        rows.push(appliedRow);
      } catch (error) {
        // An error around COMMIT does not prove that the transaction rolled
        // back: PostgreSQL may have committed and the acknowledgement may
        // have been lost. End the uncertain transaction first (ROLLBACK after
        // a committed transaction is a no-op), then treat the durable journal
        // row for (operation_id, row_number) as the source of truth.
        let transactionClosed = !transactionOpen;
        if (transactionOpen) {
          try {
            await conn.query("rollback");
            transactionClosed = true;
          } catch {
            transactionClosed = false;
          }
          transactionOpen = false;
        }
        if (!transactionClosed) {
          // The transaction state itself is unknown and the database cannot
          // be queried safely: keep the operation `in_progress` and let a
          // retry reconcile it from the journal.
          destroyConnection = true;
          return pendingResult();
        }
        const reconciliation = await reconcileOperationRow(conn, operationId, validation.rowNumber);
        if (reconciliation.kind === "recorded") {
          // The record (claim, evidence and journal row) is durably committed:
          // report it as its real outcome and continue with the next record.
          recorded.set(validation.rowNumber, reconciliation.row);
          rows.push(reconciliation.row);
          continue;
        }
        if (reconciliation.kind === "absent") {
          // The journal query succeeded and proved that nothing was committed
          // for this row: the usual aborted handling is safe and truthful.
          throw error;
        }
        // The database is unreachable for reconciliation: do not persist a
        // terminal `aborted` report with an invented failure.
        destroyConnection = true;
        return pendingResult();
      }
    }

    const report = buildReport(rows, false);
    await finalizeImportOperation(conn, operationId, "completed", report);
    return { ok: true, report };
  } catch {
    const abortedReport = buildAbortedReport(validations, rows, failingIndex);
    if (operationId !== null) {
      await finalizeImportOperation(conn, operationId, "aborted", abortedReport);
    }
    return { ok: true, report: abortedReport };
  } finally {
    if (lockedOperationId !== null) {
      await conn
        .query("select pg_advisory_unlock(hashtextextended($1::text, 0))", [lockedOperationId])
        .catch(() => {});
    }
    // A connection whose COMMIT outcome could not be reconciled may still be
    // broken: destroy it instead of returning it to the pool.
    conn.release(destroyConnection ? true : undefined);
  }
}
