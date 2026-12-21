import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  CLAIM_EVIDENCE_MAX_PER_CLAIM,
  CLAIM_REVIEW_ACTION,
  CLAIM_SUBJECT_TYPES,
  MANUAL_OWNER_OBSERVATION_CODE,
  MANUAL_OWNER_OBSERVATION_URL,
  addClaimEvidence,
  createClaim,
  defaultClaimHistoryQuery,
  defaultClaimsListQuery,
  getClaim,
  getClaimReviewDetail,
  listClaimHistory,
  listClaims,
  parseClaimEvidenceInput,
  parseCreateClaimInput,
  parseUpdateSourceInput,
  reviewClaim,
  updateSource,
  type ClaimCreateInput,
  type ClaimEvidenceInput,
  type ClaimMutationResult,
  type ClaimReviewContext,
  type ClaimReviewInput,
  type ClaimSubjectType,
} from "../../src/index.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;
let seedSourceId: string;

const CHECK_VIOLATION = "23514";

const SOURCE_A_ID = "0199f0a0-0000-7000-8000-000000007101";
const SOURCE_B_ID = "0199f0a0-0000-7000-8000-000000007102";
const SOURCE_INACTIVE_ID = "0199f0a0-0000-7000-8000-000000007103";
const MISSING_SOURCE_ID = "0199f0a0-0000-7000-8000-000000007998";
const SNAPSHOT_A_ID = "0199f0a0-0000-7000-8000-000000007201";
const SNAPSHOT_B_ID = "0199f0a0-0000-7000-8000-000000007211";
const MISSING_SNAPSHOT_ID = "0199f0a0-0000-7000-8000-000000007997";
const MISSING_REVISION_ID = "0199f0a0-0000-7000-8000-000000007999";
const MISSING_CLAIM_ID = "0199f0a0-0000-7000-8000-000000007996";
const SECRET_RAW_KEY = "raw/fixture/claims-secret-object-key";

const REVISION_BY_SUBJECT: Readonly<Record<ClaimSubjectType, string>> = {
  quest_revision_id: "0199f0a0-0000-7000-8000-000000007401",
  quest_step_revision_id: "0199f0a0-0000-7000-8000-000000007402",
  dialogue_option_revision_id: "0199f0a0-0000-7000-8000-000000007403",
  choice_consequence_revision_id: "0199f0a0-0000-7000-8000-000000007404",
  step_reward_revision_id: "0199f0a0-0000-7000-8000-000000007405",
  quest_edge_revision_id: "0199f0a0-0000-7000-8000-000000007406",
  step_condition_revision_id: "0199f0a0-0000-7000-8000-000000007407",
  map_marker_revision_id: "0199f0a0-0000-7000-8000-000000007408",
  collectible_revision_id: "0199f0a0-0000-7000-8000-000000007409",
  item_revision_id: "0199f0a0-0000-7000-8000-000000007410",
  faction_revision_id: "0199f0a0-0000-7000-8000-000000007411",
  reward_campaign_revision_id: "0199f0a0-0000-7000-8000-000000007412",
};

const ITEM_REVISION_ID = REVISION_BY_SUBJECT.item_revision_id;
const FACTION_REVISION_ID = REVISION_BY_SUBJECT.faction_revision_id;
const QUEST_REVISION_ID = REVISION_BY_SUBJECT.quest_revision_id;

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

async function createClaimFromRaw(raw: unknown): Promise<ClaimMutationResult> {
  const parsed = parseCreateClaimInput(raw);
  if (!parsed.success) {
    throw new Error(`Invalid fixture claim input: ${JSON.stringify(parsed.issues)}`);
  }
  return createClaim(client, parsed.data);
}

