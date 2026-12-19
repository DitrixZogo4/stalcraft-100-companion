import {
  closeDbClient,
  createDbClient,
  loadLocalEnv,
  redactDatabaseUrl,
  type DbClient,
} from "@stalcraft/db/client";
import { loadWorkerConfig, type WorkerConfig } from "../config.ts";
import { sanitizeErrorMessage } from "../errors.ts";
import { getJobRunsByQueueJobId } from "../job-runs.ts";
import { createLogger, type Logger } from "../logger.ts";
import { createWorker, type WorkerController } from "../worker.ts";

/**
 * `backup-verify` operational entry point (T-802, ARCHITECTURE.md §13).
 *
 * Enqueues a `verify_restore` job into the existing pg-boss `backup` queue
 * through the worker, waits for the `job_runs` row to reach a terminal state
 * and prints one JSON summary line. It starts an ephemeral worker so the
 * command also works when no long-lived worker process is running; if another
 * worker picks the job up first, the script still observes the same job_runs
 * row. The exit code is 0 only when the verification job finished with `ok`.
 *
 * The summary contains only safe fields (ids, counts, checksums and a
 * sanitized error message) — never connection strings or credentials.
 */

export interface BackupVerifyJobRun {
  readonly id: string;
  readonly status: string;
  readonly error: string | null;
  readonly stats: Record<string, unknown>;
}

export interface BackupVerifyCliDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: Logger;
  readonly stdout?: (line: string) => void;
  readonly client?: DbClient;
  readonly createWorkerFn?: (options: {
    config: WorkerConfig;
    logger: Logger;
    client: DbClient;
  }) => WorkerController;
  readonly readJobRuns?: (client: DbClient, queueJobId: string) => Promise<BackupVerifyJobRun[]>;
  readonly waitTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface BackupVerifyCliResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly queueJobId: string | null;
  readonly jobRunId: string | null;
  readonly backupRunId: string | null;
  readonly error: string | null;
  readonly summary: Record<string, unknown>;
}

const DEFAULT_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

export async function runBackupVerifyCli(
  deps: BackupVerifyCliDeps = {},
): Promise<BackupVerifyCliResult> {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? createLogger({ service: "stalcraft-backup-verify" });
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const createWorkerFn = deps.createWorkerFn ?? createWorker;
  const readJobRuns = deps.readJobRuns ?? getJobRunsByQueueJobId;
  const waitTimeoutMs = deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const emit = (result: BackupVerifyCliResult): BackupVerifyCliResult => {
    stdout(
      JSON.stringify({
        service: "stalcraft-backup-verify",
        event: "backup_verify_cli",
        ...result.summary,
        ok: result.ok,
        queueJobId: result.queueJobId,
        jobRunId: result.jobRunId,
        backupRunId: result.backupRunId,
        error: result.error,
      }),
    );
    return result;
  };

  let config: WorkerConfig;
  try {
    loadLocalEnv();
    config = loadWorkerConfig(env);
  } catch (error) {
    const message = sanitizeErrorMessage(error);
    return emit({
      ok: false,
      exitCode: 1,
      queueJobId: null,
      jobRunId: null,
      backupRunId: null,
      error: message,
      summary: { stage: "config", database: null },
    });
  }

  const ownsClient = deps.client === undefined;
  let client: DbClient;
  try {
    client = deps.client ?? createDbClient(config.databaseUrl);
  } catch (error) {
    const message = sanitizeErrorMessage(error);
    return emit({
      ok: false,
      exitCode: 1,
      queueJobId: null,
      jobRunId: null,
      backupRunId: null,
      error: message,
      summary: { stage: "database", database: redactDatabaseUrl(config.databaseUrl) },
    });
  }

  let worker: WorkerController | null = null;
  let queueJobId: string | null = null;
  try {
    worker = createWorkerFn({ config, logger, client });
    await worker.start();
    queueJobId = await worker.enqueueBackupJob("verify_restore");

    const deadline = now() + waitTimeoutMs;
    let terminal: BackupVerifyJobRun | null = null;
    while (now() <= deadline) {
      const runs = await readJobRuns(client, queueJobId);
      const finished = runs.find((run) => run.status !== "running");
      if (finished) {
        terminal = finished;
        break;
      }
      await sleep(pollIntervalMs);
    }

    if (!terminal) {
      const message = `backup-verify job ${queueJobId} did not finish within ${waitTimeoutMs} ms.`;
      logger.error("backup_verify_cli_timeout", { queueJobId, timeoutMs: waitTimeoutMs });
      return emit({
        ok: false,
        exitCode: 1,
        queueJobId,
        jobRunId: null,
        backupRunId: null,
        error: message,
        summary: { stage: "wait", database: redactDatabaseUrl(config.databaseUrl) },
      });
    }

    const stats = terminal.stats ?? {};
    const backupRunId =
      typeof stats.verifyBackupRunId === "string"
        ? stats.verifyBackupRunId
        : typeof stats.backupRunId === "string"
          ? stats.backupRunId
          : null;
    const ok = terminal.status === "ok";
    const error = ok ? null : sanitizeErrorMessage(terminal.error ?? "backup-verify failed");
    return emit({
      ok,
      exitCode: ok ? 0 : 1,
      queueJobId,
      jobRunId: terminal.id,
      backupRunId,
      error,
      summary: {
        stage: "completed",
        database: redactDatabaseUrl(config.databaseUrl),
        jobStatus: terminal.status,
        stats,
      },
    });
  } catch (error) {
    const message = sanitizeErrorMessage(error);
    logger.error("backup_verify_cli_failed", { queueJobId, error: message });
    return emit({
      ok: false,
      exitCode: 1,
      queueJobId,
      jobRunId: null,
      backupRunId: null,
      error: message,
      summary: { stage: "failed", database: redactDatabaseUrl(config.databaseUrl) },
    });
  } finally {
    if (worker) {
      try {
        await worker.stop("backup_verify_cli");
      } catch (error) {
        logger.error("backup_verify_cli_stop_failed", { error: sanitizeErrorMessage(error) });
      }
    }
    if (ownsClient) {
      try {
        await closeDbClient(client);
      } catch (error) {
        logger.error("backup_verify_cli_close_failed", { error: sanitizeErrorMessage(error) });
      }
    }
  }
}

if (import.meta.main) {
  runBackupVerifyCli()
    .then((result) => {
      process.exitCode = result.exitCode;
    })
    .catch((error: unknown) => {
      console.error(
        JSON.stringify({
          service: "stalcraft-backup-verify",
          event: "backup_verify_cli",
          ok: false,
          error: sanitizeErrorMessage(error),
        }),
      );
      process.exitCode = 1;
    });
}
