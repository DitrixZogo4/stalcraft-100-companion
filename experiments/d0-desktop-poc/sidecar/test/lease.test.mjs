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
