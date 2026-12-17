import type { DbClient } from "@stalcraft/db/client";
import { sanitizeErrorMessage } from "./errors.ts";
import { completeJobRun, failJobRun, startJobRun, type JobType } from "./job-runs.ts";
import type { Logger } from "./logger.ts";

export interface JobLike {
  readonly id: string;
  readonly data: unknown;
  readonly retryCount: number;
}

export interface TrackedJobContext {
  readonly jobRunId: string;
  readonly queueJobId: string;
  readonly attempt: number;
}

export interface TrackedJobResult {
  readonly stats?: Record<string, unknown>;
}

export interface TrackedJobDefinition<TData> {
  readonly queueName: string;
  readonly jobType: JobType;
  readonly parse: (data: unknown) => TData;
  readonly execute: (data: TData, context: TrackedJobContext) => Promise<TrackedJobResult>;
}

/**
 * Ensures stats are JSON-serializable before persisting them in `job_runs`.
 * Only safe, handler-provided summary values are stored — never raw job data.
 */
export function normalizeStats(
  stats: Record<string, unknown> | undefined,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...(stats ?? {}), ...extra };
  try {
    const serialized = JSON.stringify(merged);
    const parsed: unknown = serialized === undefined ? {} : JSON.parse(serialized);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to the safe extra fields only.
  }
  return { ...extra };
}

/**
 * Runs a job handler with `job_runs` bookkeeping:
 * 1. inserts a `running` row with the real pg-boss job id;
 * 2. on success stores `ok`, finished_at and safe stats;
 * 3. on failure stores `error` with a sanitized message and rethrows so
 *    pg-boss retry/backoff keeps working.
 */
export async function processTrackedJob<TData>(
  client: DbClient,
  logger: Logger,
  definition: TrackedJobDefinition<TData>,
  job: JobLike,
): Promise<void> {
  const attempt = job.retryCount + 1;
  const startedAt = new Date();

  let run: { id: string };
  try {
    run = await startJobRun(client, {
      jobType: definition.jobType,
      queueJobId: job.id,
      startedAt,
    });
  } catch (error) {
    logger.error("job_failed", {
      queue: definition.queueName,
      queueJobId: job.id,
      jobType: definition.jobType,
      attempt,
      durationMs: Date.now() - startedAt.getTime(),
      error: sanitizeErrorMessage(error),
    });
    throw error;
  }

  logger.info("job_started", {
    queue: definition.queueName,
    jobRunId: run.id,
    queueJobId: job.id,
    jobType: definition.jobType,
    attempt,
  });

  try {
    const data = definition.parse(job.data);
    const result = await definition.execute(data, {
      jobRunId: run.id,
      queueJobId: job.id,
      attempt,
    });
    const durationMs = Date.now() - startedAt.getTime();
    const stats = normalizeStats(result.stats, { attempt, durationMs });
    await completeJobRun(client, { id: run.id, stats });
    logger.info("job_completed", {
      queue: definition.queueName,
      jobRunId: run.id,
      queueJobId: job.id,
      jobType: definition.jobType,
      attempt,
      durationMs,
    });
  } catch (error) {
    const durationMs = Date.now() - startedAt.getTime();
    let safeError = sanitizeErrorMessage(error);
    try {
      safeError = await failJobRun(client, {
        id: run.id,
        error,
        stats: normalizeStats(undefined, { attempt, durationMs }),
      });
    } catch (recordError) {
      logger.error("job_failure_record_failed", {
        queue: definition.queueName,
        jobRunId: run.id,
        queueJobId: job.id,
        attempt,
        error: sanitizeErrorMessage(recordError),
      });
    }
    logger.error("job_failed", {
      queue: definition.queueName,
      jobRunId: run.id,
      queueJobId: job.id,
      jobType: definition.jobType,
      attempt,
      durationMs,
      error: safeError,
    });
    // Propagate to pg-boss so its retry/backoff policy still applies.
    throw error;
  }
}
