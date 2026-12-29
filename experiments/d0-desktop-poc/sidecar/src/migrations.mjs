/**
 * Static, allowlisted D0a SQLite schema migrations.
 * Migrations are applied only by the DB actor in internal mode through the
 * trusted migration runner; service-mode SQL can never execute these.
 */
export const MIGRATIONS = [
  {
    version: 1,
    name: "guides_vertical_slice",
    sql: `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE source_revisions (
  id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL,
  revision_no INTEGER NOT NULL CHECK (revision_no >= 1),
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source_key, revision_no)
);

CREATE TABLE guides (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE guide_versions (
  id TEXT PRIMARY KEY,
  guide_id TEXT NOT NULL REFERENCES guides(id),
  version_no INTEGER NOT NULL CHECK (version_no >= 1),
  status TEXT NOT NULL CHECK (status IN ('draft', 'in_review', 'published', 'needs_review', 'outdated', 'archived')),
  source_revision_id TEXT NOT NULL REFERENCES source_revisions(id),
  change_summary TEXT,
  content_snapshot TEXT NOT NULL CHECK (
    CASE WHEN json_valid(content_snapshot)
      THEN json_type(content_snapshot) = 'object' AND json_type(content_snapshot, '$.items') = 'array'
      ELSE 0
    END
  ),
  content_hash TEXT NOT NULL,
  published_at TEXT,
  published_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (guide_id, version_no),
  CHECK (status <> 'published' OR published_at IS NOT NULL),
  CHECK (published_at IS NULL OR status IN ('published', 'needs_review', 'outdated', 'archived'))
);

CREATE TABLE guide_version_items (
  id TEXT PRIMARY KEY,
  guide_version_id TEXT NOT NULL REFERENCES guide_versions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  item_type TEXT NOT NULL CHECK (item_type IN ('source_revision', 'note')),
  source_revision_id TEXT REFERENCES source_revisions(id),
  note TEXT,
  UNIQUE (guide_version_id, position),
  CHECK (
    (item_type = 'source_revision' AND source_revision_id IS NOT NULL AND note IS NULL)
    OR (item_type = 'note' AND note IS NOT NULL AND length(trim(note)) > 0 AND source_revision_id IS NULL)
  )
);

CREATE TABLE test_commit_probe (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE test_tx_ledger (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- source_revisions: append-only (builtin-only triggers, safe with trusted_schema=OFF)
CREATE TRIGGER source_revisions_no_update
BEFORE UPDATE ON source_revisions
BEGIN
  SELECT RAISE(ABORT, 'constraint:source_revisions_append_only: source revisions are append-only');
END;

CREATE TRIGGER source_revisions_no_delete
BEFORE DELETE ON source_revisions
BEGIN
  SELECT RAISE(ABORT, 'constraint:source_revisions_append_only: source revisions are append-only');
END;

-- guide_versions: insert must be draft without publication metadata
CREATE TRIGGER guide_versions_guard_insert
BEFORE INSERT ON guide_versions
BEGIN
  SELECT CASE
    WHEN NEW.status <> 'draft' THEN RAISE(ABORT, 'constraint:guide_versions_insert_draft: guide versions must be inserted as draft')
    WHEN NEW.published_at IS NOT NULL OR NEW.published_by IS NOT NULL THEN RAISE(ABORT, 'constraint:guide_versions_insert_draft: publication metadata must be empty on insert')
  END;
END;

-- guide_versions: identity/content immutable; publication metadata set once; legal status transitions
CREATE TRIGGER guide_versions_guard_update
BEFORE UPDATE ON guide_versions
BEGIN
  SELECT CASE
    WHEN NEW.id <> OLD.id
      OR NEW.guide_id <> OLD.guide_id
      OR NEW.version_no <> OLD.version_no
      OR NEW.source_revision_id <> OLD.source_revision_id
      OR NEW.content_snapshot IS NOT OLD.content_snapshot
      OR NEW.content_hash IS NOT OLD.content_hash
      OR NEW.created_at IS NOT OLD.created_at
      OR NEW.change_summary IS NOT OLD.change_summary
    THEN RAISE(ABORT, 'constraint:guide_versions_immutable: guide version identity and content are immutable')
  END;
  SELECT CASE
    WHEN (NEW.published_at IS NOT OLD.published_at OR NEW.published_by IS NOT OLD.published_by)
      AND NOT (
        OLD.status = 'in_review'
        AND NEW.status = 'published'
        AND OLD.published_at IS NULL
        AND NEW.published_at IS NOT NULL
      )
    THEN RAISE(ABORT, 'constraint:guide_versions_publish_once: publication metadata may only be set when publishing from in_review')
  END;
  SELECT CASE
    WHEN NOT (
      (OLD.status = 'draft' AND NEW.status IN ('draft', 'in_review'))
      OR (OLD.status = 'in_review' AND NEW.status IN ('in_review', 'published'))
      OR (OLD.status = 'published' AND NEW.status IN ('published', 'needs_review', 'outdated', 'archived'))
      OR (OLD.status = 'needs_review' AND NEW.status IN ('needs_review', 'outdated', 'archived'))
      OR (OLD.status = 'outdated' AND NEW.status IN ('outdated', 'archived'))
      OR (OLD.status = 'archived' AND NEW.status = 'archived')
    )
    THEN RAISE(ABORT, 'constraint:guide_versions_status_transition: invalid guide version status transition')
  END;
END;

CREATE TRIGGER guide_versions_no_delete
BEFORE DELETE ON guide_versions
BEGIN
  SELECT RAISE(ABORT, 'constraint:guide_versions_immutable: guide versions cannot be deleted');
END;

-- guide_version_items: append-only pinned refs
CREATE TRIGGER guide_version_items_no_update
BEFORE UPDATE ON guide_version_items
BEGIN
  SELECT RAISE(ABORT, 'constraint:guide_version_items_append_only: pinned items are append-only');
END;

CREATE TRIGGER guide_version_items_no_delete
BEFORE DELETE ON guide_version_items
BEGIN
  SELECT RAISE(ABORT, 'constraint:guide_version_items_append_only: pinned items are append-only');
END;

-- Seed data: two source revisions are needed on a fresh desktop database.
INSERT INTO source_revisions (id, source_key, revision_no, content_hash, created_at)
VALUES
  ('src-rev-1', 'poc-source', 1, 'sha256:0000000000000000000000000000000000000000000000000000000000000001', '2026-12-29T00:00:00.000Z'),
  ('src-rev-2', 'poc-source', 2, 'sha256:0000000000000000000000000000000000000000000000000000000000000002', '2026-12-29T00:00:00.000Z');
`,
  },
  {
    version: 2,
    name: "app_meta",
    sql: `
CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO app_meta (key, value) VALUES ('schema_version', '2');
`,
  },
];
