import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  createGuide,
  createGuideDraftVersion,
  createQuest,
  createQuestRevision,
  getGuideVersionSnapshot,
  listGuideVersions,
  listGuides,
  parseGuideCreateInput,
  parseGuideDraftVersionInput,
  publishGuideVersion,
  submitGuideVersionForReview,
  verifyGuideVersionHash,
  type GuideVersionItemInput,
} from "../../src/index.ts";
import { hashGuideContentSnapshot } from "../../src/guides/snapshot.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;
let sourceId: string;

function noteItem(note: string): GuideVersionItemInput {
  return {
    itemType: "note",
    questRevisionId: null,
    questStepRevisionId: null,
    dialogueOptionRevisionId: null,
    mapMarkerRevisionId: null,
    collectibleRevisionId: null,
    rewardCampaignRevisionId: null,
    note,
  };
}

beforeAll(async () => {
  client = await createTestClient();
  await resetTestDatabase(client);
  await applyMigrations(client);
  const seed = await client.pool.query<{ id: string }>(
    "select id from sources where code = 'manual_owner_observation' and is_active = true",
  );
  if (!seed.rows[0]) throw new Error("manual_owner_observation source missing");
  sourceId = seed.rows[0].id;
});

afterAll(async () => {
  await closeDbClient(client);
});

