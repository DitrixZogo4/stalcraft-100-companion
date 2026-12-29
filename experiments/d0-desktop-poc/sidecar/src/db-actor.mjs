import { randomUUID } from "node:crypto";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { Database, backup as sqliteBackup, constants as sqliteConstants } from "node:sqlite";
import { AppError } from "./errors.mjs";
import { assertServiceSql } from "./sql-guard.mjs";
import { MIGRATIONS } from "./migrations.mjs";
import { runBeforeCommitChecks } from "./deferred-checks.mjs";

/**
 * DB actor worker: the only thread that ever touches the SQLite connection.
 * It serializes every statement/transaction/backup/restore request through a
 * single promise chain, enforces the service SQL guard plus an engine-level
 * authorizer in service mode, validates actor-owned transaction lease tokens,
 * runs deferred checks before COMMIT, and keeps transaction control exclusively
 * internal. Backups use the SQLite online backup API; restore swaps a validated
 * staging file while keeping the original database on any failure.
 */

if (!parentPort) {
  throw new Error("db-actor.mjs must be started as a worker thread");
}
const port = parentPort;
const WORKER_DB_PATH = typeof workerData?.dbPath === "string" ? workerData.dbPath : null;
const BACKUPS_DIR =
  typeof workerData?.backupsDir === "string" && workerData.backupsDir.length > 0
    ? workerData.backupsDir
    : WORKER_DB_PATH
      ? path.join(path.dirname(WORKER_DB_PATH), "backups")
      : null;

// Managed close-stage failures exist only for development/CI entries that
// explicitly opt in. Production bootstrap never sets allowFaultInjection, so
// production actors reject `configureFaults` as an unknown op.
const ALLOW_FAULT_INJECTION = workerData?.allowFaultInjection === true;
const injectedFaults = { rollback: false, checkpoint: false, close: false };

/** @type {Database | null} */
let db = null;
let internalMode = true;
/**
 * Actor-owned transaction lease. Token is generated here for every BEGIN
 * (explicit txBegin or auto-wrapped write), required on every scoped statement
 * and COMMIT/ROLLBACK, and cleared when the transaction ends.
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

const REQUIRED_TABLES = [
  "guides",
  "guide_version_items",
  "guide_versions",
  "schema_migrations",
  "source_revisions",
];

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

function stampForFile(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}` +
    `-${pad(date.getUTCMilliseconds(), 3)}`
  );
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/**
 * Validates a SQLite backup file with a separate read-only connection:
 * PRAGMA integrity_check must be exactly ["ok"], required tables must exist.
 * Never touches the main connection.
 */
function validateBackupFile(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.length > 2000) {
    throw new AppError("INVALID_INPUT", "backup path must be a non-empty string");
  }
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new AppError("NOT_FOUND", "backup file does not exist");
  let checkDb = null;
  try {
    checkDb = new Database(resolved, { readOnly: true, timeout: 1000 });
    const integrityRows = checkDb
      .prepare("PRAGMA integrity_check")
      .all()
      .map((row) => String(Object.values(row)[0]));
    if (integrityRows.length !== 1 || integrityRows[0] !== "ok") {
      throw new AppError(
        "BACKUP_INVALID",
        `integrity_check failed: ${integrityRows.slice(0, 3).join("; ")}`,
      );
    }
    const tables = new Set(
      checkDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    );
    const missing = REQUIRED_TABLES.filter((name) => !tables.has(name));
    if (missing.length > 0) {
      throw new AppError(
        "BACKUP_INVALID",
        `backup is missing required tables: ${missing.join(", ")}`,
      );
    }
    const count = (table) => Number(checkDb.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    const schemaVersionRow = checkDb
      .prepare("SELECT MAX(version) AS v FROM schema_migrations")
      .get();
    const schemaVersion = schemaVersionRow?.v === null ? 0 : Number(schemaVersionRow?.v ?? 0);
    const maxKnownVersion = MIGRATIONS[MIGRATIONS.length - 1].version;
    if (schemaVersion < 1 || schemaVersion > maxKnownVersion) {
      throw new AppError("BACKUP_INVALID", `unsupported backup schema version: ${schemaVersion}`);
    }
    return {
      integrity: "ok",
      integrityResult: integrityRows,
      schemaVersion,
      guidesCount: count("guides"),
      versionsCount: count("guide_versions"),
      bytes: fs.statSync(resolved).size,
      sha256: sha256File(resolved),
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "BACKUP_INVALID",
      `cannot read backup as SQLite database: ${error?.message ?? error}`,
      {
        sqliteCode: error?.errcode ?? null,
      },
    );
  } finally {
    try {
      checkDb?.close();
    } catch {
      // ignore close errors on invalid files
    }
  }
}

