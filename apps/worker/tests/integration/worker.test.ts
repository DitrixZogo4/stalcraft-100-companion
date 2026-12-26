import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadWorkerConfig } from "../../src/config.ts";
import {
  completeJobRun,
  failJobRun,
  getJobRunsByQueueJobId,
  startJobRun,
} from "../../src/job-runs.ts";
import { createPgBoss, createWorker } from "../../src/worker.ts";
import { EXBO_ITEM_APPLY_QUEUE } from "../../src/queues.ts";
import type { TrackedJobDefinition } from "../../src/run-job.ts";
import { createWorkerSmokeDefinition } from "../../src/worker-smoke.ts";
import {
  createCapturingLogger,
  createTestClient,
  dropPgBossSchema,
  getTestDatabaseUrl,
  resetWorkerTestDatabase,
  waitFor,
} from "../helpers.ts";

interface JobRunRow {
  id: string;
  jobType: string;
  monitorJobId: string | null;
  queueJobId: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  status: string;
  stats: Record<string, unknown>;
  error: string | null;
}

interface RawJobRunRow {
  id: string;
  job_type: string;
  monitor_job_id: string | null;
  queue_job_id: string | null;
  started_at: Date;
  finished_at: Date | null;
  status: string;
  stats: Record<string, unknown>;
  error: string | null;
}

