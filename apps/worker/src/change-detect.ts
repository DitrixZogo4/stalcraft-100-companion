import type { DbClient } from "@stalcraft/db/client";
import {
  changeEvents,
  claimSources,
  reviewItems,
  sourceSnapshots,
  sources,
} from "@stalcraft/db/schema";
import { computeSnapshotDiff } from "@stalcraft/sources";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { enqueueImpactAnalyzeInTx, type EnqueueImpactAnalyzeResult } from "./impact-analyze.ts";
import type { Logger } from "./logger.ts";
import { CHANGE_DETECT_QUEUE } from "./queues.ts";
import type { TrackedJobDefinition } from "./run-job.ts";

export interface ChangeDetectJobData {
  readonly snapshotId: string;
  readonly sourceId: string;
}

/** A payload/state error that retrying cannot fix. */
export class PermanentChangeDetectError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PermanentChangeDetectError";
    this.code = code;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseChangeDetectJobData(data: unknown): ChangeDetectJobData {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new PermanentChangeDetectError(
      "invalid_payload",
      "change_detect payload must be an object.",
    );
  }
  const record = data as Record<string, unknown>;
  const snapshotId = record.snapshotId;
  const sourceId = record.sourceId;
  if (typeof snapshotId !== "string" || !UUID_PATTERN.test(snapshotId)) {
    throw new PermanentChangeDetectError(
      "invalid_payload",
      "change_detect payload.snapshotId must be a UUID.",
    );
  }
  if (typeof sourceId !== "string" || !UUID_PATTERN.test(sourceId)) {
    throw new PermanentChangeDetectError(
      "invalid_payload",
      "change_detect payload.sourceId must be a UUID.",
    );
  }
  return { snapshotId, sourceId };
}

export function shouldRetryChangeDetectError(error: unknown): boolean {
  if (error instanceof PermanentChangeDetectError) {
    return false;
  }
  // Unknown errors (DB connectivity, lock timeouts, serialization failures) are transient.
  return true;
}

export interface ChangeDetectDeps {
  readonly client: DbClient;
  readonly logger?: Logger;
  readonly now?: () => Date;
  /**
   * Optional pg-boss instance. When provided, `impact_analyze` is enqueued in
   * the same transaction that stores the change event (T-703). Tests that run
   * detection directly without a queue omit it.
   */
  readonly boss?: PgBoss;
}

export interface ChangeDetectStats {
  readonly sourceId: string;
  readonly snapshotId: string;
  readonly skipped?: boolean;
  readonly reason?: string;
  readonly baseline?: boolean;
  readonly changed?: boolean;
  readonly duplicate?: boolean;
  readonly previousSnapshotId?: string;
  readonly changeEventId?: string;
  readonly severity?: string;
  readonly changeType?: string;
  readonly addedLines?: number;
  readonly removedLines?: number;
  readonly linkedClaims?: number;
  readonly reviewItemsCreated?: number;
  readonly reviewItemsExisting?: number;
  readonly impactAnalyzeQueueJobId?: string;
  readonly impactAnalyzeJobState?: string;
  readonly impactAnalyzeJobRequeued?: boolean;
}

function impactEnqueueStats(enqueue: EnqueueImpactAnalyzeResult): {
  readonly impactAnalyzeQueueJobId?: string;
  readonly impactAnalyzeJobState?: string;
  readonly impactAnalyzeJobRequeued?: boolean;
} {
  return {
    ...(enqueue.queueJobId ? { impactAnalyzeQueueJobId: enqueue.queueJobId } : {}),
    ...(enqueue.existingState ? { impactAnalyzeJobState: enqueue.existingState } : {}),
    ...(enqueue.requeued ? { impactAnalyzeJobRequeued: true } : {}),
  };
}

/**
 * T-702 change detection over stored snapshots.
 *
 * For a snapshot, detection compares it with the immediately preceding
 * snapshot of the same source in deterministic order `(fetched_at, id)`:
 * - no previous snapshot -> baseline, no event;
 * - identical normalized text -> no event;
 * - missing normalized text -> skipped, no event (never a false event);
 * - changed text -> one `change_events` row (unique per snapshot_id) with a
 *   bounded structured diff and conservative `info` severity (T-702 only
 *   proves text changed; game impact is not guessed), plus one `review_items`
 *   row per claim linked to the source via `claim_sources`.
 *
 * Ordering under parallel polling: `source_monitor` holds a shared PostgreSQL
 * advisory lock on `(hashtext('stalcraft.source_order'), hashtext(sourceId))`
 * from before the HTTP fetch until after its snapshot transaction commits.
 * This transaction takes the matching exclusive advisory lock before selecting
 * the previous snapshot, so it waits until every in-flight poll of the same
 * source has committed or failed. By then every snapshot with an earlier
 * `fetched_at` is already stored, and the previous-snapshot query
 * `(fetched_at, id)` always finds the true predecessor regardless of the
 * completion order of parallel HTTP/S3 operations and pg-boss delivery. The
 * exclusive lock also serializes concurrent detection for the same source; the
 * unique indexes on `change_events` (snapshot_id) and on `review_items`
 * (entity, change_event_id) keep redelivery and concurrency idempotent.
 * `detected_at` remains the snapshot's `fetched_at`, so out-of-order detection
 * delivery still yields chronological events.
 */
