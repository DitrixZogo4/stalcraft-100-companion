import { createHash } from "node:crypto";
import type { DbClient } from "@stalcraft/db/client";
import * as schema from "@stalcraft/db/schema";
import { drizzle } from "drizzle-orm/node-postgres";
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

const { monitorJobs, sourceSnapshots, sources } = schema;

/**
 * Advisory-lock key shared with `change_detect` (see `change-detect.ts`).
 * `source_monitor` holds a shared session lock on
 * `(hashtext('stalcraft.source_order'), hashtext(sourceId))` from before the
 * HTTP fetch until after the snapshot transaction commits; `change_detect`
 * takes the matching exclusive transaction lock before selecting the previous
 * snapshot. Shared locks let parallel polls of one source overlap (and still
 * be idempotent per logical poll), while the exclusive detection lock waits
 * until every in-flight poll of that source has either committed its snapshot
 * or failed, so the previous-snapshot query `(fetched_at, id)` always sees the
 * true predecessor regardless of parallel HTTP/S3 completion order.
 */

async function connectPoolClient(client: DbClient) {
  return client.pool.connect();
}

type PoolConnection = Awaited<ReturnType<typeof connectPoolClient>>;

interface EnqueueChangeDetectResult {
  readonly queueJobId?: string;
  /** State observed when `send()` returned `null` (existing deterministic job). */
  readonly existingState?: string;
  /** True when a terminally failed detection job was re-queued via `boss.retry()`. */
  readonly requeued?: boolean;
}

