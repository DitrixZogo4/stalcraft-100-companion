import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { SidecarProcess, makeTempDir } from "./helpers.mjs";

/**
 * Bypass test 16: invalid DB configuration (unwritable/invalid path, corrupt
 * file) fails clearly before ready: exit code 1, structured startup_failed log
 * on stderr, zero stdout garbage, and no state that poisons a later fresh DB.
 */

function assertCleanStartupFailure(sidecar, label) {
  assert.equal(
    sidecar.exited?.code,
    1,
    `${label}: expected exit code 1, got ${JSON.stringify(sidecar.exited)}`,
  );
  assert.equal(
    sidecar.stdoutLines.length,
    0,
    `${label}: stdout must stay completely empty (no ready line, no garbage)`,
  );
  assert.ok(sidecar.stderrLines.length >= 1, `${label}: expected a structured error on stderr`);
  const records = sidecar.stderrRecords();
  assert.equal(
    records.length,
    sidecar.stderrLines.length,
    `${label}: stderr must be JSONL only (no raw stack trace): ${sidecar.stderr}`,
  );
  const failure = records.find(
    (record) => record.event === "startup_failed" && record.level === "error",
  );
  assert.ok(failure, `${label}: expected startup_failed error record: ${sidecar.stderr}`);
  assert.equal(typeof failure.message, "string");
  assert.ok(failure.message.length > 0, `${label}: startup_failed must carry a message`);
  assert.equal(typeof failure.code, "string");
  assert.equal(
    sidecar.stdoutLines.some((line) => line?.type === "ready"),
    false,
    `${label}: must never signal ready`,
  );
}

test("invalid DB configuration fails clearly before ready; a fresh path afterwards starts with a complete schema", async () => {
  const dir = makeTempDir("d0a-config-");
  try {
    // 1) DB path is an existing directory: cannot be opened as a database file.
    const asDir = path.join(dir, "as-directory");
    mkdirSync(asDir);
    const first = new SidecarProcess({ dbPath: asDir });
    try {
      const exit = await first.waitExit(8000);
      assert.equal(exit.code, 1);
      assertCleanStartupFailure(first, "directory-as-db");
    } finally {
      try {
        first._rl?.close();
      } catch {
        // ignore
      }
    }

    // 2) DB file contains garbage bytes: SQLite reports "file is not a database".
    const corrupt = path.join(dir, "corrupt.sqlite");
    const garbage = "this is not a sqlite database at all -- garbage bytes -- 0123456789";
    writeFileSync(corrupt, garbage, "utf8");
    const second = new SidecarProcess({ dbPath: corrupt });
    try {
      const exit = await second.waitExit(8000);
      assert.equal(exit.code, 1);
      assertCleanStartupFailure(second, "corrupt-db-file");
      assert.equal(
        readFileSync(corrupt, "utf8"),
        garbage,
        "failed startup must not rewrite the corrupt file",
      );
    } finally {
      try {
        second._rl?.close();
      } catch {
        // ignore
      }
    }

    // 3) Parent path is a regular file: directory creation fails before SQLite opens anything.
    const blocker = path.join(dir, "blocker-file");
    writeFileSync(blocker, "file, not a directory", "utf8");
    const third = new SidecarProcess({ dbPath: path.join(blocker, "poc.sqlite") });
    try {
      const exit = await third.waitExit(8000);
      assert.equal(exit.code, 1);
      assertCleanStartupFailure(third, "parent-is-regular-file");
    } finally {
      try {
        third._rl?.close();
      } catch {
        // ignore
      }
    }

    // 4) A fresh valid path still starts cleanly with a full migration, proving the failures were isolated.
    const goodPath = path.join(dir, "good.sqlite");
    const fourth = new SidecarProcess({ dbPath: goodPath });
    try {
      const ready = await fourth.waitReady();
      assert.equal(ready.type, "ready");
      assert.equal(ready.dbPath, goodPath);
      assert.deepEqual(ready.migrations, {
        applied: [1, 2],
        newlyApplied: [1, 2],
        preMigrationBackup: null,
      });
      assert.deepEqual(ready.pragmas, {
        journal_mode: "wal",
        foreign_keys: 1,
        recursive_triggers: 1,
        busy_timeout: 5000,
        synchronous: 2,
        trusted_schema: 0,
      });
      const health = await fourth.call("health");
      assert.equal(health.status, "ok");
      const draft = await fourth.call("guides.createDraft", {
        slug: "fresh-after-config-failures",
        title: "Fresh",
        items: [{ type: "note", note: "ok" }],
      });
      assert.equal(draft.status, "draft");
      const tables = (
        await fourth.call("test.execSql", {
          sql: "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('guides', 'guide_versions', 'guide_version_items', 'source_revisions', 'schema_migrations')",
        })
      ).rows[0].n;
      assert.equal(Number(tables), 5);
      await fourth.close();
      assert.deepEqual(fourth.exited, { code: 0, signal: null });
    } finally {
      await fourth.kill().catch(() => {});
      try {
        fourth._rl?.close();
      } catch {
        // ignore
      }
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // temp dir is disposable
    }
  }
});
