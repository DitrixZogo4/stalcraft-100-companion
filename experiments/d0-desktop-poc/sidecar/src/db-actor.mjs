import { randomUUID } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { Database, constants as sqliteConstants } from "node:sqlite";
import { AppError } from "./errors.mjs";
import { assertServiceSql } from "./sql-guard.mjs";
import { MIGRATIONS } from "./migrations.mjs";
import { runBeforeCommitChecks } from "./deferred-checks.mjs";

/**
 * DB actor worker: the only thread that ever touches the SQLite connection.
 * It serializes every statement/transaction request, enforces the service SQL
 * guard plus an engine-level authorizer in service mode, runs deferred checks
 * before COMMIT, and keeps transaction control exclusively internal.
 */

if (!parentPort) {
  throw new Error("db-actor.mjs must be started as a worker thread");
}
const port = parentPort;

/** @type {Database | null} */
let db = null;
let internalMode = true;
/**
 * Actor-owned transaction lease. The token is generated here in the DB actor
 * for every BEGIN (explicit txBegin or auto-wrapped write), returned to the
 * caller only for explicit transactions, required on every scoped statement
 * and on COMMIT/ROLLBACK, and cleared as soon as the transaction ends (commit,
 * rollback or failed commit).
 * @type {{ token: string } | null}
 */
let activeLease = null;

const ALLOWED_ACTIONS = new Set([
  sqliteConstants.SQLITE_SELECT,
  sqliteConstants.SQLITE_READ,
  sqliteConstants.SQLITE_FUNCTION,
  sqliteConstants.SQLITE_INSERT,
  sqliteConstants.SQLITE_UPDATE,
  sqliteConstants.SQLITE_DELETE,
]);

const DENIED_FUNCTIONS = new Set(["load_extension"]);

const SQLITE_OK = sqliteConstants.SQLITE_OK;
const SQLITE_DENY = sqliteConstants.SQLITE_DENY;

/**
 * Engine-level authorizer. In service mode only reads, DML and ordinary
 * functions are allowed; transaction control, PRAGMA, ATTACH/DETACH, DDL and
 * VACUUM are denied by SQLite itself ("not authorized").
 */
function authorizer(action, arg1, arg2) {
  if (internalMode) return SQLITE_OK;
  if (!ALLOWED_ACTIONS.has(action)) return SQLITE_DENY;
  if (action === sqliteConstants.SQLITE_FUNCTION && DENIED_FUNCTIONS.has(String(arg2)))
    return SQLITE_DENY;
  return SQLITE_OK;
}

/** @template T @param {() => T} fn @returns {T} */
function withInternal(fn) {
  const previous = internalMode;
  internalMode = true;
  try {
    return fn();
  } finally {
    internalMode = previous;
  }
}

/**
 * Maps node:sqlite / AppError failures into the stable RPC error shape.
 * @param {unknown} error
 * @returns {AppError}
 */
function mapError(error) {
  if (error instanceof AppError) return error;
  const record = /** @type {{ errcode?: unknown, errstr?: unknown, message?: unknown }} */ (
    error ?? {}
  );
  const errcode = typeof record.errcode === "number" ? record.errcode : null;
  const message = typeof record.message === "string" ? record.message : String(error);
  const meta = {
    sqliteCode: errcode,
    sqliteErrstr: typeof record.errstr === "string" ? record.errstr : null,
  };
  if (errcode === 23) return new AppError("SQL_FORBIDDEN", message, meta);
  const match = /^constraint:([A-Za-z0-9_]+):\s*([\s\S]*)$/.exec(message);
  if (match) {
    return new AppError("CONSTRAINT_VIOLATION", message, {
      ...meta,
      constraint: match[1],
      pgCode: "23514",
    });
  }
  if (errcode === 1811 || errcode === 275 || errcode === 19) {
    return new AppError("CONSTRAINT_VIOLATION", message, { ...meta, pgCode: "23514" });
  }
  if (errcode === 2067 || errcode === 1555)
    return new AppError("CONSTRAINT_UNIQUE", message, { ...meta, pgCode: "23505" });
  if (errcode === 787)
    return new AppError("CONSTRAINT_FOREIGN_KEY", message, { ...meta, pgCode: "23503" });
  if (errcode === 1299)
    return new AppError("CONSTRAINT_NOT_NULL", message, { ...meta, pgCode: "23502" });
  if (errcode === 5 || errcode === 6 || errcode === 261 || errcode === 262 || errcode === 517) {
    return new AppError("DB_BUSY", message, meta);
  }
  return new AppError("SQLITE_ERROR", message, meta);
}