interface PersistedSnapshot {
  readonly duplicate: boolean;
  readonly snapshotId: string;
  readonly rawObjectKey: string;
  readonly enqueue: EnqueueChangeDetectResult;
}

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
  /** State of an already existing change_detect job when `send()` returned `null`. */
  readonly changeDetectJobState?: string;
  /** True when a terminally failed change_detect job was safely re-queued. */
  readonly changeDetectJobRequeued?: boolean;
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
   * Runs `fn` while holding the per-source shared ordering lock on a dedicated
   * pool connection. The snapshot transaction runs on that same connection, so
   * one in-flight poll never needs a second pooled connection while holding the
   * lock (avoiding pool starvation/deadlock under high concurrency).
   */
  async function withSourcePollLock<T>(
    sourceId: string,
    fn: (connection: PoolConnection) => Promise<T>,
  ): Promise<T> {
    const connection = await connectPoolClient(client);
    let unlockFailed = false;
    try {
      await connection.query(
        "select pg_advisory_lock_shared(hashtext('stalcraft.source_order'), hashtext($1::text))",
        [sourceId],
      );
      return await fn(connection);
    } finally {
      try {
        await connection.query(
          "select pg_advisory_unlock_shared(hashtext('stalcraft.source_order'), hashtext($1::text))",
          [sourceId],
        );
      } catch {
        // If the unlock cannot be confirmed, destroy the connection so the
        // session-scoped lock is released by PostgreSQL when it disconnects.
        unlockFailed = true;
      }
      connection.release(unlockFailed ? true : undefined);
    }
  }

  /**
   * Enqueues change detection for a snapshot inside the caller's transaction.
   * The job id equals the snapshot id: there is at most one detection job per
   * snapshot, and a repeated poll for an already stored snapshot cannot create
   * duplicates nor skip detection. If the send fails, the whole transaction
   * (including the snapshot insert) rolls back so the poll is retried.
   *
   * `boss.send()` returns `null` whenever a job with this deterministic id
   * already exists, in ANY state (created, active, retry, completed, failed,
   * cancelled). `null` is therefore not treated as unconditional success:
   * - created / active / retry: the job is queued or running -> sufficient;
   * - completed: the detection handler already ran -> sufficient;
   * - failed (terminally, retries exhausted): re-queued safely with
   *   `boss.retry()`; detection is idempotent (unique event per snapshot,
   *   `ON CONFLICT DO NOTHING` review items), so a retry cannot duplicate
   *   events or review items;
   * - any other state (e.g. cancelled) cannot be recovered automatically:
   *   the transaction fails with a permanent error so no snapshot is stored
   *   without a recoverable detection job, and the operator can requeue or
   *   delete the stale job manually.
   */
  async function enqueueChangeDetectInTx(
    tx: DrizzleTransactionLike,
    snapshotId: string,
    sourceId: string,
  ): Promise<EnqueueChangeDetectResult> {
    if (!boss) {
      return {};
    }
    const db = fromDrizzle(tx, sql);
    const jobId = await boss.send(
      CHANGE_DETECT_QUEUE,
      { snapshotId, sourceId },
      { db, id: snapshotId },
    );
    if (jobId) {
      logger?.info("change_detect_job_enqueued", {
        sourceId,
        snapshotId,
        queueJobId: jobId,
      });
      return { queueJobId: jobId };
    }

    // send() returned null: resolve the actual state of the existing job.
    const inspector = boss as Partial<Pick<PgBoss, "getJobById" | "retry">>;
    if (typeof inspector.getJobById !== "function") {
      // Minimal test doubles only implement send(); keep the previous behavior.
      logger?.info("change_detect_job_existing", {
        sourceId,
        snapshotId,
        state: "unknown",
      });
      return { existingState: "unknown" };
    }

    let existing = await inspector.getJobById(CHANGE_DETECT_QUEUE, snapshotId, { db });
    if (!existing) {
      // The conflicting row disappeared between insert and read (e.g. retention
      // cleanup). Try once more to create it; never claim success blindly.
      const retryJobId = await boss.send(
        CHANGE_DETECT_QUEUE,
        { snapshotId, sourceId },
        { db, id: snapshotId },
      );
      if (retryJobId) {
        logger?.info("change_detect_job_enqueued", {
          sourceId,
          snapshotId,
          queueJobId: retryJobId,
        });
        return { queueJobId: retryJobId };
      }
      existing = await inspector.getJobById(CHANGE_DETECT_QUEUE, snapshotId, { db });
      if (!existing) {
        throw new PermanentMonitorError(
          "change_detect_job_unavailable",
          "change_detect job conflicted on send() but could not be found afterwards.",
        );
      }
    }

    if (existing.state === "failed") {
      if (typeof inspector.retry === "function") {
        const retried = await inspector.retry(CHANGE_DETECT_QUEUE, snapshotId, { db });
        if (retried.affected > 0) {
          logger?.info("change_detect_job_retried", {
            sourceId,
            snapshotId,
            queueJobId: snapshotId,
            previousState: existing.state,
          });
          return { queueJobId: snapshotId, existingState: "failed", requeued: true };
        }
        // Another poll retried it concurrently; re-read the state.
        existing = await inspector.getJobById(CHANGE_DETECT_QUEUE, snapshotId, { db });
        if (!existing) {
          throw new PermanentMonitorError(
            "change_detect_job_unavailable",
            "change_detect job disappeared while being retried.",
          );
        }
      }
    }

    if (
      existing.state === "created" ||
      existing.state === "active" ||
      existing.state === "retry" ||
      existing.state === "completed"
    ) {
      logger?.info("change_detect_job_existing", {
        sourceId,
        snapshotId,
        queueJobId: snapshotId,
        state: existing.state,
      });
      return { queueJobId: snapshotId, existingState: existing.state };
    }

    // Cancelled or any unknown state: never silently store a snapshot without
    // a recoverable detection job. The caller's transaction rolls back and the
    // failure is recorded as a permanent source_monitor error for the operator.
    logger?.warn("change_detect_job_not_requeueable", {
      sourceId,
      snapshotId,
      queueJobId: snapshotId,
      state: existing.state,
    });
    throw new PermanentMonitorError(
      "change_detect_job_not_requeueable",
      `change_detect job for snapshot is in unsupported state "${existing.state}".`,
    );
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
        const enqueue = await client.db.transaction(async (tx) => {
          await tx
            .update(monitorJobs)
            .set({ lastRunId: context.jobRunId, lastRunAt: at, updatedAt: at })
            .where(eq(monitorJobs.id, row.monitorJobId));
          // Re-assert detection for an already stored snapshot: an existing
          // pending/completed job is sufficient, a terminally failed one is
          // safely re-queued, and `send()` returning null is never assumed to
          // mean success without checking the actual job state.
          return enqueueChangeDetectInTx(tx, existing.id, row.sourceId);
        });
        return {
          stats: {
            sourceId: row.sourceId,
            monitorJobId: row.monitorJobId,
            duplicate: true,
            snapshotId: existing.id,
            rawObjectKey: existing.rawObjectKey,
            ...(enqueue.queueJobId ? { changeDetectQueueJobId: enqueue.queueJobId } : {}),
            ...(enqueue.existingState ? { changeDetectJobState: enqueue.existingState } : {}),
            ...(enqueue.requeued ? { changeDetectJobRequeued: true } : {}),
          } satisfies SourceMonitorStats,
        };
      }

      const adapter = registry.resolve(parsedConfig);
      let result: AdapterFetchResult;
      let persisted: PersistedSnapshot;
      try {
        // The shared per-source ordering lock is held from before the HTTP
        // fetch until the snapshot transaction commits. Parallel polls of the
        // same source still overlap, but change_detect takes the matching
        // exclusive lock, so it can only run once every in-flight poll has
        // finished and all snapshots with earlier fetched_at are committed.
        ({ result, persisted } = await withSourcePollLock(row.sourceId, async (connection) => {
          const fetchResult = await adapter.fetch(
            {
              sourceId: row.sourceId,
              url: row.sourceUrl,
              config: parsedConfig,
              monitorJobId: row.monitorJobId,
              queueJobId: context.queueJobId,
            },
            runtime,
          );

          if (!storage) {
            throw new PermanentMonitorError(
              "storage_not_configured",
              "Snapshot storage (S3) is not configured; refusing to record a snapshot.",
            );
          }
          // Content-addressed key of the exact raw bytes: a concurrent attempt
          // that fetched a different response uploads to a different object key
          // and therefore can never replace the bytes of the stored snapshot.
          const rawObjectKey = buildRawObjectKey(row.sourceId, fetchResult.rawBody);
          // Raw bytes are persisted BEFORE any database row is written. If the
          // upload fails, no snapshot row and no last_success_at update happen.
          await storage.putObject(rawObjectKey, fetchResult.rawBody, fetchResult.contentType);

          // Run the snapshot transaction on the same connection that holds the
          // shared ordering lock (BEGIN/COMMIT on that pooled client), so a
          // locked poll never needs a second pooled connection.
          const lockedDb = drizzle(connection, { schema });
          const persistedSnapshot = await lockedDb.transaction(
            async (tx): Promise<PersistedSnapshot> => {
              const inserted = await tx
                .insert(sourceSnapshots)
                .values({
                  sourceId: row.sourceId,
                  fetchedAt: fetchResult.fetchedAt,
                  url: fetchResult.finalUrl,
                  httpStatus: fetchResult.httpStatus,
                  contentHash: fetchResult.contentHash,
                  rawObjectKey,
                  normalizedText: fetchResult.normalizedText,
                  idempotencyKey,
                  createdAt: fetchResult.fetchedAt,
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
                    lastRunAt: fetchResult.fetchedAt,
                    updatedAt: fetchResult.fetchedAt,
                  })
                  .where(eq(monitorJobs.id, row.monitorJobId));
                // The loser's raw object (only when its bytes differ from the
                // winner's) is content-addressed and intentionally left in place:
                // deleting it could remove an object referenced by another
                // concurrent snapshot with identical bytes. Such orphans are
                // immutable and harmless; stats always report the winner's key.
                const enqueue = await enqueueChangeDetectInTx(tx, winner.id, row.sourceId);
                return {
                  duplicate: true,
                  snapshotId: winner.id,
                  rawObjectKey: winner.rawObjectKey,
                  enqueue,
                };
              }

              await tx
                .update(sources)
                .set({
                  lastCheckedAt: fetchResult.fetchedAt,
                  lastSuccessAt: fetchResult.fetchedAt,
                  updatedAt: fetchResult.fetchedAt,
                })
                .where(eq(sources.id, row.sourceId));
              await tx
                .update(monitorJobs)
                .set({
                  lastRunId: context.jobRunId,
                  lastRunAt: fetchResult.fetchedAt,
                  updatedAt: fetchResult.fetchedAt,
                })
                .where(eq(monitorJobs.id, row.monitorJobId));
              // Snapshot and its change_detect job commit atomically: a stored
              // snapshot always has a queued detection job, and a failed enqueue
              // rolls the snapshot back instead of leaving it unprocessed forever.
              const enqueue = await enqueueChangeDetectInTx(tx, insertedRow.id, row.sourceId);
              return {
                duplicate: false,
                snapshotId: insertedRow.id,
                rawObjectKey,
                enqueue,
              };
            },
          );
          return { result: fetchResult, persisted: persistedSnapshot };
        }));
      } catch (error) {
        await recordAttemptWithoutSnapshot({
          monitorJobId: row.monitorJobId,
          sourceId: row.sourceId,
          jobRunId: context.jobRunId,
          at: runtime.now(),
        });
        throw error;
      }

      if (persisted.duplicate) {
        return {
          stats: {
            sourceId: row.sourceId,
            monitorJobId: row.monitorJobId,
            duplicate: true,
            snapshotId: persisted.snapshotId,
            rawObjectKey: persisted.rawObjectKey,
            ...(persisted.enqueue.queueJobId
              ? { changeDetectQueueJobId: persisted.enqueue.queueJobId }
              : {}),
            ...(persisted.enqueue.existingState
              ? { changeDetectJobState: persisted.enqueue.existingState }
              : {}),
            ...(persisted.enqueue.requeued ? { changeDetectJobRequeued: true } : {}),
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
          ...(persisted.enqueue.queueJobId
            ? { changeDetectQueueJobId: persisted.enqueue.queueJobId }
            : {}),
          ...(persisted.enqueue.existingState
            ? { changeDetectJobState: persisted.enqueue.existingState }
            : {}),
          ...(persisted.enqueue.requeued ? { changeDetectJobRequeued: true } : {}),
        } satisfies SourceMonitorStats,
      };
    },
  };
}
