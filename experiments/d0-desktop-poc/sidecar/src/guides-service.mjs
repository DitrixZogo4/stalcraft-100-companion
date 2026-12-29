import { randomUUID } from "node:crypto";
import { AppError } from "./errors.mjs";
import { assertServiceSql } from "./sql-guard.mjs";
import { computeContentHash } from "./content-hash.mjs";

/**
 * Guides vertical slice built on the DbClient transaction lease.
 * Every write goes through a single transaction; reads use the same guarded
 * read path. Direct SQL that bypasses this service still has to satisfy the
 * SQLite triggers and the commit-time deferred checks in the DB actor.
 */

const DEFAULT_SOURCE_REVISION_ID = "src-rev-1";
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_TEST_ACTOR_OPS = new Set([
  "txBegin",
  "txCommit",
  "txRollback",
  "execService",
  "probeAuthorizer",
  "testBusy",
  "integrityCheck",
  "getPragmas",
]);

function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} max
 * @returns {string}
 */
function requireString(value, field, max) {
  if (typeof value !== "string")
    throw new AppError("INVALID_INPUT", `${field} must be a string`, { field });
  const trimmed = value.trim();
  if (trimmed.length === 0)
    throw new AppError("INVALID_INPUT", `${field} must not be empty`, { field });
  if (trimmed.length > max)
    throw new AppError("INVALID_INPUT", `${field} must be at most ${max} characters`, { field });
  return trimmed;
}

/**
 * @param {unknown} params
 */
function validateVersionRef(params) {
  if (!params || typeof params !== "object")
    throw new AppError("INVALID_INPUT", "params object is required");
  const record = /** @type {Record<string, unknown>} */ (params);
  const slug = requireString(record.slug, "slug", 80);
  if (!SLUG_RE.test(slug))
    throw new AppError("INVALID_INPUT", "slug must match ^[a-z0-9]+(?:-[a-z0-9]+)*$", {
      field: "slug",
    });
  if (!Number.isInteger(record.versionNo) || Number(record.versionNo) < 1) {
    throw new AppError("INVALID_INPUT", "versionNo must be a positive integer", {
      field: "versionNo",
    });
  }
  return { slug, versionNo: Number(record.versionNo) };
}

/**
 * @param {unknown} params
 */
function validateCreateDraft(params) {
  if (!params || typeof params !== "object")
    throw new AppError("INVALID_INPUT", "params object is required");
  const record = /** @type {Record<string, unknown>} */ (params);
  const slug = requireString(record.slug, "slug", 80);
  if (!SLUG_RE.test(slug))
    throw new AppError("INVALID_INPUT", "slug must match ^[a-z0-9]+(?:-[a-z0-9]+)*$", {
      field: "slug",
    });
  const title = requireString(record.title, "title", 200);
  let sourceRevisionId = DEFAULT_SOURCE_REVISION_ID;
  if (record.sourceRevisionId !== undefined && record.sourceRevisionId !== null) {
    sourceRevisionId = requireString(record.sourceRevisionId, "sourceRevisionId", 100);
  }
  let changeSummary = null;
  if (record.changeSummary !== undefined && record.changeSummary !== null) {
    changeSummary = requireString(record.changeSummary, "changeSummary", 500);
  }
  if (!Array.isArray(record.items))
    throw new AppError("INVALID_INPUT", "items must be an array", { field: "items" });
  if (record.items.length < 1 || record.items.length > 50) {
    throw new AppError("INVALID_INPUT", "items must contain between 1 and 50 entries", {
      field: "items",
    });
  }
  const items = record.items.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new AppError("INVALID_INPUT", `items[${index}] must be an object`, {
        field: `items[${index}]`,
      });
    const item = /** @type {Record<string, unknown>} */ (raw);
    if (item.type === "note") {
      if ("sourceRevisionId" in item)
        throw new AppError(
          "INVALID_INPUT",
          `items[${index}] note must not include sourceRevisionId`,
          { field: `items[${index}]` },
        );
      return {
        position: index,
        itemType: "note",
        note: requireString(item.note, `items[${index}].note`, 2000),
      };
    }
    if (item.type === "source_revision") {
      if ("note" in item)
        throw new AppError(
          "INVALID_INPUT",
          `items[${index}] source_revision must not include note`,
          { field: `items[${index}]` },
        );
      return {
        position: index,
        itemType: "source_revision",
        sourceRevisionId: requireString(
          item.sourceRevisionId,
          `items[${index}].sourceRevisionId`,
          100,
        ),
      };
    }
    throw new AppError(
      "INVALID_INPUT",
      `items[${index}].type must be "note" or "source_revision"`,
      { field: `items[${index}].type` },
    );
  });
  return { slug, title, sourceRevisionId, changeSummary, items };
}

/**
 * @param {import("./db-client.mjs").DbClient} db
 */
