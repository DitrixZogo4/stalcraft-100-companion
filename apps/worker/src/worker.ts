import {
  closeDbClient,
  createDbClient,
  redactDatabaseUrl,
  type DbClient,
} from "@stalcraft/db/client";
import type { AdapterRuntime, SourceAdapterRegistry } from "@stalcraft/sources";
import { PgBoss, type Job, type Queue, type Warning, type WorkOptions } from "pg-boss";
import { createBackupDefinition, type BackupJobAction, type BackupJobData } from "./backup.ts";
import type { WorkerConfig } from "./config.ts";
import { createChangeDetectDefinition, type ChangeDetectJobData } from "./change-detect.ts";
import { sanitizeErrorMessage } from "./errors.ts";
import { createImpactAnalyzeDefinition, type ImpactAnalyzeJobData } from "./impact-analyze.ts";
import { createLogger, type Logger } from "./logger.ts";
import {
  BACKUP_QUEUE,
  BACKUP_QUEUE_OPTIONS,
  EXBO_ITEM_PREVIEW_QUEUE,
  EXBO_ITEM_PREVIEW_QUEUE_OPTIONS,
  EXBO_ITEM_APPLY_QUEUE,
  EXBO_ITEM_APPLY_QUEUE_OPTIONS,
  buildWorkOptions,
  CHANGE_DETECT_QUEUE,
  CHANGE_DETECT_QUEUE_OPTIONS,
  IMPACT_ANALYZE_QUEUE,
  IMPACT_ANALYZE_QUEUE_OPTIONS,
  SOURCE_MONITOR_QUEUE,
  SOURCE_MONITOR_QUEUE_OPTIONS,
  WORKER_SMOKE_QUEUE,
  WORKER_SMOKE_QUEUE_OPTIONS,
} from "./queues.ts";
import { processTrackedJob, type JobLike, type TrackedJobDefinition } from "./run-job.ts";
import {
  createS3BackupStorage,
  createS3SnapshotStorage,
  type BackupStorage,
  type SnapshotStorage,
} from "./s3.ts";
import {
  createExboItemPreviewDefinition,
  type ExboItemPreviewJobData,
} from "./exbo-item-preview.ts";
import { createExboItemApplyDefinition, type ExboItemApplyJobData } from "./exbo-item-apply.ts";
import { createMonitorScheduler, type WorkerScheduler } from "./scheduler.ts";
import { createSourceMonitorDefinition, type SourceMonitorJobData } from "./source-monitor.ts";
import { createWorkerSmokeDefinition, type WorkerSmokeJobData } from "./worker-smoke.ts";

export interface CreateWorkerOptions {
  readonly config: WorkerConfig;
  readonly logger?: Logger;
  /** Optional injected database client (tests). The worker closes it only if it created it. */
  readonly client?: DbClient;
  /** Optional injected PgBoss instance (tests). */
  readonly boss?: PgBoss;
  readonly bossFactory?: (config: WorkerConfig) => PgBoss;
  /** Optional injected DB client factory (tests). The worker owns and closes the created client. */
  readonly clientFactory?: (databaseUrl: string) => DbClient;
  /** Optional injected DB client closer (tests). Defaults to `closeDbClient`. */
  readonly closeClient?: (client: DbClient) => Promise<void>;
  readonly smokeDefinition?: TrackedJobDefinition<WorkerSmokeJobData>;
  readonly queueOptions?: Omit<Queue, "name">;
  readonly workOptions?: WorkOptions;
  /** Optional injected snapshot storage (tests); defaults to S3 from `config.s3`, or null. */
  readonly storage?: SnapshotStorage | null;
  /** Optional injected backup storage (tests); defaults to S3 from `config.s3`, or null. */
  readonly backupStorage?: BackupStorage | null;
  /** Optional injected scheduler (tests). Defaults to the DB-driven monitor scheduler. */
  readonly scheduler?: WorkerScheduler;
  /** Optional injected source_monitor definition (tests). */
  readonly sourceMonitorDefinition?: TrackedJobDefinition<SourceMonitorJobData>;
  /** Optional injected change_detect definition (tests). */
  readonly changeDetectDefinition?: TrackedJobDefinition<ChangeDetectJobData>;
  /** Optional injected impact_analyze definition (tests). */
  readonly impactAnalyzeDefinition?: TrackedJobDefinition<ImpactAnalyzeJobData>;
  /** Optional injected backup definition (tests). */
  readonly backupDefinition?: TrackedJobDefinition<BackupJobData>;
  /** Optional injected EXBO item preview definition (tests). */
  readonly exboItemPreviewDefinition?: TrackedJobDefinition<ExboItemPreviewJobData>;
  readonly exboItemApplyDefinition?: TrackedJobDefinition<ExboItemApplyJobData>;
  readonly adapterRegistry?: SourceAdapterRegistry;
  readonly adapterRuntime?: AdapterRuntime;
}

