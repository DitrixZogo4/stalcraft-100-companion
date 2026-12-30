import { randomUUID } from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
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
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function requireString(value, field, max) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new AppError("INVALID_INPUT", `${field} must be a non-empty string up to ${max} chars`, {
      field,
    });
  }
  return value;
}

/** Validates and prepares one import line exactly like guides.createDraft. */
function prepareImportGuide(raw, lineNo) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError("INVALID_INPUT", `line ${lineNo}: guide must be an object`);
  }
  const slug = requireString(raw.slug, "slug", 80);
  if (!SLUG_RE.test(slug)) throw new AppError("INVALID_INPUT", `line ${lineNo}: invalid slug`);
  const title = requireString(raw.title, "title", 200);
  if (!Array.isArray(raw.versions) || raw.versions.length === 0) {
    throw new AppError("INVALID_INPUT", `line ${lineNo}: versions must be a non-empty array`);
  }
  const versions = raw.versions.map((rawVersion, versionIndex) => {
    if (!rawVersion || typeof rawVersion !== "object" || Array.isArray(rawVersion)) {
      throw new AppError("INVALID_INPUT", `line ${lineNo}: versions[${versionIndex}] invalid`);
    }
    if (
      !Array.isArray(rawVersion.items) ||
      rawVersion.items.length < 1 ||
      rawVersion.items.length > 50
    ) {
      throw new AppError(
        "INVALID_INPUT",
        `line ${lineNo}: versions[${versionIndex}].items must contain 1..50 entries`,
      );
    }
    const items = rawVersion.items.map((rawItem, itemIndex) => {
      if (!rawItem || typeof rawItem !== "object" || rawItem.type !== "note") {
        throw new AppError(
          "INVALID_INPUT",
          `line ${lineNo}: versions[${versionIndex}].items[${itemIndex}] must be a note`,
        );
      }
      return {
        position: itemIndex,
        itemType: "note",
        note: requireString(
          rawItem.note,
          `versions[${versionIndex}].items[${itemIndex}].note`,
          2000,
        ),
      };
    });
    const snapshot = JSON.stringify({ items });
    return {
      snapshot,
      contentHash: computeContentHash(snapshot),
      items,
      changeSummary:
        typeof rawVersion.changeSummary === "string"
          ? rawVersion.changeSummary.slice(0, 500)
          : null,
    };
  });
  return { slug, title, versions };
}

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

    /**
     * Acceptance-only JSONL import benchmark: parses/prepares guides in
     * chunks with setImmediate yields, then writes through the real DB actor
     * transaction lease. Excluded from the production bundle.
     */
    async testImportGuidesJsonl(params) {
      const record = params && typeof params === "object" && !Array.isArray(params) ? params : {};
      const datasetPath = requireString(record.datasetPath, "datasetPath", 2000);
      const startedAt = performance.now();
      const prepared = [];
      let datasetLines = 0;
      const stream = fs.createReadStream(datasetPath, { encoding: "utf8" });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          datasetLines += 1;
          const trimmed = line.trim();
          if (!trimmed) continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            throw new AppError("INVALID_INPUT", `dataset line ${datasetLines} is not valid JSON`);
          }
          prepared.push(prepareImportGuide(parsed, datasetLines));
          // Yield to the sidecar event loop so heartbeat/RPC stay responsive
          // while a large JSONL import is parsed and prepared.
          await new Promise((resolve) => setImmediate(resolve));
        }
      } finally {
        rl.close();
        stream.destroy();
      }
      const parseMs = performance.now() - startedAt;
      const writeStartedAt = performance.now();
      let versionCount = 0;
      let itemCount = 0;
      await db.transaction(async (tx) => {
        for (const guide of prepared) {
          const guideId = randomUUID();
          const createdAt = nowIso();
          await tx.write(
            "INSERT INTO guides (id, slug, title, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
            [guideId, guide.slug, guide.title, createdAt],
          );
          for (let index = 0; index < guide.versions.length; index += 1) {
            const version = guide.versions[index];
            const versionId = randomUUID();
            const versionNo = index + 1;
            await tx.write(
              "INSERT INTO guide_versions (id, guide_id, version_no, status, source_revision_id, change_summary, content_snapshot, content_hash, published_at, published_by, created_at) VALUES (?, ?, ?, 'draft', 'src-rev-1', ?, ?, ?, NULL, NULL, ?)",
              [
                versionId,
                guideId,
                versionNo,
                version.changeSummary,
                version.snapshot,
                version.contentHash,
                createdAt,
              ],
            );
            for (const item of version.items) {
              await tx.write(
                "INSERT INTO guide_version_items (id, guide_version_id, position, item_type, source_revision_id, note) VALUES (?, ?, ?, 'note', NULL, ?)",
                [randomUUID(), versionId, item.position, item.note],
              );
              itemCount += 1;
            }
            await tx.write("UPDATE guide_versions SET status = 'in_review' WHERE id = ?", [
              versionId,
            ]);
            await tx.write(
              "UPDATE guide_versions SET status = 'published', published_at = ?, published_by = ? WHERE id = ?",
              [nowIso(), "acceptance-import", versionId],
            );
            versionCount += 1;
          }
        }
      });
      const writeMs = performance.now() - writeStartedAt;
      return {
        ok: true,
        datasetLines,
        guides: prepared.length,
        versions: versionCount,
        items: itemCount,
        parseMs: Math.round(parseMs * 1000) / 1000,
        writeMs: Math.round(writeMs * 1000) / 1000,
        totalMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      };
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
  "test.importGuidesJsonl",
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
    "test.importGuidesJsonl": (params) => svc.testImportGuidesJsonl(params),
  };
}
