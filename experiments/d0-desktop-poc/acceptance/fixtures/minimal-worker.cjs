const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

/**
 * Minimal worker used only by the D0 packaging comparison. It proves that a
 * worker thread can own a node:sqlite connection in each packaged runtime.
 */
const dbPath =
  workerData && workerData.dbPath
    ? workerData.dbPath
    : path.join(os.tmpdir(), `d0-accept-worker-${process.pid}-${Date.now()}.db`);
const db = new DatabaseSync(dbPath);
try {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT INTO probe (value) VALUES (?)").run("worker-ok");
  const row = db
    .prepare("SELECT value, sqlite_version() AS sqliteVersion FROM probe LIMIT 1")
    .get();
  const integrity = db.prepare("PRAGMA integrity_check").get();
  parentPort.postMessage({
    ok: true,
    worker: true,
    value: String(row.value),
    sqliteVersion: String(row.sqliteVersion),
    integrity: Object.values(integrity || {})[0],
    node: process.versions.node,
  });
} finally {
  db.close();
  if (!(workerData && workerData.dbPath)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(`${dbPath}${suffix}`, { force: true });
      } catch {
        // best effort cleanup of this test database
      }
    }
  }
}
