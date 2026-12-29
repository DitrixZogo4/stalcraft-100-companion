import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Database } from "node:sqlite";
import { SidecarProcess, makeTempDir } from "./helpers.mjs";
import { MIGRATIONS } from "../src/migrations.mjs";

/**
 * D0b backup / restore tests against the production sidecar entrypoint:
 * storage layout, online backup API, daily/weekly rotation (7 + 4), weekly
 * restore drill through staging, manual export, restore via staging with
 * integrity validation and original-DB preservation, pre-migration backup,
 * backup outside active transactions and the in-app scheduler.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function liveIntegrity(dbPath) {
  const db = new Database(dbPath, { timeout: 2000 });
  try {
    return db
      .prepare("PRAGMA integrity_check")
      .all()
      .map((row) => String(Object.values(row)[0]));
  } finally {
    db.close();
  }
}

async function expectRpcError(sidecar, method, params, code) {
  const response = await sidecar.request(method, params);
  assert.equal(response.ok, false, `expected ${method} to fail`);
  assert.equal(response.error.code, code, `${method}: ${JSON.stringify(response.error)}`);
  return response.error;
}

async function publishGuide(sidecar, slug, title, note) {
  const draft = await sidecar.call("guides.createDraft", {
    slug,
    title,
    items: [{ type: "note", note }],
  });
  await sidecar.call("guides.submit", { slug, versionNo: draft.versionNo });
  const published = await sidecar.call("guides.publish", { slug, versionNo: draft.versionNo });
  assert.equal(published.status, "published");
  return published;
}

function listStagingLeftovers(storageDir) {
  return fs
    .readdirSync(storageDir)
    .concat(
      fs.existsSync(path.join(storageDir, "backups"))
        ? fs.readdirSync(path.join(storageDir, "backups")).map((n) => `backups/${n}`)
        : [],
    )
    .filter((name) => name.includes("restore-staging") || name.includes("verify-staging"));
}

test("storage layout: --storage creates content/media/backups/logs, user.db inside, production health reports paths", async () => {
  const storageDir = makeTempDir("d0b-storage-");
  const sidecar = new SidecarProcess({
    storageDir,
    production: true,
    args: ["--app-version", "0.1.0"],
  });
  try {
    const ready = await sidecar.waitReady();
    assert.equal(ready.storageDir, path.resolve(storageDir));
    assert.equal(ready.dbPath, path.join(path.resolve(storageDir), "user.db"));
    assert.equal(ready.backupsDir, path.join(path.resolve(storageDir), "backups"));
    assert.equal(ready.appVersion, "0.1.0");
    assert.deepEqual(ready.migrations, {
      applied: [1, 2],
      newlyApplied: [1, 2],
      preMigrationBackup: null,
    });
    for (const dir of ["content", "media", "backups", "logs"]) {
      assert.equal(
        fs.statSync(path.join(storageDir, dir)).isDirectory(),
        true,
        `${dir} dir missing`,
      );
    }
    assert.equal(fs.existsSync(path.join(storageDir, "user.db")), true);

    const health = await sidecar.call("health");
    assert.equal(health.status, "ok");
    assert.equal(health.storageDir, path.resolve(storageDir));
    assert.equal(health.dbPath, path.join(path.resolve(storageDir), "user.db"));
    assert.equal(health.appVersion, "0.1.0");
    assert.equal(health.execPath, process.execPath);
    assert.equal(health.node, process.version);
    assert.equal(health.backupsDir, path.join(path.resolve(storageDir), "backups"));
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("backup rotation: daily keeps 7 newest, weekly keeps 4 newest, weekly restore check runs via staging", async () => {
  const storageDir = makeTempDir("d0b-rotation-");
  const sidecar = new SidecarProcess({
    storageDir,
    production: true,
    args: ["--app-version", "0.1.0"],
  });
  try {
    await sidecar.waitReady();
    await publishGuide(sidecar, "rotation-guide", "Rotation guide", "backup rotation");

    const first = await sidecar.call("backups.scheduled", { now: "2026-01-05T10:00:00.000Z" });
    assert.equal(first.daily.created, true);
    assert.equal(first.daily.fileName, "daily-2026-01-05.db");
    assert.equal(first.weekly.created, true);
    assert.equal(first.weekly.fileName, "weekly-2026-W02.db");
    assert.equal(first.restoreCheckDue, true);
    assert.equal(first.restoreCheck.ok, true);
    assert.equal(first.restoreCheck.stagingUsed, true);
    assert.equal(first.restoreCheck.integrity, "ok");
    assert.equal(first.restoreCheck.guidesCount, 1);

    // Same day/week again: skipped, nothing duplicated.
    const second = await sidecar.call("backups.scheduled", { now: "2026-01-05T18:00:00.000Z" });
    assert.equal(second.daily.created, false);
    assert.equal(second.daily.skipped, true);
    assert.equal(second.weekly.created, false);
    assert.equal(second.weekly.skipped, true);
    assert.equal(second.restoreCheckDue, false);

    // 10 consecutive days total: only the newest 7 daily backups remain.
    for (let day = 6; day <= 14; day += 1) {
      const now = `2026-01-${String(day).padStart(2, "0")}T10:00:00.000Z`;
      await sidecar.call("backups.scheduled", { now });
    }
    let listed = await sidecar.call("backups.list", {});
    let daily = listed.backups
      .filter((b) => b.kind === "daily")
      .map((b) => b.fileName)
      .sort();
    assert.deepEqual(daily, [
      "daily-2026-01-08.db",
      "daily-2026-01-09.db",
      "daily-2026-01-10.db",
      "daily-2026-01-11.db",
      "daily-2026-01-12.db",
      "daily-2026-01-13.db",
      "daily-2026-01-14.db",
    ]);
    assert.equal(fs.existsSync(path.join(storageDir, "backups", "daily-2026-01-05.db")), false);
    assert.equal(fs.existsSync(path.join(storageDir, "backups", "daily-2026-01-07.db")), false);
    let weekly = listed.backups
      .filter((b) => b.kind === "weekly")
      .map((b) => b.fileName)
      .sort();
    assert.deepEqual(weekly, ["weekly-2026-W02.db", "weekly-2026-W03.db"]);

    // 5 more weeks: only the newest 4 weekly backups remain.
    for (let week = 1; week <= 5; week += 1) {
      const date = new Date(Date.UTC(2026, 0, 5 + 7 * week, 10, 0, 0));
      await sidecar.call("backups.scheduled", { now: date.toISOString() });
    }
    listed = await sidecar.call("backups.list", {});
    daily = listed.backups
      .filter((b) => b.kind === "daily")
      .map((b) => b.fileName)
      .sort();
    assert.equal(daily.length, 7, "daily rotation must keep exactly 7 files");
    weekly = listed.backups
      .filter((b) => b.kind === "weekly")
      .map((b) => b.fileName)
      .sort();
    assert.deepEqual(weekly, [
      "weekly-2026-W04.db",
      "weekly-2026-W05.db",
      "weekly-2026-W06.db",
      "weekly-2026-W07.db",
    ]);

    const status = await sidecar.call("backups.status", {});
    assert.equal(status.policy.dailyKeep, 7);
    assert.equal(status.policy.weeklyKeep, 4);
    assert.equal(status.lastRestoreCheck.ok, true);
    assert.equal(status.lastRestoreCheck.stagingUsed, true);
    assert.ok(status.lastRestoreCheck.checkedAt);

    // Restore check validates through a staging copy and cleans it up.
    const check = await sidecar.call("backups.verifyLatest", { now: "2026-02-20T10:00:00.000Z" });
    assert.equal(check.ok, true);
    assert.equal(check.stagingUsed, true);
    assert.equal(check.integrity, "ok");
    assert.deepEqual(listStagingLeftovers(storageDir), []);
    assert.equal(liveIntegrity(path.join(storageDir, "user.db")).join(","), "ok");
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("backup/restore end-to-end: online backup, export, restore via staging, data reverted, integrity ok, safety backups kept", async () => {
  const storageDir = makeTempDir("d0b-backup-e2e-");
  const exportDir = makeTempDir("d0b-export-");
  const sidecar = new SidecarProcess({
    storageDir,
    production: true,
    args: ["--app-version", "0.1.0"],
  });
  try {
    await sidecar.waitReady();
    const backupDir = path.join(storageDir, "backups");
    const dbPath = path.join(storageDir, "user.db");

    // 1) Data, then a manual online backup.
    await publishGuide(sidecar, "before-backup", "До резервной копии", "v1 note");
    const manual = await sidecar.call("backups.create", { kind: "manual" });
    assert.equal(manual.created, true);
    assert.equal(manual.integrity, "ok");
    assert.equal(manual.guidesCount, 1);
    assert.match(manual.sha256, /^[0-9a-f]{64}$/);
    assert.ok(manual.bytes > 0);
    assert.equal(fs.existsSync(manual.path), true);
    assert.equal(
      fs.existsSync(`${manual.path}-wal`),
      false,
      "backup must be a single self-contained file",
    );
    assert.equal(fs.existsSync(`${manual.path}-shm`), false);

    // 2) Change data after the backup.
    await publishGuide(sidecar, "after-backup", "После резервной копии", "v2 note");
    assert.equal((await sidecar.call("guides.list", {})).guides.length, 2);

    // 3) Verify + weekly restore drill validate through separate connections/staging.
    const verified = await sidecar.call("backups.verify", { fileName: manual.fileName });
    assert.equal(verified.ok, true);
    assert.equal(verified.integrity, "ok");
    assert.equal(verified.guidesCount, 1);
    assert.equal(verified.versionsCount, 1);
    const drill = await sidecar.call("backups.verifyLatest", {});
    assert.equal(drill.ok, true);
    assert.equal(drill.stagingUsed, true);
    assert.equal(drill.guidesCount, 1);

    // 4) Restore the manual backup via staging: second guide disappears, first remains, DB usable.
    const restored = await sidecar.call("backups.restore", { fileName: manual.fileName });
    assert.equal(restored.restored, true);
    assert.equal(restored.stagingUsed, true);
    assert.equal(restored.validated, true);
    assert.equal(restored.integrity, "ok");
    assert.equal(restored.guidesCount, 1);
    assert.match(restored.safetyBackup.fileName, /^pre-restore-.*\.db$/);
    assert.equal(
      fs.existsSync(path.join(backupDir, restored.safetyBackup.fileName)),
      true,
      "pre-restore safety backup must exist",
    );
    let guides = await sidecar.call("guides.list", {});
    assert.deepEqual(
      guides.guides.map((g) => g.slug),
      ["before-backup"],
    );
    assert.equal(guides.guides[0].title, "До резервной копии");
    assert.equal((await sidecar.call("health")).txActive, false);
    assert.deepEqual(liveIntegrity(dbPath), ["ok"]);
    assert.deepEqual(listStagingLeftovers(storageDir), []);

    // 5) DB is writable after restore.
    await publishGuide(sidecar, "after-restore", "После восстановления", "v3 note");
    guides = await sidecar.call("guides.list", {});
    assert.deepEqual(guides.guides.map((g) => g.slug).sort(), ["after-restore", "before-backup"]);

    // 6) Manual export to an external folder (single validated file) and restore from it.
    const exported = await sidecar.call("backups.export", { targetDir: exportDir });
    assert.equal(exported.integrity, "ok");
    assert.equal(path.dirname(exported.path), path.resolve(exportDir));
    assert.match(exported.fileName, /^StalcraftCompanion-backup-.*\.db$/);
    assert.equal(fs.existsSync(exported.path), true);
    assert.equal(fs.existsSync(`${exported.path}-wal`), false);
    assert.equal(exported.guidesCount, 2);

    await publishGuide(sidecar, "after-export", "После экспорта", "v4 note");
    assert.equal((await sidecar.call("guides.list", {})).guides.length, 3);
    const fromExport = await sidecar.call("backups.restore", { sourcePath: exported.path });
    assert.equal(fromExport.restored, true);
    assert.equal(fromExport.stagingUsed, true);
    assert.equal(fromExport.integrity, "ok");
    guides = await sidecar.call("guides.list", {});
    assert.deepEqual(guides.guides.map((g) => g.slug).sort(), ["after-restore", "before-backup"]);
    assert.deepEqual(liveIntegrity(dbPath), ["ok"]);

    // 7) The safety backup taken before the last restore still contains the "after-export" guide.
    const restoreAgain = await sidecar.call("backups.restore", {
      fileName: fromExport.safetyBackup.fileName,
    });
    assert.equal(restoreAgain.restored, true);
    guides = await sidecar.call("guides.list", {});
    assert.deepEqual(guides.guides.map((g) => g.slug).sort(), [
      "after-export",
      "after-restore",
      "before-backup",
    ]);
    const status = await sidecar.call("backups.status", {});
    assert.equal(status.lastRestoreCheck.ok, true);
    assert.equal(status.policy.dailyKeep, 7);
    assert.ok(status.backupCount >= 3);
    assert.deepEqual(liveIntegrity(dbPath), ["ok"]);
    assert.deepEqual(listStagingLeftovers(storageDir), []);
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
    try {
      fs.rmSync(exportDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test("restore rejects corrupt/invalid backups and keeps the original database intact", async () => {
  const storageDir = makeTempDir("d0b-restore-bad-");
  const sidecar = new SidecarProcess({
    storageDir,
    production: true,
    args: ["--app-version", "0.1.0"],
  });
  try {
    await sidecar.waitReady();
    const backupDir = path.join(storageDir, "backups");
    const dbPath = path.join(storageDir, "user.db");
    await publishGuide(sidecar, "keep-me", "Keep me", "precious data");

    // Corrupt: plain text garbage.
    fs.writeFileSync(path.join(backupDir, "corrupt.db"), "this is not a sqlite database", "utf8");
    // Valid SQLite file but missing the required application tables.
    const empty = new Database(path.join(backupDir, "empty.db"));
    empty.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    empty.close();

    const corruptErr = await expectRpcError(
      sidecar,
      "backups.restore",
      { fileName: "corrupt.db" },
      "RESTORE_VALIDATION_FAILED",
    );
    assert.match(corruptErr.message, /original database kept/i);
    const emptyErr = await expectRpcError(
      sidecar,
      "backups.restore",
      { fileName: "empty.db" },
      "RESTORE_VALIDATION_FAILED",
    );
    assert.match(emptyErr.message, /original database kept/i);

    // Path traversal / bad input / missing backup / active DB itself.
    await expectRpcError(sidecar, "backups.restore", { fileName: "../user.db" }, "INVALID_INPUT");
    await expectRpcError(sidecar, "backups.restore", { fileName: "missing.db" }, "NOT_FOUND");
    await expectRpcError(sidecar, "backups.restore", { sourcePath: dbPath }, "INVALID_INPUT");
    await expectRpcError(sidecar, "backups.restore", {}, "INVALID_INPUT");

    // Original DB untouched and usable; staging files cleaned up.
    const guides = await sidecar.call("guides.list", {});
    assert.deepEqual(
      guides.guides.map((g) => g.slug),
      ["keep-me"],
    );
    assert.deepEqual(liveIntegrity(dbPath), ["ok"]);
    assert.deepEqual(listStagingLeftovers(storageDir), []);
    assert.equal((await sidecar.call("health")).status, "ok");
    await publishGuide(sidecar, "still-writable", "Still writable", "ok");
    assert.equal((await sidecar.call("guides.list", {})).guides.length, 2);
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("existing v1 database gets a pre-migration backup before migration v2 is applied", async () => {
  const storageDir = makeTempDir("d0b-premigrate-");
  fs.mkdirSync(path.join(storageDir, "backups"), { recursive: true });
  const dbPath = path.join(storageDir, "user.db");
  // Build a schema-v1 database by hand (migration 1 + schema_migrations row 1).
  const legacy = new Database(dbPath);
  legacy.exec("PRAGMA journal_mode = WAL");
  legacy.exec(MIGRATIONS[0].sql);
  legacy
    .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
    .run(1, MIGRATIONS[0].name, "2026-01-01T00:00:00.000Z");
  legacy.close();

  const sidecar = new SidecarProcess({
    storageDir,
    production: true,
    args: ["--app-version", "0.1.0"],
  });
  try {
    const ready = await sidecar.waitReady();
    assert.equal(ready.migrations.applied.join(","), "1,2");
    assert.deepEqual(ready.migrations.newlyApplied, [2]);
    assert.ok(ready.migrations.preMigrationBackup, "pre-migration backup info missing");
    const pre = ready.migrations.preMigrationBackup;
    assert.match(pre.fileName, /^pre-migration-.*\.db$/);
    const prePath = path.join(storageDir, "backups", pre.fileName);
    assert.equal(fs.existsSync(prePath), true);
    const backupDb = new Database(prePath, { readOnly: true });
    try {
      assert.deepEqual(
        backupDb
          .prepare("PRAGMA integrity_check")
          .all()
          .map((row) => String(Object.values(row)[0])),
        ["ok"],
      );
      assert.equal(
        Number(backupDb.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v),
        1,
      );
    } finally {
      backupDb.close();
    }

    const list = await sidecar.call("backups.list", {});
    assert.ok(list.backups.some((b) => b.fileName === pre.fileName && b.kind === "pre-migration"));
    const health = await sidecar.call("health");
    assert.equal(health.status, "ok");
    // The migrated database has app_meta (v2).
    await publishGuide(sidecar, "after-migration", "After migration", "ok");
    assert.deepEqual(liveIntegrity(dbPath), ["ok"]);
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("backup never runs inside an active transaction (actor DB_BUSY; DbClient gate queues it until commit)", async () => {
  const storageDir = makeTempDir("d0b-backup-tx-");
  const sidecar = new SidecarProcess({
    storageDir,
    production: false, // test entry also exposes production backups.* methods
    args: ["--app-version", "0.1.0"],
  });
  try {
    await sidecar.waitReady();
    await publishGuide(sidecar, "tx-guide", "Tx guide", "before tx");

    // A) Raw actor lease active (bypasses DbClient gate): actor itself rejects backup with DB_BUSY.
    const begin = await sidecar.call("test.actorCall", { op: "txBegin" });
    const busy = await expectRpcError(sidecar, "backups.create", { kind: "manual" }, "DB_BUSY");
    assert.match(busy.message, /outside an active transaction/i);
    await sidecar.call("test.actorCall", { op: "txRollback", leaseToken: begin.leaseToken });
    const afterRollback = await sidecar.call("backups.create", { kind: "manual" });
    assert.equal(afterRollback.created, true);
    assert.equal(afterRollback.integrity, "ok");

    // B) Service transaction holds the FIFO gate: backup waits and captures the committed row.
    const holdPromise = sidecar.call("test.holdTransaction", { ms: 400, id: "tx-backup-wait" });
    let active = false;
    const waitStarted = Date.now();
    while (Date.now() - waitStarted < 2000) {
      const health = await sidecar.call("health");
      if (health.txActive) {
        active = true;
        break;
      }
      await sleep(10);
    }
    assert.equal(active, true);
    const backupStarted = Date.now();
    const duringTx = await sidecar.call("backups.create", { kind: "manual" });
    const waited = Date.now() - backupStarted;
    await holdPromise;
    assert.equal(duringTx.created, true);
    assert.equal(duringTx.integrity, "ok");
    assert.ok(
      waited >= 200,
      `backup should wait for the transaction to finish (waited ${waited}ms)`,
    );

    const backupDb = new Database(duringTx.path, { readOnly: true });
    try {
      const rows = backupDb
        .prepare("SELECT id, value FROM test_tx_ledger WHERE id = ?")
        .all("tx-backup-wait")
        .map((row) => ({ ...row }));
      assert.deepEqual(rows, [{ id: "tx-backup-wait", value: "committed" }]);
    } finally {
      backupDb.close();
    }
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("in-app scheduler creates daily + weekly backups and the weekly restore check automatically", async () => {
  const storageDir = makeTempDir("d0b-scheduler-");
  const sidecar = new SidecarProcess({
    storageDir,
    production: true,
    args: ["--app-version", "0.1.0"],
    // Initial delay 800ms: the guide is published before the first automatic tick,
    // so the scheduled backup deterministically contains it.
    env: { D0B_BACKUP_INTERVAL_MS: "500", D0B_SCHEDULER_INITIAL_DELAY_MS: "800" },
  });
  try {
    await sidecar.waitReady();
    await publishGuide(sidecar, "scheduler-guide", "Scheduler guide", "auto backup");
    let listed = null;
    let status = null;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      listed = await sidecar.call("backups.list", {});
      const kinds = new Set(listed.backups.map((b) => b.kind));
      status = await sidecar.call("backups.status", {});
      if (
        kinds.has("daily") &&
        kinds.has("weekly") &&
        fs.existsSync(path.join(storageDir, "backups", "restore-check.json")) &&
        status.lastRestoreCheck?.ok === true
      ) {
        break;
      }
      await sleep(100);
    }
    const kinds = new Set(listed.backups.map((b) => b.kind));
    assert.ok(kinds.has("daily"), "scheduler did not create a daily backup");
    assert.ok(kinds.has("weekly"), "scheduler did not create a weekly backup");
    assert.equal(fs.existsSync(path.join(storageDir, "backups", "restore-check.json")), true);
    assert.equal(status.scheduler.running, true);
    assert.ok(status.scheduler.lastTickAt);
    assert.equal(status.lastRestoreCheck.ok, true);
    assert.equal(status.lastRestoreCheck.stagingUsed, true);
    assert.equal(status.lastRestoreCheck.guidesCount, 1);
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});
