import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { SidecarProcess } from "./helpers.mjs";
import { computeContentHash, CONTENT_HASH_PATTERN } from "../src/content-hash.mjs";

/**
 * Bypass tests 2, 3, 4, 13 (+ vertical slice, state machine, FK/CHECK/UNIQUE
 * coverage): engine-level invariants are enforced through RPC even when the
 * guides service validation is bypassed via raw service-mode SQL.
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

async function expectRpcError(method, params, expected) {
  const response = await sidecar.request(method, params);
  assert.equal(response.ok, false, `expected ${method} to fail, got ${JSON.stringify(response)}`);
  assert.equal(response.error.code, expected.code, `${method}: ${JSON.stringify(response.error)}`);
  if (expected.constraint !== undefined)
    assert.equal(
      response.error.details?.constraint,
      expected.constraint,
      JSON.stringify(response.error),
    );
  if (expected.pgCode !== undefined)
    assert.equal(response.error.details?.pgCode, expected.pgCode, JSON.stringify(response.error));
  if (expected.reason !== undefined)
    assert.equal(response.error.details?.reason, expected.reason, JSON.stringify(response.error));
  return response.error;
}

async function execSql(sql, params = []) {
  return sidecar.call("test.execSql", { sql, params });
}

async function rows(sql, params = []) {
  return (await execSql(sql, params)).rows;
}

/** Sends one raw op straight to the DB actor protocol through the test-only RPC. */
async function actorCall(op, payload = {}) {
  return sidecar.call("test.actorCall", { op, ...payload });
}

function itemsFixture() {
  return [
    { type: "note", note: "Подземный кладезь находится за третьей аркой." },
    { type: "source_revision", sourceRevisionId: "src-rev-1" },
  ];
}

test("vertical slice: draft -> submit -> publish, versioning, search via casefold UDF", async () => {
  const draft = await sidecar.call("guides.createDraft", {
    slug: "key-storage",
    title: "Ключ хранилища",
    items: itemsFixture(),
  });
  assert.equal(draft.versionNo, 1);
  assert.equal(draft.status, "draft");
  assert.match(draft.contentHash, CONTENT_HASH_PATTERN);
  const storedDraft = (
    await rows("SELECT content_snapshot, content_hash FROM guide_versions WHERE id = ?", [
      draft.versionId,
    ])
  )[0];
  assert.equal(storedDraft.content_hash, draft.contentHash);
  assert.equal(
    draft.contentHash,
    computeContentHash(String(storedDraft.content_snapshot)),
    "guides service must store SHA-256 of the exact snapshot UTF-8 string",
  );

  // Drafts exist as guides but are not visible as published versions.
  let list = await sidecar.call("guides.list", { query: "КЛЮЧ" });
  let entry = list.guides.find((g) => g.slug === "key-storage");
  assert.ok(entry, "draft guide should be listed");
  assert.equal(entry.latestPublishedVersionNo, null);
  assert.equal(entry.latestVersionStatus, null);

  // Publishing a draft directly is rejected by the service state check.
  await expectRpcError(
    "guides.publish",
    { slug: "key-storage", versionNo: 1 },
    { code: "STATE_CONFLICT" },
  );

  const submitted = await sidecar.call("guides.submit", { slug: "key-storage", versionNo: 1 });
  assert.equal(submitted.status, "in_review");
  // Double submit rejected.
  await expectRpcError(
    "guides.submit",
    { slug: "key-storage", versionNo: 1 },
    { code: "STATE_CONFLICT" },
  );

  const published = await sidecar.call("guides.publish", {
    slug: "key-storage",
    versionNo: 1,
    publishedBy: "owner",
  });
  assert.equal(published.status, "published");
  assert.equal(published.publishedBy, "owner");

  // Cyrillic case-insensitive search works through the top-level casefold UDF
  // while trusted_schema=OFF is active (UDF is never referenced from schema objects).
  list = await sidecar.call("guides.list", { query: "КЛЮЧ" });
  entry = list.guides.find((g) => g.slug === "key-storage");
  assert.equal(entry.latestPublishedVersionNo, 1);
  assert.equal(entry.latestVersionStatus, "published");
  assert.ok(entry.latestPublishedAt);

  // Search also matches published snapshot text (uppercase query, lowercase content).
  list = await sidecar.call("guides.list", { query: "КЛАДЕЗЬ" });
  assert.deepEqual(
    list.guides.map((g) => g.slug),
    ["key-storage"],
  );
  list = await sidecar.call("guides.list", { query: "нет-такого-текста" });
  assert.equal(list.guides.length, 0);

  // Second version for the same guide; publishing it marks v1 outdated.
  const draft2 = await sidecar.call("guides.createDraft", {
    slug: "key-storage",
    title: "ignored for existing guide",
    items: [{ type: "note", note: "Вторая версия" }],
    changeSummary: "refresh",
  });
  assert.equal(draft2.versionNo, 2);
  assert.equal(draft2.title, "Ключ хранилища");
  await sidecar.call("guides.submit", { slug: "key-storage", versionNo: 2 });
  const published2 = await sidecar.call("guides.publish", { slug: "key-storage", versionNo: 2 });
  assert.equal(published2.status, "published");

  const versions = await rows(
    "SELECT version_no, status, published_at FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug = ? ORDER BY version_no",
    ["key-storage"],
  );
  assert.deepEqual(
    versions.map((v) => [Number(v.version_no), v.status]),
    [
      [1, "outdated"],
      [2, "published"],
    ],
  );
  assert.ok(versions[0].published_at, "outdated historical version keeps published_at");

  list = await sidecar.call("guides.list", { query: "кладезь" });
  assert.equal(list.guides.length, 0, "old snapshot is no longer the latest published snapshot");
  list = await sidecar.call("guides.list", { query: "версия" });
  entry = list.guides.find((g) => g.slug === "key-storage");
  assert.equal(entry.latestPublishedVersionNo, 2);
  assert.equal(
    entry.versionCount,
    2,
    "published/outdated historical versions are counted; drafts are not",
  );

  // Republishing an outdated version via service is rejected.
  await expectRpcError(
    "guides.publish",
    { slug: "key-storage", versionNo: 1 },
    { code: "STATE_CONFLICT" },
  );
});

