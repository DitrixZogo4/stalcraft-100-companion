import { loadLocalEnv, redactDatabaseUrl } from "@stalcraft/db/client";
import { loadWorkerConfig, type WorkerConfig } from "./config.ts";
import { sanitizeErrorMessage } from "./errors.ts";
import { createLogger, type Logger } from "./logger.ts";
import { createWorker, type WorkerController } from "./worker.ts";

export interface SignalSource {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

export interface WorkerRuntimeDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: Logger;
  readonly createWorker?: (options: { config: WorkerConfig; logger: Logger }) => WorkerController;
  readonly signalTarget?: SignalSource;
  readonly setExitCode?: (code: number) => void;
  readonly loadEnv?: () => void;
}

export interface WorkerRuntime {
  /** Resolves when startup finishes (successfully or with a startup failure). */
  readonly ready: Promise<void>;
  /** Resolves when the shutdown sequence (if any) has settled. */
  waitForShutdown(): Promise<void>;
}

/**
 * Worker process lifecycle: configuration, startup, SIGTERM/SIGINT handling and
 * graceful shutdown. Dependencies are injectable so failure paths can be tested
 * without spawning real signals or breaking a real pg-boss instance.
 */
export function startWorkerRuntime(deps: WorkerRuntimeDeps = {}): WorkerRuntime {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? createLogger({ service: "stalcraft-worker" });
  const createWorkerFn =
    deps.createWorker ??
    ((options: { config: WorkerConfig; logger: Logger }): WorkerController =>
      createWorker(options));
  const signalTarget: SignalSource = deps.signalTarget ?? process;
  const setExitCode =
    deps.setExitCode ??
    ((code: number): void => {
      process.exitCode = code;
    });
  const loadEnv = deps.loadEnv ?? loadLocalEnv;

  let worker: WorkerController | null = null;
  let shutdownStarted = false;
  let shutdownPromise: Promise<void> = Promise.resolve();
  let exitCodeSet = false;

  const markFailure = (): void => {
    if (!exitCodeSet) {
      exitCodeSet = true;
      setExitCode(1);
    }
  };

  const runShutdown = (reason: string): Promise<void> => {
    if (shutdownStarted) {
      return shutdownPromise;
    }
    shutdownStarted = true;
    const activeWorker = worker;
    if (!activeWorker) {
      return shutdownPromise;
    }
    shutdownPromise = activeWorker.stop(reason).catch((error: unknown) => {
      logger.error("shutdown_failed", {
        reason,
        error: sanitizeErrorMessage(error),
      });
      markFailure();
    });
    return shutdownPromise;
  };

  signalTarget.on("SIGTERM", () => {
    void runShutdown("SIGTERM");
  });
  signalTarget.on("SIGINT", () => {
    void runShutdown("SIGINT");
  });

  const ready = (async (): Promise<void> => {
    try {
      loadEnv();
    } catch {
      // Loading .env is best-effort; variables may come from the process environment.
    }

    let config: WorkerConfig;
    try {
      config = loadWorkerConfig(env);
    } catch (error) {
      logger.error("startup_failed", {
        stage: "config",
        error: sanitizeErrorMessage(error),
      });
      markFailure();
      return;
    }

    const activeWorker = createWorkerFn({ config, logger });
    worker = activeWorker;

    try {
      await activeWorker.start();
    } catch (error) {
      logger.error("startup_failed", {
        stage: "start",
        database: redactDatabaseUrl(config.databaseUrl),
        error: sanitizeErrorMessage(error),
      });
      await runShutdown("startup_failure");
      markFailure();
    }
  })();

  return {
    ready,
    waitForShutdown: () => shutdownPromise,
  };
}

if (import.meta.main) {
  startWorkerRuntime();
}
