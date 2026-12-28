import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { createAdapterRuntime, type AdapterRuntime } from "@stalcraft/sources";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWorkerConfig, type WorkerConfig } from "../../src/config.ts";
import { createImpactAnalyzeDefinition } from "../../src/impact-analyze.ts";
import { processTrackedJob } from "../../src/run-job.ts";
import { computeGuideContentHash } from "../../src/revisions.ts";
import { createWorker } from "../../src/worker.ts";
import {
  createCapturingLogger,
  createTestClient,
  dropPgBossSchema,
  getTestDatabaseUrl,
  resetWorkerTestDatabase,
  waitFor,
} from "../helpers.ts";
import {
  getSnapshotRows,
  insertTestSource,
  listJobRuns,
  startFakeS3Server,
  startFixtureServer,
  type FakeS3Server,
  type FixtureServer,
} from "./support.ts";

function createLoopbackRuntime(): AdapterRuntime {
  return createAdapterRuntime({
    http: { allowPrivateNetwork: true, rateLimitPerMinute: 600 },
  });
}

describe("T-801 end-to-end source pipeline on PostgreSQL 18", () => {
  let client: DbClient;
  let testDatabaseUrl: string;
  let fixture: FixtureServer;
  let fakeS3: FakeS3Server;
  let config: WorkerConfig;
  let seedSourceId: string;
  let requestCount = 0;

  const BASELINE_BODY = "T-801 pipeline baseline\r\n";
  const CHANGED_BODY = "T-801 pipeline baseline\r\nT-801 pipeline changed\r\n";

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

  beforeAll(async () => {
    testDatabaseUrl = getTestDatabaseUrl();
    client = await createTestClient();
    await resetWorkerTestDatabase(client);
    seedSourceId = (
      await q1<{ id: string }>("select id from sources where code = 'manual_owner_observation'")
    ).id;
    fakeS3 = await startFakeS3Server();
    fixture = await startFixtureServer((request, response) => {
      if (request.url === "/feed") {
        requestCount += 1;
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        response.end(requestCount === 1 ? BASELINE_BODY : CHANGED_BODY);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    config = loadWorkerConfig({
      DATABASE_URL: testDatabaseUrl,
      WORKER_SMOKE_JOB: "false",
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
      S3_ENDPOINT: fakeS3.endpoint,
      S3_REGION: "us-east-1",
      S3_BUCKET: fakeS3.bucket,
      S3_ACCESS_KEY_ID: "test-access-key",
      S3_SECRET_ACCESS_KEY: "test-secret-key",
      S3_FORCE_PATH_STYLE: "true",
    });
  });

  afterAll(async () => {
    await dropPgBossSchema(client).catch(() => {});
    await fixture.close();
    await fakeS3.close();
    await closeDbClient(client);
  });

  it("runs source_monitor -> change_detect -> impact_analyze through pg-boss without auto-publishing or duplicates", async () => {
    const { sourceId, monitorJobId } = await insertTestSource(client, {
      code: "t801_pipeline",
      url: `${fixture.url}/feed`,
      fetchConfig: { adapter: "http" },
      scheduleCron: "0 0 1 1 *",
    });

    const questId = (
      await q1<{ id: string }>(
        `insert into quests (slug, quest_type, created_at, updated_at)
           values ('t801-pipeline-quest', 'main', now(), now()) returning id`,
      )
    ).id;
    const questRevisionId = (
      await q1<{ id: string }>(
        `insert into quest_revisions (quest_id, revision_no, source_id, created_at, title)
           values ($1, 1, $2, now(), 'T-801 pipeline quest') returning id`,
        [questId, seedSourceId],
      )
    ).id;
    const claimKey = "t801.pipeline.claim";
    const claimId = (
      await q1<{ id: string }>(
        `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
           values ($1, '{"fixture":true}'::jsonb, 'unconfirmed', $2, now(), now()) returning id`,
        [claimKey, questRevisionId],
      )
    ).id;
    await q(
      `insert into claim_sources (claim_id, source_id, snapshot_id, url, seen_at)
         values ($1, $2, null, $3, now())`,
      [claimId, sourceId, `${fixture.url}/evidence`],
    );

    const guideId = (
      await q1<{ id: string }>(
        `insert into guides (slug, title, guide_type, side_scope, created_at, updated_at)
           values ('t801-pipeline-guide', 'T-801 pipeline guide', 'walkthrough', 'any', now(), now())
           returning id`,
      )
    ).id;
    const guideContentSnapshot = {
      title: "T-801 pipeline guide",
      items: [{ position: 0, itemType: "quest", revisionId: questRevisionId }],
    };
    const guideContentHash = computeGuideContentHash(guideContentSnapshot);
    const guideConnection = await client.pool.connect();
    let guideVersionId: string;
    try {
      await guideConnection.query("begin");
      const version = await guideConnection.query<{ id: string }>(
        `insert into guide_versions
             (guide_id, version_no, status, change_summary, content_snapshot, content_hash,
              created_at, source_id)
           values ($1, 1, 'draft', 'initial', $2::jsonb, $3, now(), $4)
           returning id`,
        [guideId, JSON.stringify(guideContentSnapshot), guideContentHash, seedSourceId],
      );
      guideVersionId = version.rows[0]?.id ?? "";
      if (!guideVersionId) throw new Error("T-801 guide fixture did not create its version.");
      await guideConnection.query(
        `insert into guide_version_items (guide_version_id, position, item_type, quest_revision_id)
         values ($1, 0, 'quest', $2)`,
        [guideVersionId, questRevisionId],
      );
      await guideConnection.query("update guide_versions set status = 'in_review' where id = $1", [
        guideVersionId,
      ]);
      await guideConnection.query(
        "update guide_versions set status = 'published', published_at = now() where id = $1",
        [guideVersionId],
      );
      await guideConnection.query("commit");
    } catch (error) {
      await guideConnection.query("rollback");
      throw error;
    } finally {
      guideConnection.release();
    }

    const { logger, logs } = createCapturingLogger();
    const worker = createWorker({
      config,
      logger,
      client,
      adapterRuntime: createLoopbackRuntime(),
    });
    try {
      await worker.start();
      expect(logs.some((entry) => entry.record.event === "startup")).toBe(true);

      // 1) First poll: baseline snapshot + change_detect, no change event.
      const firstQueueJobId = await worker.enqueueSourceMonitorJob(monitorJobId, sourceId);
      const firstMonitorRun = await waitFor(async () => {
        const runs = await listJobRuns(client, firstQueueJobId);
        return runs.find((run) => run.status !== "running") ?? null;
      }, 20_000);
      expect(firstMonitorRun).toMatchObject({ job_type: "source_monitor", status: "ok" });
      const snapshotsAfterFirst = await getSnapshotRows(client, sourceId);
      expect(snapshotsAfterFirst).toHaveLength(1);
      const firstSnapshot = snapshotsAfterFirst[0]!;

      const firstDetectRun = await waitFor(async () => {
        const runs = await listJobRuns(client, firstSnapshot.id);
        return (
          runs.find((run) => run.job_type === "change_detect" && run.status !== "running") ?? null
        );
      }, 20_000);
      expect(firstDetectRun.status).toBe("ok");
      expect(firstDetectRun.stats).toMatchObject({ baseline: true });
      expect(await q("select id from change_events where source_id = $1", [sourceId])).toHaveLength(
        0,
      );
      expect(
        await q("select id from impact_analyses where source_id = $1", [sourceId]),
      ).toHaveLength(0);

      // 2) Second poll: changed content -> one change event -> one impact analysis.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const secondQueueJobId = await worker.enqueueSourceMonitorJob(monitorJobId, sourceId);
      const secondMonitorRun = await waitFor(async () => {
        const runs = await listJobRuns(client, secondQueueJobId);
        return runs.find((run) => run.status !== "running") ?? null;
      }, 20_000);
      expect(secondMonitorRun).toMatchObject({ job_type: "source_monitor", status: "ok" });
      const snapshotsAfterSecond = await getSnapshotRows(client, sourceId);
      expect(snapshotsAfterSecond).toHaveLength(2);
      const secondSnapshot = snapshotsAfterSecond[1]!;
      expect(secondSnapshot.id).not.toBe(firstSnapshot.id);
      expect(secondSnapshot.normalized_text).not.toBe(firstSnapshot.normalized_text);

      const event = await waitFor(async () => {
        const rows = await q<{ id: string; previous_snapshot_id: string | null }>(
          "select id, previous_snapshot_id from change_events where snapshot_id = $1",
          [secondSnapshot.id],
        );
        return rows[0] ?? null;
      }, 30_000);
      expect(event.previous_snapshot_id).toBe(firstSnapshot.id);

      const secondDetectRun = await waitFor(async () => {
        const runs = await listJobRuns(client, secondSnapshot.id);
        return (
          runs.find((run) => run.job_type === "change_detect" && run.status !== "running") ?? null
        );
      }, 30_000);
      expect(secondDetectRun.status).toBe("ok");
      expect(secondDetectRun.stats).toMatchObject({ changeEventId: event.id });

      const analysis = await waitFor(async () => {
        const rows = await q<{
          id: string;
          claims_count: number;
          entities_count: number;
          guides_count: number;
          review_items_created: number;
          review_items_existing: number;
        }>(
          `select id, claims_count, entities_count, guides_count,
                    review_items_created, review_items_existing
               from impact_analyses where change_event_id = $1`,
          [event.id],
        );
        return rows[0] ?? null;
      }, 30_000);
      expect(analysis).toMatchObject({
        claims_count: 1,
        entities_count: 1,
        guides_count: 1,
        review_items_created: 1,
        review_items_existing: 1,
      });

      const impactRun = await waitFor(async () => {
        const runs = await listJobRuns(client, event.id);
        return (
          runs.find((run) => run.job_type === "impact_analyze" && run.status !== "running") ?? null
        );
      }, 30_000);
      expect(impactRun.status).toBe("ok");
      expect(impactRun.error).toBeNull();
      expect(impactRun.stats).toMatchObject({
        changeEventId: event.id,
        sourceId,
        linkedClaims: 1,
        claimsMarked: 1,
        guidesFlagged: 1,
        impactItems: 3,
        reviewItemsCreated: 1,
        reviewItemsExisting: 1,
      });

      // Claim is flagged needs_review with audit; confidence is not auto-confirmed.
      const claim = await q1<{
        needs_review: boolean;
        needs_review_reason: string | null;
        needs_review_change_event_id: string | null;
        confidence: string;
      }>(
        `select needs_review, needs_review_reason, needs_review_change_event_id, confidence
             from claims where id = $1`,
        [claimId],
      );
      expect(claim).toMatchObject({
        needs_review: true,
        needs_review_change_event_id: event.id,
        confidence: "unconfirmed",
      });
      expect(claim.needs_review_reason).toContain(claimKey);

      const history = await q<{ change_event_id: string | null }>(
        "select change_event_id from claim_history where claim_id = $1",
        [claimId],
      );
      expect(history).toEqual([{ change_event_id: event.id }]);

      const reviewItems = await q<{ claim_id: string | null; guide_id: string | null }>(
        "select claim_id, guide_id from review_items where change_event_id = $1",
        [event.id],
      );
      expect(reviewItems).toHaveLength(2);
      expect(reviewItems.some((row) => row.claim_id === claimId)).toBe(true);
      expect(reviewItems.some((row) => row.guide_id === guideId)).toBe(true);

      const impactItems = await q<{ subject_type: string; result: string }>(
        "select subject_type, result from impact_items where change_event_id = $1",
        [event.id],
      );
      expect(impactItems).toHaveLength(3);
      expect(impactItems.find((item) => item.subject_type === "claim")?.result).toBe(
        "needs_review",
      );
      expect(impactItems.find((item) => item.subject_type === "guide")?.result).toBe(
        "needs_review",
      );
      expect(impactItems.find((item) => item.subject_type === "quest")?.result).toBe("recorded");

      // Published guide moves to needs_review without touching content; nothing is auto-published.
      const guideVersion = await q1<{
        status: string;
        content_snapshot: Record<string, unknown>;
        content_hash: string;
        published_at: Date | null;
      }>(
        "select status, content_snapshot, content_hash, published_at from guide_versions where id = $1",
        [guideVersionId],
      );
      expect(guideVersion).toMatchObject({
        status: "needs_review",
        content_snapshot: guideContentSnapshot,
        content_hash: guideContentHash,
      });
      expect(guideVersion.published_at).toBeInstanceOf(Date);
      expect(await q("select id from guide_versions where guide_id = $1", [guideId])).toHaveLength(
        1,
      );
      expect(
        await q("select id from guide_versions where guide_id = $1 and status = 'published'", [
          guideId,
        ]),
      ).toHaveLength(0);
      expect(await q("select id from quest_revisions where quest_id = $1", [questId])).toHaveLength(
        1,
      );

      // Redelivery of impact_analyze is idempotent and recorded as a duplicate attempt.
      await processTrackedJob(client, logger, createImpactAnalyzeDefinition({ client, logger }), {
        id: `${event.id}-redelivery`,
        data: { changeEventId: event.id, sourceId, snapshotId: secondSnapshot.id },
        retryCount: 0,
      });
      const redeliveryRuns = await listJobRuns(client, `${event.id}-redelivery`);
      expect(redeliveryRuns).toHaveLength(1);
      expect(redeliveryRuns[0]).toMatchObject({ job_type: "impact_analyze", status: "ok" });
      expect(redeliveryRuns[0]!.stats).toMatchObject({ duplicate: true });

      // 3) Third poll with identical content: new snapshot, no new event, no duplicates.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const thirdQueueJobId = await worker.enqueueSourceMonitorJob(monitorJobId, sourceId);
      const thirdMonitorRun = await waitFor(async () => {
        const runs = await listJobRuns(client, thirdQueueJobId);
        return runs.find((run) => run.status !== "running") ?? null;
      }, 20_000);
      expect(thirdMonitorRun).toMatchObject({ job_type: "source_monitor", status: "ok" });
      const snapshotsAfterThird = await getSnapshotRows(client, sourceId);
      expect(snapshotsAfterThird).toHaveLength(3);
      const thirdSnapshot = snapshotsAfterThird[2]!;

      const thirdDetectRun = await waitFor(async () => {
        const runs = await listJobRuns(client, thirdSnapshot.id);
        return (
          runs.find((run) => run.job_type === "change_detect" && run.status !== "running") ?? null
        );
      }, 20_000);
      expect(thirdDetectRun.status).toBe("ok");

      expect(await q("select id from change_events where source_id = $1", [sourceId])).toHaveLength(
        1,
      );
      expect(
        await q("select id from impact_analyses where change_event_id = $1", [event.id]),
      ).toHaveLength(1);
      expect(
        await q("select id from review_items where change_event_id = $1", [event.id]),
      ).toHaveLength(2);
      expect(await q("select id from claim_history where claim_id = $1", [claimId])).toHaveLength(
        1,
      );

      const finalClaim = await q1<{ needs_review: boolean; confidence: string }>(
        "select needs_review, confidence from claims where id = $1",
        [claimId],
      );
      expect(finalClaim).toEqual({ needs_review: true, confidence: "unconfirmed" });
      const finalGuide = await q1<{ status: string; content_hash: string }>(
        "select status, content_hash from guide_versions where id = $1",
        [guideVersionId],
      );
      expect(finalGuide).toEqual({ status: "needs_review", content_hash: guideContentHash });

      // job_runs records every hop of the chain successfully with no error attempts.
      const monitorRuns = await Promise.all([
        listJobRuns(client, firstQueueJobId),
        listJobRuns(client, secondQueueJobId),
        listJobRuns(client, thirdQueueJobId),
      ]);
      expect(monitorRuns.flat().map((run) => run.status)).toEqual(["ok", "ok", "ok"]);
      const detectRuns = await Promise.all([
        listJobRuns(client, firstSnapshot.id),
        listJobRuns(client, secondSnapshot.id),
        listJobRuns(client, thirdSnapshot.id),
      ]);
      expect(detectRuns.flat().map((run) => run.job_type)).toEqual([
        "change_detect",
        "change_detect",
        "change_detect",
      ]);
      expect(detectRuns.flat().map((run) => run.status)).toEqual(["ok", "ok", "ok"]);
      const pipelineRuns = [...monitorRuns.flat(), ...detectRuns.flat(), impactRun];
      expect(pipelineRuns.every((run) => run.status === "ok" && run.error === null)).toBe(true);
    } finally {
      await worker.stop("test_cleanup").catch(() => {});
    }
  }, 60_000);
});
