import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "../src/client.ts";
import { applyMigrations } from "../src/migrations.ts";
import { createTestClient, resetTestDatabase } from "./helpers.ts";

let client: DbClient;

async function q<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await client.pool.query<T>(text, params);
  return result.rows;
}

async function q1<T extends pg.QueryResultRow = pg.QueryResultRow>(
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

const CHECK_VIOLATION = { code: "23514" };
const FK_VIOLATION = { code: "23503" };
const NOT_NULL_VIOLATION = { code: "23502" };
const UNIQUE_VIOLATION = { code: "23505" };

// Fixture identifiers (created once per suite after a clean migrate).
let seedSourceId: string;
let sourceAId: string;
let sourceBId: string;
let accountId: string;
let account2Id: string;
let characterId: string;
let character2Id: string;
let playthroughId: string;
let playthroughBId: string;
let playthrough2Id: string;
let questId: string;
let questRev1Id: string;
let stepId: string;
let stepRevId: string;
let itemId: string;
let itemRev1Id: string;
let itemRev2Id: string;
let dialogueNode1Id: string;
let dialogueNodeRev1Id: string;
let dialogueNodeRev2Id: string;
let dialogueNode2Id: string;
let dialogueNode2Rev1Id: string;
let dialogueOption1Id: string;
let dialogueOptionRev1Id: string;
let dialogueOptionRev2Id: string;
let dialogueOption2Id: string;
let dialogueOption2Rev1Id: string;
let mapMarkerId: string;
let mapMarkerRevId: string;
let collectibleId: string;
let collectibleRevId: string;
let campaignAId: string;
let campaignRevA1Id: string;
let campaignBId: string;
let campaignRevB1Id: string;
let guideId: string;
let guideVersionId: string;

async function createChecklist(): Promise<string> {
  const row = await q1<{ id: string }>(
    "insert into checklists (character_id, scope, created_at) values ($1, 'full', now()) returning id",
    [characterId],
  );
  return row.id;
}

async function insertGuideItem(
  itemType: string,
  refs: Partial<{
    quest: string;
    step: string;
    option: string;
    marker: string;
    collectible: string;
    campaign: string;
  }>,
  note: string | null = null,
): Promise<string> {
  const position = await q1<{ next: number }>(
    "select coalesce(max(position) + 1, 0)::int as next from guide_version_items where guide_version_id = $1",
    [guideVersionId],
  );
  const row = await q1<{ id: string }>(
    `insert into guide_version_items
       (guide_version_id, position, item_type, quest_revision_id, quest_step_revision_id,
        dialogue_option_revision_id, map_marker_revision_id, collectible_revision_id,
        reward_campaign_revision_id, note)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     returning id`,
    [
      guideVersionId,
      position.next,
      itemType,
      refs.quest ?? null,
      refs.step ?? null,
      refs.option ?? null,
      refs.marker ?? null,
      refs.collectible ?? null,
      refs.campaign ?? null,
      note,
    ],
  );
  return row.id;
}

async function insertChecklistItem(
  checklistId: string,
  itemType: string,
  refs: Partial<{
    quest: string;
    step: string;
    marker: string;
    collectible: string;
    campaign: string;
  }>,
) {
  return client.pool.query(
    `insert into checklist_items
       (checklist_id, item_type, quest_id, step_id, marker_id, collectible_id, campaign_id, position)
     values ($1, $2, $3, $4, $5, $6, $7, 0)`,
    [
      checklistId,
      itemType,
      refs.quest ?? null,
      refs.step ?? null,
      refs.marker ?? null,
      refs.collectible ?? null,
      refs.campaign ?? null,
    ],
  );
}

describe("database integrity on real PostgreSQL 18", () => {
  beforeAll(async () => {
    client = await createTestClient();
    await resetTestDatabase(client);
    await applyMigrations(client);

    const seed = await q1<{ id: string }>(
      "select id from sources where code = 'manual_owner_observation'",
    );
    seedSourceId = seed.id;

    sourceAId = (
      await q1<{ id: string }>(
        `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
         values ('test_official_news', 'Test official news', 'https://example.invalid/news',
                 'official_news', 1, now(), now()) returning id`,
      )
    ).id;
    sourceBId = (
      await q1<{ id: string }>(
        `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
         values ('test_community', 'Test community', 'https://example.invalid/community',
                 'community_guide', 2, now(), now()) returning id`,
      )
    ).id;

    accountId = (
      await q1<{ id: string }>(
        `insert into accounts (email, password_hash, display_name, created_at, updated_at)
         values ('owner@example.invalid', 'not-a-real-hash', 'Owner', now(), now()) returning id`,
      )
    ).id;
    account2Id = (
      await q1<{ id: string }>(
        `insert into accounts (email, password_hash, display_name, created_at, updated_at)
         values ('owner2@example.invalid', 'not-a-real-hash', 'Owner Two', now(), now()) returning id`,
      )
    ).id;

    characterId = (
      await q1<{ id: string }>(
        `insert into characters (account_id, name, side, created_at, updated_at)
         values ($1, 'Char One', 'stalker', now(), now()) returning id`,
        [accountId],
      )
    ).id;
    character2Id = (
      await q1<{ id: string }>(
        `insert into characters (account_id, name, side, created_at, updated_at)
         values ($1, 'Char Two', 'bandit', now(), now()) returning id`,
        [accountId],
      )
    ).id;

    playthroughId = (
      await q1<{ id: string }>(
        `insert into playthroughs (character_id, title, started_at, is_active)
         values ($1, 'Playthrough 1', now(), true) returning id`,
        [characterId],
      )
    ).id;
    playthroughBId = (
      await q1<{ id: string }>(
        `insert into playthroughs (character_id, title, started_at, is_active)
         values ($1, 'Playthrough 1 alt', now(), false) returning id`,
        [characterId],
      )
    ).id;
    playthrough2Id = (
      await q1<{ id: string }>(
        `insert into playthroughs (character_id, title, started_at, is_active)
         values ($1, 'Playthrough 2', now(), true) returning id`,
        [character2Id],
      )
    ).id;

    questId = (
      await q1<{ id: string }>(
        `insert into quests (slug, quest_type, created_at, updated_at)
         values ('test-quest-1', 'main', now(), now()) returning id`,
      )
    ).id;
    questRev1Id = (
      await q1<{ id: string }>(
        `insert into quest_revisions (quest_id, revision_no, source_id, created_at, title)
         values ($1, 1, $2, now(), 'Quest One') returning id`,
        [questId, seedSourceId],
      )
    ).id;
    await q("update quest_revisions set is_current = false where id = $1", [questRev1Id]);
    await (
      await q1<{ id: string }>(
        `insert into quest_revisions (quest_id, revision_no, source_id, created_at, title)
         values ($1, 2, $2, now(), 'Quest One v2') returning id`,
        [questId, seedSourceId],
      )
    ).id;

    stepId = (
      await q1<{ id: string }>(
        `insert into quest_steps (quest_id, step_key, position, created_at, updated_at)
         values ($1, 'step-1', 0, now(), now()) returning id`,
        [questId],
      )
    ).id;
    stepRevId = (
      await q1<{ id: string }>(
        `insert into quest_step_revisions
           (quest_step_id, revision_no, source_id, created_at, title, description, step_type)
         values ($1, 1, $2, now(), 'Step One', 'Do step one', 'talk') returning id`,
        [stepId, seedSourceId],
      )
    ).id;

    itemId = (
      await q1<{ id: string }>(
        "insert into items (slug, created_at) values ('test-item-1', now()) returning id",
      )
    ).id;
    itemRev1Id = (
      await q1<{ id: string }>(
        `insert into item_revisions (item_id, revision_no, source_id, created_at, name, item_type)
         values ($1, 1, $2, now(), 'Item Rev 1', 'weapon') returning id`,
        [itemId, seedSourceId],
      )
    ).id;
    await q("update item_revisions set is_current = false where id = $1", [itemRev1Id]);
    itemRev2Id = (
      await q1<{ id: string }>(
        `insert into item_revisions (item_id, revision_no, source_id, created_at, name, item_type)
         values ($1, 2, $2, now(), 'Item Rev 2', 'weapon') returning id`,
        [itemId, seedSourceId],
      )
    ).id;

    const dialogueId = "00000000-0000-7000-8000-000000000001";
    dialogueNode1Id = (
      await q1<{ id: string }>(
        "insert into dialogue_nodes (dialogue_id, node_key, created_at) values ($1, 'n1', now()) returning id",
        [dialogueId],
      )
    ).id;
    dialogueNode2Id = (
      await q1<{ id: string }>(
        "insert into dialogue_nodes (dialogue_id, node_key, created_at) values ($1, 'n2', now()) returning id",
        [dialogueId],
      )
    ).id;
    dialogueNodeRev1Id = (
      await q1<{ id: string }>(
        `insert into dialogue_node_revisions
           (node_id, revision_no, source_id, created_at, speaker, text, position)
         values ($1, 1, $2, now(), 'npc', 'Hello old text', 0) returning id`,
        [dialogueNode1Id, seedSourceId],
      )
    ).id;
    await q("update dialogue_node_revisions set is_current = false where id = $1", [
      dialogueNodeRev1Id,
    ]);
    dialogueNodeRev2Id = (
      await q1<{ id: string }>(
        `insert into dialogue_node_revisions
           (node_id, revision_no, source_id, created_at, speaker, text, position)
         values ($1, 2, $2, now(), 'npc', 'Hello new text', 0) returning id`,
        [dialogueNode1Id, seedSourceId],
      )
    ).id;
    dialogueNode2Rev1Id = (
      await q1<{ id: string }>(
        `insert into dialogue_node_revisions
           (node_id, revision_no, source_id, created_at, speaker, text, position)
         values ($1, 1, $2, now(), 'npc', 'Second node', 0) returning id`,
        [dialogueNode2Id, seedSourceId],
      )
    ).id;

    dialogueOption1Id = (
      await q1<{ id: string }>(
        "insert into dialogue_options (node_id, option_key, created_at) values ($1, 'o1', now()) returning id",
        [dialogueNode1Id],
      )
    ).id;
    dialogueOption2Id = (
      await q1<{ id: string }>(
        "insert into dialogue_options (node_id, option_key, created_at) values ($1, 'o2', now()) returning id",
        [dialogueNode2Id],
      )
    ).id;
    dialogueOptionRev1Id = (
      await q1<{ id: string }>(
        `insert into dialogue_option_revisions
           (option_id, revision_no, source_id, created_at, text, position)
         values ($1, 1, $2, now(), 'Old option text', 0) returning id`,
        [dialogueOption1Id, seedSourceId],
      )
    ).id;
    await q("update dialogue_option_revisions set is_current = false where id = $1", [
      dialogueOptionRev1Id,
    ]);
    dialogueOptionRev2Id = (
      await q1<{ id: string }>(
        `insert into dialogue_option_revisions
           (option_id, revision_no, source_id, created_at, text, position)
         values ($1, 2, $2, now(), 'New option text', 0) returning id`,
        [dialogueOption1Id, seedSourceId],
      )
    ).id;
    dialogueOption2Rev1Id = (
      await q1<{ id: string }>(
        `insert into dialogue_option_revisions
           (option_id, revision_no, source_id, created_at, text, position)
         values ($1, 1, $2, now(), 'Option on node 2', 0) returning id`,
        [dialogueOption2Id, seedSourceId],
      )
    ).id;

    const mapSourceId = (
      await q1<{ id: string }>(
        `insert into map_sources
           (title, license_name, attribution_text, tile_url_template, coordinate_system, created_at, updated_at)
         values ('Test Map Source', 'Test License', 'Test attribution',
                 'https://tiles.example.invalid/{z}/{x}/{y}.png', '{}'::jsonb, now(), now()) returning id`,
      )
    ).id;
    const mapLayerId = (
      await q1<{ id: string }>(
        `insert into map_layers (map_source_id, code, title, layer_type, coordinate_system, created_at)
         values ($1, 'test-layer', 'Test layer', 'base_map', '{}'::jsonb, now()) returning id`,
        [mapSourceId],
      )
    ).id;
    mapMarkerId = (
      await q1<{ id: string }>(
        "insert into map_markers (layer_id, marker_key, created_at) values ($1, 'marker-1', now()) returning id",
        [mapLayerId],
      )
    ).id;
    mapMarkerRevId = (
      await q1<{ id: string }>(
        `insert into map_marker_revisions
           (marker_id, revision_no, source_id, created_at, marker_type, title, x_norm, y_norm)
         values ($1, 1, $2, now(), 'stash', 'Test stash', 0.5, 0.5) returning id`,
        [mapMarkerId, seedSourceId],
      )
    ).id;

    collectibleId = (
      await q1<{ id: string }>(
        "insert into collectibles (code, created_at) values ('test-collectible-1', now()) returning id",
      )
    ).id;
    collectibleRevId = (
      await q1<{ id: string }>(
        `insert into collectible_revisions (collectible_id, revision_no, source_id, created_at, title)
         values ($1, 1, $2, now(), 'Collectible One') returning id`,
        [collectibleId, seedSourceId],
      )
    ).id;

    campaignAId = (
      await q1<{ id: string }>(
        `insert into reward_campaigns (slug, kind, created_at, updated_at)
         values ('test-campaign-a', 'promo_code', now(), now()) returning id`,
      )
    ).id;
    campaignRevA1Id = (
      await q1<{ id: string }>(
        `insert into reward_campaign_revisions (campaign_id, revision_no, title, source_id, created_at)
         values ($1, 1, 'Campaign A v1', $2, now()) returning id`,
        [campaignAId, seedSourceId],
      )
    ).id;
    campaignBId = (
      await q1<{ id: string }>(
        `insert into reward_campaigns (slug, kind, created_at, updated_at)
         values ('test-campaign-b', 'giveaway', now(), now()) returning id`,
      )
    ).id;
    campaignRevB1Id = (
      await q1<{ id: string }>(
        `insert into reward_campaign_revisions (campaign_id, revision_no, title, source_id, created_at)
         values ($1, 1, 'Campaign B v1', $2, now()) returning id`,
        [campaignBId, seedSourceId],
      )
    ).id;

    guideId = (
      await q1<{ id: string }>(
        `insert into guides (slug, title, guide_type, created_at, updated_at)
         values ('test-guide-1', 'Test Guide', 'walkthrough', now(), now()) returning id`,
      )
    ).id;
    guideVersionId = (
      await q1<{ id: string }>(
        `insert into guide_versions (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
         values ($1, 1, 'draft', '{}'::jsonb, 'hash-1', now(), $2) returning id`,
        [guideId, seedSourceId],
      )
    ).id;
  });

  afterAll(async () => {
    await closeDbClient(client);
  });

  describe("source provenance (DATA_MODEL §4, §5.0)", () => {
    it("rejects a revision with source_id NULL", async () => {
      await expect(
        q(
          `insert into item_revisions (item_id, revision_no, created_at, name)
           values ($1, 90, now(), 'No source')`,
          [itemId],
        ),
      ).rejects.toMatchObject(NOT_NULL_VIOLATION);
    });

    it("prevents physical deletion of a source that has revisions (ON DELETE RESTRICT)", async () => {
      const tempSourceId = (
        await q1<{ id: string }>(
          `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
           values ('test_temp_source', 'Temp', 'https://example.invalid/temp', 'other', 4, now(), now())
           returning id`,
        )
      ).id;
      const tempItemId = (
        await q1<{ id: string }>(
          "insert into items (slug, created_at) values ('test-temp-item', now()) returning id",
        )
      ).id;
      const tempRevisionId = (
        await q1<{ id: string }>(
          `insert into item_revisions (item_id, revision_no, source_id, created_at, name)
           values ($1, 1, $2, now(), 'Temp revision') returning id`,
          [tempItemId, tempSourceId],
        )
      ).id;

      // Physical deletion of any source is blocked by the BEFORE DELETE trigger
      // from migration 0019 (check_violation), regardless of FK references.
      await expect(q("delete from sources where id = $1", [tempSourceId])).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
      await expect(q("delete from sources where id = $1", [tempSourceId])).rejects.toThrow(
        /cannot be deleted physically/i,
      );
      const stillThere = await q1<{ count: string }>(
        "select count(*)::text as count from item_revisions where id = $1",
        [tempRevisionId],
      );
      expect(Number(stillThere.count)).toBe(1);
    });

    it("protects the manual_owner_observation seed from deletion and deactivation", async () => {
      await expect(
        q("update sources set is_active = false where id = $1", [seedSourceId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(q("delete from sources where id = $1", [seedSourceId])).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
      await expect(
        q("update sources set url = 'https://example.invalid/seed-hijack' where id = $1", [
          seedSourceId,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `update sources set fetch_config = '{"adapter":"http","manual":false}'::jsonb where id = $1`,
          [seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      const seed = await q1<{
        is_active: boolean;
        url: string;
        fetch_config: unknown;
        source_type: string;
        tier: number;
        code: string;
      }>(
        "select is_active, url, fetch_config, source_type, tier, code from sources where id = $1",
        [seedSourceId],
      );
      expect(seed).toEqual({
        is_active: true,
        url: "manual://owner-observation",
        fetch_config: { manual: true },
        source_type: "owner_observation",
        tier: 3,
        code: "manual_owner_observation",
      });
    });

    it("rejects TRUNCATE TABLE sources CASCADE and preserves the seed and dependent rows after rollback", async () => {
      const conn = await client.pool.connect();
      try {
        await conn.query("begin");
        const tempSource = await conn.query<{ id: string }>(
          `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
           values ('test_truncate_guard_source', 'Truncate guard', 'https://example.invalid/truncate-guard',
                   'other', 4, now(), now())
           returning id`,
        );
        const tempSourceId = tempSource.rows[0]!.id;
        const tempSnapshot = await conn.query<{ id: string }>(
          `insert into source_snapshots
             (source_id, fetched_at, url, http_status, content_hash, raw_object_key,
              normalized_text, idempotency_key, created_at)
           values ($1, now(), 'https://example.invalid/truncate-guard', 200, 'truncate-guard-hash',
                   'raw/fixture/truncate-guard', 'truncate guard text', 'truncate-guard-key', now())
           returning id`,
          [tempSourceId],
        );
        const tempSnapshotId = tempSnapshot.rows[0]!.id;

        await conn.query("savepoint before_truncate");
        let truncateError: unknown;
        try {
          await conn.query("truncate table sources cascade");
        } catch (error) {
          truncateError = error;
        }
        expect(truncateError).toMatchObject(CHECK_VIOLATION);
        expect((truncateError as Error).message).toMatch(/cannot be truncated/i);

        await conn.query("rollback to savepoint before_truncate");
        const preservedSeed = await conn.query<{ is_active: boolean; url: string }>(
          "select is_active, url from sources where id = $1",
          [seedSourceId],
        );
        expect(preservedSeed.rows).toEqual([
          { is_active: true, url: "manual://owner-observation" },
        ]);
        const preservedSource = await conn.query<{ id: string }>(
          "select id from sources where id = $1",
          [tempSourceId],
        );
        expect(preservedSource.rows).toEqual([{ id: tempSourceId }]);
        const preservedSnapshot = await conn.query<{ id: string }>(
          "select id from source_snapshots where id = $1 and source_id = $2",
          [tempSnapshotId, tempSourceId],
        );
        expect(preservedSnapshot.rows).toEqual([{ id: tempSnapshotId }]);
      } finally {
        await conn.query("rollback").catch(() => {});
        conn.release();
      }

      const seedCount = await q1<{ count: string }>(
        "select count(*)::text as count from sources where id = $1",
        [seedSourceId],
      );
      expect(Number(seedCount.count)).toBe(1);
      const tempCount = await q1<{ count: string }>(
        "select count(*)::text as count from sources where code = $1",
        ["test_truncate_guard_source"],
      );
      expect(Number(tempCount.count)).toBe(0);
    });
  });

  describe("guide_version_items CHECK (P1–P7, N1–N13)", () => {
    let p1ItemId: string;

    it("P1–P7: accepts every valid item_type/reference combination", async () => {
      p1ItemId = await insertGuideItem("quest", { quest: questRev1Id });
      await insertGuideItem("quest_step", { step: stepRevId });
      await insertGuideItem("dialogue_option", { option: dialogueOptionRev1Id });
      await insertGuideItem("map_marker", { marker: mapMarkerRevId });
      await insertGuideItem("collectible", { collectible: collectibleRevId });
      await insertGuideItem("reward_campaign", { campaign: campaignRevA1Id });
      await insertGuideItem("note", {}, "Free-form note");

      const count = await q1<{ count: string }>(
        "select count(*)::text as count from guide_version_items where guide_version_id = $1",
        [guideVersionId],
      );
      expect(Number(count.count)).toBe(7);
    });

    it("N1: quest with only quest_step_revision_id is rejected", async () => {
      await expect(insertGuideItem("quest", { step: stepRevId })).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
    });

    it("N2: quest with quest_revision_id + map_marker_revision_id is rejected", async () => {
      await expect(
        insertGuideItem("quest", { quest: questRev1Id, marker: mapMarkerRevId }),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N3: quest with quest_revision_id + note is rejected", async () => {
      await expect(
        insertGuideItem("quest", { quest: questRev1Id }, "note not allowed"),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N4: quest_step with only quest_revision_id is rejected", async () => {
      await expect(insertGuideItem("quest_step", { quest: questRev1Id })).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
    });

    it("N5: quest_step with quest_step_revision_id + note is rejected", async () => {
      await expect(
        insertGuideItem("quest_step", { step: stepRevId }, "note not allowed"),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N6: dialogue_option with only quest_step_revision_id is rejected", async () => {
      await expect(insertGuideItem("dialogue_option", { step: stepRevId })).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
    });

    it("N7: map_marker with only collectible_revision_id is rejected", async () => {
      await expect(
        insertGuideItem("map_marker", { collectible: collectibleRevId }),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N8: collectible with only map_marker_revision_id is rejected", async () => {
      await expect(
        insertGuideItem("collectible", { marker: mapMarkerRevId }),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N9: reward_campaign with only quest_revision_id is rejected", async () => {
      await expect(
        insertGuideItem("reward_campaign", { quest: questRev1Id }),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N10: note with NULL note and no references is rejected", async () => {
      await expect(insertGuideItem("note", {}, null)).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N11: note with a reference and note text is rejected", async () => {
      await expect(
        insertGuideItem("note", { quest: questRev1Id }, "note text"),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N12: any non-note type with all references NULL is rejected (with and without note)", async () => {
      await expect(insertGuideItem("quest", {}, null)).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(insertGuideItem("quest", {}, "note text")).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
      await expect(insertGuideItem("quest_step", {}, null)).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(insertGuideItem("map_marker", {}, null)).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("N13: quest with a non-existent quest_revision_id is rejected by FK", async () => {
      await expect(
        insertGuideItem("quest", { quest: "00000000-0000-7000-8000-0000000000ff" }),
      ).rejects.toMatchObject(FK_VIOLATION);
    });

    it("guide_version_items rows are immutable (UPDATE/DELETE rejected)", async () => {
      await expect(
        q("update guide_version_items set position = 999 where id = $1", [p1ItemId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from guide_version_items where id = $1", [p1ItemId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });
  });

  describe("checklist_items CHECK", () => {
    it("accepts valid item_type/reference combinations", async () => {
      for (const [itemType, refs] of [
        ["quest", { quest: questId }],
        ["quest_step", { step: stepId }],
        ["map_marker", { marker: mapMarkerId }],
        ["collectible", { collectible: collectibleId }],
        ["reward_campaign", { campaign: campaignAId }],
      ] as const) {
        const checklistId = await createChecklist();
        await expect(insertChecklistItem(checklistId, itemType, refs)).resolves.toBeDefined();
      }
    });

    it("rejects invalid item_type/reference combinations", async () => {
      const invalidCases: Array<
        [
          string,
          Partial<{
            quest: string;
            step: string;
            marker: string;
            collectible: string;
            campaign: string;
          }>,
        ]
      > = [
        ["quest", { step: stepId }],
        ["quest", { quest: questId, marker: mapMarkerId }],
        ["quest_step", { quest: questId }],
        ["map_marker", { collectible: collectibleId }],
        ["reward_campaign", { marker: mapMarkerId }],
        ["quest", {}],
        ["quest_step", {}],
        ["map_marker", {}],
        ["collectible", {}],
        ["reward_campaign", {}],
      ];
      for (const [itemType, refs] of invalidCases) {
        const checklistId = await createChecklist();
        await expect(insertChecklistItem(checklistId, itemType, refs)).rejects.toMatchObject(
          CHECK_VIOLATION,
        );
      }
    });

    it("enforces partial unique indexes per checklist", async () => {
      const checklistId = await createChecklist();
      await insertChecklistItem(checklistId, "quest", { quest: questId });
      await expect(
        insertChecklistItem(checklistId, "quest", { quest: questId }),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);
    });
  });

  describe("claim_sources composite FK (snapshot must belong to the same source)", () => {
    let claimId: string;
    let snapshotAId: string;

    beforeAll(async () => {
      snapshotAId = (
        await q1<{ id: string }>(
          `insert into source_snapshots
             (source_id, fetched_at, url, http_status, content_hash, raw_object_key, idempotency_key, created_at)
           values ($1, now(), 'https://example.invalid/news', 200, 'hash-a', 'raw/a', 'test-claim-a', now())
           returning id`,
          [sourceAId],
        )
      ).id;
      claimId = (
        await q1<{ id: string }>(
          `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
           values ('quest.title', '{"text":"Quest One"}'::jsonb, 'unconfirmed', $1, now(), now())
           returning id`,
          [questRev1Id],
        )
      ).id;
    });

    it("rejects a snapshot that belongs to a different source", async () => {
      await expect(
        q(
          `insert into claim_sources (claim_id, source_id, snapshot_id, url, seen_at)
           values ($1, $2, $3, 'https://example.invalid/community', now())`,
          [claimId, sourceBId, snapshotAId],
        ),
      ).rejects.toMatchObject(FK_VIOLATION);
    });

    it("accepts a snapshot of the same source and multiple evidences for one source", async () => {
      await expect(
        q(
          `insert into claim_sources (claim_id, source_id, snapshot_id, url, seen_at)
           values ($1, $2, $3, 'https://example.invalid/news#1', now())`,
          [claimId, sourceAId, snapshotAId],
        ),
      ).resolves.toBeDefined();
      await expect(
        q(
          `insert into claim_sources (claim_id, source_id, snapshot_id, url, seen_at)
           values ($1, $2, $3, 'https://example.invalid/news#2', now())`,
          [claimId, sourceAId, null],
        ),
      ).resolves.toBeDefined();
      const count = await q1<{ count: string }>(
        "select count(*)::text as count from claim_sources where claim_id = $1 and source_id = $2",
        [claimId, sourceAId],
      );
      expect(Number(count.count)).toBe(2);
    });

    it("claim_sources rows are append-only", async () => {
      await expect(
        q("update claim_sources set url = 'https://example.invalid/changed' where claim_id = $1", [
          claimId,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from claim_sources where claim_id = $1", [claimId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("requires a non-null idempotency_key and rejects duplicate snapshots for one logical poll", async () => {
      await expect(
        q(
          `insert into source_snapshots
             (source_id, fetched_at, url, http_status, content_hash, raw_object_key, created_at)
           values ($1, now(), 'https://example.invalid/news', 200, 'hash-a', 'raw/a', now())`,
          [sourceAId],
        ),
      ).rejects.toMatchObject(NOT_NULL_VIOLATION);
      await expect(
        q(
          `insert into source_snapshots
             (source_id, fetched_at, url, http_status, content_hash, raw_object_key, idempotency_key, created_at)
           values ($1, now(), 'https://example.invalid/news', 200, 'hash-a', 'raw/a', 'test-claim-a', now())`,
          [sourceAId],
        ),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);
    });
  });

  describe("claims: exactly one subject and evidence rules", () => {
    it("rejects a claim with zero or more than one subject reference", async () => {
      await expect(
        q(
          `insert into claims (claim_key, value, confidence, created_at, updated_at)
           values ('no.subject', '{}'::jsonb, 'unconfirmed', now(), now())`,
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into claims (claim_key, value, confidence, quest_revision_id, quest_step_revision_id, created_at, updated_at)
           values ('two.subjects', '{}'::jsonb, 'unconfirmed', $1, $2, now(), now())`,
          [questRev1Id, stepRevId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("rejects a claim with confidence above unconfirmed without claim_sources evidence", async () => {
      await expect(
        q(
          `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
           values ('quest.title', '{"text":"No evidence"}'::jsonb, 'community', $1, now(), now())`,
          [questRev1Id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("allows evidence and confidence to be created in the same transaction (deferred trigger)", async () => {
      const conn = await client.pool.connect();
      let claimId = "";
      try {
        await conn.query("begin");
        const inserted = await conn.query<{ id: string }>(
          `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
           values ('quest.title', '{"text":"Transactional"}'::jsonb, 'unconfirmed', $1, now(), now())
           returning id`,
          [questRev1Id],
        );
        claimId = inserted.rows[0]!.id;
        await conn.query(
          `insert into claim_sources (claim_id, source_id, url, seen_at)
           values ($1, $2, 'https://example.invalid/news#tx', now())`,
          [claimId, sourceAId],
        );
        await conn.query(
          "update claims set confidence = 'community', updated_at = now() where id = $1",
          [claimId],
        );
        await conn.query("commit");
      } catch (error) {
        await conn.query("rollback");
        throw error;
      } finally {
        conn.release();
      }
      const stored = await q1<{ confidence: string }>(
        "select confidence from claims where id = $1",
        [claimId],
      );
      expect(stored.confidence).toBe("community");
    });

    it("does not allow verified_official/verified_multi when confirmed only by manual_owner_observation", async () => {
      const claimId = (
        await q1<{ id: string }>(
          `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
           values ('quest.title', '{"text":"Manual only"}'::jsonb, 'unconfirmed', $1, now(), now())
           returning id`,
          [questRev1Id],
        )
      ).id;
      await q(
        `insert into claim_sources (claim_id, source_id, url, seen_at)
         values ($1, $2, 'manual://owner-observation', now())`,
        [claimId, seedSourceId],
      );
      await expect(
        q("update claims set confidence = 'community', updated_at = now() where id = $1", [
          claimId,
        ]),
      ).resolves.toBeDefined();
      await expect(
        q("update claims set confidence = 'verified_official', updated_at = now() where id = $1", [
          claimId,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      await q(
        `insert into claim_sources (claim_id, source_id, url, seen_at)
         values ($1, $2, 'https://example.invalid/news#manual-plus-official', now())`,
        [claimId, sourceAId],
      );
      await expect(
        q("update claims set confidence = 'verified_official', updated_at = now() where id = $1", [
          claimId,
        ]),
      ).resolves.toBeDefined();
    });
  });

  describe("reward campaign history composite FK and status machine", () => {
    it("rejects a revision of campaign B in campaign A history (account and character)", async () => {
      await expect(
        q(
          `insert into account_reward_claims
             (account_id, campaign_id, campaign_revision_id, status, claimed_at, created_at, updated_at)
           values ($1, $2, $3, 'claimed', now(), now(), now())`,
          [account2Id, campaignAId, campaignRevB1Id],
        ),
      ).rejects.toMatchObject(FK_VIOLATION);
      await expect(
        q(
          `insert into character_reward_claims
             (character_id, campaign_id, campaign_revision_id, status, claimed_at, created_at, updated_at)
           values ($1, $2, $3, 'claimed', now(), now(), now())`,
          [character2Id, campaignAId, campaignRevB1Id],
        ),
      ).rejects.toMatchObject(FK_VIOLATION);
    });

    it("accepts the matching campaign revision and enforces UNIQUE(account/character, campaign)", async () => {
      await expect(
        q(
          `insert into account_reward_claims
             (account_id, campaign_id, campaign_revision_id, status, claimed_at, created_at, updated_at)
           values ($1, $2, $3, 'claimed', now(), now(), now())`,
          [accountId, campaignAId, campaignRevA1Id],
        ),
      ).resolves.toBeDefined();
      await expect(
        q(
          `insert into account_reward_claims
             (account_id, campaign_id, campaign_revision_id, status, claimed_at, created_at, updated_at)
           values ($1, $2, $3, 'claimed', now(), now(), now())`,
          [accountId, campaignAId, campaignRevA1Id],
        ),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);
      await expect(
        q(
          `insert into character_reward_claims
             (character_id, campaign_id, campaign_revision_id, status, claimed_at, created_at, updated_at)
           values ($1, $2, $3, 'claimed', now(), now(), now())`,
          [characterId, campaignAId, campaignRevA1Id],
        ),
      ).resolves.toBeDefined();
    });

    it("enforces the allowed status transitions", async () => {
      const claimRow = await q1<{ id: string }>(
        "select id from account_reward_claims where account_id = $1 and campaign_id = $2",
        [accountId, campaignAId],
      );
      // claimed -> used is allowed
      await expect(
        q(
          "update account_reward_claims set status = 'used', used_at = now(), updated_at = now() where id = $1",
          [claimRow.id],
        ),
      ).resolves.toBeDefined();
      // used is terminal
      await expect(
        q(
          "update account_reward_claims set status = 'missed', missed_at = now(), updated_at = now() where id = $1",
          [claimRow.id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      // cannot insert with status missed or used
      await expect(
        q(
          `insert into character_reward_claims
             (character_id, campaign_id, campaign_revision_id, status, missed_at, created_at, updated_at)
           values ($1, $2, $3, 'missed', now(), now(), now())`,
          [character2Id, campaignBId, campaignRevB1Id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      // skipped -> claimed is allowed; claimed -> skipped is forbidden
      const skippedId = (
        await q1<{ id: string }>(
          `insert into character_reward_claims
             (character_id, campaign_id, campaign_revision_id, status, skipped_at, created_at, updated_at)
           values ($1, $2, $3, 'skipped', now(), now(), now()) returning id`,
          [character2Id, campaignBId, campaignRevB1Id],
        )
      ).id;
      await expect(
        q(
          "update character_reward_claims set status = 'claimed', claimed_at = now(), updated_at = now() where id = $1",
          [skippedId],
        ),
      ).resolves.toBeDefined();
      await expect(
        q(
          "update character_reward_claims set status = 'skipped', skipped_at = now(), updated_at = now() where id = $1",
          [skippedId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("keeps campaign revision children immutable and enforces reward/reference checks", async () => {
      await q(
        `insert into promo_codes (campaign_revision_id, code, code_normalized, created_at)
         values ($1, 'TEST-CODE', 'test-code', now())`,
        [campaignRevA1Id],
      );
      await expect(
        q("update promo_codes set code = 'CHANGED' where campaign_revision_id = $1", [
          campaignRevA1Id,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from promo_codes where campaign_revision_id = $1", [campaignRevA1Id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      // reward_type 'item' requires item_revision_id
      await expect(
        q(
          `insert into reward_items (campaign_revision_id, position, reward_type, created_at)
           values ($1, 0, 'item', now())`,
          [campaignRevA1Id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await q(
        `insert into reward_items (campaign_revision_id, position, reward_type, item_revision_id, created_at)
         values ($1, 0, 'item', $2, now())`,
        [campaignRevA1Id, itemRev1Id],
      );
      await expect(
        q("update reward_items set note = 'changed' where campaign_revision_id = $1", [
          campaignRevA1Id,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      await expect(
        q(
          `insert into reward_region_rules (campaign_revision_id, mode, country_code, created_at)
           values ($1, 'allow', 'USA', now())`,
          [campaignRevA1Id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await q(
        `insert into reward_region_rules (campaign_revision_id, mode, country_code, created_at)
         values ($1, 'allow', 'US', now())`,
        [campaignRevA1Id],
      );

      await expect(
        q(
          `insert into reward_campaign_revisions
             (campaign_id, revision_no, title, source_id, starts_at, ends_at, is_current, created_at)
           values ($1, 2, 'Bad dates', $2, now(), now() - interval '1 hour', false, now())`,
          [campaignAId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });
  });

  describe("character_choices: historical node/option revisions and composite FKs", () => {
    let choiceId: string;

    it("accepts a choice that pins historical (non-current) node and option revisions", async () => {
      const row = await q1<{ id: string }>(
        `insert into character_choices
           (playthrough_id, character_id, dialogue_node_id, dialogue_node_revision_id,
            dialogue_option_id, dialogue_option_revision_id, chosen_at, created_at)
         values ($1, $2, $3, $4, $5, $6, now(), now()) returning id`,
        [
          playthroughId,
          characterId,
          dialogueNode1Id,
          dialogueNodeRev1Id,
          dialogueOption1Id,
          dialogueOptionRev1Id,
        ],
      );
      choiceId = row.id;
      expect(choiceId).toBeTruthy();
    });

    it("rejects a second choice for the same node in the same playthrough", async () => {
      await expect(
        q(
          `insert into character_choices
             (playthrough_id, character_id, dialogue_node_id, dialogue_node_revision_id,
              dialogue_option_id, dialogue_option_revision_id, chosen_at, created_at)
           values ($1, $2, $3, $4, $5, $6, now(), now())`,
          [
            playthroughId,
            characterId,
            dialogueNode1Id,
            dialogueNodeRev2Id,
            dialogueOption1Id,
            dialogueOptionRev2Id,
          ],
        ),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);
    });

    it("rejects a node revision that belongs to a different node", async () => {
      await expect(
        q(
          `insert into character_choices
             (playthrough_id, character_id, dialogue_node_id, dialogue_node_revision_id,
              dialogue_option_id, dialogue_option_revision_id, chosen_at, created_at)
           values ($1, $2, $3, $4, $5, $6, now(), now())`,
          [
            playthroughBId,
            characterId,
            dialogueNode1Id,
            dialogueNode2Rev1Id,
            dialogueOption1Id,
            dialogueOptionRev1Id,
          ],
        ),
      ).rejects.toMatchObject(FK_VIOLATION);
    });

    it("rejects an option that belongs to a different node", async () => {
      await expect(
        q(
          `insert into character_choices
             (playthrough_id, character_id, dialogue_node_id, dialogue_node_revision_id,
              dialogue_option_id, dialogue_option_revision_id, chosen_at, created_at)
           values ($1, $2, $3, $4, $5, $6, now(), now())`,
          [
            playthroughBId,
            characterId,
            dialogueNode1Id,
            dialogueNodeRev1Id,
            dialogueOption2Id,
            dialogueOption2Rev1Id,
          ],
        ),
      ).rejects.toMatchObject(FK_VIOLATION);
    });

    it("rejects an option revision that belongs to a different option", async () => {
      await expect(
        q(
          `insert into character_choices
             (playthrough_id, character_id, dialogue_node_id, dialogue_node_revision_id,
              dialogue_option_id, dialogue_option_revision_id, chosen_at, created_at)
           values ($1, $2, $3, $4, $5, $6, now(), now())`,
          [
            playthroughBId,
            characterId,
            dialogueNode1Id,
            dialogueNodeRev1Id,
            dialogueOption1Id,
            dialogueOption2Rev1Id,
          ],
        ),
      ).rejects.toMatchObject(FK_VIOLATION);
    });

    it("rejects a playthrough that belongs to a different character", async () => {
      await expect(
        q(
          `insert into character_choices
             (playthrough_id, character_id, dialogue_node_id, dialogue_node_revision_id,
              dialogue_option_id, dialogue_option_revision_id, chosen_at, created_at)
           values ($1, $2, $3, $4, $5, $6, now(), now())`,
          [
            playthrough2Id,
            characterId,
            dialogueNode1Id,
            dialogueNodeRev1Id,
            dialogueOption1Id,
            dialogueOptionRev1Id,
          ],
        ),
      ).rejects.toMatchObject(FK_VIOLATION);
    });

    it("keeps the original node/option revision text after newer revisions exist", async () => {
      const stored = await q1<{
        node_rev: string;
        option_rev: string;
        node_text: string;
        option_text: string;
      }>(
        `select cc.dialogue_node_revision_id as node_rev,
                cc.dialogue_option_revision_id as option_rev,
                dnr.text as node_text,
                dor.text as option_text
           from character_choices cc
           join dialogue_node_revisions dnr on dnr.id = cc.dialogue_node_revision_id
           join dialogue_option_revisions dor on dor.id = cc.dialogue_option_revision_id
          where cc.id = $1`,
        [choiceId],
      );
      expect(stored.node_rev).toBe(dialogueNodeRev1Id);
      expect(stored.option_rev).toBe(dialogueOptionRev1Id);
      expect(stored.node_text).toBe("Hello old text");
      expect(stored.option_text).toBe("Old option text");
    });
  });

  describe("historical revision references and revision immutability", () => {
    let stepRewardId: string;
    let consequenceId: string;
    let consequenceRevId: string;

    beforeAll(async () => {
      stepRewardId = (
        await q1<{ id: string }>(
          "insert into step_rewards (step_id, reward_key, created_at) values ($1, 'reward-1', now()) returning id",
          [stepId],
        )
      ).id;
      consequenceId = (
        await q1<{ id: string }>(
          "insert into choice_consequences (option_id, consequence_key, created_at) values ($1, 'consequence-1', now()) returning id",
          [dialogueOption1Id],
        )
      ).id;
    });

    it("step_reward_revisions can point to a historical (non-current) item revision", async () => {
      await q(
        `insert into step_reward_revisions
           (step_reward_id, revision_no, source_id, created_at, item_revision_id, reward_type)
         values ($1, 1, $2, now(), $3, 'item')`,
        [stepRewardId, seedSourceId, itemRev1Id],
      );
      const stored = await q1<{ item_revision_id: string }>(
        "select item_revision_id from step_reward_revisions where step_reward_id = $1 and revision_no = 1",
        [stepRewardId],
      );
      expect(stored.item_revision_id).toBe(itemRev1Id);

      await expect(
        q(
          `insert into step_reward_revisions
             (step_reward_id, revision_no, source_id, created_at, reward_type, is_current)
           values ($1, 2, $2, now(), 'item', false)`,
          [stepRewardId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("choice_consequence_revisions can point to historical target revisions and allows at most one target", async () => {
      consequenceRevId = (
        await q1<{ id: string }>(
          `insert into choice_consequence_revisions
             (choice_consequence_id, revision_no, source_id, created_at, consequence_type,
              target_item_revision_id, description)
           values ($1, 1, $2, now(), 'item', $3, 'Gives the historical item revision') returning id`,
          [consequenceId, seedSourceId, itemRev1Id],
        )
      ).id;
      const stored = await q1<{ target_item_revision_id: string }>(
        "select target_item_revision_id from choice_consequence_revisions where id = $1",
        [consequenceRevId],
      );
      expect(stored.target_item_revision_id).toBe(itemRev1Id);

      await expect(
        q(
          `insert into choice_consequence_revisions
             (choice_consequence_id, revision_no, source_id, created_at, consequence_type,
              target_quest_revision_id, target_item_revision_id, description)
           values ($1, 2, $2, now(), 'item', $3, $4, 'Two targets')`,
          [consequenceId, seedSourceId, questRev1Id, itemRev1Id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("enforces all 28 consequence type/target pairs and preserves historical revision targets", async () => {
      const allowedTarget = {
        reward: "none",
        reputation: "none",
        quest_unlock: "quest",
        quest_block: "quest",
        dialogue_change: "none",
        item: "item",
        other: "none",
      } as const;
      const targets = {
        none: [null, null, null] as const,
        quest: [questRev1Id, null, null] as const,
        step: [null, stepRevId, null] as const,
        item: [null, null, itemRev1Id] as const,
      } as const;
      let revisionNo = 100;

      for (const [consequenceType, allowed] of Object.entries(allowedTarget) as Array<
        [keyof typeof allowedTarget, (typeof allowedTarget)[keyof typeof allowedTarget]]
      >) {
        for (const [targetKind, targetIds] of Object.entries(targets) as Array<
          [keyof typeof targets, (typeof targets)[keyof typeof targets]]
        >) {
          const insert = q(
            `insert into choice_consequence_revisions
               (choice_consequence_id, revision_no, source_id, created_at, consequence_type,
                target_quest_revision_id, target_step_revision_id, target_item_revision_id,
                description, is_current)
             values ($1, $2, $3, now(), $4::consequence_type, $5, $6, $7, 'Matrix test', false)
             returning id`,
            [consequenceId, revisionNo++, seedSourceId, consequenceType, ...targetIds],
          );
          if (targetKind === allowed) {
            await expect(insert).resolves.toHaveLength(1);
          } else {
            await expect(insert).rejects.toMatchObject({
              ...CHECK_VIOLATION,
              constraint: "choice_consequence_revisions_target_matrix_chk",
            });
          }
        }
      }
    });

    it("historical references remain unchanged after the item gets a newer revision", async () => {
      // itemRev2 already exists and is current; old references must still point to itemRev1.
      const stepReward = await q1<{ item_revision_id: string }>(
        "select item_revision_id from step_reward_revisions where step_reward_id = $1 and revision_no = 1",
        [stepRewardId],
      );
      const consequence = await q1<{ target_item_revision_id: string }>(
        "select target_item_revision_id from choice_consequence_revisions where id = $1",
        [consequenceRevId],
      );
      expect(stepReward.item_revision_id).toBe(itemRev1Id);
      expect(consequence.target_item_revision_id).toBe(itemRev1Id);
    });

    it("forbids UPDATE of revision content/provenance and DELETE of revision rows, but allows is_current toggle", async () => {
      await expect(
        q("update item_revisions set name = 'Changed' where id = $1", [itemRev1Id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update item_revisions set source_id = $1 where id = $2", [sourceAId, itemRev1Id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from item_revisions where id = $1", [itemRev1Id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      // Toggling is_current only is allowed (controlled transaction for a new revision).
      await q("update item_revisions set is_current = false where id = $1", [itemRev2Id]);
      await q("update item_revisions set is_current = true where id = $1", [itemRev1Id]);
      const current = await q1<{ is_current: boolean }>(
        "select is_current from item_revisions where id = $1",
        [itemRev1Id],
      );
      expect(current.is_current).toBe(true);
      await q("update item_revisions set is_current = false where id = $1", [itemRev1Id]);
      await q("update item_revisions set is_current = true where id = $1", [itemRev2Id]);
    });
  });

  describe("guide_versions immutability", () => {
    it("allows exactly one in_review -> published transition and keeps publication metadata immutable", async () => {
      const reviewVersion = (
        await q1<{ id: string }>(
          `insert into guide_versions
             (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 82, 'draft', '{"items":[]}'::jsonb, 'hash-82', now(), $2)
           returning id`,
          [guideId, seedSourceId],
        )
      ).id;
      await q("update guide_versions set status = 'in_review' where id = $1", [reviewVersion]);

      await q(
        "update guide_versions set status = 'published', published_at = now(), published_by = $1 where id = $2",
        [accountId, reviewVersion],
      );
      await expect(
        q(
          "update guide_versions set published_at = published_at + interval '1 minute' where id = $1",
          [reviewVersion],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update guide_versions set published_by = $1 where id = $2", [account2Id, reviewVersion]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from guide_versions where id = $1", [reviewVersion]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await q("update guide_versions set status = 'outdated' where id = $1", [reviewVersion]);

      await expect(
        q(
          `insert into guide_versions
             (guide_id, version_no, status, content_snapshot, content_hash, published_at, created_at, source_id)
           values ($1, 84, 'published', '{"items":[]}'::jsonb, 'hash-84', now(), now(), $2)`,
          [guideId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into guide_versions
             (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 85, 'in_review', '{"items":[]}'::jsonb, 'hash-85', now(), $2)`,
          [guideId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      const directPublish = (
        await q1<{ id: string }>(
          `insert into guide_versions
             (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 83, 'draft', '{"items":[]}'::jsonb, 'hash-83', now(), $2)
           returning id`,
          [guideId, seedSourceId],
        )
      ).id;
      await expect(
        q("update guide_versions set status = 'published', published_at = now() where id = $1", [
          directPublish,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    it("requires published_at for published versions and freezes published content", async () => {
      await expect(
        q(
          `insert into guide_versions (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 2, 'published', '{}'::jsonb, 'hash-2', now(), $2)`,
          [guideId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      const publishedId = (
        await q1<{ id: string }>(
          `insert into guide_versions
             (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 2, 'draft', '{"items":[]}'::jsonb, 'hash-2', now(), $2) returning id`,
          [guideId, seedSourceId],
        )
      ).id;
      await q("update guide_versions set status = 'in_review' where id = $1", [publishedId]);
      await q(
        "update guide_versions set status = 'published', published_at = now() where id = $1",
        [publishedId],
      );

      await expect(
        q(
          "update guide_versions set content_snapshot = '{\"changed\":true}'::jsonb where id = $1",
          [publishedId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update guide_versions set content_hash = 'changed' where id = $1", [publishedId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from guide_versions where id = $1", [publishedId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      // Allowed status change for a published version.
      await expect(
        q("update guide_versions set status = 'needs_review' where id = $1", [publishedId]),
      ).resolves.toBeDefined();
    });

    it("freezes draft content and provenance, requires source_id, and rejects published -> draft", async () => {
      await expect(
        q(
          `insert into guide_versions (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 80, 'draft', '{}'::jsonb, 'hash-80', now(), null)`,
          [guideId],
        ),
      ).rejects.toMatchObject(NOT_NULL_VIOLATION);

      await expect(
        q("update guide_versions set content_snapshot = '{\"x\":1}'::jsonb where id = $1", [
          guideVersionId,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update guide_versions set content_hash = 'changed' where id = $1", [guideVersionId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update guide_versions set source_id = $1 where id = $2", [sourceAId, guideVersionId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          "update guide_versions set change_event_id = '00000000-0000-7000-8000-000000000099' where id = $1",
          [guideVersionId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update guide_versions set created_by = $1 where id = $2", [accountId, guideVersionId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update guide_versions set published_at = now() where id = $1", [guideVersionId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      const publishedId = (
        await q1<{ id: string }>(
          `insert into guide_versions
             (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 81, 'draft', '{"items":[]}'::jsonb, 'hash-81', now(), $2) returning id`,
          [guideId, seedSourceId],
        )
      ).id;
      await q("update guide_versions set status = 'in_review' where id = $1", [publishedId]);
      await q(
        "update guide_versions set status = 'published', published_at = now() where id = $1",
        [publishedId],
      );
      await expect(
        q("update guide_versions set status = 'draft' where id = $1", [publishedId]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("update guide_versions set status = 'outdated' where id = $1", [publishedId]),
      ).resolves.toBeDefined();
    });
  });
  describe("job_runs and monitor_jobs (T-108)", () => {
    it("applies defaults, enforces enum values and NOT NULL columns", async () => {
      const run = await q1<{
        id: string;
        status: string;
        stats: unknown;
        queue_job_id: string | null;
      }>(
        `insert into job_runs (job_type, started_at, created_at)
         values ('other', now(), now())
         returning id, status, stats, queue_job_id`,
      );
      expect(run.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(run.status).toBe("running");
      expect(run.stats).toEqual({});
      expect(run.queue_job_id).toBeNull();

      await expect(
        q(
          "insert into job_runs (job_type, started_at, created_at) values ('unknown_type', now(), now())",
        ),
      ).rejects.toMatchObject({ code: "22P02" });
      await expect(
        q("update job_runs set status = 'invalid_status' where id = $1", [run.id]),
      ).rejects.toMatchObject({ code: "22P02" });
      await expect(
        q("insert into job_runs (job_type, created_at) values ('other', now())"),
      ).rejects.toMatchObject(NOT_NULL_VIOLATION);
      await expect(
        q("insert into job_runs (job_type, started_at) values ('other', now())"),
      ).rejects.toMatchObject(NOT_NULL_VIOLATION);
      await expect(
        q("update job_runs set status = 'ok', finished_at = now(), error = null where id = $1", [
          run.id,
        ]),
      ).resolves.toBeDefined();
    });

    it("enforces monitor_jobs uniqueness and ON DELETE behaviour for both directions", async () => {
      const source = await q1<{ id: string }>(
        `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
         values ('job_runs_test_source', 'Job runs test', 'https://example.invalid/source', 'other', 3, now(), now())
         returning id`,
      );

      const monitor = await q1<{ id: string }>(
        `insert into monitor_jobs (source_id, schedule_cron, created_at, updated_at)
         values ($1, '*/15 * * * *', now(), now())
         returning id`,
        [source.id],
      );
      await expect(
        q(
          `insert into monitor_jobs (source_id, schedule_cron, created_at, updated_at)
           values ($1, '*/15 * * * *', now(), now())`,
          [source.id],
        ),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);

      const run = await q1<{ id: string }>(
        `insert into job_runs (job_type, monitor_job_id, queue_job_id, started_at, created_at)
         values ('source_monitor', $1, 'queue-job-1', now(), now())
         returning id`,
        [monitor.id],
      );
      await q("update monitor_jobs set last_run_id = $1, last_run_at = now() where id = $2", [
        run.id,
        monitor.id,
      ]);

      // Deleting the job run nulls monitor_jobs.last_run_id (ON DELETE SET NULL).
      await q("delete from job_runs where id = $1", [run.id]);
      const monitorAfterRunDelete = await q1<{ last_run_id: string | null }>(
        "select last_run_id from monitor_jobs where id = $1",
        [monitor.id],
      );
      expect(monitorAfterRunDelete.last_run_id).toBeNull();

      // Deleting the monitor job nulls job_runs.monitor_job_id (ON DELETE SET NULL).
      const run2 = await q1<{ id: string }>(
        `insert into job_runs (job_type, monitor_job_id, started_at, created_at)
         values ('source_monitor', $1, now(), now())
         returning id`,
        [monitor.id],
      );
      await q("delete from monitor_jobs where id = $1", [monitor.id]);
      const runAfterMonitorDelete = await q1<{ monitor_job_id: string | null }>(
        "select monitor_job_id from job_runs where id = $1",
        [run2.id],
      );
      expect(runAfterMonitorDelete.monitor_job_id).toBeNull();

      // Deleting the source is blocked by the 0019 no-delete trigger, so the
      // ON DELETE CASCADE FK from monitor_jobs is verified with the trigger
      // temporarily disabled for this test statement only.
      const monitor2 = await q1<{ id: string }>(
        `insert into monitor_jobs (source_id, schedule_cron, created_at, updated_at)
         values ($1, '0 * * * *', now(), now())
         returning id`,
        [source.id],
      );
      await expect(q("delete from sources where id = $1", [source.id])).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
      await q('ALTER TABLE sources DISABLE TRIGGER "sources_no_delete_trg"');
      try {
        await q("delete from sources where id = $1", [source.id]);
      } finally {
        await q('ALTER TABLE sources ENABLE TRIGGER "sources_no_delete_trg"');
      }
      const remaining = await q<{ id: string }>("select id from monitor_jobs where id = $1", [
        monitor2.id,
      ]);
      expect(remaining).toHaveLength(0);
    });

    it("has the required indexes and enum labels from DATA_MODEL.md", async () => {
      const indexes = await q<{ indexname: string; indexdef: string }>(
        `select indexname, indexdef from pg_indexes
         where schemaname = 'public' and tablename = 'job_runs'
         order by indexname`,
      );
      const names = indexes.map((row) => row.indexname);
      expect(names).toContain("job_runs_job_type_started_at_idx");
      expect(names).toContain("job_runs_monitor_job_id_started_at_idx");
      expect(names).toContain("job_runs_status_idx");
      expect(names).toContain("job_runs_started_at_id_idx");
      const byName = new Map(indexes.map((row) => [row.indexname, row.indexdef]));
      expect(byName.get("job_runs_job_type_started_at_idx")).toMatch(/started_at.*DESC/);
      expect(byName.get("job_runs_monitor_job_id_started_at_idx")).toMatch(/started_at.*DESC/);
      expect(byName.get("job_runs_started_at_id_idx")).toMatch(/started_at.*DESC.*id.*DESC/);

      const enumLabels = await q<{ typname: string; labels: string[] }>(
        `select t.typname, array_agg(e.enumlabel::text order by e.enumsortorder) as labels
         from pg_type t
         join pg_enum e on e.enumtypid = t.oid
         join pg_namespace n on n.oid = t.typnamespace
         where n.nspname = 'public' and t.typname in ('job_type', 'job_run_status')
         group by t.typname
         order by t.typname`,
      );
      expect(enumLabels).toEqual([
        {
          typname: "job_run_status",
          labels: ["running", "ok", "error", "skipped"],
        },
        {
          typname: "job_type",
          labels: [
            "source_monitor",
            "change_detect",
            "impact_analyze",
            "backup",
            "export",
            "link_check",
            "promo_expiry",
            "item_import",
            "other",
          ],
        },
      ]);
    });
  });

  describe("T-608 reward_items bidirectional CHECK and append-only campaign children", () => {
    it("requires item_revision_id exactly for reward_type item and keeps revocations/rules immutable", async () => {
      await expect(
        q(
          `insert into reward_items
             (campaign_revision_id, position, reward_type, item_revision_id, created_at)
           values ($1, 0, 'item', $2, now())`,
          [campaignRevB1Id, itemRev1Id],
        ),
      ).resolves.toBeDefined();
      await expect(
        q(
          `insert into reward_items (campaign_revision_id, position, reward_type, created_at)
           values ($1, 0, 'item', now())`,
          [campaignRevB1Id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      const nonItemTypes = ["currency", "reputation", "experience", "cosmetic", "access", "other"];
      for (const [index, rewardType] of nonItemTypes.entries()) {
        await expect(
          q(
            `insert into reward_items
               (campaign_revision_id, position, reward_type, item_revision_id, created_at)
             values ($1, $2, $3, $4, now())`,
            [campaignRevB1Id, index + 1, rewardType, itemRev1Id],
          ),
        ).rejects.toMatchObject(CHECK_VIOLATION);
        await expect(
          q(
            `insert into reward_items
               (campaign_revision_id, position, reward_type, item_revision_id, created_at)
             values ($1, $2, $3, null, now())`,
            [campaignRevB1Id, index + 1, rewardType],
          ),
        ).resolves.toBeDefined();
      }

      await expect(
        q(
          `insert into reward_items (campaign_revision_id, position, reward_type, created_at)
           values ($1, -1, 'other', now())`,
          [campaignRevB1Id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      const revocation = await q1<{ id: string }>(
        `insert into reward_campaign_revocations (campaign_id, revoked_at, reason, created_at)
         values ($1, now(), 'T-608 revocation fixture', now()) returning id`,
        [campaignBId],
      );
      await expect(
        q("update reward_campaign_revocations set reason = 'changed' where id = $1", [
          revocation.id,
        ]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from reward_campaign_revocations where id = $1", [revocation.id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      const rule = await q1<{ id: string }>(
        `insert into reward_rules (campaign_revision_id, rule_type, created_at)
         values ($1, 'once_per_account', now()) returning id`,
        [campaignRevB1Id],
      );
      await expect(
        q("update reward_rules set description = 'changed' where id = $1", [rule.id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(q("delete from reward_rules where id = $1", [rule.id])).rejects.toMatchObject(
        CHECK_VIOLATION,
      );

      const regionRule = await q1<{ id: string }>(
        `insert into reward_region_rules (campaign_revision_id, mode, country_code, created_at)
         values ($1, 'deny', 'DE', now()) returning id`,
        [campaignRevB1Id],
      );
      await expect(
        q("update reward_region_rules set country_code = 'FR' where id = $1", [regionRule.id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from reward_region_rules where id = $1", [regionRule.id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });
  });

  describe("all 13 revision tables enforce append-only, provenance and revision_no", () => {
    it("rejects content/source_id UPDATE, DELETE and revision_no < 1 on every revision table", async () => {
      const factionId = (
        await q1<{ id: string }>(
          `insert into factions (code, sort_order, created_at, updated_at)
           values ('t801-faction', 0, now(), now()) returning id`,
        )
      ).id;
      const secondQuestId = (
        await q1<{ id: string }>(
          `insert into quests (slug, quest_type, created_at, updated_at)
           values ('test-quest-2', 'side', now(), now()) returning id`,
        )
      ).id;
      const questEdgeId = (
        await q1<{ id: string }>(
          `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
           values ($1, $2, 'prerequisite', now()) returning id`,
          [questId, secondQuestId],
        )
      ).id;
      const stepConditionId = (
        await q1<{ id: string }>(
          `insert into step_conditions (step_id, condition_key, created_at)
           values ($1, 'condition-1', now()) returning id`,
          [stepId],
        )
      ).id;
      const stepRewardId = (
        await q1<{ id: string }>(
          `insert into step_rewards (step_id, reward_key, created_at)
           values ($1, 'reward-2', now()) returning id`,
          [stepId],
        )
      ).id;
      const consequenceId = (
        await q1<{ id: string }>(
          `insert into choice_consequences (option_id, consequence_key, created_at)
           values ($1, 'consequence-2', now()) returning id`,
          [dialogueOption1Id],
        )
      ).id;

      const cases: Array<{
        table: string;
        insert: (revisionNo: number) => Promise<string>;
        updateContent: (id: string) => Promise<unknown>;
      }> = [
        {
          table: "faction_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into faction_revisions
                   (faction_id, revision_no, source_id, created_at, name, is_current)
                 values ($1, $2, $3, now(), 'Faction Rev', false) returning id`,
                [factionId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update faction_revisions set name = 'Changed' where id = $1", [id]),
        },
        {
          table: "item_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into item_revisions
                   (item_id, revision_no, source_id, created_at, name, is_current)
                 values ($1, $2, $3, now(), 'Item Rev', false) returning id`,
                [itemId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update item_revisions set name = 'Changed' where id = $1", [id]),
        },
        {
          table: "quest_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into quest_revisions
                   (quest_id, revision_no, source_id, created_at, title, is_current)
                 values ($1, $2, $3, now(), 'Quest Rev', false) returning id`,
                [questId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update quest_revisions set title = 'Changed' where id = $1", [id]),
        },
        {
          table: "quest_step_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into quest_step_revisions
                   (quest_step_id, revision_no, source_id, created_at, title, description, step_type, is_current)
                 values ($1, $2, $3, now(), 'Step Rev', 'Description', 'talk', false) returning id`,
                [stepId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update quest_step_revisions set title = 'Changed' where id = $1", [id]),
        },
        {
          table: "quest_edge_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into quest_edge_revisions
                   (quest_edge_id, revision_no, source_id, created_at, condition, is_current)
                 values ($1, $2, $3, now(), null, false) returning id`,
                [questEdgeId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q(
              `update quest_edge_revisions set condition = '{"changed":true}'::jsonb where id = $1`,
              [id],
            ),
        },
        {
          table: "step_condition_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into step_condition_revisions
                   (step_condition_id, revision_no, source_id, created_at, condition_type, is_current)
                 values ($1, $2, $3, now(), 'other', false) returning id`,
                [stepConditionId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update step_condition_revisions set description = 'Changed' where id = $1", [id]),
        },
        {
          table: "step_reward_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into step_reward_revisions
                   (step_reward_id, revision_no, source_id, created_at, reward_type, is_current)
                 values ($1, $2, $3, now(), 'currency', false) returning id`,
                [stepRewardId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update step_reward_revisions set amount = 99 where id = $1", [id]),
        },
        {
          table: "dialogue_node_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into dialogue_node_revisions
                   (node_id, revision_no, source_id, created_at, speaker, text, position, is_current)
                 values ($1, $2, $3, now(), 'npc', 'Node text', 0, false) returning id`,
                [dialogueNode1Id, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update dialogue_node_revisions set text = 'Changed' where id = $1", [id]),
        },
        {
          table: "dialogue_option_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into dialogue_option_revisions
                   (option_id, revision_no, source_id, created_at, text, position, is_current)
                 values ($1, $2, $3, now(), 'Option text', 0, false) returning id`,
                [dialogueOption1Id, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update dialogue_option_revisions set text = 'Changed' where id = $1", [id]),
        },
        {
          table: "choice_consequence_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into choice_consequence_revisions
                   (choice_consequence_id, revision_no, source_id, created_at, consequence_type,
                    description, is_current)
                 values ($1, $2, $3, now(), 'other', 'Consequence', false) returning id`,
                [consequenceId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update choice_consequence_revisions set description = 'Changed' where id = $1", [
              id,
            ]),
        },
        {
          table: "map_marker_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into map_marker_revisions
                   (marker_id, revision_no, source_id, created_at, marker_type, title, x_norm, y_norm, is_current)
                 values ($1, $2, $3, now(), 'stash', 'Marker Rev', 0.5, 0.5, false) returning id`,
                [mapMarkerId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update map_marker_revisions set title = 'Changed' where id = $1", [id]),
        },
        {
          table: "collectible_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into collectible_revisions
                   (collectible_id, revision_no, source_id, created_at, title, is_current)
                 values ($1, $2, $3, now(), 'Collectible Rev', false) returning id`,
                [collectibleId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update collectible_revisions set title = 'Changed' where id = $1", [id]),
        },
        {
          table: "reward_campaign_revisions",
          insert: async (revisionNo) =>
            (
              await q1<{ id: string }>(
                `insert into reward_campaign_revisions
                   (campaign_id, revision_no, title, source_id, created_at, is_current)
                 values ($1, $2, 'Campaign Rev', $3, now(), false) returning id`,
                [campaignAId, revisionNo, seedSourceId],
              )
            ).id,
          updateContent: (id) =>
            q("update reward_campaign_revisions set title = 'Changed' where id = $1", [id]),
        },
      ];

      expect(cases).toHaveLength(13);
      for (const testCase of cases) {
        const id = await testCase.insert(50);
        await expect(
          testCase.updateContent(id),
          `${testCase.table} content UPDATE`,
        ).rejects.toMatchObject(CHECK_VIOLATION);
        await expect(
          q(`update ${testCase.table} set source_id = $1 where id = $2`, [sourceAId, id]),
          `${testCase.table} source_id UPDATE`,
        ).rejects.toMatchObject(CHECK_VIOLATION);
        await expect(
          q(`delete from ${testCase.table} where id = $1`, [id]),
          `${testCase.table} DELETE`,
        ).rejects.toMatchObject(CHECK_VIOLATION);
        await expect(testCase.insert(0), `${testCase.table} revision_no 0`).rejects.toMatchObject(
          CHECK_VIOLATION,
        );
      }
    });

    it("requires provenance, timestamps, RESTRICT source FKs and a partial current index on all 13 revision tables", async () => {
      const revisionTables = [
        "faction_revisions",
        "item_revisions",
        "quest_revisions",
        "quest_step_revisions",
        "quest_edge_revisions",
        "step_condition_revisions",
        "step_reward_revisions",
        "dialogue_node_revisions",
        "dialogue_option_revisions",
        "choice_consequence_revisions",
        "map_marker_revisions",
        "collectible_revisions",
        "reward_campaign_revisions",
      ];
      const requiredColumns = ["source_id", "created_at", "revision_no", "is_current"];
      const columns = await q<{
        table_name: string;
        column_name: string;
        is_nullable: string;
      }>(
        `select table_name, column_name, is_nullable
             from information_schema.columns
            where table_schema = 'public'
              and table_name = any($1::text[])
              and column_name = any($2::text[])`,
        [revisionTables, requiredColumns],
      );
      const nullability = new Map(
        columns.map((column) => [`${column.table_name}:${column.column_name}`, column.is_nullable]),
      );
      for (const table of revisionTables) {
        for (const column of requiredColumns) {
          expect(nullability.get(`${table}:${column}`), `${table}.${column} must be NOT NULL`).toBe(
            "NO",
          );
        }
      }

      const sourceForeignKeys = await q<{
        table_name: string;
        on_delete: string;
      }>(
        `select rel.relname as table_name, con.confdeltype::text as on_delete
             from pg_constraint con
             join pg_class rel on rel.oid = con.conrelid
             join pg_class referenced on referenced.oid = con.confrelid
             join pg_namespace n on n.oid = rel.relnamespace
            where n.nspname = 'public'
              and con.contype = 'f'
              and referenced.relname = 'sources'
              and rel.relname = any($1::text[])
            order by rel.relname`,
        [revisionTables],
      );
      // PostgreSQL uses confdeltype 'r' for ON DELETE RESTRICT.
      expect(
        [...sourceForeignKeys].sort((left, right) =>
          left.table_name.localeCompare(right.table_name),
        ),
      ).toEqual(
        revisionTables
          .map((table_name) => ({ table_name, on_delete: "r" }))
          .sort((left, right) => left.table_name.localeCompare(right.table_name)),
      );

      const currentIndexes = await q<{
        table_name: string;
        index_name: string;
        predicate: string | null;
        index_definition: string;
      }>(
        `select tab.relname as table_name,
                  idx.relname as index_name,
                  pg_get_expr(ind.indpred, ind.indrelid) as predicate,
                  pg_get_indexdef(ind.indexrelid) as index_definition
             from pg_index ind
             join pg_class tab on tab.oid = ind.indrelid
             join pg_class idx on idx.oid = ind.indexrelid
             join pg_namespace n on n.oid = tab.relnamespace
            where n.nspname = 'public'
              and tab.relname = any($1::text[])
              and ind.indisunique
              and ind.indpred is not null
            order by tab.relname, idx.relname`,
        [revisionTables],
      );
      for (const table of revisionTables) {
        const matches = currentIndexes.filter(
          (index) =>
            index.table_name === table &&
            index.predicate !== null &&
            /is_current/i.test(index.predicate) &&
            /true/i.test(index.predicate),
        );
        expect(
          matches,
          `${table} must have one partial unique current-revision index`,
        ).toHaveLength(1);
        expect(matches[0]?.index_definition).toMatch(/^CREATE UNIQUE INDEX/i);
        expect(matches[0]?.index_definition).toMatch(/WHERE.*is_current.*true/i);
      }
    });
  });

  describe("claim_history append-only", () => {
    it("rejects UPDATE and DELETE of claim history rows", async () => {
      const claim = await q1<{ id: string }>(
        `insert into claims (claim_key, value, confidence, quest_revision_id, created_at, updated_at)
         values ('t801.claim_history', '{"fixture":true}'::jsonb, 'unconfirmed', $1, now(), now())
         returning id`,
        [questRev1Id],
      );
      const history = await q1<{ id: string }>(
        `insert into claim_history
           (claim_id, old_value, new_value, old_confidence, new_confidence, reason, created_at)
         values ($1, '{"needsReview":false}'::jsonb, '{"needsReview":true}'::jsonb,
                 'unconfirmed', 'unconfirmed', 'T-801 fixture', now())
         returning id`,
        [claim.id],
      );
      await expect(
        q("update claim_history set reason = 'changed' where id = $1", [history.id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q("delete from claim_history where id = $1", [history.id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });
  });

  describe("CHECK constraints on accounts, sources, content, maps, guides and progress", () => {
    it("enforces accounts.region_code and sources.tier CHECK constraints", async () => {
      await expect(
        q(
          `insert into accounts (email, password_hash, display_name, region_code, created_at, updated_at)
           values ('bad-region-1@example.invalid', 'hash', 'Bad', 'us', now(), now())`,
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into accounts (email, password_hash, display_name, region_code, created_at, updated_at)
           values ('bad-region-2@example.invalid', 'hash', 'Bad', 'USA', now(), now())`,
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into accounts (email, password_hash, display_name, region_code, created_at, updated_at)
           values ('good-region@example.invalid', 'hash', 'Good', 'US', now(), now())`,
        ),
      ).resolves.toBeDefined();

      await expect(
        q(
          `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
           values ('t801_tier5', 'Bad tier', 'https://example.invalid/x', 'other', 5, now(), now())`,
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
           values ('t801_tier_neg', 'Bad tier', 'https://example.invalid/x', 'other', -1, now(), now())`,
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      for (const tier of [0, 4]) {
        await expect(
          q(
            `insert into sources (code, title, url, source_type, tier, created_at, updated_at)
             values ($1, 'Good tier', 'https://example.invalid/x', 'other', $2, now(), now())`,
            [`t801_tier_${tier}`, tier],
          ),
        ).resolves.toBeDefined();
      }
    });

    it("enforces position, geometry, location and count CHECK constraints", async () => {
      await expect(
        q(
          `insert into quest_steps (quest_id, step_key, position, created_at, updated_at)
           values ($1, 'neg-step', -1, now(), now())`,
          [questId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
           values ($1, $1, 'prerequisite', now())`,
          [questId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into dialogue_node_revisions
             (node_id, revision_no, source_id, created_at, speaker, text, position)
           values ($1, 70, $2, now(), 'npc', 'Bad position', -1)`,
          [dialogueNode2Id, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into dialogue_option_revisions
             (option_id, revision_no, source_id, created_at, text, position)
           values ($1, 70, $2, now(), 'Bad position', -1)`,
          [dialogueOption2Id, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into map_sources
             (title, license_name, attribution_text, coordinate_system, created_at, updated_at)
           values ('No location', 'License', 'Attribution', '{}'::jsonb, now(), now())`,
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into map_marker_revisions
             (marker_id, revision_no, source_id, created_at, marker_type, title, x_norm, y_norm)
           values ($1, 70, $2, now(), 'stash', 'Bad x', 1.5, 0.5)`,
          [mapMarkerId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into map_marker_revisions
             (marker_id, revision_no, source_id, created_at, marker_type, title, x_norm, y_norm)
           values ($1, 71, $2, now(), 'stash', 'Bad y', 0.5, -0.1)`,
          [mapMarkerId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into collectible_revisions
             (collectible_id, revision_no, source_id, created_at, title, total_expected)
           values ($1, 70, $2, now(), 'Bad count', -1)`,
          [collectibleId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into guide_versions
             (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
           values ($1, 0, 'draft', '{}'::jsonb, 'hash-0', now(), $2)`,
          [guideId, seedSourceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into guide_version_items (guide_version_id, position, item_type, note)
           values ($1, -1, 'note', 'bad position')`,
          [guideVersionId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      const checklistId = await createChecklist();
      await expect(
        q(
          `insert into checklist_items (checklist_id, item_type, quest_id, position)
           values ($1, 'quest', $2, -1)`,
          [checklistId, questId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      await expect(
        q(
          `insert into character_collectibles (character_id, collectible_id, collected_count)
           values ($1, $2, -1)`,
          [characterId, collectibleId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });
  });

  describe("character progress isolation and uniqueness", () => {
    it("enforces active playthrough, current faction and per-character claim uniqueness, and cascades character progress", async () => {
      await expect(
        q(
          `insert into playthroughs (character_id, title, started_at, is_active)
           values ($1, 'Second active', now(), true)`,
          [characterId],
        ),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);

      const faction1 = (
        await q1<{ id: string }>(
          `insert into factions (code, sort_order, created_at, updated_at)
           values ('t801-progress-faction-1', 0, now(), now()) returning id`,
        )
      ).id;
      const faction2 = (
        await q1<{ id: string }>(
          `insert into factions (code, sort_order, created_at, updated_at)
           values ('t801-progress-faction-2', 1, now(), now()) returning id`,
        )
      ).id;
      await expect(
        q(
          `insert into character_factions (character_id, faction_id, selected_at, is_current)
           values ($1, $2, now(), true)`,
          [characterId, faction1],
        ),
      ).resolves.toBeDefined();
      await expect(
        q(
          `insert into character_factions (character_id, faction_id, selected_at, is_current)
           values ($1, $2, now(), true)`,
          [characterId, faction2],
        ),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);
      await expect(
        q(
          `insert into character_factions (character_id, faction_id, selected_at, is_current)
           values ($1, $2, now(), false)`,
          [characterId, faction2],
        ),
      ).resolves.toBeDefined();

      const character3Id = (
        await q1<{ id: string }>(
          `insert into characters (account_id, name, side, created_at, updated_at)
           values ($1, 'Char Three', 'stalker', now(), now()) returning id`,
          [accountId],
        )
      ).id;
      await expect(
        q(
          `insert into character_reward_claims
             (character_id, campaign_id, campaign_revision_id, status, claimed_at, created_at, updated_at)
           values ($1, $2, $3, 'claimed', now(), now(), now())`,
          [character3Id, campaignAId, campaignRevA1Id],
        ),
      ).resolves.toBeDefined();
      await expect(
        q(
          `insert into character_reward_claims
             (character_id, campaign_id, campaign_revision_id, status, claimed_at, created_at, updated_at)
           values ($1, $2, $3, 'claimed', now(), now(), now())`,
          [character3Id, campaignAId, campaignRevA1Id],
        ),
      ).rejects.toMatchObject(UNIQUE_VIOLATION);

      // Deleting a character removes only that character's progress rows.
      const tempCharacterId = (
        await q1<{ id: string }>(
          `insert into characters (account_id, name, side, created_at, updated_at)
           values ($1, 'Temp Char', 'bandit', now(), now()) returning id`,
          [accountId],
        )
      ).id;
      const tempPlaythroughId = (
        await q1<{ id: string }>(
          `insert into playthroughs (character_id, title, started_at, is_active)
           values ($1, 'Temp Playthrough', now(), true) returning id`,
          [tempCharacterId],
        )
      ).id;
      const tempChecklistId = (
        await q1<{ id: string }>(
          `insert into checklists (character_id, scope, created_at)
           values ($1, 'full', now()) returning id`,
          [tempCharacterId],
        )
      ).id;
      await q(
        `insert into checklist_items (checklist_id, item_type, quest_id, position)
         values ($1, 'quest', $2, 0)`,
        [tempChecklistId, questId],
      );
      await q(
        `insert into character_collectibles (character_id, collectible_id, collected_count)
         values ($1, $2, 1)`,
        [tempCharacterId, collectibleId],
      );
      await q(
        `insert into character_factions (character_id, faction_id, selected_at, is_current)
         values ($1, $2, now(), true)`,
        [tempCharacterId, faction1],
      );
      await q("delete from characters where id = $1", [tempCharacterId]);
      expect(
        await q("select id from playthroughs where character_id = $1", [tempCharacterId]),
      ).toHaveLength(0);
      expect(
        await q("select id from checklists where character_id = $1", [tempCharacterId]),
      ).toHaveLength(0);
      expect(
        await q("select id from checklist_items where checklist_id = $1", [tempChecklistId]),
      ).toHaveLength(0);
      expect(
        await q("select id from character_collectibles where character_id = $1", [tempCharacterId]),
      ).toHaveLength(0);
      expect(
        await q("select id from character_factions where character_id = $1", [tempCharacterId]),
      ).toHaveLength(0);
      expect(
        await q("select id from playthroughs where id = $1", [tempPlaythroughId]),
      ).toHaveLength(0);
      // Referenced game entities remain.
      expect(await q("select id from quests where id = $1", [questId])).toHaveLength(1);
      expect(await q("select id from collectibles where id = $1", [collectibleId])).toHaveLength(1);
      expect(await q("select id from factions where id = $1", [faction1])).toHaveLength(1);
    });
    it("T-302 blocks active prerequisite/unlocks cycles on INSERT and UPDATE", async () => {
      const questA = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-cycle-a', 'main', 'any', now(), now()) returning id`,
      );
      const questB = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-cycle-b', 'main', 'any', now(), now()) returning id`,
      );
      const questC = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-cycle-c', 'main', 'any', now(), now()) returning id`,
      );

      await q(
        `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
       values ($1, $2, 'prerequisite', now()), ($2, $3, 'unlocks', now())`,
        [questA.id, questB.id, questC.id],
      );
      await expect(
        q(
          `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
         values ($1, $2, 'prerequisite', now())`,
          [questC.id, questA.id],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);

      // Non-dependency relations are intentionally excluded from cycle detection.
      await expect(
        q(
          `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
         values ($1, $2, 'excludes', now()), ($1, $2, 'alternative', now())`,
          [questC.id, questA.id],
        ),
      ).resolves.toBeDefined();

      const updateA = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-update-a', 'side', 'any', now(), now()) returning id`,
      );
      const updateB = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-update-b', 'side', 'any', now(), now()) returning id`,
      );
      const updateC = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-update-c', 'side', 'any', now(), now()) returning id`,
      );
      const edgeToUpdate = await q1<{ id: string }>(
        `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
       values ($1, $2, 'prerequisite', now()) returning id`,
        [updateA.id, updateB.id],
      );
      await q(
        `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
       values ($1, $2, 'unlocks', now())`,
        [updateB.id, updateC.id],
      );
      await expect(
        q("update quest_edges set from_quest_id = $1 where id = $2", [updateC.id, edgeToUpdate.id]),
      ).rejects.toMatchObject(CHECK_VIOLATION);
      const unchanged = await q1<{ from_quest_id: string }>(
        "select from_quest_id from quest_edges where id = $1",
        [edgeToUpdate.id],
      );
      expect(unchanged.from_quest_id).toBe(updateA.id);

      const archiveA = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-archive-a', 'side', 'any', now(), now()) returning id`,
      );
      const archiveB = await q1<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, created_at, updated_at)
       values ('t302-archive-b', 'side', 'any', now(), now()) returning id`,
      );
      const archivedEdge = await q1<{ id: string }>(
        `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
       values ($1, $2, 'prerequisite', now()) returning id`,
        [archiveA.id, archiveB.id],
      );
      await q("update quest_edges set archived_at = now() where id = $1", [archivedEdge.id]);
      await expect(
        q(
          `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
         values ($1, $2, 'unlocks', now())`,
          [archiveB.id, archiveA.id],
        ),
      ).resolves.toBeDefined();
      const edgeCount = await q<{ count: string }>(
        "select count(*)::text as count from quest_edges",
      );
      expect(Number(edgeCount[0]?.count ?? 0)).toBeGreaterThanOrEqual(7);
    });
  });
});