/**
 * @param {unknown} params
 * @returns {(string | number | bigint | null)[]}
 */
function normalizeParams(params) {
  if (params === undefined || params === null) return [];
  if (!Array.isArray(params)) throw new AppError("INVALID_INPUT", "params must be an array");
  if (params.length > 100) throw new AppError("INVALID_INPUT", "too many SQL parameters (max 100)");
  return params.map((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" || typeof value === "bigint") return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value))
        throw new AppError("INVALID_INPUT", "SQL parameter numbers must be finite");
      return value;
    }
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "object") return JSON.stringify(value);
    throw new AppError("INVALID_INPUT", `unsupported SQL parameter type: ${typeof value}`);
  });
}

/**
 * @param {string} sql
 * @param {unknown} params
 * @returns {{ rows: Record<string, unknown>[], changes: number }}
 */
function execPrepared(sql, params) {
  const bound = normalizeParams(params);
  const stmt = db.prepare(sql);
  try {
    const columns = stmt.columns();
    if (columns.length > 0) {
      const rows = stmt.all(...bound).map((row) => Object.assign({}, row));
      return { rows, changes: rows.length };
    }
    const info = stmt.run(...bound);
    return { rows: [], changes: Number(info.changes ?? 0) };
  } finally {
    try {
      stmt.close();
    } catch {
      // statement already finalized
    }
  }
}

function readPragmasInternal() {
  return withInternal(() => {
    const read = (name) => {
      const row = db.prepare(`PRAGMA ${name}`).get();
      return row ? Object.values(row)[0] : null;
    };
    return {
      journal_mode: String(read("journal_mode")),
      foreign_keys: Number(read("foreign_keys")),
      recursive_triggers: Number(read("recursive_triggers")),
      busy_timeout: Number(read("busy_timeout")),
      synchronous: Number(read("synchronous")),
      trusted_schema: Number(read("trusted_schema")),
    };
  });
}

function applyMigrations() {
  return withInternal(() => {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    const applied = hasTable
      ? db
          .prepare("SELECT version FROM schema_migrations ORDER BY version")
          .all()
          .map((row) => Number(row.version))
      : [];
    const pending = MIGRATIONS.filter((migration) => !applied.includes(migration.version));
    const newlyApplied = [];
    if (pending.length > 0) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const migration of pending) {
          db.exec(migration.sql);
          db.prepare(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
          ).run(migration.version, migration.name, new Date().toISOString());
          newlyApplied.push(migration.version);
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // rollback failure is masked by the original error
        }
        throw error;
      }
    }
    return {
      applied: MIGRATIONS.map((m) => m.version).filter(
        (v) => applied.includes(v) || newlyApplied.includes(v),
      ),
      newlyApplied,
    };
  });
}

