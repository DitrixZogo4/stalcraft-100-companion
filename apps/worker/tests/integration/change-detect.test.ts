import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import {
  createAdapterRuntime,
  createSourceAdapterRegistry,
  type AdapterRuntime,
} from "@stalcraft/sources";
import { createChangeDetectDefinition } from "../../src/change-detect.ts";
import { loadWorkerConfig, type WorkerConfig } from "../../src/config.ts";
import { processTrackedJob } from "../../src/run-job.ts";
import {
  CHANGE_DETECT_QUEUE,
  CHANGE_DETECT_QUEUE_OPTIONS,
  SOURCE_MONITOR_QUEUE,
  SOURCE_MONITOR_QUEUE_OPTIONS,
} from "../../src/queues.ts";
import type { SnapshotStorage } from "../../src/s3.ts";
import { createSourceMonitorDefinition } from "../../src/source-monitor.ts";
import { createPgBoss, createWorker } from "../../src/worker.ts";
import {
  createCapturingLogger,
  createTestClient,
  dropPgBossSchema,
  getTestDatabaseUrl,
  resetWorkerTestDatabase,
  waitFor,
} from "../helpers.ts";
import {
  insertTestSource,
  listJobRuns,
  startFixtureServer,
  type FixtureServer,
} from "./support.ts";

