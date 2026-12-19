import type { DbClient } from "@stalcraft/db/client";
import type { PgBoss } from "pg-boss";
import { describe, expect, it, vi } from "vitest";
import { loadWorkerConfig } from "../../src/config.ts";
import { startWorkerRuntime } from "../../src/index.ts";
import { createLogger } from "../../src/logger.ts";
import { createWorker, type WorkerController } from "../../src/worker.ts";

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

function createFakeSignals() {
  const listeners = new Map<string, Array<() => void>>();
  return {
    target: {
      on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown {
        const current = listeners.get(event) ?? [];
        current.push(listener);
        listeners.set(event, current);
        return undefined;
      },
    },
    emit(event: "SIGTERM" | "SIGINT"): void {
      for (const listener of listeners.get(event) ?? []) {
        listener();
      }
    },
  };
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

describe("worker process runtime", () => {
  it("runs a clean SIGTERM shutdown with one shutdown_completed and no exit code change", async () => {
    const config = loadWorkerConfig({ DATABASE_URL: VALID_URL });
    const { logger, logs } = createCapturingLogger();
    const { boss } = createFakeBoss();
    const closeClient = vi.fn(async () => {});
    const signals = createFakeSignals();
    const exitCodes: number[] = [];

    const runtime = startWorkerRuntime({
      env: { DATABASE_URL: VALID_URL },
      logger,
      createWorker: () =>
        createWorker({
          config,
          logger,
          boss,
          clientFactory: () => fakeClient,
          closeClient,
          scheduler: noopScheduler,
        }),
      signalTarget: signals.target,
      setExitCode: (code) => exitCodes.push(code),
      loadEnv: () => {},
    });

    await runtime.ready;
    signals.emit("SIGTERM");
    await runtime.waitForShutdown();

    expect(exitCodes).toEqual([]);
    const events = logs.map((entry) => entry.record.event);
    expect(events.filter((event) => event === "shutdown")).toHaveLength(1);
    expect(events.filter((event) => event === "shutdown_completed")).toHaveLength(1);
    expect(events).not.toContain("shutdown_error");
    expect(events).not.toContain("shutdown_failed");
    expect(closeClient).toHaveBeenCalledTimes(1);
  });

  it("logs shutdown_failed, sets a non-zero exit code and omits shutdown_completed when pg-boss stop fails", async () => {
    const config = loadWorkerConfig({ DATABASE_URL: VALID_URL });
    const { logger, logs } = createCapturingLogger();
    const { boss, stop } = createFakeBoss(async () => {
      throw new Error(
        "simulated pg-boss stop failure postgresql://user:supersecret@db:5432/app password=hunter2",
      );
    });
    const closeClient = vi.fn(async () => {});
    const signals = createFakeSignals();
    const exitCodes: number[] = [];

    const runtime = startWorkerRuntime({
      env: { DATABASE_URL: VALID_URL },
      logger,
      createWorker: () =>
        createWorker({
          config,
          logger,
          boss,
          clientFactory: () => fakeClient,
          closeClient,
          scheduler: noopScheduler,
        }),
      signalTarget: signals.target,
      setExitCode: (code) => exitCodes.push(code),
      loadEnv: () => {},
    });

    await runtime.ready;
    signals.emit("SIGTERM");
    await runtime.waitForShutdown();

    expect(exitCodes).toEqual([1]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(closeClient).toHaveBeenCalledTimes(1);
    const events = logs.map((entry) => entry.record.event);
    expect(events.filter((event) => event === "shutdown")).toHaveLength(1);
    expect(events).not.toContain("shutdown_completed");
    expect(events.filter((event) => event === "shutdown_error")).toHaveLength(1);
    const failed = logs.find((entry) => entry.record.event === "shutdown_failed");
    expect(failed).toBeDefined();
    expect(failed?.record.reason).toBe("SIGTERM");
    expect(String(failed?.record.error)).toContain("pgboss_stop");
    for (const entry of logs) {
      expect(entry.line).not.toContain("supersecret");
      expect(entry.line).not.toContain("hunter2");
    }
  });

  it("ignores repeated signals once shutdown has started", async () => {
    const { logger } = createCapturingLogger();
    const signals = createFakeSignals();
    let releaseStop: (() => void) | undefined;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseStop = resolve;
        }),
    );
    const worker: WorkerController = {
      start: vi.fn(async () => {}),
      stop,
      enqueueSmokeJob: vi.fn(async () => "job-id"),
      enqueueSourceMonitorJob: vi.fn(async () => "monitor-job-id"),
      enqueueBackupJob: vi.fn(async () => "backup-job-id"),
      isStarted: () => true,
    };

    const runtime = startWorkerRuntime({
      env: { DATABASE_URL: VALID_URL },
      logger,
      createWorker: () => worker,
      signalTarget: signals.target,
      setExitCode: vi.fn(),
      loadEnv: () => {},
    });

    await runtime.ready;
    signals.emit("SIGTERM");
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    expect(stop).toHaveBeenCalledTimes(1);
    releaseStop?.();
    await runtime.waitForShutdown();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("sets a non-zero exit code on startup failure and reports a failing shutdown", async () => {
    const { logger, logs } = createCapturingLogger();
    const signals = createFakeSignals();
    const exitCodes: number[] = [];
    const stop = vi.fn(async () => {
      throw new Error("shutdown after startup failure also failed");
    });
    const worker: WorkerController = {
      start: vi.fn(async () => {
        throw new Error("database unreachable");
      }),
      stop,
      enqueueSmokeJob: vi.fn(async () => "job-id"),
      enqueueSourceMonitorJob: vi.fn(async () => "monitor-job-id"),
      enqueueBackupJob: vi.fn(async () => "backup-job-id"),
      isStarted: () => false,
    };

    const runtime = startWorkerRuntime({
      env: { DATABASE_URL: VALID_URL },
      logger,
      createWorker: () => worker,
      signalTarget: signals.target,
      setExitCode: (code) => exitCodes.push(code),
      loadEnv: () => {},
    });

    await runtime.ready;
    await runtime.waitForShutdown();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith("startup_failure");
    expect(exitCodes).toEqual([1]);
    const events = logs.map((entry) => entry.record.event);
    expect(events).toContain("startup_failed");
    expect(events).toContain("shutdown_failed");
    expect(events).not.toContain("shutdown_completed");
  });

  it("sets a non-zero exit code when configuration is invalid", async () => {
    const { logger, logs } = createCapturingLogger();
    const signals = createFakeSignals();
    const exitCodes: number[] = [];
    const createWorkerFn = vi.fn();

    const runtime = startWorkerRuntime({
      env: {},
      logger,
      createWorker: createWorkerFn,
      signalTarget: signals.target,
      setExitCode: (code) => exitCodes.push(code),
      loadEnv: () => {},
    });

    await runtime.ready;
    await runtime.waitForShutdown();

    expect(createWorkerFn).not.toHaveBeenCalled();
    expect(exitCodes).toEqual([1]);
    const failed = logs.find((entry) => entry.record.event === "startup_failed");
    expect(failed?.record.stage).toBe("config");
  });
});
