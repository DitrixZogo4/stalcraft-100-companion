import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "../src/client.ts";
import {
  findQuestDependencyCycles,
  isValidDataQualityUrl,
  runDataQualityChecks,
} from "../src/data-quality.ts";
import { applyMigrations } from "../src/migrations.ts";
import { createTestClient } from "./helpers.ts";

describe("data-quality URL validation", () => {
  it("accepts absolute HTTP(S) URLs without credentials", () => {
    expect(isValidDataQualityUrl("https://example.com/path?q=1")).toBe(true);
    expect(isValidDataQualityUrl("http://example.com")).toBe(true);
  });

  it("rejects malformed, non-HTTP, credential-bearing and whitespace URLs", () => {
    expect(isValidDataQualityUrl("javascript:alert(1)")).toBe(false);
    expect(isValidDataQualityUrl("ftp://example.com/file")).toBe(false);
    expect(isValidDataQualityUrl("https://user:pass@example.com")).toBe(false);
    expect(isValidDataQualityUrl("https://example.com/with space")).toBe(false);
    expect(isValidDataQualityUrl("not a URL")).toBe(false);
  });

  it("accepts the protected manual URL only when explicitly allowed", () => {
    expect(isValidDataQualityUrl("manual://owner-observation")).toBe(false);
    expect(isValidDataQualityUrl("manual://owner-observation", true)).toBe(true);
    expect(isValidDataQualityUrl("manual://other", true)).toBe(false);
  });
});

describe("data-quality quest dependency graph", () => {
  it("finds deterministic cycles across prerequisite and unlocks edges", () => {
    expect(
      findQuestDependencyCycles([
        { fromQuest: "quest-a", toQuest: "quest-b", relation: "prerequisite" },
        { fromQuest: "quest-b", toQuest: "quest-c", relation: "unlocks" },
        { fromQuest: "quest-c", toQuest: "quest-a", relation: "prerequisite" },
      ]),
    ).toEqual([["quest-a", "quest-b", "quest-c", "quest-a"]]);
  });

  it("ignores excludes and alternative relations and acyclic chains", () => {
    expect(
      findQuestDependencyCycles([
        { fromQuest: "quest-a", toQuest: "quest-b", relation: "prerequisite" },
        { fromQuest: "quest-b", toQuest: "quest-c", relation: "unlocks" },
        { fromQuest: "quest-c", toQuest: "quest-a", relation: "excludes" },
        { fromQuest: "quest-c", toQuest: "quest-a", relation: "alternative" },
      ]),
    ).toEqual([]);
  });

  it("handles long dependency paths without recursion", () => {
    const longChain = Array.from({ length: 2_500 }, (_, index) => ({
      fromQuest: "quest-" + index,
      toQuest: "quest-" + (index + 1),
      relation: "prerequisite",
    }));
    longChain.push({
      fromQuest: "quest-2500",
      toQuest: "quest-0",
      relation: "prerequisite",
    });
    expect(findQuestDependencyCycles(longChain)).toHaveLength(1);
  });
});

