import type { DbClient } from "@stalcraft/db/client";
import { EXBO_ITEM_SOURCE_CODE } from "./exbo-import.ts";

export type ItemImportRunStatus = "queued" | "running" | "succeeded" | "failed";
export type ItemImportApplyStatus = "queued" | "running" | "succeeded" | "failed";

export interface ItemImportApplyRecord {
  readonly status: ItemImportApplyStatus;
  readonly queueJobId: string;
  readonly attempts: number;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly itemsCreated: number;
  readonly revisionsCreated: number;
  readonly itemsUnchanged: number;
  readonly iconsStored: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface ItemImportRunRecord {
  readonly id: string;
  readonly sourceId: string;
  readonly queueJobId: string | null;
  readonly status: ItemImportRunStatus;
  readonly preview: Record<string, unknown> | null;
  readonly application: ItemImportApplyRecord | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly attempts: number;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export class ItemImportRunError extends Error {
  readonly code: "source_unavailable" | "run_not_found" | "invalid_transition";

  constructor(code: ItemImportRunError["code"], message: string) {
    super(message);
    this.name = "ItemImportRunError";
    this.code = code;
  }
}

interface ItemImportRunRow {
  readonly id: string;
  readonly source_id: string;
  readonly queue_job_id: string | null;
  readonly status: ItemImportRunStatus;
  readonly preview: Record<string, unknown> | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly attempts: number;
  readonly created_at: Date | string;
  readonly started_at: Date | string | null;
  readonly completed_at: Date | string | null;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapApplication(preview: Record<string, unknown> | null): ItemImportApplyRecord | null {
  const raw = preview?.application;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const value = raw as Record<string, unknown>;
  if (
    (value.status !== "queued" &&
      value.status !== "running" &&
      value.status !== "succeeded" &&
      value.status !== "failed") ||
    typeof value.queueJobId !== "string"
  ) {
    return null;
  }
  const asCount = (candidate: unknown): number =>
    typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0
      ? candidate
      : 0;
  return {
    status: value.status,
    queueJobId: value.queueJobId,
    attempts: asCount(value.attempts),
    startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
    completedAt: typeof value.completedAt === "string" ? value.completedAt : null,
    itemsCreated: asCount(value.itemsCreated),
    revisionsCreated: asCount(value.revisionsCreated),
    itemsUnchanged: asCount(value.itemsUnchanged),
    iconsStored: asCount(value.iconsStored),
    errorCode: typeof value.errorCode === "string" ? value.errorCode : null,
    errorMessage: typeof value.errorMessage === "string" ? value.errorMessage : null,
  };
}

function mapRun(row: ItemImportRunRow): ItemImportRunRecord {
  return {
    id: row.id,
    sourceId: row.source_id,
    queueJobId: row.queue_job_id,
    status: row.status,
    preview: row.preview,
    application: mapApplication(row.preview),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    attempts: Number(row.attempts),
    createdAt: toIso(row.created_at)!,
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
  };
}

/** Creates an owner-scoped run only while the reviewed EXBO source is inactive. */
export async function createItemImportRun(
  client: DbClient,
  accountId: string,
): Promise<{ readonly id: string; readonly sourceId: string }> {
  const result = await client.pool.query<{ id: string; source_id: string }>(
    `insert into item_import_runs (account_id, source_id, status, attempts, created_at)
     select $1, s.id, 'queued', 0, now()
       from sources s
      where s.code = $2
        and s.source_type = 'official_site'
        and s.tier = 0
        and s.is_active = false
     returning id, source_id`,
    [accountId, EXBO_ITEM_SOURCE_CODE],
  );
  const row = result.rows[0];
  if (!row) {
    throw new ItemImportRunError(
      "source_unavailable",
      "The inactive EXBO item source is not available for a preview run.",
    );
  }
  return { id: row.id, sourceId: row.source_id };
}

export async function setItemImportRunQueueJob(
  client: DbClient,
  runId: string,
  accountId: string,
  queueJobId: string,
): Promise<void> {
  const result = await client.pool.query(
    `update item_import_runs
        set queue_job_id = $3
      where id = $1
        and account_id = $2
        and (queue_job_id is null or queue_job_id = $3)`,
    [runId, accountId, queueJobId],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError("run_not_found", "The item import run could not be updated.");
  }
}

export async function getItemImportRun(
  client: DbClient,
  runId: string,
  accountId: string,
): Promise<ItemImportRunRecord | null> {
  const result = await client.pool.query<ItemImportRunRow>(
    `select id, source_id, queue_job_id, status, preview, error_code, error_message,
            attempts, created_at, started_at, completed_at
       from item_import_runs
      where id = $1 and account_id = $2`,
    [runId, accountId],
  );
  const row = result.rows[0];
  return row ? mapRun(row) : null;
}

export async function markItemImportRunRunning(
  client: DbClient,
  runId: string,
  queueJobId: string,
  attempt: number,
): Promise<void> {
  const result = await client.pool.query(
    `update item_import_runs
        set queue_job_id = $2,
            status = 'running',
            attempts = $3,
            started_at = now(),
            completed_at = null,
            preview = null,
            error_code = null,
            error_message = null
      where id = $1 and status in ('queued', 'running')`,
    [runId, queueJobId, attempt],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError("invalid_transition", "The item import run is not queued.");
  }
}

export async function completeItemImportRun(
  client: DbClient,
  runId: string,
  preview: Record<string, unknown>,
): Promise<void> {
  const result = await client.pool.query(
    `update item_import_runs
        set status = 'succeeded',
            preview = $2::jsonb,
            error_code = null,
            error_message = null,
            completed_at = now()
      where id = $1 and status = 'running'`,
    [runId, JSON.stringify(preview)],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError(
      "invalid_transition",
      "The item import run could not be completed.",
    );
  }
}

export async function requeueItemImportRun(
  client: DbClient,
  runId: string,
  attempt: number,
): Promise<void> {
  const result = await client.pool.query(
    `update item_import_runs
        set status = 'queued',
            attempts = $2,
            started_at = null,
            completed_at = null,
            preview = null,
            error_code = null,
            error_message = null
      where id = $1 and status = 'running'`,
    [runId, attempt],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError(
      "invalid_transition",
      "The item import run could not be requeued.",
    );
  }
}

export async function failItemImportRun(
  client: DbClient,
  runId: string,
  attempt: number,
  errorCode: string,
  errorMessage: string,
): Promise<void> {
  const result = await client.pool.query(
    `update item_import_runs
        set status = 'failed',
            attempts = $2,
            preview = null,
            error_code = $3,
            error_message = $4,
            completed_at = now()
      where id = $1 and status in ('queued', 'running')`,
    [runId, attempt, errorCode.slice(0, 64), errorMessage.slice(0, 500)],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError(
      "invalid_transition",
      "The item import run could not be marked failed.",
    );
  }
}

/** Loads a run for a trusted background worker; no owner-supplied identity is accepted. */
export async function getItemImportRunForWorker(
  client: DbClient,
  runId: string,
): Promise<ItemImportRunRecord | null> {
  const result = await client.pool.query<ItemImportRunRow>(
    `select id, source_id, queue_job_id, status, preview, error_code, error_message,
            attempts, created_at, started_at, completed_at
       from item_import_runs
      where id = $1`,
    [runId],
  );
  const row = result.rows[0];
  return row ? mapRun(row) : null;
}

/**
 * Atomically reserves the explicit Apply action. The preview JSON itself is
 * retained; only its nested operational application state is updated.
 */
export async function requestItemImportApply(
  client: DbClient,
  runId: string,
  accountId: string,
  queueJobId: string,
): Promise<void> {
  const application = {
    status: "queued",
    queueJobId,
    attempts: 0,
    startedAt: null,
    completedAt: null,
    itemsCreated: 0,
    revisionsCreated: 0,
    itemsUnchanged: 0,
    iconsStored: 0,
    errorCode: null,
    errorMessage: null,
  };
  const result = await client.pool.query(
    `update item_import_runs
        set preview = jsonb_set(preview, '{application}', $3::jsonb, true)
      where id = $1
        and account_id = $2
        and status = 'succeeded'
        and preview->>'canApply' = 'true'
        and coalesce(preview->'application'->>'status', '') not in ('queued', 'running', 'succeeded')`,
    [runId, accountId, JSON.stringify(application)],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError(
      "invalid_transition",
      "The item import preview is not ready for a new Apply operation.",
    );
  }
}

export async function markItemImportApplyRunning(
  client: DbClient,
  runId: string,
  queueJobId: string,
  attempt: number,
): Promise<void> {
  const application = {
    status: "running",
    queueJobId,
    attempts: attempt,
    startedAt: new Date().toISOString(),
    completedAt: null,
    itemsCreated: 0,
    revisionsCreated: 0,
    itemsUnchanged: 0,
    iconsStored: 0,
    errorCode: null,
    errorMessage: null,
  };
  const result = await client.pool.query(
    `update item_import_runs
        set preview = jsonb_set(preview, '{application}', $3::jsonb, true)
      where id = $1
        and preview->'application'->>'queueJobId' = $2
        and status = 'succeeded'
        and preview->>'canApply' = 'true'
        and preview->'application'->>'status' in ('queued', 'running')`,
    [runId, queueJobId, JSON.stringify(application)],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError(
      "invalid_transition",
      "The item import Apply operation is not queued.",
    );
  }
}

export async function completeItemImportApply(
  client: DbClient,
  runId: string,
  queueJobId: string,
  resultData: {
    readonly itemsCreated: number;
    readonly revisionsCreated: number;
    readonly itemsUnchanged: number;
    readonly iconsStored: number;
  },
): Promise<void> {
  const application = {
    status: "succeeded",
    ...resultData,
    completedAt: new Date().toISOString(),
    errorCode: null,
    errorMessage: null,
  };
  const result = await client.pool.query(
    `update item_import_runs
        set preview = jsonb_set(
          preview,
          '{application}',
          (preview->'application') || $3::jsonb,
          true
        )
      where id = $1
        and preview->'application'->>'queueJobId' = $2
        and status = 'succeeded'
        and preview->'application'->>'status' = 'running'`,
    [runId, queueJobId, JSON.stringify(application)],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError(
      "invalid_transition",
      "The item import Apply operation could not be completed.",
    );
  }
}

export async function failItemImportApply(
  client: DbClient,
  runId: string,
  queueJobId: string,
  attempt: number,
  errorCode: string,
  errorMessage: string,
): Promise<void> {
  const application = {
    status: "failed",
    queueJobId,
    attempts: attempt,
    completedAt: new Date().toISOString(),
    itemsCreated: 0,
    revisionsCreated: 0,
    itemsUnchanged: 0,
    iconsStored: 0,
    errorCode: errorCode.slice(0, 64),
    errorMessage: errorMessage.slice(0, 500),
  };
  const result = await client.pool.query(
    `update item_import_runs
        set preview = jsonb_set(preview, '{application}', $3::jsonb, true)
      where id = $1
        and preview->'application'->>'queueJobId' = $2
        and status = 'succeeded'
        and preview->'application'->>'status' in ('queued', 'running')`,
    [runId, queueJobId, JSON.stringify(application)],
  );
  if (result.rowCount !== 1) {
    throw new ItemImportRunError(
      "invalid_transition",
      "The item import Apply operation could not be marked failed.",
    );
  }
}