test("service input validation errors are structured INVALID_INPUT / NOT_FOUND", async () => {
  await expectRpcError(
    "guides.createDraft",
    { slug: "Bad Slug!", title: "x", items: itemsFixture() },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.createDraft",
    { slug: "valid-slug", title: "  ", items: itemsFixture() },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.createDraft",
    { slug: "valid-slug", title: "x", items: [] },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.createDraft",
    { slug: "valid-slug", title: "x", items: [{ type: "link", url: "https://example.invalid" }] },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.createDraft",
    { slug: "valid-slug", title: "x", items: [{ type: "note", note: "   " }] },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.createDraft",
    {
      slug: "valid-slug",
      title: "x",
      items: [{ type: "note", note: "n", sourceRevisionId: "src-rev-1" }],
    },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.createDraft",
    {
      slug: "valid-slug",
      title: "x",
      items: [{ type: "source_revision", sourceRevisionId: "missing-rev" }],
    },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.createDraft",
    {
      slug: "valid-slug",
      title: "x",
      items: [{ type: "source_revision", sourceRevisionId: "src-rev-1" }],
      sourceRevisionId: "missing-rev",
    },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.submit",
    { slug: "no-such-guide", versionNo: 1 },
    { code: "NOT_FOUND" },
  );
  await expectRpcError(
    "guides.publish",
    { slug: "no-such-guide", versionNo: 1 },
    { code: "NOT_FOUND" },
  );
  await expectRpcError(
    "guides.submit",
    { slug: "valid-slug", versionNo: "1" },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError(
    "guides.submit",
    { slug: "valid-slug", versionNo: 0 },
    { code: "INVALID_INPUT" },
  );
  await expectRpcError("guides.list", { limit: 0 }, { code: "INVALID_INPUT" });
  await expectRpcError("guides.list", { limit: 1000 }, { code: "INVALID_INPUT" });
  const created = await sidecar.call("guides.createDraft", {
    slug: "valid-slug",
    title: "Valid slug guide",
    items: [{ type: "note", note: "ok" }],
  });
  assert.equal(created.status, "draft");
});

test("source_revisions is append-only: UPDATE/DELETE rejected by triggers, OR REPLACE blocked by guard + recursive_triggers", async () => {
  const before = await rows(
    "SELECT id, revision_no, content_hash FROM source_revisions WHERE id = 'src-rev-1'",
  );
  assert.equal(before.length, 1);

  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE source_revisions SET content_hash = 'changed' WHERE id = 'src-rev-1'" },
    { code: "CONSTRAINT_VIOLATION", constraint: "source_revisions_append_only", pgCode: "23514" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: "DELETE FROM source_revisions WHERE id = 'src-rev-1'" },
    { code: "CONSTRAINT_VIOLATION", constraint: "source_revisions_append_only" },
  );

  // Service guard blocks OR REPLACE before it reaches SQLite...
  await expectRpcError(
    "test.execSql",
    {
      sql: "INSERT OR REPLACE INTO source_revisions (id, source_key, revision_no, content_hash, created_at) VALUES ('src-rev-1', 'poc-source', 99, 'changed', '2026-12-29T00:00:00.000Z')",
    },
    { code: "SQL_GUARD_DENIED", reason: "or_replace_forbidden" },
  );

  // ...and even with the guard bypassed, recursive_triggers=ON makes
  // INSERT OR REPLACE fire the BEFORE DELETE trigger and abort.
  await expectRpcError(
    "test.probeAuthorizer",
    {
      sql: "INSERT OR REPLACE INTO source_revisions (id, source_key, revision_no, content_hash, created_at) VALUES ('src-rev-1', 'poc-source', 99, 'changed', '2026-12-29T00:00:00.000Z')",
    },
    { code: "CONSTRAINT_VIOLATION", constraint: "source_revisions_append_only" },
  );
  await expectRpcError(
    "test.probeAuthorizer",
    { sql: "UPDATE OR REPLACE source_revisions SET revision_no = 99 WHERE id = 'src-rev-1'" },
    { code: "CONSTRAINT_VIOLATION", constraint: "source_revisions_append_only" },
  );

  const after = await rows(
    "SELECT id, revision_no, content_hash FROM source_revisions WHERE id = 'src-rev-1'",
  );
  assert.deepEqual(after, before, "source revision 1 must be untouched after all bypass attempts");
  const pragmas = await sidecar.call("test.pragmas");
  assert.equal(pragmas.pragmas.recursive_triggers, 1);
});

