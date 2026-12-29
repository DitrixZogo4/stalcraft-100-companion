import test from "node:test";
import assert from "node:assert/strict";
import { analyzeServiceSql, assertServiceSql, tokenizeSql } from "../src/sql-guard.mjs";

/**
 * Bypass test 1/16 (guard unit tests): single-statement service SQL only,
 * with no PRAGMA/ATTACH/DDL/transaction control and no OR REPLACE.
 */

test("guard: allows single read and DML statements and classifies read vs write", () => {
  assert.equal(assertServiceSql("SELECT 1").kind, "read");
  assert.equal(assertServiceSql("  select * from guides where slug = ?;  ").kind, "read");
  assert.equal(assertServiceSql("VALUES (1, 'x')").kind, "read");
  assert.equal(assertServiceSql("INSERT INTO guides(id) VALUES (?)").kind, "write");
  assert.equal(assertServiceSql("UPDATE guides SET title = ? WHERE id = ?").kind, "write");
  assert.equal(assertServiceSql("DELETE FROM test_tx_ledger WHERE id = ?").kind, "write");
  assert.equal(assertServiceSql("WITH x AS (SELECT 1) SELECT * FROM x").kind, "read");
  assert.equal(
    assertServiceSql(
      "WITH x AS (SELECT 1) INSERT INTO test_tx_ledger(id, value, created_at) SELECT 'a', 'b', 'c' FROM x",
    ).kind,
    "write",
  );
  assert.equal(assertServiceSql("  dElEtE FROM test_tx_ledger").kind, "write");
});

test("guard: literals, comments and identifiers do not falsely trigger the guard", () => {
  assert.equal(
    assertServiceSql("SELECT 'DROP TABLE guides; PRAGMA foreign_keys=OFF' AS s").kind,
    "read",
  );
  assert.equal(assertServiceSql("SELECT replace('abc', 'a', 'x') AS r").kind, "read");
  assert.equal(assertServiceSql('SELECT "PRAGMA" FROM (SELECT 1 AS "PRAGMA")').kind, "read");
  assert.equal(
    assertServiceSql("SELECT 1 /* PRAGMA foreign_keys=OFF; ATTACH DATABASE 'x' AS y */").kind,
    "read",
  );
  assert.equal(assertServiceSql("SELECT 1 -- INSERT OR REPLACE\n").kind, "read");
  assert.equal(assertServiceSql("SELECT ':memory:' AS s, 'DROP' AS d").kind, "read");
});

test("guard: rejects multiple statements, including ones hidden behind comments", () => {
  for (const sql of [
    "SELECT 1; DROP TABLE guides",
    "SELECT 1; SELECT 2",
    "SELECT 1 -- harmless comment\n; DELETE FROM guides",
    "SELECT 1; /* comment */ PRAGMA foreign_keys=OFF",
    "INSERT INTO test_tx_ledger(id) VALUES ('a'); DELETE FROM test_tx_ledger",
    "SELECT ';' AS s; SELECT 2",
  ]) {
    assert.throws(
      () => assertServiceSql(sql),
      (error) => error.code === "SQL_GUARD_DENIED" && error.details.reason === "multi_statement",
      `expected multi_statement for: ${sql}`,
    );
  }
});

