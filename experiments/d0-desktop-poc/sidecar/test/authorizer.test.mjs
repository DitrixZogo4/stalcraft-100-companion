import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "node:sqlite";
import { SidecarProcess } from "./helpers.mjs";

/**
 * Bypass tests 3 and 10: the SQLite authorizer (engine layer) plus the JS guard
 * both reject PRAGMA/ATTACH/DETACH/DDL/VACUUM/transaction control from service
 * mode, schemas stay builtin-only under trusted_schema=OFF, and the UDF works
 * only at top level.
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

const AUTHORIZER_DENIED = [
  "PRAGMA foreign_keys = OFF",
  "PRAGMA trusted_schema = ON",
  "PRAGMA journal_mode = MEMORY",
  "PRAGMA recursive_triggers = OFF",
  "PRAGMA busy_timeout = 0",
  "PRAGMA writable_schema = ON",
  "PRAGMA user_version = 7",
  "ATTACH DATABASE ':memory:' AS aux",
  "ATTACH DATABASE 'evil.db' AS evil",
  "DETACH DATABASE main",
  "DROP TABLE guides",
  "DROP TRIGGER source_revisions_no_delete",
  "CREATE TABLE hacked(a)",
  "CREATE TEMP TABLE hacked(a)",
  "CREATE TRIGGER hacked_trg AFTER INSERT ON guides BEGIN SELECT 1; END",
  "ALTER TABLE guides ADD COLUMN hacked TEXT",
  "VACUUM",
  "VACUUM INTO 'copy.db'",
  "REINDEX",
  "ANALYZE",
  "BEGIN IMMEDIATE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT s",
  "RELEASE s",
];

test("guard layer rejects dangerous SQL before it reaches SQLite (test.execSql)", async () => {
  const cases = [
    ["PRAGMA foreign_keys = OFF", "PRAGMA"],
    ["ATTACH DATABASE ':memory:' AS aux", "ATTACH"],
    ["VACUUM", "VACUUM"],
    ["DROP TABLE guides", "DROP"],
    ["BEGIN IMMEDIATE", "BEGIN"],
    ["INSERT OR REPLACE INTO source_revisions (id) VALUES ('src-rev-1')", undefined],
  ];
  for (const [sql, keyword] of cases) {
    const response = await sidecar.request("test.execSql", { sql });
    assert.equal(response.ok, false, `expected guard rejection for ${sql}`);
    assert.equal(response.error.code, "SQL_GUARD_DENIED", JSON.stringify(response.error));
    if (keyword) assert.equal(response.error.details.keyword, keyword);
  }
});

test("authorizer layer rejects PRAGMA/ATTACH/DETACH/DDL/VACUUM/transaction control even when the JS guard is bypassed", async () => {
  for (const sql of AUTHORIZER_DENIED) {
    const response = await sidecar.request("test.probeAuthorizer", { sql });
    assert.equal(response.ok, false, `expected authorizer denial for: ${sql}`);
    assert.equal(response.error.code, "SQL_FORBIDDEN", `${sql}: ${JSON.stringify(response.error)}`);
    assert.equal(
      response.error.details.sqliteCode,
      23,
      `${sql}: ${JSON.stringify(response.error)}`,
    );
    assert.equal(
      response.error.details.sqliteErrstr,
      "authorization denied",
      `${sql}: ${JSON.stringify(response.error)}`,
    );
  }

  // load_extension is rejected even when the JS guard is bypassed (node:sqlite allowExtension:false + authorizer deny-list).
  const extensionAttempt = await sidecar.request("test.probeAuthorizer", {
    sql: "SELECT load_extension('evil')",
  });
  assert.equal(extensionAttempt.ok, false, JSON.stringify(extensionAttempt));
  assert.match(extensionAttempt.error.message, /load_extension|not authorized/i);

  // Plain read and top-level casefold UDF are still allowed through the authorizer.
  assert.deepEqual(await sidecar.call("test.probeAuthorizer", { sql: "SELECT 1" }), {
    executed: true,
  });
  assert.deepEqual(await sidecar.call("test.probeAuthorizer", { sql: "SELECT casefold('КЛЮЧ')" }), {
    executed: true,
  });
});

test("authorizer rejections leave the connection pragmas and schema untouched", async () => {
  const pragmas = await sidecar.call("test.pragmas");
  assert.deepEqual(pragmas.pragmas, {
    journal_mode: "wal",
    foreign_keys: 1,
    recursive_triggers: 1,
    busy_timeout: 5000,
    synchronous: 2,
    trusted_schema: 0,
  });

  const tables = (
    await sidecar.call("test.execSql", {
      sql: "SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    })
  ).rows.map((r) => r.name);
  assert.deepEqual(tables, [
    "app_meta",
    "guide_version_items",
    "guide_version_items_no_delete",
    "guide_version_items_no_update",
    "guide_versions",
    "guide_versions_guard_insert",
    "guide_versions_guard_update",
    "guide_versions_no_delete",
    "guides",
    "schema_migrations",
    "source_revisions",
    "source_revisions_no_delete",
    "source_revisions_no_update",
    "test_commit_probe",
    "test_tx_ledger",
  ]);

  // The database is still usable after all rejected probes.
  const draft = await sidecar.call("guides.createDraft", {
    slug: "after-authorizer-probes",
    title: "After probes",
    items: [{ type: "note", note: "still works" }],
  });
  assert.equal(draft.status, "draft");
});

test("trusted_schema=OFF: builtin-only triggers work while UDFs embedded in schema objects fail", () => {
  const db = new Database(":memory:");
  try {
    db.function("casefold", { deterministic: true }, (value) =>
      value === null ? null : String(value).toLowerCase(),
    );
    db.exec("PRAGMA trusted_schema = OFF");

    // Builtin-only schema objects (json_valid/json_extract) keep working with trusted_schema=OFF.
    db.exec(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT CHECK (json_valid(s)));
      CREATE TRIGGER t_no_bad BEFORE INSERT ON t
      BEGIN
        SELECT CASE WHEN json_extract(NEW.s, '$.bad') = '1' THEN RAISE(ABORT, 'constraint:t_no_bad: bad payload') END;
      END;
    `);
    db.prepare("INSERT INTO t (id, s) VALUES (?, ?)").run(1, '{"bad":"0"}');
    assert.throws(
      () => db.prepare("INSERT INTO t (id, s) VALUES (?, ?)").run(2, '{"bad":"1"}'),
      (error) =>
        error.code === "ERR_SQLITE_ERROR" &&
        error.errcode === 1811 &&
        /constraint:t_no_bad: bad payload/.test(error.message),
    );

    // A UDF referenced from a CHECK constraint is rejected outright while trusted_schema=OFF
    // ("unsafe use of casefold()"), which is why every trigger/schema object here is builtin-only
    // and casefold is used only at top level of service queries.
    assert.throws(
      () => db.exec("CREATE TABLE u (s TEXT CHECK (casefold(s) <> ''))"),
      (error) =>
        error.code === "ERR_SQLITE_ERROR" && /^unsafe use of casefold\(\)/.test(error.message),
    );
  } finally {
    db.close();
  }
});
