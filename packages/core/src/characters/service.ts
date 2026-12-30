import type { DbClient, PgPoolClient } from "@stalcraft/db/client";
import type {
  CharacterCreateInput,
  CharacterDetail,
  CharacterErrorCode,
  CharacterFactionHistoryEntry,
  CharacterFactionInput,
  CharacterFactionOption,
  CharacterMutationResult,
  CharacterPlaythroughSummary,
  CharacterSummary,
  CharacterUpdateInput,
  PlaythroughCreateInput,
} from "./types.ts";

type Executor = Pick<PgPoolClient, "query">;
type TimestampValue = Date | string;

function toIso(value: TimestampValue): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function pgErrorInfo(error: unknown): { code?: string; constraint?: string } {
  if (typeof error !== "object" || error === null) return {};
  const value = error as Record<string, unknown>;
  return {
    code: typeof value.code === "string" ? value.code : undefined,
    constraint: typeof value.constraint === "string" ? value.constraint : undefined,
  };
}

function mapPgError(error: unknown): CharacterErrorCode | null {
  const info = pgErrorInfo(error);
  if (info.code === "23505" && info.constraint === "character_factions_current_uq") {
    return "faction_already_current";
  }
  if (info.code === "23505" && info.constraint === "playthroughs_active_uq") {
    return "playthrough_already_active";
  }
  if (info.code === "23503") return "invalid_reference";
  return null;
}

async function transaction<T>(
  client: DbClient,
  callback: (connection: PgPoolClient) => Promise<T>,
): Promise<T> {
  const connection = await client.pool.connect();
  try {
    await connection.query("begin");
    const value = await callback(connection);
    await connection.query("commit");
    return value;
  } catch (error) {
    await connection.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

interface CharacterRow {
  readonly id: string;
  readonly name: string;
  readonly side: string;
  readonly notes: string | null;
  readonly is_archived: boolean;
  readonly created_at: TimestampValue;
  readonly updated_at: TimestampValue;
  readonly current_faction_id: string | null;
  readonly current_faction_name: string | null;
  readonly current_faction_side: string | null;
  readonly active_playthrough_id: string | null;
  readonly active_playthrough_title: string | null;
  readonly active_playthrough_started_at: TimestampValue | null;
  readonly faction_history_count: number;
  readonly playthrough_count: number;
}

const CHARACTER_SELECT = `
  select c.id, c.name, c.side::text as side, c.notes, c.is_archived,
         c.created_at, c.updated_at,
         cf.faction_id as current_faction_id,
         coalesce(fr.name, f.code) as current_faction_name,
         fr.side::text as current_faction_side,
         p.id as active_playthrough_id,
         p.title as active_playthrough_title,
         p.started_at as active_playthrough_started_at,
         (select count(*)::int from character_factions all_cf where all_cf.character_id = c.id) as faction_history_count,
         (select count(*)::int from playthroughs all_p where all_p.character_id = c.id) as playthrough_count
    from characters c
    left join character_factions cf
      on cf.character_id = c.id and cf.is_current = true
    left join factions f on f.id = cf.faction_id
    left join lateral (
      select name, side
        from faction_revisions
       where faction_id = f.id and is_current = true
       order by revision_no desc
       limit 1
    ) fr on true
    left join playthroughs p on p.character_id = c.id and p.is_active = true
`;

function mapCharacter(row: CharacterRow): CharacterSummary {
  return {
    id: row.id,
    name: row.name,
    side: row.side as CharacterSummary["side"],
    notes: row.notes,
    isArchived: row.is_archived,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    currentFaction:
      row.current_faction_id === null
        ? null
        : {
            id: row.current_faction_id,
            name: row.current_faction_name ?? "Неизвестная фракция",
            side: (row.current_faction_side as "stalker" | "bandit" | "neutral" | null) ?? null,
          },
    activePlaythrough:
      row.active_playthrough_id === null || row.active_playthrough_started_at === null
        ? null
        : {
            id: row.active_playthrough_id,
            title: row.active_playthrough_title ?? "",
            startedAt: toIso(row.active_playthrough_started_at),
          },
    factionHistoryCount: Number(row.faction_history_count),
    playthroughCount: Number(row.playthrough_count),
  };
}

/** Available owner-managed faction identities; side is informational and never inferred. */
export async function listCharacterFactionOptions(
  client: DbClient,
): Promise<readonly CharacterFactionOption[]> {
  const result = await client.pool.query<{
    id: string;
    code: string;
    name: string | null;
    side: string | null;
  }>(
    `select f.id, f.code, fr.name, fr.side::text as side
       from factions f
       left join lateral (
         select name, side
           from faction_revisions
          where faction_id = f.id and is_current = true
          order by revision_no desc
          limit 1
       ) fr on true
      where f.archived_at is null
      order by f.sort_order, coalesce(fr.name, f.code), f.code`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    code: row.code,
    name: row.name ?? row.code,
    side: row.side as CharacterFactionOption["side"],
  }));
}

