import type { Queue, WorkOptions } from "pg-boss";

export const WORKER_SMOKE_QUEUE = "worker_smoke";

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

export function buildWorkOptions(concurrency: number): WorkOptions {
  return {
    batchSize: 1,
    localConcurrency: concurrency,
    pollingIntervalSeconds: 2,
  };
}
