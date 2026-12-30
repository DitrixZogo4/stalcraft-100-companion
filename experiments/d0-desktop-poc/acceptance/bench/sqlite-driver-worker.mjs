import { parentPort, workerData } from "node:worker_threads";
import crypto from "node:crypto";

/**
 * Isolated SQLite driver worker for the D0 acceptance comparison. The exact
 * same schema, seed, PRAGMAs and read/write SQL are executed for both
 * node:sqlite and better-sqlite3 13.x; only the driver binding differs.
 */
const { driver, modulePath, dbPath } = workerData;
const READERS = 24;
const WRITERS = 8;
const READS_PER_READER = 10;
const WRITES_PER_WRITER = 15;
const SEED_GUIDES = 100;
const VERSIONS_PER_GUIDE = 5;
const ITEMS_PER_VERSION = 12;
const EXPECTED_GUIDES = SEED_GUIDES + WRITERS * WRITES_PER_WRITER;
const EXPECTED_VERSIONS = SEED_GUIDES * VERSIONS_PER_GUIDE + WRITERS * WRITES_PER_WRITER;
const EXPECTED_ITEMS =
  SEED_GUIDES * VERSIONS_PER_GUIDE * ITEMS_PER_VERSION +
  WRITERS * WRITES_PER_WRITER * ITEMS_PER_VERSION;

let db;
let sqliteKind;
if (driver === "node:sqlite") {
  const sqlite = await import("node:sqlite");
  db = new sqlite.DatabaseSync(dbPath);
  sqliteKind = "node:sqlite";
} else if (driver === "better-sqlite3") {
  const sqlite = await import("node:module");
  const require = sqlite.createRequire(import.meta.url);
  const Database = require(modulePath);
  db = new Database(dbPath);
  sqliteKind = "better-sqlite3";
} else {
  throw new Error(`unknown driver: ${driver}`);
}

function setPragma(expression) {
  if (driver === "better-sqlite3") db.pragma(expression);
  else db.exec(`PRAGMA ${expression}`);
}

function hashSnapshot(snapshot) {
  return `sha256:${crypto.createHash("sha256").update(snapshot).digest("hex")}`;
}

function makeSnapshot(guideIndex, versionNo) {
  const items = [];
  for (let i = 0; i < ITEMS_PER_VERSION; i += 1) {
    items.push({
      position: i,
      itemType: "note",
      note: `driver-bench guide ${guideIndex} v${versionNo} note ${i}: representative payload`,
    });
  }
  return JSON.stringify({ items });
}

function openAndSeed() {
  setPragma("journal_mode = WAL");
  setPragma("foreign_keys = ON");
  setPragma("recursive_triggers = ON");
  setPragma("busy_timeout = 5000");
  setPragma("synchronous = FULL");
  setPragma("trusted_schema = OFF");
  db.exec(`
    CREATE TABLE guides (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE guide_versions (
      id TEXT PRIMARY KEY,
      guide_id TEXT NOT NULL REFERENCES guides(id),
      version_no INTEGER NOT NULL,
      status TEXT NOT NULL,
      content_snapshot TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (guide_id, version_no)
    );
    CREATE TABLE guide_version_items (
      id TEXT PRIMARY KEY,
      guide_version_id TEXT NOT NULL REFERENCES guide_versions(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      item_type TEXT NOT NULL,
      note TEXT,
      UNIQUE (guide_version_id, position)
    );
  `);
  const insertGuide = db.prepare(
    "INSERT INTO guides (id, slug, title, created_at) VALUES (?, ?, ?, ?)",
  );
  const insertVersion = db.prepare(
    "INSERT INTO guide_versions (id, guide_id, version_no, status, content_snapshot, content_hash, created_at) VALUES (?, ?, ?, 'published', ?, ?, ?)",
  );
  const insertItem = db.prepare(
    "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, note) VALUES (?, ?, ?, 'note', ?)",
  );
  const createdAt = "2026-12-29T00:00:00.000Z";
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let g = 0; g < SEED_GUIDES; g += 1) {
      const guideId = `seed-guide-${g}`;
      insertGuide.run(
        guideId,
        `driver-guide-${String(g).padStart(3, "0")}`,
        `Driver guide ${g}`,
        createdAt,
      );
      for (let v = 1; v <= VERSIONS_PER_GUIDE; v += 1) {
        const versionId = `seed-version-${g}-${v}`;
        const snapshot = makeSnapshot(g, v);
        insertVersion.run(versionId, guideId, v, snapshot, hashSnapshot(snapshot), createdAt);
        const parsed = JSON.parse(snapshot);
        for (const item of parsed.items) {
          insertItem.run(
            `seed-item-${g}-${v}-${item.position}`,
            versionId,
            item.position,
            item.note,
          );
        }
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // original error wins
    }
    throw error;
  }
}

const startupStartedAt = performance.now();
openAndSeed();
const seedMs = performance.now() - startupStartedAt;
const sqliteVersion = String(db.prepare("SELECT sqlite_version() AS v").get().v);