/** Every query is scoped to the authenticated account. Archived profiles are hidden by default. */
export async function listCharacters(
  client: DbClient,
  accountId: string,
  includeArchived = false,
): Promise<readonly CharacterSummary[]> {
  const result = await client.pool.query<CharacterRow>(
    CHARACTER_SELECT +
      ` where c.account_id = $1
          and ($2::boolean or c.is_archived = false)
        order by c.is_archived, c.updated_at desc, c.id`,
    [accountId, includeArchived],
  );
  return result.rows.map(mapCharacter);
}

export async function getCharacter(
  client: DbClient,
  accountId: string,
  characterId: string,
): Promise<CharacterDetail | null> {
  const result = await client.pool.query<CharacterRow>(
    CHARACTER_SELECT + " where c.account_id = $1 and c.id = $2 limit 1",
    [accountId, characterId],
  );
  const row = result.rows[0];
  if (!row) return null;

  const [factions, playthroughs] = await Promise.all([
    client.pool.query<{
      id: string;
      faction_id: string;
      faction_code: string;
      faction_name: string | null;
      faction_side: string | null;
      selected_at: TimestampValue;
      locked_at: TimestampValue | null;
      is_current: boolean;
      note: string | null;
    }>(
      `select cf.id, cf.faction_id, f.code as faction_code, fr.name as faction_name,
              fr.side::text as faction_side, cf.selected_at, cf.locked_at, cf.is_current, cf.note
         from character_factions cf
         join characters c on c.id = cf.character_id
         join factions f on f.id = cf.faction_id
         left join lateral (
           select name, side
             from faction_revisions
            where faction_id = f.id and is_current = true
            order by revision_no desc
            limit 1
         ) fr on true
        where c.account_id = $1 and c.id = $2
        order by cf.selected_at desc, cf.id desc`,
      [accountId, characterId],
    ),
    client.pool.query<{
      id: string;
      title: string;
      guide_version_id: string | null;
      guide_title: string | null;
      guide_version_no: number | null;
      started_at: TimestampValue;
      finished_at: TimestampValue | null;
      is_active: boolean;
    }>(
      `select p.id, p.title, p.guide_version_id, g.title as guide_title,
              gv.version_no as guide_version_no, p.started_at, p.finished_at, p.is_active
         from playthroughs p
         join characters c on c.id = p.character_id
         left join guide_versions gv on gv.id = p.guide_version_id
         left join guides g on g.id = gv.guide_id
        where c.account_id = $1 and c.id = $2
        order by p.started_at desc, p.id desc`,
      [accountId, characterId],
    ),
  ]);

  const summary = mapCharacter(row);
  const factionHistory: CharacterFactionHistoryEntry[] = factions.rows.map((entry) => ({
    id: entry.id,
    factionId: entry.faction_id,
    factionCode: entry.faction_code,
    factionName: entry.faction_name ?? entry.faction_code,
    factionSide: entry.faction_side as CharacterFactionHistoryEntry["factionSide"],
    selectedAt: toIso(entry.selected_at),
    lockedAt: entry.locked_at === null ? null : toIso(entry.locked_at),
    isCurrent: entry.is_current,
    note: entry.note,
  }));
  const playthroughSummaries: CharacterPlaythroughSummary[] = playthroughs.rows.map((entry) => ({
    id: entry.id,
    title: entry.title,
    guideVersionId: entry.guide_version_id,
    guideTitle: entry.guide_title,
    guideVersionNo: entry.guide_version_no === null ? null : Number(entry.guide_version_no),
    startedAt: toIso(entry.started_at),
    finishedAt: entry.finished_at === null ? null : toIso(entry.finished_at),
    isActive: entry.is_active,
  }));

  return { ...summary, factionHistory, playthroughs: playthroughSummaries };
}

