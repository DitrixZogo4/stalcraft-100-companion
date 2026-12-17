import type { DbClient } from "@stalcraft/db/client";
import type { PgBoss } from "pg-boss";
import { describe, expect, it, vi } from "vitest";
import { loadWorkerConfig } from "../../src/config.ts";
import { createLogger } from "../../src/logger.ts";
import { createWorker, WorkerShutdownError } from "../../src/worker.ts";

const VALID_URL = "postgresql://stalcraft:super-secret@127.0.0.1:5432/stalcraft";

function createCapturingLogger() {
  const logs: Array<{ level: string; line: string; record: Record<string, unknown> }> = [];
  const logger = createLogger({
    service: "stalcraft-worker-test",
    sink: (line, level) => {
      logs.push({ level, line, record: JSON.parse(line) as Record<string, unknown> });
    },
  });
  return { logger, logs };
}

function createFakeBoss(stopImpl: () => Promise<void> = async () => {}) {
  const stop = vi.fn(stopImpl);
  const boss = {
    on: vi.fn(),
    start: vi.fn(async () => {}),
    createQueue: vi.fn(async () => {}),
    work: vi.fn(async () => {}),
    stop,
    send: vi.fn(async () => "job-id"),
  };
  return { boss: boss as unknown as PgBoss, stop };
}

const fakeClient = { pool: {}, db: {} } as unknown as DbClient;

const noopScheduler = {
  sync: async () => ({
    scheduled: 0,
    updated: 0,
    unscheduled: 0,
    unchanged: 0,
    skipped: 0,
    invalid: 0,
  }),
};

