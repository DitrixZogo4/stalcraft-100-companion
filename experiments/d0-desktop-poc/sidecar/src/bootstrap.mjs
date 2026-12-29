import fs from "node:fs";
import path from "node:path";
import { DbClient } from "./db-client.mjs";
import { createGuidesService } from "./guides-service.mjs";
import { createBackupService } from "./backup-service.mjs";
import { createRpcRouter, PROTOCOL_VERSION } from "./rpc-router.mjs";
import { logEvent } from "./logger.mjs";

/**
 * D0b sidecar bootstrap shared by the production entry (staged into the
 * installer, registers production RPC methods only) and the development/CI
 * entry which passes extra handler factories for verification scenarios.
 *
 * Storage contract (D0b):
 * - Production is started by the Rust shell with `--storage <dir>` where the
 *   shell resolved `%LOCALAPPDATA%\StalcraftCompanion`; layout:
 *   user.db, content/, media/, backups/, logs/.
 * - Tests/dev may pass explicit `--db <file>` instead; there is NO implicit
 *   TEMP fallback in D0b: without --storage or --db startup fails clearly.
 */

export const PRODUCTION_METHOD_NAMES = Object.freeze([
  "backups.create",
  "backups.export",
  "backups.list",
  "backups.restore",
  "backups.scheduled",
  "backups.status",
  "backups.verify",
  "backups.verifyLatest",
  "guides.createDraft",
  "guides.list",
  "guides.publish",
  "guides.submit",
  "health",
]);

const DEFAULT_RPC_TIMEOUT_MS = 10000;
const DEFAULT_SHUTDOWN_DRAIN_MS = 5000;

function parseRpcTimeoutMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_RPC_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 50 || value > 60000) return DEFAULT_RPC_TIMEOUT_MS;
  return value;
}

function parseShutdownDrainMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "")
    return DEFAULT_SHUTDOWN_DRAIN_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 50 || value > 30000) return DEFAULT_SHUTDOWN_DRAIN_MS;
  return value;
}

function parseArgs(argv, env) {
  const options = {
    dbPath: env.D0A_DB_PATH || null,
    storageDir: env.D0B_STORAGE_DIR || null,
    backupsDir: env.D0B_BACKUPS_DIR || null,
    appVersion: env.D0B_APP_VERSION || "0.0.0-dev",
    printMethods: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : "");
    if (arg === "--db") options.dbPath = next();
    else if (arg.startsWith("--db=")) options.dbPath = arg.slice("--db=".length);
    else if (arg === "--storage") options.storageDir = next();
    else if (arg.startsWith("--storage=")) options.storageDir = arg.slice("--storage=".length);
    else if (arg === "--backups-dir") options.backupsDir = next();
    else if (arg.startsWith("--backups-dir="))
      options.backupsDir = arg.slice("--backups-dir=".length);
    else if (arg === "--app-version") options.appVersion = next();
    else if (arg.startsWith("--app-version="))
      options.appVersion = arg.slice("--app-version=".length);
    else if (arg === "--print-methods") options.printMethods = true;
  }
  return options;
}

/**
 * @param {{ createExtraHandlers?: null | ((ctx: { db: DbClient, guides: any, backups: any }) => Record<string, Function>), extraMethodNames?: string[], allowFaultInjection?: boolean }} [options]
 */
