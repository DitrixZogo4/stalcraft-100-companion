import path from "node:path";
import { Worker } from "node:worker_threads";
import { AsyncLocalStorage } from "node:async_hooks";
import { AppError, toAppError } from "./errors.mjs";
import { assertServiceSql } from "./sql-guard.mjs";

/**
 * Main-thread DB client.
 *
 * - One DB actor worker owns the connection (single writer).
 * - Every standalone read/write is funnelled through a FIFO lease gate so
 *   RPCs arriving during a transaction wait instead of interleaving on the
 *   same SQLite connection (which would otherwise hit "cannot start a
 *   transaction within a transaction" or silently join the open transaction).
 * - AsyncLocalStorage marks the async context of a transaction callback:
 *   nested transaction() calls and plain db.read()/db.write() inside the
 *   callback are rejected with DB_LEASE_VIOLATION / NESTED_TRANSACTION_LEASE.
 */
const txStorage = new AsyncLocalStorage();

export class DbClient {
  /** @param {{ dbPath: string, backupsDir?: string, allowFaultInjection?: boolean }} options */
  constructor({ dbPath, backupsDir, allowFaultInjection = false }) {
    this.dbPath = dbPath;
    this.backupsDir =
      backupsDir ??
      (dbPath && dbPath !== ":memory:"
        ? path.join(path.dirname(path.resolve(dbPath)), "backups")
        : null);
    this.allowFaultInjection = allowFaultInjection === true;
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
    this.gate = Promise.resolve();
    this.txActive = false;
    this.closed = false;
    this.readyInfo = null;
    this._readyResolve = null;
    this._readyReject = null;
    this._openTimer = null;
  }