export interface WorkerController {
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
  enqueueSmokeJob(source?: string): Promise<string>;
  enqueueSourceMonitorJob(monitorJobId: string, sourceId: string): Promise<string>;
  enqueueBackupJob(
    action: BackupJobAction,
    options?: { readonly keys?: readonly string[] },
  ): Promise<string>;
  isStarted(): boolean;
}

export type ShutdownStage = "pgboss_stop" | "db_close";

export interface ShutdownFailure {
  readonly stage: ShutdownStage;
  readonly message: string;
}

/** Raised by `worker.stop()` when pg-boss or the owned DB client failed to shut down cleanly. */
export class WorkerShutdownError extends Error {
  readonly failures: readonly ShutdownFailure[];

  constructor(failures: readonly ShutdownFailure[]) {
    super(
      `Worker shutdown failed: ${failures
        .map((failure) => `${failure.stage}: ${failure.message}`)
        .join("; ")}`,
    );
    this.name = "WorkerShutdownError";
    this.failures = failures;
  }
}

/**
 * Single long-lived PgBoss instance per worker process, using its own
 * dedicated schema (`pgboss` by default) managed entirely by pg-boss.
 */
export function createPgBoss(config: WorkerConfig): PgBoss {
  return new PgBoss({
    connectionString: config.databaseUrl,
    schema: config.pgBossSchema,
    application_name: "stalcraft-worker",
    max: 5,
    connectionTimeoutMillis: 10_000,
    // Cron scheduling (T-701): monitor schedules are synced from monitor_jobs on startup.
    schedule: true,
  });
}

