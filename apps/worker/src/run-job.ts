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
  /** `skipped` is used when a job is intentionally not executed (e.g. disabled monitor). */
  readonly status?: "ok" | "skipped";
}

export interface TrackedJobDefinition<TData> {
  readonly queueName: string;
  readonly jobType: JobType;
  readonly parse: (data: unknown) => TData;
  readonly execute: (data: TData, context: TrackedJobContext) => Promise<TrackedJobResult>;
  /**
   * Optional predicate deciding whether a failure should be retried by pg-boss.
   * Defaults to true. When it returns false the run is stored as `error` in
   * `job_runs`, but the error is not rethrown, so pg-boss does not retry it.
   */
  readonly shouldRetry?: (error: unknown) => boolean;
  /** Extracts `monitor_jobs.id` from the raw payload so `job_runs.monitor_job_id` is linked. */
  readonly resolveMonitorJobId?: (rawData: unknown) => string | null;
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
      monitorJobId: definition.resolveMonitorJobId?.(job.data) ?? null,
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
    const status = result.status ?? "ok";
    await completeJobRun(client, { id: run.id, stats, status });
    logger.info("job_completed", {
      queue: definition.queueName,
      jobRunId: run.id,
      queueJobId: job.id,
      jobType: definition.jobType,
      attempt,
      status,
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
    const retryable = definition.shouldRetry ? definition.shouldRetry(error) : true;
    logger.error("job_failed", {
      queue: definition.queueName,
      jobRunId: run.id,
      queueJobId: job.id,
      jobType: definition.jobType,
      attempt,
      permanent: !retryable,
      durationMs,
      error: safeError,
    });
    if (!retryable) {
      // Permanent failure: the run is recorded as `error`, but pg-boss must not retry it.
      return;
    }
    // Propagate to pg-boss so its retry/backoff policy still applies.
    throw error;
  }
}