describe("data-quality SQL checks (PostgreSQL 18)", () => {
  let client: DbClient;

  beforeAll(async () => {
    client = await createTestClient();
    await applyMigrations(client);
  });

  afterAll(async () => {
    await closeDbClient(client);
  });

  it("reports evidence, URL, reference, dependency-cycle and status inconsistencies without mutating data", async () => {
    const connection = await client.pool.connect();
    try {
      await connection.query("BEGIN");
      const sourceResult = await connection.query<{ id: string }>(
        "select id::text as id from sources where code = 'manual_owner_observation' limit 1",
      );
      const seedSourceId = sourceResult.rows[0]?.id;
      expect(seedSourceId).toBeDefined();

      const invalidSourceA = await connection.query<{ id: string }>(
        "insert into sources (code, title, url, source_type, tier, created_at, updated_at) " +
          "values ('dq-source-a', 'Data-quality fixture A', 'ftp://invalid.example/source', " +
          "'official_site', 1, now(), now()) returning id::text as id",
      );
      const sourceAId = invalidSourceA.rows[0]!.id;
      const validSourceB = await connection.query<{ id: string }>(
        "insert into sources (code, title, url, source_type, tier, created_at, updated_at) " +
          "values ('dq-source-b', 'Data-quality fixture B', 'https://example.com/source', " +
          "'official_site', 1, now(), now()) returning id::text as id",
      );
      const sourceBId = validSourceB.rows[0]!.id;

      const questA = await connection.query<{ id: string }>(
        "insert into quests (slug, quest_type, side_scope, created_at, updated_at) " +
          "values ('dq-quest-a', 'main', 'any', now(), now()) returning id::text as id",
      );
      const questB = await connection.query<{ id: string }>(
        "insert into quests (slug, quest_type, side_scope, created_at, updated_at) " +
          "values ('dq-quest-b', 'main', 'any', now(), now()) returning id::text as id",
      );
      const questAId = questA.rows[0]!.id;
      const questBId = questB.rows[0]!.id;

      const revision = await connection.query<{ id: string }>(
        "insert into quest_revisions (quest_id, revision_no, title, source_id, created_at) " +
          "values ($1, 1, 'Data-quality fixture quest', $2, now()) returning id::text as id",
        [questAId, seedSourceId],
      );
      const questRevisionId = revision.rows[0]!.id;

      const unconfirmedClaim = await connection.query<{ id: string }>(
        "insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at) " +
          "values ('dq.unconfirmed', '{\"fixture\":true}'::jsonb, 'unconfirmed', $1, now(), now()) " +
          "returning id::text as id",
        [questRevisionId],
      );
      const elevatedClaim = await connection.query<{ id: string }>(
        "insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at) " +
          "values ('dq.elevated', '{\"fixture\":true}'::jsonb, 'community', $1, now(), now()) " +
          "returning id::text as id",
        [questRevisionId],
      );
      const invalidEvidenceClaim = await connection.query<{ id: string }>(
        "insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at) " +
          "values ('dq.invalid-evidence', '{\"fixture\":true}'::jsonb, 'unconfirmed', $1, now(), now()) " +
          "returning id::text as id",
        [questRevisionId],
      );

      await connection.query(
        "insert into claim_sources (claim_id, source_id, url, seen_at) " +
          "values ($1, $2, 'javascript:alert(1)', now())",
        [invalidEvidenceClaim.rows[0]!.id, sourceBId],
      );

      const manualEvidenceClaim = await connection.query<{ id: string }>(
        "insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at) " +
          "values ('dq.manual-evidence-url', '{\"fixture\":true}'::jsonb, 'unconfirmed', $1, now(), now()) " +
          "returning id::text as id",
        [questRevisionId],
      );

      const manualEvidence = await connection.query<{ id: string }>(
        "insert into claim_sources (claim_id, source_id, url, quote, seen_at) " +
          "values ($1, $2, 'https://example.com/manual-observation', " +
          "'Synthetic manual observation fixture.', now()) returning id::text as id",
        [manualEvidenceClaim.rows[0]!.id, seedSourceId],
      );

      // This fixture intentionally represents legacy/corrupt state so the
      // read-only quality report keeps detecting cycles even though the T-302
      // write trigger rejects all newly introduced active dependency cycles.
      await connection.query('ALTER TABLE quest_edges DISABLE TRIGGER quest_edges_acyclic_trg');
      await connection.query(
        "insert into quest_edges (from_quest_id, to_quest_id, relation, created_at) " +
          "values ($1, $2, 'prerequisite', now()), ($2, $1, 'unlocks', now())",
        [questAId, questBId],
      );
      await connection.query('ALTER TABLE quest_edges ENABLE TRIGGER quest_edges_acyclic_trg');

      const snapshot = await connection.query<{ id: string }>(
        "insert into source_snapshots " +
          "(source_id, fetched_at, url, http_status, content_hash, raw_object_key, idempotency_key, created_at) " +
          "values ($1, now(), 'https://example.com/snapshot', 200, repeat('a', 64), " +
          "'dq/fixture.json', 'dq-fixture-snapshot', now()) returning id::text as id",
        [sourceAId],
      );
      const mismatchedEvent = await connection.query<{ id: string }>(
        "insert into change_events (source_id, snapshot_id, severity, summary, detected_at, status) " +
          "values ($1, $2, 'info', 'Data-quality fixture mismatch', now(), 'new') " +
          "returning id::text as id",
        [sourceBId, snapshot.rows[0]!.id],
      );

      const jobRun = await connection.query<{ id: string }>(
        "insert into job_runs (job_type, started_at, status, created_at) " +
          "values ('other', now(), 'ok', now()) returning id::text as id",
      );
      await connection.query(
        "insert into monitor_jobs " +
          "(source_id, schedule_cron, last_run_id, last_run_at, created_at, updated_at) " +
          "values ($1, '0 0 * * *', $2, now(), now(), now())",
        [sourceBId, jobRun.rows[0]!.id],
      );
      const manualMonitorJob = await connection.query<{ id: string }>(
        "insert into monitor_jobs (source_id, schedule_cron, created_at, updated_at) " +
          "values ($1, '0 6 * * *', now(), now()) returning id::text as id",
        [seedSourceId],
      );
      const backupRun = await connection.query<{ id: string }>(
        "insert into backup_runs (backup_type, started_at, status) " +
          "values ('db_full', now(), 'error') returning id::text as id",
      );
      const reviewItem = await connection.query<{ id: string }>(
        "insert into review_items (reason, status, created_at, quest_id) " +
          "values ('Data-quality fixture invalid terminal status', 'resolved', now(), $1) " +
          "returning id::text as id",
        [questBId],
      );

      const report = await runDataQualityChecks(connection);
      expect(report.errorCount).toBeGreaterThanOrEqual(8);
      expect(report.warningCount).toBe(1);

      const issues = new Set(report.issues.map((entry) => entry.checkId));
      expect(issues).toContain("claim_missing_evidence");
      expect(issues).toContain("source_url_invalid");
      expect(issues).toContain("claim_evidence_url_invalid");
      expect(issues).toContain("change_event_snapshot_source_mismatch");
      expect(issues).toContain("monitor_job_last_run_mismatch");
      expect(issues).toContain("manual_observation_monitor_job_present");
      expect(issues).toContain("quest_dependency_cycle");
      expect(issues).toContain("review_item_status_inconsistent");
      expect(issues).toContain("job_run_status_inconsistent");
      expect(issues).toContain("backup_run_status_inconsistent");

      expect(
        report.issues.some(
          (entry) =>
            entry.entityId === unconfirmedClaim.rows[0]!.id && entry.severity === "warning",
        ),
      ).toBe(true);
      expect(
        report.issues.some(
          (entry) => entry.entityId === elevatedClaim.rows[0]!.id && entry.severity === "error",
        ),
      ).toBe(true);
      expect(report.issues.some((entry) => entry.entityId === mismatchedEvent.rows[0]!.id)).toBe(
        true,
      );
      expect(report.issues.some((entry) => entry.entityId === backupRun.rows[0]!.id)).toBe(true);
      expect(report.issues.some((entry) => entry.entityId === reviewItem.rows[0]!.id)).toBe(true);
      expect(
        report.issues.some(
          (entry) =>
            entry.checkId === "claim_evidence_url_invalid" &&
            entry.entityId === manualEvidence.rows[0]!.id,
        ),
      ).toBe(true);
      expect(
        report.issues.some(
          (entry) =>
            entry.checkId === "manual_observation_monitor_job_present" &&
            entry.entityId === manualMonitorJob.rows[0]!.id,
        ),
      ).toBe(true);
    } finally {
      await connection.query("ROLLBACK");
      connection.release();
    }
  });
});