test("guide_versions insert guard: must be inserted as draft without publication metadata", async () => {
  const draft = await sidecar.call("guides.createDraft", {
    slug: "insert-guard",
    title: "Insert guard",
    items: [{ type: "note", note: "seed" }],
  });
  const guideId = draft.guideId;
  const snapshot = JSON.stringify({ items: [] });
  const snapshotHash = computeContentHash(snapshot);
  assert.match(snapshotHash, CONTENT_HASH_PATTERN);
  const insertSql =
    "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)";

  for (const status of ["in_review", "published", "needs_review", "outdated", "archived"]) {
    await expectRpcError(
      "test.execSql",
      {
        sql: insertSql,
        params: [
          `bad-${status}`,
          guideId,
          10,
          status,
          "src-rev-1",
          snapshot,
          snapshotHash,
          status === "published" ? "2026-12-29T00:00:00.000Z" : null,
          null,
          "2026-12-29T00:00:00.000Z",
        ],
      },
      { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_insert_draft" },
    );
  }
  // Draft with publication metadata is also rejected.
  await expectRpcError(
    "test.execSql",
    {
      sql: insertSql,
      params: [
        "bad-meta",
        guideId,
        11,
        "draft",
        "src-rev-1",
        snapshot,
        snapshotHash,
        "2026-12-29T00:00:00.000Z",
        "owner",
        "2026-12-29T00:00:00.000Z",
      ],
    },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_insert_draft" },
  );
  // Unknown source revision is rejected by the FK.
  await expectRpcError(
    "test.execSql",
    {
      sql: insertSql,
      params: [
        "bad-fk",
        guideId,
        12,
        "draft",
        "no-such-revision",
        snapshot,
        snapshotHash,
        null,
        null,
        "2026-12-29T00:00:00.000Z",
      ],
    },
    { code: "CONSTRAINT_FOREIGN_KEY", pgCode: "23503" },
  );
  // Invalid snapshot JSON is rejected by the CHECK constraint.
  await expectRpcError(
    "test.execSql",
    {
      sql: insertSql,
      params: [
        "bad-json",
        guideId,
        13,
        "draft",
        "src-rev-1",
        "{not json",
        computeContentHash("{not json"),
        null,
        null,
        "2026-12-29T00:00:00.000Z",
      ],
    },
    { code: "CONSTRAINT_VIOLATION", pgCode: "23514" },
  );
  // A valid draft insert (real SHA-256 digest) is accepted.
  const ok = await execSql(insertSql, [
    "direct-draft",
    guideId,
    14,
    "draft",
    "src-rev-1",
    snapshot,
    snapshotHash,
    null,
    null,
    "2026-12-29T00:00:00.000Z",
  ]);
  assert.equal(ok.changes, 1);
});

test("guide_versions content is immutable and versions cannot be deleted", async () => {
  const draft = await sidecar.call("guides.createDraft", {
    slug: "immutability",
    title: "Immutability",
    items: [{ type: "note", note: "original" }],
  });
  const versionId = draft.versionId;

  for (const sql of [
    "UPDATE guide_versions SET content_snapshot = '{\"items\":[]}' WHERE id = ?",
    "UPDATE guide_versions SET content_hash = 'sha256:changed' WHERE id = ?",
    "UPDATE guide_versions SET source_revision_id = 'src-rev-2' WHERE id = ?",
    "UPDATE guide_versions SET version_no = 77 WHERE id = ?",
    "UPDATE guide_versions SET change_summary = 'changed' WHERE id = ?",
    "UPDATE guide_versions SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
    "UPDATE guide_versions SET guide_id = 'other-guide' WHERE id = ?",
    "UPDATE guide_versions SET id = 'other-id' WHERE id = ?",
  ]) {
    await expectRpcError(
      "test.execSql",
      { sql, params: [versionId] },
      { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_immutable" },
    );
  }
  await expectRpcError(
    "test.execSql",
    { sql: "DELETE FROM guide_versions WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_immutable" },
  );
  // ON DELETE CASCADE on guide_version_items cannot be abused to delete pinned items.
  await expectRpcError(
    "test.execSql",
    { sql: "DELETE FROM guide_version_items WHERE guide_version_id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_version_items_append_only" },
  );

  const remaining = await rows("SELECT id, status, content_hash FROM guide_versions WHERE id = ?", [
    versionId,
  ]);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].status, "draft");
  assert.equal(remaining[0].content_hash, draft.contentHash);
});

