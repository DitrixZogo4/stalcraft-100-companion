import { createHash } from "node:crypto";
import type { DbClient } from "@stalcraft/db/client";
import { monitorJobs, sourceSnapshots, sources } from "@stalcraft/db/schema";
import {
  createAdapterRuntime,
  defaultSourceAdapterRegistry,
  isTransientSourceError,
  SourceAdapterError,
  type AdapterFetchResult,
  type AdapterRuntime,
  type SourceAdapterRegistry,
} from "@stalcraft/sources";
import { eq, sql } from "drizzle-orm";
import { fromDrizzle, type DrizzleTransactionLike, type PgBoss } from "pg-boss";
import { sanitizeErrorMessage } from "./errors.ts";
import type { Logger } from "./logger.ts";
import { buildMonitorFetchConfig } from "./monitor-config.ts";
import { CHANGE_DETECT_QUEUE, SOURCE_MONITOR_QUEUE } from "./queues.ts";
import type { TrackedJobDefinition } from "./run-job.ts";
import { S3StorageError, type SnapshotStorage } from "./s3.ts";

export interface SourceMonitorJobData {
  readonly monitorJobId: string;
  readonly sourceId: string;
}

/** A configuration/state error that retrying cannot fix. */
export class PermanentMonitorError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PermanentMonitorError";
    this.code = code;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseSourceMonitorJobData(data: unknown): SourceMonitorJobData {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new PermanentMonitorError("invalid_payload", "source_monitor payload must be an object.");
  }
  const record = data as Record<string, unknown>;
  const monitorJobId = record.monitorJobId;
  const sourceId = record.sourceId;
  if (typeof monitorJobId !== "string" || !UUID_PATTERN.test(monitorJobId)) {
    throw new PermanentMonitorError(
      "invalid_payload",
      "source_monitor payload.monitorJobId must be a UUID.",
    );
  }
  if (typeof sourceId !== "string" || !UUID_PATTERN.test(sourceId)) {
    throw new PermanentMonitorError(
      "invalid_payload",
      "source_monitor payload.sourceId must be a UUID.",
    );
  }
  return { monitorJobId, sourceId };
}

/**
 * Stable idempotency key of one logical poll: one pg-boss job (including all
 * of its retries) maps to one snapshot. Two different scheduled polls have
 * different pg-boss job ids and therefore different keys.
 */
export function buildSnapshotIdempotencyKey(monitorJobId: string, queueJobId: string): string {
  return `source_monitor:${monitorJobId}:${queueJobId}`;
}

/**
 * Content-addressed raw object key: derived from the source id and the SHA-256
 * of the exact raw response bytes (not the normalized content hash). Different
 * response bodies always map to different keys, so a late or concurrent writer
 * cannot overwrite the object referenced by a stored snapshot; identical bytes
 * safely share one key and rewriting them is a byte-for-byte idempotent PUT.
 */
export function buildRawObjectKey(sourceId: string, rawBody: Buffer): string {
  const rawHash = createHash("sha256").update(rawBody).digest("hex");
  return `source-snapshots/${sourceId}/${rawHash}.raw`;
}

export function resolveMonitorJobIdFromPayload(rawData: unknown): string | null {
  if (rawData === null || typeof rawData !== "object" || Array.isArray(rawData)) {
    return null;
  }
  const value = (rawData as Record<string, unknown>).monitorJobId;
  return typeof value === "string" && UUID_PATTERN.test(value) ? value : null;
}

export function shouldRetrySourceMonitorError(error: unknown): boolean {
  if (error instanceof SourceAdapterError) {
    return isTransientSourceError(error);
  }
  if (error instanceof PermanentMonitorError) {
    return false;
  }
  if (error instanceof S3StorageError) {
    return true;
  }
  // Unknown errors (DB connectivity, lock timeouts) are treated as transient.
  return true;
}

