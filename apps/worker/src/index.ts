import { loadLocalEnv, redactDatabaseUrl } from "@stalcraft/db/client";
import { loadWorkerConfig, type WorkerConfig } from "./config.ts";
import { sanitizeErrorMessage } from "./errors.ts";
import { createLogger, type Logger } from "./logger.ts";
import { createWorker } from "./worker.ts";

async function main(): Promise<void> {
  loadLocalEnv();
  const logger: Logger = createLogger({ service: "stalcraft-worker" });

  let config: WorkerConfig;
  try {
    config = loadWorkerConfig(process.env);
  } catch (error) {
    logger.error("startup_failed", {
      stage: "config",
      error: sanitizeErrorMessage(error),
    });
    process.exitCode = 1;
    return;
  }

  const worker = createWorker({ config, logger });
  let shutdownStarted = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    void worker.stop(signal).catch((error: unknown) => {
      logger.error("shutdown_failed", {
        signal,
        error: sanitizeErrorMessage(error),
      });
      process.exitCode = 1;
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  try {
    await worker.start();
  } catch (error) {
    logger.error("startup_failed", {
      stage: "start",
      database: redactDatabaseUrl(config.databaseUrl),
      error: sanitizeErrorMessage(error),
    });
    if (!shutdownStarted) {
      shutdownStarted = true;
      try {
        await worker.stop("startup_failure");
      } catch (stopError) {
        logger.error("shutdown_failed", {
          reason: "startup_failure",
          error: sanitizeErrorMessage(stopError),
        });
      }
    }
    process.exitCode = 1;
  }
}

void main();
