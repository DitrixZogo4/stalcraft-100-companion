import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  MANUAL_OWNER_OBSERVATION_CODE,
  CLAIM_IMPORT_IDEMPOTENCY_CONFLICT_MESSAGE,
  CLAIM_IMPORT_OPERATION_PENDING_MESSAGE,
  MANUAL_OWNER_OBSERVATION_URL,
  applyClaimsImport,
  claimImportRequestDigest,
  getClaim,
  previewClaimsImport,
  type ClaimImportFileResult,
  type ClaimImportFormat,
  type ClaimImportReport,
  type ClaimImportRowReport,
} from "../../src/index.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;
let seedSourceId: string;

const CHECK_VIOLATION = "23514";
const FOREIGN_KEY_VIOLATION = "23503";

const SOURCE_A_ID = "0199f0a0-0000-7000-8000-000000008101";
const SOURCE_B_ID = "0199f0a0-0000-7000-8000-000000008102";
const SOURCE_INACTIVE_ID = "0199f0a0-0000-7000-8000-000000008103";
const MISSING_SOURCE_ID = "0199f0a0-0000-7000-8000-000000008998";
const SNAPSHOT_A_ID = "0199f0a0-0000-7000-8000-000000008201";
const SNAPSHOT_B_ID = "0199f0a0-0000-7000-8000-000000008211";
const MISSING_SNAPSHOT_ID = "0199f0a0-0000-7000-8000-000000008997";
const MISSING_REVISION_ID = "0199f0a0-0000-7000-8000-000000008999";
const ITEM_REVISION_ID = "0199f0a0-0000-7000-8000-000000008401";
const FACTION_REVISION_ID = "0199f0a0-0000-7000-8000-000000008402";
const ACCOUNT_ID = "0199f0a0-0000-7000-8000-000000008301";
const ACCOUNT_B_ID = "0199f0a0-0000-7000-8000-000000008302";
const SECRET_RAW_KEY = "raw/fixture/imports-secret-object-key";
const SECRET_PASSWORD = "fixture-import-secret-password-must-not-leak";

async function q<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await client.pool.query(text, params);
  return result.rows as T[];
}

async function q1<T extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T> {
  const rows = await q<T>(text, params);
  const row = rows[0];
  if (!row) {
    throw new Error(`Expected a row for query: ${text}`);
  }
  return row;
}

async function expectPgError(promise: Promise<unknown>): Promise<{
  code: string | undefined;
  message: string;
}> {
  try {
    await promise;
  } catch (error) {
    const pgError = error as { code?: string; message?: string };
    return { code: pgError.code, message: pgError.message ?? "" };
  }
  throw new Error("Expected the query to fail, but it succeeded.");
}

async function expectTransactionFailure(
  steps: Array<{ text: string; params?: unknown[] }>,
): Promise<{ code: string | undefined; message: string }> {
  const conn = await client.pool.connect();
  try {
    await conn.query("begin");
    for (const step of steps) {
      await conn.query(step.text, step.params ?? []);
    }
    await conn.query("commit");
  } catch (error) {
    await conn.query("rollback").catch(() => {});
    const pgError = error as { code?: string; message?: string };
    return { code: pgError.code, message: pgError.message ?? "" };
  } finally {
    conn.release();
  }
  throw new Error("Expected the transaction to fail, but it succeeded.");
}

function validEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: SOURCE_A_ID,
    snapshotId: SNAPSHOT_A_ID,
    url: "https://example.invalid/claims-source-a#import-fixture",
    quote: "Fixture import quote",
    locator: "line 1",
    seenAt: "2026-03-12T10:00:00.000Z",
    ...overrides,
  };
}

function record(
  claimKey: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    claimKey,
    subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
    value: { fixture: true, claimKey },
    notes: `Fixture import note for ${claimKey}`,
    evidence: [validEvidence({ quote: `Fixture quote for ${claimKey}` })],
    ...overrides,
  };
}

function importFile(records: unknown[], format: ClaimImportFormat = "json"): string {
  const document = { schemaVersion: 1, kind: "claims", records };
  return format === "json" ? JSON.stringify(document) : stringifyYaml(document);
}

function applyOptions(overrides: Partial<{ accountId: string; idempotencyKey: string }> = {}) {
  return { accountId: ACCOUNT_ID, idempotencyKey: randomUUID(), ...overrides };
}

function expectReport(result: ClaimImportFileResult): ClaimImportReport {
  if (!result.ok) {
    throw new Error(`Expected an import report, got file error: ${JSON.stringify(result)}`);
  }
  return result.report;
}

function rowAt(report: ClaimImportReport, rowNumber: number): ClaimImportRowReport {
  const row = report.rows.find((item) => item.rowNumber === rowNumber);
  if (!row) {
    throw new Error(`Expected row ${rowNumber} in the import report.`);
  }
  return row;
}

async function claimsWithKeyPrefix(prefix: string): Promise<
  Array<{
    id: string;
    claim_key: string;
    confidence: string;
    verified_at: string | null;
    verified_by: string | null;
    needs_review: boolean;
    notes: string | null;
    value: unknown;
    item_revision_id: string | null;
    faction_revision_id: string | null;
    created_at: string;
  }>
> {
  return q(
    `select id, claim_key, confidence, verified_at, verified_by, needs_review, notes, value,
            item_revision_id, faction_revision_id, created_at
       from claims
      where claim_key like $1
      order by claim_key`,
    [`${prefix}%`],
  );
}