test("guard: rejects PRAGMA, ATTACH/DETACH, VACUUM, transaction control and DDL", () => {
  const cases = [
    ["PRAGMA foreign_keys = OFF", "PRAGMA"],
    ["pRaGmA trusted_schema=ON", "PRAGMA"],
    ["PRAGMA/**/journal_mode=MEMORY", "PRAGMA"],
    ["PRAGMA user_version = 1", "PRAGMA"],
    ["ATTACH DATABASE 'x.db' AS x", "ATTACH"],
    ["DETACH DATABASE x", "DETACH"],
    ["VACUUM", "VACUUM"],
    ["VACUUM INTO 'copy.db'", "VACUUM"],
    ["BEGIN IMMEDIATE", "BEGIN"],
    ["BEGIN", "BEGIN"],
    ["COMMIT", "COMMIT"],
    ["END TRANSACTION", "END"],
    ["ROLLBACK", "ROLLBACK"],
    ["SAVEPOINT s", "SAVEPOINT"],
    ["RELEASE s", "RELEASE"],
    ["CREATE TABLE x(a)", "CREATE"],
    ["CREATE TEMP TABLE x(a)", "CREATE"],
    ["CREATE INDEX idx ON guides(slug)", "CREATE"],
    ["CREATE VIEW v AS SELECT 1", "CREATE"],
    ["DROP TABLE guides", "DROP"],
    ["ALTER TABLE guides ADD COLUMN x TEXT", "ALTER"],
    ["REINDEX", "REINDEX"],
    ["ANALYZE", "ANALYZE"],
    ["EXPLAIN SELECT 1", "EXPLAIN"],
    ["REPLACE INTO guides(id) VALUES ('x')", "REPLACE"],
  ];
  for (const [sql, keyword] of cases) {
    assert.throws(
      () => assertServiceSql(sql),
      (error) =>
        error.code === "SQL_GUARD_DENIED" &&
        error.details.reason === "forbidden_keyword" &&
        error.details.keyword === keyword,
      `expected forbidden_keyword ${keyword} for: ${sql}`,
    );
  }
});

test("guard: rejects OR REPLACE variants (recursive_triggers bypass)", () => {
  for (const sql of [
    "INSERT OR REPLACE INTO source_revisions(id) VALUES ('src-rev-1')",
    "insert or replace into guides(id, slug, title, created_at) values ('x', 'x', 'x', 'x')",
    "UPDATE OR REPLACE guide_versions SET content_hash = 'x' WHERE id = 'y'",
    "UPDATE OR REPLACE guides SET title = 'x' WHERE id = 'y'",
  ]) {
    assert.throws(
      () => assertServiceSql(sql),
      (error) =>
        error.code === "SQL_GUARD_DENIED" && error.details.reason === "or_replace_forbidden",
      `expected or_replace_forbidden for: ${sql}`,
    );
  }
});

test("guard: rejects empty, comment-only, malformed and non-string inputs", () => {
  for (const sql of ["", "   ", ";", "/* only a comment */", "-- only a comment"]) {
    assert.throws(
      () => assertServiceSql(sql),
      (error) => error.code === "SQL_GUARD_DENIED" && error.details.reason === "empty_sql",
    );
  }
  assert.throws(
    () => assertServiceSql("SELECT 'unterminated"),
    (error) => error.code === "SQL_GUARD_DENIED" && error.details.reason === "unterminated_string",
  );
  assert.throws(
    () => assertServiceSql("SELECT 1 /* unterminated"),
    (error) => error.code === "SQL_GUARD_DENIED" && error.details.reason === "unterminated_comment",
  );
  assert.throws(
    () => assertServiceSql('SELECT "unterminated'),
    (error) =>
      error.code === "SQL_GUARD_DENIED" && error.details.reason === "unterminated_identifier",
  );
  assert.throws(
    () => assertServiceSql(42),
    (error) => error.code === "INVALID_INPUT",
  );
  assert.throws(
    () => assertServiceSql(null),
    (error) => error.code === "INVALID_INPUT",
  );
  assert.throws(
    () => assertServiceSql("(SELECT 1)"),
    (error) => error.code === "SQL_GUARD_DENIED",
  );
});

test("guard: tokenizer handles escaped quotes, params and numbers", () => {
  const tokens = tokenizeSql(
    "SELECT 'it''s', \"col\"\"name\", ?, ?123, :name, @x, $y, 12.5 FROM t WHERE a >= 1",
  );
  const types = tokens.map((token) => token.type);
  assert.equal(types.filter((t) => t === "string").length, 1);
  assert.equal(tokens.find((t) => t.type === "string").value, "it's");
  assert.equal(tokens.filter((t) => t.type === "quoted")[0].value, 'col"name');
  assert.deepEqual(
    tokens.filter((t) => t.type === "param").map((t) => t.value),
    ["?", "?123", ":name", "@x", "$y"],
  );
  assert.equal(tokens.filter((t) => t.type === "number").length, 2);
  const analysis = analyzeServiceSql("SELECT 1");
  assert.equal(analysis.keyword, "SELECT");
});
