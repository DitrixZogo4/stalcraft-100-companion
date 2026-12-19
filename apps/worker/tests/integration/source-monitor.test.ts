import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import {
  createAdapterRuntime,
  createSourceAdapterRegistry,
  sha256Hex,
  type AdapterRuntime,
} from "@stalcraft/sources";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadWorkerConfig, type WorkerConfig } from "../../src/config.ts";
import { processTrackedJob } from "../../src/run-job.ts";
import { createS3SnapshotStorage, S3StorageError, type SnapshotStorage } from "../../src/s3.ts";
import {
  buildRawObjectKey,
  createSourceMonitorDefinition,
  type SourceMonitorJobData,
} from "../../src/source-monitor.ts";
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

const RAW_FIXTURE = "Hello <b>T-701</b> fixture\r\nline two   \r\n\r\n\r\n";
const RAW_FIXTURE_SECOND = "Second fixture body\r\n";
const NORMALIZED_FIXTURE = "Hello <b>T-701</b> fixture\nline two\n";
const RACE_BODY_WINNER = "Race winner body A\r\n";
const RACE_BODY_LOSER = "Race loser body B\r\n";
const RACE_NORMALIZED_WINNER = "Race winner body A\n";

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

function createWorkerConfig(
  databaseUrl: string,
  s3: FakeS3Server | null,
  overrides: Record<string, string> = {},
): WorkerConfig {
  return loadWorkerConfig({
    DATABASE_URL: databaseUrl,
    WORKER_SMOKE_JOB: "false",
    WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
    ...(s3
      ? {
          S3_ENDPOINT: s3.endpoint,
          S3_REGION: "us-east-1",
          S3_BUCKET: s3.bucket,
          S3_ACCESS_KEY_ID: "test-access-key",
          S3_SECRET_ACCESS_KEY: "test-secret-key",
          S3_FORCE_PATH_STYLE: "true",
        }
      : {}),
    ...overrides,
  });
}

function createLoopbackRuntime(): AdapterRuntime {
  return createAdapterRuntime({
    http: { allowPrivateNetwork: true, rateLimitPerMinute: 600 },
  });
}