beforeAll(async () => {
  client = await createTestClient();
  await resetTestDatabase(client);
  await applyMigrations(client);
  const seed = await q1<{ id: string }>("select id from sources where code = $1", [
    MANUAL_OWNER_OBSERVATION_CODE,
  ]);
  seedSourceId = seed.id;

  await q(
    `insert into accounts (id, email, password_hash, display_name, created_at, updated_at)
     values
       ($1, 'imports-fixture-owner@example.invalid', 'fixture-password-hash-a', 'Imports fixture owner', now(), now()),
       ($2, 'imports-fixture-other@example.invalid', 'fixture-password-hash-b', 'Imports fixture other', now(), now())`,
    [ACCOUNT_ID, ACCOUNT_B_ID],
  );

  // Synthetic import fixtures only (example.invalid URLs, test slugs).
  await q(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active, created_at, updated_at)
     values
       ($1, 'imports_fixture_source_a', 'Imports fixture source A', 'https://example.invalid/claims-source-a',
        'official_site', 1, '{}'::jsonb, true, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z'),
       ($2, 'imports_fixture_source_b', 'Imports fixture source B', 'https://example.invalid/claims-source-b',
        'community_guide', 3, '{}'::jsonb, true, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z'),
       ($3, 'imports_fixture_source_inactive', 'Imports fixture source inactive', 'https://example.invalid/claims-source-inactive',
        'wiki', 2, '{}'::jsonb, false, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`,
    [SOURCE_A_ID, SOURCE_B_ID, SOURCE_INACTIVE_ID],
  );
  await q(
    `insert into source_snapshots
       (id, source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text,
        idempotency_key, created_at)
     values
       ($1, $2, '2026-03-10T08:00:00Z', 'https://example.invalid/claims-source-a', 200, 'fixture-imports-hash-a',
        $4, 'Fixture import snapshot A text', 'fixture:imports:snap:a', '2026-03-10T08:00:00Z'),
       ($3, $5, '2026-03-11T08:00:00Z', 'https://example.invalid/claims-source-b', 200, 'fixture-imports-hash-b',
        $4, 'Fixture import snapshot B text', 'fixture:imports:snap:b', '2026-03-11T08:00:00Z')`,
    [SNAPSHOT_A_ID, SOURCE_A_ID, SNAPSHOT_B_ID, SECRET_RAW_KEY, SOURCE_B_ID],
  );

  const item = await q1<{ id: string }>(
    "insert into items (slug, created_at) values ('it-imports-item', now()) returning id",
  );
  await q(
    `insert into item_revisions (id, item_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture import item')`,
    [ITEM_REVISION_ID, item.id, seedSourceId],
  );

  const faction = await q1<{ id: string }>(
    "insert into factions (code, created_at, updated_at) values ('it_imports_faction', now(), now()) returning id",
  );
  await q(
    `insert into faction_revisions (id, faction_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture import faction')`,
    [FACTION_REVISION_ID, faction.id, seedSourceId],
  );
});

afterAll(async () => {
  if (client) {
    await closeDbClient(client);
  }
});

describe("claims importer on PostgreSQL 18 (T-204)", () => {
  let singleClaimId = "";
  let singleEvidenceId = "";

  it("previews a mixed file: reports per-row results and writes nothing to the database", async () => {
    const content = importFile([
      record("it.import.preview.valid"),
      record("it.import.preview.noevidence", { evidence: [] }),
      record("it.import.preview.missingsource", {
        evidence: [
          validEvidence({
            sourceId: MISSING_SOURCE_ID,
            snapshotId: null,
            url: "https://example.invalid/claims-source-missing",
            quote: "Fixture missing source quote",
          }),
        ],
      }),
    ]);
    const report = expectReport(await previewClaimsImport(client, content, "json"));
    expect(report.mode).toBe("preview");
    expect(report.total).toBe(3);
    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(2);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3]);
    expect(report.rows.map((row) => row.status)).toEqual(["success", "failed", "failed"]);
    expect(report.rows.map((row) => row.claimKey)).toEqual([
      "it.import.preview.valid",
      "it.import.preview.noevidence",
      "it.import.preview.missingsource",
    ]);

    const validRow = rowAt(report, 1);
    expect(validRow.claimId).toBeNull();
    expect(validRow.issues).toEqual([]);

    const noEvidenceRow = rowAt(report, 2);
    expect(noEvidenceRow.claimId).toBeNull();
    expect(noEvidenceRow.issues).toEqual([
      {
        path: "evidence",
        code: "evidence_required",
        message: "At least one evidence item is required for each imported claim.",
      },
    ]);

    const missingSourceRow = rowAt(report, 3);
    expect(missingSourceRow.issues).toEqual([
      {
        path: "evidence[0].sourceId",
        code: "source_not_found",
        message: "Source does not exist.",
      },
    ]);

    expect(await claimsWithKeyPrefix("it.import.preview.")).toHaveLength(0);
    const evidenceCount = await q1<{ count: number }>(
      "select count(*)::int as count from claim_sources",
    );
    expect(evidenceCount.count).toBe(0);
  });

  it("imports a single valid record through createClaim with its evidence", async () => {
    const content = importFile([
      record("it.import.single", {
        value: { fixture: "single", amount: 3 },
        notes: "Fixture single import note",
        evidence: [
          validEvidence({
            snapshotId: SNAPSHOT_A_ID,
            quote: "Fixture single import quote",
            locator: "line 7",
          }),
        ],
      }),
    ]);
    const report = expectReport(await applyClaimsImport(client, content, "json", applyOptions()));
    expect(report.mode).toBe("apply");
    expect(report.total).toBe(1);
    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);

    const row = rowAt(report, 1);
    expect(row.status).toBe("success");
    expect(row.claimKey).toBe("it.import.single");
    expect(row.issues).toEqual([]);
    expect(typeof row.claimId).toBe("string");
    if (row.claimId === null) {
      return;
    }
    singleClaimId = row.claimId;

    const claimRow = await q1<{
      id: string;
      claim_key: string;
      confidence: string;
      verified_at: string | null;
      verified_by: string | null;
      needs_review: boolean;
      notes: string | null;
      value: unknown;
      item_revision_id: string | null;
      faction_revision_id: string | null;
    }>(
      `select id, claim_key, confidence, verified_at, verified_by, needs_review, notes, value,
              item_revision_id, faction_revision_id
         from claims where id = $1`,
      [singleClaimId],
    );
    expect(claimRow).toMatchObject({
      id: singleClaimId,
      claim_key: "it.import.single",
      confidence: "unconfirmed",
      verified_at: null,
      verified_by: null,
      needs_review: false,
      notes: "Fixture single import note",
      value: { fixture: "single", amount: 3 },
      item_revision_id: ITEM_REVISION_ID,
      faction_revision_id: null,
    });

    const evidenceRow = await q1<{
      id: string;
      claim_id: string;
      source_id: string;
      snapshot_id: string | null;
      url: string;
      quote: string | null;
      locator: string | null;
      seen_at: string | Date;
    }>(
      `select id, claim_id, source_id, snapshot_id, url, quote, locator, seen_at
         from claim_sources where claim_id = $1`,
      [singleClaimId],
    );
    singleEvidenceId = evidenceRow.id;
    expect(evidenceRow).toMatchObject({
      claim_id: singleClaimId,
      source_id: SOURCE_A_ID,
      snapshot_id: SNAPSHOT_A_ID,
      url: "https://example.invalid/claims-source-a#import-fixture",
      quote: "Fixture single import quote",
      locator: "line 7",
    });
    expect(new Date(evidenceRow.seen_at).toISOString()).toBe("2026-03-12T10:00:00.000Z");

    const detail = await getClaim(client, singleClaimId);
    expect(detail).not.toBeNull();
    expect(detail?.confidence).toBe("unconfirmed");
    expect(detail?.evidence).toHaveLength(1);
    expect(detail?.evidence[0]).toMatchObject({
      sourceId: SOURCE_A_ID,
      snapshotId: SNAPSHOT_A_ID,
      quote: "Fixture single import quote",
      locator: "line 7",
    });

    // Importing claims never writes history, audit, monitor jobs or job runs.
    for (const table of ["claim_history", "audit_log", "monitor_jobs", "job_runs"]) {
      const count = await q1<{ count: number }>(`select count(*)::int as count from ${table}`);
      expect(count.count, table).toBe(0);
    }
  });

  it("imports multiple valid records across subject types from a YAML file", async () => {
    const content = importFile(
      [
        record("it.import.multi.item"),
        record("it.import.multi.faction", {
          subject: { type: "faction_revision_id", revisionId: FACTION_REVISION_ID },
          value: { fixture: "faction" },
        }),
        record("it.import.multi.sourceb", {
          evidence: [
            validEvidence({
              sourceId: SOURCE_B_ID,
              snapshotId: SNAPSHOT_B_ID,
              url: "https://example.invalid/claims-source-b#import-fixture",
              quote: "Fixture source B quote",
              seenAt: "2026-03-11T08:00:00.000Z",
            }),
          ],
        }),
      ],
      "yaml",
    );
    const report = expectReport(await applyClaimsImport(client, content, "yaml", applyOptions()));
    expect(report.mode).toBe("apply");
    expect(report.total).toBe(3);
    expect(report.succeeded).toBe(3);
    expect(report.failed).toBe(0);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.status)).toEqual(["success", "success", "success"]);

    const claimIds = report.rows.map((row) => row.claimId);
    expect(claimIds.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(claimIds).size).toBe(3);

    const rows = await claimsWithKeyPrefix("it.import.multi.");
    expect(rows.map((row) => row.claim_key)).toEqual([
      "it.import.multi.faction",
      "it.import.multi.item",
      "it.import.multi.sourceb",
    ]);
    expect(rows.every((row) => row.confidence === "unconfirmed")).toBe(true);
    expect(rows.every((row) => row.verified_at === null && row.verified_by === null)).toBe(true);

    const factionRow = rows.find((row) => row.claim_key === "it.import.multi.faction");
    expect(factionRow?.faction_revision_id).toBe(FACTION_REVISION_ID);
    expect(factionRow?.item_revision_id).toBeNull();
    const itemRow = rows.find((row) => row.claim_key === "it.import.multi.item");
    expect(itemRow?.item_revision_id).toBe(ITEM_REVISION_ID);
    expect(itemRow?.faction_revision_id).toBeNull();

    const sourceBRow = rows.find((row) => row.claim_key === "it.import.multi.sourceb");
    const sourceBEvidence = await q1<{ source_id: string; snapshot_id: string | null }>(
      "select source_id, snapshot_id from claim_sources where claim_id = $1",
      [sourceBRow?.id],
    );
    expect(sourceBEvidence).toEqual({
      source_id: SOURCE_B_ID,
      snapshot_id: SNAPSHOT_B_ID,
    });
  });

  it("reports a missing source per row and still imports the neighboring valid records", async () => {
    const content = importFile([
      record("it.import.neighbor.first"),
      record("it.import.neighbor.missingsource", {
        evidence: [
          validEvidence({
            sourceId: MISSING_SOURCE_ID,
            snapshotId: null,
            url: "https://example.invalid/claims-source-missing",
            quote: "Fixture neighbor missing source quote",
          }),
        ],
      }),
      record("it.import.neighbor.last"),
    ]);
    const report = expectReport(await applyClaimsImport(client, content, "json", applyOptions()));
    expect(report.total).toBe(3);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(1);
    expect(report.notProcessed).toBe(0);
    expect(report.rows.map((row) => row.status)).toEqual(["success", "failed", "success"]);
    expect(report.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3]);

    const failedRow = rowAt(report, 2);
    expect(failedRow.claimId).toBeNull();
    expect(failedRow.claimKey).toBe("it.import.neighbor.missingsource");
    expect(failedRow.issues).toEqual([
      {
        path: "evidence[0].sourceId",
        code: "source_not_found",
        message: "Source does not exist.",
      },
    ]);

    const rows = await claimsWithKeyPrefix("it.import.neighbor.");
    expect(rows.map((row) => row.claim_key)).toEqual([
      "it.import.neighbor.first",
      "it.import.neighbor.last",
    ]);
    expect(rows.every((row) => row.confidence === "unconfirmed")).toBe(true);

    const missingEvidence = await q("select id from claim_sources where url = $1", [
      "https://example.invalid/claims-source-missing",
    ]);
    expect(missingEvidence).toHaveLength(0);
  });

  it("reports a missing revision, a snapshot of another source and a missing snapshot per row", async () => {
    const content = importFile([
      record("it.import.ref.missingrevision", {
        subject: { type: "item_revision_id", revisionId: MISSING_REVISION_ID },
      }),
      record("it.import.ref.othersnapshot", {
        evidence: [
          validEvidence({
            sourceId: SOURCE_A_ID,
            snapshotId: SNAPSHOT_B_ID,
            url: "https://example.invalid/claims-source-a#other-snapshot",
            quote: "Fixture other source snapshot quote",
          }),
        ],
      }),
      record("it.import.ref.missingsnapshot", {
        evidence: [
          validEvidence({
            sourceId: SOURCE_A_ID,
            snapshotId: MISSING_SNAPSHOT_ID,
            url: "https://example.invalid/claims-source-a#missing-snapshot",
            quote: "Fixture missing snapshot quote",
          }),
        ],
      }),
    ]);
    const report = expectReport(await applyClaimsImport(client, content, "json", applyOptions()));
    expect(report.total).toBe(3);
    expect(report.succeeded).toBe(0);
    expect(report.failed).toBe(3);
    expect(report.notProcessed).toBe(0);
    expect(report.rows.map((row) => row.status)).toEqual(["failed", "failed", "failed"]);

    expect(rowAt(report, 1).issues).toEqual([
      {
        path: "subject.revisionId",
        code: "subject_not_found",
        message: "Subject revision does not exist.",
      },
    ]);
    expect(rowAt(report, 2).issues).toEqual([
      {
        path: "evidence[0].snapshotId",
        code: "snapshot_source_mismatch",
        message: "Snapshot belongs to a different source.",
      },
    ]);
    expect(rowAt(report, 3).issues).toEqual([
      {
        path: "evidence[0].snapshotId",
        code: "snapshot_not_found",
        message: "Snapshot does not exist.",
      },
    ]);

    expect(await claimsWithKeyPrefix("it.import.ref.")).toHaveLength(0);
  });

  it("does not leave a claim or partial evidence when one evidence item of the record fails", async () => {
    const before = await q1<{ count: number }>("select count(*)::int as count from claim_sources");
    const content = importFile([
      record("it.import.partial", {
        evidence: [
          validEvidence({
            snapshotId: SNAPSHOT_A_ID,
            url: "https://example.invalid/claims-source-a#partial-valid",
            quote: "Fixture partial valid evidence",
          }),
          validEvidence({
            snapshotId: SNAPSHOT_B_ID,
            url: "https://example.invalid/claims-source-a#partial-invalid",
            quote: "Fixture partial invalid evidence",
          }),
        ],
      }),
    ]);
    const report = expectReport(await applyClaimsImport(client, content, "json", applyOptions()));
    expect(report.total).toBe(1);
    expect(report.succeeded).toBe(0);
    expect(report.failed).toBe(1);
    expect(rowAt(report, 1).issues).toEqual([
      {
        path: "evidence[1].snapshotId",
        code: "snapshot_source_mismatch",
        message: "Snapshot belongs to a different source.",
      },
    ]);

    expect(await claimsWithKeyPrefix("it.import.partial")).toHaveLength(0);
    const after = await q1<{ count: number }>("select count(*)::int as count from claim_sources");
    expect(after.count).toBe(before.count);
    const partialEvidence = await q(
      "select id from claim_sources where url like 'https://example.invalid/claims-source-a#partial-%'",
    );
    expect(partialEvidence).toHaveLength(0);
  });

  it("never imports a non-unconfirmed confidence: all five values are rejected per row", async () => {
    const confidences = [
      "verified_official",
      "verified_multi",
      "community",
      "disputed",
      "outdated",
    ];
    const content = importFile(
      confidences.map((confidence) => record(`it.import.confidence.${confidence}`, { confidence })),
    );
    const report = expectReport(await applyClaimsImport(client, content, "json", applyOptions()));
    expect(report.total).toBe(5);
    expect(report.succeeded).toBe(0);
    expect(report.failed).toBe(5);
    expect(report.notProcessed).toBe(0);
    for (const [index, confidence] of confidences.entries()) {
      const row = rowAt(report, index + 1);
      expect(row.status, confidence).toBe("failed");
      expect(row.claimId, confidence).toBeNull();
      expect(row.issues, confidence).toHaveLength(1);
      expect(row.issues[0], confidence).toMatchObject({
        path: "confidence",
        code: "confidence_review_required",
      });
      expect(row.issues[0]?.message, confidence).toContain(
        `confidence "${confidence}" cannot be set when creating a claim`,
      );
    }
    expect(await claimsWithKeyPrefix("it.import.confidence.")).toHaveLength(0);
  });

  it("continues after bad records and imports every valid record independently from a YAML file", async () => {
    const secretValue = "fixture-import-secret-value-must-not-leak";
    const content = importFile(
      [
        record("it.import.mixed.badconfidence", { confidence: "verified_official" }),
        record("it.import.mixed.goodone"),
        record("it.import.mixed.unknownfield", { extraField: secretValue }),
        record("it.import.mixed.badsubject", {
          subject: { type: "quest_id", revisionId: ITEM_REVISION_ID },
        }),
        record("it.import.mixed.missingrevision", {
          subject: { type: "item_revision_id", revisionId: MISSING_REVISION_ID },
        }),
        record("it.import.mixed.goodtwo"),
      ],
      "yaml",
    );
    const report = expectReport(await applyClaimsImport(client, content, "yaml", applyOptions()));
    expect(report.total).toBe(6);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(4);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(report.rows.map((row) => row.status)).toEqual([
      "failed",
      "success",
      "failed",
      "failed",
      "failed",
      "success",
    ]);
    expect(report.rows.map((row) => row.claimKey)).toEqual([
      "it.import.mixed.badconfidence",
      "it.import.mixed.goodone",
      "it.import.mixed.unknownfield",
      "it.import.mixed.badsubject",
      "it.import.mixed.missingrevision",
      "it.import.mixed.goodtwo",
    ]);

    expect(rowAt(report, 1).issues[0]).toMatchObject({
      path: "confidence",
      code: "confidence_review_required",
    });
    expect(rowAt(report, 3).issues).toEqual([
      {
        path: "extraField",
        code: "unknown_field",
        message: 'Unknown field "extraField".',
      },
    ]);
    expect(rowAt(report, 4).issues[0]).toMatchObject({
      path: "subject.type",
      code: "invalid_subject_type",
    });
    expect(rowAt(report, 5).issues).toEqual([
      {
        path: "subject.revisionId",
        code: "subject_not_found",
        message: "Subject revision does not exist.",
      },
    ]);

    // The report never echoes record values or secrets.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain(SECRET_RAW_KEY);

    const rows = await claimsWithKeyPrefix("it.import.mixed.");
    expect(rows.map((row) => row.claim_key)).toEqual([
      "it.import.mixed.goodone",
      "it.import.mixed.goodtwo",
    ]);
    expect(rows.every((row) => row.confidence === "unconfirmed")).toBe(true);
    const goodOneId = rowAt(report, 2).claimId;
    const goodTwoId = rowAt(report, 6).claimId;
    expect(goodOneId).toBe(rows[0]?.id);
    expect(goodTwoId).toBe(rows[1]?.id);
  });

  it("enforces manual_owner_observation evidence rules per row", async () => {
    const content = importFile([
      record("it.import.manual.quote", {
        evidence: [
          {
            sourceId: seedSourceId,
            snapshotId: null,
            url: MANUAL_OWNER_OBSERVATION_URL,
            quote: "Fixture owner observation quote",
            locator: null,
            seenAt: null,
          },
        ],
      }),
      record("it.import.manual.badurl", {
        evidence: [
          {
            sourceId: seedSourceId,
            snapshotId: null,
            url: "https://example.invalid/manual-not-allowed",
            quote: "Fixture owner observation quote",
            locator: null,
            seenAt: null,
          },
        ],
      }),
      record("it.import.manual.nodescription", {
        evidence: [
          {
            sourceId: seedSourceId,
            snapshotId: null,
            url: MANUAL_OWNER_OBSERVATION_URL,
            quote: null,
            locator: null,
            seenAt: null,
          },
        ],
      }),
      record("it.import.manual.locator", {
        evidence: [
          {
            sourceId: seedSourceId,
            snapshotId: null,
            url: MANUAL_OWNER_OBSERVATION_URL,
            quote: null,
            locator: "Inventory screen, second tab",
            seenAt: null,
          },
        ],
      }),
      record("it.import.manual.wrongsource", {
        evidence: [
          {
            sourceId: SOURCE_A_ID,
            snapshotId: null,
            url: MANUAL_OWNER_OBSERVATION_URL,
            quote: "Fixture owner observation quote",
            locator: null,
            seenAt: null,
          },
        ],
      }),
    ]);
    const report = expectReport(await applyClaimsImport(client, content, "json", applyOptions()));
    expect(report.total).toBe(5);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(3);
    expect(report.notProcessed).toBe(0);
    expect(report.rows.map((row) => row.status)).toEqual([
      "success",
      "failed",
      "failed",
      "success",
      "failed",
    ]);

    expect(rowAt(report, 2).issues).toEqual([
      {
        path: "evidence[0].url",
        code: "manual_source_url_mismatch",
        message: `Manual owner observation evidence URL must be exactly ${MANUAL_OWNER_OBSERVATION_URL}.`,
      },
    ]);
    expect(rowAt(report, 3).issues).toEqual([
      {
        path: "evidence[0]",
        code: "manual_observation_description_required",
        message:
          "Manual owner observation evidence requires a non-empty quote or locator describing what was observed.",
      },
    ]);
    expect(rowAt(report, 5).issues).toEqual([
      {
        path: "evidence[0].url",
        code: "manual_url_requires_manual_source",
        message: "Manual observation URL is only allowed for the manual_owner_observation source.",
      },
    ]);

    const rows = await claimsWithKeyPrefix("it.import.manual.");
    expect(rows.map((row) => row.claim_key)).toEqual([
      "it.import.manual.locator",
      "it.import.manual.quote",
    ]);
    expect(rows.every((row) => row.confidence === "unconfirmed")).toBe(true);

    const locatorRow = rows.find((row) => row.claim_key === "it.import.manual.locator");
    const locatorEvidence = await q1<{
      source_id: string;
      url: string;
      quote: string | null;
      locator: string | null;
      seen_at: string | Date | null;
    }>("select source_id, url, quote, locator, seen_at from claim_sources where claim_id = $1", [
      locatorRow?.id,
    ]);
    expect(locatorEvidence).toMatchObject({
      source_id: seedSourceId,
      url: MANUAL_OWNER_OBSERVATION_URL,
      quote: null,
      locator: "Inventory screen, second tab",
    });
    expect(locatorEvidence.seen_at).not.toBeNull();

    // Manual observation evidence never promotes confidence, and the seed
    // source stays untouched (no monitor jobs, same url/config/activity).
    const seed = await q1<{ url: string; fetch_config: unknown; is_active: boolean; code: string }>(
      "select url, fetch_config, is_active, code from sources where id = $1",
      [seedSourceId],
    );
    expect(seed).toEqual({
      url: MANUAL_OWNER_OBSERVATION_URL,
      fetch_config: { manual: true },
      is_active: true,
      code: MANUAL_OWNER_OBSERVATION_CODE,
    });
    const jobs = await q1<{ count: number }>(
      "select count(*)::int as count from monitor_jobs where source_id = $1",
      [seedSourceId],
    );
    expect(jobs.count).toBe(0);
  });

  it("keeps append-only constraints and database triggers as the final protection after import", async () => {
    expect(singleClaimId).not.toBe("");
    expect(singleEvidenceId).not.toBe("");

    const updateError = await expectPgError(
      q("update claim_sources set url = 'https://example.invalid/changed' where id = $1", [
        singleEvidenceId,
      ]),
    );
    expect(updateError.code).toBe(CHECK_VIOLATION);
    expect(updateError.message).toMatch(/append-only/i);
    expect(updateError.message).toMatch(/UPDATE is not allowed/i);

    const deleteError = await expectPgError(
      q("delete from claim_sources where id = $1", [singleEvidenceId]),
    );
    expect(deleteError.code).toBe(CHECK_VIOLATION);
    expect(deleteError.message).toMatch(/append-only/i);
    expect(deleteError.message).toMatch(/DELETE is not allowed/i);

    // Imported claim and evidence stay exactly as written.
    const detail = await getClaim(client, singleClaimId);
    expect(detail?.confidence).toBe("unconfirmed");
    expect(detail?.evidence).toHaveLength(1);
    expect(detail?.evidence[0]?.id).toBe(singleEvidenceId);
    expect(detail?.evidence[0]?.url).toBe("https://example.invalid/claims-source-a#import-fixture");

    // Direct SQL cannot bypass the service-level confidence policy: a
    // non-unconfirmed claim without evidence is rejected by the DB trigger.
    const noEvidence = await expectTransactionFailure([
      {
        text: `insert into claims (claim_key, value, confidence, item_revision_id, created_at, updated_at)
               values ('it.import.direct.noevidence', '{}'::jsonb, 'verified_official', $1, now(), now())`,
        params: [ITEM_REVISION_ID],
      },
    ]);
    expect(noEvidence.code).toBe(CHECK_VIOLATION);
    expect(noEvidence.message).toMatch(/requires at least one claim_sources evidence row/i);

    // The snapshot/source consistency FK also holds for direct inserts.
    const snapshotFk = await expectTransactionFailure([
      {
        text: `insert into claims (claim_key, value, confidence, item_revision_id, created_at, updated_at)
               values ('it.import.direct.snapshotfk', '{}'::jsonb, 'unconfirmed', $1, now(), now())`,
        params: [ITEM_REVISION_ID],
      },
      {
        text: `insert into claim_sources (claim_id, source_id, snapshot_id, url, quote, seen_at)
               select id, $1, $2, 'https://example.invalid/claims-source-a#direct-fk', 'Fixture direct', now()
                 from claims where claim_key = 'it.import.direct.snapshotfk'`,
        params: [SOURCE_A_ID, SNAPSHOT_B_ID],
      },
    ]);
    expect(snapshotFk.code).toBe(FOREIGN_KEY_VIOLATION);
    expect(snapshotFk.message).toMatch(/claim_sources_snapshot_same_source_fk/i);

    // Direct promotion of a claim confirmed only by manual observation is
    // still rejected by the DB trigger (the review service is the only path).
    const manualOnly = await expectTransactionFailure([
      {
        text: `insert into claims (claim_key, value, confidence, item_revision_id, created_at, updated_at)
               values ('it.import.direct.manualonly', '{}'::jsonb, 'unconfirmed', $1, now(), now())`,
        params: [ITEM_REVISION_ID],
      },
      {
        text: `insert into claim_sources (claim_id, source_id, url, quote, seen_at)
               select id, $1, $2, 'Fixture manual observation', now()
                 from claims where claim_key = 'it.import.direct.manualonly'`,
        params: [seedSourceId, MANUAL_OWNER_OBSERVATION_URL],
      },
      {
        text: `update claims set confidence = 'verified_official'
                where claim_key = 'it.import.direct.manualonly'`,
      },
    ]);
    expect(manualOnly.code).toBe(CHECK_VIOLATION);
    expect(manualOnly.message).toMatch(/manual_owner_observation cannot have confidence/i);

    const rows = await q(
      `select id from claims
        where claim_key in
          ('it.import.direct.noevidence', 'it.import.direct.snapshotfk', 'it.import.direct.manualonly')`,
    );
    expect(rows).toHaveLength(0);
    const unchanged = await q1<{ confidence: string; verified_at: string | null }>(
      "select confidence, verified_at from claims where id = $1",
      [singleClaimId],
    );
    expect(unchanged).toEqual({ confidence: "unconfirmed", verified_at: null });
  });

  it("aborts safely on an unexpected infrastructure error and marks remaining rows not_processed", async () => {
    const content = importFile([
      record("it.import.infra.first"),
      record("it.import.infra.second"),
      record("it.import.infra.third"),
    ]);

    const failingApplyClient = {
      db: client.db,
      pool: {
        query: client.pool.query.bind(client.pool),
        connect: () =>
          Promise.reject(
            new Error(`connect ECONNREFUSED 127.0.0.1:55432 password=${SECRET_PASSWORD}`),
          ),
      },
    } as unknown as DbClient;

    const applyReport = expectReport(
      await applyClaimsImport(failingApplyClient, content, "json", applyOptions()),
    );
    expect(applyReport.mode).toBe("apply");
    expect(applyReport.total).toBe(3);
    expect(applyReport.succeeded).toBe(0);
    expect(applyReport.failed).toBe(1);
    expect(applyReport.notProcessed).toBe(2);
    expect(applyReport.aborted).toBe(true);
    expect(applyReport.rows.map((row) => row.status)).toEqual([
      "failed",
      "not_processed",
      "not_processed",
    ]);
    expect(applyReport.rows.map((row) => row.claimId)).toEqual([null, null, null]);
    expect(rowAt(applyReport, 1).issues).toEqual([
      {
        path: "",
        code: "internal",
        message: "The record could not be processed because of an internal error.",
      },
    ]);
    expect(rowAt(applyReport, 2).issues).toEqual([]);
    expect(rowAt(applyReport, 3).issues).toEqual([]);

    const applySerialized = JSON.stringify(applyReport);
    expect(applySerialized).not.toContain(SECRET_PASSWORD);
    expect(applySerialized).not.toContain("ECONNREFUSED");
    expect(applySerialized).not.toContain("at ");
    expect(applySerialized).not.toMatch(/stack/i);

    // Preview uses only read queries; a failing query aborts the same way.
    const failingPreviewClient = {
      db: client.db,
      pool: {
        query: () => Promise.reject(new Error(`query failed password=${SECRET_PASSWORD}`)),
        connect: client.pool.connect.bind(client.pool),
      },
    } as unknown as DbClient;
    const previewReport = expectReport(
      await previewClaimsImport(failingPreviewClient, content, "json"),
    );
    expect(previewReport.mode).toBe("preview");
    expect(previewReport.total).toBe(3);
    expect(previewReport.succeeded).toBe(0);
    expect(previewReport.failed).toBe(1);
    expect(previewReport.notProcessed).toBe(2);
    expect(previewReport.aborted).toBe(true);
    expect(previewReport.rows.map((row) => row.status)).toEqual([
      "failed",
      "not_processed",
      "not_processed",
    ]);
    const previewSerialized = JSON.stringify(previewReport);
    expect(previewSerialized).not.toContain(SECRET_PASSWORD);
    expect(previewSerialized).not.toMatch(/stack/i);

    // The real database was never written by the aborted runs.
    expect(await claimsWithKeyPrefix("it.import.infra.")).toHaveLength(0);
  });

  it("returns file-level errors for an invalid file, unsupported version and oversized file", async () => {
    const before = await q1<{ count: number }>("select count(*)::int as count from claims");
    const invalidJson = await applyClaimsImport(client, "{ not json", "json", applyOptions());
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.error).toBe("invalid_file");
      expect(invalidJson.issues[0]).toMatchObject({ path: "", code: "invalid_file" });
    }

    const unsupportedVersion = await applyClaimsImport(
      client,
      JSON.stringify({ schemaVersion: 2, kind: "claims", records: [] }),
      "json",
      applyOptions(),
    );
    expect(unsupportedVersion.ok).toBe(false);
    if (!unsupportedVersion.ok) {
      expect(unsupportedVersion.error).toBe("invalid_file");
      expect(unsupportedVersion.issues).toEqual([
        {
          path: "schemaVersion",
          code: "unsupported_schema_version",
          message: "Unsupported schemaVersion; only version 1 is supported.",
        },
      ]);
    }

    const tooLarge = await previewClaimsImport(client, "x".repeat(256 * 1024 + 1), "json");
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.error).toBe("file_too_large");
      expect(tooLarge.issues[0]?.code).toBe("file_too_large");
    }

    const wrongKind = await previewClaimsImport(
      client,
      JSON.stringify({ schemaVersion: 1, kind: "sources", records: [] }),
      "json",
    );
    expect(wrongKind.ok).toBe(false);
    if (!wrongKind.ok) {
      expect(wrongKind.issues).toEqual([
        {
          path: "kind",
          code: "invalid_kind",
          message: 'kind must be "claims".',
        },
      ]);
    }

    // File-level errors never write to the database.
    const after = await q1<{ count: number }>("select count(*)::int as count from claims");
    expect(after.count).toBe(before.count);
  });

  it("never reports failed for a committed claim and rolls back a readback failure before COMMIT", async () => {
    const content = importFile([
      record("it.import.readback.first"),
      record("it.import.readback.fail"),
      record("it.import.readback.third"),
    ]);

    const state = { readbackCalls: 0 };
    const failingReadbackClient = wrapConnectionClient((sql, realQuery) => {
      if (/from claims c where c\.id = \$1/.test(sql)) {
        state.readbackCalls += 1;
        if (state.readbackCalls === 2) {
          return Promise.reject(
            new Error(`simulated readback failure password=${SECRET_PASSWORD}`),
          );
        }
      }
      return realQuery();
    });

    const options = applyOptions();
    const result = await applyClaimsImport(failingReadbackClient, content, "json", options);
    const report = expectReport(result);
    expect(report.mode).toBe("apply");
    expect(report.aborted).toBe(true);
    expect(report.total).toBe(3);
    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.notProcessed).toBe(1);
    expect(report.rows.map((row) => row.status)).toEqual(["success", "failed", "not_processed"]);
    expect(report.rows.map((row) => row.claimId)).toEqual([expect.any(String), null, null]);

    const committedRow = rowAt(report, 1);
    expect(committedRow.claimKey).toBe("it.import.readback.first");
    expect(committedRow.issues).toEqual([]);
    const committedClaimId = committedRow.claimId;
    expect(typeof committedClaimId).toBe("string");
    const committedDetail = await getClaim(client, committedClaimId ?? "");
    expect(committedDetail).not.toBeNull();
    expect(committedDetail?.claimKey).toBe("it.import.readback.first");
    expect(committedDetail?.evidence).toHaveLength(1);

    const failedRowReport = rowAt(report, 2);
    expect(failedRowReport.claimKey).toBe("it.import.readback.fail");
    expect(failedRowReport.issues).toEqual([
      {
        path: "",
        code: "internal",
        message: "The record could not be processed because of an internal error.",
      },
    ]);
    expect(rowAt(report, 3).issues).toEqual([]);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SECRET_PASSWORD);
    expect(serialized).not.toMatch(/stack/i);

    // The failed record left neither a claim nor evidence behind: its whole
    // transaction rolled back before COMMIT.
    const rows = await claimsWithKeyPrefix("it.import.readback.");
    expect(rows.map((row) => row.claim_key)).toEqual(["it.import.readback.first"]);
    expect(rows[0]?.id).toBe(committedClaimId);
    const rolledBackEvidence = await q("select id from claim_sources where quote = $1", [
      "Fixture quote for it.import.readback.fail",
    ]);
    expect(rolledBackEvidence).toHaveLength(0);
    const thirdEvidence = await q("select id from claim_sources where quote = $1", [
      "Fixture quote for it.import.readback.third",
    ]);
    expect(thirdEvidence).toHaveLength(0);

    const operation = await q1<{ id: string; status: string; report: unknown }>(
      "select id, status, report from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [options.accountId, options.idempotencyKey],
    );
    expect(operation.status).toBe("aborted");
    expect(operation.report).toEqual(report);

    // A retry with the same key and digest returns the stored aborted report
    // and does not import the already committed first claim again.
    const retry = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(retry).toEqual(report);
    expect(await claimsWithKeyPrefix("it.import.readback.")).toHaveLength(1);
  });

  it("returns the stored report for a retry with the same key and digest and rejects a different digest", async () => {
    const content = importFile([record("it.import.idem.one"), record("it.import.idem.two")]);
    const options = applyOptions();
    const first = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(first.succeeded).toBe(2);
    expect(first.aborted).toBe(false);
    const firstIds = first.rows.map((row) => row.claimId);
    expect(firstIds.every((id) => typeof id === "string" && id.length > 0)).toBe(true);

    // Retry (lost HTTP response, page reload): identical report, no new claims.
    const retry = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(retry).toEqual(first);
    expect(retry.rows.map((row) => row.claimId)).toEqual(firstIds);
    expect(await claimsWithKeyPrefix("it.import.idem.")).toHaveLength(2);

    // Same key, different file content: rejected as a conflict, nothing written.
    const differentContent = importFile([
      record("it.import.idem.one"),
      record("it.import.idem.other"),
    ]);
    const conflict = await applyClaimsImport(client, differentContent, "json", options);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error).toBe("idempotency_conflict");
      expect(conflict.issues).toEqual([
        {
          path: "idempotencyKey",
          code: "idempotency_conflict",
          message: CLAIM_IMPORT_IDEMPOTENCY_CONFLICT_MESSAGE,
        },
      ]);
    }
    expect(await claimsWithKeyPrefix("it.import.idem.")).toHaveLength(2);

    // The stored operation keeps the original digest and report.
    const operation = await q1<{ id: string; status: string; request_digest: string }>(
      "select id, status, request_digest from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [options.accountId, options.idempotencyKey],
    );
    expect(operation.status).toBe("completed");
    expect(operation.request_digest).toBe(claimImportRequestDigest("json", content));

    // Uppercase spelling of the same UUID resolves to the same operation.
    const upperRetry = expectReport(
      await applyClaimsImport(client, content, "json", {
        accountId: options.accountId,
        idempotencyKey: options.idempotencyKey.toUpperCase(),
      }),
    );
    expect(upperRetry).toEqual(first);
    expect(await claimsWithKeyPrefix("it.import.idem.")).toHaveLength(2);

    const recordedRows = await q1<{ count: number }>(
      "select count(*)::int as count from claim_import_operation_rows where operation_id = $1",
      [operation.id],
    );
    expect(recordedRows.count).toBe(2);
  });

  it("serializes concurrent applies with the same key so only one import runs", async () => {
    const content = importFile([
      record("it.import.concurrent.one"),
      record("it.import.concurrent.two"),
      record("it.import.concurrent.three"),
    ]);
    const options = applyOptions();
    const [firstResult, secondResult] = await Promise.all([
      applyClaimsImport(client, content, "json", options),
      applyClaimsImport(client, content, "json", options),
    ]);
    const first = expectReport(firstResult);
    const second = expectReport(secondResult);
    expect(first.succeeded).toBe(3);
    expect(first.aborted).toBe(false);
    expect(second).toEqual(first);
    expect(await claimsWithKeyPrefix("it.import.concurrent.")).toHaveLength(3);
    const operationCount = await q1<{ count: number }>(
      "select count(*)::int as count from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [options.accountId, options.idempotencyKey],
    );
    expect(operationCount.count).toBe(1);
  });

  it("binds the idempotency key to the owner account and validates its format", async () => {
    const content = importFile([record("it.import.account.one")]);
    const options = applyOptions();
    const first = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(first.succeeded).toBe(1);
    expect(await claimsWithKeyPrefix("it.import.account.")).toHaveLength(1);

    // Same key and file under another account is a separate operation.
    const otherAccount = expectReport(
      await applyClaimsImport(client, content, "json", {
        accountId: ACCOUNT_B_ID,
        idempotencyKey: options.idempotencyKey,
      }),
    );
    expect(otherAccount.succeeded).toBe(1);
    expect(otherAccount.rows[0]?.claimId).not.toBe(first.rows[0]?.claimId);
    expect(await claimsWithKeyPrefix("it.import.account.")).toHaveLength(2);

    // The first account still replays its own stored report.
    const replay = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(replay).toEqual(first);
    expect(await claimsWithKeyPrefix("it.import.account.")).toHaveLength(2);

    // Invalid key: rejected before any database work.
    const invalid = await applyClaimsImport(client, content, "json", {
      accountId: ACCOUNT_ID,
      idempotencyKey: "not-a-uuid",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toBe("invalid_file");
      expect(invalid.issues).toEqual([
        {
          path: "idempotencyKey",
          code: "invalid_idempotency_key",
          message: "idempotencyKey must be a UUID string that identifies one apply operation.",
        },
      ]);
    }
  });

  it("resumes a partially completed operation without rewriting already saved rows", async () => {
    const content = importFile([
      record("it.import.resume.one"),
      record("it.import.resume.two"),
      record("it.import.resume.three"),
    ]);
    const options = applyOptions();
    const state = { readbackCalls: 0 };

    // Simulates a crash after the first record committed and the second
    // record failed while reading back its claim before COMMIT, while the
    // final operation update also fails: the operation stays `in_progress`.
    const crashingClient = wrapConnectionClient((sql, realQuery) => {
      if (/from claims c where c\.id = \$1/.test(sql)) {
        state.readbackCalls += 1;
        if (state.readbackCalls === 2) {
          return Promise.reject(new Error("simulated crash during readback"));
        }
      }
      if (sql.includes("update claim_import_operations")) {
        return Promise.reject(new Error("simulated crash during finalize"));
      }
      return realQuery();
    });

    const abortedReport = expectReport(
      await applyClaimsImport(crashingClient, content, "json", options),
    );
    expect(abortedReport.aborted).toBe(true);
    expect(abortedReport.rows.map((row) => row.status)).toEqual([
      "success",
      "failed",
      "not_processed",
    ]);
    const firstClaimId = rowAt(abortedReport, 1).claimId;
    expect(typeof firstClaimId).toBe("string");

    const midOperation = await q1<{ id: string; status: string; report: unknown }>(
      "select id, status, report from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [options.accountId, options.idempotencyKey],
    );
    expect(midOperation.status).toBe("in_progress");
    expect(midOperation.report).toBeNull();
    const midRows = await q(
      "select row_number, status, claim_id from claim_import_operation_rows where operation_id = $1 order by row_number",
      [midOperation.id],
    );
    expect(midRows).toEqual([{ row_number: 1, status: "success", claim_id: firstClaimId }]);
    expect((await claimsWithKeyPrefix("it.import.resume.")).map((row) => row.claim_key)).toEqual([
      "it.import.resume.one",
    ]);

    // Retry with the same key and digest resumes: row 1 is reused, rows 2 and 3
    // are imported once, and the operation is closed as completed.
    const recovered = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(recovered.aborted).toBe(false);
    expect(recovered.total).toBe(3);
    expect(recovered.succeeded).toBe(3);
    expect(recovered.failed).toBe(0);
    expect(recovered.notProcessed).toBe(0);
    expect(rowAt(recovered, 1).claimId).toBe(firstClaimId);
    const recoveredIds = recovered.rows.map((row) => row.claimId);
    expect(new Set(recoveredIds).size).toBe(3);
    expect(recoveredIds.every((id) => typeof id === "string" && id.length > 0)).toBe(true);

    const claims = await claimsWithKeyPrefix("it.import.resume.");
    expect(claims.map((row) => row.claim_key)).toEqual([
      "it.import.resume.one",
      "it.import.resume.three",
      "it.import.resume.two",
    ]);
    expect(claims[0]?.id).toBe(firstClaimId);

    const doneOperation = await q1<{ status: string; report: unknown }>(
      "select status, report from claim_import_operations where id = $1",
      [midOperation.id],
    );
    expect(doneOperation.status).toBe("completed");
    expect(doneOperation.report).toEqual(recovered);
    const finalRows = await q(
      "select row_number, status, claim_id from claim_import_operation_rows where operation_id = $1 order by row_number",
      [midOperation.id],
    );
    expect(finalRows.map((row) => row.row_number)).toEqual([1, 2, 3]);
    expect(finalRows.map((row) => row.claim_id)).toEqual(recoveredIds);

    // A further retry replays the stored completed report without new claims.
    const replay = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(replay).toEqual(recovered);
    expect(await claimsWithKeyPrefix("it.import.resume.")).toHaveLength(3);
  });

  it("recovers a committed claim when the COMMIT acknowledgement is lost", async () => {
    const content = importFile([record("it.import.acklost.one")]);
    const options = applyOptions();
    const state = { commitCalls: 0 };
    const lostAckClient = wrapConnectionClient((sql, realQuery) => {
      if (sql.trim().toLowerCase() === "commit") {
        state.commitCalls += 1;
        // First COMMIT belongs to reserveImportOperation; the second one is
        // the record transaction (claim + evidence + journal row).
        if (state.commitCalls === 2) {
          // PostgreSQL really commits, then the acknowledgement is lost.
          return realQuery().then(() => {
            throw new Error(`simulated lost COMMIT acknowledgement password=${SECRET_PASSWORD}`);
          });
        }
      }
      return realQuery();
    });

    const report = expectReport(await applyClaimsImport(lostAckClient, content, "json", options));
    expect(state.commitCalls).toBe(2);
    expect(report.mode).toBe("apply");
    expect(report.total).toBe(1);
    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.status)).toEqual(["success"]);
    expect(rowAt(report, 1).issues).toEqual([]);
    const claimId = rowAt(report, 1).claimId;
    expect(typeof claimId).toBe("string");
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SECRET_PASSWORD);
    expect(serialized).not.toMatch(/stack/i);

    // The real COMMIT persisted the claim, its evidence and exactly one
    // success journal row pointing at that claim.
    const claims = await claimsWithKeyPrefix("it.import.acklost.");
    expect(claims).toHaveLength(1);
    expect(claims[0]?.id).toBe(claimId);
    expect(claims[0]?.claim_key).toBe("it.import.acklost.one");
    const detail = await getClaim(client, claimId ?? "");
    expect(detail).not.toBeNull();
    expect(detail?.claimKey).toBe("it.import.acklost.one");
    expect(detail?.evidence).toHaveLength(1);
    expect(await q("select id from claim_sources where claim_id = $1", [claimId])).toHaveLength(1);

    const operation = await q1<{ id: string; status: string; report: unknown }>(
      "select id, status, report from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [options.accountId, options.idempotencyKey],
    );
    expect(operation.status).toBe("completed");
    expect(operation.report).toEqual(report);
    const journalRows = await q(
      "select row_number, claim_key, status, claim_id from claim_import_operation_rows where operation_id = $1",
      [operation.id],
    );
    expect(journalRows).toEqual([
      { row_number: 1, claim_key: "it.import.acklost.one", status: "success", claim_id: claimId },
    ]);

    // Retry with the same key and digest returns the same result without a
    // second claim, a second evidence row or a second journal row.
    const retry = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(retry).toEqual(report);
    expect(await claimsWithKeyPrefix("it.import.acklost.")).toHaveLength(1);
    expect(await q("select id from claim_sources where claim_id = $1", [claimId])).toHaveLength(1);
    expect(
      await q("select id from claim_import_operation_rows where operation_id = $1", [operation.id]),
    ).toHaveLength(1);
  });

  it("keeps the operation in_progress when the database is unavailable after an uncertain COMMIT", async () => {
    const content = importFile([record("it.import.outage.one")]);
    const options = applyOptions();
    const state = { commitCalls: 0, outage: false };
    const outageClient = wrapConnectionClient((sql, realQuery) => {
      if (state.outage) {
        return Promise.reject(new Error(`simulated database outage password=${SECRET_PASSWORD}`));
      }
      if (sql.trim().toLowerCase() === "commit") {
        state.commitCalls += 1;
        if (state.commitCalls === 2) {
          return realQuery().then(() => {
            state.outage = true;
            throw new Error(`simulated lost COMMIT acknowledgement password=${SECRET_PASSWORD}`);
          });
        }
      }
      return realQuery();
    });

    const pending = await applyClaimsImport(outageClient, content, "json", options);
    expect(pending.ok).toBe(false);
    if (pending.ok) {
      throw new Error("expected a retryable operation_pending error");
    }
    expect(pending.error).toBe("operation_pending");
    expect(pending.issues).toEqual([
      {
        path: "idempotencyKey",
        code: "operation_pending",
        message: CLAIM_IMPORT_OPERATION_PENDING_MESSAGE,
      },
    ]);
    const pendingSerialized = JSON.stringify(pending);
    expect(pendingSerialized).not.toContain(SECRET_PASSWORD);
    expect(pendingSerialized).not.toMatch(/stack/i);
    expect(pendingSerialized).not.toContain("failed");

    // The COMMIT really happened: claim, evidence and journal row exist, but
    // the operation was NOT closed with an invented aborted/failed report.
    const claims = await claimsWithKeyPrefix("it.import.outage.");
    expect(claims).toHaveLength(1);
    const claimId = claims[0]?.id;
    expect(typeof claimId).toBe("string");
    expect(claims[0]?.claim_key).toBe("it.import.outage.one");
    expect(await q("select id from claim_sources where claim_id = $1", [claimId])).toHaveLength(1);
    const midOperation = await q1<{ id: string; status: string; report: unknown }>(
      "select id, status, report from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [options.accountId, options.idempotencyKey],
    );
    expect(midOperation.status).toBe("in_progress");
    expect(midOperation.report).toBeNull();
    const journalRows = await q(
      "select row_number, claim_key, status, claim_id from claim_import_operation_rows where operation_id = $1",
      [midOperation.id],
    );
    expect(journalRows).toEqual([
      { row_number: 1, claim_key: "it.import.outage.one", status: "success", claim_id: claimId },
    ]);

    // Retry with the same key and digest recovers the real result from the
    // journal without creating a second claim or evidence row.
    const recovered = expectReport(await applyClaimsImport(client, content, "json", options));
    expect(recovered.aborted).toBe(false);
    expect(recovered.succeeded).toBe(1);
    expect(recovered.failed).toBe(0);
    expect(rowAt(recovered, 1).claimId).toBe(claimId);
    expect(await claimsWithKeyPrefix("it.import.outage.")).toHaveLength(1);
    expect(await q("select id from claim_sources where claim_id = $1", [claimId])).toHaveLength(1);
    const doneOperation = await q1<{ status: string; report: unknown }>(
      "select status, report from claim_import_operations where id = $1",
      [midOperation.id],
    );
    expect(doneOperation.status).toBe("completed");
    expect(doneOperation.report).toEqual(recovered);
  });

  it("aborts truthfully when COMMIT fails before reaching PostgreSQL", async () => {
    const content = importFile([record("it.import.commitfail.one")]);
    const options = applyOptions();
    const state = { commitCalls: 0 };
    const failingCommitClient = wrapConnectionClient((sql, realQuery) => {
      if (sql.trim().toLowerCase() === "commit") {
        state.commitCalls += 1;
        if (state.commitCalls === 2) {
          return Promise.reject(new Error(`simulated COMMIT failure password=${SECRET_PASSWORD}`));
        }
      }
      return realQuery();
    });

    const report = expectReport(
      await applyClaimsImport(failingCommitClient, content, "json", options),
    );
    expect(report.aborted).toBe(true);
    expect(report.rows.map((row) => row.status)).toEqual(["failed"]);
    expect(rowAt(report, 1).issues).toEqual([
      {
        path: "",
        code: "internal",
        message: "The record could not be processed because of an internal error.",
      },
    ]);
    expect(await claimsWithKeyPrefix("it.import.commitfail.")).toHaveLength(0);
    const operation = await q1<{ id: string; status: string; report: unknown }>(
      "select id, status, report from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [options.accountId, options.idempotencyKey],
    );
    expect(operation.status).toBe("aborted");
    expect(operation.report).toEqual(report);
    const journalRows = await q(
      "select row_number from claim_import_operation_rows where operation_id = $1",
      [operation.id],
    );
    expect(journalRows).toHaveLength(0);
  });
});

/**
 * Wraps pooled connections so a test can intercept `query` calls on the
 * dedicated Apply connection (for example to simulate a readback crash).
 */
function wrapConnectionClient(
  intercept: (sql: string, realQuery: () => Promise<unknown>) => Promise<unknown>,
): DbClient {
  return {
    db: client.db,
    pool: {
      query: client.pool.query.bind(client.pool),
      connect: async () => {
        const real = await client.pool.connect();
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === "query") {
              return (text: unknown, params?: unknown) => {
                const sql = typeof text === "string" ? text : "";
                const realQuery = () =>
                  (target.query as (t: unknown, p?: unknown) => Promise<unknown>).call(
                    target,
                    text,
                    params,
                  );
                return intercept(sql, realQuery);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    },
  } as unknown as DbClient;
}
