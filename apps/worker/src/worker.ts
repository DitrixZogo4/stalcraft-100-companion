import {
  closeDbClient,
  createDbClient,
  redactDatabaseUrl,
  type DbClient,
} from "@stalcraft/db/client";
import { PgBoss, type Job, type Queue, type Warning, type WorkOptions } from "pg-boss";
import type { WorkerConfig } from "./config.ts";
import { sanitizeErrorMessage } from "./errors.ts";
import { createLogger, type Logger } from "./logger.ts";
import { buildWorkOptions, WORKER_SMOKE_QUEUE, WORKER_SMOKE_QUEUE_OPTIONS } from "./queues.ts";
import { processTrackedJob, type JobLike, type TrackedJobDefinition } from "./run-job.ts";
import { createWorkerSmokeDefinition, type WorkerSmokeJobData } from "./worker-smoke.ts";

export interface CreateWorkerOptions {
  readonly config: WorkerConfig;
  readonly logger?: Logger;
  /** Optional injected database client (tests). The worker closes it only if it created it. */
  readonly client?: DbClient;
  /** Optional injected PgBoss instance (tests). */
  readonly boss?: PgBoss;
  readonly bossFactory?: (config: WorkerConfig) => PgBoss;
  readonly smokeDefinition?: TrackedJobDefinition<WorkerSmokeJobData>;
  readonly queueOptions?: Omit<Queue, "name">;
  readonly workOptions?: WorkOptions;
}

export interface WorkerController {
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
  enqueueSmokeJob(source?: string): Promise<string>;
  isStarted(): boolean;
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
    // Cron scheduling is intentionally disabled until monitoring jobs (T-701) exist.
    schedule: false,
  });
}

export function createWorker(options: CreateWorkerOptions): WorkerController {
  const { config } = options;
  const logger = options.logger ?? createLogger();
  const smokeDefinition = options.smokeDefinition ?? createWorkerSmokeDefinition();
  const queueOptions = options.queueOptions ?? WORKER_SMOKE_QUEUE_OPTIONS;
  const workOptions = options.workOptions ?? buildWorkOptions(config.concurrency);

  let client: DbClient | null = options.client ?? null;
  let ownsClient = options.client === undefined;
  let boss: PgBoss | null = options.boss ?? null;
  let started = false;
  let stopped = false;
  let stopPromise: Promise<void> | null = null;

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

  async function start(): Promise<void> {
    if (started) {
      return;
    }
    if (stopped) {
      throw new Error("Worker has already been stopped.");
    }

    if (!client) {
      client = createDbClient(config.databaseUrl);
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
    await activeBoss.work<unknown>(
      WORKER_SMOKE_QUEUE,
      workOptions,
      async (jobs: Job<unknown>[]) => {
        for (const job of jobs) {
          await processTrackedJob(activeClient, logger, smokeDefinition, job as JobLike);
        }
      },
    );

    started = true;
    logger.info("startup", {
      database: redactDatabaseUrl(config.databaseUrl),
      pgBossSchema: config.pgBossSchema,
      queues: [WORKER_SMOKE_QUEUE],
      concurrency: config.concurrency,
      smokeJobEnabled: config.smokeJobEnabled,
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

    if (boss) {
      try {
        await boss.stop({
          graceful: true,
          timeout: config.shutdownTimeoutMs,
          close: true,
        });
      } catch (error) {
        logger.error("shutdown_error", {
          stage: "pgboss_stop",
          error: sanitizeErrorMessage(error),
        });
      }
    }

    if (client && ownsClient) {
      try {
        await closeDbClient(client);
      } catch (error) {
        logger.error("shutdown_error", {
          stage: "db_close",
          error: sanitizeErrorMessage(error),
        });
      }
    }

    started = false;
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
    isStarted: () => started && !stopped,
  };
}
