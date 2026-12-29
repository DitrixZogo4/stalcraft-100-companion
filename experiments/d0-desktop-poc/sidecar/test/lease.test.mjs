import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { rmSync } from "node:fs";
import { SidecarProcess, makeTempDir } from "./helpers.mjs";
import { DbClient } from "../src/db-client.mjs";

/**
 * Bypass test 7: transaction lease isolation.
 * - Nested transaction() from inside the callback is rejected (AsyncLocalStorage).
 * - db.read/db.write inside the callback are rejected (must use tx handle).
 * - Standalone RPCs/transactions arriving during a held lease wait and run
 *   strictly after COMMIT instead of interleaving on the same SQLite connection.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("DbClient lease: nested transaction and plain db.read/db.write inside callback are rejected", async () => {
  const dir = makeTempDir("d0a-lease-");
  const db = new DbClient({ dbPath: path.join(dir, "lease.sqlite") });
  try {
    const info = await db.open();
    assert.equal(info.pragmas.recursive_triggers, 1);
    assert.equal(info.pragmas.trusted_schema, 0);

    // This promise chain is created OUTSIDE the transaction callback, so its
    // continuation runs without the lease AsyncLocalStorage context and is
    // allowed to call db.transaction(); it then has to wait for the lease gate.
    let signalConcurrent;
    const concurrentSignal = new Promise((resolve) => {
      signalConcurrent = resolve;
    });
    let concurrentResolvedEarly = false;
    const concurrentPromise = concurrentSignal
      .then(() =>
        db.transaction(
          async (tx2) =>
            (await tx2.read("SELECT COUNT(*) AS n FROM test_tx_ledger WHERE id = 'lease-inner'"))
              .rows[0].n,
        ),
      )
      .then((n) => {
        concurrentResolvedEarly = true;
        return n;
      });

    const outerResult = await db.transaction(async (tx) => {
      const nested = await db
        .transaction(async () => "nope")
        .then(
          () => null,
          (error) => error,
        );
      assert.equal(nested?.code, "NESTED_TRANSACTION_LEASE");
      const plainRead = await db.read("SELECT 1 AS x").then(
        () => null,
        (error) => error,
      );
      assert.equal(plainRead?.code, "DB_LEASE_VIOLATION");
      const plainWrite = await db
        .write("INSERT INTO test_tx_ledger (id, value, created_at) VALUES ('bad', 'bad', 'bad')")
        .then(
          () => null,
          (error) => error,
        );
      assert.equal(plainWrite?.code, "DB_LEASE_VIOLATION");

      // The async context survives awaits: nested lease is still rejected after a timer tick.
      await sleep(10);
      const nestedAfterAwait = await db
        .transaction(async () => "nope")
        .then(
          () => null,
          (error) => error,
        );
      assert.equal(nestedAfterAwait?.code, "NESTED_TRANSACTION_LEASE");

      await tx.write("INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)", [
        "lease-inner",
        "v",
        new Date().toISOString(),
      ]);

      // Trigger the externally-created transaction now; it must wait for release.
      signalConcurrent();
      await sleep(60);
      assert.equal(
        concurrentResolvedEarly,
        false,
        "concurrent transaction must not start while outer lease is held",
      );
      assert.equal(db.txActive, true);
      return "outer-ok";
    });

    assert.equal(outerResult, "outer-ok");
    const countSeen = await concurrentPromise;
    assert.equal(concurrentResolvedEarly, true);
    assert.equal(
      Number(countSeen),
      1,
      "waiting transaction runs after outer COMMIT and sees its row",
    );
    assert.equal(db.txActive, false);

    // After release, plain reads work again.
    const check = await db.read("SELECT value FROM test_tx_ledger WHERE id = ?", ["lease-inner"]);
    assert.equal(check.rows[0].value, "v");
    // The rejected plain write never landed.
    const bad = await db.read("SELECT id FROM test_tx_ledger WHERE id = 'bad'");
    assert.equal(bad.rows.length, 0);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RPC requests queue behind an active transaction lease and complete in FIFO order after COMMIT", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();

    const order = [];
    const holdP = sidecar
      .call("test.holdTransaction", { ms: 500, id: "lease-hold" })
      .then((result) => {
        order.push("hold");
        return result;
      });

    // Wait until the transaction lease is definitely active on the client.
    let health = null;
    const waitStarted = Date.now();
    while (Date.now() - waitStarted < 2000) {
      health = await sidecar.call("health");
      if (health.txActive) break;
      await sleep(10);
    }
    assert.equal(health.txActive, true, "held transaction should be reported as txActive");

    // health is answered on the main thread without waiting for the lease.
    const healthStarted = Date.now();
    const during = await sidecar.call("health");
    assert.equal(during.txActive, true);
    assert.ok(Date.now() - healthStarted < 500, "health must not block on the held transaction");

    const listP = sidecar.call("guides.list", { query: "" }).then((result) => {
      order.push("list");
      return result;
    });
    const draftP = sidecar
      .call("guides.createDraft", {
        slug: "after-lease",
        title: "After lease",
        items: [{ type: "note", note: "queued behind hold" }],
      })
      .then((result) => {
        order.push("draft");
        return result;
      });

    const holdResult = await holdP;
    assert.deepEqual(holdResult, { id: "lease-hold", committed: true, heldMs: 500 });
    const draftResult = await draftP;
    assert.equal(draftResult.status, "draft");
    assert.equal(draftResult.versionNo, 1);
    await listP;

    assert.deepEqual(
      order.slice(0, 3),
      ["hold", "list", "draft"],
      `unexpected completion order: ${order.join(",")}`,
    );

    const ledger = await sidecar.call("test.execSql", {
      sql: "SELECT id, value FROM test_tx_ledger WHERE id = ?",
      params: ["lease-hold"],
    });
    assert.deepEqual(ledger.rows, [{ id: "lease-hold", value: "committed" }]);
    assert.equal((await sidecar.call("health")).txActive, false);

    // A transaction that fails mid-way rolls back and releases the lease for the next RPC.
    const failed = await sidecar.request("guides.submit", { slug: "does-not-exist", versionNo: 1 });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, "NOT_FOUND");
    const afterFailure = await sidecar.call("health");
    assert.equal(afterFailure.txActive, false, "lease must be released after rollback");
    const list = await sidecar.call("guides.list", {});
    assert.ok(list.guides.some((g) => g.slug === "after-lease"));
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("stale tx handle is closed after its transaction and cannot read/write inside a later lease", async () => {
  const dir = makeTempDir("d0a-stale-");
  const db = new DbClient({ dbPath: path.join(dir, "stale.sqlite") });
  try {
    await db.open();
    const insertSql = "INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)";

    // tx1: save the handle, finish (commit) the transaction.
    let tx1 = null;
    await db.transaction(async (tx) => {
      tx1 = tx;
      await tx.write(insertSql, ["tx1-row", "from-tx1", "t1"]);
    });
    assert.ok(tx1, "tx handle must have been captured");

    // 1) Old handle after commit is closed client-side: DB_LEASE_EXPIRED.
    const readAfterCommit = await tx1
      .read("SELECT value FROM test_tx_ledger WHERE id = 'tx1-row'")
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(readAfterCommit?.code, "DB_LEASE_EXPIRED");
    assert.equal(readAfterCommit?.details?.reason, "client_handle_closed");
    const writeAfterCommit = await tx1.write(insertSql, ["tx1-late", "late", "t1"]).then(
      () => null,
      (error) => error,
    );
    assert.equal(writeAfterCommit?.code, "DB_LEASE_EXPIRED");
    assert.equal(writeAfterCommit?.details?.reason, "client_handle_closed");

    // 2) tx2 is active: retained tx1.read()/tx1.write() are rejected and tx2's data is not modified.
    let tx2 = null;
    await db.transaction(async (tx) => {
      tx2 = tx;
      await tx.write(insertSql, ["tx2-row", "original", "t2"]);
      const staleRead = await tx1
        .read("SELECT value FROM test_tx_ledger WHERE id = 'tx2-row'")
        .then(
          () => null,
          (error) => error,
        );
      assert.equal(
        staleRead?.code,
        "DB_LEASE_EXPIRED",
        "stale tx1.read() inside tx2 must be rejected",
      );
      assert.equal(staleRead?.details?.reason, "client_handle_closed");
      const staleInsert = await tx1.write(insertSql, ["tx1-injected", "injected", "t1"]).then(
        () => null,
        (error) => error,
      );
      assert.equal(staleInsert?.code, "DB_LEASE_EXPIRED");
      const staleUpdate = await tx1
        .write("UPDATE test_tx_ledger SET value = 'hijacked' WHERE id = 'tx2-row'")
        .then(
          () => null,
          (error) => error,
        );
      assert.equal(staleUpdate?.code, "DB_LEASE_EXPIRED");
      // tx2's own handle still works and sees its untouched data.
      const current = await tx.read("SELECT value FROM test_tx_ledger WHERE id = ?", ["tx2-row"]);
      assert.equal(current.rows[0].value, "original");
    });

    // 3) tx2 committed with its own token; tx2 handle is closed too and tx1 never altered its data.
    const readAfterTx2 = await tx2
      .read("SELECT value FROM test_tx_ledger WHERE id = 'tx2-row'")
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(readAfterTx2?.code, "DB_LEASE_EXPIRED");
    const finalRows = await db.read("SELECT id, value FROM test_tx_ledger ORDER BY id");
    assert.deepEqual(finalRows.rows, [
      { id: "tx1-row", value: "from-tx1" },
      { id: "tx2-row", value: "original" },
    ]);

    // 4) Rollback also closes the handle and removes its writes; the next transaction proceeds normally.
    let txR = null;
    const boom = new Error("boom");
    const rollbackResult = await db
      .transaction(async (tx) => {
        txR = tx;
        await tx.write(insertSql, ["txr-row", "rolled-back", "t"]);
        throw boom;
      })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(rollbackResult, boom);
    const staleAfterRollback = await txR.read("SELECT id FROM test_tx_ledger").then(
      () => null,
      (error) => error,
    );
    assert.equal(staleAfterRollback?.code, "DB_LEASE_EXPIRED");
    assert.equal(staleAfterRollback?.details?.reason, "client_handle_closed");
    const notThere = await db.read("SELECT id FROM test_tx_ledger WHERE id = 'txr-row'");
    assert.equal(notThere.rows.length, 0);
    await db.transaction(async (tx) => {
      await tx.write(insertSql, ["tx-after-rollback", "ok", "t"]);
    });
    const afterRollback = await db.read(
      "SELECT value FROM test_tx_ledger WHERE id = 'tx-after-rollback'",
    );
    assert.equal(afterRollback.rows[0].value, "ok");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DB actor rejects stale and foreign lease tokens directly on its protocol", async () => {
  const dir = makeTempDir("d0a-token-");
  const db = new DbClient({ dbPath: path.join(dir, "token.sqlite") });
  try {
    await db.open();
    const insertSql = "INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)";
    const selectSql = "SELECT id, value FROM test_tx_ledger ORDER BY id";

    // Lease A via the raw actor protocol: write a row, commit with token A.
    const leaseA = await db.actorCall("txBegin");
    assert.equal(typeof leaseA.leaseToken, "string");
    assert.ok(leaseA.leaseToken.length >= 32, "lease token must be a long random identifier");
    const writeA = await db.actorCall("execService", {
      leaseToken: leaseA.leaseToken,
      sql: insertSql,
      params: ["actor-a", "committed-a", "t"],
    });
    assert.equal(writeA.changes, 1);
    assert.deepEqual(await db.actorCall("txCommit", { leaseToken: leaseA.leaseToken }), {
      committed: true,
    });

    // Token A is stale: actor itself rejects it (no client closed-handle logic involved).
    const staleReadNoLease = await db
      .actorCall("execService", { leaseToken: leaseA.leaseToken, sql: selectSql })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(staleReadNoLease?.code, "DB_LEASE_EXPIRED");
    assert.equal(staleReadNoLease?.details?.reason, "no_active_lease");
    const staleCommitNoLease = await db
      .actorCall("txCommit", { leaseToken: leaseA.leaseToken })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(staleCommitNoLease?.code, "DB_LEASE_EXPIRED");
    const staleRollbackNoLease = await db
      .actorCall("txRollback", { leaseToken: leaseA.leaseToken })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(staleRollbackNoLease?.code, "DB_LEASE_EXPIRED");

    // Lease B is active: stale token A must not read, write or finish B.
    const leaseB = await db.actorCall("txBegin");
    assert.notEqual(leaseB.leaseToken, leaseA.leaseToken, "every lease gets a unique token");
    await db.actorCall("execService", {
      leaseToken: leaseB.leaseToken,
      sql: insertSql,
      params: ["actor-b", "committed-b", "t"],
    });
    const staleAgainstB = [
      await db.actorCall("execService", { leaseToken: leaseA.leaseToken, sql: selectSql }).then(
        () => null,
        (error) => error,
      ),
      await db
        .actorCall("execService", {
          leaseToken: leaseA.leaseToken,
          sql: insertSql,
          params: ["actor-hacked", "hacked", "t"],
        })
        .then(
          () => null,
          (error) => error,
        ),
      await db
        .actorCall("execService", {
          leaseToken: leaseA.leaseToken,
          sql: "UPDATE test_tx_ledger SET value = 'hacked' WHERE id = 'actor-b'",
        })
        .then(
          () => null,
          (error) => error,
        ),
      await db.actorCall("txCommit", { leaseToken: leaseA.leaseToken }).then(
        () => null,
        (error) => error,
      ),
      await db.actorCall("txRollback", { leaseToken: leaseA.leaseToken }).then(
        () => null,
        (error) => error,
      ),
    ];
    for (const stale of staleAgainstB) {
      assert.equal(stale?.code, "DB_LEASE_EXPIRED");
      assert.equal(stale?.details?.reason, "token_mismatch");
    }
    // B's data survived the stale attempts; committing B with its own token succeeds once.
    const bRows = await db.actorCall("execService", {
      leaseToken: leaseB.leaseToken,
      sql: "SELECT id, value FROM test_tx_ledger WHERE id IN ('actor-b', 'actor-hacked') ORDER BY id",
    });
    assert.deepEqual(bRows.rows, [{ id: "actor-b", value: "committed-b" }]);
    assert.deepEqual(await db.actorCall("txCommit", { leaseToken: leaseB.leaseToken }), {
      committed: true,
    });
    const staleB = await db
      .actorCall("execService", { leaseToken: leaseB.leaseToken, sql: selectSql })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(staleB?.code, "DB_LEASE_EXPIRED");
    assert.equal(staleB?.details?.reason, "no_active_lease");

    // Lease C rolls back: its token is invalidated and its write is gone.
    const leaseC = await db.actorCall("txBegin");
    await db.actorCall("execService", {
      leaseToken: leaseC.leaseToken,
      sql: insertSql,
      params: ["actor-c", "rolled-back", "t"],
    });
    assert.deepEqual(await db.actorCall("txRollback", { leaseToken: leaseC.leaseToken }), {
      rolledBack: true,
    });
    const staleC = await db
      .actorCall("execService", { leaseToken: leaseC.leaseToken, sql: selectSql })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(staleC?.code, "DB_LEASE_EXPIRED");
    assert.equal(staleC?.details?.reason, "no_active_lease");

    // Lease D: legacy tx:true without token, bogus token, standalone statement and nested BEGIN are rejected.
    const leaseD = await db.actorCall("txBegin");
    const legacy = await db.actorCall("execService", { tx: true, sql: "SELECT 1 AS x" }).then(
      () => null,
      (error) => error,
    );
    assert.equal(legacy?.code, "DB_LEASE_EXPIRED");
    assert.equal(legacy?.details?.reason, "missing_lease_token");
    const bogusToken = await db
      .actorCall("execService", {
        leaseToken: "00000000-0000-0000-0000-000000000000",
        sql: "SELECT 1 AS x",
      })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(bogusToken?.code, "DB_LEASE_EXPIRED");
    assert.equal(bogusToken?.details?.reason, "token_mismatch");
    const standaloneWhileLeased = await db
      .actorCall("execService", {
        sql: insertSql,
        params: ["standalone", "should-not-run", "t"],
      })
      .then(
        () => null,
        (error) => error,
      );
    assert.equal(standaloneWhileLeased?.code, "DB_LEASE_HELD");
    const nestedBegin = await db.actorCall("txBegin").then(
      () => null,
      (error) => error,
    );
    assert.equal(nestedBegin?.code, "NESTED_TRANSACTION_LEASE");
    assert.deepEqual(await db.actorCall("txRollback", { leaseToken: leaseD.leaseToken }), {
      rolledBack: true,
    });

    // Only the two legitimately committed rows exist.
    const allRows = await db.read(selectSql);
    assert.deepEqual(allRows.rows, [
      { id: "actor-a", value: "committed-a" },
      { id: "actor-b", value: "committed-b" },
    ]);

    // The normal DbClient transaction path still works after all rejected actor attempts.
    await db.transaction(async (tx) => {
      await tx.write(insertSql, ["after-actor-tests", "ok", "t"]);
    });
    const after = await db.read("SELECT value FROM test_tx_ledger WHERE id = 'after-actor-tests'");
    assert.equal(after.rows[0].value, "ok");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parallel RPC FIFO with a failing transaction and stale token rejection through test.actorCall", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();

    // --- FIFO with rollback: hold -> failing submit -> draft A -> draft B -> list.
    const order = [];
    const holdP = sidecar
      .call("test.holdTransaction", { ms: 350, id: "fifo-hold" })
      .then((result) => {
        order.push("hold");
        return result;
      });
    let health = null;
    const waitStarted = Date.now();
    while (Date.now() - waitStarted < 2000) {
      health = await sidecar.call("health");
      if (health.txActive) break;
      await sleep(10);
    }
    assert.equal(health.txActive, true);

    const failedSubmitP = sidecar
      .request("guides.submit", { slug: "missing-guide", versionNo: 1 })
      .then((response) => {
        order.push("submit-fail");
        return response;
      });
    const draftAP = sidecar
      .call("guides.createDraft", {
        slug: "fifo-a",
        title: "FIFO A",
        items: [{ type: "note", note: "a" }],
      })
      .then((result) => {
        order.push("draft-a");
        return result;
      });
    const draftBP = sidecar
      .call("guides.createDraft", {
        slug: "fifo-b",
        title: "FIFO B",
        items: [{ type: "note", note: "b" }],
      })
      .then((result) => {
        order.push("draft-b");
        return result;
      });
    const listP = sidecar.call("guides.list", {}).then((result) => {
      order.push("list");
      return result;
    });

    assert.deepEqual(await holdP, { id: "fifo-hold", committed: true, heldMs: 350 });
    const failedSubmit = await failedSubmitP;
    assert.equal(failedSubmit.ok, false);
    assert.equal(failedSubmit.error.code, "NOT_FOUND");
    assert.equal((await draftAP).status, "draft");
    assert.equal((await draftBP).status, "draft");
    await listP;
    assert.deepEqual(order, ["hold", "submit-fail", "draft-a", "draft-b", "list"]);

    // The failing transaction rolled back cleanly, the lease was released and later drafts committed.
    const ledger = await sidecar.call("test.execSql", {
      sql: "SELECT id, value FROM test_tx_ledger WHERE id = ?",
      params: ["fifo-hold"],
    });
    assert.deepEqual(ledger.rows, [{ id: "fifo-hold", value: "committed" }]);
    const slugs = await sidecar.call("test.execSql", {
      sql: "SELECT slug FROM guides WHERE slug IN ('fifo-a', 'fifo-b', 'missing-guide') ORDER BY slug",
    });
    assert.deepEqual(
      slugs.rows.map((row) => row.slug),
      ["fifo-a", "fifo-b"],
    );
    assert.equal((await sidecar.call("health")).txActive, false);

    // --- Stale token verified through the sidecar -> test.actorCall -> DB actor protocol path.
    const beginA = await sidecar.call("test.actorCall", { op: "txBegin" });
    assert.equal(typeof beginA.leaseToken, "string");
    await sidecar.call("test.actorCall", {
      op: "execService",
      leaseToken: beginA.leaseToken,
      sql: "INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)",
      params: ["rpc-token-a", "committed-a", "t"],
    });
    await sidecar.call("test.actorCall", { op: "txCommit", leaseToken: beginA.leaseToken });

    // No active lease: stale token A is rejected by the actor with DB_LEASE_EXPIRED.
    const staleNoLease = await sidecar.request("test.actorCall", {
      op: "execService",
      leaseToken: beginA.leaseToken,
      sql: "SELECT COUNT(*) AS n FROM test_tx_ledger",
    });
    assert.equal(staleNoLease.ok, false);
    assert.equal(staleNoLease.error.code, "DB_LEASE_EXPIRED");
    assert.equal(staleNoLease.error.details.reason, "no_active_lease");

    // Lease B active: stale token A cannot read/write/commit/rollback inside B.
    const beginB = await sidecar.call("test.actorCall", { op: "txBegin" });
    assert.notEqual(beginB.leaseToken, beginA.leaseToken);
    await sidecar.call("test.actorCall", {
      op: "execService",
      leaseToken: beginB.leaseToken,
      sql: "INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)",
      params: ["rpc-token-b", "committed-b", "t"],
    });
    const staleAgainstB = [
      await sidecar.request("test.actorCall", {
        op: "execService",
        leaseToken: beginA.leaseToken,
        sql: "SELECT id FROM test_tx_ledger",
      }),
      await sidecar.request("test.actorCall", {
        op: "execService",
        leaseToken: beginA.leaseToken,
        sql: "INSERT INTO test_tx_ledger (id, value, created_at) VALUES ('rpc-hacked', 'hacked', 't')",
      }),
      await sidecar.request("test.actorCall", {
        op: "txCommit",
        leaseToken: beginA.leaseToken,
      }),
      await sidecar.request("test.actorCall", {
        op: "txRollback",
        leaseToken: beginA.leaseToken,
      }),
    ];
    for (const stale of staleAgainstB) {
      assert.equal(stale.ok, false);
      assert.equal(stale.error.code, "DB_LEASE_EXPIRED");
      assert.equal(stale.error.details.reason, "token_mismatch");
    }
    // Commit B with its own token works; stale attempts changed nothing.
    assert.deepEqual(
      await sidecar.call("test.actorCall", { op: "txCommit", leaseToken: beginB.leaseToken }),
      { committed: true },
    );
    const rawRows = await sidecar.call("test.execSql", {
      sql: "SELECT id, value FROM test_tx_ledger WHERE id LIKE 'rpc-%' ORDER BY id",
    });
    assert.deepEqual(rawRows.rows, [
      { id: "rpc-token-a", value: "committed-a" },
      { id: "rpc-token-b", value: "committed-b" },
    ]);
    // Normal RPC still works after the raw actor-protocol leases ended.
    const draft = await sidecar.call("guides.createDraft", {
      slug: "after-raw-actor",
      title: "After raw actor",
      items: [{ type: "note", note: "ok" }],
    });
    assert.equal(draft.status, "draft");
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});
