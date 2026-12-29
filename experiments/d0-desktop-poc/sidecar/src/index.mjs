#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DbClient } from "./db-client.mjs";
import { createGuidesService } from "./guides-service.mjs";
import { createRpcRouter, PROTOCOL_VERSION } from "./rpc-router.mjs";
import { logEvent } from "./logger.mjs";

/**
 * D0a desktop PoC sidecar entrypoint.
 *
 * Owns the local SQLite database, exposes the guides vertical slice over a
 * JSONL stdio RPC (one request/response per line), writes diagnostics only to
 * stderr and exits cleanly when stdin closes (parent exited) or on SIGTERM/SIGINT.
 */

const DEFAULT_DB_PATH = path.join(os.tmpdir(), "stalcraft-d0a-poc", "d0a.sqlite");
const DEFAULT_RPC_TIMEOUT_MS = 10000;

/**
 * Per-request response deadline in milliseconds. `D0A_RPC_TIMEOUT_MS` may lower
 * it (50..60000) for tests/tuning; invalid values fall back to the 10s default.
 * The timeout is a response deadline only - it never cancels the handler.
 */
function parseRpcTimeoutMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_RPC_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 50 || value > 60000) return DEFAULT_RPC_TIMEOUT_MS;
  return value;
}

const rpcTimeoutMs = parseRpcTimeoutMs(process.env.D0A_RPC_TIMEOUT_MS);

function parseArgs(argv) {
  let dbPath = process.env.D0A_DB_PATH || DEFAULT_DB_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db" && i + 1 < argv.length) {
      dbPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--db=")) {
      dbPath = arg.slice("--db=".length);
    }
  }
  return { dbPath };
}

const { dbPath } = parseArgs(process.argv.slice(2));
const db = new DbClient({ dbPath });
let info;
try {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  info = await db.open();
} catch (error) {
  logEvent("error", "startup_failed", {
    code: error?.code ?? "INTERNAL_ERROR",
    message: String(error?.message ?? error),
  });
  process.exit(1);
}

const guides = createGuidesService(db);
const handlers = {
  // Main-thread only: never touches the DB actor, so it answers while the actor is busy.
  health: () => ({
    status: "ok",
    ready: true,
    pid: process.pid,
    protocol: PROTOCOL_VERSION,
    uptimeMs: Math.round(process.uptime() * 1000),
    node: process.version,
    sqliteVersion: info.sqliteVersion,
    txActive: db.txActive,
  }),
  "guides.createDraft": (params) => guides.createDraft(params),
  "guides.submit": (params) => guides.submit(params),
  "guides.publish": (params) => guides.publish(params),
  "guides.list": (params) => guides.list(params),
  // Test-only methods (allowlisted, not used by the desktop UI).
  "test.commitHookFailure": () => guides.testCommitHookFailure(),
  "test.holdTransaction": (params) => guides.testHoldTransaction(params),
  "test.busyDb": (params) => guides.testBusyDb(params),
  "test.execSql": (params) => guides.testExecSql(params),
  "test.integrityCheck": () => guides.testIntegrityCheck(),
  "test.probeAuthorizer": (params) => guides.testProbeAuthorizer(params),
  "test.pragmas": () => guides.testPragmas(),
  "test.actorCall": (params) => guides.testActorCall(params),
};

let router = null;
let shuttingDown = false;

async function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent("info", "shutdown_begin", { reason });
  try {
    router?.stop();
  } catch {
    // ignore
  }
  const drain = router ? router.drain() : Promise.resolve();
  const drainTimeout = new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    timer.unref?.();
  });
  await Promise.race([drain, drainTimeout]);
  try {
    await db.close();
  } catch {
    // ignore
  }
  logEvent("info", "shutdown_complete", { reason });
  process.exit(exitCode);
}

process.on("SIGINT", () => {
  void shutdown("sigint");
});
process.on("SIGTERM", () => {
  void shutdown("sigterm");
});
process.stdin.on("end", () => {
  void shutdown("stdin_end");
});
process.stdin.on("close", () => {
  void shutdown("stdin_close");
});
process.stdout.on("error", () => {
  void shutdown("stdout_error");
});

// Ready handshake is written once before any request is processed.
process.stdout.write(
  `${JSON.stringify({
    type: "ready",
    protocol: PROTOCOL_VERSION,
    pid: process.pid,
    node: process.version,
    sqlite: info.sqliteVersion,
    dbPath: info.dbPath,
    pragmas: info.pragmas,
    migrations: info.migrations,
    rpcTimeoutMs,
  })}\n`,
);
logEvent("info", "sidecar_ready", {
  pid: process.pid,
  protocol: PROTOCOL_VERSION,
  dbPath: info.dbPath,
  migrations: info.migrations,
  rpcTimeoutMs,
});

router = createRpcRouter({
  input: process.stdin,
  output: process.stdout,
  handlers,
  limits: { timeoutMs: rpcTimeoutMs },
});