describe("T-304 immutable guide version services on PostgreSQL 18", () => {
  it("creates a hashed draft, routes it through review, and keeps old snapshots stable", async () => {
    const guideInput = parseGuideCreateInput({
      slug: "t304-immutable-guide",
      title: "Тестовый неизменяемый гайд",
      guideType: "walkthrough",
      factionId: null,
      sideScope: "any",
    });
    expect(guideInput.success).toBe(true);
    if (!guideInput.success) return;

    const guide = await createGuide(client, guideInput.data);
    expect(guide.ok).toBe(true);
    if (!guide.ok) return;

    const quest = await createQuest(client, {
      slug: "t304-snapshot-quest",
      questType: "main",
      sideScope: "any",
      factionId: null,
      title: "Квест в snapshot",
      summary: "Первоначальный текст квеста.",
      levelHint: null,
      sourceId,
      changeSummary: "T-304 snapshot fixture",
    });
    expect(quest.ok).toBe(true);
    if (!quest.ok) return;

    // The deferred database guard must reject a JSON snapshot whose revision ID
    // disagrees with the immutable guide_version_items FK even when SQL bypasses
    // the application service.
    const mismatchedSnapshotConnection = await client.pool.connect();
    try {
      await mismatchedSnapshotConnection.query("begin");
      const directVersion = await mismatchedSnapshotConnection.query<{ id: string }>(
        `insert into guide_versions
           (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
         values ($1, 90, 'draft',
           '{"items":[{"position":0,"itemType":"quest","revisionId":"00000000-0000-7000-8000-0000000000ff"}]}'::jsonb,
           'direct-sql-mismatch', now(), $2)
         returning id`,
        [guide.value.id, sourceId],
      );
      await mismatchedSnapshotConnection.query(
        `insert into guide_version_items
           (guide_version_id, position, item_type, quest_revision_id)
         values ($1, 0, 'quest', $2)`,
        [directVersion.rows[0]!.id, quest.value.revisionId],
      );
      await expect(mismatchedSnapshotConnection.query("commit")).rejects.toMatchObject({
        code: "23514",
        constraint: "guide_version_snapshot_items_match_trg",
      });
      await mismatchedSnapshotConnection.query("rollback").catch(() => undefined);
    } finally {
      mismatchedSnapshotConnection.release();
    }

    // The deferred database guard also binds note text, not just revision IDs.
    const mismatchedNoteConnection = await client.pool.connect();
    try {
      await mismatchedNoteConnection.query("begin");
      const directVersion = await mismatchedNoteConnection.query<{ id: string }>(
        `insert into guide_versions
           (guide_id, version_no, status, content_snapshot, content_hash, created_at, source_id)
         values ($1, 91, 'draft',
           '{"items":[{"position":0,"itemType":"note","note":"JSON note"}]}'::jsonb,
           'direct-sql-note-mismatch', now(), $2)
         returning id`,
        [guide.value.id, sourceId],
      );
      await mismatchedNoteConnection.query(
        `insert into guide_version_items
           (guide_version_id, position, item_type, note)
         values ($1, 0, 'note', 'Database note')`,
        [directVersion.rows[0]!.id],
      );
      await expect(mismatchedNoteConnection.query("commit")).rejects.toMatchObject({
        code: "23514",
        constraint: "guide_version_snapshot_items_match_trg",
      });
      await mismatchedNoteConnection.query("rollback").catch(() => undefined);
    } finally {
      mismatchedNoteConnection.release();
    }

    const snapshotV1 = {
      schemaVersion: 1,
      title: "Тестовый неизменяемый гайд",
      gameVersion: "1.0",
      items: [
        {
          position: 0,
          itemType: "quest",
          revisionId: quest.value.revisionId,
          title: "Квест в snapshot",
          summary: "Первоначальный текст квеста.",
        },
      ],
    };
    const draftInput = parseGuideDraftVersionInput({
      sourceId,
      gameVersionId: null,
      changeEventId: null,
      changeSummary: "Первая версия",
      contentSnapshot: snapshotV1,
      items: [{ itemType: "quest", questRevisionId: quest.value.revisionId }],
    });
    expect(draftInput.success).toBe(true);
    if (!draftInput.success) return;

    const draft = await createGuideDraftVersion(client, guide.value.id, draftInput.data);
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect(draft.value).toMatchObject({
      guideId: guide.value.id,
      versionNo: 1,
      status: "draft",
      itemCount: 1,
      contentHash: hashGuideContentSnapshot(snapshotV1),
    });
    expect(await verifyGuideVersionHash(client, guide.value.id, draft.value.id)).toBe(true);

    const draftCount = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from guide_versions where guide_id = $1",
      [guide.value.id],
    );
    const mismatchedReferences = await createGuideDraftVersion(client, guide.value.id, {
      ...draftInput.data,
      contentSnapshot: {
        ...snapshotV1,
        items: [
          {
            position: 0,
            itemType: "quest",
            revisionId: "00000000-0000-7000-8000-0000000000ff",
            title: "Not the pinned revision",
          },
        ],
      },
    });
    expect(mismatchedReferences).toEqual({
      ok: false,
      error: "snapshot_reference_mismatch",
    });

    const mismatchedHash = await createGuideDraftVersion(client, guide.value.id, {
      ...draftInput.data,
      contentHash: "0".repeat(64),
    });
    expect(mismatchedHash).toEqual({ ok: false, error: "content_hash_mismatch" });
    const afterMismatch = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from guide_versions where guide_id = $1",
      [guide.value.id],
    );
    expect(afterMismatch.rows[0]?.count).toBe(draftCount.rows[0]?.count);

    const invalidReference = await createGuideDraftVersion(client, guide.value.id, {
      ...draftInput.data,
      contentSnapshot: {
        schemaVersion: 1,
        items: [
          {
            position: 0,
            itemType: "quest",
            revisionId: "00000000-0000-7000-8000-0000000000ff",
          },
        ],
      },
      items: [
        {
          itemType: "quest",
          questRevisionId: "00000000-0000-7000-8000-0000000000ff",
          questStepRevisionId: null,
          dialogueOptionRevisionId: null,
          mapMarkerRevisionId: null,
          collectibleRevisionId: null,
          rewardCampaignRevisionId: null,
          note: null,
        },
      ],
    });
    expect(invalidReference).toEqual({ ok: false, error: "invalid_reference" });
    const afterInvalidReference = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from guide_versions where guide_id = $1",
      [guide.value.id],
    );
    expect(afterInvalidReference.rows[0]?.count).toBe(draftCount.rows[0]?.count);

    expect(await getGuideVersionSnapshot(client, guide.value.slug, 1)).toBeNull();
    expect(await getGuideVersionSnapshot(client, guide.value.slug, 1, true)).toMatchObject({
      version: { status: "draft", contentSnapshot: snapshotV1 },
    });

    expect(await submitGuideVersionForReview(client, guide.value.id, draft.value.id)).toEqual({
      ok: true,
      value: { id: draft.value.id, status: "in_review" },
    });
    expect(await publishGuideVersion(client, guide.value.id, draft.value.id, null)).toEqual({
      ok: true,
      value: { id: draft.value.id, versionNo: 1, status: "published" },
    });

    const displayedV1 = await getGuideVersionSnapshot(client, guide.value.slug);
    expect(displayedV1?.version.contentSnapshot).toEqual(snapshotV1);
    expect(displayedV1?.version.contentHash).toBe(hashGuideContentSnapshot(snapshotV1));

    // A later current quest revision must not be used by the guide renderer.
    const changedQuest = await createQuestRevision(client, quest.value.id, {
      title: "Новое название после публикации",
      summary: "Этот текст появился после snapshot.",
      levelHint: null,
      sourceId,
      changeSummary: "T-304 changed source revision",
    });
    expect(changedQuest.ok).toBe(true);
    if (!changedQuest.ok) return;
    const displayedAfterSourceChange = await getGuideVersionSnapshot(client, guide.value.slug);
    expect(displayedAfterSourceChange?.version.contentSnapshot).toEqual(snapshotV1);
    expect(displayedAfterSourceChange?.version.contentSnapshot).not.toHaveProperty(
      "items.0.title",
      "Новое название после публикации",
    );

    const snapshotV2 = {
      schemaVersion: 1,
      title: "Тестовый неизменяемый гайд",
      gameVersion: "1.1",
      items: [
        {
          position: 0,
          itemType: "quest",
          revisionId: changedQuest.value.id,
          title: "Новое название после публикации",
          summary: "Этот текст появился после snapshot.",
        },
      ],
    };
    const secondInput = parseGuideDraftVersionInput({
      sourceId,
      changeSummary: "Обновление после патча",
      contentSnapshot: snapshotV2,
      items: [{ itemType: "quest", questRevisionId: changedQuest.value.id }],
    });
    expect(secondInput.success).toBe(true);
    if (!secondInput.success) return;
    const secondDraft = await createGuideDraftVersion(client, guide.value.id, secondInput.data);
    expect(secondDraft.ok).toBe(true);
    if (!secondDraft.ok) return;
    expect(secondDraft.value.versionNo).toBe(2);

    expect(
      await submitGuideVersionForReview(client, guide.value.id, secondDraft.value.id),
    ).toMatchObject({ ok: true, value: { status: "in_review" } });
    expect(
      await publishGuideVersion(client, guide.value.id, secondDraft.value.id, null),
    ).toMatchObject({ ok: true, value: { versionNo: 2, status: "published" } });

    const history = await listGuideVersions(client, guide.value.slug);
    expect(
      history?.versions.map((version) => ({
        versionNo: version.versionNo,
        status: version.status,
      })),
    ).toEqual([
      { versionNo: 2, status: "published" },
      { versionNo: 1, status: "outdated" },
    ]);

    // Version 1 remains available from its immutable snapshot after v2 publishes.
    expect(
      (await getGuideVersionSnapshot(client, guide.value.slug, 1))?.version.contentSnapshot,
    ).toEqual(snapshotV1);
    expect(
      (await getGuideVersionSnapshot(client, guide.value.slug, 2))?.version.contentSnapshot,
    ).toEqual(snapshotV2);
  });

  it("searches only published snapshots and keeps needs_review guides visible", async () => {
    const guide = await createGuide(client, {
      slug: "t306-searchable-guide",
      title: "Путь к забытому тайнику",
      guideType: "walkthrough",
      factionId: null,
      sideScope: "stalker",
    });
    expect(guide.ok).toBe(true);
    if (!guide.ok) return;

    const snapshot = {
      schemaVersion: 1,
      title: "Путь к забытому тайнику",
      summary: "Маршрут через старый мост.",
      gameVersion: "1.0",
      items: [
        {
          position: 0,
          itemType: "note",
          note: "Ключ находится у старого моста.",
        },
      ],
    };
    const draft = await createGuideDraftVersion(client, guide.value.id, {
      sourceId,
      gameVersionId: null,
      changeEventId: null,
      changeSummary: "T-306 search fixture",
      contentSnapshot: snapshot,
      items: [noteItem("Ключ находится у старого моста.")],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect(await submitGuideVersionForReview(client, guide.value.id, draft.value.id)).toMatchObject(
      {
        ok: true,
        value: { status: "in_review" },
      },
    );
    expect(await publishGuideVersion(client, guide.value.id, draft.value.id, null)).toMatchObject({
      ok: true,
      value: { status: "published" },
    });

    // An unpublished draft must neither appear in search nor inflate the
    // version count exposed by the user-facing catalogue.
    const unpublished = await createGuideDraftVersion(client, guide.value.id, {
      sourceId,
      gameVersionId: null,
      changeEventId: null,
      changeSummary: "Private draft fixture",
      contentSnapshot: {
        schemaVersion: 1,
        title: "Private draft only",
        items: [{ position: 0, itemType: "note", note: "secret draft phrase" }],
      },
      items: [noteItem("secret draft phrase")],
    });
    expect(unpublished).toMatchObject({ ok: true, value: { versionNo: 2, status: "draft" } });
    if (!unpublished.ok) return;
    expect(await listGuides(client, "secret draft phrase")).toEqual([]);

    const byContent = await listGuides(client, "старого моста");
    expect(byContent).toEqual([
      expect.objectContaining({
        id: guide.value.id,
        slug: guide.value.slug,
        latestPublishedVersionNo: 1,
        latestVersionStatus: "published",
        versionCount: 1,
      }),
    ]);
    expect(await listGuides(client, "not-present-in-guide")).toEqual([]);

    await client.pool.query(
      "update guide_versions set status = 'needs_review' where guide_id = $1 and status = 'published'",
      [guide.value.id],
    );
    const staleMatches = await listGuides(client, "ключ находится");
    expect(staleMatches).toEqual([
      expect.objectContaining({
        id: guide.value.id,
        latestPublishedVersionNo: 1,
        latestVersionStatus: "needs_review",
      }),
    ]);
    expect(await getGuideVersionSnapshot(client, guide.value.slug)).toMatchObject({
      version: {
        versionNo: 1,
        status: "needs_review",
        contentSnapshot: snapshot,
      },
    });

    // Once a replacement is published, the older needs_review snapshot becomes historical.
    expect(
      await submitGuideVersionForReview(client, guide.value.id, unpublished.value.id),
    ).toMatchObject({ ok: true, value: { status: "in_review" } });
    expect(
      await publishGuideVersion(client, guide.value.id, unpublished.value.id, null),
    ).toMatchObject({ ok: true, value: { status: "published" } });

    const historyAfterReplacement = await listGuideVersions(client, guide.value.slug);
    expect(historyAfterReplacement?.versions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ versionNo: 1, status: "outdated" }),
        expect.objectContaining({ versionNo: 2, status: "published" }),
      ]),
    );
    expect(await getGuideVersionSnapshot(client, guide.value.slug, 1)).toMatchObject({
      version: {
        versionNo: 1,
        status: "outdated",
        contentSnapshot: snapshot,
      },
    });
    expect(await listGuides(client, "secret draft phrase")).toEqual([
      expect.objectContaining({
        id: guide.value.id,
        latestPublishedVersionNo: 2,
        latestVersionStatus: "published",
        versionCount: 2,
      }),
    ]);
    // The catalogue searches the current published snapshot, not superseded v1.
    expect(await listGuides(client, "ключ находится")).toEqual([]);
  });

  it("rejects a bad source without creating a guide version", async () => {
    const guide = await createGuide(client, {
      slug: "t304-invalid-source-guide",
      title: "Invalid source fixture",
      guideType: "other",
      factionId: null,
      sideScope: "any",
    });
    expect(guide.ok).toBe(true);
    if (!guide.ok) return;

    const result = await createGuideDraftVersion(client, guide.value.id, {
      sourceId: "00000000-0000-7000-8000-0000000000ff",
      gameVersionId: null,
      changeEventId: null,
      changeSummary: null,
      contentSnapshot: { schemaVersion: 1, items: [] },
      items: [],
    });
    expect(result).toEqual({ ok: false, error: "source_not_found" });
    const versions = await listGuideVersions(client, guide.value.slug);
    expect(versions?.versions).toHaveLength(0);
  });
});