export interface SourceMonitorDeps {
  readonly client: DbClient;
  readonly storage: SnapshotStorage | null;
  readonly registry?: SourceAdapterRegistry;
  readonly runtime?: AdapterRuntime;
  readonly logger?: Logger;
  readonly now?: () => Date;
  /**
   * pg-boss instance used to enqueue `change_detect` inside the snapshot
   * transaction. Optional so snapshot-only callers (and legacy tests) keep
   * working without a queue; the worker always provides it.
   */
  readonly boss?: PgBoss | null;
}

export interface SourceMonitorStats {
  readonly sourceId: string;
  readonly monitorJobId: string;
  readonly duplicate?: boolean;
  readonly skipped?: boolean;
  readonly reason?: string;
  readonly snapshotId?: string;
  readonly adapter?: string;
  readonly httpStatus?: number;
  readonly contentHash?: string;
  readonly rawObjectKey?: string;
  readonly bytes?: number;
  readonly notModified?: boolean;
  readonly changeDetectQueueJobId?: string;
}

export function createSourceMonitorDefinition(
  deps: SourceMonitorDeps,
): TrackedJobDefinition<SourceMonitorJobData> {
  const { client, storage } = deps;
  const registry = deps.registry ?? defaultSourceAdapterRegistry;
  const runtime = deps.runtime ?? createAdapterRuntime();
  const logger = deps.logger;
  const boss = deps.boss ?? null;

  /**
   * Enqueues change detection for a snapshot inside the caller's transaction.
   * The job id equals the snapshot id: there is at most one detection job per
   * snapshot, and a repeated poll for an already stored snapshot cannot create
   * duplicates nor skip detection. If the send fails, the whole transaction
   * (including the snapshot insert) rolls back so the poll is retried.
   */
  async function enqueueChangeDetectInTx(
    tx: DrizzleTransactionLike,
    snapshotId: string,
    sourceId: string,
  ): Promise<string | undefined> {
    if (!boss) {
      return undefined;
    }
    const jobId = await boss.send(
      CHANGE_DETECT_QUEUE,
      { snapshotId, sourceId },
      { db: fromDrizzle(tx, sql), id: snapshotId },
    );
    if (jobId) {
      logger?.info("change_detect_job_enqueued", {
        sourceId,
        snapshotId,
        queueJobId: jobId,
      });
    }
    return jobId ?? undefined;
  }

  async function recordAttemptWithoutSnapshot(input: {
    monitorJobId: string;
    sourceId: string;
    jobRunId: string;
    at: Date;
  }): Promise<void> {
    try {
      await client.db.transaction(async (tx) => {
        await tx
          .update(sources)
          .set({ lastCheckedAt: input.at, updatedAt: input.at })
          .where(eq(sources.id, input.sourceId));
        await tx
          .update(monitorJobs)
          .set({ lastRunId: input.jobRunId, lastRunAt: input.at, updatedAt: input.at })
          .where(eq(monitorJobs.id, input.monitorJobId));
      });
    } catch (error) {
      // Never mask the original failure with a bookkeeping failure.
      logger?.warn("source_monitor_bookkeeping_failed", {
        monitorJobId: input.monitorJobId,
        error: sanitizeErrorMessage(error),
      });
    }
  }

  return {
    queueName: SOURCE_MONITOR_QUEUE,
    jobType: "source_monitor",
    parse: parseSourceMonitorJobData,
    resolveMonitorJobId: resolveMonitorJobIdFromPayload,
    shouldRetry: shouldRetrySourceMonitorError,
    async execute(data, context) {
      const [row] = await client.db
        .select({
          monitorJobId: monitorJobs.id,
          sourceId: monitorJobs.sourceId,
          isEnabled: monitorJobs.isEnabled,
          config: monitorJobs.config,
          sourceUrl: sources.url,
          sourceFetchConfig: sources.fetchConfig,
          sourceIsActive: sources.isActive,
        })
        .from(monitorJobs)
        .innerJoin(sources, eq(monitorJobs.sourceId, sources.id))
        .where(eq(monitorJobs.id, data.monitorJobId))
        .limit(1);

      if (!row) {
        return {
          status: "skipped",
          stats: {
            skipped: true,
            reason: "monitor_job_not_found",
            monitorJobId: data.monitorJobId,
            sourceId: data.sourceId,
          } satisfies SourceMonitorStats,
        };
      }
      if (row.sourceId !== data.sourceId) {
        throw new PermanentMonitorError(
          "source_mismatch",
          "source_monitor payload.sourceId does not match monitor_jobs.source_id.",
        );
      }
      if (!row.isEnabled) {
        return {
          status: "skipped",
          stats: {
            skipped: true,
            reason: "monitor_job_disabled",
            monitorJobId: row.monitorJobId,
            sourceId: row.sourceId,
          } satisfies SourceMonitorStats,
        };
      }
      if (!row.sourceIsActive) {
        return {
          status: "skipped",
          stats: {
            skipped: true,
            reason: "source_inactive",
            monitorJobId: row.monitorJobId,
            sourceId: row.sourceId,
          } satisfies SourceMonitorStats,
        };
      }

      const parsedConfig = buildMonitorFetchConfig(row.sourceFetchConfig, row.config);
      if (parsedConfig.manual) {
        // Manual observations are never polled over HTTP and never produce snapshots.
        return {
          status: "skipped",
          stats: {
            skipped: true,
            reason: "manual_source",
            monitorJobId: row.monitorJobId,
            sourceId: row.sourceId,
          } satisfies SourceMonitorStats,
        };
      }

      const idempotencyKey = buildSnapshotIdempotencyKey(row.monitorJobId, context.queueJobId);

      // A redelivered attempt of the same logical poll must not fetch or insert again.
      const [existing] = await client.db
        .select({ id: sourceSnapshots.id, rawObjectKey: sourceSnapshots.rawObjectKey })
        .from(sourceSnapshots)
        .where(eq(sourceSnapshots.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing) {
        const at = runtime.now();
        const changeDetectQueueJobId = await client.db.transaction(async (tx) => {
          await tx
            .update(monitorJobs)
            .set({ lastRunId: context.jobRunId, lastRunAt: at, updatedAt: at })
            .where(eq(monitorJobs.id, row.monitorJobId));
          // Re-assert detection for an already stored snapshot (no-op when the
          // deterministic job id already exists in pg-boss).
          return enqueueChangeDetectInTx(tx, existing.id, row.sourceId);
        });
        return {
          stats: {
            sourceId: row.sourceId,
            monitorJobId: row.monitorJobId,
            duplicate: true,
            snapshotId: existing.id,
            rawObjectKey: existing.rawObjectKey,
            ...(changeDetectQueueJobId ? { changeDetectQueueJobId } : {}),
          } satisfies SourceMonitorStats,
        };
      }

      const adapter = registry.resolve(parsedConfig);
      let result: AdapterFetchResult;
      try {
        result = await adapter.fetch(
          {
            sourceId: row.sourceId,
            url: row.sourceUrl,
            config: parsedConfig,
            monitorJobId: row.monitorJobId,
            queueJobId: context.queueJobId,
          },
          runtime,
        );
      } catch (error) {
        await recordAttemptWithoutSnapshot({
          monitorJobId: row.monitorJobId,
          sourceId: row.sourceId,
          jobRunId: context.jobRunId,
          at: runtime.now(),
        });
        throw error;
      }

      try {
        if (!storage) {
          throw new PermanentMonitorError(
            "storage_not_configured",
            "Snapshot storage (S3) is not configured; refusing to record a snapshot.",
          );
        }
        // Content-addressed key of the exact raw bytes: a concurrent attempt
        // that fetched a different response uploads to a different object key
        // and therefore can never replace the bytes of the stored snapshot.
        const rawObjectKey = buildRawObjectKey(row.sourceId, result.rawBody);
        // Raw bytes are persisted BEFORE any database row is written. If the
        // upload fails, no snapshot row and no last_success_at update happen.
        await storage.putObject(rawObjectKey, result.rawBody, result.contentType);

        const persisted = await client.db.transaction(async (tx) => {
          const inserted = await tx
            .insert(sourceSnapshots)
            .values({
              sourceId: row.sourceId,
              fetchedAt: result.fetchedAt,
              url: result.finalUrl,
              httpStatus: result.httpStatus,
              contentHash: result.contentHash,
              rawObjectKey,
              normalizedText: result.normalizedText,
              idempotencyKey,
              createdAt: result.fetchedAt,
            })
            .onConflictDoNothing({ target: sourceSnapshots.idempotencyKey })
            .returning({ id: sourceSnapshots.id });

          const insertedRow = inserted[0];
          if (!insertedRow) {
            const [winner] = await tx
              .select({ id: sourceSnapshots.id, rawObjectKey: sourceSnapshots.rawObjectKey })
              .from(sourceSnapshots)
              .where(eq(sourceSnapshots.idempotencyKey, idempotencyKey))
              .limit(1);
            if (!winner) {
              // Snapshots are append-only, so a committed conflict winner must
              // be visible. Fail loudly instead of reporting a foreign key.
              throw new Error(
                "source_monitor snapshot conflict winner was not found; retrying the poll.",
              );
            }
            await tx
              .update(monitorJobs)
              .set({
                lastRunId: context.jobRunId,
                lastRunAt: result.fetchedAt,
                updatedAt: result.fetchedAt,
              })
              .where(eq(monitorJobs.id, row.monitorJobId));
            // The loser's raw object (only when its bytes differ from the
            // winner's) is content-addressed and intentionally left in place:
            // deleting it could remove an object referenced by another
            // concurrent snapshot with identical bytes. Such orphans are
            // immutable and harmless; stats always report the winner's key.
            const changeDetectQueueJobId = await enqueueChangeDetectInTx(
              tx,
              winner.id,
              row.sourceId,
            );
            return {
              duplicate: true,
              snapshotId: winner.id,
              rawObjectKey: winner.rawObjectKey,
              changeDetectQueueJobId,
            };
          }

          await tx
            .update(sources)
            .set({
              lastCheckedAt: result.fetchedAt,
              lastSuccessAt: result.fetchedAt,
              updatedAt: result.fetchedAt,
            })
            .where(eq(sources.id, row.sourceId));
          await tx
            .update(monitorJobs)
            .set({
              lastRunId: context.jobRunId,
              lastRunAt: result.fetchedAt,
              updatedAt: result.fetchedAt,
            })
            .where(eq(monitorJobs.id, row.monitorJobId));
          // Snapshot and its change_detect job commit atomically: a stored
          // snapshot always has a queued detection job, and a failed enqueue
          // rolls the snapshot back instead of leaving it unprocessed forever.
          const changeDetectQueueJobId = await enqueueChangeDetectInTx(
            tx,
            insertedRow.id,
            row.sourceId,
          );
          return {
            duplicate: false,
            snapshotId: insertedRow.id,
            rawObjectKey,
            changeDetectQueueJobId,
          };
        });

        if (persisted.duplicate) {
          return {
            stats: {
              sourceId: row.sourceId,
              monitorJobId: row.monitorJobId,
              duplicate: true,
              snapshotId: persisted.snapshotId,
              rawObjectKey: persisted.rawObjectKey,
              ...(persisted.changeDetectQueueJobId
                ? { changeDetectQueueJobId: persisted.changeDetectQueueJobId }
                : {}),
            } satisfies SourceMonitorStats,
          };
        }
        return {
          stats: {
            sourceId: row.sourceId,
            monitorJobId: row.monitorJobId,
            duplicate: false,
            snapshotId: persisted.snapshotId,
            adapter: result.adapter,
            httpStatus: result.httpStatus,
            contentHash: result.contentHash,
            rawObjectKey: persisted.rawObjectKey,
            bytes: result.rawBody.byteLength,
            notModified: result.notModified,
            ...(persisted.changeDetectQueueJobId
              ? { changeDetectQueueJobId: persisted.changeDetectQueueJobId }
              : {}),
          } satisfies SourceMonitorStats,
        };
      } catch (error) {
        await recordAttemptWithoutSnapshot({
          monitorJobId: row.monitorJobId,
          sourceId: row.sourceId,
          jobRunId: context.jobRunId,
          at: runtime.now(),
        });
        throw error;
      }
    },
  };
}