describe("worker job_runs and pg-boss on real PostgreSQL 18", () => {
  let client: DbClient;
  let testDatabaseUrl: string;

  beforeAll(async () => {
    testDatabaseUrl = getTestDatabaseUrl();
    client = await createTestClient();
    await resetWorkerTestDatabase(client);
  });

  afterAll(async () => {
    await dropPgBossSchema(client);
    await closeDbClient(client);
  });

  beforeEach(async () => {
    await client.pool.query("truncate table job_runs, monitor_jobs restart identity cascade");
    await dropPgBossSchema(client);
  });

  it("creates job_runs rows, records ok/error results and preserves retry history", async () => {
    const run = await startJobRun(client, { jobType: "other", queueJobId: "queue-job-1" });
    const [running] = (await getJobRunsByQueueJobId(client, "queue-job-1")) as JobRunRow[];
    expect(running).toMatchObject({
      id: run.id,
      jobType: "other",
      queueJobId: "queue-job-1",
      status: "running",
      stats: {},
      error: null,
      finishedAt: null,
    });

    await completeJobRun(client, {
      id: run.id,
      stats: { smoke: true, attempt: 1, durationMs: 5 },
    });
    const [completed] = (await getJobRunsByQueueJobId(client, "queue-job-1")) as JobRunRow[];
    expect(completed).toMatchObject({
      status: "ok",
      error: null,
      stats: { smoke: true, attempt: 1, durationMs: 5 },
    });
    expect(completed?.finishedAt).not.toBeNull();

    const failing = await startJobRun(client, { jobType: "other", queueJobId: "queue-job-2" });
    const safeError = await failJobRun(client, {
      id: failing.id,
      error: new Error(
        "boom postgresql://user:supersecret@db:5432/app password=hunter2 Bearer token-abc",
      ),
    });
    expect(safeError).toContain("boom");
    expect(safeError).not.toContain("supersecret");
    expect(safeError).not.toContain("hunter2");
    expect(safeError).not.toContain("token-abc");
    const [failed] = (await getJobRunsByQueueJobId(client, "queue-job-2")) as JobRunRow[];
    expect(failed).toMatchObject({ status: "error", error: safeError });
    expect(failed?.finishedAt).not.toBeNull();

    // Two delivery attempts of the same pg-boss job keep both rows.
    const attempt1 = await startJobRun(client, { jobType: "other", queueJobId: "queue-job-retry" });
    await failJobRun(client, { id: attempt1.id, error: new Error("first attempt failed") });
    const attempt2 = await startJobRun(client, { jobType: "other", queueJobId: "queue-job-retry" });
    await completeJobRun(client, { id: attempt2.id, stats: { attempt: 2 } });

    const history = (await getJobRunsByQueueJobId(client, "queue-job-retry")) as JobRunRow[];
    expect(history).toHaveLength(2);
    expect(new Set(history.map((row) => row.queueJobId))).toEqual(new Set(["queue-job-retry"]));
    expect(new Set(history.map((row) => row.status))).toEqual(new Set(["ok", "error"]));
  });

  it("executes the worker_smoke job through pg-boss, writes job_runs and shuts down gracefully", async () => {
    const config = loadWorkerConfig({
      DATABASE_URL: testDatabaseUrl,
      WORKER_SMOKE_JOB: "true",
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
    });
    const { logger, logs } = createCapturingLogger();
    const worker = createWorker({ config, logger });

    await worker.start();
    try {
      expect(worker.isStarted()).toBe(true);
      const row = await waitFor(async () => {
        const result = await client.pool.query<RawJobRunRow>(
          `select * from job_runs
           where status = 'ok' and queue_job_id is not null
           order by started_at desc limit 1`,
        );
        return result.rows[0] ?? null;
      }, 20_000);

      expect(row.job_type).toBe("other");
      expect(row.queue_job_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row.error).toBeNull();
      expect(row.finished_at).not.toBeNull();
      expect(row.stats).toMatchObject({ smoke: true, source: "startup_smoke", attempt: 1 });

      const bossJob = await client.pool.query<{ name: string; state: string }>(
        "select name, state from pgboss.job where id::text = $1",
        [row.queue_job_id],
      );
      expect(bossJob.rows[0]).toEqual({ name: "worker_smoke", state: "completed" });

      // pg-boss keeps its own tables in a dedicated schema, never in public.
      const publicBossTables = await client.pool.query<{ count: number }>(
        `select count(*)::int as count from pg_tables
         where schemaname = 'public' and tablename in ('job', 'queue', 'schedule', 'version')`,
      );
      expect(publicBossTables.rows[0]?.count).toBe(0);
      const bossSchema = await client.pool.query<{ count: number }>(
        "select count(*)::int as count from pg_tables where schemaname = 'pgboss'",
      );
      expect(bossSchema.rows[0]?.count).toBeGreaterThan(0);

      const events = logs.map((entry) => entry.record.event);
      expect(events).toContain("startup");
      expect(events).toContain("smoke_job_enqueued");
      expect(events).toContain("job_started");
      expect(events).toContain("job_completed");
      expect(worker.isStarted()).toBe(true);
    } finally {
      await worker.stop("test_shutdown");
      await worker.stop("test_shutdown");
    }

    expect(worker.isStarted()).toBe(false);
    expect(logs.filter((entry) => entry.record.event === "shutdown")).toHaveLength(1);
    expect(logs.some((entry) => entry.record.event === "shutdown_completed")).toBe(true);
    await expect(worker.enqueueSmokeJob("after_stop")).rejects.toThrow(/not running/);
  });

  it("consumes the explicit EXBO item Apply queue and records item_import job_runs", async () => {
    const config = loadWorkerConfig({
      DATABASE_URL: testDatabaseUrl,
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
    });
    const boss = createPgBoss(config);
    let resolveExecuted: ((value: { runId: string; attempt: number }) => void) | undefined;
    const executed = new Promise<{ runId: string; attempt: number }>((resolve) => {
      resolveExecuted = resolve;
    });
    const applyDefinition: TrackedJobDefinition<{ runId: string }> = {
      queueName: EXBO_ITEM_APPLY_QUEUE,
      jobType: "item_import",
      parse(raw) {
        if (
          typeof raw !== "object" ||
          raw === null ||
          !("runId" in raw) ||
          typeof raw.runId !== "string"
        ) {
          throw new Error("invalid test Apply payload");
        }
        return { runId: raw.runId };
      },
      async execute(data, context) {
        resolveExecuted?.({ runId: data.runId, attempt: context.attempt });
        return { stats: { action: "exbo_item_apply_test", runId: data.runId } };
      },
    };
    const { logger } = createCapturingLogger();
    const worker = createWorker({
      config,
      client,
      boss,
      logger,
      exboItemApplyDefinition: applyDefinition,
      workOptions: { batchSize: 1, localConcurrency: 1, pollingIntervalSeconds: 0.5 },
    });

    await worker.start();
    try {
      const requestedRunId = "0199f0a0-0000-7000-8000-000000009901";
      const queueJobId = await boss.send(EXBO_ITEM_APPLY_QUEUE, { runId: requestedRunId });
      expect(queueJobId).toBeTruthy();

      const result = await Promise.race([
        executed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("EXBO Apply queue handler did not run")), 10_000),
        ),
      ]);
      expect(result).toEqual({ runId: requestedRunId, attempt: 1 });

      const row = await waitFor(async () => {
        const query = await client.pool.query<RawJobRunRow>(
          "select * from job_runs where queue_job_id = $1",
          [queueJobId],
        );
        return query.rows[0] ?? null;
      }, 5_000);
      expect(row).toMatchObject({
        job_type: "item_import",
        queue_job_id: queueJobId,
        status: "ok",
        error: null,
        stats: { action: "exbo_item_apply_test", runId: requestedRunId, attempt: 1 },
      });
      expect(row.finished_at).not.toBeNull();

      const bossJob = await client.pool.query<{ name: string; state: string }>(
        "select name, state from pgboss.job where id::text = $1",
        [queueJobId],
      );
      expect(bossJob.rows[0]).toEqual({ name: EXBO_ITEM_APPLY_QUEUE, state: "completed" });
    } finally {
      await worker.stop("test_shutdown");
    }
  });

  it("records failed attempts with sanitized errors and lets pg-boss retry", async () => {
    const config = loadWorkerConfig({
      DATABASE_URL: testDatabaseUrl,
      WORKER_SMOKE_JOB: "true",
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
    });
    const { logger, logs } = createCapturingLogger();
    const worker = createWorker({
      config,
      logger,
      queueOptions: {
        retryLimit: 1,
        retryDelay: 1,
        retryBackoff: false,
        expireInSeconds: 30,
        deleteAfterSeconds: 60,
      },
      workOptions: { batchSize: 1, localConcurrency: 1, pollingIntervalSeconds: 0.5 },
      smokeDefinition: createWorkerSmokeDefinition(async () => {
        throw new Error(
          "smoke failure postgresql://user:supersecret@db:5432/app password=hunter2 Bearer token-xyz",
        );
      }),
    });

    await worker.start();
    try {
      const rows = await waitFor(async () => {
        const result = await client.pool.query<RawJobRunRow>(
          "select * from job_runs order by started_at asc",
        );
        if (result.rows.length >= 2 && result.rows.every((row) => row.status === "error")) {
          return result.rows;
        }
        return null;
      }, 20_000);

      expect(rows).toHaveLength(2);
      expect(rows[0]?.queue_job_id).toBeTruthy();
      expect(rows[0]?.queue_job_id).toBe(rows[1]?.queue_job_id);
      expect(rows[0]?.id).not.toBe(rows[1]?.id);
      for (const row of rows) {
        expect(row.error).toContain("smoke failure");
        expect(row.error).not.toContain("supersecret");
        expect(row.error).not.toContain("hunter2");
        expect(row.error).not.toContain("token-xyz");
        expect(row.finished_at).not.toBeNull();
      }
      expect(rows[0]?.stats).toMatchObject({ attempt: 1 });
      expect(rows[1]?.stats).toMatchObject({ attempt: 2 });

      const failedLogs = logs.filter((entry) => entry.record.event === "job_failed");
      expect(failedLogs).toHaveLength(2);
      for (const entry of logs) {
        expect(entry.line).not.toContain("supersecret");
        expect(entry.line).not.toContain("hunter2");
        expect(entry.line).not.toContain("token-xyz");
      }

      const bossJob = await waitFor(async () => {
        const result = await client.pool.query<{ state: string }>(
          "select state from pgboss.job where id::text = $1",
          [rows[0]?.queue_job_id],
        );
        return result.rows[0]?.state === "failed" ? result.rows[0] : null;
      }, 5_000);
      expect(bossJob.state).toBe("failed");
    } finally {
      await worker.stop("test_shutdown");
    }
  });

  it("waits for an active job during graceful shutdown and rejects new work afterwards", async () => {
    let releaseHandler: (() => void) | undefined;
    let handlerStartedResolve: (() => void) | undefined;
    const handlerStarted = new Promise<void>((resolve) => {
      handlerStartedResolve = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });

    const config = loadWorkerConfig({
      DATABASE_URL: testDatabaseUrl,
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
    });
    const { logger, logs } = createCapturingLogger();
    const worker = createWorker({
      config,
      logger,
      queueOptions: {
        retryLimit: 0,
        retryDelay: 0,
        expireInSeconds: 30,
        deleteAfterSeconds: 60,
      },
      workOptions: { batchSize: 1, localConcurrency: 1, pollingIntervalSeconds: 0.5 },
      smokeDefinition: createWorkerSmokeDefinition(async () => {
        handlerStartedResolve?.();
        await gate;
        return { stats: { smoke: true, slow: true } };
      }),
    });

    await worker.start();
    try {
      const queueJobId = await worker.enqueueSmokeJob("graceful_test");
      await Promise.race([
        handlerStarted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("handler did not start in time")), 10_000),
        ),
      ]);

      let stopSettled = false;
      const stopPromise = worker.stop("SIGTERM").then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(stopSettled).toBe(false);

      releaseHandler?.();
      await stopPromise;
      expect(stopSettled).toBe(true);

      const result = await client.pool.query<RawJobRunRow>(
        "select * from job_runs where queue_job_id = $1",
        [queueJobId],
      );
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        status: "ok",
        queue_job_id: queueJobId,
        error: null,
      });
      expect(result.rows[0]?.stats).toMatchObject({ smoke: true, slow: true, attempt: 1 });
      expect(result.rows[0]?.finished_at).not.toBeNull();
    } finally {
      releaseHandler?.();
      await worker.stop("cleanup");
    }

    expect(worker.isStarted()).toBe(false);
    expect(logs.filter((entry) => entry.record.event === "shutdown")).toHaveLength(1);
    expect(logs.some((entry) => entry.record.event === "job_completed")).toBe(true);
    expect(logs.some((entry) => entry.record.event === "shutdown_completed")).toBe(true);
    await expect(worker.enqueueSmokeJob("after_stop")).rejects.toThrow(/not running/);
  });

  it("rejects startup when PostgreSQL is unreachable", async () => {
    const config = loadWorkerConfig({
      DATABASE_URL: "postgresql://postgres@127.0.0.1:1/stalcraft_worker_test",
      WORKER_SHUTDOWN_TIMEOUT_MS: "1000",
    });
    const { logger } = createCapturingLogger();
    const worker = createWorker({ config, logger });

    await expect(worker.start()).rejects.toThrow();
    await worker.stop("startup_failure");
    expect(worker.isStarted()).toBe(false);
  });
});
