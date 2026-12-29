import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { rmSync } from "node:fs";
import { SidecarProcess, makeTempDir } from "./helpers.mjs";

/**
 * Bypass tests 6 and 11: SIGKILL during an open write transaction.
 * After restart on the same database file, WAL recovery must roll back the
 * uncommitted transaction, keep committed data, pass PRAGMA integrity_check
 * and accept new writes.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("SIGKILL mid-transaction: restart recovers, rolls back uncommitted work, integrity_check ok, DB usable", async () => {
  const dir = makeTempDir("d0a-crash-");
  const dbPath = path.join(dir, "crash.sqlite");
  const first = new SidecarProcess({ dbPath });
  let second = null;
  try {
    await first.waitReady();

    // Committed baseline data that must survive the crash.
    const draft = await first.call("guides.createDraft", {
      slug: "before-crash",
      title: "Before crash",
      items: [{ type: "note", note: "committed" }],
    });
    assert.equal(draft.status, "draft");
    await first.call("guides.submit", { slug: "before-crash", versionNo: 1 });
    const published = await first.call("guides.publish", { slug: "before-crash", versionNo: 1 });
    assert.equal(published.status, "published");

    // Start a long-running write transaction and do not await it.
    let holdSettled = false;
    const holdPromise = first.request("test.holdTransaction", { ms: 10000, id: "crash-tx" });
    holdPromise.then(
      () => {
        holdSettled = true;
      },
      () => {
        holdSettled = true;
      },
    );

    // Wait until the transaction lease is active, then give the actor time to run the INSERT.
    let sawActive = false;
    const waitStarted = Date.now();
    while (Date.now() - waitStarted < 3000) {
      const health = await first.call("health");
      if (health.txActive) {
        sawActive = true;
        break;
      }
      await sleep(10);
    }
    assert.equal(sawActive, true, "hold transaction lease should become active");
    await sleep(200);
    assert.equal(holdSettled, false, "held transaction must still be open right before the crash");
    assert.equal(first.exited, null);

    // Hard kill: no graceful shutdown, no ROLLBACK, no WAL checkpoint.
    first.child.kill("SIGKILL");
    const exit = await first.waitExit(5000);
    assert.ok(
      exit.code !== 0 || exit.signal,
      `expected abnormal termination, got ${JSON.stringify(exit)}`,
    );
    await holdPromise.catch(() => {});

    // Restart on the same database file.
    second = new SidecarProcess({ dbPath });
    const ready = await second.waitReady();
    assert.deepEqual(
      ready.migrations,
      { applied: [1, 2], newlyApplied: [], preMigrationBackup: null },
      "migrations are already applied on restart",
    );
    assert.equal(ready.pragmas.journal_mode, "wal");
    assert.equal(ready.pragmas.foreign_keys, 1);
    assert.equal(ready.pragmas.recursive_triggers, 1);
    assert.equal(ready.pragmas.trusted_schema, 0);

    // Bypass test 11: integrity_check after crash recovery.
    const integrity = await second.call("test.integrityCheck");
    assert.deepEqual(integrity, { ok: true, result: ["ok"] });

    // The uncommitted transaction from the killed process must have been rolled back.
    const ledger = await second.call("test.execSql", {
      sql: "SELECT id, value FROM test_tx_ledger WHERE id = ?",
      params: ["crash-tx"],
    });
    assert.equal(ledger.rows.length, 0, "uncommitted ledger write must not survive the crash");
    const ledgerCount = await second.call("test.execSql", {
      sql: "SELECT COUNT(*) AS n FROM test_tx_ledger",
    });
    assert.equal(Number(ledgerCount.rows[0].n), 0);

    // Committed data survived intact.
    const list = await second.call("guides.list", { query: "before-crash" });
    assert.equal(list.guides.length, 1);
    assert.equal(list.guides[0].latestPublishedVersionNo, 1);
    assert.equal(list.guides[0].latestVersionStatus, "published");

    // The recovered database accepts new transactions and passes integrity_check again.
    const next = await second.call("guides.createDraft", {
      slug: "after-crash",
      title: "After crash",
      items: [{ type: "note", note: "recovered" }],
    });
    assert.equal(next.versionNo, 1);
    await second.call("guides.submit", { slug: "after-crash", versionNo: 1 });
    const republished = await second.call("guides.publish", { slug: "after-crash", versionNo: 1 });
    assert.equal(republished.status, "published");
    assert.deepEqual(await second.call("test.integrityCheck"), { ok: true, result: ["ok"] });
    assert.equal(
      (await second.call("health")).txActive,
      false,
      "lease gate is clean after restart",
    );
  } finally {
    await first.kill().catch(() => {});
    try {
      first._rl?.close();
    } catch {
      // ignore
    }
    if (second) {
      await second.close().catch(() => {});
      second.cleanup();
    } else {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // temp dir is disposable
      }
    }
  }
});