/**
 * Online backup through the SQLite backup API from the main connection to a
 * destination path. Must be called outside any active transaction. The
 * destination is normalized to a single-file DELETE-journal DB and validated.
 */
async function performBackup(destPath) {
  if (activeLease) {
    throw new AppError("DB_BUSY", "backup must run outside an active transaction");
  }
  if (!db) throw new AppError("DB_CLOSED", "database connection is closed");
  if (typeof destPath !== "string" || destPath.length === 0 || destPath.length > 2000) {
    throw new AppError("INVALID_INPUT", "backup destination path must be a non-empty string");
  }
  const resolved = path.resolve(destPath);
  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(`${resolved}${suffix}`, { force: true });
      } catch {
        // destination cleanup; backup will overwrite the main file
      }
    }
    await sqliteBackup(db, resolved);
    // Normalize the destination to a single self-contained file (no -wal/-shm).
    let clean = null;
    try {
      clean = new Database(resolved);
      clean.exec("PRAGMA journal_mode = DELETE");
      clean.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      try {
        clean?.close();
      } catch {
        // ignore
      }
    }
    for (const suffix of ["-wal", "-shm"]) {
      try {
        fs.rmSync(`${resolved}${suffix}`, { force: true });
      } catch {
        // ignore
      }
    }
    const validation = validateBackupFile(resolved);
    return {
      path: resolved,
      bytes: validation.bytes,
      sha256: validation.sha256,
      integrity: "ok",
      guidesCount: validation.guidesCount,
      versionsCount: validation.versionsCount,
      schemaVersion: validation.schemaVersion,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    throw mapError(error);
  }
}

async function applyMigrations() {
  return withInternal(async () => {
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
    let preMigrationBackup = null;
    if (pending.length > 0) {
      // Existing database upgrading from an older schema: back up before migrating.
      if (applied.length > 0 && BACKUPS_DIR) {
        try {
          fs.mkdirSync(BACKUPS_DIR, { recursive: true });
          const dest = path.join(BACKUPS_DIR, `pre-migration-${stampForFile()}.db`);
          const info = await performBackup(dest);
          preMigrationBackup = {
            fileName: path.basename(dest),
            bytes: info.bytes,
            sha256: info.sha256,
          };
        } catch (error) {
          throw new AppError(
            "MIGRATION_BACKUP_FAILED",
            `pre-migration backup failed; migrations were not applied: ${error?.message ?? error}`,
            { code: error?.code },
          );
        }
      }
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
      preMigrationBackup,
    };
  });
}

/**
 * Opens (or reopens) the SQLite connection at `dbPath`, applies baseline
 * pragmas, installs the authorizer + casefold UDF and optionally runs
 * migrations. Used both at startup and after a restore swap.
 */
async function openAndPrepare(dbPath, { runMigrations = true } = {}) {
  if (typeof dbPath !== "string" || dbPath.length === 0)
    throw new AppError("CONFIG_ERROR", "dbPath is required");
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
  internalMode = true;
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA trusted_schema = OFF");
  } finally {
    // authorizer is not installed yet during baseline pragmas
  }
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
  const migrations = runMigrations ? await applyMigrations() : { applied: [], newlyApplied: [] };
  internalMode = false;
  let sqliteVersion = "unknown";
  try {
    const row = withInternal(() => db.prepare("SELECT sqlite_version() AS v").get());
    sqliteVersion = String(row.v);
  } catch {
    // keep "unknown"
  }
  return { dbPath, backupsDir: BACKUPS_DIR, pragmas, migrations, sqliteVersion };
}

async function openDatabase() {
  if (typeof workerData?.dbPath !== "string" || workerData.dbPath.length === 0)
    throw new AppError("CONFIG_ERROR", "workerData.dbPath is required");
  return openAndPrepare(workerData.dbPath, { runMigrations: true });
}

function leaseExpired(message, reason, extra = {}) {
  return new AppError("DB_LEASE_EXPIRED", message, { reason, ...extra });
}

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