const readStmt = db.prepare(
  "SELECT g.slug, g.title, gv.version_no, gv.content_snapshot FROM guides g JOIN guide_versions gv ON gv.guide_id = g.id WHERE g.slug = ? AND gv.version_no = ?",
);
const insertGuideStmt = db.prepare(
  "INSERT INTO guides (id, slug, title, created_at) VALUES (?, ?, ?, ?)",
);
const insertVersionStmt = db.prepare(
  "INSERT INTO guide_versions (id, guide_id, version_no, status, content_snapshot, content_hash, created_at) VALUES (?, ?, 1, 'published', ?, ?, ?)",
);
const insertItemStmt = db.prepare(
  "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, note) VALUES (?, ?, ?, 'note', ?)",
);

function doRead(index) {
  const guideIndex = index % SEED_GUIDES;
  const versionNo = ((index * 7) % VERSIONS_PER_GUIDE) + 1;
  const slug = `driver-guide-${String(guideIndex).padStart(3, "0")}`;
  const row = readStmt.get(slug, versionNo);
  return { found: Boolean(row), slug: row?.slug ?? null };
}

function doWrite(writer, seq) {
  const guideId = `bench-guide-${writer}-${seq}`;
  const slug = `bench-writer-${writer}-${String(seq).padStart(2, "0")}`;
  const versionId = `bench-version-${writer}-${seq}`;
  const createdAt = "2026-12-29T00:00:00.000Z";
  const snapshot = makeSnapshot(1000 + writer * 100 + seq, 1);
  db.exec("BEGIN IMMEDIATE");
  try {
    insertGuideStmt.run(guideId, slug, `Bench guide ${writer}-${seq}`, createdAt);
    insertVersionStmt.run(versionId, guideId, snapshot, hashSnapshot(snapshot), createdAt);
    for (let i = 0; i < ITEMS_PER_VERSION; i += 1) {
      insertItemStmt.run(
        `bench-item-${writer}-${seq}-${i}`,
        versionId,
        i,
        `driver-bench write ${writer}-${seq} item ${i}`,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // original error wins
    }
    throw error;
  }
  return { slug };
}

function finalize() {
  const count = (sql) => Number(db.prepare(sql).get().n);
  const guides = count("SELECT COUNT(*) AS n FROM guides");
  const versions = count("SELECT COUNT(*) AS n FROM guide_versions");
  const items = count("SELECT COUNT(*) AS n FROM guide_version_items");
  const duplicateSlugs = count(
    "SELECT COUNT(*) AS n FROM (SELECT slug FROM guides GROUP BY slug HAVING COUNT(*) > 1)",
  );
  const duplicateVersions = count(
    "SELECT COUNT(*) AS n FROM (SELECT guide_id, version_no FROM guide_versions GROUP BY guide_id, version_no HAVING COUNT(*) > 1)",
  );
  const expectedWrites = WRITERS * WRITES_PER_WRITER;
  let presentWrites = 0;
  const checkWrite = db.prepare("SELECT COUNT(*) AS n FROM guides WHERE slug = ?");
  for (let writer = 0; writer < WRITERS; writer += 1) {
    for (let seq = 0; seq < WRITES_PER_WRITER; seq += 1) {
      const slug = `bench-writer-${writer}-${String(seq + 1).padStart(2, "0")}`;
      if (Number(checkWrite.get(slug).n) === 1) presentWrites += 1;
    }
  }
  const integrityRows = db
    .prepare("PRAGMA integrity_check")
    .all()
    .map((row) => String(Object.values(row)[0]));
  const integrityOk = integrityRows.length === 1 && integrityRows[0] === "ok";
  const integrity = integrityRows.slice(0, 3).join("; ");
  const result = {
    ok: true,
    counts: {
      guides,
      versions,
      items,
      expectedGuides: EXPECTED_GUIDES,
      expectedVersions: EXPECTED_VERSIONS,
      expectedItems: EXPECTED_ITEMS,
      lostGuides: EXPECTED_GUIDES - guides,
      lostVersions: EXPECTED_VERSIONS - versions,
      lostItems: EXPECTED_ITEMS - items,
      lostWrites: expectedWrites - presentWrites,
      duplicateSlugs,
      duplicateVersions,
      integrity,
      integrityOk,
    },
  };
  db.close();
  return result;
}

parentPort.on("message", (msg) => {
  try {
    if (msg.type === "read") {
      parentPort.postMessage({ id: msg.id, ok: true, result: doRead(msg.index) });
    } else if (msg.type === "write") {
      parentPort.postMessage({
        id: msg.id,
        ok: true,
        result: doWrite(msg.writer, msg.seq),
      });
    } else if (msg.type === "finalize") {
      parentPort.postMessage({ id: msg.id, ok: true, result: finalize() });
      parentPort.close();
    } else {
      throw new Error(`unknown message type: ${msg.type}`);
    }
  } catch (error) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: String(error?.stack ?? error),
    });
  }
});

parentPort.postMessage({
  type: "ready",
  ok: true,
  driver,
  sqliteKind,
  sqliteVersion,
  node: process.versions.node,
  modulesAbi: process.versions.modules ?? null,
  seedMs: Math.round(seedMs * 1000) / 1000,
  seed: {
    guides: SEED_GUIDES,
    versions: SEED_GUIDES * VERSIONS_PER_GUIDE,
    items: SEED_GUIDES * VERSIONS_PER_GUIDE * ITEMS_PER_VERSION,
  },
  workload: {
    readers: READERS,
    writers: WRITERS,
    readsPerReader: READS_PER_READER,
    writesPerWriter: WRITES_PER_WRITER,
  },
});
