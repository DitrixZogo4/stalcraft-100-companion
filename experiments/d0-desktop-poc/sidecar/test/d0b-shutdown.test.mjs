import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SidecarProcess, makeTempDir } from "./helpers.mjs";
import { DbClient } from "../src/db-client.mjs";

/**
 * D0b shutdown tests (fail-closed):
 * - ok=true only when drain, rollback (if needed), checkpoint, close and actor
 *   all succeed; expired drain is reported as a failed shutdown even if the DB
 *   was safely closed;
 * - injected ROLLBACK / WAL checkpoint / db.close() failures are never reported
 *   as successful and keep committed data recoverable;
 * - normal shutdown drains and leaves no WAL residue;
 * - managed fault injection is unavailable unless the test entry opts in.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function walSize(dbPath) {
  try {
    return fs.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

async function beginRawWriteLease(sidecar, id) {
  const begin = await sidecar.call("test.actorCall", { op: "txBegin" });
  await sidecar.call("test.actorCall", {
    op: "execService",
    leaseToken: begin.leaseToken,
    sql: "INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)",
    params: [id, "open-transaction", new Date().toISOString()],
  });
  return begin;
}

test("expired drain with rollback success is fail-closed: DB safe but ok=false, exit 1, no partial write", async () => {
  const dir = makeTempDir("d0b-shutdown-rollback-");
  const dbPath = path.join(dir, "user.db");
  const sidecar = new SidecarProcess({ dbPath, env: { D0B_SHUTDOWN_DRAIN_MS: "150" } });
  let verifier = null;
  try {
    await sidecar.waitReady();
    const committed = await sidecar.call("guides.createDraft", {
      slug: "keep-on-shutdown",
      title: "Keep on shutdown",
      items: [{ type: "note", note: "committed before shutdown" }],
    });
    assert.equal(committed.status, "draft");

    // Long-running write transaction (4 s) far beyond the 150 ms drain budget.
    const holdPromise = sidecar.request("test.holdTransaction", {
      ms: 4000,
      id: "rollback-on-shutdown",
    });
    let active = false;
    const pollStarted = Date.now();
    while (Date.now() - pollStarted < 2000) {
      const health = await sidecar.call("health");
      if (health.txActive) {
        active = true;
        break;
      }
      await sleep(10);
    }
    assert.equal(active, true, "transaction lease should be active before closing stdin");
    await sleep(50);

    const shutdownStarted = Date.now();
    sidecar.child.stdin.end();
    const exit = await sidecar.waitExit(8000);
    const shutdownElapsed = Date.now() - shutdownStarted;
    await holdPromise.catch(() => {});
    assert.deepEqual(
      exit,
      { code: 1, signal: null },
      "partial shutdown (drain timeout) must exit non-zero",
    );
    assert.ok(
      shutdownElapsed < 3000,
      `shutdown must not wait for the 4s handler (took ${shutdownElapsed}ms)`,
    );

    const confirmation = sidecar.stdoutLines.find((msg) => msg.type === "shutdown_complete");
    assert.ok(confirmation, "expected shutdown_complete frame on stdout");
    assert.equal(confirmation.ok, false, "drained=false must never be reported as ok=true");
    assert.equal(confirmation.dbClosed, true);
    assert.equal(confirmation.rollbackAttempted, true);
    assert.equal(
      confirmation.rollbackSucceeded,
      true,
      "active transaction must be rolled back by the DB actor",
    );
    assert.equal(confirmation.rolledBack, true);
    assert.equal(confirmation.drained, false, "drain budget expired before the handler finished");
    assert.equal(confirmation.checkpointed, true);
    assert.equal(confirmation.actorOk, true);
    assert.equal(confirmation.closeError, null);
    assert.equal(confirmation.rollbackError, null);
    assert.equal(confirmation.checkpointError, null);
    assert.deepEqual(confirmation.errors, []);

    const records = sidecar.stderrRecords();
    assert.ok(
      records.some((record) => record.event === "shutdown_drain_timeout"),
      "expected shutdown_drain_timeout log",
    );
    assert.ok(
      records.some(
        (record) =>
          record.event === "shutdown_complete" &&
          record.ok === false &&
          record.dbClosed === true &&
          record.drained === false,
      ),
    );

    // WAL must be checkpointed/truncated: no residual -wal bytes remain.
    assert.equal(walSize(dbPath), 0, "WAL file must be removed or empty after TRUNCATE checkpoint");

    // Reopen: committed guide exists, uncommitted ledger row from the rolled-back transaction is gone, integrity ok.
    verifier = new SidecarProcess({ dbPath });
    const ready = await verifier.waitReady();
    assert.deepEqual(ready.migrations, {
      applied: [1, 2],
      newlyApplied: [],
      preMigrationBackup: null,
    });
    const ledger = await verifier.call("test.execSql", {
      sql: "SELECT id FROM test_tx_ledger WHERE id = ?",
      params: ["rollback-on-shutdown"],
    });
    assert.equal(
      ledger.rows.length,
      0,
      "uncommitted write must not survive forced shutdown rollback",
    );
    const list = await verifier.call("guides.list", { query: "keep-on-shutdown" });
    assert.equal(list.guides.length, 1);
    assert.deepEqual(await verifier.call("test.integrityCheck"), { ok: true, result: ["ok"] });
  } finally {
    await sidecar.kill().catch(() => {});
    try {
      sidecar._rl?.close();
    } catch {
      // ignore
    }
    if (verifier) {
      await verifier.close().catch(() => {});
      verifier.cleanup();
    } else {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
});

test("normal shutdown drains, checkpoints WAL and leaves a clean single-file database", async () => {
  const dir = makeTempDir("d0b-shutdown-clean-");
  const dbPath = path.join(dir, "user.db");
  const sidecar = new SidecarProcess({ dbPath });
  let verifier = null;
  try {
    await sidecar.waitReady();
    const draft = await sidecar.call("guides.createDraft", {
      slug: "clean-close",
      title: "Clean close",
      items: [{ type: "note", note: "ok" }],
    });
    await sidecar.call("guides.submit", { slug: "clean-close", versionNo: 1 });
    await sidecar.call("guides.publish", { slug: "clean-close", versionNo: 1 });
    assert.equal(draft.status, "draft");
    assert.ok(walSize(dbPath) >= 0);

    sidecar.child.stdin.end();
    const exit = await sidecar.waitExit(5000);
    assert.deepEqual(exit, { code: 0, signal: null });
    const confirmation = sidecar.stdoutLines.find((msg) => msg.type === "shutdown_complete");
    assert.ok(confirmation);
    assert.equal(confirmation.ok, true);
    assert.equal(confirmation.dbClosed, true);
    assert.equal(confirmation.drained, true);
    assert.equal(confirmation.rolledBack, false);
    assert.equal(confirmation.rollbackAttempted, false);
    assert.equal(confirmation.rollbackSucceeded, false);
    assert.equal(confirmation.checkpointed, true);
    assert.equal(confirmation.actorOk, true);
    assert.equal(confirmation.closeError, null);
    assert.equal(confirmation.rollbackError, null);
    assert.equal(confirmation.checkpointError, null);
    assert.deepEqual(confirmation.errors, []);
    assert.ok(confirmation.checkpoint && typeof confirmation.checkpoint === "object");
    assert.equal(confirmation.checkpoint.busy, 0);
    assert.equal(typeof confirmation.checkpoint.log, "number");
    assert.equal(typeof confirmation.checkpoint.checkpointed, "number");
    assert.equal(confirmation.checkpoint.checkpointed, confirmation.checkpoint.log);
    assert.equal(walSize(dbPath), 0, "WAL must be truncated on clean shutdown");

    verifier = new SidecarProcess({ dbPath });
    await verifier.waitReady();
    const list = await verifier.call("guides.list", { query: "clean-close" });
    assert.equal(list.guides.length, 1);
    assert.equal(list.guides[0].latestPublishedVersionNo, 1);
    assert.deepEqual(await verifier.call("test.integrityCheck"), { ok: true, result: ["ok"] });
  } finally {
    await sidecar.kill().catch(() => {});
    try {
      sidecar._rl?.close();
    } catch {
      // ignore
    }
    if (verifier) {
      await verifier.close().catch(() => {});
      verifier.cleanup();
    } else {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
});

test("ROLLBACK failure: DB actor does not report successful close, preserves error and data recovers", async () => {
  const dir = makeTempDir("d0b-shutdown-rollback-fault-");
  const dbPath = path.join(dir, "user.db");
  const sidecar = new SidecarProcess({ dbPath });
  let verifier = null;
  try {
    await sidecar.waitReady();
    await sidecar.call("guides.createDraft", {
      slug: "survives-rollback-fault",
      title: "Survives rollback fault",
      items: [{ type: "note", note: "committed" }],
    });
    await beginRawWriteLease(sidecar, "rollback-fault");
    const configured = await sidecar.call("test.actorCall", {
      op: "configureFaults",
      faults: { rollback: true },
    });
    assert.equal(configured.faults.rollback, true);

    sidecar.child.stdin.end();
    const exit = await sidecar.waitExit(8000);
    assert.deepEqual(exit, { code: 1, signal: null });

    const ack = sidecar.stdoutLines.find((msg) => msg.type === "shutdown_complete");
    assert.ok(ack, "expected shutdown_complete frame");
    assert.equal(ack.ok, false, "failed ROLLBACK must make shutdown_complete.ok false");
    assert.equal(ack.drained, true);
    assert.equal(ack.dbClosed, true, "connection close is still attempted and reported separately");
    assert.equal(ack.rollbackAttempted, true);
    assert.equal(ack.rollbackSucceeded, false);
    assert.equal(ack.rolledBack, false);
    assert.equal(ack.rollbackError.stage, "rollback");
    assert.equal(ack.rollbackError.code, "SQLITE_IOERR");
    assert.equal(ack.rollbackError.sqliteCode, 10);
    assert.match(ack.rollbackError.message, /injected rollback failure/);
    assert.equal(ack.closeError, null);
    assert.ok(
      ack.errors.some((entry) => entry.stage === "rollback" && entry.code === "SQLITE_IOERR"),
    );

    const records = sidecar.stderrRecords();
    assert.ok(
      records.some(
        (record) =>
          record.event === "shutdown_complete" &&
          record.ok === false &&
          record.rollbackSucceeded === false &&
          record.errorCount >= 1,
      ),
    );

    // Failed shutdown/update control path must leave the committed DB readable and intact.
    verifier = new SidecarProcess({ dbPath });
    await verifier.waitReady();
    const list = await verifier.call("guides.list", { query: "survives-rollback-fault" });
    assert.equal(list.guides.length, 1);
    const ledger = await verifier.call("test.execSql", {
      sql: "SELECT id FROM test_tx_ledger WHERE id = ?",
      params: ["rollback-fault"],
    });
    assert.equal(ledger.rows.length, 0, "uncommitted row must not survive");
    assert.deepEqual(await verifier.call("test.integrityCheck"), { ok: true, result: ["ok"] });
  } finally {
    await sidecar.kill().catch(() => {});
    try {
      sidecar._rl?.close();
    } catch {
      // ignore
    }
    if (verifier) {
      await verifier.close().catch(() => {});
      verifier.cleanup();
    } else {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
});

test("WAL checkpoint failure: DB actor does not report successful close and DB recovers", async () => {
  const dir = makeTempDir("d0b-shutdown-checkpoint-fault-");
  const dbPath = path.join(dir, "user.db");
  const sidecar = new SidecarProcess({ dbPath });
  let verifier = null;
  try {
    await sidecar.waitReady();
    await sidecar.call("guides.createDraft", {
      slug: "survives-checkpoint-fault",
      title: "Survives checkpoint fault",
      items: [{ type: "note", note: "committed" }],
    });
    const lease = await beginRawWriteLease(sidecar, "checkpoint-fault");
    await sidecar.call("test.actorCall", { op: "txRollback", leaseToken: lease.leaseToken });
    await sidecar.call("test.actorCall", {
      op: "configureFaults",
      faults: { checkpoint: true },
    });

    sidecar.child.stdin.end();
    const exit = await sidecar.waitExit(8000);
    assert.deepEqual(exit, { code: 1, signal: null });

    const ack = sidecar.stdoutLines.find((msg) => msg.type === "shutdown_complete");
    assert.ok(ack, "expected shutdown_complete frame");
    assert.equal(ack.ok, false, "failed checkpoint must make shutdown_complete.ok false");
    assert.equal(ack.drained, true);
    assert.equal(ack.dbClosed, true);
    assert.equal(ack.rollbackAttempted, false);
    assert.equal(ack.rollbackSucceeded, false);
    assert.equal(ack.rolledBack, false);
    assert.equal(ack.checkpointed, false);
    assert.equal(ack.checkpointError.stage, "checkpoint");
    assert.equal(ack.checkpointError.code, "SQLITE_IOERR");
    assert.equal(ack.checkpointError.sqliteCode, 10);
    assert.match(ack.checkpointError.message, /injected checkpoint failure/);
    assert.equal(ack.closeError, null);
    assert.equal(ack.errors.length, 1);
    assert.equal(ack.errors[0].stage, "checkpoint");

    verifier = new SidecarProcess({ dbPath });
    await verifier.waitReady();
    const list = await verifier.call("guides.list", { query: "survives-checkpoint-fault" });
    assert.equal(list.guides.length, 1);
    const ledger = await verifier.call("test.execSql", {
      sql: "SELECT id FROM test_tx_ledger WHERE id = ?",
      params: ["checkpoint-fault"],
    });
    assert.equal(ledger.rows.length, 0);
    assert.deepEqual(await verifier.call("test.integrityCheck"), { ok: true, result: ["ok"] });
  } finally {
    await sidecar.kill().catch(() => {});
    try {
      sidecar._rl?.close();
    } catch {
      // ignore
    }
    if (verifier) {
      await verifier.close().catch(() => {});
      verifier.cleanup();
    } else {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
});

test("db.close() failure: closed=false, closeError preserved, shutdown not ok and DB remains readable", async () => {
  const dir = makeTempDir("d0b-shutdown-close-fault-");
  const dbPath = path.join(dir, "user.db");
  const sidecar = new SidecarProcess({ dbPath });
  let verifier = null;
  try {
    await sidecar.waitReady();
    await sidecar.call("guides.createDraft", {
      slug: "survives-close-fault",
      title: "Survives close fault",
      items: [{ type: "note", note: "committed" }],
    });
    await sidecar.call("test.actorCall", {
      op: "configureFaults",
      faults: { close: true },
    });

    sidecar.child.stdin.end();
    const exit = await sidecar.waitExit(8000);
    assert.deepEqual(exit, { code: 1, signal: null });

    const ack = sidecar.stdoutLines.find((msg) => msg.type === "shutdown_complete");
    assert.ok(ack, "expected shutdown_complete frame");
    assert.equal(ack.ok, false);
    assert.equal(ack.drained, true);
    assert.equal(ack.dbClosed, false);
    assert.equal(ack.checkpointed, true);
    assert.equal(ack.rollbackAttempted, false);
    assert.equal(ack.rollbackSucceeded, false);
    assert.equal(ack.rolledBack, false);
    assert.equal(ack.closeError.stage, "close");
    assert.equal(ack.closeError.code, "SQLITE_IOERR");
    assert.equal(ack.closeError.sqliteCode, 10);
    assert.match(ack.closeError.message, /injected close failure/);
    assert.equal(ack.errors.length, 1);
    assert.equal(ack.errors[0].stage, "close");

    verifier = new SidecarProcess({ dbPath });
    await verifier.waitReady();
    const list = await verifier.call("guides.list", { query: "survives-close-fault" });
    assert.equal(list.guides.length, 1);
    assert.deepEqual(await verifier.call("test.integrityCheck"), { ok: true, result: ["ok"] });
  } finally {
    await sidecar.kill().catch(() => {});
    try {
      sidecar._rl?.close();
    } catch {
      // ignore
    }
    if (verifier) {
      await verifier.close().catch(() => {});
      verifier.cleanup();
    } else {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
});

test("DB actor rejects configureFaults unless the test entry explicitly enabled it", async () => {
  const dir = makeTempDir("d0b-shutdown-no-faults-");
  const db = new DbClient({ dbPath: path.join(dir, "user.db") });
  try {
    await db.open();
    await assert.rejects(
      () => db.actorCall("configureFaults", { faults: { rollback: true } }),
      (error) => {
        assert.equal(error.code, "UNKNOWN_OP");
        return true;
      },
    );
  } finally {
    await db.close().catch(() => {});
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});
