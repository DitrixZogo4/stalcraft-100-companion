import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  bootstrapOwner,
  createCharacter,
  createPlaythrough,
  getCharacter,
  listCharacterFactionOptions,
  listCharacters,
  selectCharacterFaction,
  setCharacterArchived,
  updateCharacter,
  finishPlaythrough,
} from "../../src/index.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;
let accountId: string;
let sourceId: string;
let stalkerFactionId: string;
let banditFactionId: string;

async function seedFaction(code: string, name: string, side: "stalker" | "bandit"): Promise<string> {
  const faction = await client.pool.query<{ id: string }>(
    `insert into factions (code, sort_order, created_at, updated_at)
     values ($1, 0, now(), now())
     returning id`,
    [code],
  );
  const id = faction.rows[0]?.id;
  if (!id) throw new Error("Faction insert returned no row.");
  await client.pool.query(
    `insert into faction_revisions
       (faction_id, revision_no, source_id, name, side, created_at)
     values ($1, 1, $2, $3, $4::faction_side, now())`,
    [id, sourceId, name, side],
  );
  return id;
}

beforeAll(async () => {
  client = await createTestClient();
  await resetTestDatabase(client);
  await applyMigrations(client);
  const owner = await bootstrapOwner(client, {
    email: "t401-owner@example.invalid",
    password: "T401-Integration-Owner-Password-9",
    displayName: "T-401 owner",
  });
  accountId = owner.accountId;
  const source = await client.pool.query<{ id: string }>(
    "select id from sources where code = 'manual_owner_observation'",
  );
  const row = source.rows[0];
  if (!row) throw new Error("manual_owner_observation source missing");
  sourceId = row.id;
  stalkerFactionId = await seedFaction("t401_stalker_faction", "Лесные", "stalker");
  banditFactionId = await seedFaction("t401_bandit_faction", "Чёрные волки", "bandit");
});

afterAll(async () => {
  await closeDbClient(client);
});

