import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { SidecarProcess } from "./helpers.mjs";

/**
 * Bypass test 14: heartbeat/health RPC is answered on the main thread while the
 * DB actor worker is blocked, proving DB work cannot freeze health checks.
 */

let sidecar;

before(async () => {
  sidecar = new SidecarProcess();
  await sidecar.waitReady();
});

after(async () => {
  await sidecar.close().catch(() => {});
  sidecar.cleanup();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("health stays responsive while the DB actor is busy; DB-bound RPCs wait for the actor", async () => {
  const baselineStarted = Date.now();
  const baseline = await sidecar.call("health");
  const baselineMs = Date.now() - baselineStarted;
  assert.equal(baseline.status, "ok");
  assert.equal(baseline.ready, true);
  assert.equal(baseline.protocol, 1);
  assert.ok(baselineMs < 500, `baseline health took ${baselineMs}ms`);

  const busyMs = 1500;
  const startedAt = Date.now();
  const busyPromise = sidecar.call("test.busyDb", { ms: busyMs });
  await sleep(150);

  const latencies = [];
  for (let i = 0; i < 4; i += 1) {
    const t0 = Date.now();
    const health = await sidecar.call("health");
    const latency = Date.now() - t0;
    latencies.push(latency);
    assert.equal(health.status, "ok");
    assert.equal(health.ready, true);
    assert.ok(latency < 400, `health latency ${latency}ms during busy actor (sample ${i})`);
  }
  assert.ok(
    Math.max(...latencies) < 400,
    `health latencies during busy actor: ${latencies.join(",")}ms`,
  );

  // A DB-bound RPC issued during the busy window cannot complete until the actor is free.
  const listStarted = Date.now();
  const listPromise = sidecar.call("guides.list", {});
  const busyResult = await busyPromise;
  assert.deepEqual(busyResult, { busyMs });
  const busyElapsed = Date.now() - startedAt;
  assert.ok(
    busyElapsed >= busyMs - 100,
    `busy actor should have blocked its worker for ~${busyMs}ms, got ${busyElapsed}ms`,
  );
  const list = await listPromise;
  const listElapsed = Date.now() - listStarted;
  assert.ok(Array.isArray(list.guides));
  assert.ok(
    listElapsed >= 300,
    `DB-bound list should have waited for the busy actor (waited ${listElapsed}ms)`,
  );

  // Immediately after the busy window, health is still fine and the DB responds.
  const after = await sidecar.call("health");
  assert.equal(after.status, "ok");
  const draft = await sidecar.call("guides.createDraft", {
    slug: "after-busy",
    title: "After busy",
    items: [{ type: "note", note: "ok" }],
  });
  assert.equal(draft.status, "draft");
});
