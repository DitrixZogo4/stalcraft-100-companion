import { describe, expect, it, vi } from "vitest";
import type { DbClient } from "@stalcraft/db/client";
import type { WorkerController } from "../../src/worker.ts";
import type { WorkerConfig } from "../../src/config.ts";
import type { Logger } from "../../src/logger.ts";
import {
  runBackupVerifyCli,
  type BackupVerifyCliDeps,
  type BackupVerifyJobRun,
} from "../../src/scripts/backup-verify.ts";

const DATABASE_URL = "postgresql://postgres:db-secret-value@127.0.0.1:55432/stalcraft_test";
const QUEUE_JOB_ID = "queue-job-verify-1";

function fakeClient(): DbClient {
  return { db: {} as never, pool: {} as never } as unknown as DbClient;
}

function fakeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;
}

function fakeWorker(overrides: Partial<WorkerController> = {}): WorkerController {
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    enqueueSmokeJob: vi.fn(async () => "smoke"),
    enqueueSourceMonitorJob: vi.fn(async () => "monitor"),
    enqueueBackupJob: vi.fn(async () => QUEUE_JOB_ID),
    isStarted: vi.fn(() => true),
    ...overrides,
  };
}

function baseDeps(overrides: Partial<BackupVerifyCliDeps> = {}): BackupVerifyCliDeps {
  const lines: string[] = [];
  const worker = fakeWorker();
  const deps: BackupVerifyCliDeps = {
    env: { DATABASE_URL },
    logger: fakeLogger(),
    stdout: (line) => lines.push(line),
    client: fakeClient(),
    createWorkerFn: () => worker,
    readJobRuns: async () => [
      { id: "job-run-1", status: "running", error: null, stats: {} },
      {
        id: "job-run-1",
        status: "ok",
        error: null,
        stats: {
          kind: "verify_restore",
          verifyBackupRunId: "backup-run-verify-1",
          verifiedBackupRunId: "backup-run-db-1",
          tablesRestored: 67,
          rowsRestored: 12,
          databaseRestored: true,
          temporaryDatabaseDropped: true,
        },
      },
    ],
    sleep: async () => {},
    ...overrides,
  };
  return deps;
}

