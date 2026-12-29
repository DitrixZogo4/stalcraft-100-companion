import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SidecarProcess, makeTempDir } from "./helpers.mjs";

/**
 * D0b shutdown tests:
 * - active transaction is rolled back when the drain budget expires, the WAL
 *   is checkpointed (TRUNCATE), SQLite is closed and confirmed via the stdout
 *   `shutdown_complete` frame;
 * - previously committed data survives and a reopened DB passes integrity_check;
 * - normal shutdown drains and leaves no WAL residue.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function walSize(dbPath) {
  try {
    return fs.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

test("shutdown with active transaction and expired drain budget: rollback, WAL checkpoint, confirmed close, no partial write", async () => {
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
      { code: 0, signal: null },
      "sidecar must exit cleanly after confirmed close",
    );
    assert.ok(
      shutdownElapsed < 3000,
      `shutdown must not wait for the 4s handler (took ${shutdownElapsed}ms)`,
    );

    const confirmation = sidecar.stdoutLines.find((msg) => msg.type === "shutdown_complete");
    assert.ok(confirmation, "expected shutdown_complete confirmation on stdout");
    assert.equal(confirmation.ok, true);
    assert.equal(confirmation.dbClosed, true);
    assert.equal(
      confirmation.rolledBack,
      true,
      "active transaction must be rolled back by the DB actor",
    );
    assert.equal(confirmation.drained, false, "drain budget expired before the handler finished");
    assert.equal(confirmation.checkpointed, true);

    const records = sidecar.stderrRecords();
    assert.ok(
      records.some((record) => record.event === "shutdown_drain_timeout"),
      "expected shutdown_drain_timeout log",
    );
    assert.ok(
      records.some((record) => record.event === "shutdown_complete" && record.dbClosed === true),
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
    assert.equal(confirmation.dbClosed, true);
    assert.equal(confirmation.drained, true);
    assert.equal(confirmation.rolledBack, false);
    assert.equal(confirmation.checkpointed, true);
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