test("guide_versions status machine: invalid transitions and premature publication metadata are rejected", async () => {
  const draft = await sidecar.call("guides.createDraft", {
    slug: "state-machine",
    title: "State machine",
    items: [{ type: "note", note: "v1" }],
  });
  const { versionId } = draft;

  // A new version can only start as draft, so exercise every reachable edge from there.
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'published' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'archived' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'outdated' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  // Setting publication metadata while still a draft is rejected even if status stays draft.
  await expectRpcError(
    "test.execSql",
    {
      sql: "UPDATE guide_versions SET published_at = '2026-12-29T00:00:00.000Z' WHERE id = ?",
      params: [versionId],
    },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_publish_once" },
  );

  // draft -> in_review via direct SQL is allowed by the trigger and passes the deferred check (1 snapshot item, 1 pinned row).
  await execSql("UPDATE guide_versions SET status = 'in_review' WHERE id = ?", [versionId]);
  assert.equal(
    (await rows("SELECT status FROM guide_versions WHERE id = ?", [versionId]))[0].status,
    "in_review",
  );

  // in_review -> draft is illegal.
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'draft' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  // in_review -> published without publication metadata is rejected (CHECK status <> 'published' OR published_at IS NOT NULL / publish_once trigger).
  const prematurePublish = await sidecar.request("test.execSql", {
    sql: "UPDATE guide_versions SET status = 'published' WHERE id = ?",
    params: [versionId],
  });
  assert.equal(
    prematurePublish.ok,
    false,
    `premature publish must fail: ${JSON.stringify(prematurePublish)}`,
  );
  assert.equal(prematurePublish.error.code, "CONSTRAINT_VIOLATION");
  assert.equal(prematurePublish.error.details.pgCode, "23514");
  // in_review -> needs_review/archived/outdated illegal.
  for (const status of ["needs_review", "archived", "outdated"]) {
    await expectRpcError(
      "test.execSql",
      { sql: "UPDATE guide_versions SET status = ? WHERE id = ?", params: [status, versionId] },
      { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
    );
  }
  // Partial publication metadata (only one of published_at/published_by) → publish triggers pass transition but CHECK fails.
  // Published transition with metadata works via the service publish.
  const published = await sidecar.call("guides.publish", { slug: "state-machine", versionNo: 1 });
  assert.equal(published.status, "published");

  // published -> archived / needs_review / outdated are legal; draft/in_review are not.
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'draft' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'in_review' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  // Publication metadata cannot be changed after publishing (publish_once).
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET published_by = 'other' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_publish_once" },
  );
  await expectRpcError(
    "test.execSql",
    {
      sql: "UPDATE guide_versions SET published_at = '2030-01-01T00:00:00.000Z' WHERE id = ?",
      params: [versionId],
    },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_publish_once" },
  );
  await execSql("UPDATE guide_versions SET status = 'needs_review' WHERE id = ?", [versionId]);
  assert.equal(
    (await rows("SELECT status, published_at FROM guide_versions WHERE id = ?", [versionId]))[0]
      .status,
    "needs_review",
  );
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'published' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  await execSql("UPDATE guide_versions SET status = 'archived' WHERE id = ?", [versionId]);
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'needs_review' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_versions SET status = 'draft' WHERE id = ?", params: [versionId] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_versions_status_transition" },
  );
  // archived and needs_review guides keep published_at and can still become outdated via the publish path.
  const preserved = await rows("SELECT status, published_at FROM guide_versions WHERE id = ?", [
    versionId,
  ]);
  assert.equal(preserved[0].status, "archived");
  assert.ok(preserved[0].published_at);
});

