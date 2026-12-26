import type { Queue, WorkOptions } from "pg-boss";

export const WORKER_SMOKE_QUEUE = "worker_smoke";
export const SOURCE_MONITOR_QUEUE = "source_monitor";
export const CHANGE_DETECT_QUEUE = "change_detect";
export const IMPACT_ANALYZE_QUEUE = "impact_analyze";
export const BACKUP_QUEUE = "backup";

/**
 * Queue policy for the smoke test job:
 * - retryLimit 3: the initial attempt plus up to three retries;
 * - retryDelay 2 s with exponential backoff capped at 60 s;
 * - expireInSeconds 60: a stuck attempt is returned to the queue quickly;
 * - deleteAfterSeconds 7 days: completed jobs stay inspectable for a week.
 */
export const WORKER_SMOKE_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 2,
  retryBackoff: true,
  retryDelayMax: 60,
  expireInSeconds: 60,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} satisfies Omit<Queue, "name">;

/**
 * Queue policy for source polling (T-701):
 * - transient failures (network, timeout, 5xx, 429, DNS, S3 outage) are retried
 *   up to three times with exponential backoff capped at 5 minutes;
 * - permanent failures (4xx, SSRF block, invalid config/feed, manual source)
 *   are recorded in `job_runs` as `error` and are NOT retried;
 * - expireInSeconds 120: a hung fetch (max timeout is 120 s) is recovered;
 * - deleteAfterSeconds 7 days keeps completed jobs inspectable.
 */
export const SOURCE_MONITOR_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 5,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 120,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} satisfies Omit<Queue, "name">;

/**
 * Queue policy for snapshot change detection (T-702):
 * - the job is enqueued in the same PostgreSQL transaction that inserts the
 *   snapshot, with a deterministic job id equal to the snapshot id, so there is
 *   at most one detection job per snapshot and a repeated source_monitor poll
 *   cannot skip detection;
 * - transient database errors are retried up to three times with exponential
 *   backoff capped at 5 minutes; permanent payload errors are recorded as
 *   `error` without retry;
 * - expireInSeconds 120 recovers a stuck attempt; completed jobs stay
 *   inspectable for 7 days.
 */
export const CHANGE_DETECT_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 5,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 120,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} satisfies Omit<Queue, "name">;

/**
 * Queue policy for impact analysis (T-703):
 * - enqueued in the same transaction that inserts the change event, with a
 *   deterministic job id equal to the change event id, so there is at most one
 *   analysis job per event and a repeated detection cannot skip analysis;
 * - transient database errors are retried up to three times with exponential
 *   backoff capped at 5 minutes; permanent payload errors are recorded as
 *   `error` without retry;
 * - expireInSeconds 120 recovers a stuck attempt; completed jobs stay
 *   inspectable for 7 days.
 */
export const IMPACT_ANALYZE_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 5,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 120,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} satisfies Omit<Queue, "name">;

/**
 * Queue policy for backup and backup-verify jobs (T-802):
 * - transient database/S3 failures are retried twice with exponential backoff
 *   capped at 5 minutes; permanent failures (corrupted/missing backup,
 *   unsupported schema objects, missing S3 configuration, invalid payload)
 *   are recorded in `job_runs` as `error` and `backup_runs` and are not retried;
 * - expireInSeconds 1800: a full logical restore into a temporary database
 *   may take a while before a stuck attempt is recovered;
 * - deleteAfterSeconds 7 days keeps completed jobs inspectable.
 */
export const BACKUP_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 1800,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} satisfies Omit<Queue, "name">;

export function buildWorkOptions(concurrency: number): WorkOptions {
  return {
    batchSize: 1,
    localConcurrency: concurrency,
    pollingIntervalSeconds: 2,
  };
}

/**
 * Manual, owner-triggered preview of the public EXBO item database.
 * This is not a scheduled source poll. One run is bounded by the archive
 * downloader's size/entry limits and can take several minutes.
 */
export const EXBO_ITEM_PREVIEW_QUEUE = "exbo_item_preview";

export const EXBO_ITEM_PREVIEW_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 1800,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} satisfies Omit<Queue, "name">;

/** Explicitly-confirmed Apply of a previously reviewed, immutable preview. */
export const EXBO_ITEM_APPLY_QUEUE = "exbo_item_apply";

export const EXBO_ITEM_APPLY_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: 1800,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} satisfies Omit<Queue, "name">;