function openDatabase() {
  const dbPath = workerData?.dbPath;
  if (typeof dbPath !== "string" || dbPath.length === 0)
    throw new AppError("CONFIG_ERROR", "workerData.dbPath is required");
  db = new Database(dbPath, {
    enableForeignKeyConstraints: true,
    timeout: 5000,
    defensive: true,
    allowExtension: false,
  });
  // Top-level-only UDF: never referenced from schema objects (trusted_schema=OFF stays ON).
  db.function("casefold", { deterministic: true, varargs: true }, (value) =>
    value === null || value === undefined ? null : String(value).toLowerCase(),
  );
  withInternal(() => {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA trusted_schema = OFF");
  });
  db.setAuthorizer(authorizer);
  const pragmas = readPragmasInternal();
  const expected = {
    foreign_keys: 1,
    recursive_triggers: 1,
    busy_timeout: 5000,
    synchronous: 2,
    trusted_schema: 0,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (pragmas[key] !== value)
      throw new AppError(
        "PRAGMA_BASELINE_FAILED",
        `pragma ${key} is ${pragmas[key]}, expected ${value}`,
        { pragmas },
      );
  }
  if (pragmas.journal_mode !== "wal" && pragmas.journal_mode !== "memory") {
    throw new AppError(
      "PRAGMA_BASELINE_FAILED",
      `journal_mode is ${pragmas.journal_mode}, expected wal`,
      { pragmas },
    );
  }
  const migrations = applyMigrations();
  internalMode = false;
  let sqliteVersion = "unknown";
  try {
    const row = withInternal(() => db.prepare("SELECT sqlite_version() AS v").get());
    sqliteVersion = String(row.v);
  } catch {
    // keep "unknown"
  }
  return { dbPath, pragmas, migrations, sqliteVersion };
}

/**
 * @param {string} message
 * @param {string} reason
 * @param {Record<string, unknown>} [extra]
 */
function leaseExpired(message, reason, extra = {}) {
  return new AppError("DB_LEASE_EXPIRED", message, { reason, ...extra });
}

/**
 * Validates a lease token against the actor-owned active lease. This check
 * lives inside the DB actor, so a stale handle or a foreign token is rejected
 * even when the client-side guard is bypassed.
 * @param {unknown} leaseToken
 * @param {string} operation
 */
function requireActiveLease(leaseToken, operation) {
  if (typeof leaseToken !== "string" || leaseToken.length === 0) {
    throw leaseExpired(`${operation} requires a transaction lease token`, "missing_lease_token");
  }
  if (!activeLease) {
    throw leaseExpired(
      `${operation} rejected: transaction lease is no longer active (stale handle)`,
      "no_active_lease",
    );
  }
  if (leaseToken !== activeLease.token) {
    throw leaseExpired(
      `${operation} rejected: lease token does not match the active transaction`,
      "token_mismatch",
    );
  }
}

function handleExecService(msg) {
  const { kind } = assertServiceSql(msg.sql);
  const params = normalizeParams(msg.params);

  // A tx-scoped flag without a token is never accepted (old protocol shape).
  if (msg.tx === true && (msg.leaseToken === undefined || msg.leaseToken === null)) {
    throw leaseExpired(
      "transaction-scoped statement without a lease token is rejected",
      "missing_lease_token",
    );
  }

  // Lease-scoped statement: the actor itself must see this exact token as active.
  if (msg.leaseToken !== undefined && msg.leaseToken !== null) {
    requireActiveLease(msg.leaseToken, "transaction statement");
    return execPrepared(msg.sql, params);
  }

  // Standalone statement: must not join or disturb an active transaction.
  if (activeLease) {
    throw new AppError("DB_LEASE_HELD", "a transaction lease is currently held by another request");
  }
  if (kind === "read") return execPrepared(msg.sql, params);

  // Auto-wrapped write transaction: BEGIN, statement, deferred checks, COMMIT.
  // Its lease token is actor-internal and never exposed to any client.
  withInternal(() => db.exec("BEGIN IMMEDIATE"));
  activeLease = { token: `autowrap:${randomUUID()}` };
  try {
    const result = execPrepared(msg.sql, params);
    runBeforeCommitChecks(db);
    withInternal(() => db.exec("COMMIT"));
    activeLease = null;
    return result;
  } catch (error) {
    try {
      withInternal(() => db.exec("ROLLBACK"));
    } catch {
      // ignore rollback failure, original error wins
    }
    activeLease = null;
    throw error;
  }
}