  /** @returns {Promise<Record<string, any>>} */
  async open() {
    if (this.worker) throw new AppError("ALREADY_OPEN", "DB client is already open");
    const worker = new Worker(new URL("./db-actor.mjs", import.meta.url), {
      workerData: {
        dbPath: this.dbPath,
        backupsDir: this.backupsDir,
        allowFaultInjection: this.allowFaultInjection,
      },
    });
    this.worker = worker;
    worker.on("message", (msg) => this._onMessage(msg));
    worker.on("error", (error) => this._failAll(error));
    worker.on("exit", (code) => {
      if (!this.closed)
        this._failAll(
          new AppError("DB_ACTOR_EXITED", `DB actor exited unexpectedly (code ${code})`),
        );
    });
    const info = await new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
      this._openTimer = setTimeout(() => {
        this._rejectReady(
          new AppError("DB_OPEN_TIMEOUT", "DB actor did not become ready within 10000ms"),
        );
      }, 10000);
      this._openTimer.unref?.();
    });
    this.readyInfo = info;
    return info;
  }

  _rejectReady(error) {
    if (this._openTimer) clearTimeout(this._openTimer);
    this._openTimer = null;
    const reject = this._readyReject;
    this._readyReject = null;
    this._readyResolve = null;
    if (reject) reject(error);
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ready") {
      if (this._openTimer) clearTimeout(this._openTimer);
      this._openTimer = null;
      const resolve = this._readyResolve;
      this._readyResolve = null;
      this._readyReject = null;
      resolve?.(msg.result);
      return;
    }
    if (msg.type === "fatal") {
      const error = toAppError(msg.error);
      this._rejectReady(error);
      this._failAll(error);
      return;
    }
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      const remote = msg.error ?? {};
      entry.reject(
        new AppError(
          String(remote.code ?? "INTERNAL_ERROR"),
          String(remote.message ?? "unknown sidecar error"),
          remote.details ?? undefined,
        ),
      );
    }
  }

  _failAll(error) {
    const app = toAppError(error);
    this._rejectReady(app);
    for (const entry of this.pending.values()) entry.reject(app);
    this.pending.clear();
  }

  _call(op, payload = {}) {
    if (!this.worker || this.closed)
      return Promise.reject(new AppError("DB_CLOSED", "DB client is closed"));
    return new Promise((resolve, reject) => {
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(id, { resolve, reject });
      // Internal id/op always win; payload can never redirect the response id.
      this.worker.postMessage({ ...payload, id, op });
    });
  }

  /** FIFO lease gate: returns a release function once the caller owns the connection. */
  async _acquire() {
    let release;
    const ours = new Promise((resolve) => {
      release = resolve;
    });
    const previous = this.gate;
    this.gate = previous.then(() => ours);
    await previous;
    return release;
  }

  _assertNotInLease(method) {
    if (txStorage.getStore()) {
      throw new AppError(
        "DB_LEASE_VIOLATION",
        `db.${method}() cannot be called inside a transaction callback; use the tx handle`,
      );
    }
  }

  /** @param {string} sql @param {unknown[]} [params] */
  async read(sql, params = []) {
    this._assertNotInLease("read");
    const analysis = assertServiceSql(sql);
    if (analysis.kind !== "read")
      throw new AppError("SQL_GUARD_DENIED", "db.read() accepts read statements only", {
        reason: "kind_mismatch",
      });
    const release = await this._acquire();
    try {
      return await this._call("execService", { sql, params });
    } finally {
      release();
    }
  }

  /** @param {string} sql @param {unknown[]} [params] */
  async write(sql, params = []) {
    this._assertNotInLease("write");
    const analysis = assertServiceSql(sql);
    if (analysis.kind !== "write")
      throw new AppError("SQL_GUARD_DENIED", "db.write() accepts write statements only", {
        reason: "kind_mismatch",
      });
    const release = await this._acquire();
    try {
      return await this._call("execService", { sql, params });
    } finally {
      release();
    }
  }

  /**
   * Runs fn(tx) under an exclusive transaction lease.
   * tx.read() accepts read statements, tx.write() accepts write statements;
   * both execute inside the open transaction on the DB actor.
   * @template T
   * @param {(tx: { read: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[], changes: number }>, write: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[], changes: number }> }) => Promise<T> | T} fn
   * @returns {Promise<T>}
   */
  async transaction(fn) {
    if (typeof fn !== "function")
      throw new AppError("INVALID_INPUT", "transaction() requires a callback function");
    if (txStorage.getStore())
      throw new AppError("NESTED_TRANSACTION_LEASE", "nested transaction lease is not allowed");
    const release = await this._acquire();
    let leaseToken = null;
    let leaseOpen = false;
    let handleClosed = true;
    try {
      const begun = await this._call("txBegin");
      leaseToken = String(begun.leaseToken);
      leaseOpen = true;
      handleClosed = false;
      this.txActive = true;
      const assertOpen = (method) => {
        if (handleClosed) {
          throw new AppError(
            "DB_LEASE_EXPIRED",
            `tx.${method}() rejected: transaction handle is closed because its transaction has ended`,
            { reason: "client_handle_closed" },
          );
        }
      };
      /** @type {{ read: Function, write: Function }} */
      const tx = {
        read: async (sql, params = []) => {
          assertOpen("read");
          const analysis = assertServiceSql(sql);
          if (analysis.kind !== "read")
            throw new AppError("SQL_GUARD_DENIED", "tx.read() accepts read statements only", {
              reason: "kind_mismatch",
            });
          return this._call("execService", { sql, params, leaseToken });
        },
        write: async (sql, params = []) => {
          assertOpen("write");
          const analysis = assertServiceSql(sql);
          if (analysis.kind !== "write")
            throw new AppError("SQL_GUARD_DENIED", "tx.write() accepts write statements only", {
              reason: "kind_mismatch",
            });
          return this._call("execService", { sql, params, leaseToken });
        },
      };
      const result = await txStorage.run({ tx }, () => fn(tx));
      // The callback is over: close the handle and consume the lease before COMMIT.
      // A retained handle fails client-side and its old token is rejected by the actor.
      handleClosed = true;
      leaseOpen = false;
      await this._call("txCommit", { leaseToken });
      return result;
    } catch (error) {
      if (leaseOpen && leaseToken) {
        leaseOpen = false;
        try {
          await this._call("txRollback", { leaseToken });
        } catch {
          // actor already rolled back or lease is gone - original error wins
        }
      }
      throw error;
    } finally {
      handleClosed = true;
      this.txActive = false;
      leaseToken = null;
      release();
    }
  }

  async probeAuthorizer(sql) {
    return this._call("probeAuthorizer", { sql });
  }

  async testBusy(ms) {
    return this._call("testBusy", { ms });
  }

  async integrityCheck() {
    return this._call("integrityCheck");
  }

  async getPragmas() {
    return this._call("getPragmas");
  }

  /**
   * Test-only: sends a raw op to the DB actor protocol, bypassing the
   * client-side handle/lease guard rails, so tests can verify that the actor
   * rejects stale/foreign lease tokens by itself.
   */
  async actorCall(op, payload = {}) {
    if (typeof op !== "string" || op.length === 0 || op.length > 64)
      throw new AppError("INVALID_INPUT", "actorCall op must be a non-empty string");
    return this._call(op, payload);
  }

  /**
   * Online SQLite backup to `destPath` through the DB actor. Holds the FIFO
   * lease gate, so it never runs inside an active transaction.
   */
  async backupTo(destPath) {
    const release = await this._acquire();
    try {
      return await this._call("backup", { destPath });
    } finally {
      release();
    }
  }

  /** Validates a backup file with a separate read-only connection in the actor. */
  async validateBackupFile(filePath) {
    return this._call("validateFile", { path: filePath });
  }

  /** Atomic staging-file restore inside the DB actor (holds the lease gate). */
  async restoreFromStaging(stagingPath) {
    const release = await this._acquire();
    try {
      return await this._call("restoreFromStaging", { stagingPath });
    } finally {
      release();
    }
  }

  /**
   * Graceful close: the actor rolls back any active lease, runs a safe
   * WAL checkpoint (TRUNCATE), closes SQLite and returns close metadata.
   */
  async close() {
    if (!this.worker || this.closed) return null;
    let info = null;
    let failure = null;
    try {
      info = await this._call("close");
    } catch (error) {
      // Preserve transport/actor failure instead of reporting a silent close.
      const code = typeof error?.code === "string" ? error.code : "DB_CLOSE_FAILED";
      const message = String(error?.message ?? error);
      const sqliteCode = error?.details?.sqliteCode ?? null;
      const closeError = { stage: "close", code, message, sqliteCode };
      failure = {
        closed: false,
        rollbackAttempted: false,
        rollbackSucceeded: false,
        rolledBack: false,
        checkpointed: false,
        checkpoint: null,
        closeError,
        rollbackError: null,
        checkpointError: null,
        errors: [closeError],
        ok: false,
      };
    }
    this.closed = true;
    try {
      await this.worker.terminate();
    } catch {
      // ignore
    }
    return info ?? failure;
  }
}