test("guide_version_items: append-only, CHECK and UNIQUE constraints", async () => {
  const draft = await sidecar.call("guides.createDraft", {
    slug: "pinned-items",
    title: "Pinned items",
    items: itemsFixture(),
  });
  const { versionId } = draft;
  const pinned = await rows(
    "SELECT id, position, item_type, source_revision_id, note FROM guide_version_items WHERE guide_version_id = ? ORDER BY position",
    [versionId],
  );
  assert.equal(pinned.length, 2);

  // UPDATE/DELETE rejected by append-only triggers.
  await expectRpcError(
    "test.execSql",
    {
      sql: "UPDATE guide_version_items SET note = 'tampered' WHERE id = ?",
      params: [pinned[0].id],
    },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_version_items_append_only" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: "UPDATE guide_version_items SET position = 5 WHERE id = ?", params: [pinned[0].id] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_version_items_append_only" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: "DELETE FROM guide_version_items WHERE id = ?", params: [pinned[0].id] },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_version_items_append_only" },
  );

  const insertItemSql =
    "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, ?, ?, ?, ?)";
  // CHECK: unknown item type
  await expectRpcError(
    "test.execSql",
    { sql: insertItemSql, params: ["item-bad-type", versionId, 10, "link", "src-rev-1", null] },
    { code: "CONSTRAINT_VIOLATION", pgCode: "23514" },
  );
  // CHECK: note with source_revision_id, source_revision with note, blank note, source_revision without revision
  await expectRpcError(
    "test.execSql",
    { sql: insertItemSql, params: ["item-bad-1", versionId, 11, "note", "src-rev-1", "text"] },
    { code: "CONSTRAINT_VIOLATION", pgCode: "23514" },
  );
  await expectRpcError(
    "test.execSql",
    {
      sql: insertItemSql,
      params: ["item-bad-2", versionId, 12, "source_revision", "src-rev-1", "text"],
    },
    { code: "CONSTRAINT_VIOLATION", pgCode: "23514" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: insertItemSql, params: ["item-bad-3", versionId, 13, "note", null, "   "] },
    { code: "CONSTRAINT_VIOLATION", pgCode: "23514" },
  );
  await expectRpcError(
    "test.execSql",
    { sql: insertItemSql, params: ["item-bad-4", versionId, 14, "source_revision", null, null] },
    { code: "CONSTRAINT_VIOLATION", pgCode: "23514" },
  );
  // FK: unknown source revision
  await expectRpcError(
    "test.execSql",
    {
      sql: insertItemSql,
      params: ["item-bad-fk", versionId, 15, "source_revision", "missing-rev", null],
    },
    { code: "CONSTRAINT_FOREIGN_KEY", pgCode: "23503" },
  );
  // UNIQUE (guide_version_id, position)
  await expectRpcError(
    "test.execSql",
    {
      sql: insertItemSql,
      params: ["item-dup-pos", versionId, 0, "note", null, "duplicate position"],
    },
    { code: "CONSTRAINT_UNIQUE", pgCode: "23505" },
  );

  // Appending a new pinned row to a draft is allowed by triggers...
  await execSql(insertItemSql, ["item-appended", versionId, 2, "note", null, "appended"]);
  // ...but now the draft (snapshot 2 items, pinned 3 rows) cannot leave draft:
  // submit's deferred check fails at COMMIT and the whole transaction rolls back.
  await expectRpcError(
    "guides.submit",
    { slug: "pinned-items", versionNo: 1 },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_version_snapshot_items_match_trg" },
  );
  const state = await rows("SELECT status FROM guide_versions WHERE id = ?", [versionId]);
  assert.equal(state[0].status, "draft", "failed submit must roll back to draft");
  assert.equal(
    (
      await rows("SELECT COUNT(*) AS n FROM guide_version_items WHERE guide_version_id = ?", [
        versionId,
      ])
    )[0].n,
    3,
  );
});

