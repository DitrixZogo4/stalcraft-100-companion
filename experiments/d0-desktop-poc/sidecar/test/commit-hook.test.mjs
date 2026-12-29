import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { SidecarProcess } from "./helpers.mjs";

/**
 * Bypass test 12: a failing commit hook (deferred check) must roll back every
 * write of the transaction, surface a structured error and leave the database
 * usable for subsequent work.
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

async function count(table) {
  const result = await sidecar.call("test.execSql", { sql: `SELECT COUNT(*) AS n FROM ${table}` });
  return Number(result.rows[0].n);
}

test("commit hook failure: structured error, full rollback, no side effects", async () => {
  // Seed one healthy, published guide first so rollback can be compared against real rows.
  const healthy = await sidecar.call("guides.createDraft", {
    slug: "healthy-before-hook",
    title: "Healthy before hook",
    items: [{ type: "note", note: "keep me" }],
  });
  await sidecar.call("guides.submit", { slug: "healthy-before-hook", versionNo: 1 });
  await sidecar.call("guides.publish", { slug: "healthy-before-hook", versionNo: 1 });
  assert.equal(healthy.versionNo, 1);

  const before = {
    guides: await count("guides"),
    guide_versions: await count("guide_versions"),
    guide_version_items: await count("guide_version_items"),
    test_commit_probe: await count("test_commit_probe"),
    test_tx_ledger: await count("test_tx_ledger"),
  };

  const response = await sidecar.request("test.commitHookFailure");
  assert.equal(response.ok, false, `commit hook must fail: ${JSON.stringify(response)}`);
  assert.equal(response.error.code, "CONSTRAINT_VIOLATION");
  assert.equal(response.error.details.constraint, "test_commit_probe_no_fail");
  assert.equal(response.error.details.deferred, true);
  assert.equal(response.error.details.pgCode, "23514");
  assert.match(response.error.message, /FAIL_COMMIT_HOOK/);

  // Every insert from the failed transaction is gone.
  const after = {
    guides: await count("guides"),
    guide_versions: await count("guide_versions"),
    guide_version_items: await count("guide_version_items"),
    test_commit_probe: await count("test_commit_probe"),
    test_tx_ledger: await count("test_tx_ledger"),
  };
  assert.deepEqual(after, before);
  const leftover = await sidecar.call("test.execSql", {
    sql: "SELECT slug FROM guides WHERE slug LIKE 'hook-fail-%'",
  });
  assert.equal(leftover.rows.length, 0, "failed transaction must not leave a guide row behind");
  const probeRows = await sidecar.call("test.execSql", {
    sql: "SELECT value FROM test_commit_probe",
  });
  assert.equal(probeRows.rows.length, 0);
  const orphanVersions = await sidecar.call("test.execSql", {
    sql: "SELECT COUNT(*) AS n FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug = 'healthy-before-hook' AND gv.status = 'published'",
  });
  assert.equal(Number(orphanVersions.rows[0].n), 1, "previously committed data is intact");

  // Rollback freed the actor: the next transaction commits normally.
  const next = await sidecar.call("guides.createDraft", {
    slug: "healthy-after-hook",
    title: "Healthy after hook",
    items: [{ type: "note", note: "still fine" }],
  });
  assert.equal(next.status, "draft");
  await sidecar.call("guides.submit", { slug: "healthy-after-hook", versionNo: 1 });
  const published = await sidecar.call("guides.publish", {
    slug: "healthy-after-hook",
    versionNo: 1,
  });
  assert.equal(published.status, "published");

  const health = await sidecar.call("health");
  assert.equal(health.status, "ok");
  assert.equal(health.txActive, false, "transaction lease must be released after commit failure");
  const integrity = await sidecar.call("test.integrityCheck");
  assert.deepEqual(integrity, { ok: true, result: ["ok"] });
});

test("commit-hook failure via raw actor protocol invalidates the lease token; old token cannot enter the next transaction", async () => {
  const now = new Date().toISOString();
  const begin = await sidecar.call("test.actorCall", { op: "txBegin" });
  const token = begin.leaseToken;
  assert.equal(typeof token, "string");

  await sidecar.call("test.actorCall", {
    op: "execService",
    leaseToken: token,
    sql: "INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)",
    params: ["hook-fail-raw", "must-roll-back", now],
  });
  await sidecar.call("test.actorCall", {
    op: "execService",
    leaseToken: token,
    sql: "INSERT INTO test_commit_probe (id, value) VALUES (?, ?)",
    params: ["hook-probe-raw", "FAIL_COMMIT_HOOK"],
  });

  const commit = await sidecar.request("test.actorCall", { op: "txCommit", leaseToken: token });
  assert.equal(commit.ok, false);
  assert.equal(commit.error.code, "CONSTRAINT_VIOLATION");
  assert.equal(commit.error.details.constraint, "test_commit_probe_no_fail");
  assert.equal(commit.error.details.deferred, true);

  // The failed COMMIT invalidated the lease token inside the actor.
  const staleExec = await sidecar.request("test.actorCall", {
    op: "execService",
    leaseToken: token,
    sql: "SELECT COUNT(*) AS n FROM test_tx_ledger",
  });
  assert.equal(staleExec.ok, false);
  assert.equal(staleExec.error.code, "DB_LEASE_EXPIRED");
  const staleCommit = await sidecar.request("test.actorCall", {
    op: "txCommit",
    leaseToken: token,
  });
  assert.equal(staleCommit.ok, false);
  assert.equal(staleCommit.error.code, "DB_LEASE_EXPIRED");
  const staleRollback = await sidecar.request("test.actorCall", {
    op: "txRollback",
    leaseToken: token,
  });
  assert.equal(staleRollback.ok, false);
  assert.equal(staleRollback.error.code, "DB_LEASE_EXPIRED");

  // Nothing from the failed transaction survived.
  const ledger = await sidecar.call("test.execSql", {
    sql: "SELECT id FROM test_tx_ledger WHERE id = ?",
    params: ["hook-fail-raw"],
  });
  assert.equal(ledger.rows.length, 0);
  const probe = await sidecar.call("test.execSql", {
    sql: "SELECT id FROM test_commit_probe WHERE id = ?",
    params: ["hook-probe-raw"],
  });
  assert.equal(probe.rows.length, 0);

  // The next transaction gets a fresh lease and commits normally; the database stays intact.
  const draft = await sidecar.call("guides.createDraft", {
    slug: "after-raw-hook-failure",
    title: "After raw hook failure",
    items: [{ type: "note", note: "ok" }],
  });
  assert.equal(draft.status, "draft");
  const health = await sidecar.call("health");
  assert.equal(health.txActive, false);
  assert.deepEqual(await sidecar.call("test.integrityCheck"), { ok: true, result: ["ok"] });
});
