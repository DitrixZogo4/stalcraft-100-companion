import type { Queue, WorkOptions } from "pg-boss";

export const WORKER_SMOKE_QUEUE = "worker_smoke";
export const SOURCE_MONITOR_QUEUE = "source_monitor";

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

export function buildWorkOptions(concurrency: number): WorkOptions {
  return {
    batchSize: 1,
    localConcurrency: concurrency,
    pollingIntervalSeconds: 2,
  };
}
