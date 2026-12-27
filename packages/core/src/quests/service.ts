import type { DbClient, PgPoolClient } from "@stalcraft/db/client";
import type {
  QuestCreateInput,
  QuestCreatedRecord,
  QuestDetail,
  QuestEdgeCreatedRecord,
  QuestEdgeCreateInput,
  QuestErrorCode,
  QuestListPage,
  QuestListQuery,
  QuestMutationResult,
  QuestRevisionCreatedRecord,
  QuestRevisionInput,
  QuestStepCreateInput,
  QuestStepCreatedRecord,
  QuestStepRevisionInput,
  QuestEdgeRevisionInput,
  StepConditionRevisionInput,
  StepRewardRevisionInput,
  QuestSummary,
  QuestStepSummary,
  QuestEdgeSummary,
  StepConditionCreateInput,
  StepConditionCreatedRecord,
  StepConditionSummary,
  StepRewardCreateInput,
  StepRewardCreatedRecord,
  StepRewardSummary,
} from "./types.ts";

type Executor = Pick<PgPoolClient, "query">;
type TimestampValue = Date | string;

function toIso(value: TimestampValue): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function transaction<T>(
  client: DbClient,
  callback: (connection: PgPoolClient) => Promise<T>,
): Promise<T> {
  const connection = await client.pool.connect();
  try {
    await connection.query("begin");
    const result = await callback(connection);
    await connection.query("commit");
    return result;
  } catch (error) {
    await connection.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

interface PgErrorInfo {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
}

function pgErrorInfo(error: unknown): PgErrorInfo | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const record = error as Record<string, unknown>;
  return {
    code: typeof record.code === "string" ? record.code : undefined,
    constraint: typeof record.constraint === "string" ? record.constraint : undefined,
  };
}

function mapPgError(error: unknown): QuestErrorCode | null {
  const info = pgErrorInfo(error);
  if (!info) {
    return null;
  }
  if (info.code === "23514" && info.constraint === "quest_edges_acyclic_trg") {
    return "dependency_cycle";
  }
  if (info.code === "23505") {
    const constraint = info.constraint ?? "";
    if (constraint === "quests_slug_unique") return "slug_conflict";
    if (constraint === "quest_steps_quest_step_key_uq") return "step_key_conflict";
    if (constraint === "quest_edges_from_to_relation_uq") return "edge_conflict";
    if (constraint === "step_conditions_step_key_uq") return "condition_key_conflict";
    if (constraint === "step_rewards_step_key_uq") return "reward_key_conflict";
  }
  if (info.code === "23503") {
    const constraint = info.constraint ?? "";
    if (constraint.includes("_source_id_sources_id_fk")) return "source_not_found";
    if (constraint.includes("item_revision_id_item_revisions_id_fk"))
      return "item_revision_not_found";
    if (constraint.includes("faction_id_factions_id_fk")) return "faction_not_found";
    if (constraint.includes("quest_id_quests_id_fk")) return "quest_not_found";
    if (
      constraint.includes("quest_step_id_quest_steps_id_fk") ||
      constraint.includes("step_id_quest_steps_id_fk")
    ) {
      return "step_not_found";
    }
  }
  return null;
}

async function sourceExists(executor: Executor, sourceId: string): Promise<boolean> {
  const result = await executor.query<{ id: string }>("select id from sources where id = $1", [
    sourceId,
  ]);
  return result.rows.length === 1;
}

async function acquireRevisionLock(executor: Executor, identity: string): Promise<void> {
  await executor.query(
    "select pg_advisory_xact_lock(hashtext('stalcraft.revision'), hashtext($1::text))",
    [identity],
  );
}

async function acquireDependencyGraphLock(executor: Executor): Promise<void> {
  await executor.query(
    "select pg_advisory_xact_lock(hashtext('stalcraft.quest_dependency_graph'), 0)",
  );
}

interface QuestRow {
  readonly id: string;
  readonly slug: string;
  readonly quest_type: string;
  readonly side_scope: string;
  readonly faction_id: string | null;
  readonly created_at: TimestampValue;
  readonly updated_at: TimestampValue;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly title: string | null;
  readonly summary: string | null;
  readonly level_hint: string | null;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: TimestampValue | null;
  readonly step_count: number;
}

const QUEST_SELECT = `
  select q.id, q.slug, q.quest_type::text as quest_type, q.side_scope::text as side_scope,
         q.faction_id, q.created_at, q.updated_at,
         qr.id as revision_id, qr.revision_no, qr.title, qr.summary, qr.level_hint,
         qr.confidence::text as confidence, qr.source_id,
         qr.created_at as revision_created_at,
         coalesce(step_counts.step_count, 0)::int as step_count
    from quests q
    left join lateral (
      select id, revision_no, title, summary, level_hint, confidence, source_id, created_at
        from quest_revisions
       where quest_id = q.id and is_current = true
       order by revision_no desc
       limit 1
    ) qr on true
    left join lateral (
      select count(*)::int as step_count
        from quest_steps qs
       where qs.quest_id = q.id and qs.archived_at is null
    ) step_counts on true
`;

function mapQuestRow(row: QuestRow): QuestSummary {
  return {
    id: row.id,
    slug: row.slug,
    questType: row.quest_type as QuestSummary["questType"],
    sideScope: row.side_scope as QuestSummary["sideScope"],
    factionId: row.faction_id,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    stepCount: Number(row.step_count ?? 0),
    revision:
      row.revision_id === null
        ? null
        : {
            id: row.revision_id,
            revisionNo: Number(row.revision_no),
            title: row.title ?? "",
            summary: row.summary,
            levelHint: row.level_hint,
            confidence: row.confidence ?? "unconfirmed",
            sourceId: row.source_id ?? "",
            createdAt: toIso(row.revision_created_at ?? row.created_at),
          },
  };
}

/** Private owner list; archived quests are hidden but their revision history remains. */
export async function listQuests(client: DbClient, query: QuestListQuery): Promise<QuestListPage> {
  const where =
    query.search.length > 0
      ? "where q.archived_at is null and (q.slug ilike $1 or coalesce(qr.title, '') ilike $1)"
      : "where q.archived_at is null";
  const params: unknown[] = query.search.length > 0 ? ["%" + query.search + "%"] : [];
  const countResult = await client.pool.query<{ total: number }>(
    "select count(*)::int as total from quests q " +
      "left join lateral (select title from quest_revisions where quest_id = q.id and is_current = true limit 1) qr on true " +
      where,
    params,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);
  const rows = await client.pool.query<QuestRow>(
    QUEST_SELECT +
      " " +
      where +
      " order by q.updated_at desc, q.id desc limit $" +
      String(params.length + 1) +
      " offset $" +
      String(params.length + 2),
    [...params, query.pageSize, (query.page - 1) * query.pageSize],
  );
  return {
    generatedAt: new Date().toISOString(),
    query,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    items: rows.rows.map(mapQuestRow),
  };
}

interface StepRow {
  readonly id: string;
  readonly step_key: string;
  readonly position: number;
  readonly created_at: TimestampValue;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly step_type: string | null;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: TimestampValue | null;
}
interface ConditionRow {
  readonly id: string;
  readonly step_id: string;
  readonly condition_key: string;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly condition_type: string | null;
  readonly params: unknown;
  readonly description: string | null;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: TimestampValue | null;
}
interface RewardRow {
  readonly id: string;
  readonly step_id: string;
  readonly reward_key: string;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly reward_type: string | null;
  readonly item_revision_id: string | null;
  readonly item_name: string | null;
  readonly amount: string | null;
  readonly note: string | null;
  readonly is_optimal: boolean | null;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: TimestampValue | null;
}
interface EdgeRow {
  readonly id: string;
  readonly from_quest_id: string;
  readonly from_quest_slug: string;
  readonly to_quest_id: string;
  readonly to_quest_slug: string;
  readonly relation: string;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly condition: unknown;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: TimestampValue | null;
}

function mapStepRow(row: StepRow): QuestStepSummary {
  return {
    id: row.id,
    stepKey: row.step_key,
    position: Number(row.position),
    createdAt: toIso(row.created_at),
    revision:
      row.revision_id === null
        ? null
        : {
            id: row.revision_id,
            revisionNo: Number(row.revision_no),
            title: row.title ?? "",
            description: row.description ?? "",
            stepType: (row.step_type ?? "other") as NonNullable<
              QuestStepSummary["revision"]
            >["stepType"],
            confidence: row.confidence ?? "unconfirmed",
            sourceId: row.source_id ?? "",
            createdAt: toIso(row.revision_created_at ?? row.created_at),
          },
    conditions: [],
    rewards: [],
  };
}

function mapConditionRow(row: ConditionRow): StepConditionSummary {
  return {
    id: row.id,
    conditionKey: row.condition_key,
    revision:
      row.revision_id === null
        ? null
        : {
            id: row.revision_id,
            revisionNo: Number(row.revision_no),
            conditionType: (row.condition_type ?? "other") as NonNullable<
              StepConditionSummary["revision"]
            >["conditionType"],
            params: asRecord(row.params) ?? {},
            description: row.description,
            confidence: row.confidence ?? "unconfirmed",
            sourceId: row.source_id ?? "",
            createdAt: toIso(row.revision_created_at ?? new Date()),
          },
  };
}

function mapRewardRow(row: RewardRow): StepRewardSummary {
  return {
    id: row.id,
    rewardKey: row.reward_key,
    revision:
      row.revision_id === null
        ? null
        : {
            id: row.revision_id,
            revisionNo: Number(row.revision_no),
            rewardType: (row.reward_type ?? "other") as NonNullable<
              StepRewardSummary["revision"]
            >["rewardType"],
            itemRevisionId: row.item_revision_id,
            itemName: row.item_name,
            amount: row.amount,
            note: row.note,
            isOptimal: row.is_optimal === true,
            confidence: row.confidence ?? "unconfirmed",
            sourceId: row.source_id ?? "",
            createdAt: toIso(row.revision_created_at ?? new Date()),
          },
  };
}

function mapEdgeRow(row: EdgeRow): QuestEdgeSummary {
  return {
    id: row.id,
    fromQuestId: row.from_quest_id,
    fromQuestSlug: row.from_quest_slug,
    toQuestId: row.to_quest_id,
    toQuestSlug: row.to_quest_slug,
    relation: row.relation as QuestEdgeSummary["relation"],
    revision:
      row.revision_id === null
        ? null
        : {
            id: row.revision_id,
            revisionNo: Number(row.revision_no),
            condition: asRecord(row.condition),
            confidence: row.confidence ?? "unconfirmed",
            sourceId: row.source_id ?? "",
            createdAt: toIso(row.revision_created_at ?? new Date()),
          },
  };
}

export async function getQuest(client: DbClient, questId: string): Promise<QuestDetail | null> {
  const questResult = await client.pool.query<QuestRow>(
    QUEST_SELECT + " where q.id = $1 and q.archived_at is null",
    [questId],
  );
  const questRow = questResult.rows[0];
  if (!questRow) return null;

  const stepsResult = await client.pool.query<StepRow>(
    `select qs.id, qs.step_key, qs.position, qs.created_at,
            sr.id as revision_id, sr.revision_no, sr.title, sr.description,
            sr.step_type::text as step_type, sr.confidence::text as confidence,
            sr.source_id, sr.created_at as revision_created_at
       from quest_steps qs
       left join lateral (
         select id, revision_no, title, description, step_type, confidence, source_id, created_at
           from quest_step_revisions
          where quest_step_id = qs.id and is_current = true
          order by revision_no desc
          limit 1
       ) sr on true
      where qs.quest_id = $1 and qs.archived_at is null
      order by qs.position, qs.id`,
    [questId],
  );
  const stepIds = stepsResult.rows.map((row) => row.id);
  const conditions =
    stepIds.length === 0
      ? []
      : (
          await client.pool.query<ConditionRow>(
            `select sc.id, sc.step_id, sc.condition_key,
              cr.id as revision_id, cr.revision_no, cr.condition_type::text as condition_type,
              cr.params, cr.description, cr.confidence::text as confidence,
              cr.source_id, cr.created_at as revision_created_at
         from step_conditions sc
         left join lateral (
           select id, revision_no, condition_type, params, description, confidence, source_id, created_at
             from step_condition_revisions
            where step_condition_id = sc.id and is_current = true
            order by revision_no desc
            limit 1
         ) cr on true
        where sc.step_id = any($1::uuid[]) and sc.archived_at is null
        order by sc.step_id, sc.condition_key`,
            [stepIds],
          )
        ).rows;
  const rewards =
    stepIds.length === 0
      ? []
      : (
          await client.pool.query<RewardRow>(
            `select sr.id, sr.step_id, sr.reward_key,
              rr.id as revision_id, rr.revision_no, rr.reward_type::text as reward_type,
              rr.item_revision_id, ir.name as item_name, rr.amount::text as amount,
              rr.note, rr.is_optimal, rr.confidence::text as confidence,
              rr.source_id, rr.created_at as revision_created_at
         from step_rewards sr
         left join lateral (
           select id, revision_no, reward_type, item_revision_id, amount, note,
                  is_optimal, confidence, source_id, created_at
             from step_reward_revisions
            where step_reward_id = sr.id and is_current = true
            order by revision_no desc
            limit 1
         ) rr on true
         left join item_revisions ir on ir.id = rr.item_revision_id
        where sr.step_id = any($1::uuid[]) and sr.archived_at is null
        order by sr.step_id, sr.reward_key`,
            [stepIds],
          )
        ).rows;
  const edgeResult = await client.pool.query<EdgeRow>(
    `select qe.id, qe.from_quest_id, qf.slug as from_quest_slug,
            qe.to_quest_id, qt.slug as to_quest_slug, qe.relation::text as relation,
            er.id as revision_id, er.revision_no, er.condition,
            er.confidence::text as confidence, er.source_id,
            er.created_at as revision_created_at
       from quest_edges qe
       join quests qf on qf.id = qe.from_quest_id
       join quests qt on qt.id = qe.to_quest_id
       left join lateral (
         select id, revision_no, condition, confidence, source_id, created_at
           from quest_edge_revisions
          where quest_edge_id = qe.id and is_current = true
          order by revision_no desc
          limit 1
       ) er on true
      where (qe.from_quest_id = $1 or qe.to_quest_id = $1)
        and qe.archived_at is null
        and qf.archived_at is null
        and qt.archived_at is null
      order by qe.relation, qf.slug, qt.slug`,
    [questId],
  );
  const conditionsByStep = new Map<string, StepConditionSummary[]>();
  for (const row of conditions) {
    const list = conditionsByStep.get(row.step_id) ?? [];
    list.push(mapConditionRow(row));
    conditionsByStep.set(row.step_id, list);
  }
  const rewardsByStep = new Map<string, StepRewardSummary[]>();
  for (const row of rewards) {
    const list = rewardsByStep.get(row.step_id) ?? [];
    list.push(mapRewardRow(row));
    rewardsByStep.set(row.step_id, list);
  }
  const mappedEdges = edgeResult.rows.map(mapEdgeRow);
  const quest = mapQuestRow(questRow);
  return {
    ...quest,
    steps: stepsResult.rows.map((row) => {
      const step = mapStepRow(row);
      return {
        ...step,
        conditions: conditionsByStep.get(step.id) ?? [],
        rewards: rewardsByStep.get(step.id) ?? [],
      };
    }),
    outgoingEdges: mappedEdges.filter((edge) => edge.fromQuestId === questId),
    incomingEdges: mappedEdges.filter((edge) => edge.toQuestId === questId),
  };
}

export async function createQuest(
  client: DbClient,
  input: QuestCreateInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      if (!(await sourceExists(connection, input.sourceId))) {
        return { ok: false, error: "source_not_found" };
      }
      const result = await connection.query<{ id: string }>(
        `insert into quests (slug, quest_type, side_scope, faction_id, created_at, updated_at)
         values ($1, $2::quest_type, $3::side_scope, $4, now(), now())
         returning id`,
        [input.slug, input.questType, input.sideScope, input.factionId],
      );
      const questId = result.rows[0]!.id;
      const revision = await connection.query<{ id: string; revision_no: number }>(
        `insert into quest_revisions
           (quest_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, title, summary, level_hint)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5, $6, $7)
         returning id, revision_no`,
        [
          questId,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.title,
          input.summary,
          input.levelHint,
        ],
      );
      return {
        ok: true,
        value: {
          id: questId,
          slug: input.slug,
          revisionId: revision.rows[0]!.id,
          revisionNo: revision.rows[0]!.revision_no,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createQuestRevision(
  client: DbClient,
  questId: string,
  input: QuestRevisionInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestRevisionCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await acquireRevisionLock(connection, "quest:" + questId);
      const identity = await connection.query<{ id: string }>(
        "select id from quests where id = $1 and archived_at is null for update",
        [questId],
      );
      if (identity.rows.length === 0) return { ok: false, error: "quest_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from quest_revisions where quest_id = $1 and is_current = true for update",
        [questId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query("update quest_revisions set is_current = false where id = $1", [
          current.rows[0].id,
        ]);
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into quest_revisions
           (quest_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, title, summary, level_hint)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6, $7, $8)
         returning id`,
        [
          questId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.title,
          input.summary,
          input.levelHint,
        ],
      );
      return {
        ok: true,
        value: { id: inserted.rows[0]!.id, revisionNo: next, title: input.title },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createQuestStep(
  client: DbClient,
  questId: string,
  input: QuestStepCreateInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestStepCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await connection.query(
        "select pg_advisory_xact_lock(hashtext('stalcraft.quest.steps'), hashtext($1::text))",
        [questId],
      );
      const quest = await connection.query<{ id: string }>(
        "select id from quests where id = $1 and archived_at is null for update",
        [questId],
      );
      if (quest.rows.length === 0) return { ok: false, error: "quest_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const position = await connection.query<{ next_position: number }>(
        "select coalesce(max(position) + 1, 0)::int as next_position from quest_steps where quest_id = $1 and archived_at is null",
        [questId],
      );
      const inserted = await connection.query<{ id: string; position: number }>(
        `insert into quest_steps (quest_id, step_key, position, created_at, updated_at)
         values ($1, $2, $3, now(), now())
         returning id, position`,
        [questId, input.stepKey, position.rows[0]?.next_position ?? 0],
      );
      const revision = await connection.query<{ id: string }>(
        `insert into quest_step_revisions
           (quest_step_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, title, description, step_type)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5, $6, $7)
         returning id`,
        [
          inserted.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.title,
          input.description,
          input.stepType,
        ],
      );
      return {
        ok: true,
        value: {
          id: inserted.rows[0]!.id,
          questId,
          stepKey: input.stepKey,
          position: inserted.rows[0]!.position,
          revisionId: revision.rows[0]!.id,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

async function wouldCreateDependencyCycle(
  connection: Executor,
  fromQuestId: string,
  toQuestId: string,
): Promise<boolean> {
  const result = await connection.query<{ cycle: boolean }>(
    `with recursive reachable(quest_id) as (
       select $1::uuid
       union
       select qe.to_quest_id
         from quest_edges qe
         join reachable r on qe.from_quest_id = r.quest_id
         join quests q_from on q_from.id = qe.from_quest_id
         join quests q_to on q_to.id = qe.to_quest_id
        where qe.archived_at is null
          and q_from.archived_at is null
          and q_to.archived_at is null
          and qe.relation in ('prerequisite', 'unlocks')
     )
     select exists(select 1 from reachable where quest_id = $2::uuid) as cycle`,
    [toQuestId, fromQuestId],
  );
  return result.rows[0]?.cycle === true;
}

export async function createQuestEdge(
  client: DbClient,
  fromQuestId: string,
  input: QuestEdgeCreateInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestEdgeCreatedRecord>> {
  if (fromQuestId === input.toQuestId) return { ok: false, error: "dependency_cycle" };
  try {
    return await transaction(client, async (connection) => {
      await acquireDependencyGraphLock(connection);
      const quests = await connection.query<{ id: string }>(
        "select id from quests where id = any($1::uuid[]) and archived_at is null",
        [[fromQuestId, input.toQuestId]],
      );
      if (quests.rows.length !== 2) return { ok: false, error: "quest_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      if (
        (input.relation === "prerequisite" || input.relation === "unlocks") &&
        (await wouldCreateDependencyCycle(connection, fromQuestId, input.toQuestId))
      ) {
        return { ok: false, error: "dependency_cycle" };
      }
      const edge = await connection.query<{ id: string }>(
        `insert into quest_edges (from_quest_id, to_quest_id, relation, created_at)
         values ($1, $2, $3::quest_edge_relation, now())
         returning id`,
        [fromQuestId, input.toQuestId, input.relation],
      );
      const revision = await connection.query<{ id: string }>(
        `insert into quest_edge_revisions
           (quest_edge_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, condition)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5::jsonb)
         returning id`,
        [
          edge.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.condition === null ? null : JSON.stringify(input.condition),
        ],
      );
      return {
        ok: true,
        value: {
          id: edge.rows[0]!.id,
          fromQuestId,
          toQuestId: input.toQuestId,
          relation: input.relation,
          revisionId: revision.rows[0]!.id,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createStepCondition(
  client: DbClient,
  stepId: string,
  input: StepConditionCreateInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<StepConditionCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await connection.query(
        "select pg_advisory_xact_lock(hashtext('stalcraft.quest.conditions'), hashtext($1::text))",
        [stepId],
      );
      const step = await connection.query<{ id: string }>(
        "select id from quest_steps where id = $1 and archived_at is null for update",
        [stepId],
      );
      if (step.rows.length === 0) return { ok: false, error: "step_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const identity = await connection.query<{ id: string }>(
        `insert into step_conditions (step_id, condition_key, created_at)
         values ($1, $2, now())
         returning id`,
        [stepId, input.conditionKey],
      );
      const revision = await connection.query<{ id: string }>(
        `insert into step_condition_revisions
           (step_condition_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, condition_type, params, description)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5::condition_type, $6::jsonb, $7)
         returning id`,
        [
          identity.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.conditionType,
          JSON.stringify(input.params),
          input.description,
        ],
      );
      return {
        ok: true,
        value: {
          id: identity.rows[0]!.id,
          stepId,
          conditionKey: input.conditionKey,
          revisionId: revision.rows[0]!.id,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createStepReward(
  client: DbClient,
  stepId: string,
  input: StepRewardCreateInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<StepRewardCreatedRecord>> {
  if (
    (input.rewardType === "item" && input.itemRevisionId === null) ||
    (input.rewardType !== "item" && input.itemRevisionId !== null) ||
    (input.amount !== null && Number(input.amount) <= 0)
  ) {
    return { ok: false, error: "invalid_reference" };
  }
  try {
    return await transaction(client, async (connection) => {
      await connection.query(
        "select pg_advisory_xact_lock(hashtext('stalcraft.quest.rewards'), hashtext($1::text))",
        [stepId],
      );
      const step = await connection.query<{ id: string }>(
        "select id from quest_steps where id = $1 and archived_at is null for update",
        [stepId],
      );
      if (step.rows.length === 0) return { ok: false, error: "step_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const identity = await connection.query<{ id: string }>(
        `insert into step_rewards (step_id, reward_key, created_at)
         values ($1, $2, now())
         returning id`,
        [stepId, input.rewardKey],
      );
      const revision = await connection.query<{ id: string }>(
        `insert into step_reward_revisions
           (step_reward_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, item_revision_id, reward_type, amount, note, is_optimal)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5, $6::reward_type, $7, $8, $9)
         returning id`,
        [
          identity.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.itemRevisionId,
          input.rewardType,
          input.amount,
          input.note,
          input.isOptimal,
        ],
      );
      return {
        ok: true,
        value: {
          id: identity.rows[0]!.id,
          stepId,
          rewardKey: input.rewardKey,
          revisionId: revision.rows[0]!.id,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/** Appends a quest-step revision while preserving the previous text and provenance. */
export async function createQuestStepRevision(
  client: DbClient,
  stepId: string,
  input: QuestStepRevisionInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestRevisionCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await acquireRevisionLock(connection, "quest-step:" + stepId);
      const identity = await connection.query<{ id: string }>(
        "select id from quest_steps where id = $1 and archived_at is null for update",
        [stepId],
      );
      if (identity.rows.length === 0) return { ok: false, error: "step_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from quest_step_revisions where quest_step_id = $1 and is_current = true for update",
        [stepId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query("update quest_step_revisions set is_current = false where id = $1", [
          current.rows[0].id,
        ]);
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into quest_step_revisions
           (quest_step_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, title, description, step_type)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6, $7, $8)
         returning id`,
        [
          stepId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.title,
          input.description,
          input.stepType,
        ],
      );
      return {
        ok: true,
        value: { id: inserted.rows[0]!.id, revisionNo: next, title: input.title },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/** Appends a condition revision; callers cannot edit an existing revision in place. */
export async function createStepConditionRevision(
  client: DbClient,
  conditionId: string,
  input: StepConditionRevisionInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestRevisionCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await acquireRevisionLock(connection, "step-condition:" + conditionId);
      const identity = await connection.query<{ id: string }>(
        "select id from step_conditions where id = $1 and archived_at is null for update",
        [conditionId],
      );
      if (identity.rows.length === 0) return { ok: false, error: "condition_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from step_condition_revisions where step_condition_id = $1 and is_current = true for update",
        [conditionId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query(
          "update step_condition_revisions set is_current = false where id = $1",
          [current.rows[0].id],
        );
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into step_condition_revisions
           (step_condition_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, condition_type, params, description)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6::condition_type, $7::jsonb, $8)
         returning id`,
        [
          conditionId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.conditionType,
          JSON.stringify(input.params),
          input.description,
        ],
      );
      return {
        ok: true,
        value: { id: inserted.rows[0]!.id, revisionNo: next, title: "Условие шага" },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/** Appends a reward revision and validates item-reference semantics at the service boundary. */
export async function createStepRewardRevision(
  client: DbClient,
  rewardId: string,
  input: StepRewardRevisionInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestRevisionCreatedRecord>> {
  if (
    (input.rewardType === "item" && input.itemRevisionId === null) ||
    (input.rewardType !== "item" && input.itemRevisionId !== null) ||
    (input.amount !== null && Number(input.amount) <= 0)
  ) {
    return { ok: false, error: "invalid_reference" };
  }
  try {
    return await transaction(client, async (connection) => {
      await acquireRevisionLock(connection, "step-reward:" + rewardId);
      const identity = await connection.query<{ id: string }>(
        "select id from step_rewards where id = $1 and archived_at is null for update",
        [rewardId],
      );
      if (identity.rows.length === 0) return { ok: false, error: "reward_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from step_reward_revisions where step_reward_id = $1 and is_current = true for update",
        [rewardId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query(
          "update step_reward_revisions set is_current = false where id = $1",
          [current.rows[0].id],
        );
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into step_reward_revisions
           (step_reward_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, item_revision_id, reward_type, amount, note, is_optimal)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6, $7::reward_type, $8, $9, $10)
         returning id`,
        [
          rewardId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.itemRevisionId,
          input.rewardType,
          input.amount,
          input.note,
          input.isOptimal,
        ],
      );
      return {
        ok: true,
        value: { id: inserted.rows[0]!.id, revisionNo: next, title: "Награда шага" },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/** Appends a dependency-condition revision; the identity's directed relation is immutable. */
export async function createQuestEdgeRevision(
  client: DbClient,
  edgeId: string,
  input: QuestEdgeRevisionInput,
  createdBy: string | null = null,
): Promise<QuestMutationResult<QuestRevisionCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await acquireRevisionLock(connection, "quest-edge:" + edgeId);
      const identity = await connection.query<{ id: string }>(
        "select id from quest_edges where id = $1 and archived_at is null for update",
        [edgeId],
      );
      if (identity.rows.length === 0) return { ok: false, error: "edge_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from quest_edge_revisions where quest_edge_id = $1 and is_current = true for update",
        [edgeId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query("update quest_edge_revisions set is_current = false where id = $1", [
          current.rows[0].id,
        ]);
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into quest_edge_revisions
           (quest_edge_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, condition)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6::jsonb)
         returning id`,
        [
          edgeId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.condition === null ? null : JSON.stringify(input.condition),
        ],
      );
      return {
        ok: true,
        value: { id: inserted.rows[0]!.id, revisionNo: next, title: "Зависимость задания" },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}