export function createGuidesService(db) {
  /** @param {any} tx @param {string[]} revisionIds */
  async function assertSourceRevisionsExist(tx, revisionIds) {
    for (const revisionId of new Set(revisionIds)) {
      const found = await tx.read("SELECT id FROM source_revisions WHERE id = ?", [revisionId]);
      if (found.rows.length === 0) {
        throw new AppError("INVALID_INPUT", `unknown source revision: ${revisionId}`, {
          field: "sourceRevisionId",
          sourceRevisionId: revisionId,
        });
      }
    }
  }

  return {
    /**
     * Creates a guide (if the slug is new) and its next draft version.
     * @param {unknown} params
     */
    async createDraft(params) {
      const input = validateCreateDraft(params);
      const snapshot = JSON.stringify({ items: input.items });
      const contentHash = computeContentHash(snapshot);
      const revisionIds = [
        input.sourceRevisionId,
        ...input.items
          .filter((i) => i.itemType === "source_revision")
          .map((i) => i.sourceRevisionId),
      ];

      return db.transaction(async (tx) => {
        const existing = (
          await tx.read("SELECT id, title FROM guides WHERE slug = ?", [input.slug])
        ).rows[0];
        let guideId;
        let title;
        if (existing) {
          guideId = String(existing.id);
          title = String(existing.title);
        } else {
          guideId = randomUUID();
          title = input.title;
          await tx.write(
            "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
            [guideId, input.slug, title, nowIso()],
          );
        }
        await assertSourceRevisionsExist(tx, revisionIds);
        const next = (
          await tx.read(
            "SELECT COALESCE(MAX(version_no), 0) + 1 AS next_version_no FROM guide_versions WHERE guide_id = ?",
            [guideId],
          )
        ).rows[0];
        const versionNo = Number(next.next_version_no);
        const versionId = randomUUID();
        await tx.write(
          "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, NULL, NULL, ?)",
          [
            versionId,
            guideId,
            versionNo,
            input.sourceRevisionId,
            input.changeSummary,
            snapshot,
            contentHash,
            nowIso(),
          ],
        );
        for (const item of input.items) {
          await tx.write(
            "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, ?, ?, ?, ?)",
            [
              randomUUID(),
              versionId,
              item.position,
              item.itemType,
              item.itemType === "source_revision" ? item.sourceRevisionId : null,
              item.itemType === "note" ? item.note : null,
            ],
          );
        }
        return {
          guideId,
          slug: input.slug,
          title,
          versionId,
          versionNo,
          status: "draft",
          contentHash,
          itemCount: input.items.length,
        };
      });
    },

    /**
     * draft -> in_review. The deferred snapshot/pinned-items check runs at COMMIT.
     * @param {unknown} params
     */
    async submit(params) {
      const { slug, versionNo } = validateVersionRef(params);
      return db.transaction(async (tx) => {
        const row = (
          await tx.read(
            "SELECT gv.id AS version_id, gv.status, gv.content_hash, gv.guide_id FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug = ? AND gv.version_no = ?",
            [slug, versionNo],
          )
        ).rows[0];
        if (!row) throw new AppError("NOT_FOUND", `guide ${slug} version ${versionNo} not found`);
        if (row.status !== "draft")
          throw new AppError(
            "STATE_CONFLICT",
            `guide ${slug} version ${versionNo} is ${row.status}; only draft versions can be submitted`,
            { status: row.status },
          );
        const result = await tx.write(
          "UPDATE guide_versions SET status = 'in_review' WHERE id = ? AND status = 'draft' RETURNING id, status, content_hash",
          [row.version_id],
        );
        if (result.rows.length !== 1)
          throw new AppError("STATE_CONFLICT", "guide version changed concurrently");
        return {
          guideId: String(row.guide_id),
          slug,
          versionId: String(row.version_id),
          versionNo,
          status: "in_review",
          contentHash: String(result.rows[0].content_hash),
        };
      });
    },

    /**
     * in_review -> published; any previously published version becomes outdated.
     * @param {unknown} params
     */
    async publish(params) {
      const { slug, versionNo } = validateVersionRef(params);
      if (!params || typeof params !== "object")
        throw new AppError("INVALID_INPUT", "params object is required");
      const record = /** @type {Record<string, unknown>} */ (params);
      const publishedBy =
        record.publishedBy === undefined || record.publishedBy === null
          ? "local-owner"
          : requireString(record.publishedBy, "publishedBy", 100);
      return db.transaction(async (tx) => {
        const row = (
          await tx.read(
            "SELECT gv.id AS version_id, gv.status, gv.guide_id FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug = ? AND gv.version_no = ?",
            [slug, versionNo],
          )
        ).rows[0];
        if (!row) throw new AppError("NOT_FOUND", `guide ${slug} version ${versionNo} not found`);
        if (row.status !== "in_review") {
          throw new AppError(
            "STATE_CONFLICT",
            `guide ${slug} version ${versionNo} is ${row.status}; only in_review versions can be published`,
            { status: row.status },
          );
        }
        await tx.write(
          "UPDATE guide_versions SET status = 'outdated' WHERE guide_id = ? AND status = 'published' AND id <> ?",
          [row.guide_id, row.version_id],
        );
        const publishedAt = nowIso();
        const result = await tx.write(
          "UPDATE guide_versions SET status = 'published', published_at = ?, published_by = ? WHERE id = ? AND status = 'in_review' RETURNING id, status, published_at, published_by, content_hash",
          [publishedAt, publishedBy, row.version_id],
        );
        if (result.rows.length !== 1)
          throw new AppError("STATE_CONFLICT", "guide version changed concurrently");
        const published = result.rows[0];
        return {
          guideId: String(row.guide_id),
          slug,
          versionId: String(row.version_id),
          versionNo,
          status: String(published.status),
          publishedAt: String(published.published_at),
          publishedBy: String(published.published_by),
          contentHash: String(published.content_hash),
        };
      });
    },

    /**
     * Lists guides with their latest published/needs_review version and searches
     * title, slug and latest published snapshot with the top-level casefold UDF.
     * @param {unknown} [params]
     */
    async list(params) {
      const record =
        params && typeof params === "object" ? /** @type {Record<string, unknown>} */ (params) : {};
      const rawQuery = typeof record.query === "string" ? record.query.trim().slice(0, 100) : "";
      const limit = record.limit === undefined ? 50 : Number(record.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new AppError("INVALID_INPUT", "limit must be an integer between 1 and 100", {
          field: "limit",
        });
      const sql = `SELECT listed.* FROM (
        SELECT g.id AS id, g.slug AS slug, g.title AS title,
          (SELECT gv.version_no FROM guide_versions gv WHERE gv.guide_id = g.id AND gv.status IN ('published', 'needs_review') ORDER BY gv.published_at DESC, gv.version_no DESC LIMIT 1) AS latest_published_version_no,
          (SELECT gv.status FROM guide_versions gv WHERE gv.guide_id = g.id AND gv.status IN ('published', 'needs_review') ORDER BY gv.published_at DESC, gv.version_no DESC LIMIT 1) AS latest_version_status,
          (SELECT gv.published_at FROM guide_versions gv WHERE gv.guide_id = g.id AND gv.status IN ('published', 'needs_review') ORDER BY gv.published_at DESC, gv.version_no DESC LIMIT 1) AS latest_published_at,
          (SELECT COUNT(*) FROM guide_versions gv WHERE gv.guide_id = g.id AND gv.status IN ('published', 'needs_review', 'outdated')) AS version_count,
          (SELECT gv.content_snapshot FROM guide_versions gv WHERE gv.guide_id = g.id AND gv.status IN ('published', 'needs_review') ORDER BY gv.published_at DESC, gv.version_no DESC LIMIT 1) AS latest_snapshot
        FROM guides g WHERE g.archived_at IS NULL
      ) AS listed
      WHERE ? = ''
        OR instr(casefold(listed.title), casefold(?)) > 0
        OR instr(casefold(listed.slug), casefold(?)) > 0
        OR instr(casefold(COALESCE(listed.latest_snapshot, '')), casefold(?)) > 0
      ORDER BY listed.slug
      LIMIT ?`;
      const result = await db.read(sql, [rawQuery, rawQuery, rawQuery, rawQuery, limit]);
      return {
        query: rawQuery,
        guides: result.rows.map((row) => ({
          id: String(row.id),
          slug: String(row.slug),
          title: String(row.title),
          latestPublishedVersionNo:
            row.latest_published_version_no === null
              ? null
              : Number(row.latest_published_version_no),
          latestVersionStatus:
            row.latest_version_status === null ? null : String(row.latest_version_status),
          latestPublishedAt:
            row.latest_published_at === null ? null : String(row.latest_published_at),
          versionCount: Number(row.version_count),
        })),
      };
    },

    /**
     * Test-only: performs a valid draft insert plus a test_commit_probe row that
     * makes the deferred commit check fail. The whole transaction must roll back.
     */
    async testCommitHookFailure() {
      const slug = `hook-fail-${randomUUID().slice(0, 8)}`;
      const snapshot = JSON.stringify({
        items: [{ position: 0, itemType: "note", note: "commit hook probe" }],
      });
      const contentHash = computeContentHash(snapshot);
      const now = nowIso();
      await db.transaction(async (tx) => {
        const guideId = randomUUID();
        const versionId = randomUUID();
        await tx.write(
          "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
          [guideId, slug, "Commit hook probe", now],
        );
        await tx.write(
          "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, 1, 'draft', 'src-rev-1', NULL, ?, ?, NULL, NULL, ?)",
          [versionId, guideId, snapshot, contentHash, now],
        );
        await tx.write(
          "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, 0, 'note', NULL, ?)",
          [randomUUID(), versionId, "commit hook probe"],
        );
        await tx.write("INSERT INTO test_commit_probe (id, value) VALUES (?, ?)", [
          randomUUID(),
          "FAIL_COMMIT_HOOK",
        ]);
        return { slug, guideId, versionId };
      });
      // Only reachable if the commit hook stopped working.
      return { unexpectedSuccess: true, slug };
    },

    /**
     * Test-only: holds an open write transaction for ms milliseconds while writing
     * the test_tx_ledger row, then commits it.
     * @param {unknown} params
     */
    async testHoldTransaction(params) {
      const record =
        params && typeof params === "object" ? /** @type {Record<string, unknown>} */ (params) : {};
      const ms = Number(record.ms ?? 0);
      if (!Number.isFinite(ms) || ms < 0 || ms > 30000)
        throw new AppError("INVALID_INPUT", "ms must be a number between 0 and 30000", {
          field: "ms",
        });
      const heldMs = Math.trunc(ms);
      const id =
        typeof record.id === "string" && record.id.length > 0 && record.id.length <= 100
          ? record.id
          : randomUUID();
      const now = nowIso();
      await db.transaction(async (tx) => {
        await tx.write("INSERT INTO test_tx_ledger (id, value, created_at) VALUES (?, ?, ?)", [
          id,
          "hold",
          now,
        ]);
        await new Promise((resolve) => setTimeout(resolve, heldMs));
        await tx.write("UPDATE test_tx_ledger SET value = ? WHERE id = ?", ["committed", id]);
      });
      return { id, committed: true, heldMs };
    },

    /**
     * Test-only: blocks the DB actor worker for ms milliseconds without blocking
     * the main-thread event loop (health RPC and heartbeats must stay responsive).
     * @param {unknown} params
     */
    async testBusyDb(params) {
      const record =
        params && typeof params === "object" ? /** @type {Record<string, unknown>} */ (params) : {};
      const ms = Number(record.ms ?? 0);
      return db.testBusy(ms);
    },

    /**
     * Test-only: executes raw service-mode SQL through the same guard + actor
     * layers, bypassing the guides service validation. Used by bypass tests.
     * Still limited to a single SELECT/VALUES or INSERT/UPDATE/DELETE statement.
     * @param {unknown} params
     */
    async testExecSql(params) {
      if (!params || typeof params !== "object")
        throw new AppError("INVALID_INPUT", "test.execSql requires { sql, params? }");
      const record = /** @type {Record<string, unknown>} */ (params);
      if (typeof record.sql !== "string")
        throw new AppError("INVALID_INPUT", "test.execSql requires sql to be a string");
      const analysis = assertServiceSql(record.sql);
      const bound = record.params === undefined ? [] : record.params;
      if (!Array.isArray(bound))
        throw new AppError("INVALID_INPUT", "test.execSql params must be an array when present");
      if (analysis.kind === "read") return db.read(record.sql, bound);
      return db.write(record.sql, bound);
    },

    /** Test-only: PRAGMA integrity_check through the actor (internal mode). */
    async testIntegrityCheck() {
      return db.integrityCheck();
    },

    /** Test-only: raw db.exec in service mode, bypassing the JS guard, to exercise the authorizer. */
    async testProbeAuthorizer(params) {
      const record =
        params && typeof params === "object" ? /** @type {Record<string, unknown>} */ (params) : {};
      if (typeof record.sql !== "string")
        throw new AppError("INVALID_INPUT", "test.probeAuthorizer requires sql to be a string");
      try {
        return await db.probeAuthorizer(record.sql);
      } catch (error) {
        throw error;
      }
    },

    /** Test-only: returns the effective connection pragmas. */
    async testPragmas() {
      return db.getPragmas();
    },

    /**
     * Test-only: sends one raw op straight to the DB actor protocol, bypassing
     * DbClient's client-side handle/lease guard rails, so tests can verify the
     * actor independently rejects stale/foreign lease tokens. Only allowlisted
     * actor ops are accepted.
     * @param {unknown} params
     */
    async testActorCall(params) {
      if (!params || typeof params !== "object" || Array.isArray(params))
        throw new AppError("INVALID_INPUT", "test.actorCall requires { op, ...payload }");
      const { op, ...payload } = /** @type {Record<string, unknown>} */ (params);
      if (typeof op !== "string" || !ALLOWED_TEST_ACTOR_OPS.has(op))
        throw new AppError("INVALID_INPUT", `test.actorCall op not allowed: ${String(op)}`);
      return db.actorCall(op, payload);
    },
  };
}
