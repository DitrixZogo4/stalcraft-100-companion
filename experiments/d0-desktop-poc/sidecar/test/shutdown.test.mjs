import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { rmSync } from "node:fs";
import { SidecarProcess, makeTempDir } from "./helpers.mjs";

/**
 * Bypass test 15: graceful shutdown.
 * When stdin closes (parent exited or asked to stop), the sidecar drains
 * in-flight work (an open transaction commits), closes SQLite, logs the
 * shutdown and exits with code 0.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("graceful shutdown while idle: exit code 0, structured shutdown logs, stdout was protocol-only", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();
    assert.equal(sidecar.exited, null);
    await sidecar.close();
    assert.deepEqual(sidecar.exited, { code: 0, signal: null });

    const records = sidecar.stderrRecords();
    assert.equal(records.length, sidecar.stderrLines.length);
    const begin = records.find((record) => record.event === "shutdown_begin");
    const complete = records.find((record) => record.event === "shutdown_complete");
    assert.ok(begin, "expected shutdown_begin record");
    assert.ok(complete, "expected shutdown_complete record");
    assert.ok(
      ["stdin_end", "stdin_close"].includes(begin.reason),
      `unexpected shutdown reason: ${begin.reason}`,
    );
    assert.equal(complete.reason, begin.reason);
    assert.ok(records.indexOf(begin) < records.indexOf(complete));
    assert.equal(
      sidecar.stdoutLines.length,
      2,
      "stdout holds the ready handshake and the shutdown confirmation",
    );
    assert.equal(sidecar.stdoutLines[0].type, "ready");
    const shutdown = sidecar.stdoutLines[1];
    assert.equal(shutdown.type, "shutdown_complete");
    assert.equal(shutdown.ok, true);
    assert.equal(shutdown.reason, begin.reason);
    assert.equal(shutdown.dbClosed, true);
    assert.equal(shutdown.rolledBack, false);
    assert.equal(shutdown.rollbackAttempted, false);
    assert.equal(shutdown.rollbackSucceeded, false);
    assert.equal(shutdown.checkpointed, true);
    assert.equal(shutdown.drained, true);
    assert.equal(shutdown.actorOk, true);
    assert.equal(shutdown.closeError, null);
    assert.equal(shutdown.rollbackError, null);
    assert.equal(shutdown.checkpointError, null);
    assert.deepEqual(shutdown.errors, []);
    assert.equal(shutdown.checkpoint.busy, 0);
    assert.equal(typeof shutdown.checkpoint.log, "number");
    assert.equal(typeof shutdown.checkpoint.checkpointed, "number");
    assert.equal(shutdown.checkpoint.checkpointed, shutdown.checkpoint.log);
    assert.equal(
      sidecar.stdoutLines.some((message) => message.nonJson !== undefined),
      false,
    );
  } finally {
    sidecar.cleanup();
  }
});

test("graceful shutdown drains an in-flight transaction: response arrives, transaction commits, exit code 0", async () => {
  const dir = makeTempDir("d0a-shutdown-");
  const dbPath = path.join(dir, "grace.sqlite");
  const sidecar = new SidecarProcess({ dbPath });
  let verifier = null;
  try {
    await sidecar.waitReady();
    const holdPromise = sidecar.request("test.holdTransaction", { ms: 450, id: "grace-hold" });

    let active = false;
    const started = Date.now();
    while (Date.now() - started < 2000) {
      const health = await sidecar.call("health");
      if (health.txActive) {
        active = true;
        break;
      }
      await sleep(10);
    }
    assert.equal(active, true, "transaction lease should be active before closing stdin");

    // Close stdin while the transaction is still in flight.
    sidecar.child.stdin.end();

    const response = await holdPromise;
    assert.equal(
      response.ok,
      true,
      `in-flight transaction must complete before exit: ${JSON.stringify(response)}`,
    );
    assert.deepEqual(response.result, { id: "grace-hold", committed: true, heldMs: 450 });

    const exit = await sidecar.waitExit(5000);
    assert.deepEqual(exit, { code: 0, signal: null }, "graceful drain must exit with code 0");

    const records = sidecar.stderrRecords();
    assert.equal(records.length, sidecar.stderrLines.length);
    const beginIndex = records.findIndex((record) => record.event === "shutdown_begin");
    const completeIndex = records.findIndex((record) => record.event === "shutdown_complete");
    assert.ok(
      beginIndex >= 0 && completeIndex > beginIndex,
      "expected shutdown_begin then shutdown_complete",
    );
    assert.equal(records[completeIndex].reason, records[beginIndex].reason);
    assert.equal(
      sidecar.stdoutLines.some((message) => message.nonJson !== undefined),
      false,
    );
    // The response arrived before the process exited; stdout has ready + response + shutdown confirmation.
    assert.equal(sidecar.stdoutLines[0].type, "ready");
    assert.equal(sidecar.stdoutLines.filter((message) => message.id === response.id).length, 1);
    const shutdownLine = sidecar.stdoutLines.find(
      (message) => message.type === "shutdown_complete",
    );
    assert.ok(shutdownLine, "expected shutdown_complete confirmation on stdout");
    assert.equal(shutdownLine.ok, true);
    assert.equal(shutdownLine.dbClosed, true);
    assert.equal(shutdownLine.drained, true);
    assert.equal(shutdownLine.rolledBack, false);
    assert.equal(shutdownLine.checkpointed, true);

    // Verify on disk that the drained transaction committed before the process exited.
    verifier = new SidecarProcess({ dbPath });
    const ready = await verifier.waitReady();
    assert.deepEqual(ready.migrations, {
      applied: [1, 2],
      newlyApplied: [],
      preMigrationBackup: null,
    });
    const ledger = await verifier.call("test.execSql", {
      sql: "SELECT id, value FROM test_tx_ledger WHERE id = ?",
      params: ["grace-hold"],
    });
    assert.deepEqual(ledger.rows, [{ id: "grace-hold", value: "committed" }]);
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
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // temp dir is disposable
      }
    }
  }
});