describe("T-701 source monitor, scheduler and snapshots on PostgreSQL 18", () => {
  let client: DbClient;
  let testDatabaseUrl: string;
  let fixture: FixtureServer;
  let fakeS3: FakeS3Server;
  let config: WorkerConfig;
  let raceRequestCount = 0;
  const openWorkers: Array<ReturnType<typeof createWorker>> = [];

  beforeAll(async () => {
    testDatabaseUrl = getTestDatabaseUrl();
    client = await createTestClient();
    await resetWorkerTestDatabase(client);
    fakeS3 = await startFakeS3Server();
    fixture = await startFixtureServer((request, response) => {
      if (request.url === "/ok") {
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        response.end(RAW_FIXTURE);
        return;
      }
      if (request.url === "/ok2") {
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        response.end(RAW_FIXTURE_SECOND);
        return;
      }
      if (request.url === "/race") {
        raceRequestCount += 1;
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        response.end(raceRequestCount === 1 ? RACE_BODY_WINNER : RACE_BODY_LOSER);
        return;
      }
      if (request.url === "/missing") {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("not found");
        return;
      }
      if (request.url === "/s503") {
        response.writeHead(503, { "content-type": "text/plain" });
        response.end("unavailable");
        return;
      }
      if (request.url === "/fail-persist") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("persist failure fixture");
        return;
      }
      response.writeHead(404);
      response.end();
    });
    config = createWorkerConfig(testDatabaseUrl, fakeS3);
  });

  afterAll(async () => {
    for (const worker of openWorkers.splice(0)) {
      await worker.stop("test_cleanup").catch(() => {});
    }
    await dropPgBossSchema(client);
    await fixture.close();
    await fakeS3.close();
    await closeDbClient(client);
  });

  beforeEach(async () => {
    for (const worker of openWorkers.splice(0)) {
      await worker.stop("test_cleanup").catch(() => {});
    }
    await client.pool.query(
      "truncate table job_runs, monitor_jobs, source_snapshots restart identity cascade",
    );
    // Migration 0019 forbids physical DELETE of any source row, so test-only
    // fixture cleanup disables the trigger for this single statement.
    await client.pool.query('ALTER TABLE sources DISABLE TRIGGER "sources_no_delete_trg"');
    try {
      await client.pool.query("delete from sources where code like 't701_%'");
    } finally {
      await client.pool.query('ALTER TABLE sources ENABLE TRIGGER "sources_no_delete_trg"');
    }
    await dropPgBossSchema(client);
    fakeS3.clear();
    fixture.requests.length = 0;
    raceRequestCount = 0;
  });

  async function startWorker(
    options: {
      readonly workerConfig?: WorkerConfig;
      readonly runtime?: AdapterRuntime;
      readonly storage?: SnapshotStorage | null;
    } = {},
  ) {
    const { logger, logs } = createCapturingLogger();
    const worker = createWorker({
      config: options.workerConfig ?? config,
      logger,
      client,
      adapterRuntime: options.runtime ?? createLoopbackRuntime(),
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
    });
    await worker.start();
    openWorkers.push(worker);
    return { worker, logs, logger };
  }

  function definitionFor(
    storage: SnapshotStorage | null,
    runtime: AdapterRuntime = createLoopbackRuntime(),
  ) {
    const { logger } = createCapturingLogger();
    return createSourceMonitorDefinition({
      client,
      storage,
      runtime,
      registry: createSourceAdapterRegistry(),
      logger,
    });
  }

  it("syncs schedules from monitor_jobs idempotently, restores them after restart and removes stale ones", async () => {
    const job1 = await insertTestSource(client, {
      code: "t701_sched_1",
      url: `${fixture.url}/ok`,
      scheduleCron: "*/5 * * * *",
      monitorConfig: { timezone: "UTC" },
    });
    const job2 = await insertTestSource(client, {
      code: "t701_sched_2",
      url: `${fixture.url}/ok2`,
      scheduleCron: "0 9 * * *",
      monitorConfig: { timezone: "Europe/Moscow" },
    });
    const job3 = await insertTestSource(client, {
      code: "t701_sched_disabled",
      url: `${fixture.url}/ok`,
      isEnabled: false,
    });
    const job4 = await insertTestSource(client, {
      code: "t701_sched_manual",
      url: "manual://owner-observation",
      fetchConfig: { manual: true },
    });

    const { worker: first, logs: firstLogs } = await startWorker();
    const schedules = await client.pool.query<{
      name: string;
      key: string;
      cron: string;
      timezone: string;
      data: Record<string, unknown>;
    }>(
      "select name, key, cron, timezone, data from pgboss.schedule where name = 'source_monitor' order by key",
    );
    expect(schedules.rows).toHaveLength(2);
    const byKey = new Map(schedules.rows.map((row) => [row.key, row]));
    expect(byKey.get(job1.monitorJobId)).toMatchObject({
      cron: "*/5 * * * *",
      timezone: "UTC",
      data: { monitorJobId: job1.monitorJobId, sourceId: job1.sourceId },
    });
    expect(byKey.get(job2.monitorJobId)).toMatchObject({
      cron: "0 9 * * *",
      timezone: "Europe/Moscow",
      data: { monitorJobId: job2.monitorJobId, sourceId: job2.sourceId },
    });
    expect(byKey.has(job3.monitorJobId)).toBe(false);
    expect(byKey.has(job4.monitorJobId)).toBe(false);

    const nextRuns = await client.pool.query<{ id: string; next_run_at: Date | null }>(
      "select id, next_run_at from monitor_jobs where id = any($1::uuid[])",
      [[job1.monitorJobId, job2.monitorJobId, job3.monitorJobId, job4.monitorJobId]],
    );
    const nextByKey = new Map(nextRuns.rows.map((row) => [row.id, row.next_run_at]));
    expect(nextByKey.get(job1.monitorJobId)).toBeInstanceOf(Date);
    expect(nextByKey.get(job2.monitorJobId)).toBeInstanceOf(Date);
    expect(nextByKey.get(job3.monitorJobId)).toBeNull();
    expect(nextByKey.get(job4.monitorJobId)).toBeNull();
    expect(firstLogs.some((entry) => entry.record.event === "schedules_synced")).toBe(true);

    // Restart: schedules are restored from monitor_jobs without duplicates.
    await first.stop("test_restart");
    const { worker: second, logs: secondLogs } = await startWorker();
    const afterRestart = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from pgboss.schedule where name = 'source_monitor'",
    );
    expect(afterRestart.rows[0]?.count).toBe(2);
    const secondSync = secondLogs.find((entry) => entry.record.event === "schedules_synced");
    expect(secondSync?.record).toMatchObject({
      scheduled: 0,
      updated: 0,
      unscheduled: 0,
      unchanged: 2,
    });
    await second.stop("test_restart2");

    // Simulate lost pg-boss schedule state: the DB is still the source of truth.
    await client.pool.query("delete from pgboss.schedule where name = 'source_monitor'");
    const { worker: third } = await startWorker();
    const restored = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from pgboss.schedule where name = 'source_monitor'",
    );
    expect(restored.rows[0]?.count).toBe(2);
    await third.stop("test_restart3");

    // Disabling and deleting monitor jobs removes their schedules on the next sync.
    await client.pool.query("update monitor_jobs set is_enabled = false where id = $1", [
      job1.monitorJobId,
    ]);
    await client.pool.query("delete from monitor_jobs where id = $1", [job2.monitorJobId]);
    const { worker: fourth } = await startWorker();
    const remaining = await client.pool.query<{ key: string }>(
      "select key from pgboss.schedule where name = 'source_monitor'",
    );
    expect(remaining.rows).toEqual([]);
    const disabledNext = await client.pool.query<{ next_run_at: Date | null }>(
      "select next_run_at from monitor_jobs where id = $1",
      [job1.monitorJobId],
    );
    expect(disabledNext.rows[0]?.next_run_at).toBeNull();
    await fourth.stop("test_restart4");
  });

  it("concurrent worker starts serialize schedule sync and never create duplicates", async () => {
    const job1 = await insertTestSource(client, { code: "t701_conc_1", url: `${fixture.url}/ok` });
    const job2 = await insertTestSource(client, { code: "t701_conc_2", url: `${fixture.url}/ok2` });

    const logsA = createCapturingLogger();
    const logsB = createCapturingLogger();
    const workerA = createWorker({
      config,
      logger: logsA.logger,
      client,
      adapterRuntime: createLoopbackRuntime(),
    });
    const workerB = createWorker({
      config,
      logger: logsB.logger,
      client,
      adapterRuntime: createLoopbackRuntime(),
    });
    openWorkers.push(workerA, workerB);
    await Promise.all([workerA.start(), workerB.start()]);

    const schedules = await client.pool.query<{ key: string }>(
      "select key from pgboss.schedule where name = 'source_monitor' order by key",
    );
    expect(schedules.rows.map((row) => row.key)).toEqual(
      [job1.monitorJobId, job2.monitorJobId].sort(),
    );
    const duplicateCheck = await client.pool.query<{ key: string; count: number }>(
      "select key, count(*)::int as count from pgboss.schedule where name = 'source_monitor' group by key",
    );
    expect(duplicateCheck.rows.every((row) => row.count === 1)).toBe(true);
    expect(logsA.logs.some((entry) => entry.record.event === "schedules_synced")).toBe(true);
    expect(logsB.logs.some((entry) => entry.record.event === "schedules_synced")).toBe(true);
  });

  it("runs a source_monitor job end to end: snapshot row, raw S3 object, timestamps and job_runs link", async () => {
    const { sourceId, monitorJobId } = await insertTestSource(client, {
      code: "t701_e2e",
      url: `${fixture.url}/ok`,
      fetchConfig: { adapter: "http" },
    });
    const { worker } = await startWorker();
    const queueJobId = await worker.enqueueSourceMonitorJob(monitorJobId, sourceId);

    const run = await waitFor(async () => {
      const runs = await listJobRuns(client, queueJobId);
      const row = runs.find((candidate) => candidate.status !== "running");
      return row ?? null;
    }, 20_000);
    expect(run.status).toBe("ok");
    expect(run.job_type).toBe("source_monitor");
    expect(run.monitor_job_id).toBe(monitorJobId);
    expect(run.queue_job_id).toBe(queueJobId);
    expect(run.error).toBeNull();
    expect(run.finished_at).not.toBeNull();

    const snapshots = await getSnapshotRows(client, sourceId);
    expect(snapshots).toHaveLength(1);
    const snapshot = snapshots[0]!;
    expect(snapshot.url).toBe(`${fixture.url}/ok`);
    expect(snapshot.http_status).toBe(200);
    expect(snapshot.content_hash).toBe(sha256Hex(NORMALIZED_FIXTURE));
    expect(snapshot.normalized_text).toBe(NORMALIZED_FIXTURE);
    expect(snapshot.idempotency_key).toBe(`source_monitor:${monitorJobId}:${queueJobId}`);
    expect(snapshot.raw_object_key).toMatch(
      new RegExp(`^source-snapshots/${sourceId}/[0-9a-f]{64}\\.raw$`),
    );
    expect(run.stats).toMatchObject({
      sourceId,
      monitorJobId,
      snapshotId: snapshot.id,
      adapter: "http",
      httpStatus: 200,
      contentHash: snapshot.content_hash,
      rawObjectKey: snapshot.raw_object_key,
      bytes: Buffer.byteLength(RAW_FIXTURE),
      notModified: false,
      duplicate: false,
    });

    // Raw bytes are stored verbatim in S3/MinIO, normalized text is separate.
    const storedRaw = fakeS3.objects.get(snapshot.raw_object_key);
    expect(storedRaw?.equals(Buffer.from(RAW_FIXTURE, "utf8"))).toBe(true);

    const sourceRow = await client.pool.query<{
      last_checked_at: Date | null;
      last_success_at: Date | null;
    }>("select last_checked_at, last_success_at from sources where id = $1", [sourceId]);
    expect(sourceRow.rows[0]?.last_checked_at).not.toBeNull();
    expect(sourceRow.rows[0]?.last_success_at).not.toBeNull();

    const monitorRow = await client.pool.query<{
      last_run_id: string | null;
      last_run_at: Date | null;
    }>("select last_run_id, last_run_at from monitor_jobs where id = $1", [monitorJobId]);
    expect(monitorRow.rows[0]?.last_run_id).toBe(run.id);
    expect(monitorRow.rows[0]?.last_run_at).not.toBeNull();

    const bossJob = await client.pool.query<{ name: string; state: string }>(
      "select name, state from pgboss.job where id::text = $1",
      [queueJobId],
    );
    expect(bossJob.rows[0]).toEqual({ name: "source_monitor", state: "completed" });
  });

  it("does not duplicate snapshots on retries of one logical poll and creates distinct snapshots for different polls", async () => {
    const { sourceId, monitorJobId } = await insertTestSource(client, {
      code: "t701_idem",
      url: `${fixture.url}/ok`,
    });
    const storage = createS3SnapshotStorage(config.s3!);
    const definition = definitionFor(storage);
    const data: SourceMonitorJobData = { monitorJobId, sourceId };
    const queueJobId = "11111111-1111-7111-8111-111111111111";
    const { logger } = createCapturingLogger();

    // Attempt 1 succeeds.
    await processTrackedJob(client, logger, definition, {
      id: queueJobId,
      data,
      retryCount: 0,
    });
    expect(fixture.requests).toHaveLength(1);
    const firstSnapshots = await getSnapshotRows(client, sourceId);
    expect(firstSnapshots).toHaveLength(1);
    const rawKey = firstSnapshots[0]!.raw_object_key;
    expect(fakeS3.putCounts.get(rawKey)).toBe(1);
    expect(fakeS3.objects.get(rawKey)?.equals(Buffer.from(RAW_FIXTURE, "utf8"))).toBe(true);
    const firstSuccessAt = (
      await client.pool.query<{ last_success_at: Date | null }>(
        "select last_success_at from sources where id = $1",
        [sourceId],
      )
    ).rows[0]?.last_success_at;

    // Attempt 2 is a retry of the same pg-boss job (same queueJobId): duplicate, no refetch.
    await processTrackedJob(client, logger, definition, { id: queueJobId, data, retryCount: 1 });
    expect(fixture.requests).toHaveLength(1);
    expect(fakeS3.putCounts.get(rawKey)).toBe(1);
    expect(await getSnapshotRows(client, sourceId)).toHaveLength(1);
    const attempts = await listJobRuns(client, queueJobId);
    expect(attempts).toHaveLength(2);
    expect(attempts.map((row) => row.status)).toEqual(["ok", "ok"]);
    expect(attempts[1]?.stats).toMatchObject({
      duplicate: true,
      snapshotId: firstSnapshots[0]!.id,
      rawObjectKey: rawKey,
    });
    expect(attempts[1]?.monitor_job_id).toBe(monitorJobId);
    const successAfterRetry = (
      await client.pool.query<{ last_success_at: Date | null }>(
        "select last_success_at from sources where id = $1",
        [sourceId],
      )
    ).rows[0]?.last_success_at;
    expect(successAfterRetry?.getTime()).toBe(firstSuccessAt?.getTime());

    // A different pg-boss job is a different logical poll -> a new snapshot.
    const secondQueueJobId = "22222222-2222-7222-8222-222222222222";
    await processTrackedJob(client, logger, definition, {
      id: secondQueueJobId,
      data,
      retryCount: 0,
    });
    expect(fixture.requests).toHaveLength(2);
    const snapshots = await getSnapshotRows(client, sourceId);
    expect(snapshots).toHaveLength(2);
    expect(new Set(snapshots.map((row) => row.idempotency_key)).size).toBe(2);
    expect(snapshots.some((row) => row.idempotency_key.includes(secondQueueJobId))).toBe(true);

    // Concurrent delivery of the same logical poll is protected by the DB unique constraint.
    const raceQueueJobId = "33333333-3333-7333-8333-333333333333";
    const raceLogger = createCapturingLogger().logger;
    await Promise.all([
      processTrackedJob(client, raceLogger, definition, {
        id: raceQueueJobId,
        data,
        retryCount: 0,
      }),
      processTrackedJob(client, raceLogger, definition, {
        id: raceQueueJobId,
        data,
        retryCount: 0,
      }),
    ]);
    const raced = (await getSnapshotRows(client, sourceId)).filter((row) =>
      row.idempotency_key.includes(raceQueueJobId),
    );
    expect(raced).toHaveLength(1);
    const raceRuns = await listJobRuns(client, raceQueueJobId);
    expect(raceRuns).toHaveLength(2);
    expect(raceRuns.every((row) => row.status === "ok")).toBe(true);
    // Both attempts report the winner's real raw object key; identical bytes
    // share one content-addressed key and never conflict in S3.
    for (const raceRun of raceRuns) {
      expect(raceRun.stats).toMatchObject({
        snapshotId: raced[0]!.id,
        rawObjectKey: raced[0]!.raw_object_key,
      });
    }
    expect(raced[0]!.raw_object_key).toBe(
      buildRawObjectKey(sourceId, Buffer.from(RAW_FIXTURE, "utf8")),
    );
    expect(fakeS3.overwriteConflicts).toEqual([]);
  });

  it("keeps the winning snapshot's raw S3 object immutable under concurrent deliveries with different responses", async () => {
    const { sourceId, monitorJobId } = await insertTestSource(client, {
      code: "t701_race_diff",
      url: `${fixture.url}/race`,
    });
    const realStorage = createS3SnapshotStorage(config.s3!);
    const winnerUploaded = deferred();
    const loserReachedPut = deferred();
    const winnerCommitted = deferred();
    const uploadOrder: string[] = [];
    const winnerRaw = Buffer.from(RACE_BODY_WINNER, "utf8");
    const loserRaw = Buffer.from(RACE_BODY_LOSER, "utf8");

    // Deterministic orchestration of one logical poll delivered twice:
    // - attempt A (first HTTP response) uploads its object, then waits until
    //   attempt B has passed the pre-check and fetched the second response;
    // - attempt A then inserts the snapshot row and commits (the winner);
    // - attempt B only afterwards uploads its own raw bytes (a late write) and
    //   tries to insert, hitting the idempotency-key conflict.
    const gatedStorage: SnapshotStorage = {
      async putObject(key, body, contentType) {
        if (body.equals(winnerRaw)) {
          await realStorage.putObject(key, body, contentType);
          uploadOrder.push("winner");
          winnerUploaded.resolve();
          await withTimeout(loserReachedPut.promise, 10_000, "attempt B to reach upload");
          return;
        }
        if (body.equals(loserRaw)) {
          loserReachedPut.resolve();
          await withTimeout(winnerCommitted.promise, 10_000, "attempt A to commit the snapshot");
          await realStorage.putObject(key, body, contentType);
          uploadOrder.push("loser");
          return;
        }
        await realStorage.putObject(key, body, contentType);
      },
      getObject: (key) => realStorage.getObject(key),
    };

    const definition = definitionFor(gatedStorage);
    const queueJobId = "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa";
    const logger = createCapturingLogger().logger;
    const data: SourceMonitorJobData = { monitorJobId, sourceId };

    const attemptA = processTrackedJob(client, logger, definition, {
      id: queueJobId,
      data,
      retryCount: 0,
    });
    await withTimeout(winnerUploaded.promise, 10_000, "attempt A to upload");
    const attemptB = processTrackedJob(client, logger, definition, {
      id: queueJobId,
      data,
      retryCount: 0,
    });
    await withTimeout(attemptA, 10_000, "attempt A to finish");
    winnerCommitted.resolve();
    await withTimeout(attemptB, 10_000, "attempt B to finish");

    expect(uploadOrder).toEqual(["winner", "loser"]);
    expect(fixture.requests).toHaveLength(2);

    // 1. Exactly one snapshot row for this logical poll, with the winner's data.
    const snapshots = (await getSnapshotRows(client, sourceId)).filter((row) =>
      row.idempotency_key.includes(queueJobId),
    );
    expect(snapshots).toHaveLength(1);
    const snapshot = snapshots[0]!;
    const winnerKey = buildRawObjectKey(sourceId, winnerRaw);
    const loserKey = buildRawObjectKey(sourceId, loserRaw);
    expect(winnerKey).not.toBe(loserKey);
    expect(snapshot.raw_object_key).toBe(winnerKey);
    expect(snapshot.raw_object_key).not.toBe(loserKey);
    expect(snapshot.content_hash).toBe(sha256Hex(RACE_NORMALIZED_WINNER));
    expect(snapshot.normalized_text).toBe(RACE_NORMALIZED_WINNER);
    // The raw key is addressed by the hash of raw bytes, not by content_hash.
    expect(snapshot.raw_object_key).not.toContain(snapshot.content_hash);

    // 2. Both attempts finished ok; the loser reports the winner's snapshot and key.
    const runs = await listJobRuns(client, queueJobId);
    expect(runs).toHaveLength(2);
    expect(runs.every((row) => row.status === "ok")).toBe(true);
    const winnerRun = runs.find((row) => row.stats.duplicate === false);
    const loserRun = runs.find((row) => row.stats.duplicate === true);
    expect(winnerRun?.stats).toMatchObject({
      snapshotId: snapshot.id,
      rawObjectKey: winnerKey,
      contentHash: snapshot.content_hash,
      bytes: winnerRaw.byteLength,
      httpStatus: 200,
    });
    expect(loserRun?.stats).toMatchObject({
      snapshotId: snapshot.id,
      rawObjectKey: winnerKey,
    });
    expect(loserRun?.stats.rawObjectKey).not.toBe(loserKey);

    // 3-4. The stored raw_object_key exists in S3 with the winner's exact bytes.
    const storedWinner = fakeS3.objects.get(snapshot.raw_object_key);
    expect(storedWinner?.equals(winnerRaw)).toBe(true);
    expect(fakeS3.putCounts.get(winnerKey)).toBe(1);
    // 6. The late write went to a different key and never touched the winner's
    // object; fake S3 saw no attempt to overwrite an object with other bytes.
    expect(fakeS3.objects.get(loserKey)?.equals(loserRaw)).toBe(true);
    expect(fakeS3.putCounts.get(loserKey)).toBe(1);
    expect(fakeS3.overwriteConflicts).toEqual([]);
    expect(fakeS3.objects.get(winnerKey)?.equals(winnerRaw)).toBe(true);

    // The duplicate attempt did not move last_success_at.
    const sourceRow = await client.pool.query<{
      last_checked_at: Date | null;
      last_success_at: Date | null;
    }>("select last_checked_at, last_success_at from sources where id = $1", [sourceId]);
    expect(sourceRow.rows[0]?.last_success_at?.getTime()).toBe(snapshot.fetched_at.getTime());

    // 7-8. A later sequential redelivery neither creates a snapshot, nor
    // uploads/rewrites any object, nor reports the orphaned loser key.
    await processTrackedJob(client, logger, definition, {
      id: queueJobId,
      data,
      retryCount: 1,
    });
    expect(fixture.requests).toHaveLength(2);
    expect(fakeS3.putCounts.get(winnerKey)).toBe(1);
    expect(fakeS3.putCounts.get(loserKey)).toBe(1);
    expect(fakeS3.objects.size).toBe(2);
    expect(fakeS3.overwriteConflicts).toEqual([]);
    const afterRedelivery = (await getSnapshotRows(client, sourceId)).filter((row) =>
      row.idempotency_key.includes(queueJobId),
    );
    expect(afterRedelivery).toHaveLength(1);
    expect(afterRedelivery[0]).toEqual(snapshot);
    const runsAfterRedelivery = await listJobRuns(client, queueJobId);
    expect(runsAfterRedelivery).toHaveLength(3);
    expect(runsAfterRedelivery.every((row) => row.status === "ok")).toBe(true);
    expect(runsAfterRedelivery[2]?.stats).toMatchObject({
      duplicate: true,
      snapshotId: snapshot.id,
      rawObjectKey: winnerKey,
    });
    const sourceAfterRedelivery = await client.pool.query<{ last_success_at: Date | null }>(
      "select last_success_at from sources where id = $1",
      [sourceId],
    );
    expect(sourceAfterRedelivery.rows[0]?.last_success_at?.getTime()).toBe(
      snapshot.fetched_at.getTime(),
    );
  });

  it("never executes disabled monitor jobs or manual observation sources", async () => {
    const disabled = await insertTestSource(client, {
      code: "t701_disabled",
      url: `${fixture.url}/ok`,
      isEnabled: false,
    });
    const manual = await insertTestSource(client, {
      code: "t701_manual",
      url: "manual://owner-observation",
      fetchConfig: { manual: true },
    });
    const { worker } = await startWorker();

    const scheduled = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from pgboss.schedule where name = 'source_monitor'",
    );
    expect(scheduled.rows[0]?.count).toBe(0);

    const disabledJobId = await worker.enqueueSourceMonitorJob(
      disabled.monitorJobId,
      disabled.sourceId,
    );
    const manualJobId = await worker.enqueueSourceMonitorJob(manual.monitorJobId, manual.sourceId);

    const disabledRun = await waitFor(async () => {
      const runs = await listJobRuns(client, disabledJobId);
      return runs.find((row) => row.status !== "running") ?? null;
    }, 20_000);
    const manualRun = await waitFor(async () => {
      const runs = await listJobRuns(client, manualJobId);
      return runs.find((row) => row.status !== "running") ?? null;
    }, 20_000);

    expect(disabledRun.status).toBe("skipped");
    expect(disabledRun.stats).toMatchObject({
      skipped: true,
      reason: "monitor_job_disabled",
    });
    expect(manualRun.status).toBe("skipped");
    expect(manualRun.stats).toMatchObject({ skipped: true, reason: "manual_source" });

    expect(fixture.requests).toHaveLength(0);
    expect(await getSnapshotRows(client, disabled.sourceId)).toHaveLength(0);
    expect(await getSnapshotRows(client, manual.sourceId)).toHaveLength(0);
    expect(fakeS3.objects.size).toBe(0);
    const timestamps = await client.pool.query<{
      last_checked_at: Date | null;
      last_success_at: Date | null;
    }>("select last_checked_at, last_success_at from sources where id = any($1::uuid[])", [
      [disabled.sourceId, manual.sourceId],
    ]);
    expect(timestamps.rows.every((row) => row.last_checked_at === null)).toBe(true);
    expect(timestamps.rows.every((row) => row.last_success_at === null)).toBe(true);
  });

  it("records permanent failures as error without retries and propagates transient failures for pg-boss", async () => {
    const missing = await insertTestSource(client, {
      code: "t701_missing",
      url: `${fixture.url}/missing`,
    });
    const { worker } = await startWorker();
    const queueJobId = await worker.enqueueSourceMonitorJob(missing.monitorJobId, missing.sourceId);
    const permanentRun = await waitFor(async () => {
      const runs = await listJobRuns(client, queueJobId);
      return runs.find((row) => row.status !== "running") ?? null;
    }, 20_000);
    expect(permanentRun.status).toBe("error");
    expect(permanentRun.error).toContain("HTTP 404");
    expect(permanentRun.monitor_job_id).toBe(missing.monitorJobId);

    // pg-boss marked the job completed (no retry) with zero retries.
    const bossJob = await waitFor(async () => {
      const result = await client.pool.query<{ state: string; retry_count: number }>(
        "select state, retry_count from pgboss.job where id::text = $1",
        [queueJobId],
      );
      const row = result.rows[0];
      return row && row.state !== "active" && row.state !== "created" ? row : null;
    }, 10_000);
    expect(bossJob).toEqual({ state: "completed", retry_count: 0 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await listJobRuns(client, queueJobId)).toHaveLength(1);

    const missingSource = await client.pool.query<{
      last_checked_at: Date | null;
      last_success_at: Date | null;
    }>("select last_checked_at, last_success_at from sources where id = $1", [missing.sourceId]);
    expect(missingSource.rows[0]?.last_checked_at).not.toBeNull();
    expect(missingSource.rows[0]?.last_success_at).toBeNull();
    expect(await getSnapshotRows(client, missing.sourceId)).toHaveLength(0);
    expect(fakeS3.objects.size).toBe(0);

    // Transient HTTP 503: processTrackedJob rejects so pg-boss retry/backoff applies.
    const transient = await insertTestSource(client, {
      code: "t701_transient",
      url: `${fixture.url}/s503`,
    });
    const transientQueueId = "44444444-4444-7444-8444-444444444444";
    const transientLogger = createCapturingLogger().logger;
    await expect(
      processTrackedJob(
        client,
        transientLogger,
        definitionFor(createS3SnapshotStorage(config.s3!)),
        {
          id: transientQueueId,
          data: { monitorJobId: transient.monitorJobId, sourceId: transient.sourceId },
          retryCount: 0,
        },
      ),
    ).rejects.toThrow(/HTTP 503/);
    const transientRuns = await listJobRuns(client, transientQueueId);
    expect(transientRuns).toHaveLength(1);
    expect(transientRuns[0]?.status).toBe("error");
    expect(transientRuns[0]?.error).toContain("HTTP 503");
    expect(await getSnapshotRows(client, transient.sourceId)).toHaveLength(0);
    const transientSource = await client.pool.query<{
      last_checked_at: Date | null;
      last_success_at: Date | null;
    }>("select last_checked_at, last_success_at from sources where id = $1", [transient.sourceId]);
    expect(transientSource.rows[0]?.last_checked_at).not.toBeNull();
    expect(transientSource.rows[0]?.last_success_at).toBeNull();

    const queuePolicy = await client.pool.query<{
      retry_limit: number;
      retry_delay: number;
      retry_backoff: boolean;
      expire_seconds: number;
    }>(
      "select retry_limit, retry_delay, retry_backoff, expire_seconds from pgboss.queue where name = 'source_monitor'",
    );
    expect(queuePolicy.rows[0]).toEqual({
      retry_limit: 3,
      retry_delay: 5,
      retry_backoff: true,
      expire_seconds: 120,
    });

    // Permanent invalid configuration is recorded once and not retried.
    const invalid = await insertTestSource(client, {
      code: "t701_invalid_config",
      url: `${fixture.url}/ok`,
      monitorConfig: { timezone: "Not/AZone" },
    });
    const invalidQueueId = "55555555-5555-7555-8555-555555555555";
    await expect(
      processTrackedJob(
        client,
        transientLogger,
        definitionFor(createS3SnapshotStorage(config.s3!)),
        {
          id: invalidQueueId,
          data: { monitorJobId: invalid.monitorJobId, sourceId: invalid.sourceId },
          retryCount: 0,
        },
      ),
    ).resolves.toBeUndefined();
    const invalidRuns = await listJobRuns(client, invalidQueueId);
    expect(invalidRuns[0]?.status).toBe("error");
    expect(invalidRuns[0]?.error).toMatch(/timezone/);
    expect(await getSnapshotRows(client, invalid.sourceId)).toHaveLength(0);
  });

  it("blocks SSRF destinations at the worker level before any connection", async () => {
    const ssrf = await insertTestSource(client, {
      code: "t701_ssrf",
      url: `${fixture.url}/ok`,
    });
    // Production runtime: allowPrivateNetwork stays false, so loopback is blocked.
    const productionRuntime = createAdapterRuntime({ http: { rateLimitPerMinute: 600 } });
    const storage = createS3SnapshotStorage(config.s3!);
    const queueJobId = "66666666-6666-7666-8666-666666666666";
    const logger = createCapturingLogger().logger;
    await expect(
      processTrackedJob(client, logger, definitionFor(storage, productionRuntime), {
        id: queueJobId,
        data: { monitorJobId: ssrf.monitorJobId, sourceId: ssrf.sourceId },
        retryCount: 0,
      }),
    ).resolves.toBeUndefined();
    const runs = await listJobRuns(client, queueJobId);
    expect(runs[0]?.status).toBe("error");
    expect(runs[0]?.error).toMatch(/private, loopback, link-local or reserved/);
    expect(fixture.requests).toHaveLength(0);
    expect(await getSnapshotRows(client, ssrf.sourceId)).toHaveLength(0);
    expect(fakeS3.objects.size).toBe(0);
  });

  it("never records a snapshot when S3 fails and keeps snapshots immutable", async () => {
    const { sourceId, monitorJobId } = await insertTestSource(client, {
      code: "t701_s3_fail",
      url: `${fixture.url}/ok`,
    });
    const storage = createS3SnapshotStorage(config.s3!);
    const data: SourceMonitorJobData = { monitorJobId, sourceId };
    const queueJobId = "77777777-7777-7777-8777-777777777777";
    const logger = createCapturingLogger().logger;

    fakeS3.failPutStatus = 500;
    const error = await processTrackedJob(client, logger, definitionFor(storage), {
      id: queueJobId,
      data,
      retryCount: 0,
    }).catch((caught) => caught);
    expect(error).toBeInstanceOf(S3StorageError);
    expect(await getSnapshotRows(client, sourceId)).toHaveLength(0);
    expect(fakeS3.objects.size).toBe(0);
    const afterFailure = await client.pool.query<{
      last_checked_at: Date | null;
      last_success_at: Date | null;
    }>("select last_checked_at, last_success_at from sources where id = $1", [sourceId]);
    expect(afterFailure.rows[0]?.last_checked_at).not.toBeNull();
    expect(afterFailure.rows[0]?.last_success_at).toBeNull();
    const failedRun = await listJobRuns(client, queueJobId);
    expect(failedRun[0]?.status).toBe("error");
    expect(failedRun[0]?.error).toContain("S3 put failed");

    // Storage recovers: the retry of the same logical poll persists the snapshot.
    fakeS3.failPutStatus = null;
    await processTrackedJob(client, logger, definitionFor(storage), {
      id: queueJobId,
      data,
      retryCount: 1,
    });
    const snapshots = await getSnapshotRows(client, sourceId);
    expect(snapshots).toHaveLength(1);
    const rawKey = snapshots[0]!.raw_object_key;
    expect(fakeS3.putCounts.get(rawKey)).toBe(1);
    expect(fakeS3.objects.get(rawKey)?.equals(Buffer.from(RAW_FIXTURE, "utf8"))).toBe(true);
    const afterSuccess = await client.pool.query<{ last_success_at: Date | null }>(
      "select last_success_at from sources where id = $1",
      [sourceId],
    );
    expect(afterSuccess.rows[0]?.last_success_at).not.toBeNull();

    // Snapshots are append-only at the database level.
    await expect(
      client.pool.query("update source_snapshots set normalized_text = 'tampered' where id = $1", [
        snapshots[0]!.id,
      ]),
    ).rejects.toThrow(/append-only|immutable|not allowed/i);
    await expect(
      client.pool.query("delete from source_snapshots where id = $1", [snapshots[0]!.id]),
    ).rejects.toThrow(/append-only|immutable|not allowed/i);

    // Without configured storage the job fails permanently and records no snapshot.
    const noStorage = await insertTestSource(client, {
      code: "t701_no_storage",
      url: `${fixture.url}/ok2`,
    });
    const noStorageQueueId = "88888888-8888-7888-8888-888888888888";
    await expect(
      processTrackedJob(client, logger, definitionFor(null), {
        id: noStorageQueueId,
        data: { monitorJobId: noStorage.monitorJobId, sourceId: noStorage.sourceId },
        retryCount: 0,
      }),
    ).resolves.toBeUndefined();
    const noStorageRun = await listJobRuns(client, noStorageQueueId);
    expect(noStorageRun[0]?.status).toBe("error");
    expect(noStorageRun[0]?.error).toMatch(/S3/);
    expect(await getSnapshotRows(client, noStorage.sourceId)).toHaveLength(0);
    const noStorageSource = await client.pool.query<{ last_success_at: Date | null }>(
      "select last_success_at from sources where id = $1",
      [noStorage.sourceId],
    );
    expect(noStorageSource.rows[0]?.last_success_at).toBeNull();
  });

  it("rolls back the snapshot transaction atomically when persisting fails", async () => {
    const { sourceId, monitorJobId } = await insertTestSource(client, {
      code: "t701_tx_rollback",
      url: `${fixture.url}/fail-persist`,
    });
    const storage = createS3SnapshotStorage(config.s3!);
    const queueJobId = "99999999-9999-7999-8999-999999999999";
    const logger = createCapturingLogger().logger;

    await client.pool.query(`
      create or replace function public.t701_fail_snapshot_insert() returns trigger as $$
      begin
        if new.url like '%/fail-persist%' then
          raise exception 'forced snapshot insert failure';
        end if;
        return new;
      end;
      $$ language plpgsql;
      create trigger t701_fail_snapshot_insert_trg
        before insert on public.source_snapshots
        for each row execute function public.t701_fail_snapshot_insert();
    `);
    try {
      const failure = await processTrackedJob(client, logger, definitionFor(storage), {
        id: queueJobId,
        data: { monitorJobId, sourceId },
        retryCount: 0,
      }).catch((caught: unknown) => caught);
      expect(failure).toBeInstanceOf(Error);
      expect(String((failure as Error).cause)).toContain("forced snapshot insert failure");
    } finally {
      await client.pool.query(
        "drop trigger if exists t701_fail_snapshot_insert_trg on public.source_snapshots",
      );
      await client.pool.query("drop function if exists public.t701_fail_snapshot_insert()");
    }

    expect(await getSnapshotRows(client, sourceId)).toHaveLength(0);
    const sourceRow = await client.pool.query<{
      last_checked_at: Date | null;
      last_success_at: Date | null;
    }>("select last_checked_at, last_success_at from sources where id = $1", [sourceId]);
    expect(sourceRow.rows[0]?.last_checked_at).not.toBeNull();
    expect(sourceRow.rows[0]?.last_success_at).toBeNull();
    const run = await listJobRuns(client, queueJobId);
    expect(run[0]?.status).toBe("error");
    expect(run[0]?.error).toContain('Failed query: insert into "source_snapshots"');
    // The raw object upload happened before the failed transaction and is deterministic.
    expect(fakeS3.objects.size).toBe(1);
  });
});
