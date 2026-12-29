import { AppError } from "./errors.mjs";
import { computeContentHash, isContentHashFormat } from "./content-hash.mjs";

/**
 * Deferred (commit-time) integrity checks.
 *
 * PostgreSQL implements these as DEFERRABLE INITIALLY DEFERRED constraint
 * triggers; SQLite has no deferred constraint triggers, so the DB actor runs
 * these checks inside the still-open transaction right before COMMIT and rolls
 * back on failure. Direct writes that bypass the service API are therefore
 * still rejected at commit time in service mode.
 */

function constraintError(constraint, message, extra = {}) {
  return new AppError("CONSTRAINT_VIOLATION", message, {
    constraint,
    deferred: true,
    pgCode: "23514",
    ...extra,
  });
}

/**
 * Test-only probe: any row with value FAIL_COMMIT_HOOK makes COMMIT fail.
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function assertTestCommitProbe(db) {
  const row = db
    .prepare("SELECT id FROM test_commit_probe WHERE value = ? LIMIT 1")
    .get("FAIL_COMMIT_HOOK");
  if (row) {
    throw constraintError(
      "test_commit_probe_no_fail",
      "deferred commit probe failed: FAIL_COMMIT_HOOK row present",
    );
  }
}

/**
 * Equivalent of guide_version_content_hash_match:
 * content_hash must be the canonical SHA-256 digest ("sha256:" + 64 lowercase
 * hex) of the exact UTF-8 content_snapshot string. Checked for EVERY guide
 * version in the table, including drafts, so a direct-SQL write cannot store
 * a false digest (e.g. "sha256:x") and later move it through the lifecycle.
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function assertGuideContentHashes(db) {
  const constraint = "guide_version_content_hash_match";
  const versions = db
    .prepare("SELECT id, status, content_snapshot, content_hash FROM guide_versions ORDER BY id")
    .all();
  for (const version of versions) {
    const snapshotText = String(version.content_snapshot);
    const storedHash = version.content_hash;
    if (!isContentHashFormat(storedHash)) {
      throw constraintError(
        constraint,
        `guide version ${version.id} (${version.status}) has malformed content_hash; expected sha256:<64 lowercase hex>`,
        { guideVersionId: version.id },
      );
    }
    const expectedHash = computeContentHash(snapshotText);
    if (storedHash !== expectedHash) {
      throw constraintError(
        constraint,
        `guide version ${version.id} (${version.status}) content_hash does not match SHA-256 of content_snapshot`,
        { guideVersionId: version.id, expected: expectedHash, actual: storedHash },
      );
    }
  }
}

/**
 * Equivalent of guide_version_snapshot_items_match_trg:
 * every non-draft guide version must have a content_snapshot.items array that
 * exactly mirrors the pinned rows in guide_version_items (position, type,
 * source revision / note, no extra keys).
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function assertGuideSnapshotRefs(db) {
  const constraint = "guide_version_snapshot_items_match_trg";
  const versions = db
    .prepare(
      "SELECT id, status, content_snapshot FROM guide_versions WHERE status IN ('in_review', 'published', 'needs_review', 'outdated', 'archived')",
    )
    .all();
  for (const version of versions) {
    const fail = (reason) =>
      constraintError(
        constraint,
        `guide version ${version.id} (${version.status}) snapshot/pinned items mismatch: ${reason}`,
        { guideVersionId: version.id },
      );
    let snapshot;
    try {
      snapshot = JSON.parse(String(version.content_snapshot));
    } catch {
      throw fail("content_snapshot is not valid JSON");
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
      throw fail("snapshot root must be an object");
    const items = snapshot.items;
    if (!Array.isArray(items)) throw fail("snapshot.items must be an array");
    const pinned = db
      .prepare(
        "SELECT position, item_type, source_revision_id, note FROM guide_version_items WHERE guide_version_id = ? ORDER BY position",
      )
      .all(version.id);
    if (items.length !== pinned.length)
      throw fail(`snapshot has ${items.length} items but ${pinned.length} rows are pinned`);
    for (let i = 0; i < pinned.length; i += 1) {
      const expected = pinned[i];
      const actual = items[i];
      if (expected.position !== i) throw fail(`pinned positions are not contiguous at index ${i}`);
      if (!actual || typeof actual !== "object" || Array.isArray(actual))
        throw fail(`snapshot item ${i} must be an object`);
      if (actual.position !== i)
        throw fail(`snapshot item ${i} has position ${JSON.stringify(actual.position)}`);
      if (actual.itemType !== expected.item_type)
        throw fail(
          `snapshot item ${i} has itemType ${JSON.stringify(actual.itemType)}, pinned row is ${expected.item_type}`,
        );
      if (expected.item_type === "note") {
        if (actual.note !== expected.note)
          throw fail(`snapshot note item ${i} does not match pinned note`);
        if ("sourceRevisionId" in actual)
          throw fail(`snapshot note item ${i} must not carry sourceRevisionId`);
      } else {
        if (actual.sourceRevisionId !== expected.source_revision_id)
          throw fail(`snapshot item ${i} sourceRevisionId does not match pinned row`);
        if ("note" in actual) throw fail(`snapshot source_revision item ${i} must not carry note`);
      }
      const keys = Object.keys(actual).sort().join(",");
      const wanted =
        expected.item_type === "note"
          ? "itemType,note,position"
          : "itemType,position,sourceRevisionId";
      if (keys !== wanted) throw fail(`snapshot item ${i} carries unexpected keys: ${keys}`);
    }
  }
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function runBeforeCommitChecks(db) {
  assertTestCommitProbe(db);
  assertGuideContentHashes(db);
  assertGuideSnapshotRefs(db);
}
