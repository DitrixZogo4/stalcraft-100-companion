import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { createChangeDetectDefinition } from "../../src/change-detect.ts";
import { loadWorkerConfig, type WorkerConfig } from "../../src/config.ts";
import { analyzeChangeEvent, createImpactAnalyzeDefinition } from "../../src/impact-analyze.ts";
import { CHANGE_DETECT_QUEUE, IMPACT_ANALYZE_QUEUE } from "../../src/queues.ts";
import { processTrackedJob } from "../../src/run-job.ts";
import {
  computeGuideContentHash,
  createGuideDraftVersion,
  createRevision,
  RevisionValidationError,
} from "../../src/revisions.ts";
import {
  getReviewItem,
  rejectReviewItem,
  resolveReviewItem,
  ReviewWorkflowError,
  startReviewItem,
} from "../../src/review-workflow.ts";
import { createPgBoss, createWorker } from "../../src/worker.ts";
import {
  createCapturingLogger,
  createTestClient,
  dropPgBossSchema,
  getTestDatabaseUrl,
  resetWorkerTestDatabase,
  waitFor,
} from "../helpers.ts";
import { insertTestSource, listJobRuns } from "./support.ts";

const BASE_TIME = new Date("2026-12-17T12:00:00.000Z");

describe("T-703 impact analysis, revisions and review workflow on PostgreSQL 18", () => {
  let client: DbClient;
  let testDatabaseUrl: string;
  let seedSourceId: string;
  let counter = 0;

  async function q<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const result = await client.pool.query<T>(text, params);
    return result.rows;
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

  async function captureError(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof Error) {
        const cause = (error as { cause?: unknown }).cause;
        const causeMessage = cause instanceof Error ? cause.message : "";
        return `${error.message} ${causeMessage}`;
      }
      return String(error);
    }
    throw new Error("Expected promise to reject");
  }

  function createWorkerConfig(overrides: Record<string, string> = {}): WorkerConfig {
    return loadWorkerConfig({
      DATABASE_URL: testDatabaseUrl,
      WORKER_SMOKE_JOB: "false",
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
      ...overrides,
    });
  }

  async function createSource(code?: string): Promise<{ sourceId: string; code: string }> {
    counter += 1;
    const actualCode = code ?? `t703_src_${counter}`;
    const { sourceId } = await insertTestSource(client, {
      code: actualCode,
      url: `https://fixture.invalid/${actualCode}`,
      createMonitorJob: false,
    });
    return { sourceId, code: actualCode };
  }

  async function insertSnapshot(input: {
    sourceId: string;
    fetchedAt: Date;
    normalizedText: string;
  }): Promise<{ id: string }> {
    counter += 1;
    const row = await q1<{ id: string }>(
      `insert into source_snapshots
         (source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text, idempotency_key, created_at)
       values ($1, $2, $3, 200, $4, $5, $6, $7, $2)
       returning id`,
      [
        input.sourceId,
        input.fetchedAt,
        `https://fixture.invalid/snapshot/${counter}`,
        `t703-hash-${counter}`,
        `t703/raw/${counter}.raw`,
        input.normalizedText,
        `t703:idempotency:${counter}`,
      ],
    );
    return { id: row.id };
  }

  async function createChangeEvent(
    sourceId: string,
  ): Promise<{ eventId: string; snapshotId: string; previousSnapshotId: string }> {
    counter += 1;
    const firstAt = new Date(BASE_TIME.getTime() + counter * 10 * 60_000);
    const secondAt = new Date(firstAt.getTime() + 60_000);
    const first = await insertSnapshot({
      sourceId,
      fetchedAt: firstAt,
      normalizedText: `t703 baseline ${counter}\n`,
    });
    const second = await insertSnapshot({
      sourceId,
      fetchedAt: secondAt,
      normalizedText: `t703 baseline ${counter}\nchanged ${counter}\n`,
    });
    const { logger } = createCapturingLogger();
    const definition = createChangeDetectDefinition({ client, logger });
    await processTrackedJob(client, logger, definition, {
      id: `t703-detect-${counter}`,
      data: { snapshotId: second.id, sourceId },
      retryCount: 0,
    });
    const event = await q1<{ id: string }>("select id from change_events where snapshot_id = $1", [
      second.id,
    ]);
    return { eventId: event.id, snapshotId: second.id, previousSnapshotId: first.id };
  }

  async function linkClaimToSource(
    claimId: string,
    sourceId: string,
    snapshotId: string | null = null,
  ): Promise<void> {
    counter += 1;
    await q(
      `insert into claim_sources (claim_id, source_id, snapshot_id, url, seen_at)
       values ($1, $2, $3, $4, now())`,
      [claimId, sourceId, snapshotId, `https://fixture.invalid/evidence/${counter}`],
    );
  }

  async function createQuestClaim(): Promise<{
    questId: string;
    revisionId: string;
    claimId: string;
    claimKey: string;
    questTitle: string;
  }> {
    counter += 1;
    const questTitle = `T-703 quest ${counter}`;
    const quest = await q1<{ id: string }>(
      `insert into quests (slug, quest_type, created_at, updated_at)
       values ($1, 'main', now(), now()) returning id`,
      [`t703-quest-${counter}`],
    );
    const revision = await q1<{ id: string }>(
      `insert into quest_revisions (quest_id, revision_no, source_id, created_at, title)
       values ($1, 1, $2, now(), $3) returning id`,
      [quest.id, seedSourceId, questTitle],
    );
    const claimKey = `t703.claim.${counter}`;
    const claim = await q1<{ id: string }>(
      `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
       values ($1, '{"fixture":true}'::jsonb, 'unconfirmed', $2, now(), now())
       returning id`,
      [claimKey, revision.id],
    );
    return { questId: quest.id, revisionId: revision.id, claimId: claim.id, claimKey, questTitle };
  }

  async function createGuide(options: { questRevisionId?: string; noteOnly?: boolean }): Promise<{
    guideId: string;
    guideVersionId: string;
    contentSnapshot: Record<string, unknown>;
    contentHash: string;
  }> {
    counter += 1;
    const guide = await q1<{ id: string }>(
      `insert into guides (slug, title, guide_type, side_scope, created_at, updated_at)
       values ($1, $2, 'walkthrough', 'any', now(), now()) returning id`,
      [`t703-guide-${counter}`, `T-703 guide ${counter}`],
    );
    const snapshotItem = options.questRevisionId
      ? { position: 0, itemType: "quest", revisionId: options.questRevisionId }
      : { position: 0, itemType: "note", note: "note only" };
    const contentSnapshot = { title: `Guide ${counter}`, items: [snapshotItem] };
    const contentHash = computeGuideContentHash(contentSnapshot);
    const connection = await client.pool.connect();
    let versionId: string;
    try {
      await connection.query("begin");
      const version = await connection.query<{ id: string }>(
        `insert into guide_versions
           (guide_id, version_no, status, change_summary, content_snapshot, content_hash,
            created_at, source_id)
         values ($1, 1, 'draft', 'initial', $2::jsonb, $3, now(), $4)
         returning id`,
        [guide.id, JSON.stringify(contentSnapshot), contentHash, seedSourceId],
      );
      versionId = version.rows[0]?.id ?? "";
      if (!versionId) throw new Error("T-703 guide fixture did not create its version.");
      if (options.questRevisionId) {
        await connection.query(
          `insert into guide_version_items (guide_version_id, position, item_type, quest_revision_id)
           values ($1, 0, 'quest', $2)`,
          [versionId, options.questRevisionId],
        );
      } else {
        await connection.query(
          `insert into guide_version_items (guide_version_id, position, item_type, note)
           values ($1, 0, 'note', 'note only')`,
          [versionId],
        );
      }
      await connection.query("update guide_versions set status = 'in_review' where id = $1", [
        versionId,
      ]);
      await connection.query(
        "update guide_versions set status = 'published', published_at = now() where id = $1",
        [versionId],
      );
      await connection.query("commit");
    } catch (error) {
      await connection.query("rollback");
      throw error;
    } finally {
      connection.release();
    }
    return { guideId: guide.id, guideVersionId: versionId, contentSnapshot, contentHash };
  }

  async function insertReviewItem(fields: {
    questId?: string;
    claimId?: string;
    guideId?: string;
  }): Promise<string> {
    const row = await q1<{ id: string }>(
      `insert into review_items (reason, status, created_at, claim_id, guide_id, quest_id)
       values ('T-703 review fixture', 'open', now(), $1, $2, $3)
       returning id`,
      [fields.claimId ?? null, fields.guideId ?? null, fields.questId ?? null],
    );
    return row.id;
  }

  async function createItemRevision(): Promise<{ itemId: string; revisionId: string }> {
    counter += 1;
    const item = await q1<{ id: string }>(
      `insert into items (slug, created_at) values ($1, now()) returning id`,
      [`t703-item-${counter}`],
    );
    const revision = await q1<{ id: string }>(
      `insert into item_revisions (item_id, revision_no, source_id, created_at, name)
       values ($1, 1, $2, now(), $3) returning id`,
      [item.id, seedSourceId, `T-703 item ${counter}`],
    );
    return { itemId: item.id, revisionId: revision.id };
  }

  async function analyze(
    event: {
      eventId: string;
      snapshotId: string;
    },
    sourceId: string,
  ) {
    return analyzeChangeEvent(
      { client },
      { changeEventId: event.eventId, sourceId, snapshotId: event.snapshotId },
      {},
    );
  }

  beforeAll(async () => {
    testDatabaseUrl = getTestDatabaseUrl();
    client = await createTestClient();
    await resetWorkerTestDatabase(client);
    const seed = await q1<{ id: string }>(
      "select id from sources where code = 'manual_owner_observation'",
    );
    seedSourceId = seed.id;
  });

  afterAll(async () => {
    await dropPgBossSchema(client).catch(() => {});
    await closeDbClient(client);
  });

  it("marks a linked claim needs_review with audit, review task and impact records, leaving revisions untouched", async () => {
    const source = await createSource();
    const fixture = await createQuestClaim();
    await linkClaimToSource(fixture.claimId, source.sourceId);
    const event = await createChangeEvent(source.sourceId);
    const result = await analyze(event, source.sourceId);

    expect(result.stats).toMatchObject({
      changeEventId: event.eventId,
      sourceId: source.sourceId,
      snapshotId: event.snapshotId,
      linkedClaims: 1,
      claimsMarked: 1,
      claimsAlreadyNeedsReview: 0,
      entitiesRecorded: 1,
      guidesFlagged: 0,
      guideVersionsFlagged: 0,
      reviewItemsCreated: 0,
      reviewItemsExisting: 1,
      impactItems: 2,
      reviewItemLinks: 2,
    });

    const claim = await q1<{
      needs_review: boolean;
      needs_review_reason: string | null;
      needs_review_change_event_id: string | null;
      needs_review_at: Date | null;
    }>(
      "select needs_review, needs_review_reason, needs_review_change_event_id, needs_review_at from claims where id = $1",
      [fixture.claimId],
    );
    expect(claim.needs_review).toBe(true);
    expect(claim.needs_review_reason).toContain(fixture.claimKey);
    expect(claim.needs_review_change_event_id).toBe(event.eventId);
    expect(claim.needs_review_at).toBeInstanceOf(Date);

    const history = await q<{
      old_value: Record<string, unknown>;
      new_value: Record<string, unknown>;
      reason: string | null;
      change_event_id: string | null;
    }>(
      "select old_value, new_value, reason, change_event_id from claim_history where claim_id = $1",
      [fixture.claimId],
    );
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      old_value: { needsReview: false },
      new_value: { needsReview: true },
      change_event_id: event.eventId,
    });
    expect(history[0]!.reason).toContain(fixture.claimKey);

    const reviewItems = await q<{ id: string; status: string; reason: string }>(
      "select id, status, reason from review_items where change_event_id = $1 and claim_id = $2",
      [event.eventId, fixture.claimId],
    );
    expect(reviewItems).toHaveLength(1);
    expect(reviewItems[0]!.status).toBe("open");
    const reviewItemId = reviewItems[0]!.id;

    const analysis = await q1<{
      claims_count: number;
      entities_count: number;
      guides_count: number;
      review_items_created: number;
      review_items_existing: number;
      previous_snapshot_id: string | null;
    }>(
      "select claims_count, entities_count, guides_count, review_items_created, review_items_existing, previous_snapshot_id from impact_analyses where change_event_id = $1",
      [event.eventId],
    );
    expect(analysis).toMatchObject({
      claims_count: 1,
      entities_count: 1,
      guides_count: 0,
      review_items_created: 0,
      review_items_existing: 1,
      previous_snapshot_id: event.previousSnapshotId,
    });

    const items = await q<{
      id: string;
      subject_type: string;
      subject_id: string;
      claim_id: string | null;
      reason: string;
      result: string;
    }>(
      "select id, subject_type, subject_id, claim_id, reason, result from impact_items where change_event_id = $1 order by subject_type, subject_id",
      [event.eventId],
    );
    expect(items).toHaveLength(2);
    expect(items.find((item) => item.subject_type === "claim")).toMatchObject({
      subject_id: fixture.claimId,
      claim_id: fixture.claimId,
      result: "needs_review",
    });
    expect(items.find((item) => item.subject_type === "quest")).toMatchObject({
      subject_id: fixture.questId,
      claim_id: fixture.claimId,
      result: "recorded",
    });
    const links = await q<{ review_item_id: string }>(
      `select l.review_item_id
         from impact_item_review_items l
         join impact_items i on i.id = l.impact_item_id
        where i.change_event_id = $1`,
      [event.eventId],
    );
    expect(links).toHaveLength(2);
    expect(new Set(links.map((link) => link.review_item_id))).toEqual(new Set([reviewItemId]));

    const revision = await q1<{
      title: string;
      is_current: boolean;
      source_id: string;
      change_event_id: string | null;
      revision_no: number;
    }>(
      "select title, is_current, source_id, change_event_id, revision_no from quest_revisions where id = $1",
      [fixture.revisionId],
    );
    expect(revision).toMatchObject({
      title: fixture.questTitle,
      is_current: true,
      source_id: seedSourceId,
      change_event_id: null,
      revision_no: 1,
    });
    const revisionCount = await q1<{ count: string }>(
      "select count(*)::text as count from quest_revisions where quest_id = $1",
      [fixture.questId],
    );
    expect(Number(revisionCount.count)).toBe(1);
  });

  it("leaves unrelated claims and foreign-source claims untouched", async () => {
    const sourceA = await createSource();
    const sourceB = await createSource();
    const claimA = await createQuestClaim();
    const claimB = await createQuestClaim();
    const claimC = await createQuestClaim();
    await linkClaimToSource(claimA.claimId, sourceA.sourceId);
    await linkClaimToSource(claimB.claimId, sourceB.sourceId);

    const eventA = await createChangeEvent(sourceA.sourceId);
    await analyze(eventA, sourceA.sourceId);

    const rows = await q<{
      id: string;
      needs_review: boolean;
      needs_review_change_event_id: string | null;
    }>(
      "select id, needs_review, needs_review_change_event_id from claims where id = any($1::uuid[])",
      [[claimA.claimId, claimB.claimId, claimC.claimId]],
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(claimA.claimId)).toMatchObject({
      needs_review: true,
      needs_review_change_event_id: eventA.eventId,
    });
    expect(byId.get(claimB.claimId)).toMatchObject({
      needs_review: false,
      needs_review_change_event_id: null,
    });
    expect(byId.get(claimC.claimId)).toMatchObject({
      needs_review: false,
      needs_review_change_event_id: null,
    });
    const unrelatedReviewItems = await q(
      "select id from review_items where change_event_id = $1 and claim_id = any($2::uuid[])",
      [eventA.eventId, [claimB.claimId, claimC.claimId]],
    );
    expect(unrelatedReviewItems).toHaveLength(0);
    const unrelatedImpactItems = await q(
      "select id from impact_items where change_event_id = $1 and subject_id = any($2::uuid[])",
      [eventA.eventId, [claimB.claimId, claimC.claimId]],
    );
    expect(unrelatedImpactItems).toHaveLength(0);

    const eventB = await createChangeEvent(sourceB.sourceId);
    await analyze(eventB, sourceB.sourceId);
    const claimBAfter = await q1<{
      needs_review: boolean;
      needs_review_change_event_id: string | null;
    }>("select needs_review, needs_review_change_event_id from claims where id = $1", [
      claimB.claimId,
    ]);
    expect(claimBAfter).toMatchObject({
      needs_review: true,
      needs_review_change_event_id: eventB.eventId,
    });
    const claimAAfter = await q1<{
      needs_review_change_event_id: string | null;
    }>("select needs_review_change_event_id from claims where id = $1", [claimA.claimId]);
    expect(claimAAfter.needs_review_change_event_id).toBe(eventA.eventId);
    const claimAHistory = await q1<{ count: string }>(
      "select count(*)::text as count from claim_history where claim_id = $1",
      [claimA.claimId],
    );
    expect(Number(claimAHistory.count)).toBe(1);
    const claimCAfter = await q1<{ needs_review: boolean }>(
      "select needs_review from claims where id = $1",
      [claimC.claimId],
    );
    expect(claimCAfter.needs_review).toBe(false);
  });

  it("moves only guides with real item dependencies to needs_review and keeps published snapshots intact", async () => {
    const source = await createSource();
    const claim = await createQuestClaim();
    const other = await createQuestClaim();
    await linkClaimToSource(claim.claimId, source.sourceId);
    const dependentGuide = await createGuide({ questRevisionId: claim.revisionId });
    const unrelatedGuide = await createGuide({ questRevisionId: other.revisionId });
    const noteGuide = await createGuide({ noteOnly: true });
    const event = await createChangeEvent(source.sourceId);
    const result = await analyze(event, source.sourceId);

    expect(result.stats).toMatchObject({
      linkedClaims: 1,
      entitiesRecorded: 1,
      guidesFlagged: 1,
      guideVersionsFlagged: 1,
      reviewItemsCreated: 1,
      reviewItemsExisting: 1,
    });

    const versions = await q<{
      id: string;
      status: string;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
    }>(
      "select id, status, content_snapshot, content_hash from guide_versions where guide_id = any($1::uuid[])",
      [[dependentGuide.guideId, unrelatedGuide.guideId, noteGuide.guideId]],
    );
    const versionById = new Map(versions.map((row) => [row.id, row]));
    expect(versionById.get(dependentGuide.guideVersionId)).toMatchObject({
      status: "needs_review",
      content_snapshot: dependentGuide.contentSnapshot,
      content_hash: dependentGuide.contentHash,
    });
    expect(versionById.get(unrelatedGuide.guideVersionId)).toMatchObject({
      status: "published",
      content_snapshot: unrelatedGuide.contentSnapshot,
      content_hash: unrelatedGuide.contentHash,
    });
    expect(versionById.get(noteGuide.guideVersionId)).toMatchObject({ status: "published" });

    const guideReviewItems = await q<{ guide_id: string; status: string }>(
      "select guide_id, status from review_items where change_event_id = $1 and guide_id is not null",
      [event.eventId],
    );
    expect(guideReviewItems).toEqual([{ guide_id: dependentGuide.guideId, status: "open" }]);
    const guideImpactItems = await q<{ subject_id: string; result: string }>(
      "select subject_id, result from impact_items where change_event_id = $1 and subject_type = 'guide'",
      [event.eventId],
    );
    expect(guideImpactItems).toEqual([
      { subject_id: dependentGuide.guideId, result: "needs_review" },
    ]);
  });

  it("keeps guide v1/v2 snapshots immutable across two content-graph patches and flags parent dependencies", async () => {
    const quest = await createQuestClaim();
    const prerequisiteQuest = await createQuestClaim();

    const step = await q1<{ id: string }>(
      `insert into quest_steps (quest_id, step_key, position, created_at, updated_at)
       values ($1, 't305-step', 0, now(), now()) returning id`,
      [quest.questId],
    );
    const stepRevisionV1 = await createRevision(client, {
      entityType: "quest_step",
      entityId: step.id,
      sourceId: seedSourceId,
      changeSummary: "Initial step revision",
      content: { title: "Reach the depot", description: "Go to the depot", stepType: "visit" },
    });

    const condition = await q1<{ id: string }>(
      `insert into step_conditions (step_id, condition_key, created_at)
       values ($1, 't305-condition', now()) returning id`,
      [step.id],
    );
    const conditionRevisionV1 = await createRevision(client, {
      entityType: "step_condition",
      entityId: condition.id,
      sourceId: seedSourceId,
      changeSummary: "Initial step condition",
      content: {
        conditionType: "has_item",
        params: { item: "old-access-card" },
        description: "Requires the old access card",
      },
    });

    const reward = await q1<{ id: string }>(
      `insert into step_rewards (step_id, reward_key, created_at)
       values ($1, 't305-reward', now()) returning id`,
      [step.id],
    );
    const rewardRevisionV1 = await createRevision(client, {
      entityType: "step_reward",
      entityId: reward.id,
      sourceId: seedSourceId,
      changeSummary: "Initial step reward",
      content: { rewardType: "experience", amount: "100", note: "100 XP", isOptimal: true },
    });

    const edge = await q1<{ id: string }>(
      `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
       values ($1, $2, 'prerequisite', now()) returning id`,
      [prerequisiteQuest.questId, quest.questId],
    );
    const edgeRevisionV1 = await createRevision(client, {
      entityType: "quest_edge",
      entityId: edge.id,
      sourceId: seedSourceId,
      changeSummary: "Initial quest prerequisite",
      content: { condition: { reputation: 100 } },
    });

    const dialogueNode = await q1<{ id: string }>(
      `insert into dialogue_nodes (dialogue_id, quest_id, step_id, node_key, created_at)
       values (gen_random_uuid(), $1, $2, 't305-node', now()) returning id`,
      [quest.questId, step.id],
    );
    const dialogueOption = await q1<{ id: string }>(
      `insert into dialogue_options (node_id, option_key, created_at)
       values ($1, 't305-option', now()) returning id`,
      [dialogueNode.id],
    );
    const dialogueOptionRevisionV1 = await createRevision(client, {
      entityType: "dialogue_option",
      entityId: dialogueOption.id,
      sourceId: seedSourceId,
      changeSummary: "Initial dialogue option",
      content: {
        text: "Take the old route",
        position: 0,
        nextNodeId: null,
        requirement: null,
        isRecommended: false,
        recommendationReason: null,
      },
    });

    const mapSource = await q1<{ id: string }>(
      `insert into map_sources
         (title, license_name, attribution_text, tile_url_template, coordinate_system, created_at, updated_at)
       values ('T-305 map source', 'Test License', 'Test attribution',
               'https://tiles.example.invalid/{z}/{x}/{y}.png', '{}'::jsonb, now(), now())
       returning id`,
    );
    const mapLayer = await q1<{ id: string }>(
      `insert into map_layers (map_source_id, code, title, layer_type, coordinate_system, created_at)
       values ($1, 't305-layer', 'T-305 layer', 'base_map', '{}'::jsonb, now()) returning id`,
      [mapSource.id],
    );
    const marker = await q1<{ id: string }>(
      `insert into map_markers (layer_id, marker_key, created_at)
       values ($1, 't305-marker', now()) returning id`,
      [mapLayer.id],
    );
    const markerRevisionV1 = await createRevision(client, {
      entityType: "map_marker",
      entityId: marker.id,
      sourceId: seedSourceId,
      changeSummary: "Initial stash coordinates",
      content: {
        markerType: "stash",
        title: "Old stash location",
        description: "Original coordinates",
        xNorm: "0.25",
        yNorm: "0.5",
        regionCode: "north",
        questId: quest.questId,
        questStepId: step.id,
        collectibleId: null,
      },
    });

    const campaign = await q1<{ id: string }>(
      `insert into reward_campaigns (slug, kind, created_at, updated_at)
       values ('t305-campaign', 'event_reward', now(), now()) returning id`,
    );
    const campaignRevisionV1 = await createRevision(client, {
      entityType: "reward_campaign",
      entityId: campaign.id,
      sourceId: seedSourceId,
      changeSummary: "Initial event campaign",
      content: {
        title: "Old event campaign",
        description: "Initial reward rules",
        startsAt: null,
        endsAt: null,
        publishedAt: null,
      },
    });

    const patchOneSource = await createSource("t305_patch_one");
    const patchTwoSource = await createSource("t305_patch_two");

    const createClaimForRevision = async (
      claimKey: string,
      column:
        | "step_condition_revision_id"
        | "step_reward_revision_id"
        | "quest_edge_revision_id"
        | "map_marker_revision_id"
        | "dialogue_option_revision_id"
        | "reward_campaign_revision_id",
      revisionId: string,
      sourceId: string,
    ): Promise<string> => {
      const row = await q1<{ id: string }>(
        `insert into claims (claim_key, value, confidence, ${column}, created_at, updated_at)
         values ($1, '{"t305":true}'::jsonb, 'unconfirmed', $2, now(), now())
         returning id`,
        [claimKey, revisionId],
      );
      await linkClaimToSource(row.id, sourceId);
      return row.id;
    };

    await createClaimForRevision(
      "t305.patch1.condition",
      "step_condition_revision_id",
      conditionRevisionV1.revisionId,
      patchOneSource.sourceId,
    );
    await createClaimForRevision(
      "t305.patch1.reward",
      "step_reward_revision_id",
      rewardRevisionV1.revisionId,
      patchOneSource.sourceId,
    );
    await createClaimForRevision(
      "t305.patch2.edge",
      "quest_edge_revision_id",
      edgeRevisionV1.revisionId,
      patchTwoSource.sourceId,
    );
    await createClaimForRevision(
      "t305.patch2.marker",
      "map_marker_revision_id",
      markerRevisionV1.revisionId,
      patchTwoSource.sourceId,
    );
    await createClaimForRevision(
      "t305.patch2.dialogue",
      "dialogue_option_revision_id",
      dialogueOptionRevisionV1.revisionId,
      patchTwoSource.sourceId,
    );
    await createClaimForRevision(
      "t305.patch2.campaign",
      "reward_campaign_revision_id",
      campaignRevisionV1.revisionId,
      patchTwoSource.sourceId,
    );

    const guide = await q1<{ id: string }>(
      `insert into guides (slug, title, guide_type, side_scope, created_at, updated_at)
       values ('t305-immutable-guide', 'T-305 immutable guide', 'walkthrough', 'any', now(), now())
       returning id`,
    );

    type PinnedItem = {
      readonly itemType:
        "quest" | "quest_step" | "dialogue_option" | "map_marker" | "reward_campaign";
      readonly revisionId: string;
    };
    const publishGuideSnapshot = async (
      versionNo: number,
      snapshot: Record<string, unknown>,
      items: readonly PinnedItem[],
      targetGuideId = guide.id,
    ): Promise<{ id: string; snapshot: Record<string, unknown>; hash: string }> => {
      const hash = computeGuideContentHash(snapshot);
      const connection = await client.pool.connect();
      let versionId = "";
      try {
        await connection.query("begin");
        const version = await connection.query<{ id: string }>(
          `insert into guide_versions
             (guide_id, version_no, status, change_summary, content_snapshot, content_hash, created_at, source_id)
           values ($1, $2, 'draft', $3, $4::jsonb, $5, now(), $6)
           returning id`,
          [
            targetGuideId,
            versionNo,
            `T-305 version ${versionNo}`,
            JSON.stringify(snapshot),
            hash,
            seedSourceId,
          ],
        );
        versionId = version.rows[0]?.id ?? "";
        if (!versionId) throw new Error(`T-305 version ${versionNo} was not inserted.`);

        for (const [position, item] of items.entries()) {
          await connection.query(
            `insert into guide_version_items
               (guide_version_id, position, item_type, quest_revision_id, quest_step_revision_id,
                dialogue_option_revision_id, map_marker_revision_id, reward_campaign_revision_id)
             values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              versionId,
              position,
              item.itemType,
              item.itemType === "quest" ? item.revisionId : null,
              item.itemType === "quest_step" ? item.revisionId : null,
              item.itemType === "dialogue_option" ? item.revisionId : null,
              item.itemType === "map_marker" ? item.revisionId : null,
              item.itemType === "reward_campaign" ? item.revisionId : null,
            ],
          );
        }
        await connection.query("update guide_versions set status = 'in_review' where id = $1", [
          versionId,
        ]);
        await connection.query(
          "update guide_versions set status = 'published', published_at = now() where id = $1",
          [versionId],
        );
        await connection.query("commit");
      } catch (error) {
        await connection.query("rollback");
        throw error;
      } finally {
        connection.release();
      }
      return { id: versionId, snapshot, hash };
    };

    const buildSnapshot = (input: {
      readonly title: string;
      readonly conditionRevisionId: string;
      readonly rewardRevisionId: string;
      readonly edgeRevisionId: string;
      readonly markerRevisionId: string;
      readonly dialogueRevisionId: string;
      readonly campaignRevisionId: string;
    }) => ({
      title: input.title,
      items: [
        { position: 0, itemType: "quest", revisionId: quest.revisionId },
        { position: 1, itemType: "quest_step", revisionId: stepRevisionV1.revisionId },
        { position: 2, itemType: "dialogue_option", revisionId: input.dialogueRevisionId },
        { position: 3, itemType: "map_marker", revisionId: input.markerRevisionId },
        { position: 4, itemType: "reward_campaign", revisionId: input.campaignRevisionId },
      ],
      questGraph: {
        edgeRevisionId: input.edgeRevisionId,
        stepConditionRevisionId: input.conditionRevisionId,
        stepRewardRevisionId: input.rewardRevisionId,
      },
    });

    const snapshotV1 = buildSnapshot({
      title: "Game 1.0 guide",
      conditionRevisionId: conditionRevisionV1.revisionId,
      rewardRevisionId: rewardRevisionV1.revisionId,
      edgeRevisionId: edgeRevisionV1.revisionId,
      markerRevisionId: markerRevisionV1.revisionId,
      dialogueRevisionId: dialogueOptionRevisionV1.revisionId,
      campaignRevisionId: campaignRevisionV1.revisionId,
    });
    const itemsV1: PinnedItem[] = [
      { itemType: "quest", revisionId: quest.revisionId },
      { itemType: "quest_step", revisionId: stepRevisionV1.revisionId },
      { itemType: "dialogue_option", revisionId: dialogueOptionRevisionV1.revisionId },
      { itemType: "map_marker", revisionId: markerRevisionV1.revisionId },
      { itemType: "reward_campaign", revisionId: campaignRevisionV1.revisionId },
    ];
    const versionV1 = await publishGuideSnapshot(1, snapshotV1, itemsV1);

    // Patch 1.1 updates the step condition and reward. Their claims point to
    // those child revisions, while the guide pins the parent quest/step revision.
    const patchOneEvent = await createChangeEvent(patchOneSource.sourceId);
    const patchOneImpact = await analyze(patchOneEvent, patchOneSource.sourceId);
    expect(patchOneImpact.stats).toMatchObject({
      linkedClaims: 2,
      guidesFlagged: 1,
      guideVersionsFlagged: 1,
    });
    const afterPatchOne = await q1<{
      status: string;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
    }>("select status, content_snapshot, content_hash from guide_versions where id = $1", [
      versionV1.id,
    ]);
    expect(afterPatchOne).toEqual({
      status: "needs_review",
      content_snapshot: versionV1.snapshot,
      content_hash: versionV1.hash,
    });

    const conditionRevisionV2 = await createRevision(client, {
      entityType: "step_condition",
      entityId: condition.id,
      sourceId: patchOneSource.sourceId,
      changeEventId: patchOneEvent.eventId,
      changeSummary: "Patch 1.1 changes required item",
      content: {
        conditionType: "has_item",
        params: { item: "new-access-card" },
        description: "Requires the new access card",
      },
    });
    const rewardRevisionV2 = await createRevision(client, {
      entityType: "step_reward",
      entityId: reward.id,
      sourceId: patchOneSource.sourceId,
      changeEventId: patchOneEvent.eventId,
      changeSummary: "Patch 1.1 changes reward",
      content: { rewardType: "experience", amount: "150", note: "150 XP", isOptimal: true },
    });
    const snapshotV2 = buildSnapshot({
      title: "Game 1.1 guide",
      conditionRevisionId: conditionRevisionV2.revisionId,
      rewardRevisionId: rewardRevisionV2.revisionId,
      edgeRevisionId: edgeRevisionV1.revisionId,
      markerRevisionId: markerRevisionV1.revisionId,
      dialogueRevisionId: dialogueOptionRevisionV1.revisionId,
      campaignRevisionId: campaignRevisionV1.revisionId,
    });
    const versionV2 = await publishGuideSnapshot(2, snapshotV2, itemsV1);

    // This second guide pins only a quest step. It is created after patch 1.1,
    // so the step-condition/reward claims above cannot flag it. Patch 1.2 must
    // find it through the changed quest-edge endpoint instead.
    const stepOnlyGuide = await q1<{ id: string }>(
      `insert into guides (slug, title, guide_type, side_scope, created_at, updated_at)
       values ('t305-step-only-guide', 'T-305 step-only guide', 'walkthrough', 'any', now(), now())
       returning id`,
    );
    const stepOnlySnapshot = {
      title: "Game 1.1 step-only guide",
      items: [{ position: 0, itemType: "quest_step", revisionId: stepRevisionV1.revisionId }],
      questGraph: {
        edgeRevisionId: edgeRevisionV1.revisionId,
        stepConditionRevisionId: conditionRevisionV2.revisionId,
        stepRewardRevisionId: rewardRevisionV2.revisionId,
      },
    };
    const stepOnlyVersion = await publishGuideSnapshot(
      1,
      stepOnlySnapshot,
      [{ itemType: "quest_step", revisionId: stepRevisionV1.revisionId }],
      stepOnlyGuide.id,
    );

    // Patch 1.2 updates the quest dependency, coordinates, dialogue and event campaign.
    const patchTwoEvent = await createChangeEvent(patchTwoSource.sourceId);
    const patchTwoImpact = await analyze(patchTwoEvent, patchTwoSource.sourceId);
    expect(patchTwoImpact.stats).toMatchObject({
      linkedClaims: 4,
      guidesFlagged: 2,
      guideVersionsFlagged: 2,
    });

    const edgeRevisionV2 = await createRevision(client, {
      entityType: "quest_edge",
      entityId: edge.id,
      sourceId: patchTwoSource.sourceId,
      changeEventId: patchTwoEvent.eventId,
      changeSummary: "Patch 1.2 changes prerequisite",
      content: { condition: { reputation: 250 } },
    });
    const markerRevisionV2 = await createRevision(client, {
      entityType: "map_marker",
      entityId: marker.id,
      sourceId: patchTwoSource.sourceId,
      changeEventId: patchTwoEvent.eventId,
      changeSummary: "Patch 1.2 moves stash",
      content: {
        markerType: "stash",
        title: "New stash location",
        description: "Updated coordinates",
        xNorm: "0.61",
        yNorm: "0.72",
        regionCode: "north",
        questId: quest.questId,
        questStepId: step.id,
        collectibleId: null,
      },
    });
    const dialogueOptionRevisionV2 = await createRevision(client, {
      entityType: "dialogue_option",
      entityId: dialogueOption.id,
      sourceId: patchTwoSource.sourceId,
      changeEventId: patchTwoEvent.eventId,
      changeSummary: "Patch 1.2 changes dialogue",
      content: {
        text: "Take the updated route",
        position: 0,
        nextNodeId: null,
        requirement: null,
        isRecommended: false,
        recommendationReason: null,
      },
    });
    const campaignRevisionV2 = await createRevision(client, {
      entityType: "reward_campaign",
      entityId: campaign.id,
      sourceId: patchTwoSource.sourceId,
      changeEventId: patchTwoEvent.eventId,
      changeSummary: "Patch 1.2 changes campaign",
      content: {
        title: "Updated event campaign",
        description: "Updated rewards",
        startsAt: null,
        endsAt: null,
        publishedAt: null,
      },
    });

    const snapshotsAfterPatchTwo = await q<{
      id: string;
      status: string;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
    }>(
      "select id, status, content_snapshot, content_hash from guide_versions where guide_id = $1 order by version_no",
      [guide.id],
    );
    expect(snapshotsAfterPatchTwo).toEqual([
      {
        id: versionV1.id,
        status: "needs_review",
        content_snapshot: versionV1.snapshot,
        content_hash: versionV1.hash,
      },
      {
        id: versionV2.id,
        status: "needs_review",
        content_snapshot: versionV2.snapshot,
        content_hash: versionV2.hash,
      },
    ]);

    const stepOnlyAfterPatchTwo = await q1<{
      status: string;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
    }>("select status, content_snapshot, content_hash from guide_versions where id = $1", [
      stepOnlyVersion.id,
    ]);
    expect(stepOnlyAfterPatchTwo).toEqual({
      status: "needs_review",
      content_snapshot: stepOnlyVersion.snapshot,
      content_hash: stepOnlyVersion.hash,
    });
    const stepOnlyReviewItems = await q<{ change_event_id: string; status: string }>(
      `select change_event_id, status from review_items
        where guide_id = $1 and change_event_id = $2`,
      [stepOnlyGuide.id, patchTwoEvent.eventId],
    );
    expect(stepOnlyReviewItems).toEqual([
      { change_event_id: patchTwoEvent.eventId, status: "open" },
    ]);

    const snapshotV3 = buildSnapshot({
      title: "Game 1.2 guide",
      conditionRevisionId: conditionRevisionV2.revisionId,
      rewardRevisionId: rewardRevisionV2.revisionId,
      edgeRevisionId: edgeRevisionV2.revisionId,
      markerRevisionId: markerRevisionV2.revisionId,
      dialogueRevisionId: dialogueOptionRevisionV2.revisionId,
      campaignRevisionId: campaignRevisionV2.revisionId,
    });
    const itemsV3: PinnedItem[] = [
      { itemType: "quest", revisionId: quest.revisionId },
      { itemType: "quest_step", revisionId: stepRevisionV1.revisionId },
      { itemType: "dialogue_option", revisionId: dialogueOptionRevisionV2.revisionId },
      { itemType: "map_marker", revisionId: markerRevisionV2.revisionId },
      { itemType: "reward_campaign", revisionId: campaignRevisionV2.revisionId },
    ];
    const versionV3 = await publishGuideSnapshot(3, snapshotV3, itemsV3);
    const finalVersions = await q<{
      id: string;
      status: string;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
    }>(
      "select id, status, content_snapshot, content_hash from guide_versions where guide_id = $1 order by version_no",
      [guide.id],
    );
    expect(finalVersions).toEqual([
      {
        id: versionV1.id,
        status: "needs_review",
        content_snapshot: versionV1.snapshot,
        content_hash: versionV1.hash,
      },
      {
        id: versionV2.id,
        status: "needs_review",
        content_snapshot: versionV2.snapshot,
        content_hash: versionV2.hash,
      },
      {
        id: versionV3.id,
        status: "published",
        content_snapshot: versionV3.snapshot,
        content_hash: versionV3.hash,
      },
    ]);

    const guideReviewItems = await q<{ change_event_id: string; status: string }>(
      `select change_event_id, status from review_items
        where guide_id = $1 and change_event_id = any($2::uuid[])
        order by change_event_id`,
      [guide.id, [patchOneEvent.eventId, patchTwoEvent.eventId]],
    );
    expect(guideReviewItems).toEqual([
      { change_event_id: patchOneEvent.eventId, status: "open" },
      { change_event_id: patchTwoEvent.eventId, status: "open" },
    ]);
  });

  it("is idempotent on re-analysis and safe under concurrent runs", async () => {
    const source = await createSource();
    const claim = await createQuestClaim();
    await linkClaimToSource(claim.claimId, source.sourceId);
    const event = await createChangeEvent(source.sourceId);

    const first = await analyze(event, source.sourceId);
    expect(first.stats.duplicate).toBeUndefined();
    const second = await analyze(event, source.sourceId);
    expect(second.stats.duplicate).toBe(true);
    expect(second.stats.reviewItemsCreated).toBe(0);

    const countRows = async (table: string) =>
      Number((await q1<{ count: string }>(`select count(*)::text as count from ${table}`)).count);
    const eventAnalyses = await q1<{ count: string }>(
      "select count(*)::text as count from impact_analyses where change_event_id = $1",
      [event.eventId],
    );
    expect(Number(eventAnalyses.count)).toBe(1);
    const eventItems = await q1<{ count: string }>(
      "select count(*)::text as count from impact_items where change_event_id = $1",
      [event.eventId],
    );
    expect(Number(eventItems.count)).toBe(2);
    const eventItemLinks = await q1<{ count: string }>(
      "select count(*)::text as count from impact_item_review_items link join impact_items item on item.id = link.impact_item_id where item.change_event_id = $1",
      [event.eventId],
    );
    expect(Number(eventItemLinks.count)).toBe(2);
    expect(await countRows("impact_analyses")).toBeGreaterThanOrEqual(1);
    expect(
      Number(
        (
          await q1<{ count: string }>(
            "select count(*)::text as count from review_items where change_event_id = $1",
            [event.eventId],
          )
        ).count,
      ),
    ).toBe(1);
    expect(
      Number(
        (
          await q1<{ count: string }>(
            "select count(*)::text as count from claim_history where claim_id = $1",
            [claim.claimId],
          )
        ).count,
      ),
    ).toBe(1);

    const concurrentSource = await createSource();
    const concurrentClaim = await createQuestClaim();
    await linkClaimToSource(concurrentClaim.claimId, concurrentSource.sourceId);
    const concurrentEvent = await createChangeEvent(concurrentSource.sourceId);
    const results = await Promise.all([
      analyze(concurrentEvent, concurrentSource.sourceId),
      analyze(concurrentEvent, concurrentSource.sourceId),
    ]);
    expect(results.filter((result) => result.stats.duplicate === true)).toHaveLength(1);
    expect(results.filter((result) => result.stats.duplicate !== true)).toHaveLength(1);
    const concurrentAnalysisCount = await q1<{ count: string }>(
      "select count(*)::text as count from impact_analyses where change_event_id = $1",
      [concurrentEvent.eventId],
    );
    expect(Number(concurrentAnalysisCount.count)).toBe(1);
    const concurrentItems = await q1<{ count: string }>(
      "select count(*)::text as count from impact_items where change_event_id = $1",
      [concurrentEvent.eventId],
    );
    expect(Number(concurrentItems.count)).toBe(2);
    const concurrentReviewItems = await q1<{ count: string }>(
      "select count(*)::text as count from review_items where change_event_id = $1",
      [concurrentEvent.eventId],
    );
    expect(Number(concurrentReviewItems.count)).toBe(1);
    const concurrentHistory = await q1<{ count: string }>(
      "select count(*)::text as count from claim_history where claim_id = $1",
      [concurrentClaim.claimId],
    );
    expect(Number(concurrentHistory.count)).toBe(1);
  });

  it("creates the next immutable revision from confirmed content with source_id, change_event_id and unique revision_no", async () => {
    const source = await createSource();
    const fixture = await createQuestClaim();
    await linkClaimToSource(fixture.claimId, source.sourceId);
    const event = await createChangeEvent(source.sourceId);
    await analyze(event, source.sourceId);

    // Impact analysis itself never creates revisions.
    const beforeCount = await q1<{ count: string }>(
      "select count(*)::text as count from quest_revisions where quest_id = $1",
      [fixture.questId],
    );
    expect(Number(beforeCount.count)).toBe(1);

    const original = await q1<{
      title: string;
      summary: string | null;
      is_current: boolean;
      source_id: string;
      change_event_id: string | null;
      revision_no: number;
      created_at: Date;
    }>(
      "select title, summary, is_current, source_id, change_event_id, revision_no, created_at from quest_revisions where id = $1",
      [fixture.revisionId],
    );

    const created = await createRevision(client, {
      entityType: "quest",
      entityId: fixture.questId,
      sourceId: source.sourceId,
      changeEventId: event.eventId,
      changeSummary: "Confirmed quest update after review",
      createdBy: null,
      content: { title: "Confirmed updated quest title", summary: "Confirmed summary" },
    });
    expect(created).toMatchObject({
      entityType: "quest",
      entityId: fixture.questId,
      revisionNo: 2,
      sourceId: source.sourceId,
      changeEventId: event.eventId,
      changeSummary: "Confirmed quest update after review",
      isCurrent: true,
    });

    const oldAfter = await q1<{
      title: string;
      summary: string | null;
      is_current: boolean;
      source_id: string;
      change_event_id: string | null;
      revision_no: number;
      created_at: Date;
    }>(
      "select title, summary, is_current, source_id, change_event_id, revision_no, created_at from quest_revisions where id = $1",
      [fixture.revisionId],
    );
    expect(oldAfter).toEqual({ ...original, is_current: false });

    const newRow = await q1<{
      title: string;
      summary: string | null;
      is_current: boolean;
      source_id: string;
      change_event_id: string | null;
      change_summary: string | null;
      revision_no: number;
    }>(
      "select title, summary, is_current, source_id, change_event_id, change_summary, revision_no from quest_revisions where id = $1",
      [created.revisionId],
    );
    expect(newRow).toEqual({
      title: "Confirmed updated quest title",
      summary: "Confirmed summary",
      is_current: true,
      source_id: source.sourceId,
      change_event_id: event.eventId,
      change_summary: "Confirmed quest update after review",
      revision_no: 2,
    });

    const third = await createRevision(client, {
      entityType: "quest",
      entityId: fixture.questId,
      sourceId: source.sourceId,
      changeEventId: null,
      changeSummary: "Second confirmed quest update",
      content: { title: "Third quest title" },
    });
    expect(third.revisionNo).toBe(3);
    const currentRows = await q<{ id: string; revision_no: number }>(
      "select id, revision_no from quest_revisions where quest_id = $1 and is_current = true",
      [fixture.questId],
    );
    expect(currentRows).toEqual([{ id: third.revisionId, revision_no: 3 }]);

    // Unique (quest_id, revision_no).
    await expect(
      q(
        `insert into quest_revisions (quest_id, revision_no, source_id, created_at, title)
         values ($1, 3, $2, now(), 'Duplicate revision number')`,
        [fixture.questId, seedSourceId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // Two current revisions of one entity are impossible.
    await expect(
      q("update quest_revisions set is_current = true where id = $1", [fixture.revisionId]),
    ).rejects.toMatchObject({ code: "23505" });
    const currentAfterConflict = await q<{ id: string }>(
      "select id from quest_revisions where quest_id = $1 and is_current = true",
      [fixture.questId],
    );
    expect(currentAfterConflict).toEqual([{ id: third.revisionId }]);
  });

  it("rolls back revision creation on invalid source_id and rejects empty content", async () => {
    const source = await createSource();
    const fixture = await createQuestClaim();
    const original = await q1<{
      title: string;
      is_current: boolean;
      revision_no: number;
    }>("select title, is_current, revision_no from quest_revisions where id = $1", [
      fixture.revisionId,
    ]);

    const fkMessage = await captureError(
      createRevision(client, {
        entityType: "quest",
        entityId: fixture.questId,
        sourceId: "01890000-0000-7000-8000-000000009999",
        changeSummary: "Should fail on FK",
        content: { title: "Rolled back title" },
      }),
    );
    expect(fkMessage).toMatch(/foreign key/i);
    const countAfterFk = await q1<{ count: string }>(
      "select count(*)::text as count from quest_revisions where quest_id = $1",
      [fixture.questId],
    );
    expect(Number(countAfterFk.count)).toBe(1);
    const currentAfterFk = await q1<{
      title: string;
      is_current: boolean;
      revision_no: number;
    }>("select title, is_current, revision_no from quest_revisions where id = $1", [
      fixture.revisionId,
    ]);
    expect(currentAfterFk).toEqual(original);

    await expect(
      createRevision(client, {
        entityType: "quest",
        entityId: fixture.questId,
        sourceId: "not-a-uuid",
        changeSummary: "Invalid source id",
        content: { title: "Never created" },
      }),
    ).rejects.toMatchObject({ code: "invalid_source_id" });
    await expect(
      createRevision(client, {
        entityType: "quest",
        entityId: fixture.questId,
        sourceId: source.sourceId,
        changeSummary: "Empty content",
        content: {} as never,
      }),
    ).rejects.toBeInstanceOf(RevisionValidationError);
    await expect(
      createRevision(client, {
        entityType: "quest",
        entityId: fixture.questId,
        sourceId: source.sourceId,
        changeSummary: "   ",
        content: { title: "No summary" },
      }),
    ).rejects.toMatchObject({ code: "change_summary_required" });

    const guide = await createGuide({ noteOnly: true });
    const guideFkMessage = await captureError(
      createGuideDraftVersion(client, {
        guideId: guide.guideId,
        sourceId: "01890000-0000-7000-8000-000000009999",
        changeSummary: "Should fail on FK",
        contentSnapshot: { title: "Draft", items: [] },
        items: [],
      }),
    );
    expect(guideFkMessage).toMatch(/foreign key/i);
    await expect(
      createGuideDraftVersion(client, {
        guideId: guide.guideId,
        sourceId: source.sourceId,
        changeSummary: "Empty snapshot",
        contentSnapshot: {},
        items: [],
      }),
    ).rejects.toMatchObject({ code: "empty_content" });
    const versions = await q<{ id: string; status: string; content_hash: string }>(
      "select id, status, content_hash from guide_versions where guide_id = $1",
      [guide.guideId],
    );
    expect(versions).toEqual([
      { id: guide.guideVersionId, status: "published", content_hash: guide.contentHash },
    ]);
  });

  it("prepares a draft guide revision linked to source and change_event without changing published snapshots", async () => {
    const source = await createSource();
    const claim = await createQuestClaim();
    await linkClaimToSource(claim.claimId, source.sourceId);
    const guide = await createGuide({ questRevisionId: claim.revisionId });
    const event = await createChangeEvent(source.sourceId);
    await analyze(event, source.sourceId);

    const publishedBefore = await q1<{
      status: string;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
    }>("select status, content_snapshot, content_hash from guide_versions where id = $1", [
      guide.guideVersionId,
    ]);
    expect(publishedBefore).toEqual({
      status: "needs_review",
      content_snapshot: guide.contentSnapshot,
      content_hash: guide.contentHash,
    });

    const draftContent = {
      title: "Confirmed guide content",
      items: [{ position: 0, itemType: "quest", revisionId: claim.revisionId }],
    };
    const draft = await createGuideDraftVersion(client, {
      guideId: guide.guideId,
      sourceId: source.sourceId,
      changeEventId: event.eventId,
      changeSummary: "Confirmed guide update after review",
      contentSnapshot: draftContent,
      items: [{ itemType: "quest", questRevisionId: claim.revisionId }],
    });
    expect(draft).toMatchObject({
      guideId: guide.guideId,
      versionNo: 2,
      status: "draft",
      sourceId: source.sourceId,
      changeEventId: event.eventId,
      changeSummary: "Confirmed guide update after review",
    });
    expect(draft.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const newRow = await q1<{
      status: string;
      version_no: number;
      source_id: string;
      change_event_id: string | null;
      change_summary: string | null;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
      published_at: Date | null;
    }>(
      `select status, version_no, source_id, change_event_id, change_summary,
              content_snapshot, content_hash, published_at
         from guide_versions where id = $1`,
      [draft.guideVersionId],
    );
    expect(newRow).toEqual({
      status: "draft",
      version_no: 2,
      source_id: source.sourceId,
      change_event_id: event.eventId,
      change_summary: "Confirmed guide update after review",
      content_snapshot: draftContent,
      content_hash: draft.contentHash,
      published_at: null,
    });
    const oldAfter = await q1<{
      status: string;
      content_snapshot: Record<string, unknown>;
      content_hash: string;
    }>("select status, content_snapshot, content_hash from guide_versions where id = $1", [
      guide.guideVersionId,
    ]);
    expect(oldAfter).toEqual(publishedBefore);

    const secondDraft = await createGuideDraftVersion(client, {
      guideId: guide.guideId,
      sourceId: source.sourceId,
      changeEventId: null,
      changeSummary: "Second confirmed guide update",
      contentSnapshot: { title: "Third version", items: [] },
      items: [],
    });
    expect(secondDraft.versionNo).toBe(3);
    await expect(
      q(
        `insert into guide_versions
           (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
         values ($1, 3, 'draft', '{}'::jsonb, 'dup', now(), $2)`,
        [guide.guideId, seedSourceId],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("supports review decisions with revision links and preserves resolved/rejected history without auto-confirmation", async () => {
    const source = await createSource();
    const claim = await createQuestClaim();
    await linkClaimToSource(claim.claimId, source.sourceId);
    const guide = await createGuide({ questRevisionId: claim.revisionId });
    const event = await createChangeEvent(source.sourceId);
    await analyze(event, source.sourceId);

    const reviewItem = await q1<{ id: string }>(
      "select id from review_items where change_event_id = $1 and claim_id = $2",
      [event.eventId, claim.claimId],
    );
    const guideReviewItem = await q1<{ id: string }>(
      "select id from review_items where change_event_id = $1 and guide_id = $2",
      [event.eventId, guide.guideId],
    );

    const detail = await getReviewItem(client, reviewItem.id);
    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      id: reviewItem.id,
      status: "open",
      changeEventId: event.eventId,
      subject: { type: "claim", id: claim.claimId },
      resolutionRevision: null,
    });
    expect(detail?.changeEvent).toMatchObject({
      id: event.eventId,
      sourceId: source.sourceId,
      snapshotId: event.snapshotId,
    });
    expect(detail?.impactItems.map((item) => item.subjectType).sort()).toEqual(["claim", "quest"]);

    const account = await q1<{ id: string }>(
      `insert into accounts (email, password_hash, display_name, created_at, updated_at)
       values ($1, 'fixture-hash', 'T-703 Reviewer', now(), now()) returning id`,
      [`t703-reviewer-${Date.now()}-${Math.random()}@fixture.invalid`],
    );
    const started = await startReviewItem(client, {
      reviewItemId: reviewItem.id,
      assignedTo: account.id,
    });
    expect(started).toMatchObject({ status: "in_progress", assignedTo: account.id });

    const confirmedRevision = await createRevision(client, {
      entityType: "quest",
      entityId: claim.questId,
      sourceId: source.sourceId,
      changeEventId: event.eventId,
      changeSummary: "Confirmed after review",
      createdBy: account.id,
      content: { title: "Confirmed quest after review" },
    });

    const resolved = await resolveReviewItem(client, {
      reviewItemId: reviewItem.id,
      resolutionNote: "  Confirmed against updated quest revision  ",
      resolutionRevision: { type: "quest", id: confirmedRevision.revisionId },
    });
    expect(resolved).toMatchObject({
      status: "resolved",
      resolutionNote: "Confirmed against updated quest revision",
      resolutionRevision: { type: "quest", id: confirmedRevision.revisionId },
    });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);

    // Resolving does not auto-confirm the claim, auto-publish the guide or delete the task.
    const claimAfter = await q1<{ needs_review: boolean; confidence: string }>(
      "select needs_review, confidence from claims where id = $1",
      [claim.claimId],
    );
    expect(claimAfter).toEqual({ needs_review: true, confidence: "unconfirmed" });
    const guideAfter = await q1<{ status: string }>(
      "select status from guide_versions where id = $1",
      [guide.guideVersionId],
    );
    expect(guideAfter.status).toBe("needs_review");

    await expect(
      resolveReviewItem(client, {
        reviewItemId: guideReviewItem.id,
        resolutionNote: "Missing revision",
        resolutionRevision: { type: "quest", id: "01890000-0000-7000-8000-000000009998" },
      }),
    ).rejects.toMatchObject({ code: "revision_not_found" });

    const otherGuide = await createGuide({ noteOnly: true });
    await expect(
      resolveReviewItem(client, {
        reviewItemId: guideReviewItem.id,
        resolutionNote: "Wrong guide revision",
        resolutionRevision: { type: "guide_version", id: otherGuide.guideVersionId },
      }),
    ).rejects.toMatchObject({ code: "invalid_resolution_revision" });

    const rejected = await rejectReviewItem(client, {
      reviewItemId: guideReviewItem.id,
      resolutionNote: "No guide changes needed",
    });
    expect(rejected).toMatchObject({
      status: "rejected",
      resolutionNote: "No guide changes needed",
      resolutionRevision: null,
    });
    expect(rejected.resolvedAt).toBeInstanceOf(Date);

    await expect(
      resolveReviewItem(client, {
        reviewItemId: guideReviewItem.id,
        resolutionNote: "Cannot resolve a rejected task",
      }),
    ).rejects.toMatchObject({ code: "invalid_status_transition" });

    const preserved = await q<{ id: string; status: string; resolution_note: string | null }>(
      "select id, status, resolution_note from review_items where id = any($1::uuid[]) order by status::text",
      [[reviewItem.id, guideReviewItem.id]],
    );
    expect(preserved).toEqual([
      { id: guideReviewItem.id, status: "rejected", resolution_note: "No guide changes needed" },
      {
        id: reviewItem.id,
        status: "resolved",
        resolution_note: "Confirmed against updated quest revision",
      },
    ]);
    const historyCount = await q1<{ count: string }>(
      "select count(*)::text as count from claim_history where claim_id = $1",
      [claim.claimId],
    );
    expect(Number(historyCount.count)).toBe(1);
    await expect(getReviewItem(client, "not-a-uuid")).rejects.toBeInstanceOf(ReviewWorkflowError);
  });

  it("runs change_detect -> impact_analyze through pg-boss, tolerates redelivery and records retries in job_runs", async () => {
    const source = await createSource();
    const claim = await createQuestClaim();
    await linkClaimToSource(claim.claimId, source.sourceId);
    counter += 1;
    const firstAt = new Date(BASE_TIME.getTime() + counter * 10 * 60_000);
    await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: firstAt,
      normalizedText: "worker impact baseline\n",
    });
    const second = await insertSnapshot({
      sourceId: source.sourceId,
      fetchedAt: new Date(firstAt.getTime() + 60_000),
      normalizedText: "worker impact baseline\nworker impact changed\n",
    });

    const config = createWorkerConfig();
    const boss: PgBoss = createPgBoss(config);
    const { logger, logs } = createCapturingLogger();
    const worker = createWorker({ config, logger, client, boss });
    try {
      await worker.start();
      const startup = logs.find((entry) => entry.record.event === "startup");
      expect(startup?.record.queues).toEqual([
        "worker_smoke",
        "source_monitor",
        "change_detect",
        "impact_analyze",
        "backup",
        "exbo_item_preview",
        "exbo_item_apply",
      ]);
      const queueRow = await q1<{ name: string; retry_limit: number }>(
        "select name, retry_limit from pgboss.queue where name = $1",
        [IMPACT_ANALYZE_QUEUE],
      );
      expect(queueRow).toMatchObject({ name: "impact_analyze", retry_limit: 3 });

      const detectJobId = await boss.send(
        CHANGE_DETECT_QUEUE,
        { snapshotId: second.id, sourceId: source.sourceId },
        { id: second.id },
      );
      expect(detectJobId).toBe(second.id);

      const event = await waitFor(async () => {
        const rows = await q<{ id: string }>(
          "select id from change_events where snapshot_id = $1",
          [second.id],
        );
        return rows[0] ?? null;
      });
      const analysis = await waitFor(async () => {
        const rows = await q<{ id: string }>(
          "select id from impact_analyses where change_event_id = $1",
          [event.id],
        );
        return rows[0] ?? null;
      });
      expect(analysis.id).toEqual(expect.any(String));

      const impactJobRow = await waitFor(async () => {
        const rows = await q<{ state: string; name: string }>(
          "select state, name from pgboss.job where id::text = $1 and name = $2",
          [event.id, IMPACT_ANALYZE_QUEUE],
        );
        return rows[0]?.state === "completed" ? rows[0] : null;
      });
      expect(impactJobRow).toEqual({ state: "completed", name: "impact_analyze" });

      const impactRuns = await waitFor(async () => {
        const rows = (await listJobRuns(client, event.id)).filter(
          (run) => run.job_type === "impact_analyze" && run.status === "ok",
        );
        return rows.length === 1 ? rows : null;
      });
      expect(impactRuns[0]!.stats).toMatchObject({
        changeEventId: event.id,
        linkedClaims: 1,
        claimsMarked: 1,
        impactItems: 2,
      });

      // Redelivery of the same impact job is safe and recorded as another attempt.
      const impactDefinition = createImpactAnalyzeDefinition({ client, logger });
      await processTrackedJob(client, logger, impactDefinition, {
        id: event.id,
        data: { changeEventId: event.id, sourceId: source.sourceId, snapshotId: second.id },
        retryCount: 0,
      });
      const redeliveredRuns = (await listJobRuns(client, event.id)).filter(
        (run) => run.job_type === "impact_analyze" && run.status === "ok",
      );
      expect(redeliveredRuns).toHaveLength(2);
      expect(redeliveredRuns.some((run) => run.stats.duplicate === true)).toBe(true);

      // Redelivery of change_detect with an existing event re-asserts the impact job.
      const detectDefinition = createChangeDetectDefinition({ client, logger, boss });
      await processTrackedJob(client, logger, detectDefinition, {
        id: `${second.id}-redelivery`,
        data: { snapshotId: second.id, sourceId: source.sourceId },
        retryCount: 0,
      });
      const detectRuns = await listJobRuns(client, `${second.id}-redelivery`);
      expect(detectRuns).toHaveLength(1);
      expect(detectRuns[0]!.stats).toMatchObject({
        duplicate: true,
        changeEventId: event.id,
        impactAnalyzeJobState: "completed",
      });
      const eventCount = await q1<{ count: string }>(
        "select count(*)::text as count from change_events where source_id = $1",
        [source.sourceId],
      );
      expect(Number(eventCount.count)).toBe(1);
      const analysisCount = await q1<{ count: string }>(
        "select count(*)::text as count from impact_analyses where change_event_id = $1",
        [event.id],
      );
      expect(Number(analysisCount.count)).toBe(1);
      const reviewCount = await q1<{ count: string }>(
        "select count(*)::text as count from review_items where change_event_id = $1",
        [event.id],
      );
      expect(Number(reviewCount.count)).toBe(1);
      const historyCount = await q1<{ count: string }>(
        "select count(*)::text as count from claim_history where claim_id = $1",
        [claim.claimId],
      );
      expect(Number(historyCount.count)).toBe(1);
    } finally {
      await worker.stop("test_cleanup").catch(() => {});
    }

    // Permanent payload error is recorded once and not retried.
    await processTrackedJob(client, logger, createImpactAnalyzeDefinition({ client }), {
      id: "t703-invalid-payload",
      data: { changeEventId: "not-a-uuid", sourceId: source.sourceId, snapshotId: second.id },
      retryCount: 0,
    });
    const invalidRuns = await listJobRuns(client, "t703-invalid-payload");
    expect(invalidRuns).toHaveLength(1);
    expect(invalidRuns[0]).toMatchObject({
      job_type: "impact_analyze",
      status: "error",
      stats: { attempt: 1 },
    });

    // Transient failure is recorded, rethrown for pg-boss retry and counted per attempt.
    let attempts = 0;
    const flakyClient = {
      pool: client.pool,
      db: {
        transaction: async (...args: unknown[]) => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("simulated transient database failure");
          }
          return (client.db.transaction as (...inner: unknown[]) => Promise<unknown>)(...args);
        },
      },
    } as unknown as DbClient;
    const flakyDefinition = createImpactAnalyzeDefinition({ client: flakyClient, logger });
    const retryEvent = await q1<{ id: string }>(
      "select id from change_events where source_id = $1 limit 1",
      [source.sourceId],
    );
    const payload = {
      changeEventId: retryEvent.id,
      sourceId: source.sourceId,
      snapshotId: second.id,
    };
    await expect(
      processTrackedJob(client, logger, flakyDefinition, {
        id: "t703-retry-job",
        data: payload,
        retryCount: 0,
      }),
    ).rejects.toThrow(/simulated transient database failure/);
    await processTrackedJob(client, logger, flakyDefinition, {
      id: "t703-retry-job",
      data: payload,
      retryCount: 1,
    });
    const retryRuns = await listJobRuns(client, "t703-retry-job");
    expect(retryRuns.map((run) => run.status)).toEqual(["error", "ok"]);
    expect(retryRuns[0]!.stats).toMatchObject({ attempt: 1 });
    expect(retryRuns[1]!.stats).toMatchObject({ attempt: 2, duplicate: true });
    await dropPgBossSchema(client).catch(() => {});
  });

  it("forbids deleting guide versions that were ever published, even after needs_review/outdated/archived", async () => {
    for (const targetStatus of ["needs_review", "outdated", "archived"] as const) {
      const guide = await createGuide({ noteOnly: true });
      await q("update guide_versions set status = $2 where id = $1", [
        guide.guideVersionId,
        targetStatus,
      ]);
      const row = await q1<{
        status: string;
        published_at: Date | null;
        content_snapshot: Record<string, unknown>;
        content_hash: string;
      }>(
        "select status, published_at, content_snapshot, content_hash from guide_versions where id = $1",
        [guide.guideVersionId],
      );
      expect(row.status).toBe(targetStatus);
      expect(row.published_at).toBeInstanceOf(Date);
      expect(row.content_snapshot).toEqual(guide.contentSnapshot);
      expect(row.content_hash).toBe(guide.contentHash);

      await expect(
        q("delete from guide_versions where id = $1", [guide.guideVersionId]),
      ).rejects.toMatchObject({ code: "23514" });
      const after = await q1<{
        status: string;
        content_snapshot: Record<string, unknown>;
        content_hash: string;
      }>("select status, content_snapshot, content_hash from guide_versions where id = $1", [
        guide.guideVersionId,
      ]);
      expect(after).toEqual({
        status: targetStatus,
        content_snapshot: guide.contentSnapshot,
        content_hash: guide.contentHash,
      });
    }

    // published_at itself stays immutable (cannot be cleared to bypass the guard).
    const published = await createGuide({ noteOnly: true });
    await expect(
      q("update guide_versions set published_at = null where id = $1", [published.guideVersionId]),
    ).rejects.toMatchObject({ code: "23514" });
    const stillPublished = await q1<{ published_at: Date | null; status: string }>(
      "select published_at, status from guide_versions where id = $1",
      [published.guideVersionId],
    );
    expect(stillPublished.status).toBe("published");
    expect(stillPublished.published_at).toBeInstanceOf(Date);

    // A normal draft without published_at keeps the existing deletion policy.
    const draft = await createGuideDraftVersion(client, {
      guideId: published.guideId,
      sourceId: seedSourceId,
      changeSummary: "Draft that may be discarded",
      contentSnapshot: { title: "Discardable draft", items: [] },
      items: [],
    });
    await q("delete from guide_versions where id = $1", [draft.guideVersionId]);
    const remaining = await q<{ id: string }>("select id from guide_versions where guide_id = $1", [
      published.guideId,
    ]);
    expect(remaining).toEqual([{ id: published.guideVersionId }]);
  });

  it("requires resolution revisions to match the review subject kind and logical entity", async () => {
    const questA = await createQuestClaim();
    const questB = await createQuestClaim();
    const itemFixture = await createItemRevision();
    const guideA = await createGuide({ noteOnly: true });
    const guideB = await createGuide({ noteOnly: true });

    const newQuestARevision = await createRevision(client, {
      entityType: "quest",
      entityId: questA.questId,
      sourceId: seedSourceId,
      changeSummary: "Confirmed quest A revision",
      content: { title: "Quest A confirmed" },
    });
    const newQuestBRevision = await createRevision(client, {
      entityType: "quest",
      entityId: questB.questId,
      sourceId: seedSourceId,
      changeSummary: "Confirmed quest B revision",
      content: { title: "Quest B confirmed" },
    });
    const newGuideAVersion = await createGuideDraftVersion(client, {
      guideId: guideA.guideId,
      sourceId: seedSourceId,
      changeSummary: "Confirmed guide A version",
      contentSnapshot: { title: "Guide A confirmed", items: [] },
      items: [],
    });

    const expectOpen = async (reviewItemId: string) => {
      const row = await q1<{
        status: string;
        resolution_revision_type: string | null;
        resolution_revision_id: string | null;
      }>(
        "select status, resolution_revision_type, resolution_revision_id from review_items where id = $1",
        [reviewItemId],
      );
      expect(row).toEqual({
        status: "open",
        resolution_revision_type: null,
        resolution_revision_id: null,
      });
    };

    // 1. Quest review + correct quest revision of the same entity → success.
    const questReviewOk = await insertReviewItem({ questId: questA.questId });
    const resolvedQuest = await resolveReviewItem(client, {
      reviewItemId: questReviewOk,
      resolutionNote: "Quest revision confirmed",
      resolutionRevision: { type: "quest", id: newQuestARevision.revisionId },
    });
    expect(resolvedQuest).toMatchObject({
      status: "resolved",
      subject: { type: "quest", id: questA.questId },
      resolutionRevision: { type: "quest", id: newQuestARevision.revisionId },
    });

    // 2-4. Quest review + wrong entity / item revision / guide version → rejected.
    for (const invalidRevision of [
      { type: "quest" as const, id: newQuestBRevision.revisionId },
      { type: "item" as const, id: itemFixture.revisionId },
      { type: "guide_version" as const, id: guideA.guideVersionId },
    ]) {
      const reviewItemId = await insertReviewItem({ questId: questA.questId });
      await expect(
        resolveReviewItem(client, {
          reviewItemId,
          resolutionNote: "Should not attach foreign revision",
          resolutionRevision: invalidRevision,
        }),
      ).rejects.toMatchObject({ code: "invalid_resolution_revision" });
      await expectOpen(reviewItemId);
    }

    // 5. Claim review + revision of the same logical entity → success.
    const claimReviewOk = await insertReviewItem({ claimId: questA.claimId });
    const resolvedClaim = await resolveReviewItem(client, {
      reviewItemId: claimReviewOk,
      resolutionNote: "Claim entity revision confirmed",
      resolutionRevision: { type: "quest", id: newQuestARevision.revisionId },
    });
    expect(resolvedClaim).toMatchObject({
      status: "resolved",
      subject: { type: "claim", id: questA.claimId },
      resolutionRevision: { type: "quest", id: newQuestARevision.revisionId },
    });

    // 6-7. Claim review + another entity / another revision kind → rejected.
    for (const invalidRevision of [
      { type: "quest" as const, id: newQuestBRevision.revisionId },
      { type: "item" as const, id: itemFixture.revisionId },
      { type: "guide_version" as const, id: guideA.guideVersionId },
    ]) {
      const reviewItemId = await insertReviewItem({ claimId: questA.claimId });
      await expect(
        resolveReviewItem(client, {
          reviewItemId,
          resolutionNote: "Should not attach foreign revision",
          resolutionRevision: invalidRevision,
        }),
      ).rejects.toMatchObject({ code: "invalid_resolution_revision" });
      await expectOpen(reviewItemId);
    }

    // 8. Guide review + guide version of the same guide → success.
    const guideReviewOk = await insertReviewItem({ guideId: guideA.guideId });
    const resolvedGuide = await resolveReviewItem(client, {
      reviewItemId: guideReviewOk,
      resolutionNote: "Guide version confirmed",
      resolutionRevision: { type: "guide_version", id: newGuideAVersion.guideVersionId },
    });
    expect(resolvedGuide).toMatchObject({
      status: "resolved",
      subject: { type: "guide", id: guideA.guideId },
      resolutionRevision: { type: "guide_version", id: newGuideAVersion.guideVersionId },
    });

    // 9-10. Guide review + other guide's version / arbitrary unrelated revision → rejected.
    for (const invalidRevision of [
      { type: "guide_version" as const, id: guideB.guideVersionId },
      { type: "quest" as const, id: newQuestARevision.revisionId },
      { type: "item" as const, id: itemFixture.revisionId },
    ]) {
      const reviewItemId = await insertReviewItem({ guideId: guideA.guideId });
      await expect(
        resolveReviewItem(client, {
          reviewItemId,
          resolutionNote: "Should not attach foreign revision",
          resolutionRevision: invalidRevision,
        }),
      ).rejects.toMatchObject({ code: "invalid_resolution_revision" });
      await expectOpen(reviewItemId);
    }

    // Claim subject pointing to an item revision also accepts only that item entity.
    const itemClaim = await q1<{ id: string }>(
      `insert into claims (claim_key, value, confidence, item_revision_id, created_at, updated_at)
       values ($1, '{"fixture":true}'::jsonb, 'unconfirmed', $2, now(), now()) returning id`,
      [`t703.item.claim.${Date.now()}`, itemFixture.revisionId],
    );
    const itemClaimReview = await insertReviewItem({ claimId: itemClaim.id });
    const resolvedItemClaim = await resolveReviewItem(client, {
      reviewItemId: itemClaimReview,
      resolutionNote: "Item claim revision confirmed",
      resolutionRevision: { type: "item", id: itemFixture.revisionId },
    });
    expect(resolvedItemClaim).toMatchObject({
      status: "resolved",
      resolutionRevision: { type: "item", id: itemFixture.revisionId },
    });
  });

  it("verifies guide draft content_hash against content_snapshot and never stores a mismatched hash", async () => {
    const guide = await createGuide({ noteOnly: true });
    const publishedBefore = await q1<{
      content_snapshot: Record<string, unknown>;
      content_hash: string;
      status: string;
    }>("select content_snapshot, content_hash, status from guide_versions where id = $1", [
      guide.guideVersionId,
    ]);

    const snapshot = {
      title: "Hash-checked guide",
      items: [{ position: 0, itemType: "note", note: "x" }],
    };
    const expectedHash = computeGuideContentHash(snapshot);
    const withHash = await createGuideDraftVersion(client, {
      guideId: guide.guideId,
      sourceId: seedSourceId,
      changeSummary: "Draft with explicit matching hash",
      contentSnapshot: snapshot,
      contentHash: expectedHash,
      items: [{ itemType: "note", note: "x" }],
    });
    expect(withHash.contentHash).toBe(expectedHash);
    expect(withHash.versionNo).toBe(2);
    const stored = await q1<{ content_hash: string; content_snapshot: Record<string, unknown> }>(
      "select content_hash, content_snapshot from guide_versions where id = $1",
      [withHash.guideVersionId],
    );
    expect(stored).toEqual({ content_hash: expectedHash, content_snapshot: snapshot });

    const mismatchSnapshot = { title: "Must not be stored", items: [] };
    await expect(
      createGuideDraftVersion(client, {
        guideId: guide.guideId,
        sourceId: seedSourceId,
        changeSummary: "Draft with wrong hash",
        contentSnapshot: mismatchSnapshot,
        contentHash: "0".repeat(64),
        items: [],
      }),
    ).rejects.toMatchObject({ code: "content_hash_mismatch" });
    const afterReject = await q<{ id: string; version_no: number; content_hash: string }>(
      "select id, version_no, content_hash from guide_versions where guide_id = $1 order by version_no",
      [guide.guideId],
    );
    expect(afterReject).toEqual([
      { id: guide.guideVersionId, version_no: 1, content_hash: guide.contentHash },
      { id: withHash.guideVersionId, version_no: 2, content_hash: expectedHash },
    ]);
    const publishedAfter = await q1<{
      content_snapshot: Record<string, unknown>;
      content_hash: string;
      status: string;
    }>("select content_snapshot, content_hash, status from guide_versions where id = $1", [
      guide.guideVersionId,
    ]);
    expect(publishedAfter).toEqual(publishedBefore);

    // Next version number is not consumed by the rejected attempt.
    const withoutHash = await createGuideDraftVersion(client, {
      guideId: guide.guideId,
      sourceId: seedSourceId,
      changeSummary: "Draft with computed hash",
      contentSnapshot: mismatchSnapshot,
      items: [],
    });
    expect(withoutHash.versionNo).toBe(3);
    expect(withoutHash.contentHash).toBe(computeGuideContentHash(mismatchSnapshot));
  });

  it("enforces impact_analyses, impact_items and impact_item_review_items uniqueness with SQLSTATE 23505", async () => {
    const source = await createSource();
    const claim = await createQuestClaim();
    await linkClaimToSource(claim.claimId, source.sourceId);
    const event = await createChangeEvent(source.sourceId);
    await analyze(event, source.sourceId);

    await expect(
      q(
        `insert into impact_analyses (change_event_id, source_id, snapshot_id, analyzed_at)
         values ($1, $2, $3, now())`,
        [event.eventId, source.sourceId, event.snapshotId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const item = await q1<{ id: string }>(
      "select id from impact_items where change_event_id = $1 limit 1",
      [event.eventId],
    );
    await expect(
      q(
        `insert into impact_items
           (analysis_id, change_event_id, subject_type, subject_id, reason, result, analyzed_at)
         select analysis_id, change_event_id, subject_type, subject_id, reason, result, analyzed_at
           from impact_items where id = $1`,
        [item.id],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const link = await q1<{ impact_item_id: string; review_item_id: string }>(
      "select impact_item_id, review_item_id from impact_item_review_items limit 1",
    );
    await expect(
      q(
        `insert into impact_item_review_items (impact_item_id, review_item_id)
         values ($1, $2)`,
        [link.impact_item_id, link.review_item_id],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });
});
