import type { DbClient, PgPoolClient } from "@stalcraft/db/client";
import type {
  ChoiceConsequenceCreateInput,
  DialogueConsequenceCreatedRecord,
  ChoiceConsequenceRevisionInput,
  ChoiceConsequenceRevisionSummary,
  DialogueSpeaker,
  DialogueCreateInput,
  DialogueCreatedRecord,
  DialogueDetail,
  DialogueErrorCode,
  DialogueListPage,
  DialogueListQuery,
  DialogueMutationResult,
  DialogueNodeCreateInput,
  DialogueNodeCreatedRecord,
  DialogueNodeRevisionInput,
  DialogueNodeSummary,
  DialogueOptionCreateInput,
  DialogueOptionCreatedRecord,
  DialogueOptionRevisionInput,
  DialogueOptionSummary,
  DialogueRevisionCreatedRecord,
  DialogueSummary,
} from "./types.ts";

type Executor = Pick<PgPoolClient, "query">;
type Timestamp = Date | string;

function iso(value: Timestamp): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function objectValue(value: unknown): Record<string, unknown> | null {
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

function pgInfo(error: unknown): {
  code: string | undefined;
  constraint: string | undefined;
  message: string | undefined;
} | null {
  if (typeof error !== "object" || error === null) return null;
  const row = error as Record<string, unknown>;
  return {
    code: typeof row.code === "string" ? row.code : undefined,
    constraint: typeof row.constraint === "string" ? row.constraint : undefined,
    message: typeof row.message === "string" ? row.message : undefined,
  };
}

function mapPgError(error: unknown): DialogueErrorCode | null {
  const info = pgInfo(error);
  if (!info) return null;
  if (info.code === "23505") {
    if (info.constraint === "dialogue_nodes_dialogue_node_key_uq") return "node_key_conflict";
    if (info.constraint === "dialogue_options_node_option_key_uq") return "option_key_conflict";
    if (info.constraint === "choice_consequences_option_key_uq") return "consequence_key_conflict";
  }
  if (info.code === "23503") {
    const c = info.constraint ?? "";
    if (c.includes("source_id_sources_id_fk")) return "source_not_found";
    if (c.includes("quest_id_quests_id_fk")) return "quest_not_found";
    if (c.includes("step_id_quest_steps_id_fk")) return "step_not_found";
    if (c.includes("next_node_id_dialogue_nodes_id_fk")) return "next_node_not_found";
    if (
      c.includes("target_quest_revision_id_quest_revisions_id_fk") ||
      c.includes("target_step_revision_id_quest_step_revisions_id_fk") ||
      c.includes("target_item_revision_id_item_revisions_id_fk")
    )
      return "target_revision_not_found";
    if (c.includes("node_id_dialogue_nodes_id_fk")) return "node_not_found";
    if (c.includes("option_id_dialogue_options_id_fk")) return "option_not_found";
    if (c.includes("choice_consequence_id_choice_consequences_id_fk"))
      return "consequence_not_found";
  }
  if (info.code === "23514" && info.constraint === "dialogue_option_recommendation_evidence_trg") {
    return "recommendation_evidence_required";
  }
  return null;
}

async function sourceExists(executor: Executor, sourceId: string): Promise<boolean> {
  const result = await executor.query<{ id: string }>("select id from sources where id = $1", [
    sourceId,
  ]);
  return result.rows.length === 1;
}

async function revisionLock(executor: Executor, key: string): Promise<void> {
  await executor.query(
    "select pg_advisory_xact_lock(hashtext('stalcraft.revision'), hashtext($1::text))",
    [key],
  );
}

async function dialogueLock(executor: Executor, dialogueId: string): Promise<void> {
  await executor.query(
    "select pg_advisory_xact_lock(hashtext('stalcraft.dialogue'), hashtext($1::text))",
    [dialogueId],
  );
}

async function validateQuestStepContext(
  executor: Executor,
  questId: string | null,
  stepId: string | null,
): Promise<{ ok: true; questId: string | null } | { ok: false; error: DialogueErrorCode }> {
  let resolvedQuestId = questId;
  if (stepId !== null) {
    const step = await executor.query<{ quest_id: string }>(
      "select quest_id from quest_steps where id = $1 and archived_at is null",
      [stepId],
    );
    const row = step.rows[0];
    if (!row) return { ok: false, error: "step_not_found" };
    if (resolvedQuestId !== null && resolvedQuestId !== row.quest_id) {
      return { ok: false, error: "invalid_reference" };
    }
    resolvedQuestId = row.quest_id;
  }
  if (resolvedQuestId !== null) {
    const quest = await executor.query<{ id: string }>(
      "select id from quests where id = $1 and archived_at is null",
      [resolvedQuestId],
    );
    if (quest.rows.length === 0) return { ok: false, error: "quest_not_found" };
  }
  return { ok: true, questId: resolvedQuestId };
}

async function validateNextNode(
  executor: Executor,
  dialogueId: string,
  nextNodeId: string | null,
): Promise<boolean> {
  if (nextNodeId === null) return true;
  const result = await executor.query<{ id: string }>(
    "select id from dialogue_nodes where id = $1 and dialogue_id = $2 and archived_at is null",
    [nextNodeId, dialogueId],
  );
  return result.rows.length === 1;
}

interface NodeRow {
  readonly id: string;
  readonly dialogue_id: string;
  readonly node_key: string;
  readonly quest_id: string | null;
  readonly quest_slug: string | null;
  readonly step_id: string | null;
  readonly step_key: string | null;
  readonly created_at: Timestamp;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly speaker: string | null;
  readonly npc_name: string | null;
  readonly text: string | null;
  readonly position: number | null;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: Timestamp | null;
}

interface OptionRow {
  readonly id: string;
  readonly node_id: string;
  readonly option_key: string;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly text: string | null;
  readonly position: number | null;
  readonly next_node_id: string | null;
  readonly next_node_key: string | null;
  readonly requirement: unknown;
  readonly is_recommended: boolean | null;
  readonly recommendation_reason: string | null;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: Timestamp | null;
}

interface ConsequenceRow {
  readonly id: string;
  readonly option_id: string;
  readonly consequence_key: string;
  readonly revision_id: string | null;
  readonly revision_no: number | null;
  readonly consequence_type: string | null;
  readonly target_quest_revision_id: string | null;
  readonly target_step_revision_id: string | null;
  readonly target_item_revision_id: string | null;
  readonly params: unknown;
  readonly description: string | null;
  readonly is_positive: boolean | null;
  readonly confidence: string | null;
  readonly source_id: string | null;
  readonly revision_created_at: Timestamp | null;
}

interface ClaimRow {
  readonly id: string;
  readonly option_id: string;
  readonly dialogue_option_revision_id: string;
  readonly supporting_text: string;
  readonly supporting_position: number;
  readonly supporting_next_node_id: string | null;
  readonly supporting_requirement: unknown;
  readonly claim_key: string;
  readonly confidence: string;
  readonly evidence_count: number;
}

function mapNode(row: NodeRow): DialogueNodeSummary {
  return {
    id: row.id,
    nodeKey: row.node_key,
    questId: row.quest_id,
    questSlug: row.quest_slug,
    stepId: row.step_id,
    stepKey: row.step_key,
    createdAt: iso(row.created_at),
    revision:
      row.revision_id === null
        ? null
        : {
            id: row.revision_id,
            revisionNo: Number(row.revision_no),
            speaker: (row.speaker ?? "other") as DialogueSpeaker,
            npcName: row.npc_name,
            text: row.text ?? "",
            position: Number(row.position ?? 0),
            confidence: row.confidence ?? "unconfirmed",
            sourceId: row.source_id ?? "",
            createdAt: iso(row.revision_created_at ?? row.created_at),
          },
    options: [],
  };
}

function mapOption(
  row: OptionRow,
  claims: readonly ClaimRow[],
  consequences: readonly ConsequenceRow[],
): DialogueOptionSummary {
  const optionClaims = claims
    .filter(
      (claim) =>
        claim.option_id === row.id &&
        claim.supporting_text === row.text &&
        Number(claim.supporting_position) === Number(row.position) &&
        claim.supporting_next_node_id === row.next_node_id &&
        JSON.stringify(objectValue(claim.supporting_requirement)) ===
          JSON.stringify(objectValue(row.requirement)),
    )
    .map((claim) => ({
      id: claim.id,
      claimKey: claim.claim_key,
      confidence: claim.confidence,
      evidenceCount: Number(claim.evidence_count),
    }));
  const mappedConsequences = consequences
    .filter((consequence) => consequence.option_id === row.id)
    .map((consequence) => ({
      id: consequence.id,
      consequenceKey: consequence.consequence_key,
      revision:
        consequence.revision_id === null
          ? null
          : {
              id: consequence.revision_id,
              revisionNo: Number(consequence.revision_no),
              consequenceType: (consequence.consequence_type ??
                "other") as ChoiceConsequenceRevisionSummary["consequenceType"],
              targetQuestRevisionId: consequence.target_quest_revision_id,
              targetStepRevisionId: consequence.target_step_revision_id,
              targetItemRevisionId: consequence.target_item_revision_id,
              params: objectValue(consequence.params) ?? {},
              description: consequence.description ?? "",
              isPositive: consequence.is_positive,
              confidence: consequence.confidence ?? "unconfirmed",
              sourceId: consequence.source_id ?? "",
              createdAt: iso(consequence.revision_created_at ?? new Date()),
            },
    }));
  return {
    id: row.id,
    optionKey: row.option_key,
    revision:
      row.revision_id === null
        ? null
        : {
            id: row.revision_id,
            revisionNo: Number(row.revision_no),
            text: row.text ?? "",
            position: Number(row.position ?? 0),
            nextNodeId: row.next_node_id,
            nextNodeKey: row.next_node_key,
            requirement: objectValue(row.requirement),
            isRecommended: row.is_recommended === true,
            recommendationReason: row.recommendation_reason,
            confidence: row.confidence ?? "unconfirmed",
            sourceId: row.source_id ?? "",
            createdAt: iso(row.revision_created_at ?? new Date()),
            supportingClaims: optionClaims,
          },
    consequences: mappedConsequences,
  };
}

/** Owner-only private list of dialogue groups. A dialogue_id is a stable UUID grouping nodes. */
export async function listDialogues(
  client: DbClient,
  query: DialogueListQuery,
): Promise<DialogueListPage> {
  const params: unknown[] = [];
  const filters = ["dn.archived_at is null"];
  if (query.search.length > 0) {
    params.push("%" + query.search + "%");
    filters.push(
      "(q.slug ilike $" +
        params.length +
        " or coalesce(dnr.text, '') ilike $" +
        params.length +
        " or coalesce(dnr.npc_name, '') ilike $" +
        params.length +
        " or dn.node_key ilike $" +
        params.length +
        ")",
    );
  }
  const where = filters.join(" and ");
  const count = await client.pool.query<{ total: number }>(
    `select count(*)::int as total
       from (
         select dn.dialogue_id
           from dialogue_nodes dn
           left join quests q on q.id = dn.quest_id
           left join lateral (
             select text, npc_name
               from dialogue_node_revisions
              where node_id = dn.id and is_current = true
              order by revision_no desc limit 1
           ) dnr on true
          where ${where}
          group by dn.dialogue_id
       ) grouped`,
    params,
  );
  const total = Number(count.rows[0]?.total ?? 0);
  const rows = await client.pool.query<{
    dialogue_id: string;
    quest_id: string | null;
    quest_slug: string | null;
    node_count: number;
    option_count: number;
    updated_at: Timestamp;
    first_line: string | null;
  }>(
    `select dn.dialogue_id,
            min(dn.quest_id::text)::uuid as quest_id,
            min(q.slug) as quest_slug,
            count(distinct dn.id)::int as node_count,
            count(distinct opt.id)::int as option_count,
            max(coalesce(dnr.created_at, dn.created_at)) as updated_at,
            (array_agg(dnr.text order by coalesce(dnr.position, 0), dn.node_key))[1] as first_line
       from dialogue_nodes dn
       left join quests q on q.id = dn.quest_id
       left join lateral (
         select text, npc_name, position, created_at
           from dialogue_node_revisions
          where node_id = dn.id and is_current = true
          order by revision_no desc limit 1
       ) dnr on true
       left join dialogue_options opt on opt.node_id = dn.id and opt.archived_at is null
      where ${where}
      group by dn.dialogue_id
      order by max(coalesce(dnr.created_at, dn.created_at)) desc, dn.dialogue_id desc
      limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, query.pageSize, (query.page - 1) * query.pageSize],
  );
  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
  return {
    generatedAt: new Date().toISOString(),
    query,
    total,
    totalPages,
    items: rows.rows.map((row): DialogueSummary => ({
      dialogueId: row.dialogue_id,
      questId: row.quest_id,
      questSlug: row.quest_slug,
      nodeCount: Number(row.node_count),
      optionCount: Number(row.option_count),
      updatedAt: iso(row.updated_at),
      firstLine: row.first_line,
    })),
  };
}

/** Loads a grouped dialogue, ordered node/option revisions, consequences and evidence claims. */
export async function getDialogue(
  client: DbClient,
  dialogueId: string,
): Promise<DialogueDetail | null> {
  const nodeResult = await client.pool.query<NodeRow>(
    `select dn.id, dn.dialogue_id, dn.node_key, dn.quest_id, q.slug as quest_slug,
            dn.step_id, qs.step_key, dn.created_at,
            nr.id as revision_id, nr.revision_no, nr.speaker::text as speaker,
            nr.npc_name, nr.text, nr.position, nr.confidence::text as confidence,
            nr.source_id, nr.created_at as revision_created_at
       from dialogue_nodes dn
       left join quests q on q.id = dn.quest_id
       left join quest_steps qs on qs.id = dn.step_id
       left join lateral (
         select id, revision_no, speaker, npc_name, text, position, confidence, source_id, created_at
           from dialogue_node_revisions
          where node_id = dn.id and is_current = true
          order by revision_no desc limit 1
       ) nr on true
      where dn.dialogue_id = $1 and dn.archived_at is null
      order by coalesce(nr.position, 0), dn.node_key, dn.id`,
    [dialogueId],
  );
  if (nodeResult.rows.length === 0) return null;
  const nodeIds = nodeResult.rows.map((row) => row.id);
  const optionRows = (
    await client.pool.query<OptionRow>(
      `select o.id, o.node_id, o.option_key,
            r.id as revision_id, r.revision_no, r.text, r.position, r.next_node_id,
            next_node.node_key as next_node_key, r.requirement, r.is_recommended,
            r.recommendation_reason, r.confidence::text as confidence, r.source_id,
            r.created_at as revision_created_at
       from dialogue_options o
       left join lateral (
         select id, revision_no, text, position, next_node_id, requirement, is_recommended,
                recommendation_reason, confidence, source_id, created_at
           from dialogue_option_revisions
          where option_id = o.id and is_current = true
          order by revision_no desc limit 1
       ) r on true
       left join dialogue_nodes next_node on next_node.id = r.next_node_id
      where o.node_id = any($1::uuid[]) and o.archived_at is null
      order by o.node_id, coalesce(r.position, 0), o.option_key`,
      [nodeIds],
    )
  ).rows;
  const optionIds = optionRows.map((row) => row.id);
  const consequenceRows: ConsequenceRow[] =
    optionIds.length === 0
      ? []
      : (
          await client.pool.query<ConsequenceRow>(
            `select c.id, c.option_id, c.consequence_key,
                    r.id as revision_id, r.revision_no, r.consequence_type::text as consequence_type,
                    r.target_quest_revision_id, r.target_step_revision_id, r.target_item_revision_id,
                    r.params, r.description, r.is_positive, r.confidence::text as confidence,
                    r.source_id, r.created_at as revision_created_at
               from choice_consequences c
               left join lateral (
                 select id, revision_no, consequence_type, target_quest_revision_id,
                        target_step_revision_id, target_item_revision_id, params, description,
                        is_positive, confidence, source_id, created_at
                   from choice_consequence_revisions
                  where choice_consequence_id = c.id and is_current = true
                  order by revision_no desc limit 1
               ) r on true
              where c.option_id = any($1::uuid[]) and c.archived_at is null
              order by c.option_id, c.consequence_key`,
            [optionIds],
          )
        ).rows;
  const claimRows: ClaimRow[] =
    optionIds.length === 0
      ? []
      : (
          await client.pool.query<ClaimRow>(
            `select c.id, supporting.option_id, c.dialogue_option_revision_id,
                    supporting.text as supporting_text, supporting.position as supporting_position,
                    supporting.next_node_id as supporting_next_node_id,
                    supporting.requirement as supporting_requirement,
                    c.claim_key, c.confidence::text as confidence,
                    count(cs.id)::int as evidence_count
               from claims c
               join dialogue_option_revisions supporting
                 on supporting.id = c.dialogue_option_revision_id
               left join claim_sources cs on cs.claim_id = c.id
              where supporting.option_id = any($1::uuid[])
              group by c.id, supporting.option_id, supporting.text, supporting.position,
                       supporting.next_node_id, supporting.requirement
              order by c.created_at desc, c.id desc`,
            [optionIds],
          )
        ).rows;
  const nodes = nodeResult.rows.map((row) => {
    const node = mapNode(row);
    return {
      ...node,
      options: optionRows
        .filter((option) => option.node_id === node.id)
        .map((option) => mapOption(option, claimRows, consequenceRows)),
    };
  });
  const quest = nodeResult.rows.find((row) => row.quest_id !== null);
  return {
    dialogueId,
    questId: quest?.quest_id ?? null,
    questSlug: quest?.quest_slug ?? null,
    nodes,
  };
}

export async function createDialogue(
  client: DbClient,
  input: DialogueCreateInput,
  createdBy: string | null = null,
): Promise<DialogueMutationResult<DialogueCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      const context = await validateQuestStepContext(connection, input.questId, input.stepId);
      if (!context.ok) return context;
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const idResult = await connection.query<{ dialogue_id: string }>(
        "select uuidv7()::text as dialogue_id",
      );
      const dialogueId = idResult.rows[0]!.dialogue_id;
      await dialogueLock(connection, dialogueId);
      const node = await connection.query<{ id: string }>(
        `insert into dialogue_nodes (dialogue_id, quest_id, step_id, node_key, created_at)
         values ($1, $2, $3, $4, now()) returning id`,
        [dialogueId, context.questId, input.stepId, input.nodeKey],
      );
      const revision = await connection.query<{ id: string; revision_no: number }>(
        `insert into dialogue_node_revisions
           (node_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, speaker, npc_name, text, position)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5::text, $6, $7, $8)
         returning id, revision_no`,
        [
          node.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.speaker,
          input.npcName,
          input.text,
          input.position,
        ],
      );
      return {
        ok: true,
        value: {
          dialogueId,
          nodeId: node.rows[0]!.id,
          nodeKey: input.nodeKey,
          revisionId: revision.rows[0]!.id,
          revisionNo: revision.rows[0]!.revision_no,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createDialogueNode(
  client: DbClient,
  dialogueId: string,
  input: DialogueNodeCreateInput,
  createdBy: string | null = null,
): Promise<DialogueMutationResult<DialogueNodeCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await dialogueLock(connection, dialogueId);
      const group = await connection.query<{ quest_id: string | null }>(
        "select quest_id from dialogue_nodes where dialogue_id = $1 and archived_at is null order by created_at limit 1",
        [dialogueId],
      );
      if (group.rows.length === 0) return { ok: false, error: "not_found" };
      const context = await validateQuestStepContext(
        connection,
        group.rows[0]!.quest_id,
        input.stepId,
      );
      if (!context.ok) return context;
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const node = await connection.query<{ id: string }>(
        `insert into dialogue_nodes (dialogue_id, quest_id, step_id, node_key, created_at)
         values ($1, $2, $3, $4, now()) returning id`,
        [dialogueId, context.questId, input.stepId, input.nodeKey],
      );
      const revision = await connection.query<{ id: string }>(
        `insert into dialogue_node_revisions
           (node_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, speaker, npc_name, text, position)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5::text, $6, $7, $8)
         returning id`,
        [
          node.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.speaker,
          input.npcName,
          input.text,
          input.position,
        ],
      );
      return {
        ok: true,
        value: {
          dialogueId,
          nodeId: node.rows[0]!.id,
          nodeKey: input.nodeKey,
          revisionId: revision.rows[0]!.id,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createDialogueNodeRevision(
  client: DbClient,
  nodeId: string,
  input: DialogueNodeRevisionInput,
  createdBy: string | null = null,
): Promise<DialogueMutationResult<DialogueRevisionCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await revisionLock(connection, "dialogue-node:" + nodeId);
      const node = await connection.query<{ id: string }>(
        "select id from dialogue_nodes where id = $1 and archived_at is null for update",
        [nodeId],
      );
      if (node.rows.length === 0) return { ok: false, error: "node_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from dialogue_node_revisions where node_id = $1 and is_current = true for update",
        [nodeId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query(
          "update dialogue_node_revisions set is_current = false where id = $1",
          [current.rows[0].id],
        );
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into dialogue_node_revisions
           (node_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, speaker, npc_name, text, position)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6::text, $7, $8, $9)
         returning id`,
        [
          nodeId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.speaker,
          input.npcName,
          input.text,
          input.position,
        ],
      );
      return { ok: true, value: { id: inserted.rows[0]!.id, revisionNo: next } };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createDialogueOption(
  client: DbClient,
  nodeId: string,
  input: DialogueOptionCreateInput,
  createdBy: string | null = null,
): Promise<DialogueMutationResult<DialogueOptionCreatedRecord>> {
  if (input.isRecommended) return { ok: false, error: "recommendation_evidence_required" };
  try {
    return await transaction(client, async (connection) => {
      const node = await connection.query<{ id: string; dialogue_id: string }>(
        "select id, dialogue_id from dialogue_nodes where id = $1 and archived_at is null for update",
        [nodeId],
      );
      if (node.rows.length === 0) return { ok: false, error: "node_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      if (!(await validateNextNode(connection, node.rows[0]!.dialogue_id, input.nextNodeId))) {
        return { ok: false, error: "next_node_not_found" };
      }
      const option = await connection.query<{ id: string }>(
        "insert into dialogue_options (node_id, option_key, created_at) values ($1, $2, now()) returning id",
        [nodeId, input.optionKey],
      );
      const revision = await connection.query<{ id: string }>(
        `insert into dialogue_option_revisions
           (option_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, text, position, next_node_id, requirement,
            is_recommended, recommendation_reason)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5, $6, $7, $8::jsonb, false, null)
         returning id`,
        [
          option.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.text,
          input.position,
          input.nextNodeId,
          input.requirement === null ? null : JSON.stringify(input.requirement),
        ],
      );
      return {
        ok: true,
        value: {
          id: option.rows[0]!.id,
          nodeId,
          optionKey: input.optionKey,
          revisionId: revision.rows[0]!.id,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/**
 * A recommended revision must preserve the option's exact text, position,
 * next-node and requirement semantics from an earlier revision that has a
 * verified_official/verified_multi claim with append-only evidence.
 */
export async function createDialogueOptionRevision(
  client: DbClient,
  optionId: string,
  input: DialogueOptionRevisionInput,
  createdBy: string | null = null,
): Promise<DialogueMutationResult<DialogueRevisionCreatedRecord>> {
  try {
    return await transaction(client, async (connection) => {
      await revisionLock(connection, "dialogue-option:" + optionId);
      const option = await connection.query<{ id: string; node_id: string; dialogue_id: string }>(
        `select o.id, o.node_id, n.dialogue_id
           from dialogue_options o
           join dialogue_nodes n on n.id = o.node_id
          where o.id = $1 and o.archived_at is null and n.archived_at is null
          for update of o`,
        [optionId],
      );
      const identity = option.rows[0];
      if (!identity) return { ok: false, error: "option_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      if (!(await validateNextNode(connection, identity.dialogue_id, input.nextNodeId))) {
        return { ok: false, error: "next_node_not_found" };
      }
      if (input.isRecommended) {
        const supported = await connection.query<{ id: string }>(
          `select c.id
             from claims c
             join dialogue_option_revisions supporting
               on supporting.id = c.dialogue_option_revision_id
            where supporting.option_id = $1
              and supporting.text = $2
              and supporting.position = $3
              and supporting.next_node_id is not distinct from $4::uuid
              and supporting.requirement is not distinct from $5::jsonb
              and c.confidence in ('verified_official', 'verified_multi')
              and exists (select 1 from claim_sources cs where cs.claim_id = c.id)
            limit 1`,
          [
            optionId,
            input.text,
            input.position,
            input.nextNodeId,
            input.requirement === null ? null : JSON.stringify(input.requirement),
          ],
        );
        if (supported.rows.length === 0) {
          return { ok: false, error: "recommendation_evidence_required" };
        }
        if (!input.recommendationReason || input.recommendationReason.trim().length < 10) {
          return { ok: false, error: "invalid_reference" };
        }
      }
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from dialogue_option_revisions where option_id = $1 and is_current = true for update",
        [optionId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query(
          "update dialogue_option_revisions set is_current = false where id = $1",
          [current.rows[0].id],
        );
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into dialogue_option_revisions
           (option_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, text, position, next_node_id, requirement,
            is_recommended, recommendation_reason)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6, $7, $8, $9::jsonb, $10, $11)
         returning id`,
        [
          optionId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.text,
          input.position,
          input.nextNodeId,
          input.requirement === null ? null : JSON.stringify(input.requirement),
          input.isRecommended,
          input.isRecommended ? input.recommendationReason : null,
        ],
      );
      return { ok: true, value: { id: inserted.rows[0]!.id, revisionNo: next } };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createChoiceConsequence(
  client: DbClient,
  optionId: string,
  input: ChoiceConsequenceCreateInput,
  createdBy: string | null = null,
): Promise<DialogueMutationResult<DialogueConsequenceCreatedRecord>> {
  const targets = [
    input.targetQuestRevisionId,
    input.targetStepRevisionId,
    input.targetItemRevisionId,
  ].filter((value) => value !== null);
  if (targets.length > 1) return { ok: false, error: "invalid_reference" };
  try {
    return await transaction(client, async (connection) => {
      const option = await connection.query<{ id: string }>(
        "select id from dialogue_options where id = $1 and archived_at is null for update",
        [optionId],
      );
      if (option.rows.length === 0) return { ok: false, error: "option_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const consequence = await connection.query<{ id: string }>(
        "insert into choice_consequences (option_id, consequence_key, created_at) values ($1, $2, now()) returning id",
        [optionId, input.consequenceKey],
      );
      const revision = await connection.query<{ id: string }>(
        `insert into choice_consequence_revisions
           (choice_consequence_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, consequence_type, target_quest_revision_id,
            target_step_revision_id, target_item_revision_id, params, description, is_positive)
         values ($1, 1, 'unconfirmed', $2, $3, $4, true, now(), $5::consequence_type,
                 $6, $7, $8, $9::jsonb, $10, $11)
         returning id`,
        [
          consequence.rows[0]!.id,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.consequenceType,
          input.targetQuestRevisionId,
          input.targetStepRevisionId,
          input.targetItemRevisionId,
          JSON.stringify(input.params),
          input.description,
          input.isPositive,
        ],
      );
      return {
        ok: true,
        value: {
          id: consequence.rows[0]!.id,
          optionId,
          consequenceKey: input.consequenceKey,
          revisionId: revision.rows[0]!.id,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function createChoiceConsequenceRevision(
  client: DbClient,
  consequenceId: string,
  input: ChoiceConsequenceRevisionInput,
  createdBy: string | null = null,
): Promise<DialogueMutationResult<DialogueRevisionCreatedRecord>> {
  const targets = [
    input.targetQuestRevisionId,
    input.targetStepRevisionId,
    input.targetItemRevisionId,
  ].filter((value) => value !== null);
  if (targets.length > 1) return { ok: false, error: "invalid_reference" };
  try {
    return await transaction(client, async (connection) => {
      await revisionLock(connection, "choice-consequence:" + consequenceId);
      const identity = await connection.query<{ id: string }>(
        "select id from choice_consequences where id = $1 and archived_at is null for update",
        [consequenceId],
      );
      if (identity.rows.length === 0) return { ok: false, error: "consequence_not_found" };
      if (!(await sourceExists(connection, input.sourceId)))
        return { ok: false, error: "source_not_found" };
      const current = await connection.query<{ id: string; revision_no: number }>(
        "select id, revision_no from choice_consequence_revisions where choice_consequence_id = $1 and is_current = true for update",
        [consequenceId],
      );
      const next = Number(current.rows[0]?.revision_no ?? 0) + 1;
      if (current.rows[0]) {
        await connection.query(
          "update choice_consequence_revisions set is_current = false where id = $1",
          [current.rows[0].id],
        );
      }
      const inserted = await connection.query<{ id: string }>(
        `insert into choice_consequence_revisions
           (choice_consequence_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, consequence_type, target_quest_revision_id,
            target_step_revision_id, target_item_revision_id, params, description, is_positive)
         values ($1, $2, 'unconfirmed', $3, $4, $5, true, now(), $6::consequence_type,
                 $7, $8, $9, $10::jsonb, $11, $12)
         returning id`,
        [
          consequenceId,
          next,
          input.sourceId,
          input.changeSummary,
          createdBy,
          input.consequenceType,
          input.targetQuestRevisionId,
          input.targetStepRevisionId,
          input.targetItemRevisionId,
          JSON.stringify(input.params),
          input.description,
          input.isPositive,
        ],
      );
      return { ok: true, value: { id: inserted.rows[0]!.id, revisionNo: next } };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}