test("deferred snapshot/pinned-items check rejects mismatch introduced by direct SQL", async () => {
  // Case A: snapshot has an item, guide_version_items has no pinned rows.
  const guideId = "guide-mismatch-count";
  const now = "2026-12-29T00:00:00.000Z";
  const snapshot = JSON.stringify({ items: [{ position: 0, itemType: "note", note: "ghost" }] });
  await execSql(
    "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
    [guideId, "mismatch-count", "Mismatch count", now],
  );
  await execSql(
    "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, 1, 'draft', 'src-rev-1', NULL, ?, ?, NULL, NULL, ?)",
    ["version-mismatch-count", guideId, snapshot, computeContentHash(snapshot), now],
  );
  await expectRpcError(
    "test.execSql",
    {
      sql: "UPDATE guide_versions SET status = 'in_review' WHERE id = ?",
      params: ["version-mismatch-count"],
    },
    {
      code: "CONSTRAINT_VIOLATION",
      constraint: "guide_version_snapshot_items_match_trg",
      pgCode: "23514",
    },
  );
  assert.equal(
    (await rows("SELECT status FROM guide_versions WHERE id = ?", ["version-mismatch-count"]))[0]
      .status,
    "draft",
  );

  // Case B: counts match but the pinned source revision differs from the snapshot.
  const guideId2 = "guide-mismatch-ref";
  const snapshot2 = JSON.stringify({
    items: [{ position: 0, itemType: "source_revision", sourceRevisionId: "src-rev-1" }],
  });
  await execSql(
    "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
    [guideId2, "mismatch-ref", "Mismatch ref", now],
  );
  await execSql(
    "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, 1, 'draft', 'src-rev-1', NULL, ?, ?, NULL, NULL, ?)",
    ["version-mismatch-ref", guideId2, snapshot2, computeContentHash(snapshot2), now],
  );
  await execSql(
    "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, 0, 'source_revision', 'src-rev-2', NULL)",
    ["item-mismatch-ref", "version-mismatch-ref"],
  );
  await expectRpcError(
    "test.execSql",
    {
      sql: "UPDATE guide_versions SET status = 'in_review' WHERE id = ?",
      params: ["version-mismatch-ref"],
    },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_version_snapshot_items_match_trg" },
  );
  assert.equal(
    (await rows("SELECT status FROM guide_versions WHERE id = ?", ["version-mismatch-ref"]))[0]
      .status,
    "draft",
  );

  // Case C: counts and type match, but the snapshot note text differs from the pinned note.
  const guideId3 = "guide-mismatch-note";
  const snapshot3 = JSON.stringify({
    items: [{ position: 0, itemType: "note", note: "snapshot text" }],
  });
  await execSql(
    "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
    [guideId3, "mismatch-note", "Mismatch note", now],
  );
  await execSql(
    "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, 1, 'draft', 'src-rev-1', NULL, ?, ?, NULL, NULL, ?)",
    ["version-mismatch-note", guideId3, snapshot3, computeContentHash(snapshot3), now],
  );
  await execSql(
    "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, 0, 'note', NULL, 'pinned text')",
    ["item-mismatch-note", "version-mismatch-note"],
  );
  await expectRpcError(
    "test.execSql",
    {
      sql: "UPDATE guide_versions SET status = 'in_review' WHERE id = ?",
      params: ["version-mismatch-note"],
    },
    { code: "CONSTRAINT_VIOLATION", constraint: "guide_version_snapshot_items_match_trg" },
  );
  assert.equal(
    (await rows("SELECT status FROM guide_versions WHERE id = ?", ["version-mismatch-note"]))[0]
      .status,
    "draft",
  );

  // Matching snapshot/pinned rows pass the deferred check even via direct SQL.
  const goodGuide = "guide-mismatch-ok";
  const goodSnapshot = JSON.stringify({ items: [{ position: 0, itemType: "note", note: "same" }] });
  await execSql(
    "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
    [goodGuide, "mismatch-ok", "Mismatch ok", now],
  );
  await execSql(
    "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, 1, 'draft', 'src-rev-1', NULL, ?, ?, NULL, NULL, ?)",
    ["version-mismatch-ok", goodGuide, goodSnapshot, computeContentHash(goodSnapshot), now],
  );
  await execSql(
    "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, 0, 'note', NULL, 'same')",
    ["item-mismatch-ok", "version-mismatch-ok"],
  );
  await execSql("UPDATE guide_versions SET status = 'in_review' WHERE id = ?", [
    "version-mismatch-ok",
  ]);
  assert.equal(
    (await rows("SELECT status FROM guide_versions WHERE id = ?", ["version-mismatch-ok"]))[0]
      .status,
    "in_review",
  );
});

test("content_hash deferred check: real SHA-256 passes, malformed and wrong-snapshot digests are rejected even for drafts", async () => {
  const now = "2026-12-29T00:00:00.000Z";
  const guideId = "guide-content-hash";
  const snapshot = JSON.stringify({
    items: [{ position: 0, itemType: "note", note: "hash-note" }],
  });
  const correctHash = computeContentHash(snapshot);
  assert.match(correctHash, CONTENT_HASH_PATTERN);
  const wrongSnapshotHash = computeContentHash(JSON.stringify({ items: [] }));
  assert.notEqual(wrongSnapshotHash, correctHash);

  await execSql(
    "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
    [guideId, "content-hash-guide", "Content hash guide", now],
  );

  const insertDraftSql =
    "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, 1, 'draft', 'src-rev-1', NULL, ?, ?, NULL, NULL, ?)";
  const badHashes = [
    ["hash-bad-short", "sha256:x"],
    ["hash-bad-other-snapshot", wrongSnapshotHash],
    ["hash-bad-uppercase", `sha256:${correctHash.slice(7).toUpperCase()}`],
    ["hash-bad-no-prefix", correctHash.slice(7)],
    ["hash-bad-empty", ""],
  ];
  for (const [id, badHash] of badHashes) {
    const error = await expectRpcError(
      "test.execSql",
      { sql: insertDraftSql, params: [id, guideId, snapshot, badHash, now] },
      {
        code: "CONSTRAINT_VIOLATION",
        constraint: "guide_version_content_hash_match",
        pgCode: "23514",
      },
    );
    assert.equal(error.details.deferred, true, `${id}: content hash check must be deferred`);
    const leftover = await rows("SELECT id FROM guide_versions WHERE id = ?", [id]);
    assert.equal(leftover.length, 0, `${id}: failed commit must not persist the draft`);
  }

  // The same draft with the real digest commits and can move through the lifecycle.
  await execSql(insertDraftSql, ["hash-good-draft", guideId, snapshot, correctHash, now]);
  await execSql(
    "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, 0, 'note', NULL, ?)",
    ["hash-good-item", "hash-good-draft", "hash-note"],
  );
  const stored = (
    await rows("SELECT content_snapshot, content_hash FROM guide_versions WHERE id = ?", [
      "hash-good-draft",
    ])
  )[0];
  assert.equal(stored.content_hash, correctHash);
  assert.equal(stored.content_hash, computeContentHash(String(stored.content_snapshot)));

  const submitted = await sidecar.call("guides.submit", {
    slug: "content-hash-guide",
    versionNo: 1,
  });
  assert.equal(submitted.status, "in_review");
  const published = await sidecar.call("guides.publish", {
    slug: "content-hash-guide",
    versionNo: 1,
  });
  assert.equal(published.status, "published");
  assert.equal(published.contentHash, correctHash);
});

