import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  CLAIM_EVIDENCE_MAX_PER_CLAIM,
  CLAIM_SUBJECT_TYPES,
  MANUAL_OWNER_OBSERVATION_CODE,
  MANUAL_OWNER_OBSERVATION_URL,
  addClaimEvidence,
  createClaim,
  defaultClaimsListQuery,
  getClaim,
  listClaims,
  parseClaimEvidenceInput,
  parseCreateClaimInput,
  parseUpdateSourceInput,
  updateSource,
  type ClaimCreateInput,
  type ClaimEvidenceInput,
  type ClaimMutationResult,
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