const BASE_TIME = new Date("2026-12-17T10:00:00.000Z");
const at = (minutes: number): Date => new Date(BASE_TIME.getTime() + minutes * 60_000);
const SENSITIVE_MARKER = "T702_SENSITIVE_RAW_BODY_MARKER";

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function withTimeout(promise: Promise<void>, ms: number, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms} ms waiting for ${label}`));
    }, ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

interface EventRow extends Record<string, unknown> {
  id: string;
  source_id: string;
  snapshot_id: string;
  previous_snapshot_id: string | null;
  severity: string;
  summary: string;
  diff: Record<string, unknown>;
  detected_at: Date;
  status: string;
}

interface ReviewItemRow extends Record<string, unknown> {
  id: string;
  change_event_id: string | null;
  reason: string;
  status: string;
  assigned_to: string | null;
  resolution_note: string | null;
  created_at: Date;
  resolved_at: Date | null;
  claim_id: string | null;
  quest_id: string | null;
  quest_step_id: string | null;
  quest_edge_id: string | null;
  step_condition_id: string | null;
  dialogue_option_id: string | null;
  guide_id: string | null;
  map_marker_id: string | null;
  reward_campaign_id: string | null;
}

describe("T-702 change detection and review items on PostgreSQL 18", () => {
  let client: DbClient;
  let testDatabaseUrl: string;
  let baseSourceId: string;
  let questRevisionId: string;
  let counter = 0;
  let fixture: FixtureServer | null = null;

  async function q<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const result = await client.pool.query<T>(text, params);
    return result.rows;
  }

  async function q1<T extends Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T> {
    const rows = await q<T>(text, params);
    const row = rows[0];
    if (!row) {
      throw new Error(`Expected a row for query: ${text}`);
    }
    return row;
  }

  async function createSource(code?: string): Promise<{ sourceId: string; code: string }> {
    counter += 1;
    const actualCode = code ?? `t702_src_${counter}`;
    const { sourceId } = await insertTestSource(client, {
      code: actualCode,
      url: `https://fixture.invalid/${actualCode}`,
      createMonitorJob: false,
    });
    return { sourceId, code: actualCode };
  }

  async function insertSnapshot(input: {
    sourceId: string;
    fetchedAt: Date;
    normalizedText: string | null;
    id?: string;
    idempotencyKey?: string;
  }): Promise<{ id: string; fetchedAt: Date }> {
    counter += 1;
    const params = [
      input.sourceId,
      input.fetchedAt,
      `https://fixture.invalid/snapshot/${counter}`,
      `t702-hash-${counter}`,
      `t702/raw/${counter}.raw`,
      input.normalizedText,
      input.idempotencyKey ?? `t702:idempotency:${counter}`,
    ];
    const rows = input.id
      ? await q<{ id: string; fetched_at: Date }>(
          `insert into source_snapshots
             (id, source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text, idempotency_key, created_at)
           values ($1, $2, $3, $4, 200, $5, $6, $7, $8, $3)
           returning id, fetched_at`,
          [input.id, ...params],
        )
      : await q<{ id: string; fetched_at: Date }>(
          `insert into source_snapshots
             (source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text, idempotency_key, created_at)
           values ($1, $2, $3, 200, $4, $5, $6, $7, $2)
           returning id, fetched_at`,
          params,
        );
    const row = rows[0]!;
    return { id: row.id, fetchedAt: row.fetched_at };
  }

  async function createClaim(): Promise<string> {
    counter += 1;
    const row = await q1<{ id: string }>(
      `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
       values ($1, '{"fixture":true}'::jsonb, 'unconfirmed', $2, now(), now())
       returning id`,
      [`t702.claim.${counter}`, questRevisionId],
    );
    return row.id;
  }

  async function linkClaimToSource(
    claimId: string,
    sourceId: string,
    snapshotId: string | null,
  ): Promise<void> {
    counter += 1;
    await q(
      `insert into claim_sources (claim_id, source_id, snapshot_id, url, seen_at)
       values ($1, $2, $3, $4, now())`,
      [claimId, sourceId, snapshotId, `https://fixture.invalid/evidence/${counter}`],
    );
  }

  async function runDetect(
    job: { id: string; snapshotId: string; sourceId: string; retryCount?: number },
    options: { logger?: ReturnType<typeof createCapturingLogger>["logger"] } = {},
  ): Promise<void> {
    const capturing = options.logger ? null : createCapturingLogger();
    const logger = options.logger ?? capturing!.logger;
    const definition = createChangeDetectDefinition({ client, logger });
    await processTrackedJob(client, logger, definition, {
      id: job.id,
      data: { snapshotId: job.snapshotId, sourceId: job.sourceId },
      retryCount: job.retryCount ?? 0,
    });
  }

  async function listEvents(sourceId: string): Promise<EventRow[]> {
    return q<EventRow>(
      "select * from change_events where source_id = $1 order by detected_at asc, id asc",
      [sourceId],
    );
  }

  async function listReviewItems(changeEventId: string): Promise<ReviewItemRow[]> {
    return q<ReviewItemRow>(
      "select * from review_items where change_event_id = $1 order by claim_id nulls last, id",
      [changeEventId],
    );
  }

  function createLoopbackRuntime(): AdapterRuntime {
    return createAdapterRuntime({
      http: { allowPrivateNetwork: true, rateLimitPerMinute: 600 },
    });
  }

  function createWorkerConfig(overrides: Record<string, string> = {}): WorkerConfig {
    return loadWorkerConfig({
      DATABASE_URL: testDatabaseUrl,
      WORKER_SMOKE_JOB: "false",
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
      ...overrides,
    });
  }

  beforeAll(async () => {
    testDatabaseUrl = getTestDatabaseUrl();
    client = await createTestClient();
    await resetWorkerTestDatabase(client);

    const base = await createSource("t702_base");
    baseSourceId = base.sourceId;
    const quest = await q1<{ id: string }>(
      `insert into quests (slug, quest_type, created_at, updated_at)
       values ('t702-quest', 'main', now(), now())
       returning id`,
    );
    const revision = await q1<{ id: string }>(
      `insert into quest_revisions (quest_id, revision_no, source_id, created_at, title)
       values ($1, 1, $2, now(), 'T-702 fixture quest')
       returning id`,
      [quest.id, baseSourceId],
    );
    questRevisionId = revision.id;
  });

  afterAll(async () => {
    if (fixture) {
      await fixture.close();
    }
    await dropPgBossSchema(client).catch(() => {});
    await closeDbClient(client);
  });

  it("treats the first snapshot as baseline and creates no change event", async () => {
    const source = await createSource();
    const snapshot = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "fixture baseline line\n",
    });

    await runDetect({
      id: "t702-baseline-job",
      snapshotId: snapshot.id,
      sourceId: source.sourceId,
    });

    expect(await listEvents(source.sourceId)).toHaveLength(0);
    const runs = await listJobRuns(client, "t702-baseline-job");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      job_type: "change_detect",
      monitor_job_id: null,
      queue_job_id: "t702-baseline-job",
      status: "ok",
      error: null,
    });
    expect(runs[0]!.stats).toMatchObject({
      sourceId: source.sourceId,
      snapshotId: snapshot.id,
      baseline: true,
      changed: false,
    });
  });

  it("creates exactly one change event with a bounded structured diff when content changes", async () => {
    const source = await createSource();
    const first = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "line one\nline two\n",
    });
    const second = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(5),
      normalizedText: "line one\nline two changed\nline three\n",
    });

    await runDetect({ id: "t702-change-1", snapshotId: first.id, sourceId: source.sourceId });
    await runDetect({ id: "t702-change-2", snapshotId: second.id, sourceId: source.sourceId });

    const events = await listEvents(source.sourceId);
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.source_id).toBe(source.sourceId);
    expect(event.snapshot_id).toBe(second.id);
    expect(event.previous_snapshot_id).toBe(first.id);
    expect(event.severity).toBe("info");
    expect(event.status).toBe("new");
    expect(event.detected_at.toISOString()).toBe(second.fetchedAt.toISOString());
    expect(event.summary).toBe(`Source ${source.code} changed: added 2 line(s), removed 1 line(s)`);
    expect(event.diff).toMatchObject({
      version: 1,
      algorithm: "line-diff-v1",
      changeType: "modified",
      summary: {
        previousChars: "line one\nline two\n".length,
        currentChars: "line one\nline two changed\nline three\n".length,
        previousLines: 3,
        currentLines: 4,
        addedLines: 2,
        removedLines: 1,
      },
      added: [
        { line: 2, text: "line two changed" },
        { line: 3, text: "line three" },
      ],
      removed: [{ line: 2, text: "line two" }],
      truncated: { added: false, removed: false, reasons: [] },
    });

    const runs = await listJobRuns(client, "t702-change-2");
    expect(runs[0]!.status).toBe("ok");
    expect(runs[0]!.stats).toMatchObject({
      sourceId: source.sourceId,
      snapshotId: second.id,
      previousSnapshotId: first.id,
      changed: true,
      changeEventId: event.id,
      severity: "info",
      changeType: "modified",
      addedLines: 2,
      removedLines: 1,
    });

    // Re-running detection for the same snapshot is idempotent.
    await runDetect({
      id: "t702-change-2-repeat",
      snapshotId: second.id,
      sourceId: source.sourceId,
    });
    expect(await listEvents(source.sourceId)).toHaveLength(1);
    const repeatRuns = await listJobRuns(client, "t702-change-2-repeat");
    expect(repeatRuns[0]!.status).toBe("ok");
    expect(repeatRuns[0]!.stats).toMatchObject({
      duplicate: true,
      changed: true,
      changeEventId: event.id,
    });
  });

  it("creates no event for identical content and skips safely when normalized_text is missing", async () => {
    const identicalSource = await createSource();
    const identicalA = await insertSnapshot({
      sourceId: identicalSource.sourceId,
      fetchedAt: at(0),
      normalizedText: "same normalized text\n",
    });
    const identicalB = await insertSnapshot({
      sourceId: identicalSource.sourceId,
      fetchedAt: at(1),
      normalizedText: "same normalized text\n",
    });
    await runDetect({
      id: "t702-identical-a",
      snapshotId: identicalA.id,
      sourceId: identicalSource.sourceId,
    });
    await runDetect({
      id: "t702-identical-b",
      snapshotId: identicalB.id,
      sourceId: identicalSource.sourceId,
    });
    expect(await listEvents(identicalSource.sourceId)).toHaveLength(0);
    const identicalRuns = await listJobRuns(client, "t702-identical-b");
    expect(identicalRuns[0]!.stats).toMatchObject({
      changed: false,
      snapshotId: identicalB.id,
      previousSnapshotId: identicalA.id,
    });

    const missingSource = await createSource();
    const missing0 = await insertSnapshot({
      sourceId: missingSource.sourceId,
      fetchedAt: at(0),
      normalizedText: null,
    });
    const missing1 = await insertSnapshot({
      sourceId: missingSource.sourceId,
      fetchedAt: at(1),
      normalizedText: "text arrives\n",
    });
    const missing2 = await insertSnapshot({
      sourceId: missingSource.sourceId,
      fetchedAt: at(2),
      normalizedText: null,
    });
    const missing3 = await insertSnapshot({
      sourceId: missingSource.sourceId,
      fetchedAt: at(3),
      normalizedText: "text again\n",
    });
    const missing4 = await insertSnapshot({
      sourceId: missingSource.sourceId,
      fetchedAt: at(4),
      normalizedText: "text again v2\n",
    });

    await runDetect({
      id: "t702-missing-0",
      snapshotId: missing0.id,
      sourceId: missingSource.sourceId,
    });
    await runDetect({
      id: "t702-missing-1",
      snapshotId: missing1.id,
      sourceId: missingSource.sourceId,
    });
    await runDetect({
      id: "t702-missing-2",
      snapshotId: missing2.id,
      sourceId: missingSource.sourceId,
    });
    await runDetect({
      id: "t702-missing-3",
      snapshotId: missing3.id,
      sourceId: missingSource.sourceId,
    });
    expect(await listEvents(missingSource.sourceId)).toHaveLength(0);

    const baselineRun = await listJobRuns(client, "t702-missing-0");
    expect(baselineRun[0]!.status).toBe("ok");
    expect(baselineRun[0]!.stats).toMatchObject({ baseline: true });
    const previousMissing = await listJobRuns(client, "t702-missing-1");
    expect(previousMissing[0]!.status).toBe("skipped");
    expect(previousMissing[0]!.stats).toMatchObject({
      skipped: true,
      reason: "previous_normalized_text_missing",
    });
    const currentMissing = await listJobRuns(client, "t702-missing-2");
    expect(currentMissing[0]!.status).toBe("skipped");
    expect(currentMissing[0]!.stats).toMatchObject({
      skipped: true,
      reason: "current_normalized_text_missing",
    });
    const previousMissingAgain = await listJobRuns(client, "t702-missing-3");
    expect(previousMissingAgain[0]!.status).toBe("skipped");
    expect(previousMissingAgain[0]!.stats).toMatchObject({
      reason: "previous_normalized_text_missing",
    });

    await runDetect({
      id: "t702-missing-4",
      snapshotId: missing4.id,
      sourceId: missingSource.sourceId,
    });
    const events = await listEvents(missingSource.sourceId);
    expect(events).toHaveLength(1);
    expect(events[0]!.snapshot_id).toBe(missing4.id);
    expect(events[0]!.previous_snapshot_id).toBe(missing3.id);
  });

  it("compares only snapshots of the same source", async () => {
    const sourceA = await createSource();
    const sourceB = await createSource();
    const a1 = await insertSnapshot({
      sourceId: sourceA.sourceId,
      fetchedAt: at(0),
      normalizedText: "alpha\n",
    });
    const a2 = await insertSnapshot({
      sourceId: sourceA.sourceId,
      fetchedAt: at(1),
      normalizedText: "alpha changed\n",
    });
    const b1 = await insertSnapshot({
      sourceId: sourceB.sourceId,
      fetchedAt: at(0),
      normalizedText: "beta\n",
    });
    const b2 = await insertSnapshot({
      sourceId: sourceB.sourceId,
      fetchedAt: at(1),
      normalizedText: "beta\n",
    });

    await runDetect({ id: "t702-src-a1", snapshotId: a1.id, sourceId: sourceA.sourceId });
    await runDetect({ id: "t702-src-b1", snapshotId: b1.id, sourceId: sourceB.sourceId });
    await runDetect({ id: "t702-src-b2", snapshotId: b2.id, sourceId: sourceB.sourceId });
    await runDetect({ id: "t702-src-a2", snapshotId: a2.id, sourceId: sourceA.sourceId });

    const eventsA = await listEvents(sourceA.sourceId);
    expect(eventsA).toHaveLength(1);
    expect(eventsA[0]!.previous_snapshot_id).toBe(a1.id);
    expect(await listEvents(sourceB.sourceId)).toHaveLength(0);
    const b1Run = await listJobRuns(client, "t702-src-b1");
    expect(b1Run[0]!.stats).toMatchObject({ baseline: true });
    const b2Run = await listJobRuns(client, "t702-src-b2");
    expect(b2Run[0]!.stats).toMatchObject({ changed: false, previousSnapshotId: b1.id });
  });

  it("creates review items only for claims actually linked to the changed source", async () => {
    const source = await createSource();
    const otherSource = await createSource();
    const first = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "fixture claim line\n",
    });
    const second = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(5),
      normalizedText: "fixture claim line changed\n",
    });

    const linkedViaSnapshot = await createClaim();
    const linkedWithoutSnapshot = await createClaim();
    const linkedToOtherSource = await createClaim();
    const unlinkedClaim = await createClaim();
    await linkClaimToSource(linkedViaSnapshot, source.sourceId, first.id);
    await linkClaimToSource(linkedWithoutSnapshot, source.sourceId, null);
    await linkClaimToSource(linkedToOtherSource, otherSource.sourceId, null);

    await runDetect({ id: "t702-claims-1", snapshotId: first.id, sourceId: source.sourceId });
    await runDetect({ id: "t702-claims-2", snapshotId: second.id, sourceId: source.sourceId });

    const events = await listEvents(source.sourceId);
    expect(events).toHaveLength(1);
    const event = events[0]!;
    const reviewItems = await listReviewItems(event.id);
    expect(reviewItems).toHaveLength(2);
    expect(reviewItems.map((item) => item.claim_id).sort()).toEqual(
      [linkedViaSnapshot, linkedWithoutSnapshot].sort(),
    );
    for (const item of reviewItems) {
      expect(item.change_event_id).toBe(event.id);
      expect(item.status).toBe("open");
      expect(item.reason).toBe(
        `Source ${source.code} changed (added 1, removed 1 lines): review linked claim`,
      );
      expect(item.assigned_to).toBeNull();
      expect(item.resolution_note).toBeNull();
      expect(item.resolved_at).toBeNull();
      expect(item.created_at).toBeInstanceOf(Date);
      expect(item.quest_id).toBeNull();
      expect(item.quest_step_id).toBeNull();
      expect(item.quest_edge_id).toBeNull();
      expect(item.step_condition_id).toBeNull();
      expect(item.dialogue_option_id).toBeNull();
      expect(item.guide_id).toBeNull();
      expect(item.map_marker_id).toBeNull();
      expect(item.reward_campaign_id).toBeNull();
    }
    expect(reviewItems.some((item) => item.claim_id === linkedToOtherSource)).toBe(false);
    expect(reviewItems.some((item) => item.claim_id === unlinkedClaim)).toBe(false);

    const runs = await listJobRuns(client, "t702-claims-2");
    expect(runs[0]!.stats).toMatchObject({
      linkedClaims: 2,
      reviewItemsCreated: 2,
      reviewItemsExisting: 0,
    });

    // Re-detection does not duplicate review items.
    await runDetect({
      id: "t702-claims-2-repeat",
      snapshotId: second.id,
      sourceId: source.sourceId,
    });
    expect(await listReviewItems(event.id)).toHaveLength(2);
    const repeatRuns = await listJobRuns(client, "t702-claims-2-repeat");
    expect(repeatRuns[0]!.stats).toMatchObject({ duplicate: true, changeEventId: event.id });
  });

  it("orders snapshots with equal fetched_at deterministically by id", async () => {
    const sourceForward = await createSource();
    const oldForward = await insertSnapshot({
      id: "00000000-0000-7000-8000-0000000000a1",
      sourceId: sourceForward.sourceId,
      fetchedAt: at(10),
      normalizedText: "tie old\n",
    });
    const newForward = await insertSnapshot({
      id: "00000000-0000-7000-8000-0000000000a2",
      sourceId: sourceForward.sourceId,
      fetchedAt: at(10),
      normalizedText: "tie new\n",
    });
    await runDetect({
      id: "t702-tie-forward-new",
      snapshotId: newForward.id,
      sourceId: sourceForward.sourceId,
    });
    await runDetect({
      id: "t702-tie-forward-old",
      snapshotId: oldForward.id,
      sourceId: sourceForward.sourceId,
    });

    const sourceReverse = await createSource();
    const oldReverse = await insertSnapshot({
      id: "00000000-0000-7000-8000-0000000000b1",
      sourceId: sourceReverse.sourceId,
      fetchedAt: at(10),
      normalizedText: "tie old\n",
    });
    const newReverse = await insertSnapshot({
      id: "00000000-0000-7000-8000-0000000000b2",
      sourceId: sourceReverse.sourceId,
      fetchedAt: at(10),
      normalizedText: "tie new\n",
    });
    await runDetect({
      id: "t702-tie-reverse-old",
      snapshotId: oldReverse.id,
      sourceId: sourceReverse.sourceId,
    });
    await runDetect({
      id: "t702-tie-reverse-new",
      snapshotId: newReverse.id,
      sourceId: sourceReverse.sourceId,
    });

    for (const [source, oldSnapshot, newSnapshot, order] of [
      [sourceForward, oldForward, newForward, "forward"],
      [sourceReverse, oldReverse, newReverse, "reverse"],
    ] as const) {
      const events = await listEvents(source.sourceId);
      expect(events, order).toHaveLength(1);
      expect(events[0]!.snapshot_id).toBe(newSnapshot.id);
      expect(events[0]!.previous_snapshot_id).toBe(oldSnapshot.id);
      expect(events[0]!.diff).toMatchObject({
        changeType: "modified",
        removed: [{ line: 1, text: "tie old" }],
        added: [{ line: 1, text: "tie new" }],
      });
    }
    const forwardOldRun = await listJobRuns(client, "t702-tie-forward-old");
    expect(forwardOldRun[0]!.stats).toMatchObject({ baseline: true });
    const reverseOldRun = await listJobRuns(client, "t702-tie-reverse-old");
    expect(reverseOldRun[0]!.stats).toMatchObject({ baseline: true });
  });

  it("keeps correct chronology when a newer snapshot is processed before older ones", async () => {
    const source = await createSource();
    const claimId = await createClaim();
    const s0 = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "v0\n",
    });
    const s1 = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(10),
      normalizedText: "v1\n",
    });
    const s2 = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(20),
      normalizedText: "v2\n",
    });
    await linkClaimToSource(claimId, source.sourceId, s0.id);

    // Process in reverse order: S2, then S1, then S0.
    await runDetect({ id: "t702-ooo-s2", snapshotId: s2.id, sourceId: source.sourceId });
    await runDetect({ id: "t702-ooo-s1", snapshotId: s1.id, sourceId: source.sourceId });
    await runDetect({ id: "t702-ooo-s0", snapshotId: s0.id, sourceId: source.sourceId });

    const events = await listEvents(source.sourceId);
    expect(events).toHaveLength(2);
    const [event1, event2] = events;
    expect(event1!.snapshot_id).toBe(s1.id);
    expect(event1!.previous_snapshot_id).toBe(s0.id);
    expect(event1!.detected_at.toISOString()).toBe(s1.fetchedAt.toISOString());
    expect(event2!.snapshot_id).toBe(s2.id);
    expect(event2!.previous_snapshot_id).toBe(s1.id);
    expect(event2!.detected_at.toISOString()).toBe(s2.fetchedAt.toISOString());
    expect(event1!.detected_at.getTime()).toBeLessThan(event2!.detected_at.getTime());

    // Each event gets its own review item for the linked claim.
    expect(await listReviewItems(event1!.id)).toHaveLength(1);
    expect(await listReviewItems(event2!.id)).toHaveLength(1);
    const baseline = await listJobRuns(client, "t702-ooo-s0");
    expect(baseline[0]!.stats).toMatchObject({ baseline: true, changed: false });
  });

  it("prevents duplicate events and review items under concurrent processing", async () => {
    const source = await createSource();
    const claimId = await createClaim();
    const first = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "concurrent base\n",
    });
    const second = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(1),
      normalizedText: "concurrent changed\n",
    });
    await linkClaimToSource(claimId, source.sourceId, first.id);
    await runDetect({ id: "t702-conc-base", snapshotId: first.id, sourceId: source.sourceId });

    await Promise.all([
      runDetect({ id: "t702-conc-a", snapshotId: second.id, sourceId: source.sourceId }),
      runDetect({ id: "t702-conc-b", snapshotId: second.id, sourceId: source.sourceId }),
    ]);

    const events = await listEvents(source.sourceId);
    expect(events).toHaveLength(1);
    const reviewItems = await listReviewItems(events[0]!.id);
    expect(reviewItems).toHaveLength(1);
    expect(reviewItems[0]!.claim_id).toBe(claimId);

    const runs = [
      ...(await listJobRuns(client, "t702-conc-a")),
      ...(await listJobRuns(client, "t702-conc-b")),
    ];
    expect(runs).toHaveLength(2);
    expect(runs.every((run) => run.status === "ok")).toBe(true);
    const createdCount = runs.reduce(
      (sum, run) =>
        sum + Number((run.stats as { reviewItemsCreated?: number }).reviewItemsCreated ?? 0),
      0,
    );
    expect(createdCount).toBe(1);
    expect(
      runs.filter((run) => (run.stats as { duplicate?: boolean }).duplicate === true),
    ).toHaveLength(1);
  });

  it("keeps redelivery and retries idempotent and records every attempt in job_runs", async () => {
    const source = await createSource();
    const claimId = await createClaim();
    const first = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "retry base\n",
    });
    const second = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(1),
      normalizedText: "retry changed\n",
    });
    await linkClaimToSource(claimId, source.sourceId, first.id);
    await runDetect({ id: "t702-retry-base", snapshotId: first.id, sourceId: source.sourceId });

    await runDetect({
      id: "t702-retry-job",
      snapshotId: second.id,
      sourceId: source.sourceId,
      retryCount: 0,
    });
    await runDetect({
      id: "t702-retry-job",
      snapshotId: second.id,
      sourceId: source.sourceId,
      retryCount: 1,
    });

    const events = await listEvents(source.sourceId);
    expect(events).toHaveLength(1);
    expect(await listReviewItems(events[0]!.id)).toHaveLength(1);
    const runs = await listJobRuns(client, "t702-retry-job");
    expect(runs).toHaveLength(2);
    expect(runs.every((run) => run.status === "ok")).toBe(true);
    expect(runs.some((run) => (run.stats as { duplicate?: boolean }).duplicate === true)).toBe(
      true,
    );
  });

  it("rolls back a failed detection transaction and succeeds on retry without duplicates", async () => {
    const source = await createSource("t702_fail_once");
    const claimId = await createClaim();
    const first = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "failure base\n",
    });
    const second = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(1),
      normalizedText: "failure changed\n",
    });
    await linkClaimToSource(claimId, source.sourceId, first.id);
    await runDetect({ id: "t702-fail-base", snapshotId: first.id, sourceId: source.sourceId });

    await q(`
      create or replace function public.t702_fail_review_insert() returns trigger as $$
      begin
        raise exception 'injected review_items failure' using errcode = 'check_violation';
      end;
      $$ language plpgsql
    `);
    await q(
      `create trigger t702_fail_review_insert_trg
         before insert on review_items
         for each row execute function public.t702_fail_review_insert()`,
    );
    try {
      await expect(
        runDetect({
          id: "t702-fail-job",
          snapshotId: second.id,
          sourceId: source.sourceId,
          retryCount: 0,
        }),
      ).rejects.toThrow(/review_items/);
      // The whole detection transaction rolled back: no event, no review item.
      expect(await listEvents(source.sourceId)).toHaveLength(0);
      const failedRuns = await listJobRuns(client, "t702-fail-job");
      expect(failedRuns).toHaveLength(1);
      expect(failedRuns[0]!.status).toBe("error");
      expect(failedRuns[0]!.error).toMatch(/review_items/);
    } finally {
      await q("drop trigger if exists t702_fail_review_insert_trg on review_items");
      await q("drop function if exists public.t702_fail_review_insert()");
    }

    await runDetect({
      id: "t702-fail-job",
      snapshotId: second.id,
      sourceId: source.sourceId,
      retryCount: 1,
    });
    const events = await listEvents(source.sourceId);
    expect(events).toHaveLength(1);
    expect(events[0]!.snapshot_id).toBe(second.id);
    expect(await listReviewItems(events[0]!.id)).toHaveLength(1);
    const runs = await listJobRuns(client, "t702-fail-job");
    expect(runs).toHaveLength(2);
    expect(runs.map((run) => run.status).sort()).toEqual(["error", "ok"]);
  });

  it("classifies permanent payload errors without retry and skips unknown snapshots", async () => {
    const { logger, logs } = createCapturingLogger();
    const definition = createChangeDetectDefinition({ client, logger });
    const source = await createSource();
    const snapshot = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "payload fixture\n",
    });
    const otherSource = await createSource();

    // Malformed payload: recorded as error, not rethrown (no pg-boss retry).
    await processTrackedJob(client, logger, definition, {
      id: "t702-invalid-payload",
      data: { snapshotId: "not-a-uuid", sourceId: source.sourceId },
      retryCount: 0,
    });
    const invalidRuns = await listJobRuns(client, "t702-invalid-payload");
    expect(invalidRuns).toHaveLength(1);
    expect(invalidRuns[0]!.status).toBe("error");
    expect(invalidRuns[0]!.error).toMatch(/snapshotId must be a UUID/);
    const permanentLog = logs.find(
      (entry) => entry.record.event === "job_failed" && entry.record.permanent === true,
    );
    expect(permanentLog).toBeDefined();

    // Source mismatch is permanent as well.
    await processTrackedJob(client, logger, definition, {
      id: "t702-source-mismatch",
      data: { snapshotId: snapshot.id, sourceId: otherSource.sourceId },
      retryCount: 0,
    });
    const mismatchRuns = await listJobRuns(client, "t702-source-mismatch");
    expect(mismatchRuns[0]!.status).toBe("error");
    expect(mismatchRuns[0]!.error).toMatch(/does not match source_snapshots\.source_id/);

    // Unknown snapshot is skipped without an event.
    await processTrackedJob(client, logger, definition, {
      id: "t702-missing-snapshot",
      data: {
        snapshotId: "01890000-0000-7000-8000-00000000dead",
        sourceId: source.sourceId,
      },
      retryCount: 0,
    });
    const missingRuns = await listJobRuns(client, "t702-missing-snapshot");
    expect(missingRuns[0]!.status).toBe("skipped");
    expect(missingRuns[0]!.stats).toMatchObject({ reason: "snapshot_not_found" });
    expect(await listEvents(source.sourceId)).toHaveLength(0);
  });

  it("logs only safe metadata during change detection", async () => {
    const source = await createSource();
    const claimId = await createClaim();
    const first = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "log fixture base\n",
    });
    const second = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(1),
      normalizedText: `log fixture ${SENSITIVE_MARKER} changed\n`,
    });
    await linkClaimToSource(claimId, source.sourceId, first.id);
    await runDetect({ id: "t702-log-base", snapshotId: first.id, sourceId: source.sourceId });

    const { logger, logs } = createCapturingLogger();
    await runDetect(
      { id: "t702-log-changed", snapshotId: second.id, sourceId: source.sourceId },
      { logger },
    );
    const detected = logs.find((entry) => entry.record.event === "change_detected");
    expect(detected).toBeDefined();
    expect(detected!.record).toMatchObject({
      sourceId: source.sourceId,
      snapshotId: second.id,
      previousSnapshotId: first.id,
      severity: "info",
      changeType: "modified",
      addedLines: 1,
      removedLines: 1,
      linkedClaims: 1,
      reviewItemsCreated: 1,
    });
    expect(detected!.record.changeEventId).toEqual(expect.any(String));
    const serialized = logs.map((entry) => entry.line).join("\n");
    expect(serialized).not.toContain(SENSITIVE_MARKER);
    expect(serialized).not.toContain("log fixture");
  });

  it("runs change_detect through the pg-boss worker queue and records job_runs", async () => {
    const source = await createSource();
    const first = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "worker queue fixture\n",
    });
    const snapshot = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(1),
      normalizedText: "worker queue fixture changed\n",
    });
    const config = createWorkerConfig();
    const boss = createPgBoss(config);
    const { logger, logs } = createCapturingLogger();
    const worker = createWorker({ config, logger, client, boss });
    try {
      await worker.start();
      expect(worker.isStarted()).toBe(true);

      const startup = logs.find((entry) => entry.record.event === "startup");
      expect(startup?.record.queues).toEqual([
        "worker_smoke",
        "source_monitor",
        "change_detect",
        "impact_analyze",
        "backup",
        "exbo_item_preview",
        "exbo_item_apply",
      ]);

      const queueRow = await q1<{ name: string; retry_limit: number; retry_delay: number }>(
        "select name, retry_limit, retry_delay from pgboss.queue where name = $1",
        [CHANGE_DETECT_QUEUE],
      );
      expect(queueRow).toMatchObject({
        name: "change_detect",
        retry_limit: CHANGE_DETECT_QUEUE_OPTIONS.retryLimit,
        retry_delay: CHANGE_DETECT_QUEUE_OPTIONS.retryDelay,
      });

      const jobId = await boss.send(CHANGE_DETECT_QUEUE, {
        snapshotId: snapshot.id,
        sourceId: source.sourceId,
      });
      expect(jobId).toEqual(expect.any(String));

      const events = await waitFor(async () => {
        const rows = await listEvents(source.sourceId);
        return rows.length === 1 ? rows : null;
      });
      expect(events[0]!.snapshot_id).toBe(snapshot.id);
      expect(events[0]!.previous_snapshot_id).toBe(first.id);

      const runs = await waitFor(async () => {
        const rows = (await listJobRuns(client, jobId!)).filter((run) => run.status === "ok");
        return rows.length === 1 ? rows : null;
      });
      expect(runs[0]).toMatchObject({
        job_type: "change_detect",
        queue_job_id: jobId,
        status: "ok",
      });
      expect(runs[0]!.stats).toMatchObject({
        snapshotId: snapshot.id,
        previousSnapshotId: first.id,
        sourceId: source.sourceId,
        changed: true,
        changeEventId: events[0]!.id,
      });

      const jobRow = await q1<{ state: string; name: string }>(
        "select state, name from pgboss.job where id::text = $1",
        [jobId],
      );
      expect(jobRow).toMatchObject({ state: "completed", name: "change_detect" });
    } finally {
      await worker.stop("test_cleanup").catch(() => {});
      await dropPgBossSchema(client).catch(() => {});
    }
  });

  it("enqueues change_detect atomically with snapshots and recovers repeated polls", async () => {
    const config = createWorkerConfig();
    const boss = createPgBoss(config);
    await boss.start();
    await boss.createQueue(SOURCE_MONITOR_QUEUE, SOURCE_MONITOR_QUEUE_OPTIONS);
    await boss.createQueue(CHANGE_DETECT_QUEUE, CHANGE_DETECT_QUEUE_OPTIONS);

    const storageObjects = new Map<string, Buffer>();
    const storage: SnapshotStorage = {
      putObject: async (key, body) => {
        storageObjects.set(key, body);
      },
      getObject: async (key) => {
        const value = storageObjects.get(key);
        if (!value) {
          throw new Error(`missing test object ${key}`);
        }
        return value;
      },
    };
    fixture = await startFixtureServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("T702 source monitor fixture body\r\n");
    });
    const { logger } = createCapturingLogger();
    const runtime = createLoopbackRuntime();
    const registry = createSourceAdapterRegistry();

    const definitionWithBoss = createSourceMonitorDefinition({
      client,
      storage,
      boss,
      logger,
      runtime,
      registry,
    });
    const definitionWithoutBoss = createSourceMonitorDefinition({
      client,
      storage,
      boss: null,
      logger,
      runtime,
      registry,
    });

    try {
      // 1) Normal path: snapshot and change_detect job commit atomically.
      const sourceOk = await insertTestSource(client, {
        code: "t702_sm_ok",
        url: `${fixture.url}/ok`,
        scheduleCron: "*/5 * * * *",
      });
      await processTrackedJob(client, logger, definitionWithBoss, {
        id: "t702-sm-ok",
        data: { monitorJobId: sourceOk.monitorJobId, sourceId: sourceOk.sourceId },
        retryCount: 0,
      });
      const snapshotsOk = await q<{ id: string }>(
        "select id from source_snapshots where source_id = $1",
        [sourceOk.sourceId],
      );
      expect(snapshotsOk).toHaveLength(1);
      const snapshotOkId = snapshotsOk[0]!.id;
      const jobOk = await q1<{
        id: string;
        name: string;
        state: string;
        data: Record<string, unknown>;
      }>("select id::text as id, name, state, data from pgboss.job where id::text = $1", [
        snapshotOkId,
      ]);
      expect(jobOk).toMatchObject({ name: "change_detect", state: "created" });
      expect(jobOk.data).toMatchObject({
        snapshotId: snapshotOkId,
        sourceId: sourceOk.sourceId,
      });
      const okRuns = await listJobRuns(client, "t702-sm-ok");
      expect(okRuns[0]!.stats).toMatchObject({
        duplicate: false,
        snapshotId: snapshotOkId,
        changeDetectQueueJobId: snapshotOkId,
      });

      // The enqueued job can be processed end to end.
      await runDetect({ id: snapshotOkId, snapshotId: snapshotOkId, sourceId: sourceOk.sourceId });
      const okDetectRuns = await listJobRuns(client, snapshotOkId);
      expect(okDetectRuns[0]!.stats).toMatchObject({ baseline: true });

      // 2) Enqueue failure rolls the snapshot back; retry persists both atomically.
      const sourceFail = await insertTestSource(client, {
        code: "t702_sm_enqueue_fail",
        url: `${fixture.url}/fail`,
        scheduleCron: "*/5 * * * *",
      });
      const failingBoss = {
        send: async () => {
          throw new Error("injected enqueue failure");
        },
      } as unknown as PgBoss;
      const definitionWithFailingBoss = createSourceMonitorDefinition({
        client,
        storage,
        boss: failingBoss,
        logger,
        runtime,
        registry,
      });
      await expect(
        processTrackedJob(client, logger, definitionWithFailingBoss, {
          id: "t702-sm-enqueue-fail",
          data: { monitorJobId: sourceFail.monitorJobId, sourceId: sourceFail.sourceId },
          retryCount: 0,
        }),
      ).rejects.toThrow(/injected enqueue failure/);
      expect(
        await q("select id from source_snapshots where source_id = $1", [sourceFail.sourceId]),
      ).toHaveLength(0);
      const failRuns = await listJobRuns(client, "t702-sm-enqueue-fail");
      expect(failRuns).toHaveLength(1);
      expect(failRuns[0]!.status).toBe("error");
      expect(failRuns[0]!.error).toMatch(/injected enqueue failure/);

      await processTrackedJob(client, logger, definitionWithBoss, {
        id: "t702-sm-enqueue-fail",
        data: { monitorJobId: sourceFail.monitorJobId, sourceId: sourceFail.sourceId },
        retryCount: 1,
      });
      const snapshotsFail = await q<{ id: string }>(
        "select id from source_snapshots where source_id = $1",
        [sourceFail.sourceId],
      );
      expect(snapshotsFail).toHaveLength(1);
      const failJobRow = await q1<{ name: string }>(
        "select name from pgboss.job where id::text = $1",
        [snapshotsFail[0]!.id],
      );
      expect(failJobRow.name).toBe("change_detect");

      // 3) Repeated source_monitor with an already stored snapshot must not skip detection.
      const sourceRepeat = await insertTestSource(client, {
        code: "t702_sm_repeat",
        url: `${fixture.url}/repeat`,
        scheduleCron: "*/5 * * * *",
      });
      await processTrackedJob(client, logger, definitionWithoutBoss, {
        id: "t702-sm-repeat",
        data: { monitorJobId: sourceRepeat.monitorJobId, sourceId: sourceRepeat.sourceId },
        retryCount: 0,
      });
      const snapshotsRepeat = await q<{ id: string }>(
        "select id from source_snapshots where source_id = $1",
        [sourceRepeat.sourceId],
      );
      expect(snapshotsRepeat).toHaveLength(1);
      const repeatSnapshotId = snapshotsRepeat[0]!.id;
      expect(
        await q("select id from pgboss.job where id::text = $1", [repeatSnapshotId]),
      ).toHaveLength(0);

      await processTrackedJob(client, logger, definitionWithBoss, {
        id: "t702-sm-repeat",
        data: { monitorJobId: sourceRepeat.monitorJobId, sourceId: sourceRepeat.sourceId },
        retryCount: 1,
      });
      const repeatRuns = await listJobRuns(client, "t702-sm-repeat");
      expect(repeatRuns).toHaveLength(2);
      expect(repeatRuns[1]!.status).toBe("ok");
      expect(repeatRuns[1]!.stats).toMatchObject({
        duplicate: true,
        snapshotId: repeatSnapshotId,
        changeDetectQueueJobId: repeatSnapshotId,
      });
      const repeatJob = await q1<{ name: string; state: string }>(
        "select name, state from pgboss.job where id::text = $1",
        [repeatSnapshotId],
      );
      expect(repeatJob).toMatchObject({ name: "change_detect", state: "created" });
    } finally {
      await boss.stop({ graceful: true, timeout: 5000, close: true }).catch(() => {});
      if (fixture) {
        await fixture.close();
        fixture = null;
      }
      await dropPgBossSchema(client).catch(() => {});
    }
  });

  it("orders change_events by fetched_at across parallel polls with delayed S3 uploads", async () => {
    const config = createWorkerConfig();
    const boss = createPgBoss(config);
    await boss.start();
    await boss.createQueue(SOURCE_MONITOR_QUEUE, SOURCE_MONITOR_QUEUE_OPTIONS);
    await boss.createQueue(CHANGE_DETECT_QUEUE, CHANGE_DETECT_QUEUE_OPTIONS);

    const clientA = await createTestClient();
    const clientB = await createTestClient();
    const { logger, logs } = createCapturingLogger();
    const storageObjects = new Map<string, Buffer>();
    let putHook: ((body: Buffer) => Promise<void>) | null = null;
    const storage: SnapshotStorage = {
      async putObject(key, body) {
        if (putHook) {
          await putHook(body);
        }
        storageObjects.set(key, body);
      },
      async getObject(key) {
        const value = storageObjects.get(key);
        if (!value) {
          throw new Error(`missing test object ${key}`);
        }
        return value;
      },
    };
    let currentNow = at(0);
    const runtime = createAdapterRuntime({
      http: { allowPrivateNetwork: true, rateLimitPerMinute: 600 },
      now: () => currentNow,
    });
    const pendingBodies: string[] = [];
    fixture = await startFixtureServer((_request, response) => {
      const body = pendingBodies.shift();
      if (body === undefined) {
        response.writeHead(500, { "content-type": "text/plain" });
        response.end("no fixture body");
        return;
      }
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(body);
    });
    const registry = createSourceAdapterRegistry();
    const releases: Deferred[] = [];

    async function expectBlocked(promise: Promise<void>, label: string): Promise<void> {
      const outcome = await Promise.race([
        promise.then(() => "settled" as const),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 250)),
      ]);
      expect(outcome, `${label} must stay blocked until the source order lock is released`).toBe(
        "pending",
      );
    }

    async function runScenario(input: {
      readonly label: string;
      readonly earlierBody: string;
      readonly laterBody: string;
      readonly earlierJobId: string;
      readonly laterJobId: string;
      /** true: earlier snapshot commits first (later PUT delayed); false: later commits first (earlier PUT delayed). */
      readonly earlierCommitsFirst: boolean;
    }): Promise<void> {
      const source = await insertTestSource(client, {
        code: `t702_order_${input.label}`,
        url: `${fixture!.url}/order/${input.label}`,
        scheduleCron: "*/5 * * * *",
      });
      const claimId = await createClaim();
      await linkClaimToSource(claimId, source.sourceId, null);
      pendingBodies.push(input.earlierBody, input.laterBody);
      const earlierRaw = Buffer.from(input.earlierBody, "utf8");
      const laterRaw = Buffer.from(input.laterBody, "utf8");

      const earlierReachedPut = deferred();
      const laterReachedPut = deferred();
      const releaseEarlier = deferred();
      const releaseLater = deferred();
      releases.push(releaseEarlier, releaseLater);
      putHook = async (body) => {
        if (body.equals(earlierRaw)) {
          earlierReachedPut.resolve();
          await releaseEarlier.promise;
          return;
        }
        if (body.equals(laterRaw)) {
          laterReachedPut.resolve();
          if (input.earlierCommitsFirst) {
            await releaseLater.promise;
          }
        }
      };

      const definitionA = createSourceMonitorDefinition({
        client: clientA,
        storage,
        boss,
        logger,
        runtime,
        registry,
      });
      const definitionB = createSourceMonitorDefinition({
        client: clientB,
        storage,
        boss,
        logger,
        runtime,
        registry,
      });
      const detectDefinitionA = createChangeDetectDefinition({ client: clientA, logger });
      const detectDefinitionB = createChangeDetectDefinition({ client: clientB, logger });
      const data = { monitorJobId: source.monitorJobId, sourceId: source.sourceId };

      currentNow = at(0);
      const earlierPoll = processTrackedJob(clientA, logger, definitionA, {
        id: input.earlierJobId,
        data,
        retryCount: 0,
      });
      void earlierPoll.catch(() => {});
      await withTimeout(earlierReachedPut.promise, 10_000, `${input.label}: earlier S3 PUT`);

      currentNow = at(10);
      const laterPoll = processTrackedJob(clientB, logger, definitionB, {
        id: input.laterJobId,
        data,
        retryCount: 0,
      });
      void laterPoll.catch(() => {});
      await withTimeout(laterReachedPut.promise, 10_000, `${input.label}: later S3 PUT`);

      // Both polls are in flight (earlier fetched_at = at(0), later = at(10)),
      // each holding the shared per-source ordering lock on its own DB session.
      let firstDetect: Promise<void>;
      if (input.earlierCommitsFirst) {
        releaseEarlier.resolve();
        await earlierPoll;
        const snapshots = await q<{ id: string; fetched_at: Date }>(
          "select id, fetched_at from source_snapshots where source_id = $1 order by fetched_at asc",
          [source.sourceId],
        );
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]!.fetched_at.toISOString()).toBe(at(0).toISOString());
        // Detection for the earlier snapshot must wait for the later in-flight
        // poll (which still holds the shared lock) before choosing its predecessor.
        firstDetect = processTrackedJob(clientA, logger, detectDefinitionA, {
          id: snapshots[0]!.id,
          data: { snapshotId: snapshots[0]!.id, sourceId: source.sourceId },
          retryCount: 0,
        });
        void firstDetect.catch(() => {});
        await waitFor(async () => {
          const runs = await listJobRuns(client, snapshots[0]!.id);
          return runs.some((run) => run.status === "running") ? runs : null;
        });
        await expectBlocked(firstDetect, `${input.label}: earlier change_detect`);
        expect(await listEvents(source.sourceId)).toHaveLength(0);
        releaseLater.resolve();
        await laterPoll;
      } else {
        await laterPoll;
        const snapshots = await q<{ id: string; fetched_at: Date }>(
          "select id, fetched_at from source_snapshots where source_id = $1 order by fetched_at asc",
          [source.sourceId],
        );
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]!.fetched_at.toISOString()).toBe(at(10).toISOString());
        firstDetect = processTrackedJob(clientB, logger, detectDefinitionB, {
          id: snapshots[0]!.id,
          data: { snapshotId: snapshots[0]!.id, sourceId: source.sourceId },
          retryCount: 0,
        });
        void firstDetect.catch(() => {});
        await waitFor(async () => {
          const runs = await listJobRuns(client, snapshots[0]!.id);
          return runs.some((run) => run.status === "running") ? runs : null;
        });
        await expectBlocked(firstDetect, `${input.label}: later change_detect`);
        expect(await listEvents(source.sourceId)).toHaveLength(0);
        releaseEarlier.resolve();
        await earlierPoll;
      }
      await firstDetect;

      const finalSnapshots = await q<{ id: string; fetched_at: Date }>(
        "select id, fetched_at from source_snapshots where source_id = $1 order by fetched_at asc",
        [source.sourceId],
      );
      expect(finalSnapshots).toHaveLength(2);
      const [earlierSnapshot, laterSnapshot] = finalSnapshots;
      expect(earlierSnapshot!.fetched_at.toISOString()).toBe(at(0).toISOString());
      expect(laterSnapshot!.fetched_at.toISOString()).toBe(at(10).toISOString());

      // Deliver the remaining detection job after both snapshots are committed.
      if (input.earlierCommitsFirst) {
        await runDetect({
          id: laterSnapshot!.id,
          snapshotId: laterSnapshot!.id,
          sourceId: source.sourceId,
        });
      } else {
        await runDetect({
          id: earlierSnapshot!.id,
          snapshotId: earlierSnapshot!.id,
          sourceId: source.sourceId,
        });
      }

      const events = await listEvents(source.sourceId);
      expect(events).toHaveLength(1);
      const [event] = events;
      expect(event!.snapshot_id).toBe(laterSnapshot!.id);
      expect(event!.previous_snapshot_id).toBe(earlierSnapshot!.id);
      expect(event!.detected_at.toISOString()).toBe(at(10).toISOString());
      expect(event!.diff).toMatchObject({
        changeType: "modified",
        summary: { addedLines: 1, removedLines: 1 },
      });
      const reviewItems = await listReviewItems(event!.id);
      expect(reviewItems).toHaveLength(1);
      expect(reviewItems[0]!.claim_id).toBe(claimId);

      const earlierRuns = await listJobRuns(client, earlierSnapshot!.id);
      expect(earlierRuns.some((run) => run.stats.baseline === true)).toBe(true);
      const laterRuns = await listJobRuns(client, laterSnapshot!.id);
      expect(laterRuns.every((run) => run.status === "ok")).toBe(true);
      expect(
        laterRuns.some(
          (run) =>
            run.stats.previousSnapshotId === earlierSnapshot!.id && run.stats.changed === true,
        ),
      ).toBe(true);
      putHook = null;
    }

    try {
      await runScenario({
        label: "later_first",
        earlierBody: "order fixture v1\r\n",
        laterBody: "order fixture v2\r\n",
        earlierJobId: "0a0a0a0a-0000-7000-8000-000000000001",
        laterJobId: "0a0a0a0a-0000-7000-8000-000000000002",
        earlierCommitsFirst: false,
      });
      await runScenario({
        label: "earlier_first",
        earlierBody: "order fixture second case v1\r\n",
        laterBody: "order fixture second case v2\r\n",
        earlierJobId: "0a0a0a0a-0000-7000-8000-000000000003",
        laterJobId: "0a0a0a0a-0000-7000-8000-000000000004",
        earlierCommitsFirst: true,
      });
      expect(logs.some((entry) => entry.record.event === "change_detected")).toBe(true);
    } finally {
      putHook = null;
      for (const release of releases) {
        release.resolve();
      }
      await boss.stop({ graceful: true, timeout: 5000, close: true }).catch(() => {});
      if (fixture) {
        await fixture.close();
        fixture = null;
      }
      await closeDbClient(clientA).catch(() => {});
      await closeDbClient(clientB).catch(() => {});
      await dropPgBossSchema(client).catch(() => {});
    }
  });

  it("recovers a terminally failed change_detect job on a repeated source_monitor poll", async () => {
    const config = createWorkerConfig();
    const boss = createPgBoss(config);
    await boss.start();
    await boss.createQueue(SOURCE_MONITOR_QUEUE, SOURCE_MONITOR_QUEUE_OPTIONS);
    await boss.createQueue(CHANGE_DETECT_QUEUE, CHANGE_DETECT_QUEUE_OPTIONS);

    const storageObjects = new Map<string, Buffer>();
    const storage: SnapshotStorage = {
      async putObject(key, body) {
        storageObjects.set(key, body);
      },
      async getObject(key) {
        const value = storageObjects.get(key);
        if (!value) {
          throw new Error(`missing test object ${key}`);
        }
        return value;
      },
    };
    let requestCount = 0;
    fixture = await startFixtureServer((_request, response) => {
      requestCount += 1;
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(
        requestCount === 1
          ? "T702 failed job base line\r\n"
          : `T702 failed job ${SENSITIVE_MARKER} changed line\r\n`,
      );
    });
    const { logger, logs } = createCapturingLogger();
    const runtime = createLoopbackRuntime();
    const registry = createSourceAdapterRegistry();
    const definition = createSourceMonitorDefinition({
      client,
      storage,
      boss,
      logger,
      runtime,
      registry,
    });
    const source = await insertTestSource(client, {
      code: "t702_sm_failed_job",
      url: `${fixture.url}/failed-job`,
      scheduleCron: "*/5 * * * *",
    });
    const claimId = await createClaim();
    const data = { monitorJobId: source.monitorJobId, sourceId: source.sourceId };
    const pollJobId = "0b0b0b0b-0000-7000-8000-000000000001";
    const poll2JobId = "0b0b0b0b-0000-7000-8000-000000000002";

    try {
      // Poll 1: baseline snapshot S0 with its change_detect job.
      await processTrackedJob(client, logger, definition, { id: pollJobId, data, retryCount: 0 });
      const [s0] = await q<{ id: string }>(
        "select id from source_snapshots where source_id = $1 order by fetched_at asc",
        [source.sourceId],
      );
      expect(s0).toBeDefined();
      await linkClaimToSource(claimId, source.sourceId, s0!.id);
      await runDetect({ id: s0!.id, snapshotId: s0!.id, sourceId: source.sourceId });

      // Poll 2 (new logical poll) creates snapshot S1 and its deterministic job.
      await processTrackedJob(client, logger, definition, { id: poll2JobId, data, retryCount: 0 });
      const snapshots = await q<{ id: string }>(
        "select id from source_snapshots where source_id = $1 order by fetched_at asc",
        [source.sourceId],
      );
      expect(snapshots).toHaveLength(2);
      const s1Id = snapshots[1]!.id;
      const jobState = async () =>
        q1<{ state: string; retry_limit: number; retry_count: number }>(
          "select state, retry_limit, retry_count from pgboss.job where name = $1 and id::text = $2",
          [CHANGE_DETECT_QUEUE, s1Id],
        );
      expect(await jobState()).toMatchObject({
        state: "created",
        retry_limit: CHANGE_DETECT_QUEUE_OPTIONS.retryLimit,
      });

      // Repeated source_monitor while the job is queued: existing job is sufficient.
      await processTrackedJob(client, logger, definition, { id: poll2JobId, data, retryCount: 1 });
      let poll2Runs = await listJobRuns(client, poll2JobId);
      expect(poll2Runs).toHaveLength(2);
      expect(poll2Runs[1]!.stats).toMatchObject({
        duplicate: true,
        snapshotId: s1Id,
        changeDetectQueueJobId: s1Id,
        changeDetectJobState: "created",
      });
      expect(poll2Runs[1]!.stats.changeDetectJobRequeued).toBeUndefined();
      expect((await jobState()).state).toBe("created");

      // Repeated source_monitor while the job is active: still sufficient, no requeue.
      await q(
        "update pgboss.job set state = 'active', started_on = now() where name = $1 and id::text = $2",
        [CHANGE_DETECT_QUEUE, s1Id],
      );
      await processTrackedJob(client, logger, definition, { id: poll2JobId, data, retryCount: 2 });
      poll2Runs = await listJobRuns(client, poll2JobId);
      expect(poll2Runs).toHaveLength(3);
      expect(poll2Runs[2]!.stats).toMatchObject({
        duplicate: true,
        snapshotId: s1Id,
        changeDetectQueueJobId: s1Id,
        changeDetectJobState: "active",
      });
      expect(poll2Runs[2]!.stats.changeDetectJobRequeued).toBeUndefined();

      // Simulate a terminally failed detection job (retries exhausted in pg-boss).
      await q(
        "update pgboss.job set state = 'failed', completed_on = now() where name = $1 and id::text = $2",
        [CHANGE_DETECT_QUEUE, s1Id],
      );
      expect((await jobState()).state).toBe("failed");

      // Repeated source_monitor detects the failed job and re-queues it via boss.retry().
      await processTrackedJob(client, logger, definition, { id: poll2JobId, data, retryCount: 3 });
      poll2Runs = await listJobRuns(client, poll2JobId);
      expect(poll2Runs).toHaveLength(4);
      expect(poll2Runs[3]!.stats).toMatchObject({
        duplicate: true,
        snapshotId: s1Id,
        changeDetectQueueJobId: s1Id,
        changeDetectJobState: "failed",
        changeDetectJobRequeued: true,
      });
      const retried = await jobState();
      expect(retried.state).toBe("retry");
      expect(retried.retry_limit).toBe(CHANGE_DETECT_QUEUE_OPTIONS.retryLimit + 1);
      const retriedLog = logs.find((entry) => entry.record.event === "change_detect_job_retried");
      expect(retriedLog?.record).toMatchObject({
        sourceId: source.sourceId,
        snapshotId: s1Id,
        queueJobId: s1Id,
        previousState: "failed",
      });

      // Repeated poll while the job is pending retry: sufficient, no extra retry.
      await processTrackedJob(client, logger, definition, { id: poll2JobId, data, retryCount: 4 });
      poll2Runs = await listJobRuns(client, poll2JobId);
      expect(poll2Runs[4]!.stats).toMatchObject({
        duplicate: true,
        snapshotId: s1Id,
        changeDetectQueueJobId: s1Id,
        changeDetectJobState: "retry",
      });
      expect(poll2Runs[4]!.stats.changeDetectJobRequeued).toBeUndefined();

      // Process the retried detection job; redelivery must not duplicate events or review items.
      await runDetect({ id: s1Id, snapshotId: s1Id, sourceId: source.sourceId, retryCount: 0 });
      await runDetect({ id: s1Id, snapshotId: s1Id, sourceId: source.sourceId, retryCount: 1 });
      const events = await listEvents(source.sourceId);
      expect(events).toHaveLength(1);
      expect(events[0]!.snapshot_id).toBe(s1Id);
      expect(events[0]!.previous_snapshot_id).toBe(s0!.id);
      expect(await listReviewItems(events[0]!.id)).toHaveLength(1);
      const detectRuns = await listJobRuns(client, s1Id);
      expect(detectRuns).toHaveLength(2);
      expect(detectRuns.map((run) => run.status)).toEqual(["ok", "ok"]);
      expect(detectRuns.filter((run) => run.stats.duplicate === true)).toHaveLength(1);

      // Simulate pg-boss completion; repeated poll sees a completed job (no requeue).
      await q(
        "update pgboss.job set state = 'completed', completed_on = now() where name = $1 and id::text = $2",
        [CHANGE_DETECT_QUEUE, s1Id],
      );
      await processTrackedJob(client, logger, definition, { id: poll2JobId, data, retryCount: 5 });
      poll2Runs = await listJobRuns(client, poll2JobId);
      expect(poll2Runs).toHaveLength(6);
      expect(poll2Runs[5]!.stats).toMatchObject({
        duplicate: true,
        snapshotId: s1Id,
        changeDetectQueueJobId: s1Id,
        changeDetectJobState: "completed",
      });
      expect(poll2Runs[5]!.stats.changeDetectJobRequeued).toBeUndefined();
      expect((await jobState()).state).toBe("completed");
      expect(await listEvents(source.sourceId)).toHaveLength(1);
      expect(await listReviewItems(events[0]!.id)).toHaveLength(1);

      // Safe logs and job_runs: no raw body / sensitive marker.
      const serializedRuns = JSON.stringify([...poll2Runs, ...detectRuns]);
      expect(serializedRuns).not.toContain(SENSITIVE_MARKER);
      const serializedLogs = logs.map((entry) => entry.line).join("\n");
      expect(serializedLogs).not.toContain(SENSITIVE_MARKER);
      expect(serializedLogs).not.toContain("T702 failed job");
    } finally {
      await boss.stop({ graceful: true, timeout: 5000, close: true }).catch(() => {});
      if (fixture) {
        await fixture.close();
        fixture = null;
      }
      await dropPgBossSchema(client).catch(() => {});
    }
  });

  it("enforces review_items CHECK, FK, unique, enum and ON DELETE rules", async () => {
    const source = await createSource();
    const snapshot = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(0),
      normalizedText: "schema fixture\n",
    });
    const event = await q1<{ id: string }>(
      `insert into change_events (source_id, snapshot_id, severity, summary, detected_at)
       values ($1, $2, 'info', 'schema fixture event', now())
       returning id`,
      [source.sourceId, snapshot.id],
    );
    // The change_events snapshot unique index allows at most one event per snapshot.
    await expect(
      q(
        `insert into change_events (source_id, snapshot_id, severity, summary, detected_at)
         values ($1, $2, 'info', 'duplicate snapshot event', now())`,
        [source.sourceId, snapshot.id],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const claimId = await createClaim();
    const otherClaimId = await createClaim();
    const guide = await q1<{ id: string }>(
      `insert into guides (slug, title, guide_type, side_scope, created_at, updated_at)
       values ($1, 'T-702 guide', 'other', 'any', now(), now())
       returning id`,
      [`t702-guide-${++counter}`],
    );
    const account = await q1<{ id: string }>(
      `insert into accounts (email, password_hash, display_name, created_at, updated_at)
       values ($1, 'hash', 'T-702 reviewer', now(), now())
       returning id`,
      [`t702-reviewer-${++counter}@example.invalid`],
    );

    // CHECK: exactly one subject FK.
    await expect(
      q(
        `insert into review_items (change_event_id, reason, created_at)
         values ($1, 'zero subjects', now())`,
        [event.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      q(
        `insert into review_items (change_event_id, reason, claim_id, guide_id, created_at)
         values ($1, 'two subjects', $2, $3, now())`,
        [event.id, claimId, guide.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Invalid FKs are rejected.
    await expect(
      q(
        `insert into review_items (change_event_id, reason, claim_id, created_at)
         values ($1, 'bad claim', $2, now())`,
        [event.id, "01890000-0000-7000-8000-00000000beef"],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      q(
        `insert into review_items (change_event_id, reason, guide_id, created_at)
         values ($1, 'bad guide', $2, now())`,
        [event.id, "01890000-0000-7000-8000-00000000beef"],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      q(
        `insert into review_items (change_event_id, reason, claim_id, created_at)
         values ($1, 'bad event', $2, now())`,
        ["01890000-0000-7000-8000-00000000beef", claimId],
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // Valid typed links: claim and guide.
    const claimItem = await q1<ReviewItemRow>(
      `insert into review_items (change_event_id, reason, claim_id, created_at)
       values ($1, 'claim link', $2, now())
       returning *`,
      [event.id, claimId],
    );
    expect(claimItem.status).toBe("open");
    const guideItem = await q1<ReviewItemRow>(
      `insert into review_items (change_event_id, reason, guide_id, created_at)
       values ($1, 'guide link', $2, now())
       returning *`,
      [event.id, guide.id],
    );
    expect(guideItem.guide_id).toBe(guide.id);
    expect(guideItem.claim_id).toBeNull();

    // Duplicate (change_event, claim) is rejected; other claim or other event is fine.
    await expect(
      q(
        `insert into review_items (change_event_id, reason, claim_id, created_at)
         values ($1, 'duplicate claim link', $2, now())`,
        [event.id, claimId],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await q(
      `insert into review_items (change_event_id, reason, claim_id, created_at)
       values ($1, 'other claim link', $2, now())`,
      [event.id, otherClaimId],
    );
    const otherSnapshot = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: at(1),
      normalizedText: "schema fixture two\n",
    });
    const otherEvent = await q1<{ id: string }>(
      `insert into change_events (source_id, snapshot_id, severity, summary, detected_at)
       values ($1, $2, 'info', 'schema fixture event two', now())
       returning id`,
      [source.sourceId, otherSnapshot.id],
    );
    await q(
      `insert into review_items (change_event_id, reason, claim_id, created_at)
       values ($1, 'same claim other event', $2, now())`,
      [otherEvent.id, claimId],
    );

    // Status enum: all documented values are accepted; unknown values are rejected.
    for (const status of ["open", "in_progress", "resolved", "rejected"]) {
      const statusClaim = await createClaim();
      const row = await q1<{ status: string }>(
        `insert into review_items (change_event_id, reason, claim_id, status, created_at)
         values ($1, 'status check', $2, $3, now())
         returning status`,
        [event.id, statusClaim, status],
      );
      expect(row.status).toBe(status);
    }
    const badStatusClaim = await createClaim();
    await expect(
      q(
        `insert into review_items (change_event_id, reason, claim_id, status, created_at)
         values ($1, 'bad status', $2, 'closed', now())`,
        [event.id, badStatusClaim],
      ),
    ).rejects.toMatchObject({ code: "22P02" });

    // ON DELETE SET NULL for change_event_id and assigned_to; CASCADE for the entity link.
    const eventItem = await q1<ReviewItemRow>(
      `insert into review_items (change_event_id, reason, claim_id, assigned_to, created_at)
       values ($1, 'delete rules', $2, $3, now())
       returning *`,
      [otherEvent.id, otherClaimId, account.id],
    );
    await q("delete from accounts where id = $1", [account.id]);
    const afterAccountDelete = await q1<ReviewItemRow>("select * from review_items where id = $1", [
      eventItem.id,
    ]);
    expect(afterAccountDelete.assigned_to).toBeNull();
    expect(afterAccountDelete.claim_id).toBe(otherClaimId);

    await q("delete from change_events where id = $1", [otherEvent.id]);
    const afterEventDelete = await q1<ReviewItemRow>("select * from review_items where id = $1", [
      eventItem.id,
    ]);
    expect(afterEventDelete.change_event_id).toBeNull();
    expect(afterEventDelete.claim_id).toBe(otherClaimId);

    const cascadeClaim = await createClaim();
    const cascadeItem = await q1<{ id: string }>(
      `insert into review_items (change_event_id, reason, claim_id, created_at)
       values ($1, 'cascade rule', $2, now())
       returning id`,
      [event.id, cascadeClaim],
    );
    await q("delete from claims where id = $1", [cascadeClaim]);
    expect(await q("select id from review_items where id = $1", [cascadeItem.id])).toHaveLength(0);

    // Resolution revision pair CHECK: both NULL or both set.
    const resolutionClaim = await createClaim();
    await expect(
      q(
        `insert into review_items
           (change_event_id, reason, claim_id, resolution_revision_type, created_at)
         values ($1, 'type without id', $2, 'quest', now())`,
        [event.id, resolutionClaim],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      q(
        `insert into review_items
           (change_event_id, reason, claim_id, resolution_revision_id, created_at)
         values ($1, 'id without type', $2, $3, now())`,
        [event.id, resolutionClaim, "01890000-0000-7000-8000-00000000beef"],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const resolvedPair = await q1<{
      resolution_revision_type: string;
      resolution_revision_id: string;
    }>(
      `insert into review_items
         (change_event_id, reason, claim_id, resolution_revision_type, resolution_revision_id, created_at)
       values ($1, 'valid resolution pair', $2, 'quest', $3, now())
       returning resolution_revision_type, resolution_revision_id`,
      [event.id, resolutionClaim, "01890000-0000-7000-8000-00000000beef"],
    );
    expect(resolvedPair).toEqual({
      resolution_revision_type: "quest",
      resolution_revision_id: "01890000-0000-7000-8000-00000000beef",
    });
  });
});