export async function startSidecar({
  createExtraHandlers = null,
  extraMethodNames = [],
  allowFaultInjection = false,
} = {}) {
  const args = parseArgs(process.argv.slice(2), process.env);

  if (args.printMethods) {
    const methods = [...PRODUCTION_METHOD_NAMES, ...extraMethodNames].sort();
    process.stdout.write(
      `${JSON.stringify({ production: extraMethodNames.length === 0, methods })}\n`,
    );
    process.exit(0);
  }

  const rpcTimeoutMs = parseRpcTimeoutMs(process.env.D0A_RPC_TIMEOUT_MS);
  const shutdownDrainMs = parseShutdownDrainMs(process.env.D0B_SHUTDOWN_DRAIN_MS);

  let storageDir = null;
  let dbPath = null;
  let backupsDir = null;
  let createdDirs = null;
  try {
    if (args.storageDir && args.dbPath) {
      throw Object.assign(new Error("use either --storage or --db, not both"), {
        code: "CONFIG_ERROR",
      });
    }
    if (args.storageDir) {
      storageDir = path.resolve(args.storageDir);
      if (!path.isAbsolute(storageDir)) {
        throw Object.assign(new Error("storage path must resolve absolutely"), {
          code: "CONFIG_ERROR",
        });
      }
      const requiredDirs = ["content", "media", "backups", "logs"];
      fs.mkdirSync(storageDir, { recursive: true });
      for (const dir of requiredDirs) fs.mkdirSync(path.join(storageDir, dir), { recursive: true });
      // Verify writability now; never fall back to another location silently.
      const probe = path.join(storageDir, "logs", `.write-probe-${process.pid}`);
      fs.writeFileSync(probe, "ok", "utf8");
      fs.rmSync(probe, { force: true });
      dbPath = path.join(storageDir, "user.db");
      backupsDir = path.join(storageDir, "backups");
      createdDirs = [storageDir, ...requiredDirs.map((dir) => path.join(storageDir, dir))];
    } else if (args.dbPath) {
      dbPath = args.dbPath === ":memory:" ? ":memory:" : path.resolve(args.dbPath);
      if (dbPath !== ":memory:") {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        backupsDir = path.resolve(args.backupsDir || path.join(path.dirname(dbPath), "backups"));
        fs.mkdirSync(backupsDir, { recursive: true });
      } else {
        backupsDir = null;
      }
    } else {
      throw Object.assign(new Error("either --storage <directory> or --db <file> is required"), {
        code: "CONFIG_ERROR",
      });
    }
  } catch (error) {
    logEvent("error", "startup_failed", {
      code: error?.code ?? "STORAGE_UNAVAILABLE",
      message: String(error?.message ?? error),
    });
    process.exit(1);
  }

  const db = new DbClient({ dbPath, backupsDir, allowFaultInjection });
  let info;
  try {
    info = await db.open();
  } catch (error) {
    logEvent("error", "startup_failed", {
      code: error?.code ?? "INTERNAL_ERROR",
      message: String(error?.message ?? error),
    });
    process.exit(1);
  }

  const guides = createGuidesService(db);
  const backups = createBackupService({ db, dbPath, backupsDir, storageDir, logger: logEvent });

  const handlers = {
    // Main-thread only: never touches the DB actor, so it answers while the actor is busy.
    health: () => ({
      status: "ok",
      ready: true,
      pid: process.pid,
      protocol: PROTOCOL_VERSION,
      uptimeMs: Math.round(process.uptime() * 1000),
      node: process.version,
      execPath: process.execPath,
      sqliteVersion: info.sqliteVersion,
      appVersion: args.appVersion,
      dbPath: info.dbPath,
      storageDir,
      backupsDir,
      txActive: db.txActive,
    }),
    "guides.createDraft": (params) => guides.createDraft(params),
    "guides.submit": (params) => guides.submit(params),
    "guides.publish": (params) => guides.publish(params),
    "guides.list": (params) => guides.list(params),
    "backups.create": (params) => backups.createBackup(params),
    "backups.export": (params) => backups.exportBackup(params),
    "backups.list": (params) => backups.listBackups(params),
    "backups.restore": (params) => backups.restore(params),
    "backups.verify": (params) => backups.verifyBackup(params),
    "backups.verifyLatest": (params) => backups.verifyLatest(params),
    "backups.status": (params) => backups.status(params),
    "backups.scheduled": (params) => backups.scheduled(params),
  };
  if (createExtraHandlers) {
    Object.assign(handlers, createExtraHandlers({ db, guides, backups }));
  }

  let router = null;
  let shuttingDown = false;

  function writeProtocol(message) {
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
      // stdout gone; nothing left to notify
    }
  }

  /**
   * Unified shutdown sequence (budget: drain `shutdownDrainMs` + DB close;
   * Rust hard grace is 10s):
   * 1. reject new RPCs (router.stop + shuttingDown),
   * 2. drain in-flight handlers up to shutdownDrainMs,
   * 3. DB actor: rollback any still-active lease, safe WAL checkpoint(TRUNCATE),
   *    close SQLite,
   * 4. confirm via stdout `shutdown_complete` (with dbClosed) and exit.
   */
  async function shutdown(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    backups?.stopScheduler();
    logEvent("info", "shutdown_begin", { reason, budgetMs: shutdownDrainMs });
    try {
      router?.stop();
    } catch {
      // ignore
    }
    let drained = true;
    if (router) {
      let timer = null;
      const drainResult = await Promise.race([
        router.drain().then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), shutdownDrainMs);
          timer.unref?.();
        }),
      ]);
      drained = drainResult;
      if (timer) clearTimeout(timer);
    }
    if (!drained) logEvent("warn", "shutdown_drain_timeout", { budgetMs: shutdownDrainMs });

    let closeInfo = null;
    let thrownCloseError = null;
    try {
      closeInfo = await db.close();
    } catch (error) {
      thrownCloseError = {
        stage: "close",
        code: typeof error?.code === "string" ? error.code : "DB_CLOSE_FAILED",
        message: String(error?.message ?? error),
        sqliteCode: error?.details?.sqliteCode ?? null,
      };
    }
    const errors = Array.isArray(closeInfo?.errors)
      ? closeInfo.errors.map((entry) => ({ ...entry }))
      : [];
    if (!closeInfo) {
      thrownCloseError ??= {
        stage: "close",
        code: "DB_CLOSE_FAILED",
        message: "DB actor did not return close metadata",
        sqliteCode: null,
      };
      errors.push({ ...thrownCloseError });
    } else if (thrownCloseError) {
      errors.push({ ...thrownCloseError });
    }
    const dbClosed = closeInfo?.closed === true;
    const rollbackAttempted = closeInfo?.rollbackAttempted === true;
    const rollbackSucceeded = closeInfo?.rollbackSucceeded === true;
    const rolledBack = rollbackAttempted && rollbackSucceeded;
    const checkpointed = closeInfo?.checkpointed === true;
    const closeError = closeInfo?.closeError ?? thrownCloseError ?? null;
    const rollbackError = closeInfo?.rollbackError ?? null;
    const checkpointError = closeInfo?.checkpointError ?? null;
    const actorOk = closeInfo?.ok === true;
    const rollbackOk = !rollbackAttempted || rollbackSucceeded;
    // Fail closed: every mandatory condition must hold, including drain and
    // every close-stage check; partial success is never acknowledged as ok.
    const ok =
      dbClosed &&
      drained === true &&
      checkpointed &&
      rollbackOk &&
      actorOk &&
      closeError === null &&
      rollbackError === null &&
      checkpointError === null &&
      errors.length === 0;
    writeProtocol({
      type: "shutdown_complete",
      ok,
      reason,
      dbClosed,
      drained,
      rolledBack,
      rollbackAttempted,
      rollbackSucceeded,
      checkpointed,
      checkpoint: closeInfo?.checkpoint ?? null,
      closeError,
      rollbackError,
      checkpointError,
      errors,
      actorOk,
    });
    logEvent(ok ? "info" : "error", "shutdown_complete", {
      reason,
      ok,
      dbClosed,
      drained,
      rolledBack,
      rollbackAttempted,
      rollbackSucceeded,
      checkpointed,
      actorOk,
      errorCount: errors.length,
      ...(closeError ? { code: closeError.code } : {}),
    });
    process.exit(ok ? exitCode : 1);
  }

  process.on("SIGINT", () => {
    void shutdown("sigint");
  });
  process.on("SIGTERM", () => {
    void shutdown("sigterm");
  });
  process.stdin.on("close", () => {
    if (!shuttingDown) void shutdown("stdin_close");
  });
  process.stdout.on("error", () => {
    void shutdown("stdout_error");
  });

  // Ready handshake is written once before any request is processed.
  writeProtocol({
    type: "ready",
    protocol: PROTOCOL_VERSION,
    pid: process.pid,
    node: process.version,
    execPath: process.execPath,
    sqlite: info.sqliteVersion,
    appVersion: args.appVersion,
    dbPath: info.dbPath,
    storageDir,
    backupsDir,
    pragmas: info.pragmas,
    migrations: info.migrations,
    rpcTimeoutMs,
    shutdownDrainMs,
  });
  logEvent("info", "sidecar_ready", {
    pid: process.pid,
    protocol: PROTOCOL_VERSION,
    dbPath: info.dbPath,
    migrations: info.migrations,
    rpcTimeoutMs,
    shutdownDrainMs,
  });

  router = createRpcRouter({
    input: process.stdin,
    output: process.stdout,
    handlers,
    limits: { timeoutMs: rpcTimeoutMs },
    onInputEnd: () => {
      void shutdown("stdin_end");
    },
  });
  backups.startScheduler();
  if (storageDir) {
    void createdDirs;
  }
}