export function createChangeDetectDefinition(
  deps: ChangeDetectDeps,
): TrackedJobDefinition<ChangeDetectJobData> {
  const { client, logger, boss } = deps;
  const now = deps.now ?? (() => new Date());

  return {
    queueName: CHANGE_DETECT_QUEUE,
    jobType: "change_detect",
    parse: parseChangeDetectJobData,
    shouldRetry: shouldRetryChangeDetectError,
    async execute(data, context) {
      return client.db.transaction(async (tx) => {
        // Serialize change detection per source for the duration of the
        // transaction AND wait for all in-flight source_monitor polls of this
        // source (shared holders of the same key) to finish, so every snapshot
        // with an earlier fetched_at is committed before choosing the previous
        // snapshot.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext('stalcraft.source_order'), hashtext(${data.sourceId}::text))`,
        );

        const [snapshot] = await tx
          .select({
            id: sourceSnapshots.id,
            sourceId: sourceSnapshots.sourceId,
            fetchedAt: sourceSnapshots.fetchedAt,
            normalizedText: sourceSnapshots.normalizedText,
          })
          .from(sourceSnapshots)
          .where(eq(sourceSnapshots.id, data.snapshotId))
          .limit(1);

        if (!snapshot) {
          return {
            status: "skipped",
            stats: {
              skipped: true,
              reason: "snapshot_not_found",
              sourceId: data.sourceId,
              snapshotId: data.snapshotId,
            } satisfies ChangeDetectStats,
          };
        }
        if (snapshot.sourceId !== data.sourceId) {
          throw new PermanentChangeDetectError(
            "source_mismatch",
            "change_detect payload.sourceId does not match source_snapshots.source_id.",
          );
        }

        const [source] = await tx
          .select({ id: sources.id, code: sources.code })
          .from(sources)
          .where(eq(sources.id, snapshot.sourceId))
          .limit(1);
        if (!source) {
          return {
            status: "skipped",
            stats: {
              skipped: true,
              reason: "source_not_found",
              sourceId: data.sourceId,
              snapshotId: snapshot.id,
            } satisfies ChangeDetectStats,
          };
        }

        const [existingEvent] = await tx
          .select({ id: changeEvents.id, severity: changeEvents.severity })
          .from(changeEvents)
          .where(eq(changeEvents.snapshotId, snapshot.id))
          .limit(1);
        if (existingEvent) {
          const impactEnqueue = boss
            ? await enqueueImpactAnalyzeInTx(
                tx,
                boss,
                {
                  changeEventId: existingEvent.id,
                  sourceId: snapshot.sourceId,
                  snapshotId: snapshot.id,
                },
                logger,
              )
            : {};
          logger?.info("change_detect_duplicate", {
            sourceId: snapshot.sourceId,
            snapshotId: snapshot.id,
            changeEventId: existingEvent.id,
            jobRunId: context.jobRunId,
          });
          return {
            stats: {
              sourceId: snapshot.sourceId,
              snapshotId: snapshot.id,
              duplicate: true,
              changed: true,
              changeEventId: existingEvent.id,
              severity: existingEvent.severity,
              ...impactEnqueueStats(impactEnqueue),
            } satisfies ChangeDetectStats,
          };
        }

        // Preceding snapshot of the same source in deterministic (fetched_at, id) order.
        const [previous] = await tx
          .select({
            id: sourceSnapshots.id,
            normalizedText: sourceSnapshots.normalizedText,
          })
          .from(sourceSnapshots)
          .where(
            and(
              eq(sourceSnapshots.sourceId, snapshot.sourceId),
              or(
                lt(sourceSnapshots.fetchedAt, snapshot.fetchedAt),
                and(
                  eq(sourceSnapshots.fetchedAt, snapshot.fetchedAt),
                  lt(sourceSnapshots.id, snapshot.id),
                ),
              ),
            ),
          )
          .orderBy(desc(sourceSnapshots.fetchedAt), desc(sourceSnapshots.id))
          .limit(1);

        if (!previous) {
          logger?.info("change_detect_baseline", {
            sourceId: snapshot.sourceId,
            snapshotId: snapshot.id,
            jobRunId: context.jobRunId,
          });
          return {
            stats: {
              sourceId: snapshot.sourceId,
              snapshotId: snapshot.id,
              baseline: true,
              changed: false,
            } satisfies ChangeDetectStats,
          };
        }

        const diffResult = computeSnapshotDiff(previous.normalizedText, snapshot.normalizedText);
        if (diffResult.status === "unavailable") {
          const reason =
            diffResult.reason === "previous_missing"
              ? "previous_normalized_text_missing"
              : "current_normalized_text_missing";
          logger?.info("change_detect_skipped", {
            sourceId: snapshot.sourceId,
            snapshotId: snapshot.id,
            previousSnapshotId: previous.id,
            reason,
            jobRunId: context.jobRunId,
          });
          return {
            status: "skipped",
            stats: {
              skipped: true,
              reason,
              changed: false,
              sourceId: snapshot.sourceId,
              snapshotId: snapshot.id,
              previousSnapshotId: previous.id,
            } satisfies ChangeDetectStats,
          };
        }
        if (diffResult.status === "unchanged") {
          return {
            stats: {
              sourceId: snapshot.sourceId,
              snapshotId: snapshot.id,
              previousSnapshotId: previous.id,
              changed: false,
            } satisfies ChangeDetectStats,
          };
        }

        const diff = diffResult.diff;
        const addedLines = diff.summary.addedLines;
        const removedLines = diff.summary.removedLines;
        // T-702 detects only that normalized text changed; it does not infer
        // game meaning, so the lowest (conservative) severity is used.
        const severity = "info" as const;
        const summary = `Source ${source.code} changed: added ${addedLines} line(s), removed ${removedLines} line(s)`;
        const detectedAt = snapshot.fetchedAt;

        const insertedEvents = await tx
          .insert(changeEvents)
          .values({
            sourceId: snapshot.sourceId,
            snapshotId: snapshot.id,
            previousSnapshotId: previous.id,
            severity,
            summary,
            diff,
            detectedAt,
            status: "new",
          })
          .onConflictDoNothing({ target: changeEvents.snapshotId })
          .returning({ id: changeEvents.id });

        const insertedEvent = insertedEvents[0];
        if (!insertedEvent) {
          const [winner] = await tx
            .select({ id: changeEvents.id, severity: changeEvents.severity })
            .from(changeEvents)
            .where(eq(changeEvents.snapshotId, snapshot.id))
            .limit(1);
          if (!winner) {
            throw new Error("change_detect change_events conflict winner was not found.");
          }
          const impactEnqueue = boss
            ? await enqueueImpactAnalyzeInTx(
                tx,
                boss,
                {
                  changeEventId: winner.id,
                  sourceId: snapshot.sourceId,
                  snapshotId: snapshot.id,
                },
                logger,
              )
            : {};
          return {
            stats: {
              sourceId: snapshot.sourceId,
              snapshotId: snapshot.id,
              duplicate: true,
              changed: true,
              changeEventId: winner.id,
              severity: winner.severity,
              ...impactEnqueueStats(impactEnqueue),
            } satisfies ChangeDetectStats,
          };
        }

        // MVP review scope: claims actually linked to the changed source via claim_sources.
        const linkedClaims = await tx
          .selectDistinct({ claimId: claimSources.claimId })
          .from(claimSources)
          .where(eq(claimSources.sourceId, snapshot.sourceId))
          .orderBy(claimSources.claimId);

        const createdAt = now();
        const reason = `Source ${source.code} changed (added ${addedLines}, removed ${removedLines} lines): review linked claim`;
        let reviewItemsCreated = 0;
        for (const linked of linkedClaims) {
          const inserted = await tx
            .insert(reviewItems)
            .values({
              changeEventId: insertedEvent.id,
              reason,
              status: "open",
              claimId: linked.claimId,
              createdAt,
            })
            .onConflictDoNothing()
            .returning({ id: reviewItems.id });
          if (inserted.length > 0) {
            reviewItemsCreated += 1;
          }
        }

        const reviewItemsExisting = linkedClaims.length - reviewItemsCreated;
        // Enqueue impact analysis in the same transaction: a stored change
        // event always has a queued analysis job, and a failed enqueue rolls
        // the event and review items back instead of leaving them unanalyzed.
        const impactEnqueue = boss
          ? await enqueueImpactAnalyzeInTx(
              tx,
              boss,
              {
                changeEventId: insertedEvent.id,
                sourceId: snapshot.sourceId,
                snapshotId: snapshot.id,
              },
              logger,
            )
          : {};
        logger?.info("change_detected", {
          sourceId: snapshot.sourceId,
          snapshotId: snapshot.id,
          previousSnapshotId: previous.id,
          changeEventId: insertedEvent.id,
          changeType: diff.changeType,
          severity,
          addedLines,
          removedLines,
          linkedClaims: linkedClaims.length,
          reviewItemsCreated,
          reviewItemsExisting,
          jobRunId: context.jobRunId,
        });

        return {
          stats: {
            sourceId: snapshot.sourceId,
            snapshotId: snapshot.id,
            previousSnapshotId: previous.id,
            changed: true,
            changeEventId: insertedEvent.id,
            severity,
            changeType: diff.changeType,
            addedLines,
            removedLines,
            linkedClaims: linkedClaims.length,
            reviewItemsCreated,
            reviewItemsExisting,
            ...impactEnqueueStats(impactEnqueue),
          } satisfies ChangeDetectStats,
        };
      });
    },
  };
}