function evidenceFromRaw(raw: unknown): ClaimEvidenceInput {
  const parsed = parseClaimEvidenceInput(raw);
  if (!parsed.success) {
    throw new Error(`Invalid fixture evidence input: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.data;
}

function directClaimInput(overrides: Partial<ClaimCreateInput> = {}): ClaimCreateInput {
  return {
    subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
    claimKey: "fixture.direct.claim",
    value: { fixture: true },
    confidence: "unconfirmed",
    notes: null,
    evidence: [],
    ...overrides,
  };
}

function directEvidence(overrides: Partial<ClaimEvidenceInput> = {}): ClaimEvidenceInput {
  return {
    sourceId: SOURCE_A_ID,
    snapshotId: null,
    url: "https://example.invalid/claims-source-a#fixture",
    quote: "Fixture quote",
    locator: null,
    seenAt: "2026-03-10T08:00:00.000Z",
    ...overrides,
  };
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

async function insertRevisionFixtures(): Promise<void> {
  // Synthetic revision fixtures only (example.invalid, test slugs/codes).
  const quest = await q1<{ id: string }>(
    "insert into quests (slug, quest_type, created_at, updated_at) values ('it-claims-quest-a', 'side', now(), now()) returning id",
  );
  const quest2 = await q1<{ id: string }>(
    "insert into quests (slug, quest_type, created_at, updated_at) values ('it-claims-quest-b', 'side', now(), now()) returning id",
  );
  await q(
    `insert into quest_revisions (id, quest_id, revision_no, source_id, created_at, title)
     values ($1, $2, 1, $3, now(), 'Fixture quest')`,
    [REVISION_BY_SUBJECT.quest_revision_id, quest.id, seedSourceId],
  );

  const step = await q1<{ id: string }>(
    `insert into quest_steps (quest_id, step_key, position, created_at, updated_at)
     values ($1, 'step-1', 0, now(), now()) returning id`,
    [quest.id],
  );
  await q(
    `insert into quest_step_revisions
       (id, quest_step_id, revision_no, source_id, created_at, title, description, step_type)
     values ($1, $2, 1, $3, now(), 'Fixture step', 'Fixture step description', 'talk')`,
    [REVISION_BY_SUBJECT.quest_step_revision_id, step.id, seedSourceId],
  );

  const node = await q1<{ id: string }>(
    `insert into dialogue_nodes (dialogue_id, quest_id, step_id, node_key, created_at)
     values (gen_random_uuid(), $1, $2, 'node-1', now()) returning id`,
    [quest.id, step.id],
  );
  await q(
    `insert into dialogue_node_revisions
       (id, node_id, revision_no, source_id, created_at, speaker, text, position)
     values ($1, $2, 1, $3, now(), 'Fixture NPC', 'Fixture dialogue line', 0)`,
    ["0199f0a0-0000-7000-8000-000000007421", node.id, seedSourceId],
  );
  const option = await q1<{ id: string }>(
    `insert into dialogue_options (node_id, option_key, created_at)
     values ($1, 'option-1', now()) returning id`,
    [node.id],
  );
  await q(
    `insert into dialogue_option_revisions
       (id, option_id, revision_no, source_id, created_at, text, position)
     values ($1, $2, 1, $3, now(), 'Fixture option', 0)`,
    [REVISION_BY_SUBJECT.dialogue_option_revision_id, option.id, seedSourceId],
  );

  const consequence = await q1<{ id: string }>(
    `insert into choice_consequences (option_id, consequence_key, created_at)
     values ($1, 'consequence-1', now()) returning id`,
    [option.id],
  );
  await q(
    `insert into choice_consequence_revisions
       (id, choice_consequence_id, revision_no, source_id, created_at, consequence_type, description)
     values ($1, $2, 1, $3, now(), 'reward', 'Fixture consequence')`,
    [REVISION_BY_SUBJECT.choice_consequence_revision_id, consequence.id, seedSourceId],
  );

  const stepReward = await q1<{ id: string }>(
    `insert into step_rewards (step_id, reward_key, created_at)
     values ($1, 'reward-1', now()) returning id`,
    [step.id],
  );
  await q(
    `insert into step_reward_revisions
       (id, step_reward_id, revision_no, source_id, created_at, reward_type)
     values ($1, $2, 1, $3, now(), 'currency')`,
    [REVISION_BY_SUBJECT.step_reward_revision_id, stepReward.id, seedSourceId],
  );

  const edge = await q1<{ id: string }>(
    `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
     values ($1, $2, 'unlocks', now()) returning id`,
    [quest.id, quest2.id],
  );
  await q(
    `insert into quest_edge_revisions (id, quest_edge_id, revision_no, source_id, created_at)
     values ($1, $2, 1, $3, now())`,
    [REVISION_BY_SUBJECT.quest_edge_revision_id, edge.id, seedSourceId],
  );

  const condition = await q1<{ id: string }>(
    `insert into step_conditions (step_id, condition_key, created_at)
     values ($1, 'condition-1', now()) returning id`,
    [step.id],
  );
  await q(
    `insert into step_condition_revisions
       (id, step_condition_id, revision_no, source_id, created_at, condition_type)
     values ($1, $2, 1, $3, now(), 'other')`,
    [REVISION_BY_SUBJECT.step_condition_revision_id, condition.id, seedSourceId],
  );

  const mapSource = await q1<{ id: string }>(
    `insert into map_sources
       (title, license_name, attribution_text, coordinate_system, source_object_key, created_at, updated_at)
     values ('Fixture map source', 'Fixture license', 'Fixture attribution', '{}'::jsonb,
       'fixture/map-source-placeholder', now(), now())
     returning id`,
  );
  const mapLayer = await q1<{ id: string }>(
    `insert into map_layers (map_source_id, code, title, layer_type, coordinate_system, created_at)
     values ($1, 'it_claims_layer', 'Fixture layer', 'markers', '{}'::jsonb, now()) returning id`,
    [mapSource.id],
  );
  const marker = await q1<{ id: string }>(
    `insert into map_markers (layer_id, marker_key, created_at)
     values ($1, 'marker-1', now()) returning id`,
    [mapLayer.id],
  );
  await q(
    `insert into map_marker_revisions
       (id, marker_id, revision_no, source_id, created_at, marker_type, title, x_norm, y_norm)
     values ($1, $2, 1, $3, now(), 'other', 'Fixture marker', 0.5, 0.5)`,
    [REVISION_BY_SUBJECT.map_marker_revision_id, marker.id, seedSourceId],
  );

  const collectible = await q1<{ id: string }>(
    "insert into collectibles (code, created_at) values ('it_claims_collectible', now()) returning id",
  );
  await q(
    `insert into collectible_revisions (id, collectible_id, revision_no, source_id, created_at, title)
     values ($1, $2, 1, $3, now(), 'Fixture collectible')`,
    [REVISION_BY_SUBJECT.collectible_revision_id, collectible.id, seedSourceId],
  );

  const item = await q1<{ id: string }>(
    "insert into items (slug, created_at) values ('it-claims-item', now()) returning id",
  );
  await q(
    `insert into item_revisions (id, item_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture item')`,
    [REVISION_BY_SUBJECT.item_revision_id, item.id, seedSourceId],
  );

  const faction = await q1<{ id: string }>(
    "insert into factions (code, created_at, updated_at) values ('it_claims_faction', now(), now()) returning id",
  );
  await q(
    `insert into faction_revisions (id, faction_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture faction')`,
    [REVISION_BY_SUBJECT.faction_revision_id, faction.id, seedSourceId],
  );

  const campaign = await q1<{ id: string }>(
    `insert into reward_campaigns (slug, kind, created_at, updated_at)
     values ('it-claims-campaign', 'other', now(), now()) returning id`,
  );
  await q(
    `insert into reward_campaign_revisions
       (id, campaign_id, revision_no, title, source_id, created_at)
     values ($1, $2, 1, 'Fixture campaign', $3, now())`,
    [REVISION_BY_SUBJECT.reward_campaign_revision_id, campaign.id, seedSourceId],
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
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active, created_at, updated_at)
     values
       ($1, 'claims_fixture_source_a', 'Claims fixture source A', 'https://example.invalid/claims-source-a',
        'official_site', 1, '{}'::jsonb, true, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z'),
       ($2, 'claims_fixture_source_b', 'Claims fixture source B', 'https://example.invalid/claims-source-b',
        'community_guide', 3, '{}'::jsonb, true, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z'),
       ($3, 'claims_fixture_source_inactive', 'Claims fixture source inactive', 'https://example.invalid/claims-source-inactive',
        'wiki', 2, '{}'::jsonb, false, '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`,
    [SOURCE_A_ID, SOURCE_B_ID, SOURCE_INACTIVE_ID],
  );
  await q(
    `insert into source_snapshots
       (id, source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text,
        idempotency_key, created_at)
     values
       ($1, $2, '2026-03-10T08:00:00Z', 'https://example.invalid/claims-source-a', 200, 'fixture-claims-hash-a',
        $4, 'Fixture snapshot A text', 'fixture:claims:snap:a', '2026-03-10T08:00:00Z'),
       ($3, $5, '2026-03-11T08:00:00Z', 'https://example.invalid/claims-source-b', 200, 'fixture-claims-hash-b',
        $4, 'Fixture snapshot B text', 'fixture:claims:snap:b', '2026-03-11T08:00:00Z')`,
    [SNAPSHOT_A_ID, SOURCE_A_ID, SNAPSHOT_B_ID, SECRET_RAW_KEY, SOURCE_B_ID],
  );

  await insertRevisionFixtures();
});

afterAll(async () => {
  if (client) {
    await closeDbClient(client);
  }
});

describe("claims service on PostgreSQL 18", () => {
  const subjectClaimIds: Partial<Record<ClaimSubjectType, string>> = {};

  it("creates a claim for each of the 12 typed subjects and stores only the matching column", async () => {
    for (const type of CLAIM_SUBJECT_TYPES) {
      const revisionId = REVISION_BY_SUBJECT[type];
      const result = await createClaimFromRaw({
        subject: { type, revisionId },
        claimKey: `fixture.subject.${type}`,
        value: { type, fixture: true },
      });
      expect(result.ok, type).toBe(true);
      if (!result.ok) {
        continue;
      }
      const claim = result.claim;
      expect(claim.subject, type).toEqual({ type, revisionId });
      expect(claim.confidence, type).toBe("unconfirmed");
      expect(claim.evidence, type).toEqual([]);
      expect(claim.evidenceCount, type).toBe(0);
      expect(claim.needsReview, type).toBe(false);
      expect(claim.value, type).toEqual({ type, fixture: true });
      expect(claim.notes, type).toBeNull();
      subjectClaimIds[type] = claim.id;

      const row = await q1<Record<string, unknown>>(
        `select ${CLAIM_SUBJECT_TYPES.join(", ")} from claims where id = $1`,
        [claim.id],
      );
      const nonNull = CLAIM_SUBJECT_TYPES.filter((column) => row[column] !== null);
      expect(nonNull, type).toEqual([type]);
      expect(row[type], type).toBe(revisionId);

      const readBack = await getClaim(client, claim.id);
      expect(readBack, type).toEqual(claim);
    }
    expect(Object.keys(subjectClaimIds)).toHaveLength(12);
  });

  it("maps a missing typed revision to subject_not_found without creating a claim", async () => {
    const result = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: MISSING_REVISION_ID },
      claimKey: "fixture.missing.subject",
      value: { fixture: true },
    });
    expect(result).toEqual({ ok: false, error: "subject_not_found" });
    const rows = await q("select id from claims where claim_key = 'fixture.missing.subject'");
    expect(rows).toHaveLength(0);
  });

  it("reads a claim with evidence and lists claims with confidence/subject filters and pagination", async () => {
    const alpha = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: "fixture.list.alpha",
      value: { label: "alpha" },
      confidence: "unconfirmed",
      notes: "Fixture list alpha",
      evidence: [
        {
          sourceId: SOURCE_A_ID,
          snapshotId: SNAPSHOT_A_ID,
          url: "https://example.invalid/claims-source-a#alpha",
          quote: "Fixture alpha quote",
          locator: "line 1",
          seenAt: "2026-03-10T09:00:00Z",
        },
      ],
    });
    expect(alpha.ok).toBe(true);
    const beta = await createClaimFromRaw({
      subject: { type: "faction_revision_id", revisionId: FACTION_REVISION_ID },
      claimKey: "fixture.list.beta",
      value: { label: "beta" },
    });
    expect(beta.ok).toBe(true);
    const gamma = await createClaimFromRaw({
      subject: { type: "quest_revision_id", revisionId: QUEST_REVISION_ID },
      claimKey: "fixture.list.gamma",
      value: { label: "gamma" },
      confidence: "unconfirmed",
      evidence: [
        {
          sourceId: seedSourceId,
          url: MANUAL_OWNER_OBSERVATION_URL,
          quote: "Fixture manual observation",
        },
      ],
    });
    expect(gamma.ok).toBe(true);
    if (!alpha.ok || !beta.ok || !gamma.ok) {
      return;
    }
    expect(alpha.claim.confidence).toBe("unconfirmed");
    expect(gamma.claim.confidence).toBe("unconfirmed");
    // T-202 creates only unconfirmed claims; promote two fixture rows directly
    // in SQL solely to exercise the confidence list filters.
    await q(
      "update claims set confidence = 'community', updated_at = now() where id = any($1::uuid[])",
      [[alpha.claim.id, gamma.claim.id]],
    );

    const alphaDetail = await getClaim(client, alpha.claim.id);
    expect(alphaDetail).not.toBeNull();
    expect(alphaDetail?.evidenceCount).toBe(1);
    expect(alphaDetail?.evidence).toHaveLength(1);
    expect(alphaDetail?.evidence[0]).toEqual({
      id: expect.any(String),
      claimId: alpha.claim.id,
      sourceId: SOURCE_A_ID,
      snapshotId: SNAPSHOT_A_ID,
      url: "https://example.invalid/claims-source-a#alpha",
      quote: "Fixture alpha quote",
      locator: "line 1",
      seenAt: "2026-03-10T09:00:00.000Z",
    });
    const serialized = JSON.stringify(alphaDetail);
    expect(serialized).not.toContain(SECRET_RAW_KEY);
    expect(serialized).not.toContain("raw_object_key");
    expect(serialized).not.toContain("idempotency");
    expect(await getClaim(client, MISSING_CLAIM_ID)).toBeNull();

    const community = await listClaims(client, {
      ...defaultClaimsListQuery(),
      confidence: "community",
    });
    expect(community.total).toBe(2);
    expect(community.totalPages).toBe(1);
    expect(community.query.confidence).toBe("community");
    expect(new Set(community.items.map((item) => item.id))).toEqual(
      new Set([alpha.claim.id, gamma.claim.id]),
    );
    expect(community.items.every((item) => item.confidence === "community")).toBe(true);
    for (const item of community.items) {
      expect(Object.hasOwn(item, "evidence")).toBe(false);
    }
    expect(community.items.find((item) => item.id === alpha.claim.id)?.evidenceCount).toBe(1);

    const faction = await listClaims(client, {
      ...defaultClaimsListQuery(),
      subjectType: "faction_revision_id",
    });
    expect(faction.total).toBe(2);
    expect(new Set(faction.items.map((item) => item.id))).toEqual(
      new Set([beta.claim.id, subjectClaimIds.faction_revision_id]),
    );
    expect(faction.items.every((item) => item.subject.type === "faction_revision_id")).toBe(true);

    const unconfirmed = await listClaims(client, {
      ...defaultClaimsListQuery(),
      confidence: "unconfirmed",
    });
    expect(unconfirmed.total).toBe(13);
    expect(unconfirmed.items.every((item) => item.confidence === "unconfirmed")).toBe(true);
    expect(unconfirmed.items.some((item) => item.id === beta.claim.id)).toBe(true);

    const combined = await listClaims(client, {
      ...defaultClaimsListQuery(),
      confidence: "community",
      subjectType: "quest_revision_id",
    });
    expect(combined.items.map((item) => item.id)).toEqual([gamma.claim.id]);

    const seen: string[] = [];
    for (const pageNumber of [1, 2]) {
      const page = await listClaims(client, {
        ...defaultClaimsListQuery(),
        confidence: "community",
        page: pageNumber,
        pageSize: 1,
      });
      expect(page.total).toBe(2);
      expect(page.totalPages).toBe(2);
      expect(page.items).toHaveLength(1);
      seen.push(...page.items.map((item) => item.id));
    }
    expect(new Set(seen)).toEqual(new Set([alpha.claim.id, gamma.claim.id]));

    const outOfRange = await listClaims(client, {
      ...defaultClaimsListQuery(),
      confidence: "community",
      page: 5,
      pageSize: 1,
    });
    expect(outOfRange.total).toBe(2);
    expect(outOfRange.totalPages).toBe(2);
    expect(outOfRange.items).toEqual([]);
    expect(Number.isNaN(Date.parse(outOfRange.generatedAt))).toBe(false);
  });

  it("stores multiple evidences from the same source without deduplication", async () => {
    const result = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: "fixture.evidence.multi.same.source",
      value: { label: "multi" },
      confidence: "unconfirmed",
      evidence: [
        {
          sourceId: SOURCE_A_ID,
          snapshotId: SNAPSHOT_A_ID,
          url: "https://example.invalid/claims-source-a#part-1",
          quote: "Fixture part 1",
          seenAt: "2026-03-10T10:00:00Z",
        },
        {
          sourceId: SOURCE_A_ID,
          url: "https://example.invalid/claims-source-a#part-2",
          locator: "section 2",
          seenAt: "2026-03-10T10:01:00Z",
        },
        {
          sourceId: SOURCE_A_ID,
          snapshotId: SNAPSHOT_A_ID,
          url: "https://example.invalid/claims-source-a#part-3",
          quote: "Fixture part 3",
          seenAt: "2026-03-10T10:02:00Z",
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const claim = result.claim;
    expect(claim.confidence).toBe("unconfirmed");
    expect(claim.evidenceCount).toBe(3);
    expect(claim.evidence).toHaveLength(3);
    expect(claim.evidence.map((item) => item.sourceId)).toEqual([
      SOURCE_A_ID,
      SOURCE_A_ID,
      SOURCE_A_ID,
    ]);
    expect(claim.evidence.map((item) => item.snapshotId)).toEqual([
      SNAPSHOT_A_ID,
      null,
      SNAPSHOT_A_ID,
    ]);
    expect(claim.evidence.map((item) => item.url)).toEqual([
      "https://example.invalid/claims-source-a#part-1",
      "https://example.invalid/claims-source-a#part-2",
      "https://example.invalid/claims-source-a#part-3",
    ]);
    expect(claim.evidence.map((item) => item.seenAt)).toEqual([
      "2026-03-10T10:00:00.000Z",
      "2026-03-10T10:01:00.000Z",
      "2026-03-10T10:02:00.000Z",
    ]);
    const stored = await q1<{ count: number }>(
      "select count(*)::int as count from claim_sources where claim_id = $1 and source_id = $2",
      [claim.id, SOURCE_A_ID],
    );
    expect(stored.count).toBe(3);
  });

  it("rejects verified_multi and verified_official on creation and keeps multi-source claims unconfirmed", async () => {
    const multiEvidence = [
      {
        sourceId: SOURCE_A_ID,
        snapshotId: SNAPSHOT_A_ID,
        url: "https://example.invalid/claims-source-a#multi",
        quote: "Fixture source A",
      },
      {
        sourceId: SOURCE_B_ID,
        snapshotId: SNAPSHOT_B_ID,
        url: "https://example.invalid/claims-source-b#multi",
        quote: "Fixture source B",
      },
    ];
    const officialEvidence = [
      {
        sourceId: SOURCE_A_ID,
        snapshotId: SNAPSHOT_A_ID,
        url: "https://example.invalid/claims-source-a#official",
        quote: "Fixture official",
      },
    ];

    // Parsing rejects every non-unconfirmed status even with strong evidence.
    for (const [confidence, evidence] of [
      ["verified_multi", multiEvidence],
      ["verified_official", officialEvidence],
      ["community", officialEvidence],
      ["disputed", officialEvidence],
      ["outdated", officialEvidence],
    ] as const) {
      const parsed = parseCreateClaimInput({
        subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
        claimKey: `fixture.evidence.parsed.${confidence}`,
        value: { label: confidence },
        confidence,
        evidence,
      });
      expect(parsed.success, confidence).toBe(false);
      if (!parsed.success) {
        expect(
          parsed.issues.some(
            (issue) => issue.path === "confidence" && issue.code === "confidence_review_required",
          ),
          confidence,
        ).toBe(true);
      }
    }

    // Direct service calls are rejected before any row is created.
    for (const [confidence, evidence, key] of [
      ["verified_multi", multiEvidence, "fixture.evidence.multi.source.verified"],
      ["verified_official", officialEvidence, "fixture.evidence.official"],
    ] as const) {
      const rejected = await createClaim(
        client,
        directClaimInput({
          claimKey: key,
          confidence,
          evidence: evidence.map((item) => ({
            sourceId: item.sourceId,
            snapshotId: item.snapshotId,
            url: item.url,
            quote: item.quote,
            locator: null,
            seenAt: null,
          })),
        }),
      );
      expect(rejected, confidence).toEqual({ ok: false, error: "confidence_review_required" });
      const rows = await q("select id from claims where claim_key = $1", [key]);
      expect(rows, confidence).toHaveLength(0);
    }

    // The same multi-source evidence is accepted on an ordinary unconfirmed claim.
    const multi = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: "fixture.evidence.multi.source.unconfirmed",
      value: { label: "multi source" },
      evidence: multiEvidence,
    });
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.claim.confidence).toBe("unconfirmed");
      expect(multi.claim.evidence.map((item) => item.sourceId)).toEqual([SOURCE_A_ID, SOURCE_B_ID]);
      expect(multi.claim.evidenceCount).toBe(2);
    }

    const official = await createClaimFromRaw({
      subject: { type: "faction_revision_id", revisionId: FACTION_REVISION_ID },
      claimKey: "fixture.evidence.official.unconfirmed",
      value: { side: "neutral" },
      evidence: officialEvidence,
    });
    expect(official.ok).toBe(true);
    if (official.ok) {
      expect(official.claim.confidence).toBe("unconfirmed");
      expect(official.claim.evidenceCount).toBe(1);
    }
  });

  it("rolls back the whole createClaim when one evidence item fails", async () => {
    const countsBefore = await q1<{ claims: number; evidence: number }>(
      `select (select count(*)::int from claims) as claims,
              (select count(*)::int from claim_sources) as evidence`,
    );

    const cases: Array<{ claimKey: string; raw: Record<string, unknown>; error: string }> = [
      {
        claimKey: "fixture.rollback.missing.source",
        raw: {
          subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
          claimKey: "fixture.rollback.missing.source",
          value: { fixture: true },
          confidence: "unconfirmed",
          evidence: [
            {
              sourceId: SOURCE_A_ID,
              url: "https://example.invalid/claims-source-a#ok",
              quote: "ok",
            },
            {
              sourceId: MISSING_SOURCE_ID,
              url: "https://example.invalid/missing",
              quote: "missing",
            },
          ],
        },
        error: "source_not_found",
      },
      {
        claimKey: "fixture.rollback.snapshot.mismatch",
        raw: {
          subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
          claimKey: "fixture.rollback.snapshot.mismatch",
          value: { fixture: true },
          confidence: "unconfirmed",
          evidence: [
            {
              sourceId: SOURCE_A_ID,
              snapshotId: SNAPSHOT_A_ID,
              url: "https://example.invalid/claims-source-a#ok",
              quote: "ok",
            },
            {
              sourceId: SOURCE_B_ID,
              snapshotId: SNAPSHOT_A_ID,
              url: "https://example.invalid/claims-source-b#wrong-snapshot",
              quote: "wrong snapshot",
            },
          ],
        },
        error: "snapshot_source_mismatch",
      },
      {
        claimKey: "fixture.rollback.snapshot.missing",
        raw: {
          subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
          claimKey: "fixture.rollback.snapshot.missing",
          value: { fixture: true },
          confidence: "unconfirmed",
          evidence: [
            {
              sourceId: SOURCE_A_ID,
              snapshotId: MISSING_SNAPSHOT_ID,
              url: "https://example.invalid/claims-source-a#missing-snapshot",
              quote: "missing snapshot",
            },
          ],
        },
        error: "snapshot_not_found",
      },
      {
        claimKey: "fixture.rollback.manual.url.on.ordinary",
        raw: {
          subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
          claimKey: "fixture.rollback.manual.url.on.ordinary",
          value: { fixture: true },
          confidence: "unconfirmed",
          evidence: [
            {
              sourceId: SOURCE_A_ID,
              url: MANUAL_OWNER_OBSERVATION_URL,
              quote: "manual url on ordinary source",
            },
          ],
        },
        error: "manual_url_requires_manual_source",
      },
      {
        claimKey: "fixture.rollback.http.url.on.manual",
        raw: {
          subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
          claimKey: "fixture.rollback.http.url.on.manual",
          value: { fixture: true },
          confidence: "unconfirmed",
          evidence: [
            {
              sourceId: seedSourceId,
              url: "https://example.invalid/claims-source-a#hijack-manual",
              quote: "http url on manual source",
            },
          ],
        },
        error: "manual_source_url_mismatch",
      },
    ];

    for (const testCase of cases) {
      const result = await createClaimFromRaw(testCase.raw);
      expect(result, testCase.claimKey).toEqual({ ok: false, error: testCase.error });
      const rows = await q("select id from claims where claim_key = $1", [testCase.claimKey]);
      expect(rows, testCase.claimKey).toHaveLength(0);
    }

    const countsAfter = await q1<{ claims: number; evidence: number }>(
      `select (select count(*)::int from claims) as claims,
              (select count(*)::int from claim_sources) as evidence`,
    );
    expect(countsAfter).toEqual(countsBefore);
  });

  it("rejects every non-unconfirmed confidence at the service level before opening a transaction", async () => {
    const countsBefore = await q1<{ claims: number; evidence: number }>(
      `select (select count(*)::int from claims) as claims,
              (select count(*)::int from claim_sources) as evidence`,
    );
    for (const confidence of [
      "community",
      "disputed",
      "outdated",
      "verified_official",
      "verified_multi",
    ] as const) {
      for (const [suffix, evidence] of [
        ["noevidence", []],
        ["withevidence", [directEvidence()]],
      ] as const) {
        const claimKey = `fixture.confidence.${suffix}.${confidence}`;
        const result = await createClaim(
          client,
          directClaimInput({
            claimKey,
            confidence,
            evidence,
          }),
        );
        expect(result, claimKey).toEqual({ ok: false, error: "confidence_review_required" });
        const rows = await q("select id from claims where claim_key = $1", [claimKey]);
        expect(rows, claimKey).toHaveLength(0);
      }
    }
    const countsAfter = await q1<{ claims: number; evidence: number }>(
      `select (select count(*)::int from claims) as claims,
              (select count(*)::int from claim_sources) as evidence`,
    );
    expect(countsAfter).toEqual(countsBefore);
  });

  it("supports manual_owner_observation evidence and enforces its rules", async () => {
    const manualEvidence = evidenceFromRaw({
      sourceId: seedSourceId,
      url: MANUAL_OWNER_OBSERVATION_URL,
      quote: "Fixture owner observation in game",
    });
    expect(manualEvidence.seenAt).toBeNull();

    const manualClaim = await createClaim(
      client,
      directClaimInput({
        claimKey: "fixture.manual.unconfirmed",
        confidence: "unconfirmed",
        evidence: [manualEvidence],
      }),
    );
    expect(manualClaim.ok).toBe(true);
    if (manualClaim.ok) {
      expect(manualClaim.claim.confidence).toBe("unconfirmed");
      expect(manualClaim.claim.evidence).toHaveLength(1);
      expect(manualClaim.claim.evidence[0]).toMatchObject({
        sourceId: seedSourceId,
        snapshotId: null,
        url: MANUAL_OWNER_OBSERVATION_URL,
        quote: "Fixture owner observation in game",
        locator: null,
      });
      const seenAt = Date.parse(manualClaim.claim.evidence[0]?.seenAt ?? "");
      expect(Number.isNaN(seenAt)).toBe(false);
      expect(Math.abs(Date.now() - seenAt)).toBeLessThan(60_000);
    }

    // Manual evidence never bypasses the creation policy.
    for (const confidence of [
      "community",
      "disputed",
      "outdated",
      "verified_official",
      "verified_multi",
    ] as const) {
      const rejected = await createClaim(
        client,
        directClaimInput({
          claimKey: `fixture.manual.only.${confidence}`,
          confidence,
          evidence: [manualEvidence],
        }),
      );
      expect(rejected, confidence).toEqual({ ok: false, error: "confidence_review_required" });
      const rows = await q("select id from claims where claim_key = $1", [
        `fixture.manual.only.${confidence}`,
      ]);
      expect(rows, confidence).toHaveLength(0);
    }

    const noDescription = await createClaim(
      client,
      directClaimInput({
        claimKey: "fixture.manual.nodescription",
        confidence: "unconfirmed",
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
    );
    expect(noDescription).toEqual({
      ok: false,
      error: "manual_observation_description_required",
    });
    const noDescriptionRows = await q("select id from claims where claim_key = $1", [
      "fixture.manual.nodescription",
    ]);
    expect(noDescriptionRows).toHaveLength(0);

    // The seed source must never be modified or polled by claims operations.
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

  it("adds evidence to an existing claim without promoting confidence automatically", async () => {
    const created = await createClaim(
      client,
      directClaimInput({
        claimKey: "fixture.add.manual.then.ordinary",
        confidence: "unconfirmed",
        evidence: [
          {
            sourceId: seedSourceId,
            snapshotId: null,
            url: MANUAL_OWNER_OBSERVATION_URL,
            quote: "Fixture manual observation before add",
            locator: null,
            seenAt: "2026-03-10T11:00:00.000Z",
          },
        ],
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const claimId = created.claim.id;

    const beforeMs = Date.now();
    const added = await addClaimEvidence(
      client,
      claimId,
      evidenceFromRaw({
        sourceId: SOURCE_A_ID,
        snapshotId: SNAPSHOT_A_ID,
        url: "https://example.invalid/claims-source-a#added",
        quote: "Fixture ordinary evidence added",
      }),
    );
    const afterMs = Date.now();
    expect(added.ok).toBe(true);
    if (!added.ok) {
      return;
    }
    expect(added.claim.id).toBe(claimId);
    expect(added.claim.confidence).toBe("unconfirmed");
    expect(added.claim.evidenceCount).toBe(2);
    expect(added.claim.evidence).toHaveLength(2);
    const addedEvidence = added.claim.evidence.find((item) => item.sourceId === SOURCE_A_ID);
    expect(addedEvidence).toMatchObject({
      sourceId: SOURCE_A_ID,
      snapshotId: SNAPSHOT_A_ID,
      url: "https://example.invalid/claims-source-a#added",
      quote: "Fixture ordinary evidence added",
    });
    const addedSeenAt = Date.parse(addedEvidence?.seenAt ?? "");
    expect(addedSeenAt).toBeGreaterThanOrEqual(beforeMs - 2_000);
    expect(addedSeenAt).toBeLessThanOrEqual(afterMs + 2_000);

    // Once an ordinary source is present, the existing DB trigger allows
    // verified_official; the service itself never changes confidence and
    // creating a verified claim through the service is rejected.
    const rejectedVerified = await createClaim(
      client,
      directClaimInput({
        claimKey: "fixture.add.ordinary.then.manual.rejected",
        confidence: "verified_official",
        evidence: [directEvidence()],
      }),
    );
    expect(rejectedVerified).toEqual({ ok: false, error: "confidence_review_required" });

    await q(
      "update claims set confidence = 'verified_official', updated_at = now() where id = $1",
      [claimId],
    );
    const verified = await getClaim(client, claimId);
    expect(verified?.confidence).toBe("verified_official");
    expect(verified?.evidenceCount).toBe(2);

    // Adding manual evidence to an administratively promoted claim that already
    // has an ordinary source is allowed and still does not change confidence.
    const manualAdded = await addClaimEvidence(
      client,
      claimId,
      evidenceFromRaw({
        sourceId: seedSourceId,
        url: MANUAL_OWNER_OBSERVATION_URL,
        locator: "Fixture owner observation after official",
      }),
    );
    expect(manualAdded.ok).toBe(true);
    if (manualAdded.ok) {
      expect(manualAdded.claim.confidence).toBe("verified_official");
      expect(manualAdded.claim.evidenceCount).toBe(3);
      expect(manualAdded.claim.evidence).toHaveLength(3);
    }
  });

  it("rejects evidence for a missing claim and enforces the per-claim evidence limit", async () => {
    const missing = await addClaimEvidence(client, MISSING_CLAIM_ID, directEvidence());
    expect(missing).toEqual({ ok: false, error: "not_found" });

    const created = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: "fixture.add.limit",
      value: { label: "limit" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const claimId = created.claim.id;
    await q(
      `insert into claim_sources (claim_id, source_id, url, seen_at)
       select $1, $2, 'https://example.invalid/claims-limit/' || g, now()
         from generate_series(1, $3::int) as g`,
      [claimId, SOURCE_A_ID, CLAIM_EVIDENCE_MAX_PER_CLAIM],
    );
    const full = await addClaimEvidence(
      client,
      claimId,
      directEvidence({ url: "https://example.invalid/claims-limit/overflow" }),
    );
    expect(full).toEqual({ ok: false, error: "evidence_limit_exceeded" });
    const count = await q1<{ count: number }>(
      "select count(*)::int as count from claim_sources where claim_id = $1",
      [claimId],
    );
    expect(count.count).toBe(CLAIM_EVIDENCE_MAX_PER_CLAIM);
  });

  it("accepts inactive sources for evidence and keeps historical evidence after deactivation", async () => {
    const inactive = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: "fixture.inactive.source",
      value: { label: "inactive source" },
      confidence: "unconfirmed",
      evidence: [
        {
          sourceId: SOURCE_INACTIVE_ID,
          url: "https://example.invalid/claims-source-inactive#fixture",
          quote: "Fixture inactive source evidence",
        },
      ],
    });
    expect(inactive.ok).toBe(true);
    if (inactive.ok) {
      expect(inactive.claim.evidence[0]?.sourceId).toBe(SOURCE_INACTIVE_ID);
    }

    const deactivate = parseUpdateSourceInput({ isActive: false });
    expect(deactivate.success).toBe(true);
    const reactivate = parseUpdateSourceInput({ isActive: true });
    expect(reactivate.success).toBe(true);
    if (!deactivate.success || !reactivate.success) {
      return;
    }

    const deactivated = await updateSource(client, SOURCE_A_ID, deactivate.data);
    expect(deactivated.ok).toBe(true);
    try {
      const historical = await listClaims(client, {
        ...defaultClaimsListQuery(),
        subjectType: "item_revision_id",
      });
      expect(historical.items.some((item) => item.evidenceCount > 0)).toBe(true);

      const afterDeactivation = await createClaimFromRaw({
        subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
        claimKey: "fixture.inactive.after.deactivation",
        value: { label: "after deactivation" },
        confidence: "unconfirmed",
        evidence: [
          {
            sourceId: SOURCE_A_ID,
            snapshotId: SNAPSHOT_A_ID,
            url: "https://example.invalid/claims-source-a#after-deactivation",
            quote: "Fixture evidence from deactivated source",
          },
        ],
      });
      expect(afterDeactivation.ok).toBe(true);
    } finally {
      const restored = await updateSource(client, SOURCE_A_ID, reactivate.data);
      expect(restored.ok).toBe(true);
    }
  });

  it("keeps claim_sources append-only: UPDATE and DELETE are rejected and evidence is unchanged", async () => {
    const created = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: "fixture.append.only",
      value: { label: "append-only" },
      confidence: "unconfirmed",
      evidence: [
        {
          sourceId: SOURCE_A_ID,
          snapshotId: SNAPSHOT_A_ID,
          url: "https://example.invalid/claims-source-a#append-only",
          quote: "Fixture append-only evidence",
          seenAt: "2026-03-10T12:00:00Z",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const evidenceId = created.claim.evidence[0]?.id;
    expect(evidenceId).toBeDefined();

    const updateError = await expectPgError(
      q("update claim_sources set url = 'https://example.invalid/changed' where id = $1", [
        evidenceId,
      ]),
    );
    expect(updateError.code).toBe(CHECK_VIOLATION);
    expect(updateError.message).toMatch(/append-only/i);
    expect(updateError.message).toMatch(/UPDATE is not allowed/i);

    const deleteError = await expectPgError(
      q("delete from claim_sources where id = $1", [evidenceId]),
    );
    expect(deleteError.code).toBe(CHECK_VIOLATION);
    expect(deleteError.message).toMatch(/append-only/i);
    expect(deleteError.message).toMatch(/DELETE is not allowed/i);

    const unchanged = await getClaim(client, created.claim.id);
    expect(unchanged?.evidence).toEqual(created.claim.evidence);
  });

  it("keeps database triggers as the final protection for non-unconfirmed confidence", async () => {
    const noEvidence = await expectTransactionFailure([
      {
        text: `insert into claims (claim_key, value, confidence, item_revision_id, created_at, updated_at)
               values ('fixture.db.noevidence', '{}'::jsonb, 'community', $1, now(), now())`,
        params: [ITEM_REVISION_ID],
      },
    ]);
    expect(noEvidence.code).toBe(CHECK_VIOLATION);
    expect(noEvidence.message).toMatch(/requires at least one claim_sources evidence row/i);

    const manualOnly = await expectTransactionFailure([
      {
        text: `insert into claims (claim_key, value, confidence, item_revision_id, created_at, updated_at)
               values ('fixture.db.manualonly', '{}'::jsonb, 'unconfirmed', $1, now(), now())`,
        params: [ITEM_REVISION_ID],
      },
      {
        text: `insert into claim_sources (claim_id, source_id, url, quote, seen_at)
               select id, $1, $2, 'Fixture manual observation', now()
                 from claims where claim_key = 'fixture.db.manualonly'`,
        params: [seedSourceId, MANUAL_OWNER_OBSERVATION_URL],
      },
      {
        text: `update claims set confidence = 'verified_official'
                where claim_key = 'fixture.db.manualonly'`,
      },
    ]);
    expect(manualOnly.code).toBe(CHECK_VIOLATION);
    expect(manualOnly.message).toMatch(/manual_owner_observation cannot have confidence/i);

    const rows = await q("select id from claims where claim_key = any($1::text[])", [
      ["fixture.db.noevidence", "fixture.db.manualonly"],
    ]);
    expect(rows).toHaveLength(0);
  });

  it("does not write claim_history or create monitor jobs or job runs", async () => {
    const history = await q1<{ count: number }>("select count(*)::int as count from claim_history");
    expect(history.count).toBe(0);
    const jobs = await q1<{ count: number }>("select count(*)::int as count from monitor_jobs");
    expect(jobs.count).toBe(0);
    const runs = await q1<{ count: number }>("select count(*)::int as count from job_runs");
    expect(runs.count).toBe(0);
  });
});

describe("claim review, history and audit on PostgreSQL 18 (T-203)", () => {
  const S0_ID = "0199f0a0-0000-7000-8000-000000007501";
  const S1_ID = "0199f0a0-0000-7000-8000-000000007502";
  const S2_ID = "0199f0a0-0000-7000-8000-000000007503";
  const S2B_ID = "0199f0a0-0000-7000-8000-000000007504";
  const REVIEWER_ID = "0199f0a0-0000-7000-8000-000000007601";
  const REVIEWER_2_ID = "0199f0a0-0000-7000-8000-000000007602";
  const MISSING_REVIEWER_ID = "0199f0a0-0000-7000-8000-000000007699";
  const MISSING_CLAIM_ID = "0199f0a0-0000-7000-8000-000000007698";
  const REVIEW_REASON = "Synthetic fixture review: evidence checked and criteria confirmed.";
  let reviewCounter = 0;

  beforeAll(async () => {
    // Synthetic review fixtures only (example.invalid, fixture codes/accounts).
    await q(
      `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active, created_at, updated_at)
       values
         ($1, 'claims_review_source_s0', 'Claims review fixture S0', 'https://example.invalid/review-s0',
          'official_site', 0, '{"secret":"fixture-review-secret"}'::jsonb, true, now(), now()),
         ($2, 'claims_review_source_s1', 'Claims review fixture S1', 'https://example.invalid/review-s1',
          'official_news', 1, '{}'::jsonb, true, now(), now()),
         ($3, 'claims_review_source_s2', 'Claims review fixture S2', 'https://example.invalid/review-s2',
          'wiki', 2, '{}'::jsonb, true, now(), now()),
         ($4, 'claims_review_source_s2b', 'Claims review fixture S2 B', 'https://example.invalid/review-s2b',
          'wiki', 2, '{}'::jsonb, true, now(), now())`,
      [S0_ID, S1_ID, S2_ID, S2B_ID],
    );
    await q(
      `insert into accounts (id, email, password_hash, display_name, created_at, updated_at)
       values
         ($1, 'reviewer-fixture@example.invalid', 'fixture-password-hash', 'Fixture Reviewer', now(), now()),
         ($2, 'reviewer2-fixture@example.invalid', 'fixture-password-hash', 'Fixture Reviewer Two', now(), now())`,
      [REVIEWER_ID, REVIEWER_2_ID],
    );
  });

  async function makeClaim(
    evidence: Array<{ sourceId: string; url: string; quote?: string }>,
  ): Promise<ClaimMutationResult & { ok: true }> {
    reviewCounter += 1;
    const result = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: `fixture.review.${reviewCounter}`,
      value: { fixture: true, index: reviewCounter },
      evidence: evidence.map((item, idx) => ({
        sourceId: item.sourceId,
        url: item.url,
        quote: item.quote ?? `Fixture review evidence ${idx + 1}`,
        locator: null,
        seenAt: null,
      })),
    });
    if (!result.ok) {
      throw new Error(`Failed to create fixture claim: ${result.error}`);
    }
    return result;
  }

  function reviewInput(overrides: Partial<ClaimReviewInput> = {}): ClaimReviewInput {
    return {
      decision: "confirm",
      confidence: "verified_official",
      reason: REVIEW_REASON,
      hasValue: false,
      value: undefined,
      evidenceIds: [],
      criteriaConfirmed: true,
      independenceConfirmed: false,
      noContradictionConfirmed: false,
      gameChangeConfirmed: false,
      clearNeedsReview: false,
      ...overrides,
    };
  }

  function reviewContext(
    reviewerAccountId: string = REVIEWER_ID,
    requestId: string | null = null,
  ): ClaimReviewContext {
    return { reviewerAccountId, requestId };
  }

  async function countsFor(claimId: string): Promise<{
    history: number;
    audit: number;
  }> {
    const history = await q1<{ count: number }>(
      "select count(*)::int as count from claim_history where claim_id = $1",
      [claimId],
    );
    const audit = await q1<{ count: number }>(
      "select count(*)::int as count from audit_log where entity_type = 'claim' and entity_id = $1",
      [claimId],
    );
    return { history: history.count, audit: audit.count };
  }

  it("reviews a claim atomically: claim, claim_history and audit_log are written with exact old/new values", async () => {
    const claim = await makeClaim([
      { sourceId: S0_ID, url: "https://example.invalid/review-s0#evidence-1" },
    ]);
    const evidenceId = claim.claim.evidence[0]!.id;
    const result = await reviewClaim(
      client,
      claim.claim.id,
      reviewInput({
        evidenceIds: [evidenceId],
        hasValue: true,
        value: { fixture: true, corrected: "yes" },
      }),
      reviewContext(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.claim.confidence).toBe("verified_official");
    expect(result.claim.value).toEqual({ fixture: true, corrected: "yes" });
    expect(result.history.oldConfidence).toBe("unconfirmed");
    expect(result.history.newConfidence).toBe("verified_official");
    expect(result.history.oldValue).toEqual(claim.claim.value);
    expect(result.history.newValue).toEqual({ fixture: true, corrected: "yes" });
    expect(result.history.changedBy).toBe(REVIEWER_ID);
    expect(result.history.changedByDisplayName).toBe("Fixture Reviewer");
    expect(result.history.reason).toBe(REVIEW_REASON);
    expect(result.history.changeEventId).toBeNull();

    const claimRow = await q1<{
      confidence: string;
      value: unknown;
      verified_at: string | null;
      verified_by: string | null;
      needs_review: boolean;
    }>(
      `select confidence::text as confidence, value, verified_at::text as verified_at,
              verified_by, needs_review
         from claims where id = $1`,
      [claim.claim.id],
    );
    expect(claimRow.confidence).toBe("verified_official");
    expect(claimRow.value).toEqual({ fixture: true, corrected: "yes" });
    expect(claimRow.verified_at).not.toBeNull();
    expect(claimRow.verified_by).toBe(REVIEWER_ID);
    expect(claimRow.needs_review).toBe(false);

    const historyRow = await q1<{
      old_value: unknown;
      new_value: unknown;
      old_confidence: string;
      new_confidence: string;
      reason: string;
      changed_by: string;
      change_event_id: string | null;
      created_at: string;
    }>(
      `select old_value, new_value, old_confidence::text as old_confidence,
              new_confidence::text as new_confidence, reason, changed_by, change_event_id,
              created_at::text as created_at
         from claim_history where claim_id = $1`,
      [claim.claim.id],
    );
    expect(historyRow.old_value).toEqual(claim.claim.value);
    expect(historyRow.new_value).toEqual({ fixture: true, corrected: "yes" });
    expect(historyRow.old_confidence).toBe("unconfirmed");
    expect(historyRow.new_confidence).toBe("verified_official");
    expect(historyRow.reason).toBe(REVIEW_REASON);
    expect(historyRow.changed_by).toBe(REVIEWER_ID);
    expect(historyRow.change_event_id).toBeNull();
    expect(new Date(historyRow.created_at).toISOString()).toBe(
      new Date(claimRow.verified_at ?? "").toISOString(),
    );

    const auditRow = await q1<{
      actor_account_id: string;
      action: string;
      entity_type: string;
      entity_id: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      request_id: string | null;
    }>(
      `select actor_account_id, action, entity_type, entity_id, before, after, request_id
         from audit_log where entity_type = 'claim' and entity_id = $1`,
      [claim.claim.id],
    );
    expect(auditRow.actor_account_id).toBe(REVIEWER_ID);
    expect(auditRow.action).toBe(CLAIM_REVIEW_ACTION);
    expect(auditRow.entity_type).toBe("claim");
    expect(auditRow.entity_id).toBe(claim.claim.id);
    expect(auditRow.request_id).toBeNull();
    expect(auditRow.before).toMatchObject({
      claimKey: claim.claim.claimKey,
      value: claim.claim.value,
      confidence: "unconfirmed",
      verifiedAt: null,
      verifiedBy: null,
      needsReview: false,
    });
    expect(auditRow.after).toMatchObject({
      claimKey: claim.claim.claimKey,
      decision: "confirm",
      value: { fixture: true, corrected: "yes" },
      confidence: "verified_official",
      verifiedBy: REVIEWER_ID,
      reviewedEvidenceIds: [evidenceId],
      reviewedSourceIds: [S0_ID],
      reason: REVIEW_REASON,
      valueChanged: true,
    });
    expect(auditRow.after.confirmations).toEqual({
      criteriaConfirmed: true,
      independenceConfirmed: false,
      noContradictionConfirmed: false,
      gameChangeConfirmed: false,
    });
    const serializedAudit = JSON.stringify(auditRow);
    expect(serializedAudit).not.toContain("fixture-review-secret");
    expect(serializedAudit).not.toContain("fetch_config");
    expect(serializedAudit).not.toContain("raw_object_key");
    expect(await countsFor(claim.claim.id)).toEqual({ history: 1, audit: 1 });
  });

  it("lists bounded claim history newest-first with reviewer names and passes request_id through", async () => {
    const claim = await makeClaim([
      { sourceId: S2_ID, url: "https://example.invalid/review-s2#evidence-1" },
    ]);
    const evidenceId = claim.claim.evidence[0]!.id;
    const first = await reviewClaim(
      client,
      claim.claim.id,
      reviewInput({
        confidence: "community",
        evidenceIds: [evidenceId],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
      reviewContext(REVIEWER_ID, "fixture-request-1"),
    );
    expect(first.ok).toBe(true);
    const second = await reviewClaim(
      client,
      claim.claim.id,
      reviewInput({
        decision: "mark_outdated",
        confidence: "outdated",
        evidenceIds: [],
        criteriaConfirmed: false,
        noContradictionConfirmed: false,
        gameChangeConfirmed: true,
        reason: "Synthetic fixture outdated reason: game version change.",
      }),
      reviewContext(REVIEWER_2_ID, "fixture-request-2"),
    );
    expect(second.ok).toBe(true);

    const page = await listClaimHistory(client, claim.claim.id, defaultClaimHistoryQuery());
    expect(page).not.toBeNull();
    if (!page) {
      return;
    }
    expect(page.claimId).toBe(claim.claim.id);
    expect(page.total).toBe(2);
    expect(page.totalPages).toBe(1);
    expect(page.query).toEqual({ page: 1, pageSize: 20 });
    expect(page.items).toHaveLength(2);
    expect(page.items[0]?.newConfidence).toBe("outdated");
    expect(page.items[0]?.oldConfidence).toBe("community");
    expect(page.items[0]?.changedBy).toBe(REVIEWER_2_ID);
    expect(page.items[0]?.changedByDisplayName).toBe("Fixture Reviewer Two");
    expect(page.items[0]?.changeEventId).toBeNull();
    expect(page.items[1]?.newConfidence).toBe("community");
    expect(page.items[1]?.oldConfidence).toBe("unconfirmed");
    expect(page.items[1]?.changedBy).toBe(REVIEWER_ID);
    expect(page.items[1]?.changedByDisplayName).toBe("Fixture Reviewer");

    const secondPage = await listClaimHistory(client, claim.claim.id, { page: 2, pageSize: 1 });
    expect(secondPage?.total).toBe(2);
    expect(secondPage?.totalPages).toBe(2);
    expect(secondPage?.items).toHaveLength(1);
    expect(secondPage?.items[0]?.newConfidence).toBe("community");

    expect(await listClaimHistory(client, MISSING_CLAIM_ID, defaultClaimHistoryQuery())).toBeNull();

    const auditRows = await q<{ request_id: string | null }>(
      "select request_id from audit_log where entity_id = $1 order by created_at asc, id asc",
      [claim.claim.id],
    );
    expect(auditRows.map((row) => row.request_id)).toEqual([
      "fixture-request-1",
      "fixture-request-2",
    ]);
  });

  it("sets verified_at/by on positive statuses and clears them on unconfirmed, disputed and outdated", async () => {
    const claim = await makeClaim([
      { sourceId: S0_ID, url: "https://example.invalid/review-s0#lifecycle-0" },
      { sourceId: S2_ID, url: "https://example.invalid/review-s2#lifecycle-2" },
    ]);
    const s0Evidence = claim.claim.evidence[0]!.id;
    const s2Evidence = claim.claim.evidence[1]!.id;
    const claimId = claim.claim.id;

    async function verifiedState(): Promise<{
      verified_at: string | null;
      verified_by: string | null;
      confidence: string;
    }> {
      return q1(
        `select verified_at::text as verified_at, verified_by, confidence::text as confidence
           from claims where id = $1`,
        [claimId],
      );
    }

    const official = await reviewClaim(
      client,
      claimId,
      reviewInput({ evidenceIds: [s0Evidence] }),
      reviewContext(),
    );
    expect(official.ok).toBe(true);
    expect((await verifiedState()).verified_by).toBe(REVIEWER_ID);
    expect((await verifiedState()).verified_at).not.toBeNull();

    const disputed = await reviewClaim(
      client,
      claimId,
      reviewInput({
        decision: "dispute",
        confidence: "disputed",
        evidenceIds: [s0Evidence, s2Evidence],
        criteriaConfirmed: false,
        reason: "Synthetic fixture dispute: sources contradict each other.",
      }),
      reviewContext(REVIEWER_2_ID),
    );
    expect(disputed.ok).toBe(true);
    expect(await verifiedState()).toEqual({
      verified_at: null,
      verified_by: null,
      confidence: "disputed",
    });

    const outdated = await reviewClaim(
      client,
      claimId,
      reviewInput({
        decision: "mark_outdated",
        confidence: "outdated",
        evidenceIds: [],
        criteriaConfirmed: false,
        gameChangeConfirmed: true,
        reason: "Synthetic fixture outdated: patched in a later version.",
      }),
      reviewContext(),
    );
    expect(outdated.ok).toBe(true);
    expect(await verifiedState()).toEqual({
      verified_at: null,
      verified_by: null,
      confidence: "outdated",
    });

    const rejected = await reviewClaim(
      client,
      claimId,
      reviewInput({
        decision: "reject",
        confidence: "unconfirmed",
        evidenceIds: [],
        criteriaConfirmed: false,
        reason: "Synthetic fixture rejection: evidence insufficient.",
      }),
      reviewContext(),
    );
    expect(rejected.ok).toBe(true);
    expect(await verifiedState()).toEqual({
      verified_at: null,
      verified_by: null,
      confidence: "unconfirmed",
    });

    const community = await reviewClaim(
      client,
      claimId,
      reviewInput({
        confidence: "community",
        evidenceIds: [s2Evidence],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
        reason: "Synthetic fixture community: S2 source, no contradiction.",
      }),
      reviewContext(REVIEWER_2_ID),
    );
    expect(community.ok).toBe(true);
    const finalState = await verifiedState();
    expect(finalState.confidence).toBe("community");
    expect(finalState.verified_by).toBe(REVIEWER_2_ID);
    expect(finalState.verified_at).not.toBeNull();

    const history = await listClaimHistory(client, claimId, { page: 1, pageSize: 50 });
    expect(history?.total).toBe(5);
    const chronological = [...(history?.items ?? [])].reverse();
    expect(chronological.map((item) => [item.oldConfidence, item.newConfidence])).toEqual([
      ["unconfirmed", "verified_official"],
      ["verified_official", "disputed"],
      ["disputed", "outdated"],
      ["outdated", "unconfirmed"],
      ["unconfirmed", "community"],
    ]);
  });

  it("enforces the SOURCES.md confidence policy and stable domain errors without partial writes", async () => {
    const s1Only = await makeClaim([
      { sourceId: S1_ID, url: "https://example.invalid/review-s1#only" },
    ]);
    const s1Evidence = s1Only.claim.evidence[0]!.id;
    const s1Official = await reviewClaim(
      client,
      s1Only.claim.id,
      reviewInput({ evidenceIds: [s1Evidence] }),
      reviewContext(),
    );
    expect(s1Official).toEqual({ ok: false, error: "confidence_policy_failed" });

    const s0Only = await makeClaim([
      { sourceId: S0_ID, url: "https://example.invalid/review-s0#only" },
    ]);
    const s0Evidence = s0Only.claim.evidence[0]!.id;
    const s0Community = await reviewClaim(
      client,
      s0Only.claim.id,
      reviewInput({
        confidence: "community",
        evidenceIds: [s0Evidence],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
      reviewContext(),
    );
    expect(s0Community).toEqual({ ok: false, error: "confidence_policy_failed" });
    const crossClaimEvidence = await reviewClaim(
      client,
      s0Only.claim.id,
      reviewInput({ evidenceIds: [s1Evidence] }),
      reviewContext(),
    );
    expect(crossClaimEvidence).toEqual({ ok: false, error: "evidence_not_found" });

    const sameSource = await makeClaim([
      { sourceId: S1_ID, url: "https://example.invalid/review-s1#a" },
      { sourceId: S1_ID, url: "https://example.invalid/review-s1#b" },
    ]);
    const sameSourceEvidence = sameSource.claim.evidence.map((item) => item.id);
    const multiSameSource = await reviewClaim(
      client,
      sameSource.claim.id,
      reviewInput({
        confidence: "verified_multi",
        evidenceIds: sameSourceEvidence,
        criteriaConfirmed: true,
        independenceConfirmed: true,
        noContradictionConfirmed: true,
      }),
      reviewContext(),
    );
    expect(multiSameSource).toEqual({ ok: false, error: "confidence_policy_failed" });
    const disputeSameSource = await reviewClaim(
      client,
      sameSource.claim.id,
      reviewInput({
        decision: "dispute",
        confidence: "disputed",
        evidenceIds: sameSourceEvidence,
        criteriaConfirmed: false,
      }),
      reviewContext(),
    );
    expect(disputeSameSource).toEqual({ ok: false, error: "confidence_policy_failed" });

    const multiSources = await makeClaim([
      { sourceId: S1_ID, url: "https://example.invalid/review-s1#multi" },
      { sourceId: S2_ID, url: "https://example.invalid/review-s2#multi" },
    ]);
    const multiEvidence = multiSources.claim.evidence.map((item) => item.id);
    const multiOk = await reviewClaim(
      client,
      multiSources.claim.id,
      reviewInput({
        confidence: "verified_multi",
        evidenceIds: multiEvidence,
        criteriaConfirmed: true,
        independenceConfirmed: true,
        noContradictionConfirmed: true,
        reason: "Synthetic fixture multi: two independent S1-S2 sources, no contradiction.",
      }),
      reviewContext(),
    );
    expect(multiOk.ok).toBe(true);
    if (multiOk.ok) {
      expect(multiOk.claim.confidence).toBe("verified_multi");
    }

    const manualClaim = await makeClaim([
      {
        sourceId: seedSourceId,
        url: MANUAL_OWNER_OBSERVATION_URL,
        quote: "Fixture manual observation",
      },
    ]);
    const manualEvidenceId = manualClaim.claim.evidence[0]!.id;
    const manualOfficial = await reviewClaim(
      client,
      manualClaim.claim.id,
      reviewInput({ evidenceIds: [manualEvidenceId] }),
      reviewContext(),
    );
    expect(manualOfficial).toEqual({ ok: false, error: "manual_only_confidence" });
    const manualMulti = await reviewClaim(
      client,
      manualClaim.claim.id,
      reviewInput({
        confidence: "verified_multi",
        evidenceIds: [manualEvidenceId],
        criteriaConfirmed: true,
        independenceConfirmed: true,
        noContradictionConfirmed: true,
      }),
      reviewContext(),
    );
    expect(manualMulti).toEqual({ ok: false, error: "manual_only_confidence" });
    const manualCommunity = await reviewClaim(
      client,
      manualClaim.claim.id,
      reviewInput({
        confidence: "community",
        evidenceIds: [manualEvidenceId],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
        reason: "Synthetic fixture community: manual observation only.",
      }),
      reviewContext(),
    );
    expect(manualCommunity.ok).toBe(true);
    if (manualCommunity.ok) {
      expect(manualCommunity.claim.confidence).toBe("community");
    }

    const noEvidence = await makeClaim([]);
    const noEvidenceCommunity = await reviewClaim(
      client,
      noEvidence.claim.id,
      reviewInput({
        confidence: "community",
        evidenceIds: [],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
      reviewContext(),
    );
    expect(noEvidenceCommunity).toEqual({ ok: false, error: "confidence_requires_evidence" });

    const outdatedMissingConfirm = await reviewClaim(
      client,
      s0Only.claim.id,
      reviewInput({
        decision: "mark_outdated",
        confidence: "outdated",
        evidenceIds: [],
        criteriaConfirmed: false,
        gameChangeConfirmed: false,
      }),
      reviewContext(),
    );
    expect(outdatedMissingConfirm).toEqual({ ok: false, error: "confidence_policy_failed" });

    const disputedOk = await reviewClaim(
      client,
      s0Only.claim.id,
      reviewInput({
        decision: "dispute",
        confidence: "disputed",
        evidenceIds: [],
        criteriaConfirmed: false,
      }),
      reviewContext(),
    );
    // No evidence ids were referenced, so the disputed review has no
    // conflicting evidence selected.
    expect(disputedOk).toEqual({ ok: false, error: "confidence_requires_evidence" });

    expect(
      await reviewClaim(
        client,
        MISSING_CLAIM_ID,
        reviewInput({ evidenceIds: [s0Evidence] }),
        reviewContext(),
      ),
    ).toEqual({ ok: false, error: "not_found" });
    expect(
      await reviewClaim(
        client,
        s0Only.claim.id,
        reviewInput({ evidenceIds: [s0Evidence] }),
        reviewContext(MISSING_REVIEWER_ID),
      ),
    ).toEqual({ ok: false, error: "reviewer_not_found" });

    // Failed policy attempts never change the claim or write history/audit.
    for (const claimId of [
      s1Only.claim.id,
      s0Only.claim.id,
      sameSource.claim.id,
      noEvidence.claim.id,
    ]) {
      const row = await q1<{
        confidence: string;
        verified_at: string | null;
        verified_by: string | null;
      }>(
        "select confidence::text as confidence, verified_at::text as verified_at, verified_by from claims where id = $1",
        [claimId],
      );
      expect(row.confidence, claimId).toBe("unconfirmed");
      expect(row.verified_at, claimId).toBeNull();
      expect(row.verified_by, claimId).toBeNull();
      expect(await countsFor(claimId), claimId).toEqual({ history: 0, audit: 0 });
    }
  });

  it("rolls back the whole review when claim_history insert fails", async () => {
    const claim = await makeClaim([
      { sourceId: S0_ID, url: "https://example.invalid/review-s0#rollback-history" },
    ]);
    const evidenceId = claim.claim.evidence[0]!.id;
    await q(
      `create or replace function fixture_fail_claim_history() returns trigger language plpgsql as $$
       begin
         raise exception 'fixture claim_history insert failure';
       end;
       $$`,
    );
    await q(
      `create trigger fixture_fail_claim_history_trg before insert on claim_history
         for each row execute function fixture_fail_claim_history()`,
    );
    try {
      await expect(
        reviewClaim(
          client,
          claim.claim.id,
          reviewInput({
            evidenceIds: [evidenceId],
            hasValue: true,
            value: { fixture: true, rolledBack: "history" },
          }),
          reviewContext(),
        ),
      ).rejects.toThrow(/fixture claim_history insert failure/);
    } finally {
      await q("drop trigger if exists fixture_fail_claim_history_trg on claim_history");
      await q("drop function if exists fixture_fail_claim_history()");
    }
    const row = await q1<{
      confidence: string;
      value: unknown;
      verified_at: string | null;
      verified_by: string | null;
    }>(
      `select confidence::text as confidence, value, verified_at::text as verified_at, verified_by
         from claims where id = $1`,
      [claim.claim.id],
    );
    expect(row).toEqual({
      confidence: "unconfirmed",
      value: claim.claim.value,
      verified_at: null,
      verified_by: null,
    });
    expect(await countsFor(claim.claim.id)).toEqual({ history: 0, audit: 0 });
  });

  it("rolls back the whole review when audit_log insert fails", async () => {
    const claim = await makeClaim([
      { sourceId: S0_ID, url: "https://example.invalid/review-s0#rollback-audit" },
    ]);
    const evidenceId = claim.claim.evidence[0]!.id;
    await q(
      `create or replace function fixture_fail_audit_log() returns trigger language plpgsql as $$
       begin
         raise exception 'fixture audit_log insert failure';
       end;
       $$`,
    );
    await q(
      `create trigger fixture_fail_audit_log_trg before insert on audit_log
         for each row execute function fixture_fail_audit_log()`,
    );
    try {
      await expect(
        reviewClaim(
          client,
          claim.claim.id,
          reviewInput({
            evidenceIds: [evidenceId],
            hasValue: true,
            value: { fixture: true, rolledBack: "audit" },
          }),
          reviewContext(),
        ),
      ).rejects.toThrow(/fixture audit_log insert failure/);
    } finally {
      await q("drop trigger if exists fixture_fail_audit_log_trg on audit_log");
      await q("drop function if exists fixture_fail_audit_log()");
    }
    const row = await q1<{
      confidence: string;
      value: unknown;
      verified_at: string | null;
      verified_by: string | null;
    }>(
      `select confidence::text as confidence, value, verified_at::text as verified_at, verified_by
         from claims where id = $1`,
      [claim.claim.id],
    );
    expect(row).toEqual({
      confidence: "unconfirmed",
      value: claim.claim.value,
      verified_at: null,
      verified_by: null,
    });
    expect(await countsFor(claim.claim.id)).toEqual({ history: 0, audit: 0 });
  });

  it("serializes concurrent reviews of the same claim with SELECT ... FOR UPDATE", async () => {
    const claim = await makeClaim([
      { sourceId: S2_ID, url: "https://example.invalid/review-s2#concurrent" },
    ]);
    const evidenceId = claim.claim.evidence[0]!.id;
    const [first, second] = await Promise.all([
      reviewClaim(
        client,
        claim.claim.id,
        reviewInput({
          confidence: "community",
          evidenceIds: [evidenceId],
          criteriaConfirmed: true,
          noContradictionConfirmed: true,
          reason: "Synthetic concurrent review A: community.",
        }),
        reviewContext(REVIEWER_ID),
      ),
      reviewClaim(
        client,
        claim.claim.id,
        reviewInput({
          decision: "reject",
          confidence: "unconfirmed",
          evidenceIds: [],
          criteriaConfirmed: false,
          reason: "Synthetic concurrent review B: reject.",
        }),
        reviewContext(REVIEWER_2_ID),
      ),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);

    const rows = await q<{
      old_confidence: string;
      new_confidence: string;
      changed_by: string;
    }>(
      `select old_confidence::text as old_confidence, new_confidence::text as new_confidence, changed_by
         from claim_history where claim_id = $1`,
      [claim.claim.id],
    );
    expect(rows).toHaveLength(2);
    const firstStep = rows.find((row) => row.old_confidence === "unconfirmed");
    expect(firstStep).toBeDefined();
    const secondStep = rows.find((row) => row !== firstStep);
    expect(secondStep?.old_confidence).toBe(firstStep?.new_confidence);
    expect(rows.map((row) => row.changed_by).sort()).toEqual([REVIEWER_ID, REVIEWER_2_ID].sort());
    const finalClaim = await q1<{ confidence: string }>(
      "select confidence::text as confidence from claims where id = $1",
      [claim.claim.id],
    );
    expect(finalClaim.confidence).toBe(secondStep?.new_confidence);
    expect(await countsFor(claim.claim.id)).toEqual({ history: 2, audit: 2 });
  });

  it("never clears needs_review automatically and clears it only with an explicit decision", async () => {
    const claim = await makeClaim([
      { sourceId: S2_ID, url: "https://example.invalid/review-s2#needs-review" },
    ]);
    const evidenceId = claim.claim.evidence[0]!.id;
    const flaggedAt = "2026-03-12T10:00:00.000Z";
    await q(
      `update claims
          set needs_review = true,
              needs_review_reason = 'Fixture change event flagged this claim',
              needs_review_at = $2::timestamptz
        where id = $1`,
      [claim.claim.id, flaggedAt],
    );
    const keepFlag = await reviewClaim(
      client,
      claim.claim.id,
      reviewInput({
        confidence: "community",
        evidenceIds: [evidenceId],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
      reviewContext(),
    );
    expect(keepFlag.ok).toBe(true);
    if (keepFlag.ok) {
      expect(keepFlag.claim.needsReview).toBe(true);
    }
    const afterKeep = await q1<{
      needs_review: boolean;
      needs_review_reason: string | null;
      needs_review_at: string | null;
    }>(
      `select needs_review, needs_review_reason, needs_review_at::text as needs_review_at
         from claims where id = $1`,
      [claim.claim.id],
    );
    expect(afterKeep.needs_review).toBe(true);
    expect(afterKeep.needs_review_reason).toBe("Fixture change event flagged this claim");
    expect(new Date(afterKeep.needs_review_at ?? "").toISOString()).toBe(flaggedAt);
    const keepAudit = await q1<{ after: Record<string, unknown> }>(
      "select after from audit_log where entity_id = $1 order by created_at asc, id asc limit 1",
      [claim.claim.id],
    );
    expect(keepAudit.after.needsReview).toBe(true);
    expect(keepAudit.after.clearNeedsReview).toBe(false);

    const clearFlag = await reviewClaim(
      client,
      claim.claim.id,
      reviewInput({
        decision: "reject",
        confidence: "unconfirmed",
        evidenceIds: [],
        criteriaConfirmed: false,
        clearNeedsReview: true,
        reason: "Synthetic fixture review: owner explicitly clears needs_review.",
      }),
      reviewContext(REVIEWER_2_ID),
    );
    expect(clearFlag.ok).toBe(true);
    if (clearFlag.ok) {
      expect(clearFlag.claim.needsReview).toBe(false);
    }
    const afterClear = await q1<{
      needs_review: boolean;
      needs_review_reason: string | null;
      needs_review_at: string | null;
      needs_review_change_event_id: string | null;
    }>(
      `select needs_review, needs_review_reason, needs_review_at::text as needs_review_at,
              needs_review_change_event_id
         from claims where id = $1`,
      [claim.claim.id],
    );
    expect(afterClear).toEqual({
      needs_review: false,
      needs_review_reason: null,
      needs_review_at: null,
      needs_review_change_event_id: null,
    });
    const audits = await q<{ before: Record<string, unknown>; after: Record<string, unknown> }>(
      "select before, after from audit_log where entity_id = $1 order by created_at asc, id asc",
      [claim.claim.id],
    );
    expect(audits).toHaveLength(2);
    expect(audits[1]?.before.needsReview).toBe(true);
    expect(audits[1]?.after.needsReview).toBe(false);
    expect(audits[1]?.after.clearNeedsReview).toBe(true);
    const history = await listClaimHistory(client, claim.claim.id, { page: 1, pageSize: 10 });
    expect(history?.items.map((item) => [item.oldConfidence, item.newConfidence])).toEqual([
      ["community", "unconfirmed"],
      ["unconfirmed", "community"],
    ]);
  });

  it("keeps claim_history and audit_log append-only and preserves existing DB triggers", async () => {
    const claim = await makeClaim([
      { sourceId: S0_ID, url: "https://example.invalid/review-s0#append-only" },
    ]);
    const evidenceId = claim.claim.evidence[0]!.id;
    const reviewed = await reviewClaim(
      client,
      claim.claim.id,
      reviewInput({ evidenceIds: [evidenceId] }),
      reviewContext(),
    );
    expect(reviewed.ok).toBe(true);
    const historyRow = await q1<{ id: string }>(
      "select id from claim_history where claim_id = $1",
      [claim.claim.id],
    );
    const auditRow = await q1<{ id: string }>("select id from audit_log where entity_id = $1", [
      claim.claim.id,
    ]);
    for (const statement of [
      "update claim_history set reason = 'tampered' where id = $1",
      "delete from claim_history where id = $1",
    ]) {
      const failure = await expectPgError(client.pool.query(statement, [historyRow.id]));
      expect(failure.code, statement).toBe(CHECK_VIOLATION);
    }
    for (const statement of [
      "update audit_log set action = 'tampered' where id = $1",
      "delete from audit_log where id = $1",
    ]) {
      const failure = await expectPgError(client.pool.query(statement, [auditRow.id]));
      expect(failure.code, statement).toBe(CHECK_VIOLATION);
    }
    const sourceRow = await q1<{ id: string }>("select id from claim_sources where claim_id = $1", [
      claim.claim.id,
    ]);
    for (const statement of [
      "update claim_sources set quote = 'tampered' where id = $1",
      "delete from claim_sources where id = $1",
    ]) {
      const failure = await expectPgError(client.pool.query(statement, [sourceRow.id]));
      expect(failure.code, statement).toBe(CHECK_VIOLATION);
    }

    const manualOnly = await makeClaim([
      { sourceId: seedSourceId, url: MANUAL_OWNER_OBSERVATION_URL, quote: "Fixture manual only" },
    ]);
    const manualTrigger = await expectTransactionFailure([
      {
        text: "update claims set confidence = 'verified_official' where id = $1",
        params: [manualOnly.claim.id],
      },
    ]);
    expect(manualTrigger.code).toBe(CHECK_VIOLATION);
    expect(manualTrigger.message).toMatch(/manual_owner_observation cannot have confidence/i);

    const noEvidenceTrigger = await expectTransactionFailure([
      {
        text: `insert into claims (claim_key, value, confidence, item_revision_id, created_at, updated_at)
               values ('fixture.review.db.noevidence', '{}'::jsonb, 'community', $1, now(), now())`,
        params: [ITEM_REVISION_ID],
      },
    ]);
    expect(noEvidenceTrigger.code).toBe(CHECK_VIOLATION);
    expect(noEvidenceTrigger.message).toMatch(/requires at least one claim_sources evidence row/i);
  });

  it("returns safe review details with source metadata and snapshots but no fetch_config or raw keys", async () => {
    const created = await createClaimFromRaw({
      subject: { type: "item_revision_id", revisionId: ITEM_REVISION_ID },
      claimKey: "fixture.review.detail",
      value: { fixture: true, detail: "safe" },
      evidence: [
        {
          sourceId: SOURCE_A_ID,
          snapshotId: SNAPSHOT_A_ID,
          url: "https://example.invalid/claims-source-a#review-detail",
          quote: "Fixture review detail quote",
          locator: "fixture locator",
          seenAt: "2026-03-10T09:00:00.000Z",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const detail = await getClaimReviewDetail(client, created.claim.id);
    expect(detail).not.toBeNull();
    if (!detail) {
      return;
    }
    expect(detail.id).toBe(created.claim.id);
    expect(detail.confidence).toBe("unconfirmed");
    expect(detail.verifiedAt).toBeNull();
    expect(detail.verifiedBy).toBeNull();
    expect(detail.needsReview).toBe(false);
    expect(detail.needsReviewReason).toBeNull();
    expect(detail.needsReviewAt).toBeNull();
    expect(detail.evidence).toHaveLength(1);
    const evidence = detail.evidence[0]!;
    expect(evidence.sourceCode).toBe("claims_fixture_source_a");
    expect(evidence.sourceTitle).toBe("Claims fixture source A");
    expect(evidence.sourceTier).toBe(1);
    expect(evidence.sourceIsActive).toBe(true);
    expect(evidence.sourceIsManual).toBe(false);
    expect(evidence.url).toBe("https://example.invalid/claims-source-a#review-detail");
    expect(evidence.quote).toBe("Fixture review detail quote");
    expect(evidence.locator).toBe("fixture locator");
    expect(evidence.snapshot).toEqual({
      id: SNAPSHOT_A_ID,
      fetchedAt: "2026-03-10T08:00:00.000Z",
      url: "https://example.invalid/claims-source-a",
      httpStatus: 200,
      contentHash: "fixture-claims-hash-a",
      normalizedTextLength: "Fixture snapshot A text".length,
    });
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain(SECRET_RAW_KEY);
    expect(serialized).not.toContain("raw_object_key");
    expect(serialized).not.toContain("fetch_config");
    expect(await getClaimReviewDetail(client, MISSING_CLAIM_ID)).toBeNull();
    expect(await getClaimReviewDetail(client, "not-a-uuid")).toBeNull();
  });

  it("rejects mismatched decision/confidence pairs without touching claims, history or audit", async () => {
    const claim = await makeClaim([
      { sourceId: S0_ID, url: "https://example.invalid/review-s0#mismatch" },
      { sourceId: S2_ID, url: "https://example.invalid/review-s2#mismatch" },
    ]);
    const evidenceIds = claim.claim.evidence.map((evidence) => evidence.id);
    const selectClaim = `
      select confidence::text as confidence, value, verified_at::text as verified_at,
             verified_by, needs_review, updated_at::text as updated_at
        from claims where id = $1`;
    const before = await q1<{
      confidence: string;
      value: unknown;
      verified_at: string | null;
      verified_by: string | null;
      needs_review: boolean;
      updated_at: string;
    }>(selectClaim, [claim.claim.id]);
    const mismatchedInputs: ClaimReviewInput[] = [
      reviewInput({
        decision: "reject",
        confidence: "verified_official",
        evidenceIds: [evidenceIds[0]!],
        criteriaConfirmed: true,
      }),
      reviewInput({
        decision: "dispute",
        confidence: "community",
        evidenceIds,
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
      reviewInput({
        decision: "mark_outdated",
        confidence: "verified_multi",
        evidenceIds,
        criteriaConfirmed: true,
        independenceConfirmed: true,
        noContradictionConfirmed: true,
        gameChangeConfirmed: true,
      }),
    ];
    for (const input of mismatchedInputs) {
      const result = await reviewClaim(client, claim.claim.id, input, reviewContext());
      expect(result, `${input.decision}/${input.confidence}`).toEqual({
        ok: false,
        error: "decision_confidence_mismatch",
      });
    }
    const after = await q1<{
      confidence: string;
      value: unknown;
      verified_at: string | null;
      verified_by: string | null;
      needs_review: boolean;
      updated_at: string;
    }>(selectClaim, [claim.claim.id]);
    expect(after).toEqual(before);
    expect(await countsFor(claim.claim.id)).toEqual({ history: 0, audit: 0 });
  });

  it("checks the decision/confidence pair before opening a database connection", async () => {
    let connectCalls = 0;
    let queryCalls = 0;
    const fakeClient = {
      pool: {
        connect: async () => {
          connectCalls += 1;
          throw new Error("pool.connect must not be called for mismatched decisions.");
        },
        query: async () => {
          queryCalls += 1;
          throw new Error("pool.query must not be called for mismatched decisions.");
        },
      },
      db: {},
    } as unknown as DbClient;
    const pairs: ReadonlyArray<
      readonly [ClaimReviewInput["decision"], ClaimReviewInput["confidence"]]
    > = [
      ["reject", "verified_official"],
      ["dispute", "community"],
      ["mark_outdated", "verified_multi"],
    ];
    for (const [decision, confidence] of pairs) {
      const result = await reviewClaim(
        fakeClient,
        MISSING_CLAIM_ID,
        reviewInput({ decision, confidence }),
        reviewContext(),
      );
      expect(result, `${decision}/${confidence}`).toEqual({
        ok: false,
        error: "decision_confidence_mismatch",
      });
    }
    expect(connectCalls).toBe(0);
    expect(queryCalls).toBe(0);
  });
});
