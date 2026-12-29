import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import readline from "node:readline";
import { SidecarProcess } from "./helpers.mjs";
import { createRpcRouter, DEFAULT_LIMITS } from "../src/rpc-router.mjs";

/**
 * Bypass tests 8 and 9: bounded RPC queue/backpressure (stdin pause/resume),
 * 4 MiB request/response limits, malformed frames and per-request timeout.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("oversized request (> 4 MiB) is rejected with REQUEST_TOO_LARGE and the sidecar stays healthy", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();
    const pad = "a".repeat(DEFAULT_LIMITS.maxRequestBytes + 512);
    const line = JSON.stringify({ id: "too-big", method: "health", params: { pad } });
    assert.ok(Buffer.byteLength(line, "utf8") > DEFAULT_LIMITS.maxRequestBytes);
    sidecar.sendRaw(line);
    const rejected = await sidecar.waitFor(
      (msg) => msg.id === null && msg.error?.code === "REQUEST_TOO_LARGE",
      10000,
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.details.limit, DEFAULT_LIMITS.maxRequestBytes);
    assert.ok(rejected.error.details.bytes > DEFAULT_LIMITS.maxRequestBytes);

    // Still responsive, stdout is clean JSONL.
    const health = await sidecar.call("health");
    assert.equal(health.status, "ok");
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.nonJson !== undefined),
      false,
      "stdout must contain only valid JSONL",
    );
    assert.equal(sidecar.exited, null);
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("malformed frames, invalid requests and unknown methods return structured errors without killing the sidecar", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();

    sidecar.sendRaw("{this is not json");
    const invalidJson = await sidecar.waitFor(
      (msg) => msg.id === null && msg.error?.code === "INVALID_JSON",
    );
    assert.equal(invalidJson.ok, false);

    sidecar.sendRaw("[]");
    const nonObject = await sidecar.waitFor(
      (msg) => msg.id === null && msg.error?.code === "INVALID_REQUEST",
    );
    assert.equal(nonObject.ok, false);

    sidecar.sendRaw(JSON.stringify({ id: "no-method" }));
    const missingMethod = await sidecar.waitFor(
      (msg) => msg.id === "no-method" && msg.error?.code === "INVALID_REQUEST",
    );
    assert.equal(missingMethod.ok, false);

    const isBadIdError = (msg) =>
      msg.id === null &&
      msg.error?.code === "INVALID_REQUEST" &&
      /id must be/.test(msg.error.message ?? "");
    sidecar.sendRaw(JSON.stringify({ id: { nested: true }, method: "health" }));
    await sidecar.waitFor(isBadIdError);
    sidecar.sendRaw(JSON.stringify({ id: "x".repeat(200), method: "health" }));
    const badIdStarted = Date.now();
    while (sidecar.stdoutLines.filter(isBadIdError).length < 2) {
      if (Date.now() - badIdStarted > 3000)
        throw new Error(`expected two invalid-id responses, stderr=${sidecar.stderr}`);
      await sleep(10);
    }

    sidecar.sendRaw(JSON.stringify({ id: "array-params", method: "health", params: [1, 2] }));
    const arrayParams = await sidecar.waitFor(
      (msg) => msg.id === "array-params" && msg.error?.code === "INVALID_REQUEST",
    );

    // Blank lines are ignored; unknown method gets METHOD_NOT_FOUND.
    sidecar.sendRaw("");
    sidecar.sendRaw("   ");
    const unknown = await sidecar.request("no.such.method", {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, "METHOD_NOT_FOUND");
    assert.equal(unknown.error.details.method, "no.such.method");

    assert.ok(arrayParams && invalidJson && nonObject && missingMethod);
    const health = await sidecar.call("health");
    assert.equal(health.status, "ok");
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.nonJson !== undefined),
      false,
      "stdout must contain only valid JSONL",
    );
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("queue overflow under load: excess requests get OVERLOADED while accepted ones complete", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();
    const holdPromise = sidecar.call("test.holdTransaction", { ms: 1500, id: "bp-hold" });
    await sleep(150);

    const total = 420;
    const pending = [];
    for (let i = 0; i < total; i += 1) {
      pending.push(sidecar.request("guides.list", {}, { timeoutMs: 25000 }));
    }
    const responses = await Promise.all(pending);
    const hold = await holdPromise;
    assert.deepEqual(hold, { id: "bp-hold", committed: true, heldMs: 1500 });

    const ok = responses.filter((r) => r.ok).length;
    const overloaded = responses.filter((r) => !r.ok && r.error?.code === "OVERLOADED").length;
    const otherErrors = responses.filter((r) => !r.ok && r.error?.code !== "OVERLOADED");
    assert.deepEqual(
      otherErrors,
      [],
      `unexpected error responses: ${JSON.stringify(otherErrors.slice(0, 3))}`,
    );
    assert.equal(ok + overloaded, total);
    assert.ok(
      overloaded >= 50,
      `expected bounded queue to reject excess requests with OVERLOADED, got ${overloaded}`,
    );
    assert.ok(ok >= 200, `expected accepted requests to complete successfully, got ${ok}`);

    // IDs of accepted responses are unique; stdout is clean JSONL and the sidecar is healthy.
    assert.equal(new Set(responses.map((r) => r.id)).size, total);
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.nonJson !== undefined),
      false,
    );
    const health = await sidecar.call("health");
    assert.equal(health.status, "ok");
    const ledger = await sidecar.call("test.execSql", {
      sql: "SELECT value FROM test_tx_ledger WHERE id = ?",
      params: ["bp-hold"],
    });
    assert.equal(
      ledger.rows[0].value,
      "committed",
      "transaction that occupied the lease still committed exactly once",
    );
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("router unit: in-flight/queue bounds, OVERLOADED, stdin pause/resume backpressure and REQUEST_TIMEOUT", async () => {
  /** @param {ReturnType<typeof createRpcRouter>} router @param {PassThrough} input @param {PassThrough} output */
  const setup = (limits, handlers) => {
    const input = new PassThrough();
    const output = new PassThrough();
    /** @type {any[]} */
    const lines = [];
    const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
    rl.on("line", (line) => lines.push(JSON.parse(line)));
    const router = createRpcRouter({ input, output, handlers, logger: null, limits });
    const waitForCount = async (count, timeoutMs = 4000) => {
      const started = Date.now();
      while (lines.length < count) {
        if (Date.now() - started > timeoutMs)
          throw new Error(
            `timed out waiting for ${count} responses; have ${lines.length}: ${JSON.stringify(lines)}`,
          );
        await sleep(5);
      }
    };
    const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);
    return { input, output, lines, router, waitForCount, send, rl };
  };

  const handlers = {
    slow: async (params) => {
      await sleep(params.ms ?? 0);
      return { i: params.i };
    },
    quick: (params) => ({ i: params.i }),
    never: () => new Promise(() => {}),
  };

  // --- Bounded in-flight (1) and queue (3): one in-flight slow + 3 queued, 5th is OVERLOADED.
  const a = setup(
    {
      maxInflight: 1,
      maxQueue: 3,
      maxQueuedBytes: 1024 * 1024,
      pauseBytes: 1024 * 1024,
      resumeBytes: 512 * 1024,
      timeoutMs: 300,
    },
    handlers,
  );
  try {
    a.send({ id: "s", method: "slow", params: { i: 0, ms: 160 } });
    a.send({ id: "q1", method: "quick", params: { i: 1 } });
    a.send({ id: "q2", method: "quick", params: { i: 2 } });
    a.send({ id: "q3", method: "quick", params: { i: 3 } });
    a.send({ id: "q4", method: "quick", params: { i: 4 } });

    await a.waitForCount(5);
    const overloaded = a.lines.find((msg) => msg.id === "q4");
    assert.ok(
      overloaded && overloaded.ok === false && overloaded.error.code === "OVERLOADED",
      JSON.stringify(a.lines),
    );
    const okIds = a.lines.filter((msg) => msg.ok).map((msg) => msg.id);
    assert.deepEqual([...okIds].sort(), ["q1", "q2", "q3", "s"]);
    assert.ok(
      okIds.indexOf("q1") < okIds.indexOf("q2") && okIds.indexOf("q2") < okIds.indexOf("q3"),
      `queued requests must preserve FIFO: ${okIds.join(",")}`,
    );
    assert.deepEqual(a.router.stats(), {
      inflight: 0,
      activeIds: 0,
      queued: 0,
      queuedBytes: 0,
      paused: false,
      running: 0,
      timedOutPending: 0,
    });

    // --- Unknown method and per-request timeout.
    a.send({ id: "nope", method: "missing.method", params: {} });
    a.send({ id: "hang", method: "never", params: {} });
    await a.waitForCount(7, 4000);
    const unknown = a.lines.find((msg) => msg.id === "nope");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, "METHOD_NOT_FOUND");
    const timedOut = a.lines.find((msg) => msg.id === "hang");
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, "REQUEST_TIMEOUT");
    assert.equal(timedOut.error.details.timeoutMs, 300);
    assert.equal(timedOut.error.details.cancelled, false, "timeout must not claim cancellation");
    assert.match(timedOut.error.message, /NOT cancelled/);
    // A timed-out handler keeps its slot and active id until its promise really settles.
    const hangStats = a.router.stats();
    assert.equal(hangStats.inflight, 1, "timed-out handler must keep its in-flight slot");
    assert.equal(hangStats.activeIds, 1, "timed-out request must keep its active id");
    assert.equal(hangStats.running, 1);
    assert.equal(hangStats.timedOutPending, 1);
  } finally {
    a.router.stop();
    a.rl.close();
  }

  // --- Backpressure: queued bytes above pauseBytes pause the stdin stream; resuming happens after drain.
  const b = setup(
    {
      maxInflight: 1,
      maxQueue: 10,
      maxQueuedBytes: 1024 * 1024,
      pauseBytes: 100,
      resumeBytes: 20,
      timeoutMs: 2000,
    },
    handlers,
  );
  try {
    const pad = "p".repeat(180);
    b.send({ id: "first", method: "slow", params: { i: 1, ms: 180, pad } });
    await sleep(25);
    assert.equal(b.router.stats().inflight, 1);
    assert.equal(b.router.stats().paused, false, "nothing queued yet");

    // Second line (~230 bytes) is queued while the first request is in flight -> queuedBytes >= pauseBytes(100).
    b.send({ id: "second", method: "quick", params: { i: 2, pad } });
    await sleep(25);
    assert.equal(b.router.stats().paused, true, "queueing beyond pauseBytes must pause stdin");
    assert.equal(b.input.isPaused(), true, "underlying stdin stream must be paused");
    const queuedWhilePaused = b.router.stats().queued;
    assert.equal(queuedWhilePaused, 1);

    // This line arrives while paused: readline must not process it until resume.
    b.send({ id: "third", method: "quick", params: { i: 3 } });
    await sleep(40);
    assert.equal(b.router.stats().queued, 1, "no new line may be processed while paused");
    assert.equal(
      b.lines.some((msg) => msg.id === "third"),
      false,
    );

    await b.waitForCount(3, 4000);
    const ids = b.lines.map((msg) => msg.id);
    assert.equal(ids[0], "first");
    assert.deepEqual([...ids].sort(), ["first", "second", "third"]);
    assert.equal(
      b.lines.every((msg) => msg.ok),
      true,
    );
    assert.equal(
      b.router.stats().paused,
      false,
      "router must resume after queue drains below resumeBytes",
    );
    assert.equal(b.input.isPaused(), false, "underlying stdin stream must be resumed");
    assert.equal(b.router.stats().queued, 0);
  } finally {
    b.router.stop();
    b.rl.close();
  }
});
