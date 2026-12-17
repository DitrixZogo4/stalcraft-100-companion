import { WORKER_SMOKE_QUEUE } from "./queues.ts";
import type { TrackedJobDefinition } from "./run-job.ts";

export interface WorkerSmokeJobData {
  readonly source: string;
  readonly requestedAt: string;
}

export function parseWorkerSmokeJobData(data: unknown): WorkerSmokeJobData {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("worker_smoke payload must be an object.");
  }
  const record = data as Record<string, unknown>;
  const source = record.source;
  const requestedAt = record.requestedAt;
  if (typeof source !== "string" || source.length === 0 || source.length > 64) {
    throw new Error("worker_smoke payload.source must be a non-empty string up to 64 chars.");
  }
  if (typeof requestedAt !== "string" || Number.isNaN(Date.parse(requestedAt))) {
    throw new Error("worker_smoke payload.requestedAt must be an ISO timestamp.");
  }
  return { source, requestedAt };
}

export function createWorkerSmokeDefinition(
  execute?: (data: WorkerSmokeJobData) => Promise<{ stats?: Record<string, unknown> }>,
): TrackedJobDefinition<WorkerSmokeJobData> {
  return {
    queueName: WORKER_SMOKE_QUEUE,
    jobType: "other",
    parse: parseWorkerSmokeJobData,
    execute:
      execute ??
      (async (data) => ({
        stats: {
          smoke: true,
          source: data.source,
        },
      })),
  };
}
