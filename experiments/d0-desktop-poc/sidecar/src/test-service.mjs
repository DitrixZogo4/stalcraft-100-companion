import { randomUUID } from "node:crypto";
import { AppError } from "./errors.mjs";
import { assertServiceSql } from "./sql-guard.mjs";
import { computeContentHash } from "./content-hash.mjs";

/**
 * Test-only RPC service. This module is imported ONLY by `index.test.mjs`
 * (development/CI tests). It is NOT copied into the production sidecar bundle
 * (see scripts/stage-sidecar.mjs and scripts/check-prod-bundle.mjs), so the
 * installed application cannot register or call any `test.*` method.
 */

const ALLOWED_TEST_ACTOR_OPS = new Set([
  "txBegin",
  "txCommit",
  "txRollback",
  "execService",
  "probeAuthorizer",
  "testBusy",
  "integrityCheck",
  "getPragmas",
  "configureFaults",
]);

const nowIso = () => new Date().toISOString();

export function createTestService({ db }) {
  return {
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
      return { unexpectedSuccess: true, slug };
    },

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

    async testBusyDb(params) {
      const record =
        params && typeof params === "object" ? /** @type {Record<string, unknown>} */ (params) : {};
      const ms = Number(record.ms ?? 0);
      return db.testBusy(ms);
    },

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

    async testIntegrityCheck() {
      return db.integrityCheck();
    },

    async testProbeAuthorizer(params) {
      const record =
        params && typeof params === "object" ? /** @type {Record<string, unknown>} */ (params) : {};
      if (typeof record.sql !== "string")
        throw new AppError("INVALID_INPUT", "test.probeAuthorizer requires sql to be a string");
      return db.probeAuthorizer(record.sql);
    },

    async testPragmas() {
      return db.getPragmas();
    },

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

export const TEST_METHOD_NAMES = Object.freeze([
  "test.commitHookFailure",
  "test.holdTransaction",
  "test.busyDb",
  "test.execSql",
  "test.integrityCheck",
  "test.probeAuthorizer",
  "test.pragmas",
  "test.actorCall",
]);

export function createTestHandlers(ctx) {
  const svc = createTestService(ctx);
  return {
    "test.commitHookFailure": () => svc.testCommitHookFailure(),
    "test.holdTransaction": (params) => svc.testHoldTransaction(params),
    "test.busyDb": (params) => svc.testBusyDb(params),
    "test.execSql": (params) => svc.testExecSql(params),
    "test.integrityCheck": () => svc.testIntegrityCheck(),
    "test.probeAuthorizer": (params) => svc.testProbeAuthorizer(params),
    "test.pragmas": () => svc.testPragmas(),
    "test.actorCall": (params) => svc.testActorCall(params),
  };
}