export async function createCharacter(
  client: DbClient,
  accountId: string,
  input: CharacterCreateInput,
): Promise<CharacterMutationResult<CharacterSummary>> {
  try {
    const inserted = await client.pool.query<{ id: string }>(
      `insert into characters
         (account_id, name, side, notes, is_archived, created_at, updated_at)
       values ($1, $2, $3::character_side, $4, false, now(), now())
       returning id`,
      [accountId, input.name, input.side, input.notes],
    );
    const id = inserted.rows[0]?.id;
    if (!id) return { ok: false, error: "invalid_input" };
    const created = await getCharacter(client, accountId, id);
    if (!created) return { ok: false, error: "character_not_found" };
    const { factionHistory: _factionHistory, playthroughs: _playthroughs, ...summary } = created;
    return { ok: true, value: summary };
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function updateCharacter(
  client: DbClient,
  accountId: string,
  characterId: string,
  input: CharacterUpdateInput,
): Promise<CharacterMutationResult<CharacterSummary>> {
  try {
    const updated = await client.pool.query<{ id: string }>(
      `update characters
          set name = coalesce($3, name),
              notes = case when $4::boolean then $5::text else notes end,
              updated_at = now()
        where id = $1 and account_id = $2
        returning id`,
      [characterId, accountId, input.name ?? null, input.notes !== undefined, input.notes ?? null],
    );
    if (!updated.rows[0]) return { ok: false, error: "character_not_found" };
    const characters = await listCharacters(client, accountId, true);
    const character = characters.find((item) => item.id === characterId);
    return character ? { ok: true, value: character } : { ok: false, error: "character_not_found" };
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function setCharacterArchived(
  client: DbClient,
  accountId: string,
  characterId: string,
  archived: boolean,
): Promise<CharacterMutationResult<{ id: string; isArchived: boolean }>> {
  const result = await client.pool.query<{ id: string; is_archived: boolean }>(
    `update characters
        set is_archived = $3, updated_at = now()
      where id = $1 and account_id = $2
      returning id, is_archived`,
    [characterId, accountId, archived],
  );
  const row = result.rows[0];
  return row
    ? { ok: true, value: { id: row.id, isArchived: row.is_archived } }
    : { ok: false, error: "character_not_found" };
}

/** Switches the current faction under a row lock; old selections are retained as history. */
export async function selectCharacterFaction(
  client: DbClient,
  accountId: string,
  characterId: string,
  input: CharacterFactionInput,
): Promise<CharacterMutationResult<CharacterFactionHistoryEntry>> {
  try {
    return await transaction(client, async (connection) => {
      const character = await connection.query<{ id: string }>(
        `select id from characters
          where id = $1 and account_id = $2 and is_archived = false
          for update`,
        [characterId, accountId],
      );
      if (!character.rows[0]) return { ok: false, error: "character_not_found" };

      const faction = await connection.query<{ id: string }>(
        "select id from factions where id = $1 and archived_at is null",
        [input.factionId],
      );
      if (!faction.rows[0]) return { ok: false, error: "faction_not_found" };

      const current = await connection.query<{ faction_id: string }>(
        "select faction_id from character_factions where character_id = $1 and is_current = true",
        [characterId],
      );
      if (current.rows[0]?.faction_id === input.factionId) {
        return { ok: false, error: "faction_already_current" };
      }

      await connection.query(
        "update character_factions set is_current = false where character_id = $1 and is_current = true",
        [characterId],
      );
      const inserted = await connection.query<{ id: string }>(
        `insert into character_factions
           (character_id, faction_id, selected_at, is_current, note)
         values ($1, $2, now(), true, $3)
         returning id`,
        [characterId, input.factionId, input.note],
      );
      const entryId = inserted.rows[0]?.id;
      if (!entryId) return { ok: false, error: "invalid_input" };

      const history = await connection.query<{
        id: string;
        faction_id: string;
        faction_code: string;
        faction_name: string | null;
        faction_side: string | null;
        selected_at: TimestampValue;
        locked_at: TimestampValue | null;
        is_current: boolean;
        note: string | null;
      }>(
        `select cf.id, cf.faction_id, f.code as faction_code, fr.name as faction_name,
                fr.side::text as faction_side, cf.selected_at, cf.locked_at, cf.is_current, cf.note
           from character_factions cf
           join factions f on f.id = cf.faction_id
           left join lateral (
             select name, side from faction_revisions
              where faction_id = f.id and is_current = true
              order by revision_no desc limit 1
           ) fr on true
          where cf.id = $1`,
        [entryId],
      );
      const row = history.rows[0];
      if (!row) return { ok: false, error: "invalid_input" };
      return {
        ok: true,
        value: {
          id: row.id,
          factionId: row.faction_id,
          factionCode: row.faction_code,
          factionName: row.faction_name ?? row.faction_code,
          factionSide: row.faction_side as CharacterFactionHistoryEntry["factionSide"],
          selectedAt: toIso(row.selected_at),
          lockedAt: row.locked_at === null ? null : toIso(row.locked_at),
          isCurrent: row.is_current,
          note: row.note,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/** Starts a playthrough only if the character belongs to the account and has no active run. */
export async function createPlaythrough(
  client: DbClient,
  accountId: string,
  characterId: string,
  input: PlaythroughCreateInput,
): Promise<CharacterMutationResult<CharacterPlaythroughSummary>> {
  try {
    return await transaction(client, async (connection) => {
      const character = await connection.query<{ id: string }>(
        `select id from characters
          where id = $1 and account_id = $2 and is_archived = false
          for update`,
        [characterId, accountId],
      );
      if (!character.rows[0]) return { ok: false, error: "character_not_found" };

      if (input.guideVersionId !== null) {
        const guideVersion = await connection.query<{ id: string }>(
          `select gv.id
             from guide_versions gv
             join guides g on g.id = gv.guide_id
            where gv.id = $1
              and g.archived_at is null
              and gv.status in ('published', 'needs_review', 'outdated')`,
          [input.guideVersionId],
        );
        if (!guideVersion.rows[0]) return { ok: false, error: "invalid_reference" };
      }

      const inserted = await connection.query<{ id: string }>(
        `insert into playthroughs
           (character_id, guide_version_id, title, started_at, finished_at, is_active)
         values ($1, $2, $3, now(), null, true)
         returning id`,
        [characterId, input.guideVersionId, input.title],
      );
      const id = inserted.rows[0]?.id;
      if (!id) return { ok: false, error: "invalid_input" };
      const selected = await connection.query<{
        id: string;
        title: string;
        guide_version_id: string | null;
        guide_title: string | null;
        guide_version_no: number | null;
        started_at: TimestampValue;
        finished_at: TimestampValue | null;
        is_active: boolean;
      }>(
        `select p.id, p.title, p.guide_version_id, g.title as guide_title,
                gv.version_no as guide_version_no, p.started_at, p.finished_at, p.is_active
           from playthroughs p
           left join guide_versions gv on gv.id = p.guide_version_id
           left join guides g on g.id = gv.guide_id
          where p.id = $1 and p.character_id = $2`,
        [id, characterId],
      );
      const row = selected.rows[0];
      if (!row) return { ok: false, error: "invalid_input" };
      return {
        ok: true,
        value: {
          id: row.id,
          title: row.title,
          guideVersionId: row.guide_version_id,
          guideTitle: row.guide_title,
          guideVersionNo: row.guide_version_no === null ? null : Number(row.guide_version_no),
          startedAt: toIso(row.started_at),
          finishedAt: row.finished_at === null ? null : toIso(row.finished_at),
          isActive: row.is_active,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/** Finishing is explicit; a previous playthrough is never silently replaced. */
export async function finishPlaythrough(
  client: DbClient,
  accountId: string,
  characterId: string,
  playthroughId: string,
): Promise<CharacterMutationResult<CharacterPlaythroughSummary>> {
  const result = await client.pool.query<{
    id: string;
    title: string;
    guide_version_id: string | null;
    guide_title: string | null;
    guide_version_no: number | null;
    started_at: TimestampValue;
    finished_at: TimestampValue;
    is_active: boolean;
  }>(
    `update playthroughs p
        set is_active = false, finished_at = now()
       from characters c
      where p.id = $1 and p.character_id = c.id
        and c.id = $2 and c.account_id = $3 and p.is_active = true
     returning p.id, p.title, p.guide_version_id, p.started_at, p.finished_at, p.is_active,
       (select g.title from guide_versions gv join guides g on g.id = gv.guide_id where gv.id = p.guide_version_id) as guide_title,
       (select gv.version_no from guide_versions gv where gv.id = p.guide_version_id) as guide_version_no`,
    [playthroughId, characterId, accountId],
  );
  const row = result.rows[0];
  if (!row) return { ok: false, error: "playthrough_not_found" };
  return {
    ok: true,
    value: {
      id: row.id,
      title: row.title,
      guideVersionId: row.guide_version_id,
      guideTitle: row.guide_title,
      guideVersionNo: row.guide_version_no === null ? null : Number(row.guide_version_no),
      startedAt: toIso(row.started_at),
      finishedAt: toIso(row.finished_at),
      isActive: row.is_active,
    },
  };
}
