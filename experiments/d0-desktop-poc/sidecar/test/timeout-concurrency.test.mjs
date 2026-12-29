import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import readline from "node:readline";
import { createRpcRouter } from "../src/rpc-router.mjs";
import { SidecarProcess } from "./helpers.mjs";

/**
 * Audit regression tests for RPC timeout accounting (issue 2).
 *
 * REQUEST_TIMEOUT is only a response deadline: the handler keeps running and
 * keeps its in-flight slot / active id / running entry until its promise
 * actually settles. Late results are suppressed (at most one response per
 * request), the slot is released exactly once, queued requests keep FIFO and
 * stay blocked while slots are held by timed-out handlers, and nothing is ever
 * retried automatically.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(limits, handlers) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  rl.on("line", (line) => lines.push(JSON.parse(line)));
  const router = createRpcRouter({ input, output, handlers, logger: null, limits });
  const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);
  const wait = async (predicate, timeoutMs = 4000) => {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(
          `timed out waiting for condition; lines=${JSON.stringify(lines)} stats=${JSON.stringify(router.stats())}`,
        );
      }
      await sleep(5);
    }
  };
  const waitCount = (count, timeoutMs = 4000) => wait(() => lines.length >= count, timeoutMs);
  const responsesFor = (id) => lines.filter((msg) => msg.id === id);
  return { input, output, lines, rl, router, send, wait, waitCount, responsesFor };
}

const ROOMY = {
  maxQueuedBytes: 1024 * 1024,
  pauseBytes: 1024 * 1024,
  resumeBytes: 512 * 1024,
};

test("maxInflight=1: a timed-out handler keeps its slot, so the next queued handler does not start", async () => {
  const gate = deferred();
  const started = { first: 0, second: 0 };
  const h = createHarness(
    { ...ROOMY, maxInflight: 1, maxQueue: 10, timeoutMs: 80 },
    {
      first: () => {
        started.first += 1;
        return gate.promise;
      },
      second: () => {
        started.second += 1;
        return { ok: "second" };
      },
    },
  );
  try {
    h.send({ id: "first", method: "first", params: {} });
    h.send({ id: "second", method: "second", params: {} });

    await h.wait(() => h.responsesFor("first").length === 1);
    assert.equal(h.responsesFor("first")[0].error.code, "REQUEST_TIMEOUT");
    assert.equal(h.responsesFor("first")[0].error.details.cancelled, false);

    await sleep(80);
    assert.equal(started.first, 1);
    assert.equal(
      started.second,
      0,
      "second handler must not start while the timed-out first handler is still unresolved",
    );
    assert.equal(h.responsesFor("second").length, 0);
    let stats = h.router.stats();
    assert.equal(stats.inflight, 1, "timed-out handler still occupies the only in-flight slot");
    assert.equal(stats.activeIds, 1, "active id stays reserved after timeout");
    assert.equal(stats.running, 1);
    assert.equal(stats.timedOutPending, 1);
    assert.equal(stats.queued, 1);

    // Real settlement frees the slot exactly once and only then starts the queued request.
    gate.resolve({ ok: "late-first" });
    await h.waitCount(2);
    assert.equal(started.second, 1);
    assert.equal(h.responsesFor("second")[0].ok, true);
    assert.equal(
      h.responsesFor("first").length,
      1,
      "late result must not produce a second response",
    );
    assert.equal(h.responsesFor("first")[0].error.code, "REQUEST_TIMEOUT");
    stats = h.router.stats();
    assert.deepEqual(
      {
        inflight: stats.inflight,
        activeIds: stats.activeIds,
        queued: stats.queued,
        running: stats.running,
        timedOutPending: stats.timedOutPending,
      },
      { inflight: 0, activeIds: 0, queued: 0, running: 0, timedOutPending: 0 },
    );
  } finally {
    h.router.stop();
    h.rl.close();
  }
});

test("maxInflight=2: 20 requests after repeated timeouts never exceed real concurrency 2; FIFO preserved; no duplicate responses", async () => {
  const gates = new Map();
  const startedOrder = [];
  let active = 0;
  let maxActive = 0;
  const tracked = (name, task) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    return Promise.resolve()
      .then(() => task)
      .finally(() => {
        active -= 1;
      });
  };
  const handlers = {
    long: (params) => {
      startedOrder.push(params.name);
      const gate = deferred();
      gates.set(params.name, gate);
      return tracked(params.name, gate.promise);
    },
    quick: (params) => {
      startedOrder.push(params.name);
      const gate = deferred();
      gates.set(params.name, gate);
      return tracked(params.name, gate.promise);
    },
  };
  const h = createHarness({ ...ROOMY, maxInflight: 2, maxQueue: 30, timeoutMs: 80 }, handlers);
  try {
    h.send({ id: "h1", method: "long", params: { name: "h1" } });
    h.send({ id: "h2", method: "long", params: { name: "h2" } });
    await h.wait(
      () => h.responsesFor("h1").length === 1 && h.responsesFor("h2").length === 1,
      4000,
    );
    assert.equal(h.responsesFor("h1")[0].error.code, "REQUEST_TIMEOUT");
    assert.equal(h.responsesFor("h2")[0].error.code, "REQUEST_TIMEOUT");
    await sleep(40);
    assert.equal(h.router.stats().inflight, 2);
    assert.equal(h.router.stats().timedOutPending, 2);

    const quickIds = [];
    for (let i = 0; i < 20; i += 1) {
      const id = `q${i}`;
      quickIds.push(id);
      h.send({ id, method: "quick", params: { name: id, i } });
    }
    await sleep(150);
    assert.equal(
      startedOrder.filter((name) => name.startsWith("q")).length,
      0,
      "new operations must not start while both slots are held by timed-out handlers",
    );
    assert.equal(h.router.stats().queued, 20);
    assert.equal(h.router.stats().inflight, 2);
    assert.equal(h.lines.length, 2, "only the two timeout responses exist so far");

    // Settling h1 frees exactly one slot: only q0 may start, h2 still holds the other slot.
    gates.get("h1").resolve({ late: "h1" });
    await h.wait(() => startedOrder.includes("q0"));
    await sleep(30);
    assert.equal(startedOrder.filter((name) => name === "q0").length, 1);
    assert.deepEqual(
      startedOrder.filter((name) => name.startsWith("q")),
      ["q0"],
      "exactly one queued handler may start per released slot",
    );
    assert.equal(h.responsesFor("h1").length, 1, "late h1 result must not be answered twice");
    let stats = h.router.stats();
    assert.equal(stats.inflight, 2, "h2 + q0 occupy two slots; real concurrency is 2");
    assert.equal(stats.queued, 19);
    assert.equal(stats.timedOutPending, 1, "only h2 is still pending after its timeout");

    // Settling q0 lets q1 start; h2 is still holding its slot.
    gates.get("q0").resolve({ ok: true });
    await h.wait(() => startedOrder.includes("q1"));
    assert.deepEqual(
      startedOrder.filter((name) => name.startsWith("q")),
      ["q0", "q1"],
    );

    // Finish the remaining queued work one by one in FIFO order; h2 still runs for now.
    for (let i = 1; i < quickIds.length; i += 1) {
      // q1 is already started above; q(i) starts once the previous one settles.
      // Resolve q(i-1) first, then wait for q(i).
      gates.get(quickIds[i - 1]).resolve({ ok: true });
      await h.wait(() => startedOrder.includes(quickIds[i]));
      assert.ok(
        h.router.stats().inflight <= 2,
        `real concurrency exceeded maxInflight: ${JSON.stringify(h.router.stats())}`,
      );
    }
    gates.get(quickIds[quickIds.length - 1]).resolve({ ok: true });
    await h.waitCount(22);
    assert.equal(h.lines.length, 22, "1 response per request: 2 timeouts + 20 results");

    // h2 settles late: no response, slot released; everything is idle.
    gates.get("h2").resolve({ late: "h2" });
    await h.wait(() => h.router.stats().inflight === 0);
    assert.equal(h.lines.length, 22, "late h2 settlement must not add a response");
    stats = h.router.stats();
    assert.equal(stats.activeIds, 0);
    assert.equal(stats.running, 0);
    assert.equal(stats.timedOutPending, 0);
    assert.equal(stats.queued, 0);

    // Each id has exactly one response; quick requests completed in FIFO start order.
    for (const id of ["h1", "h2", ...quickIds]) {
      assert.equal(h.responsesFor(id).length, 1, `request ${id} must have exactly one response`);
    }
    assert.equal(h.responsesFor("h1")[0].error.code, "REQUEST_TIMEOUT");
    assert.equal(h.responsesFor("h2")[0].error.code, "REQUEST_TIMEOUT");
    for (const id of quickIds) {
      assert.equal(h.responsesFor(id)[0].ok, true, `${id} should succeed after the slots free up`);
    }
    assert.deepEqual(
      startedOrder.filter((name) => name.startsWith("q")),
      quickIds,
      "queued quick handlers must start in FIFO order",
    );
    assert.equal(
      maxActive,
      2,
      "observed real handler concurrency must never have exceeded maxInflight=2",
    );
  } finally {
    h.router.stop();
    h.rl.close();
  }
});

test("queue overflow while slots are held by timed-out handlers: excess requests get OVERLOADED and are never started", async () => {
  const gates = {};
  let quickStarted = 0;
  const startedQuickIds = [];
  const handlers = {
    stuck: (params) => {
      gates[params.name] = deferred();
      return gates[params.name].promise;
    },
    quick: (params) => {
      quickStarted += 1;
      startedQuickIds.push(params.id);
      return { ok: params.id };
    },
  };
  const h = createHarness({ ...ROOMY, maxInflight: 2, maxQueue: 3, timeoutMs: 70 }, handlers);
  try {
    h.send({ id: "s1", method: "stuck", params: { name: "s1" } });
    h.send({ id: "s2", method: "stuck", params: { name: "s2" } });
    await h.wait(
      () => h.responsesFor("s1").length === 1 && h.responsesFor("s2").length === 1,
      4000,
    );
    assert.equal(h.responsesFor("s1")[0].error.code, "REQUEST_TIMEOUT");
    assert.equal(h.responsesFor("s2")[0].error.code, "REQUEST_TIMEOUT");
    await sleep(20);

    for (let i = 1; i <= 5; i += 1) {
      h.send({ id: `q${i}`, method: "quick", params: { id: `q${i}` } });
    }
    await h.wait(
      () =>
        h.lines.filter((msg) => msg.id === null || msg.error?.code === "OVERLOADED").length >= 2,
      4000,
    );
    // Both slots stay occupied by the timed-out handlers: q1..q3 are queued, q4/q5 overflow the queue.
    for (const id of ["q4", "q5"]) {
      const response = h.responsesFor(id)[0];
      assert.ok(
        response && response.ok === false && response.error.code === "OVERLOADED",
        JSON.stringify(response),
      );
    }
    for (const id of ["q1", "q2", "q3"]) {
      assert.equal(h.responsesFor(id).length, 0);
    }
    assert.equal(quickStarted, 0, "no quick handler may start while both slots are held");
    let stats = h.router.stats();
    assert.equal(stats.inflight, 2);
    assert.equal(stats.activeIds, 2);
    assert.equal(stats.queued, 3);
    assert.equal(stats.timedOutPending, 2);

    // Releasing s1 frees one slot: q1..q3 drain through it in order; s2 still holds the other slot.
    gates.s1.resolve({ ok: true });
    await h.waitCount(2 + 2 + 3);
    assert.deepEqual(startedQuickIds, ["q1", "q2", "q3"]);
    assert.equal(quickStarted, 3, "overloaded q4/q5 must never be started later");
    for (const id of ["q1", "q2", "q3"]) {
      assert.equal(h.responsesFor(id)[0].ok, true);
    }
    for (const id of ["q4", "q5", "s1", "s2"]) {
      assert.equal(h.responsesFor(id).length, 1, `${id} must have exactly one response`);
    }
    stats = h.router.stats();
    assert.equal(stats.inflight, 1, "only s2 remains running");
    assert.equal(stats.activeIds, 1);
    assert.equal(stats.running, 1);
    assert.equal(stats.timedOutPending, 1);
    assert.equal(stats.queued, 0);

    // Late settlement of s2 releases the last slot exactly once with no extra response.
    gates.s2.resolve({ ok: true });
    await h.wait(() => h.router.stats().inflight === 0);
    assert.equal(h.lines.length, 7);
    stats = h.router.stats();
    assert.deepEqual(
      {
        inflight: stats.inflight,
        activeIds: stats.activeIds,
        queued: stats.queued,
        running: stats.running,
        timedOutPending: stats.timedOutPending,
      },
      { inflight: 0, activeIds: 0, queued: 0, running: 0, timedOutPending: 0 },
    );
  } finally {
    h.router.stop();
    h.rl.close();
  }
});

test("late completion releases the slot exactly once and a timed-out delayed write is never retried automatically", async () => {
  const invocations = { delayedWrite: 0, commit: 0 };
  const writeGate = deferred();
  const h = createHarness(
    { ...ROOMY, maxInflight: 1, maxQueue: 5, timeoutMs: 80 },
    {
      delayedWrite: () => {
        invocations.delayedWrite += 1;
        return writeGate.promise.then((value) => {
          invocations.commit += 1;
          return value;
        });
      },
      echo: (params) => ({ echoed: params.value }),
    },
  );
  try {
    h.send({ id: "w1", method: "delayedWrite", params: {} });
    await h.wait(() => h.responsesFor("w1").length === 1, 4000);
    const timeoutResponse = h.responsesFor("w1")[0];
    assert.equal(timeoutResponse.ok, false);
    assert.equal(timeoutResponse.error.code, "REQUEST_TIMEOUT");
    assert.equal(timeoutResponse.error.details.cancelled, false);
    assert.match(timeoutResponse.error.message, /NOT cancelled/);
    assert.equal(invocations.delayedWrite, 1);
    assert.equal(invocations.commit, 0, "the write has not completed yet at timeout time");
    assert.equal(h.router.stats().inflight, 1);
    assert.equal(h.router.stats().activeIds, 1);
    assert.equal(h.router.stats().timedOutPending, 1);

    // Well past the timeout the router has neither freed the slot nor re-run the handler.
    await sleep(180);
    assert.equal(invocations.delayedWrite, 1, "router must not retry the timed-out handler");
    assert.equal(invocations.commit, 0);
    assert.equal(h.responsesFor("w1").length, 1);
    assert.equal(h.router.stats().inflight, 1);

    // The delayed write finally completes (long after the caller received REQUEST_TIMEOUT):
    // it commits exactly once, no second response is sent, and the slot is released once.
    writeGate.resolve({ written: true });
    await h.wait(() => h.router.stats().inflight === 0);
    assert.equal(invocations.delayedWrite, 1, "handler executed exactly once");
    assert.equal(
      invocations.commit,
      1,
      "delayed write completed exactly once after the timeout response",
    );
    assert.equal(h.responsesFor("w1").length, 1, "late completion must not send a second response");
    assert.equal(h.responsesFor("w1")[0].error.code, "REQUEST_TIMEOUT");
    let stats = h.router.stats();
    assert.deepEqual(
      {
        inflight: stats.inflight,
        activeIds: stats.activeIds,
        queued: stats.queued,
        running: stats.running,
        timedOutPending: stats.timedOutPending,
      },
      { inflight: 0, activeIds: 0, queued: 0, running: 0, timedOutPending: 0 },
    );

    // Exactly one slot was released: subsequent requests run sequentially and inflight never goes negative.
    for (let i = 0; i < 3; i += 1) {
      h.send({ id: `e${i}`, method: "echo", params: { value: i } });
      await h.wait(() => h.responsesFor(`e${i}`).length === 1, 4000);
      assert.deepEqual(h.responsesFor(`e${i}`)[0], {
        id: `e${i}`,
        ok: true,
        result: { echoed: i },
      });
      assert.equal(h.router.stats().inflight, 0);
    }
    assert.equal(
      invocations.delayedWrite,
      1,
      "no automatic replay happened for the timed-out write",
    );
    assert.equal(h.lines.length, 4, "1 timeout response + 3 echo responses, no duplicates");
  } finally {
    h.router.stop();
    h.rl.close();
  }
});

test("graceful router drain waits for timed-out handlers to settle; stop() rejects queued work and ignores new input", async () => {
  const gate = deferred();
  let slowStarted = 0;
  const h = createHarness(
    { ...ROOMY, maxInflight: 1, maxQueue: 5, timeoutMs: 70 },
    {
      slow: () => {
        slowStarted += 1;
        return gate.promise;
      },
    },
  );
  try {
    h.send({ id: "drain-me", method: "slow", params: {} });
    await h.wait(() => h.responsesFor("drain-me").length === 1, 4000);
    assert.equal(h.responsesFor("drain-me")[0].error.code, "REQUEST_TIMEOUT");
    assert.equal(slowStarted, 1);

    h.router.stop();
    let drained = false;
    const drainPromise = h.router.drain().then(() => {
      drained = true;
    });
    await sleep(80);
    assert.equal(drained, false, "drain must wait for the timed-out handler to really settle");
    assert.equal(h.router.stats().running, 1);

    // Input after stop() is not processed.
    h.send({ id: "after-stop", method: "slow", params: {} });
    gate.resolve({ ok: true });
    await drainPromise;
    assert.equal(drained, true);
    assert.equal(slowStarted, 1, "no request sent after stop() may start a handler");
    assert.equal(
      h.responsesFor("drain-me").length,
      1,
      "late completion must not answer after timeout",
    );
    assert.equal(h.responsesFor("after-stop").length, 0);
    const stats = h.router.stats();
    assert.deepEqual(
      {
        inflight: stats.inflight,
        activeIds: stats.activeIds,
        queued: stats.queued,
        running: stats.running,
        timedOutPending: stats.timedOutPending,
      },
      { inflight: 0, activeIds: 0, queued: 0, running: 0, timedOutPending: 0 },
    );
  } finally {
    h.router.stop();
    h.rl.close();
  }
});

test("an active id stays reserved after timeout: duplicate ids are rejected without affecting the running handler", async () => {
  const gate = deferred();
  const h = createHarness(
    { ...ROOMY, maxInflight: 1, maxQueue: 5, timeoutMs: 80 },
    {
      slow: () => gate.promise,
      quick: () => "ok",
    },
  );
  try {
    h.send({ id: "dup", method: "slow", params: {} });
    await sleep(25);
    h.send({ id: "dup", method: "quick", params: {} });
    await h.wait(
      () => h.lines.some((msg) => msg.id === null && msg.error?.code === "DUPLICATE_REQUEST_ID"),
      4000,
    );
    await h.wait(() => h.responsesFor("dup").length === 1, 4000);
    assert.equal(h.responsesFor("dup")[0].error.code, "REQUEST_TIMEOUT");
    assert.equal(h.router.stats().activeIds, 1, "the original id remains active after its timeout");

    // A duplicate sent after the timeout is still rejected because the handler is running.
    h.send({ id: "dup", method: "quick", params: {} });
    await h.wait(
      () =>
        h.lines.filter((msg) => msg.id === null && msg.error?.code === "DUPLICATE_REQUEST_ID")
          .length === 2,
      4000,
    );

    gate.resolve("late");
    await h.wait(() => h.router.stats().inflight === 0);
    assert.equal(h.responsesFor("dup").length, 1, "late settlement adds no duplicate response");

    // Once the handler really settled, the id is free again and can be reused.
    h.send({ id: "dup", method: "quick", params: {} });
    await h.wait(() => h.lines.some((msg) => msg.id === "dup" && msg.ok === true), 4000);
    assert.equal(h.responsesFor("dup").length, 2);
  } finally {
    h.router.stop();
    h.rl.close();
  }
});

test("process-level chain: timeout response → late write commits once → slot released → next transaction succeeds", async () => {
  // Response deadline 400ms, write duration 650ms: the write times out, while a follow-up
  // request issued right after the timeout waits ~250ms behind the lease and still fits in 400ms.
  const sidecar = new SidecarProcess({ env: { D0A_RPC_TIMEOUT_MS: "400" } });
  try {
    const ready = await sidecar.waitReady();
    assert.equal(ready.rpcTimeoutMs, 400);

    const startedAt = Date.now();
    // 650ms write with a 400ms response deadline; payload markers are unique so log purity can be checked.
    const holdPromise = sidecar.request(
      "test.holdTransaction",
      { ms: 650, id: "ledger-payload-marker" },
      { id: "timeout-call-1" },
    );

    // While the timed-out handler is still running, health answers and reports the active lease.
    let sawActive = false;
    const pollStarted = Date.now();
    while (Date.now() - pollStarted < 300) {
      const health = await sidecar.call("health");
      if (health.txActive) {
        sawActive = true;
        break;
      }
      await sleep(5);
    }
    assert.equal(
      sawActive,
      true,
      "health must report txActive while the timed-out write is still running",
    );

    const lateResponse = await holdPromise;
    const timeoutElapsed = Date.now() - startedAt;
    assert.equal(lateResponse.ok, false);
    assert.equal(lateResponse.error.code, "REQUEST_TIMEOUT");
    assert.equal(lateResponse.error.details.cancelled, false);
    assert.equal(lateResponse.error.details.method, "test.holdTransaction");
    assert.equal(lateResponse.error.details.timeoutMs, 400);
    assert.match(lateResponse.error.message, /NOT cancelled/);
    assert.ok(
      timeoutElapsed < 640,
      `timeout response should arrive near 400ms, before the 650ms write commits (got ${timeoutElapsed}ms)`,
    );

    // A new transaction issued right after the timeout cannot jump ahead of the still-running handler:
    // its DB read/write waits behind the lease gate until the late write commits, then succeeds.
    const draftStarted = Date.now();
    const draftResponse = await sidecar.request(
      "guides.createDraft",
      {
        slug: "after-late-timeout",
        title: "After late timeout",
        items: [{ type: "note", note: "waited for the timed-out transaction" }],
      },
      { timeoutMs: 5000 },
    );
    assert.equal(draftResponse.ok, true, JSON.stringify(draftResponse));
    assert.equal(draftResponse.result.status, "draft");
    assert.ok(
      Date.now() - draftStarted >= 100,
      "next transaction had to wait for the still-running timed-out transaction",
    );

    // The delayed write committed exactly once, after the caller had already received REQUEST_TIMEOUT.
    const ledger = await sidecar.call("test.execSql", {
      sql: "SELECT id, value FROM test_tx_ledger WHERE id = ?",
      params: ["ledger-payload-marker"],
    });
    assert.deepEqual(ledger.rows, [{ id: "ledger-payload-marker", value: "committed" }]);
    const ledgerCount = await sidecar.call("test.execSql", {
      sql: "SELECT COUNT(*) AS n FROM test_tx_ledger WHERE id = ?",
      params: ["ledger-payload-marker"],
    });
    assert.equal(
      Number(ledgerCount.rows[0].n),
      1,
      "delayed write applied exactly once (no automatic retry)",
    );

    // Exactly one response for the timed-out request; the late completion was suppressed.
    await sleep(50);
    const responsesForCall = sidecar.stdoutLines.filter((msg) => msg.id === "timeout-call-1");
    assert.equal(responsesForCall.length, 1, "at most one response for a timed-out request");
    assert.equal(responsesForCall[0].error.code, "REQUEST_TIMEOUT");

    // Router logs prove the slot stayed occupied until the handler really settled.
    const records = sidecar.stderrRecords();
    const timeoutLog = records.find(
      (r) => r.event === "rpc_timeout_pending" && r.id === "timeout-call-1",
    );
    const lateLog = records.find((r) => r.event === "rpc_late_settle" && r.id === "timeout-call-1");
    assert.ok(timeoutLog, "expected rpc_timeout_pending log record");
    assert.ok(lateLog, "expected rpc_late_settle log record after the handler settled");
    assert.equal(lateLog.responseSent, false);
    assert.equal(lateLog.action, "slot_released_without_retry");
    assert.ok(
      records.indexOf(timeoutLog) < records.indexOf(lateLog),
      "rpc_late_settle must be logged after rpc_timeout_pending",
    );

    // Logs stay payload-free: neither the ledger marker nor the guide slug appears on stderr.
    assert.equal(sidecar.stderr.includes("ledger-payload-marker"), false);
    assert.equal(sidecar.stderr.includes("after-late-timeout"), false);
    assert.equal(sidecar.stderr.includes("waited for the timed-out transaction"), false);
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});



test("maxQueuedBytes is a hard UTF-8 byte budget even when maxQueue has room", async () => {
  const gate = deferred();
  const started = [];
  let holdStarted = false;
  const first = {
    id: "bytes-q1",
    method: "quick",
    params: { name: "first", pad: "é".repeat(24) },
  };
  const second = {
    id: "bytes-q2",
    method: "quick",
    params: { name: "second", pad: "é".repeat(24) },
  };
  const firstBytes = Buffer.byteLength(JSON.stringify(first), "utf8");
  const secondBytes = Buffer.byteLength(JSON.stringify(second), "utf8");
  const maxQueuedBytes = firstBytes + secondBytes - 1;
  assert.ok(firstBytes <= maxQueuedBytes);
  assert.ok(secondBytes <= maxQueuedBytes);
  assert.ok(
    firstBytes > JSON.stringify(first).length,
    "fixture must exercise UTF-8 byte length",
  );

  const h = createHarness(
    {
      ...ROOMY,
      maxInflight: 1,
      maxQueue: 20,
      maxQueuedBytes,
      pauseBytes: maxQueuedBytes + 1,
      resumeBytes: 0,
      timeoutMs: 2000,
    },
    {
      hold: () => {
        holdStarted = true;
        return gate.promise;
      },
      quick: (params) => {
        started.push(params.name);
        return { name: params.name };
      },
    },
  );
  try {
    // A frame larger than the queued-byte budget is still allowed to start
    // immediately because it does not consume waiting-queue capacity.
    const immediate = {
      id: "immediate-large",
      method: "quick",
      params: { name: "immediate", pad: "é".repeat(100) },
    };
    assert.ok(
      Buffer.byteLength(JSON.stringify(immediate), "utf8") > maxQueuedBytes,
    );
    h.send(immediate);
    await h.wait(() => h.responsesFor("immediate-large").length === 1);
    assert.equal(h.responsesFor("immediate-large")[0].ok, true);
    assert.deepEqual(started, ["immediate"]);
    assert.equal(h.router.stats().queuedBytes, 0);

    h.send({ id: "hold-bytes", method: "hold", params: {} });
    await h.wait(() => holdStarted);

    // First frame fits; the second frame individually fits but would exceed
    // the remaining byte budget when added to the already queued first frame.
    h.send(first);
    h.send(second);
    await h.wait(() => h.responsesFor("bytes-q2").length === 1);

    const rejected = h.responsesFor("bytes-q2")[0];
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "OVERLOADED");
    assert.equal(rejected.error.details.reason, "max_queued_bytes");
    assert.equal(rejected.error.details.queuedBytes, firstBytes);
    assert.equal(rejected.error.details.requestBytes, secondBytes);
    assert.equal(rejected.error.details.maxQueuedBytes, maxQueuedBytes);
    assert.deepEqual(
      started,
      ["immediate"],
      "only the already completed immediate request may have started",
    );

    const stats = h.router.stats();
    assert.equal(
      stats.queued,
      1,
      "maxQueue has ample room; byte budget is the rejection cause",
    );
    assert.equal(stats.queuedBytes, firstBytes);
    assert.ok(stats.queuedBytes <= maxQueuedBytes);

    gate.resolve({ released: true });
    await h.wait(() => h.responsesFor("hold-bytes").length === 1);
    await h.wait(() => h.responsesFor("bytes-q1").length === 1);
    assert.deepEqual(started, ["immediate", "first"]);
    assert.equal(h.responsesFor("bytes-q1")[0].ok, true);
    assert.equal(h.responsesFor("bytes-q2")[0].error.code, "OVERLOADED");

    // A rejected request never reserves its ID and can be retried after capacity frees.
    h.send(second);
    await h.wait(() => h.responsesFor("bytes-q2").some((response) => response.ok));
    assert.deepEqual(started, ["immediate", "first", "second"]);
    assert.equal(h.router.stats().queuedBytes, 0);
  } finally {
    h.router.stop();
    h.rl.close();
  }
});

test("maxQueuedBytes remains bounded when multiple UTF-8 frames arrive in one input burst", async () => {
  const gate = deferred();
  const started = [];
  let holdStarted = false;
  const requests = Array.from({ length: 5 }, (_, index) => ({
    id: "burst-" + index,
    method: "quick",
    params: { name: "burst-" + index, pad: "Ж".repeat(32) },
  }));
  const sizes = requests.map((request) =>
    Buffer.byteLength(JSON.stringify(request), "utf8"),
  );
  const maxQueuedBytes = sizes[0] + sizes[1] - 1;
  assert.ok(sizes.every((size) => size <= maxQueuedBytes));

  const h = createHarness(
    {
      ...ROOMY,
      maxInflight: 1,
      maxQueue: 20,
      maxQueuedBytes,
      pauseBytes: maxQueuedBytes + 1,
      resumeBytes: 0,
      timeoutMs: 2000,
    },
    {
      hold: () => {
        holdStarted = true;
        return gate.promise;
      },
      quick: (params) => {
        started.push(params.name);
        return { name: params.name };
      },
    },
  );
  try {
    h.send({ id: "burst-hold", method: "hold", params: {} });
    await h.wait(() => holdStarted);

    // Send every JSONL frame in one write so pause/resume alone cannot be
    // mistaken for a hard memory bound. The byte admission check must reject
    // each frame that would exceed the configured budget.
    h.input.write(
      requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
    );
    await h.wait(() =>
      requests.slice(1).every((request) =>
        h.responsesFor(request.id).some(
          (response) => response.ok === false && response.error.code === "OVERLOADED",
        ),
      ),
    );

    const stats = h.router.stats();
    assert.equal(stats.queued, 1);
    assert.equal(stats.queuedBytes, sizes[0]);
    assert.ok(stats.queuedBytes <= maxQueuedBytes);
    assert.deepEqual(started, []);
    for (const request of requests.slice(1)) {
      const response = h.responsesFor(request.id)[0];
      assert.equal(response.error.details.reason, "max_queued_bytes");
      assert.ok(
        response.error.details.queuedBytes + response.error.details.requestBytes > maxQueuedBytes,
      );
    }

    gate.resolve({ released: true });
    await h.wait(() => h.responsesFor("burst-hold").length === 1);
    await h.wait(() => h.responsesFor(requests[0].id).length === 1);
    assert.deepEqual(started, ["burst-0"]);
    assert.equal(h.router.stats().queuedBytes, 0);
    for (const request of requests.slice(1)) {
      assert.equal(h.responsesFor(request.id).length, 1);
      assert.equal(h.responsesFor(request.id)[0].error.code, "OVERLOADED");
    }
  } finally {
    h.router.stop();
    h.rl.close();
  }
});