async function handleExecService(msg) {
  const { kind } = assertServiceSql(msg.sql);
  const params = normalizeParams(msg.params);

  if (msg.tx === true && (msg.leaseToken === undefined || msg.leaseToken === null)) {
    throw leaseExpired(
      "transaction-scoped statement without a lease token is rejected",
      "missing_lease_token",
    );
  }

  if (msg.leaseToken !== undefined && msg.leaseToken !== null) {
    requireActiveLease(msg.leaseToken, "transaction statement");
    return execPrepared(msg.sql, params);
  }

  if (activeLease) {
    throw new AppError("DB_LEASE_HELD", "a transaction lease is currently held by another request");
  }
  if (kind === "read") return execPrepared(msg.sql, params);

  // Auto-wrapped write transaction: BEGIN, statement, deferred checks, COMMIT.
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

async function backupOp(msg) {
  const result = await performBackup(msg.destPath);
  return result;
}

async function validateFileOp(msg) {
  return validateBackupFile(msg.path);
}

/**
 * Swaps a validated staging backup into the live database path inside the
 * actor. The main connection is closed first; the original file is moved
 * aside and restored if reopening/migrating/integrity checking the new file
 * fails. A clean WAL checkpoint happens on reopen.
 */
async function restoreFromStagingOp(msg) {
  if (activeLease) {
    throw new AppError("DB_BUSY", "restore must run outside an active transaction");
  }
  if (!db || !WORKER_DB_PATH) throw new AppError("DB_CLOSED", "database is not open");
  const stagingPath = path.resolve(String(msg.stagingPath ?? ""));
  if (!stagingPath || !fs.existsSync(stagingPath)) {
    throw new AppError("NOT_FOUND", "restore staging file does not exist");
  }
  // Validate the staging file BEFORE closing the live connection; on failure
  // the live database is untouched and remains usable.
  const stagingValidation = validateBackupFile(stagingPath);
  const dbPath = WORKER_DB_PATH;
  const rollbackPath = `${dbPath}.restore-original`;
  let movedOriginal = false;
  try {
    withInternal(() => {
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        // checkpoint best effort before closing
      }
    });
    db.close();
    db = null;
    for (const suffix of ["-wal", "-shm"]) {
      try {
        fs.rmSync(`${dbPath}${suffix}`, { force: true });
      } catch {
        // ignore
      }
    }
    for (const leftover of [rollbackPath, `${rollbackPath}-wal`, `${rollbackPath}-shm`]) {
      try {
        fs.rmSync(leftover, { force: true });
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(dbPath)) {
      fs.renameSync(dbPath, rollbackPath);
      movedOriginal = true;
    }
    fs.copyFileSync(stagingPath, dbPath);
    const reopened = await openAndPrepare(dbPath, { runMigrations: true });
    const check = integrityCheck();
    if (!check.ok) {
      throw new AppError(
        "RESTORE_FAILED",
        `integrity_check failed after restore: ${check.result.slice(0, 3).join("; ")}`,
      );
    }
    // Success: the previous database file is no longer needed (safety backup is in backups/).
    if (movedOriginal) {
      try {
        fs.rmSync(rollbackPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    const post = validateBackupFile(dbPath);
    return {
      restored: true,
      integrity: "ok",
      schemaVersion: post.schemaVersion,
      guidesCount: post.guidesCount,
      versionsCount: post.versionsCount,
      migrationsApplied: reopened.migrations.newlyApplied,
      stagingSchemaVersion: stagingValidation.schemaVersion,
    };
  } catch (error) {
    // Restore the original database file and reopen it; the caller keeps its data.
    try {
      if (db) {
        db.close();
        db = null;
      }
    } catch {
      // ignore
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(`${dbPath}${suffix}`, { force: true });
      } catch {
        // ignore
      }
    }
    if (movedOriginal && fs.existsSync(rollbackPath)) {
      try {
        fs.renameSync(rollbackPath, dbPath);
      } catch {
        // best effort below
      }
    }
    try {
      await openAndPrepare(dbPath, { runMigrations: false });
    } catch {
      // If even the original cannot be reopened, leave db null; subsequent ops fail cleanly.
    }
    if (error instanceof AppError) throw error;
    throw new AppError(
      "RESTORE_FAILED",
      `restore failed, original database restored: ${error?.message ?? error}`,
    );
  }
}

function configureFaults(msg) {
  if (!ALLOW_FAULT_INJECTION) {
    throw new AppError("UNKNOWN_OP", "unknown DB actor op: configureFaults");
  }
  const faults = msg?.faults;
  if (!faults || typeof faults !== "object" || Array.isArray(faults)) {
    throw new AppError("INVALID_INPUT", "configureFaults requires a faults object");
  }
  for (const [key, value] of Object.entries(faults)) {
    if (!(key in injectedFaults)) {
      throw new AppError("INVALID_INPUT", `unknown fault stage: ${key}`);
    }
    if (typeof value !== "boolean") {
      throw new AppError("INVALID_INPUT", `fault ${key} must be a boolean`);
    }
    injectedFaults[key] = value;
  }
  return { faults: { ...injectedFaults } };
}

function injectedFaultError(stage) {
  const error = new Error(`injected ${stage} failure`);
  error.code = "SQLITE_IOERR";
  error.errcode = 10;
  error.errstr = "injected fault";
  return error;
}

/** Keeps the original message and diagnostic SQLite code for close-stage errors. */
function closeStageError(stage, error) {
  const record = error && typeof error === "object" ? error : {};
  const mapped = mapError(error);
  const mappedDetails = mapped.details && typeof mapped.details === "object" ? mapped.details : {};
  return {
    stage,
    code: typeof record.code === "string" && record.code.length > 0 ? record.code : mapped.code,
    message: typeof record.message === "string" ? record.message : String(error),
    sqliteCode:
      typeof record.errcode === "number"
        ? record.errcode
        : typeof mappedDetails.sqliteCode === "number"
          ? mappedDetails.sqliteCode
          : null,
  };
}

/**
 * Fail-closed close. Each stage is attempted independently so diagnostics for
 * every failure survive; connection closure and safe DB termination are
 * reported separately. ok=true requires a closed connection, a completed
 * rollback when one was needed, a complete WAL checkpoint, and no errors.
 */
async function closeDatabase() {
  const errors = [];
  if (!db) {
    const error = {
      stage: "close",
      code: "DB_NOT_OPEN",
      message: "database connection is not open",
      sqliteCode: null,
    };
    return {
      closed: true,
      rollbackAttempted: false,
      rollbackSucceeded: false,
      rolledBack: false,
      checkpointed: false,
      checkpoint: null,
      closeError: null,
      rollbackError: null,
      checkpointError: null,
      errors: [error],
      ok: false,
    };
  }

  let rollbackAttempted = false;
  let rollbackSucceeded = false;
  let rollbackError = null;
  if (activeLease) {
    rollbackAttempted = true;
    try {
      if (injectedFaults.rollback) throw injectedFaultError("rollback");
      withInternal(() => db.exec("ROLLBACK"));
      rollbackSucceeded = true;
    } catch (error) {
      rollbackError = closeStageError("rollback", error);
      errors.push(rollbackError);
    } finally {
      activeLease = null;
    }
  }
  const rolledBack = rollbackAttempted && rollbackSucceeded;

  let checkpointed = false;
  let checkpointResult = null;
  let checkpointError = null;
  try {
    if (injectedFaults.checkpoint) throw injectedFaultError("checkpoint");
    checkpointResult = withInternal(() => {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      return row ? Object.assign({}, row) : null;
    });
    if (!checkpointResult) {
      throw new AppError("CHECKPOINT_INCOMPLETE", "WAL checkpoint returned no result");
    }
    checkpointed =
      Number(checkpointResult.busy ?? 0) === 0 &&
      Number(checkpointResult.checkpointed ?? 0) === Number(checkpointResult.log ?? 0);
    if (!checkpointed) {
      throw new AppError("CHECKPOINT_INCOMPLETE", "WAL checkpoint did not complete", {
        checkpoint: checkpointResult,
      });
    }
  } catch (error) {
    checkpointError = closeStageError("checkpoint", error);
    errors.push(checkpointError);
  }

  let closed = false;
  let closeError = null;
  try {
    if (injectedFaults.close) throw injectedFaultError("close");
    db.close();
    closed = true;
  } catch (error) {
    closeError = closeStageError("close", error);
    errors.push(closeError);
  } finally {
    db = null;
  }

  const ok =
    closed && (!rollbackAttempted || rollbackSucceeded) && checkpointed && errors.length === 0;
  return {
    closed,
    rollbackAttempted,
    rollbackSucceeded,
    rolledBack,
    checkpointed,
    checkpoint: checkpointResult,
    closeError,
    rollbackError,
    checkpointError,
    errors,
    ok,
  };
}

async function handleMessage(msg) {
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
    case "backup":
      return backupOp(msg);
    case "validateFile":
      return validateFileOp(msg);
    case "restoreFromStaging":
      return restoreFromStagingOp(msg);
    case "configureFaults":
      return configureFaults(msg);
    case "close":
      return closeDatabase();
    default:
      throw new AppError("UNKNOWN_OP", `unknown DB actor op: ${String(msg.op)}`);
  }
}

try {
  const startup = await openDatabase();
  let chain = Promise.resolve();
  port.on("message", (msg) => {
    chain = chain.then(async () => {
      const id = msg?.id ?? null;
      try {
        const result = await handleMessage(msg);
        port.postMessage({ id, ok: true, result });
        if (msg?.op === "close") port.close();
      } catch (error) {
        const mapped = mapError(error);
        port.postMessage({
          id,
          ok: false,
          error: { code: mapped.code, message: mapped.message, details: mapped.details ?? null },
        });
      }
    });
  });
  port.postMessage({ type: "ready", result: { ...startup, pid: process.pid } });
} catch (error) {
  const mapped = mapError(error);
  port.postMessage({
    type: "fatal",
    error: { code: mapped.code, message: mapped.message, details: mapped.details ?? null },
  });
  process.exitCode = 1;
  port.close();
}