function txBegin() {
  if (activeLease)
    throw new AppError("NESTED_TRANSACTION_LEASE", "a transaction lease is already active");
  withInternal(() => db.exec("BEGIN IMMEDIATE"));
  const lease = { token: randomUUID() };
  activeLease = lease;
  return { active: true, leaseToken: lease.token };
}

function txCommit(msg) {
  requireActiveLease(msg.leaseToken, "txCommit");
  try {
    runBeforeCommitChecks(db);
    withInternal(() => db.exec("COMMIT"));
    activeLease = null;
    return { committed: true };
  } catch (error) {
    try {
      withInternal(() => db.exec("ROLLBACK"));
    } catch {
      // ignore rollback failure, original error wins
    }
    // Token is invalid after both successful and failed commit attempts.
    activeLease = null;
    throw error;
  }
}

function txRollback(msg) {
  requireActiveLease(msg.leaseToken, "txRollback");
  withInternal(() => db.exec("ROLLBACK"));
  activeLease = null;
  return { rolledBack: true };
}

function probeAuthorizer(msg) {
  if (typeof msg.sql !== "string" || msg.sql.length === 0 || msg.sql.length > 4096) {
    throw new AppError("INVALID_INPUT", "probe sql must be a non-empty string up to 4096 chars");
  }
  try {
    db.exec(msg.sql);
    return { executed: true };
  } catch (error) {
    throw mapError(error);
  }
}

function testBusy(msg) {
  const ms = Number(msg.ms);
  if (!Number.isFinite(ms) || ms < 0 || ms > 30000)
    throw new AppError("INVALID_INPUT", "ms must be between 0 and 30000");
  const duration = Math.trunc(ms);
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, duration);
  return { busyMs: duration };
}

function integrityCheck() {
  return withInternal(() => {
    const rows = db
      .prepare("PRAGMA integrity_check")
      .all()
      .map((row) => Object.assign({}, row));
    const result = rows.map((row) => String(Object.values(row)[0]));
    return { ok: result.length === 1 && result[0] === "ok", result };
  });
}

function getPragmas() {
  return { pragmas: readPragmasInternal() };
}

function closeDatabase() {
  if (activeLease) {
    try {
      withInternal(() => db.exec("ROLLBACK"));
    } catch {
      // best effort
    }
    activeLease = null;
  }
  if (db) {
    db.close();
    db = null;
  }
  return { closed: true };
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object")
    throw new AppError("INVALID_INPUT", "worker message must be an object");
  switch (msg.op) {
    case "execService":
      return handleExecService(msg);
    case "txBegin":
      return txBegin();
    case "txCommit":
      return txCommit(msg);
    case "txRollback":
      return txRollback(msg);
    case "probeAuthorizer":
      return probeAuthorizer(msg);
    case "testBusy":
      return testBusy(msg);
    case "integrityCheck":
      return integrityCheck();
    case "getPragmas":
      return getPragmas();
    case "close":
      return closeDatabase();
    default:
      throw new AppError("UNKNOWN_OP", `unknown DB actor op: ${String(msg.op)}`);
  }
}

let startup;
try {
  startup = openDatabase();
} catch (error) {
  const mapped = mapError(error);
  port.postMessage({
    type: "fatal",
    error: { code: mapped.code, message: mapped.message, details: mapped.details ?? null },
  });
  process.exitCode = 1;
  port.close();
}

if (startup) {
  port.on("message", (msg) => {
    const id = msg?.id ?? null;
    try {
      const result = handleMessage(msg);
      port.postMessage({ id, ok: true, result });
      if (msg.op === "close") port.close();
    } catch (error) {
      const mapped = mapError(error);
      port.postMessage({
        id,
        ok: false,
        error: { code: mapped.code, message: mapped.message, details: mapped.details ?? null },
      });
    }
  });
  port.postMessage({ type: "ready", result: { ...startup, pid: process.pid } });
}