describe("T-401 character profiles, faction history and playthroughs on PostgreSQL 18", () => {
  it("creates and edits account-scoped characters without leaking profiles", async () => {
    const created = await createCharacter(client, accountId, {
      name: "  Север  ",
      side: "stalker",
      notes: null,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value).toMatchObject({ name: "Север", side: "stalker", isArchived: false });

    const renamed = await updateCharacter(client, accountId, created.value.id, {
      name: "Север-2",
      notes: "Основной персонаж",
    });
    expect(renamed).toMatchObject({
      ok: true,
      value: { name: "Север-2", notes: "Основной персонаж" },
    });

    const otherAccountId = "00000000-0000-7000-8000-000000000099";
    expect(await listCharacters(client, otherAccountId)).toEqual([]);
    expect(await getCharacter(client, otherAccountId, created.value.id)).toBeNull();
    expect(
      await updateCharacter(client, otherAccountId, created.value.id, { name: "Чужой" }),
    ).toEqual({ ok: false, error: "character_not_found" });

    const own = await listCharacters(client, accountId);
    expect(own).toEqual([
      expect.objectContaining({ id: created.value.id, name: "Север-2", side: "stalker" }),
    ]);
  });

  it("keeps a single current faction and preserves every previous selection", async () => {
    const character = await createCharacter(client, accountId, {
      name: "Перекат",
      side: "bandit",
      notes: null,
    });
    expect(character.ok).toBe(true);
    if (!character.ok) return;

    expect(await listCharacterFactionOptions(client)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: stalkerFactionId, name: "Лесные", side: "stalker" }),
        expect.objectContaining({ id: banditFactionId, name: "Чёрные волки", side: "bandit" }),
      ]),
    );

    const first = await selectCharacterFaction(client, accountId, character.value.id, {
      factionId: banditFactionId,
      note: "Первый выбор",
    });
    expect(first).toMatchObject({ ok: true, value: { isCurrent: true, note: "Первый выбор" } });
    if (!first.ok) return;

    expect(
      await selectCharacterFaction(client, accountId, character.value.id, {
        factionId: banditFactionId,
        note: null,
      }),
    ).toEqual({ ok: false, error: "faction_already_current" });

    const second = await selectCharacterFaction(client, accountId, character.value.id, {
      factionId: stalkerFactionId,
      note: "Перешёл к сталкерам",
    });
    expect(second).toMatchObject({ ok: true, value: { isCurrent: true, factionId: stalkerFactionId } });

    const detail = await getCharacter(client, accountId, character.value.id);
    expect(detail?.factionHistory).toHaveLength(2);
    expect(detail?.factionHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ factionId: banditFactionId, isCurrent: false, note: "Первый выбор" }),
        expect.objectContaining({ factionId: stalkerFactionId, isCurrent: true }),
      ]),
    );
    const currentRows = await client.pool.query<{ count: number }>(
      "select count(*)::int as count from character_factions where character_id = $1 and is_current = true",
      [character.value.id],
    );
    expect(currentRows.rows[0]?.count).toBe(1);
  });

  it("allows only one active playthrough and retains finished history", async () => {
    const character = await createCharacter(client, accountId, {
      name: "Маршрут",
      side: "stalker",
      notes: null,
    });
    expect(character.ok).toBe(true);
    if (!character.ok) return;

    const first = await createPlaythrough(client, accountId, character.value.id, {
      title: "Первая попытка",
      guideVersionId: null,
    });
    expect(first).toMatchObject({ ok: true, value: { isActive: true, title: "Первая попытка" } });
    if (!first.ok) return;

    expect(
      await createPlaythrough(client, accountId, character.value.id, {
        title: "Нельзя запустить вторую",
        guideVersionId: null,
      }),
    ).toEqual({ ok: false, error: "playthrough_already_active" });

    const finished = await finishPlaythrough(client, accountId, character.value.id, first.value.id);
    expect(finished).toMatchObject({ ok: true, value: { isActive: false, title: "Первая попытка" } });
    if (!finished.ok) return;
    expect(finished.value.finishedAt).not.toBeNull();

    const second = await createPlaythrough(client, accountId, character.value.id, {
      title: "Вторая попытка",
      guideVersionId: null,
    });
    expect(second).toMatchObject({ ok: true, value: { isActive: true, title: "Вторая попытка" } });
    const detail = await getCharacter(client, accountId, character.value.id);
    expect(detail?.playthroughs).toHaveLength(2);
    expect(detail?.playthroughs.filter((item) => item.isActive)).toHaveLength(1);
  });

  it("archives and restores a profile without deleting its history", async () => {
    const character = await createCharacter(client, accountId, {
      name: "Архивный",
      side: "bandit",
      notes: null,
    });
    expect(character.ok).toBe(true);
    if (!character.ok) return;

    expect(await setCharacterArchived(client, accountId, character.value.id, true)).toEqual({
      ok: true,
      value: { id: character.value.id, isArchived: true },
    });
    expect(await listCharacters(client, accountId)).toEqual([]);
    expect(await listCharacters(client, accountId, true)).toEqual([
      expect.objectContaining({ id: character.value.id, isArchived: true }),
    ]);
    expect(await setCharacterArchived(client, accountId, character.value.id, false)).toEqual({
      ok: true,
      value: { id: character.value.id, isArchived: false },
    });
    expect(await listCharacters(client, accountId)).toEqual([
      expect.objectContaining({ id: character.value.id, isArchived: false }),
    ]);
  });

  it("rejects changing a faction or starting a playthrough for another account's profile", async () => {
    const character = await createCharacter(client, accountId, {
      name: "Закрытый",
      side: "bandit",
      notes: null,
    });
    expect(character.ok).toBe(true);
    if (!character.ok) return;
    const otherAccountId = "00000000-0000-7000-8000-000000000098";
    expect(
      await selectCharacterFaction(client, otherAccountId, character.value.id, {
        factionId: stalkerFactionId,
        note: null,
      }),
    ).toEqual({ ok: false, error: "character_not_found" });
    expect(
      await createPlaythrough(client, otherAccountId, character.value.id, {
        title: "Чужой запуск",
        guideVersionId: null,
      }),
    ).toEqual({ ok: false, error: "character_not_found" });
  });
});