describe("worker graceful shutdown error handling", () => {
  it("logs a single shutdown_completed when pg-boss stops cleanly", async () => {
    const config = loadWorkerConfig({
      DATABASE_URL: VALID_URL,
      WORKER_SHUTDOWN_TIMEOUT_MS: "2500",
    });
    const { logger, logs } = createCapturingLogger();
    const { boss, stop } = createFakeBoss();
    const closeClient = vi.fn(async () => {});
    const worker = createWorker({
      config,
      logger,
      boss,
      client: fakeClient,
      closeClient,
      scheduler: noopScheduler,
    });

    await worker.start();
    await worker.stop("SIGTERM");

    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith({ graceful: true, timeout: 2500, close: true });
    // An injected client is not owned by the worker and must not be closed.
    expect(closeClient).not.toHaveBeenCalled();
    expect(logs.filter((entry) => entry.record.event === "shutdown")).toHaveLength(1);
    expect(logs.filter((entry) => entry.record.event === "shutdown_completed")).toHaveLength(1);
    expect(logs.some((entry) => entry.record.event === "shutdown_error")).toBe(false);
    expect(logs.some((entry) => entry.record.event === "shutdown_failed")).toBe(false);
    expect(worker.isStarted()).toBe(false);
  });

  it("propagates pg-boss stop failure, omits shutdown_completed and never retries boss.stop()", async () => {
    const config = loadWorkerConfig({ DATABASE_URL: VALID_URL });
    const { logger, logs } = createCapturingLogger();
    const { boss, stop } = createFakeBoss(async () => {
      throw Object.assign(
        new Error(
          "simulated pg-boss stop failure postgresql://user:supersecret@db:5432/app password=hunter2",
        ),
        { code: "08006" },
      );
    });
    const worker = createWorker({
      config,
      logger,
      boss,
      client: fakeClient,
      scheduler: noopScheduler,
    });
    await worker.start();

    const firstError = await worker.stop("SIGTERM").catch((error: unknown) => error);
    expect(firstError).toBeInstanceOf(WorkerShutdownError);
    const shutdownError = firstError as WorkerShutdownError;
    expect(shutdownError.failures).toHaveLength(1);
    expect(shutdownError.failures[0]?.stage).toBe("pgboss_stop");
    expect(shutdownError.failures[0]?.message).toContain("simulated pg-boss stop failure");
    expect(shutdownError.message).toContain("pgboss_stop");
    expect(shutdownError.message).not.toContain("supersecret");
    expect(shutdownError.message).not.toContain("hunter2");

    // Repeated calls keep returning the same failure and never call boss.stop() again.
    const secondError = await worker.stop("SIGTERM").catch((error: unknown) => error);
    expect(secondError).toBe(shutdownError);
    expect(stop).toHaveBeenCalledTimes(1);

    const events = logs.map((entry) => entry.record.event);
    expect(events.filter((event) => event === "shutdown")).toHaveLength(1);
    expect(events).not.toContain("shutdown_completed");
    const shutdownErrors = logs.filter((entry) => entry.record.event === "shutdown_error");
    expect(shutdownErrors).toHaveLength(1);
    expect(shutdownErrors[0]?.record.stage).toBe("pgboss_stop");
    for (const entry of logs) {
      expect(entry.line).not.toContain("supersecret");
      expect(entry.line).not.toContain("hunter2");
    }
  });

  it("propagates owned DB client close failure and omits shutdown_completed", async () => {
    const config = loadWorkerConfig({ DATABASE_URL: VALID_URL });
    const { logger, logs } = createCapturingLogger();
    const { boss, stop } = createFakeBoss();
    const closeClient = vi.fn(async () => {
      throw new Error("owned client close failed");
    });
    const worker = createWorker({
      config,
      logger,
      boss,
      clientFactory: () => fakeClient,
      closeClient,
      scheduler: noopScheduler,
    });
    await worker.start();

    const error = await worker.stop("SIGTERM").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorkerShutdownError);
    const shutdownError = error as WorkerShutdownError;
    expect(shutdownError.failures).toHaveLength(1);
    expect(shutdownError.failures[0]).toEqual({
      stage: "db_close",
      message: expect.stringContaining("owned client close failed"),
    });
    expect(closeClient).toHaveBeenCalledTimes(1);
    expect(closeClient).toHaveBeenCalledWith(fakeClient);
    expect(stop).toHaveBeenCalledTimes(1);

    const events = logs.map((entry) => entry.record.event);
    expect(events).not.toContain("shutdown_completed");
    expect(events).toContain("shutdown_error");
    expect(logs.find((entry) => entry.record.event === "shutdown_error")?.record.stage).toBe(
      "db_close",
    );
  });

  it("still closes the owned DB client when pg-boss stop failed and reports both failures once", async () => {
    const config = loadWorkerConfig({ DATABASE_URL: VALID_URL });
    const { logger, logs } = createCapturingLogger();
    const { boss, stop } = createFakeBoss(async () => {
      throw new Error("boss stop failed");
    });
    const closeClient = vi.fn(async () => {
      throw new Error("db close failed");
    });
    const worker = createWorker({
      config,
      logger,
      boss,
      clientFactory: () => fakeClient,
      closeClient,
      scheduler: noopScheduler,
    });
    await worker.start();

    const error = await worker.stop("SIGTERM").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorkerShutdownError);
    const shutdownError = error as WorkerShutdownError;
    expect(shutdownError.failures.map((failure) => failure.stage)).toEqual([
      "pgboss_stop",
      "db_close",
    ]);
    expect(shutdownError.message).toContain("pgboss_stop");
    expect(shutdownError.message).toContain("db_close");
    expect(closeClient).toHaveBeenCalledTimes(1);

    await worker.stop("SIGTERM").catch(() => {});
    await worker.stop("again").catch(() => {});
    expect(stop).toHaveBeenCalledTimes(1);
    expect(closeClient).toHaveBeenCalledTimes(1);
    const events = logs.map((entry) => entry.record.event);
    expect(events.filter((event) => event === "shutdown")).toHaveLength(1);
    expect(events).not.toContain("shutdown_completed");
    expect(events.filter((event) => event === "shutdown_error")).toHaveLength(2);
  });

  it("keeps repeated stop() calls idempotent after a clean shutdown", async () => {
    const config = loadWorkerConfig({ DATABASE_URL: VALID_URL });
    const { logger, logs } = createCapturingLogger();
    const { boss, stop } = createFakeBoss();
    const closeClient = vi.fn(async () => {});
    const worker = createWorker({
      config,
      logger,
      boss,
      clientFactory: () => fakeClient,
      closeClient,
      scheduler: noopScheduler,
    });
    await worker.start();

    await Promise.all([worker.stop("SIGTERM"), worker.stop("SIGINT")]);
    await worker.stop("again");

    expect(stop).toHaveBeenCalledTimes(1);
    expect(closeClient).toHaveBeenCalledTimes(1);
    expect(logs.filter((entry) => entry.record.event === "shutdown")).toHaveLength(1);
    expect(logs.filter((entry) => entry.record.event === "shutdown_completed")).toHaveLength(1);
  });
});