export function createWorker(options: CreateWorkerOptions): WorkerController {
  const { config } = options;
  const logger = options.logger ?? createLogger();
  const smokeDefinition = options.smokeDefinition ?? createWorkerSmokeDefinition();
  const queueOptions = options.queueOptions ?? WORKER_SMOKE_QUEUE_OPTIONS;
  const workOptions = options.workOptions ?? buildWorkOptions(config.concurrency);
  const storage: SnapshotStorage | null =
    options.storage !== undefined
      ? options.storage
      : config.s3
        ? createS3SnapshotStorage(config.s3)
        : null;
  const backupStorage: BackupStorage | null =
    options.backupStorage !== undefined
      ? options.backupStorage
      : config.s3
        ? createS3BackupStorage(config.s3)
        : null;

  let client: DbClient | null = options.client ?? null;
  let ownsClient = options.client === undefined;
  let boss: PgBoss | null = options.boss ?? null;
  let started = false;
  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  let bossStopAttempted = false;
  let clientCloseAttempted = false;
  const closeClient = options.closeClient ?? closeDbClient;

  const handleBossError = (error: Error): void => {
    logger.error("pgboss_error", { error: sanitizeErrorMessage(error) });
  };

  const handleBossWarning = (warning: Warning): void => {
    const data = warning.data as unknown;
    const dataKeys =
      data !== null && typeof data === "object" && !Array.isArray(data) ? Object.keys(data) : [];
    logger.warn("pgboss_warning", {
      message: sanitizeErrorMessage(warning.message),
      dataKeys,
    });
  };

  async function enqueueSmokeJob(source = "manual"): Promise<string> {
    if (!started || stopped || !boss) {
      throw new Error("Cannot enqueue worker_smoke: worker is not running.");
    }
    const payload: WorkerSmokeJobData = {
      source,
      requestedAt: new Date().toISOString(),
    };
    const jobId = await boss.send(WORKER_SMOKE_QUEUE, payload);
    if (!jobId) {
      throw new Error("pg-boss did not return an id for worker_smoke.");
    }
    logger.info("smoke_job_enqueued", {
      queue: WORKER_SMOKE_QUEUE,
      queueJobId: jobId,
      source,
    });
    return jobId;
  }

  async function enqueueSourceMonitorJob(monitorJobId: string, sourceId: string): Promise<string> {
    if (!started || stopped || !boss) {
      throw new Error("Cannot enqueue source_monitor: worker is not running.");
    }
    const payload: SourceMonitorJobData = { monitorJobId, sourceId };
    const jobId = await boss.send(SOURCE_MONITOR_QUEUE, payload);
    if (!jobId) {
      throw new Error("pg-boss did not return an id for source_monitor.");
    }
    logger.info("source_monitor_job_enqueued", {
      queue: SOURCE_MONITOR_QUEUE,
      queueJobId: jobId,
      monitorJobId,
      sourceId,
    });
    return jobId;
  }

  async function enqueueBackupJob(
    action: BackupJobAction,
    jobOptions: { readonly keys?: readonly string[] } = {},
  ): Promise<string> {
    if (!started || stopped || !boss) {
      throw new Error("Cannot enqueue backup: worker is not running.");
    }
    const payload: BackupJobData = {
      action,
      ...(jobOptions.keys ? { keys: jobOptions.keys } : {}),
    };
    const jobId = await boss.send(BACKUP_QUEUE, payload);
    if (!jobId) {
      throw new Error("pg-boss did not return an id for backup.");
    }
    logger.info("backup_job_enqueued", {
      queue: BACKUP_QUEUE,
      queueJobId: jobId,
      action,
    });
    return jobId;
  }

  async function start(): Promise<void> {
    if (started) {
      return;
    }
    if (stopped) {
      throw new Error("Worker has already been stopped.");
    }

    if (!client) {
      client = (options.clientFactory ?? createDbClient)(config.databaseUrl);
      ownsClient = true;
    }
    if (!boss) {
      boss = (options.bossFactory ?? createPgBoss)(config);
    }
    const activeBoss = boss;
    const activeClient = client;
    activeBoss.on("error", handleBossError);
    activeBoss.on("warning", handleBossWarning);

    await activeBoss.start({ attempts: 2 });
    await activeBoss.createQueue(WORKER_SMOKE_QUEUE, queueOptions);
    await activeBoss.createQueue(SOURCE_MONITOR_QUEUE, SOURCE_MONITOR_QUEUE_OPTIONS);
    await activeBoss.createQueue(CHANGE_DETECT_QUEUE, CHANGE_DETECT_QUEUE_OPTIONS);
    await activeBoss.createQueue(IMPACT_ANALYZE_QUEUE, IMPACT_ANALYZE_QUEUE_OPTIONS);
    await activeBoss.createQueue(BACKUP_QUEUE, BACKUP_QUEUE_OPTIONS);
    await activeBoss.createQueue(EXBO_ITEM_PREVIEW_QUEUE, EXBO_ITEM_PREVIEW_QUEUE_OPTIONS);
    await activeBoss.createQueue(EXBO_ITEM_APPLY_QUEUE, EXBO_ITEM_APPLY_QUEUE_OPTIONS);
    await activeBoss.work<unknown>(
      WORKER_SMOKE_QUEUE,
      workOptions,
      async (jobs: Job<unknown>[]) => {
        for (const job of jobs) {
          await processTrackedJob(activeClient, logger, smokeDefinition, job as JobLike);
        }
      },
    );

    const sourceMonitorDefinition =
      options.sourceMonitorDefinition ??
      createSourceMonitorDefinition({
        client: activeClient,
        storage,
        boss: activeBoss,
        logger,
        ...(options.adapterRegistry ? { registry: options.adapterRegistry } : {}),
        ...(options.adapterRuntime ? { runtime: options.adapterRuntime } : {}),
      });
    await activeBoss.work<unknown>(
      SOURCE_MONITOR_QUEUE,
      workOptions,
      async (jobs: Job<unknown>[]) => {
        for (const job of jobs) {
          await processTrackedJob(activeClient, logger, sourceMonitorDefinition, job as JobLike);
        }
      },
    );

    const changeDetectDefinition =
      options.changeDetectDefinition ??
      createChangeDetectDefinition({
        client: activeClient,
        logger,
        boss: activeBoss,
      });
    await activeBoss.work<unknown>(
      CHANGE_DETECT_QUEUE,
      workOptions,
      async (jobs: Job<unknown>[]) => {
        for (const job of jobs) {
          await processTrackedJob(activeClient, logger, changeDetectDefinition, job as JobLike);
        }
      },
    );

    const impactAnalyzeDefinition =
      options.impactAnalyzeDefinition ??
      createImpactAnalyzeDefinition({
        client: activeClient,
        logger,
      });
    await activeBoss.work<unknown>(
      IMPACT_ANALYZE_QUEUE,
      workOptions,
      async (jobs: Job<unknown>[]) => {
        for (const job of jobs) {
          await processTrackedJob(activeClient, logger, impactAnalyzeDefinition, job as JobLike);
        }
      },
    );

    const backupDefinition =
      options.backupDefinition ??
      createBackupDefinition({
        client: activeClient,
        storage: backupStorage,
        bucket: config.s3?.bucket ?? null,
        databaseUrl: config.databaseUrl,
        maintenanceUrl: config.backupRestoreMaintenanceUrl,
        logger,
      });
    await activeBoss.work<unknown>(BACKUP_QUEUE, workOptions, async (jobs: Job<unknown>[]) => {
      for (const job of jobs) {
        await processTrackedJob(activeClient, logger, backupDefinition, job as JobLike);
      }
    });

    const exboItemPreviewDefinition =
      options.exboItemPreviewDefinition ?? createExboItemPreviewDefinition(activeClient);
    await activeBoss.work<unknown>(
      EXBO_ITEM_PREVIEW_QUEUE,
      { ...workOptions, localConcurrency: 1 },
      async (jobs: Job<unknown>[]) => {
        for (const job of jobs) {
          await processTrackedJob(activeClient, logger, exboItemPreviewDefinition, job as JobLike);
        }
      },
    );

    const exboItemApplyDefinition =
      options.exboItemApplyDefinition ?? createExboItemApplyDefinition(activeClient, storage);
    await activeBoss.work<unknown>(
      EXBO_ITEM_APPLY_QUEUE,
      { ...workOptions, localConcurrency: 1 },
      async (jobs: Job<unknown>[]) => {
        for (const job of jobs) {
          await processTrackedJob(activeClient, logger, exboItemApplyDefinition, job as JobLike);
        }
      },
    );

    const scheduler =
      options.scheduler ??
      createMonitorScheduler({ client: activeClient, boss: activeBoss, logger });
    const scheduleSummary = await scheduler.sync();
    logger.info("schedules_synced", { ...scheduleSummary });

    started = true;
    logger.info("startup", {
      database: redactDatabaseUrl(config.databaseUrl),
      pgBossSchema: config.pgBossSchema,
      queues: [
        WORKER_SMOKE_QUEUE,
        SOURCE_MONITOR_QUEUE,
        CHANGE_DETECT_QUEUE,
        IMPACT_ANALYZE_QUEUE,
        BACKUP_QUEUE,
        EXBO_ITEM_PREVIEW_QUEUE,
        EXBO_ITEM_APPLY_QUEUE,
      ],
      concurrency: config.concurrency,
      smokeJobEnabled: config.smokeJobEnabled,
      s3Configured: config.s3 !== null,
      s3Bucket: config.s3?.bucket ?? null,
      backupStorageConfigured: backupStorage !== null,
      schedules: scheduleSummary,
    });

    if (config.smokeJobEnabled) {
      await enqueueSmokeJob("startup_smoke");
    }
  }

  async function doStop(reason: string): Promise<void> {
    if (stopped) {
      return;
    }
    stopped = true;
    const stopStartedAt = Date.now();
    logger.info("shutdown", { reason, started: started });

    const failures: ShutdownFailure[] = [];

    // pg-boss must not be asked to stop twice after a failed stop() call, so the
    // attempt is recorded before awaiting and never repeated.
    if (boss && !bossStopAttempted) {
      bossStopAttempted = true;
      try {
        await boss.stop({
          graceful: true,
          timeout: config.shutdownTimeoutMs,
          close: true,
        });
      } catch (error) {
        const message = sanitizeErrorMessage(error);
        failures.push({ stage: "pgboss_stop", message });
        logger.error("shutdown_error", {
          stage: "pgboss_stop",
          error: message,
        });
      }
    }

    // The owned DB client is closed even when pg-boss shutdown failed.
    if (client && ownsClient && !clientCloseAttempted) {
      clientCloseAttempted = true;
      try {
        await closeClient(client);
      } catch (error) {
        const message = sanitizeErrorMessage(error);
        failures.push({ stage: "db_close", message });
        logger.error("shutdown_error", {
          stage: "db_close",
          error: message,
        });
      }
    }

    started = false;
    if (failures.length > 0) {
      throw new WorkerShutdownError(failures);
    }
    logger.info("shutdown_completed", {
      reason,
      durationMs: Date.now() - stopStartedAt,
    });
  }

  async function stop(reason = "shutdown"): Promise<void> {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = doStop(reason);
    return stopPromise;
  }

  return {
    start,
    stop,
    enqueueSmokeJob,
    enqueueSourceMonitorJob,
    enqueueBackupJob,
    isStarted: () => started && !stopped,
  };
}