function parseLines(lines: string[]): Array<Record<string, unknown>> {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("backup-verify CLI", () => {
  it("enqueues verify_restore, waits for job_runs and emits a safe success summary", async () => {
    const lines: string[] = [];
    const worker = fakeWorker();
    const logger = fakeLogger();
    const createWorkerFn = vi.fn(() => worker);
    const readJobRuns = vi.fn(async (_client: DbClient, queueJobId: string) => {
      expect(queueJobId).toBe(QUEUE_JOB_ID);
      const runs: BackupVerifyJobRun[] = [
        { id: "job-run-1", status: "running", error: null, stats: {} },
        {
          id: "job-run-1",
          status: "ok",
          error: null,
          stats: {
            kind: "verify_restore",
            verifyBackupRunId: "backup-run-verify-1",
            verifiedBackupRunId: "backup-run-db-1",
            tablesRestored: 67,
            rowsRestored: 12,
            databaseRestored: true,
            temporaryDatabaseDropped: true,
          },
        },
      ];
      return runs;
    });

    const result = await runBackupVerifyCli(
      baseDeps({ stdout: (line) => lines.push(line), createWorkerFn, readJobRuns, logger }),
    );

    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      queueJobId: QUEUE_JOB_ID,
      jobRunId: "job-run-1",
      backupRunId: "backup-run-verify-1",
      error: null,
    });
    expect(result.summary).toMatchObject({
      stage: "completed",
      jobStatus: "ok",
      database: "postgresql://127.0.0.1:55432/stalcraft_test",
      stats: { tablesRestored: 67, rowsRestored: 12, databaseRestored: true },
    });
    expect(createWorkerFn).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ databaseUrl: DATABASE_URL }) as WorkerConfig,
      }),
    );
    expect(worker.enqueueBackupJob).toHaveBeenCalledWith("verify_restore");
    expect(worker.start).toHaveBeenCalledTimes(1);
    expect(worker.stop).toHaveBeenCalledWith("backup_verify_cli");

    expect(lines).toHaveLength(1);
    const [line] = parseLines(lines);
    expect(line).toMatchObject({
      service: "stalcraft-backup-verify",
      event: "backup_verify_cli",
      ok: true,
      queueJobId: QUEUE_JOB_ID,
      jobRunId: "job-run-1",
      backupRunId: "backup-run-verify-1",
      error: null,
    });
    expect(lines[0]).not.toContain("db-secret-value");
  });

  it("returns a non-zero exit code with a sanitized error when verification fails", async () => {
    const lines: string[] = [];
    const worker = fakeWorker();
    const result = await runBackupVerifyCli(
      baseDeps({
        stdout: (line) => lines.push(line),
        createWorkerFn: () => worker,
        readJobRuns: async () => [
          {
            id: "job-run-2",
            status: "error",
            error:
              "PermanentBackupError [backup_checksum_mismatch]: failed postgresql://user:topsecret@db:5432/app password=hunter2 Bearer token-abc",
            stats: {},
          },
        ],
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.jobRunId).toBe("job-run-2");
    expect(result.backupRunId).toBeNull();
    expect(result.error).toContain("backup_checksum_mismatch");
    expect(result.error).not.toContain("topsecret");
    expect(result.error).not.toContain("hunter2");
    expect(result.error).not.toContain("token-abc");
    expect(worker.stop).toHaveBeenCalledWith("backup_verify_cli");

    expect(lines).toHaveLength(1);
    const [line] = parseLines(lines);
    expect(line).toMatchObject({ ok: false, jobStatus: "error", jobRunId: "job-run-2" });
    expect(lines[0]).not.toContain("topsecret");
    expect(lines[0]).not.toContain("hunter2");
    expect(lines[0]).not.toContain("token-abc");
    expect(lines[0]).not.toContain("db-secret-value");
  });

  it("times out when the job never reaches a terminal state and still stops the worker", async () => {
    let clock = 0;
    const lines: string[] = [];
    const worker = fakeWorker();
    const logger = fakeLogger();
    const result = await runBackupVerifyCli(
      baseDeps({
        stdout: (line) => lines.push(line),
        createWorkerFn: () => worker,
        logger,
        readJobRuns: async () => [{ id: "job-run-3", status: "running", error: null, stats: {} }],
        waitTimeoutMs: 1_000,
        pollIntervalMs: 100,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.queueJobId).toBe(QUEUE_JOB_ID);
    expect(result.error).toMatch(/did not finish within 1000 ms/);
    expect(result.summary).toMatchObject({ stage: "wait" });
    expect(worker.stop).toHaveBeenCalledWith("backup_verify_cli");
    expect(logger.error).toHaveBeenCalledWith("backup_verify_cli_timeout", {
      queueJobId: QUEUE_JOB_ID,
      timeoutMs: 1_000,
    });
    expect(parseLines(lines)[0]).toMatchObject({ ok: false, stage: "wait" });
  });

  it("reports configuration errors without echoing secrets", async () => {
    const lines: string[] = [];
    const result = await runBackupVerifyCli({
      env: { DATABASE_URL: "mysql://user:very-secret-password@localhost:3306/app" },
      logger: fakeLogger(),
      stdout: (line) => lines.push(line),
      client: fakeClient(),
    });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.queueJobId).toBeNull();
    expect(result.error).toContain("DATABASE_URL");
    expect(result.error).not.toContain("very-secret-password");
    expect(result.summary).toMatchObject({ stage: "config" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("very-secret-password");
    expect(parseLines(lines)[0]).toMatchObject({
      service: "stalcraft-backup-verify",
      event: "backup_verify_cli",
      ok: false,
      stage: "config",
    });
  });

  it("handles enqueue failures and stops the worker in cleanup", async () => {
    const lines: string[] = [];
    const worker = fakeWorker({
      enqueueBackupJob: vi.fn(async () => {
        throw new Error(
          "Cannot enqueue backup: postgresql://user:secret-pass@db:5432/app password=hunter2",
        );
      }),
    });
    const logger = fakeLogger();
    const result = await runBackupVerifyCli(
      baseDeps({
        stdout: (line) => lines.push(line),
        createWorkerFn: () => worker,
        logger,
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.queueJobId).toBeNull();
    expect(result.error).toContain("Cannot enqueue backup");
    expect(result.error).not.toContain("secret-pass");
    expect(result.error).not.toContain("hunter2");
    expect(worker.stop).toHaveBeenCalledWith("backup_verify_cli");
    expect(lines[0]).not.toContain("secret-pass");
    expect(lines[0]).not.toContain("hunter2");
  });
});