test("content_hash check blocks direct-SQL in_review/publish transactions and rolls them back fully", async () => {
  const now = new Date().toISOString();
  const insertDraftSql =
    "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, ?, 'draft', 'src-rev-1', NULL, ?, ?, NULL, NULL, ?)";

  // --- A: raw actor-protocol transaction stores a draft with a false digest and tries to move it to in_review.
  const snapshotA = JSON.stringify({
    items: [{ position: 0, itemType: "note", note: "ghost writer" }],
  });
  const { leaseToken: tokenA } = await actorCall("txBegin");
  assert.equal(typeof tokenA, "string");
  await actorCall("execService", {
    leaseToken: tokenA,
    sql: "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
    params: ["raw-hash-guide", "raw-hash-guide", "Raw hash guide", now],
  });
  await actorCall("execService", {
    leaseToken: tokenA,
    sql: insertDraftSql,
    params: ["raw-hash-version", "raw-hash-guide", 1, snapshotA, "sha256:x", now],
  });
  await actorCall("execService", {
    leaseToken: tokenA,
    sql: "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, 0, 'note', NULL, ?)",
    params: ["raw-hash-item", "raw-hash-version", "ghost writer"],
  });
  await actorCall("execService", {
    leaseToken: tokenA,
    sql: "UPDATE guide_versions SET status = 'in_review' WHERE id = ?",
    params: ["raw-hash-version"],
  });
  const commitA = await sidecar.request("test.actorCall", { op: "txCommit", leaseToken: tokenA });
  assert.equal(commitA.ok, false, `commit with sha256:x must fail: ${JSON.stringify(commitA)}`);
  assert.equal(commitA.error.code, "CONSTRAINT_VIOLATION");
  assert.equal(commitA.error.details.constraint, "guide_version_content_hash_match");
  assert.equal(commitA.error.details.deferred, true);
  assert.equal(commitA.error.details.pgCode, "23514");
  assert.match(commitA.error.message, /malformed content_hash/);

  // The failed COMMIT invalidated the lease token; the actor rejects it by itself.
  const staleRead = await sidecar.request("test.actorCall", {
    op: "execService",
    leaseToken: tokenA,
    sql: "SELECT COUNT(*) AS n FROM guides",
  });
  assert.equal(staleRead.ok, false);
  assert.equal(staleRead.error.code, "DB_LEASE_EXPIRED");
  const staleCommit = await sidecar.request("test.actorCall", {
    op: "txCommit",
    leaseToken: tokenA,
  });
  assert.equal(staleCommit.ok, false);
  assert.equal(staleCommit.error.code, "DB_LEASE_EXPIRED");
  const staleRollback = await sidecar.request("test.actorCall", {
    op: "txRollback",
    leaseToken: tokenA,
  });
  assert.equal(staleRollback.ok, false);
  assert.equal(staleRollback.error.code, "DB_LEASE_EXPIRED");

  // Full rollback: no guide, version or pinned item from the failed transaction survived.
  assert.equal((await rows("SELECT id FROM guides WHERE id = ?", ["raw-hash-guide"])).length, 0);
  assert.equal(
    (await rows("SELECT id FROM guide_versions WHERE id = ?", ["raw-hash-version"])).length,
    0,
  );
  assert.equal(
    (await rows("SELECT id FROM guide_version_items WHERE id = ?", ["raw-hash-item"])).length,
    0,
  );

  // --- B: publishing a version with the digest of a different snapshot rolls back the whole publish transaction.
  const v1 = await sidecar.call("guides.createDraft", {
    slug: "hash-publish-guide",
    title: "Hash publish guide",
    items: [{ type: "note", note: "v1 note" }],
  });
  await sidecar.call("guides.submit", { slug: "hash-publish-guide", versionNo: 1 });
  const publishedV1 = await sidecar.call("guides.publish", {
    slug: "hash-publish-guide",
    versionNo: 1,
  });
  assert.equal(publishedV1.status, "published");

  const snapshotV2 = JSON.stringify({
    items: [{ position: 0, itemType: "note", note: "v2 note" }],
  });
  const wrongHashV2 = computeContentHash(JSON.stringify({ items: [] })); // digest of a different snapshot
  const { leaseToken: tokenB } = await actorCall("txBegin");
  await actorCall("execService", {
    leaseToken: tokenB,
    sql: insertDraftSql,
    params: ["hash-pub-v2", v1.guideId, 2, snapshotV2, wrongHashV2, now],
  });
  await actorCall("execService", {
    leaseToken: tokenB,
    sql: "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, 0, 'note', NULL, ?)",
    params: ["hash-pub-v2-item", "hash-pub-v2", "v2 note"],
  });
  await actorCall("execService", {
    leaseToken: tokenB,
    sql: "UPDATE guide_versions SET status = 'in_review' WHERE id = ?",
    params: ["hash-pub-v2"],
  });
  await actorCall("execService", {
    leaseToken: tokenB,
    sql: "UPDATE guide_versions SET status = 'published', published_at = ?, published_by = ? WHERE id = ?",
    params: ["2026-12-30T00:00:00.000Z", "attacker", "hash-pub-v2"],
  });
  await actorCall("execService", {
    leaseToken: tokenB,
    sql: "UPDATE guide_versions SET status = 'outdated' WHERE id = ?",
    params: [v1.versionId],
  });
  const commitB = await sidecar.request("test.actorCall", { op: "txCommit", leaseToken: tokenB });
  assert.equal(
    commitB.ok,
    false,
    `publish with wrong digest must fail: ${JSON.stringify(commitB)}`,
  );
  assert.equal(commitB.error.code, "CONSTRAINT_VIOLATION");
  assert.equal(commitB.error.details.constraint, "guide_version_content_hash_match");
  assert.equal(commitB.error.details.deferred, true);

  // The failed publish transaction is fully rolled back: v2 is absent and v1 is still the published version.
  assert.equal(
    (await rows("SELECT id FROM guide_versions WHERE id = ?", ["hash-pub-v2"])).length,
    0,
  );
  assert.equal(
    (await rows("SELECT id FROM guide_version_items WHERE id = ?", ["hash-pub-v2-item"])).length,
    0,
  );
  const v1After = (
    await rows("SELECT status, published_at, published_by FROM guide_versions WHERE id = ?", [
      v1.versionId,
    ])
  )[0];
  assert.equal(v1After.status, "published");
  assert.equal(v1After.published_at, publishedV1.publishedAt);
  assert.equal(v1After.published_by, "local-owner");
  const listed = await sidecar.call("guides.list", { query: "hash-publish-guide" });
  const entry = listed.guides.find((guide) => guide.slug === "hash-publish-guide");
  assert.equal(entry.latestPublishedVersionNo, 1);
  assert.equal(entry.latestVersionStatus, "published");
  assert.equal(entry.versionCount, 1);

  // The failed COMMIT invalidated tokenB; the database is still intact and usable.
  const staleCommitB = await sidecar.request("test.actorCall", {
    op: "txCommit",
    leaseToken: tokenB,
  });
  assert.equal(staleCommitB.ok, false);
  assert.equal(staleCommitB.error.code, "DB_LEASE_EXPIRED");
  assert.deepEqual(await sidecar.call("test.integrityCheck"), { ok: true, result: ["ok"] });

  // After the failed COMMIT the next correct operation succeeds and the snapshot digest stored is real.
  const v2 = await sidecar.call("guides.createDraft", {
    slug: "hash-publish-guide",
    title: "Hash publish guide",
    items: [{ type: "note", note: "v2 note" }],
  });
  assert.equal(v2.versionNo, 2);
  await sidecar.call("guides.submit", { slug: "hash-publish-guide", versionNo: 2 });
  const publishedV2 = await sidecar.call("guides.publish", {
    slug: "hash-publish-guide",
    versionNo: 2,
  });
  assert.equal(publishedV2.status, "published");
  const v2Row = (
    await rows("SELECT content_snapshot, content_hash FROM guide_versions WHERE id = ?", [
      v2.versionId,
    ])
  )[0];
  assert.equal(v2Row.content_hash, computeContentHash(String(v2Row.content_snapshot)));
  assert.equal(publishedV2.contentHash, v2Row.content_hash);
  const statuses = await rows(
    "SELECT version_no, status FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug = ? ORDER BY version_no",
    ["hash-publish-guide"],
  );
  assert.deepEqual(
    statuses.map((row) => [Number(row.version_no), row.status]),
    [
      [1, "outdated"],
      [2, "published"],
    ],
  );
  assert.deepEqual(await sidecar.call("test.integrityCheck"), { ok: true, result: ["ok"] });
});
