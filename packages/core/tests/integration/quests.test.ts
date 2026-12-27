import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  createQuest,
  createQuestEdge,
  createQuestEdgeRevision,
  createQuestRevision,
  createQuestStep,
  createQuestStepRevision,
  createStepCondition,
  createStepConditionRevision,
  createStepReward,
  createStepRewardRevision,
  getQuest,
  listQuests,
  type QuestCreateInput,
} from "../../src/index.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;
let sourceId: string;

function questInput(slug: string, title: string): QuestCreateInput {
  return {
    slug,
    questType: "main",
    sideScope: "any",
    factionId: null,
    title,
    summary: title + " summary",
    levelHint: null,
    sourceId,
    changeSummary: "T-302 integration fixture",
  };
}

beforeAll(async () => {
  client = await createTestClient();
  await resetTestDatabase(client);
  await applyMigrations(client);
  const seed = await client.pool.query<{ id: string }>(
    "select id::text as id from sources where code = 'manual_owner_observation'",
  );
  const row = seed.rows[0];
  if (!row) throw new Error("manual_owner_observation source missing");
  sourceId = row.id;
});

afterAll(async () => {
  await closeDbClient(client);
});

describe("T-302 quest management services on PostgreSQL 18", () => {
  it("creates quests, source-linked immutable revisions, ordered steps, conditions, rewards and dependencies", async () => {
    const questAResult = await createQuest(client, questInput("t302-quest-a", "Quest A"));
    const questBResult = await createQuest(client, questInput("t302-quest-b", "Quest B"));
    const questCResult = await createQuest(client, questInput("t302-quest-c", "Quest C"));
    expect(questAResult.ok).toBe(true);
    expect(questBResult.ok).toBe(true);
    expect(questCResult.ok).toBe(true);
    if (!questAResult.ok || !questBResult.ok || !questCResult.ok) return;

    const questA = questAResult.value;
    const questB = questBResult.value;
    const questC = questCResult.value;
    expect(questA.revisionNo).toBe(1);

    const firstStep = await createQuestStep(client, questA.id, {
      stepKey: "talk-to-guide",
      title: "Talk to the guide",
      description: "Find the guide and talk to them.",
      stepType: "talk",
      sourceId,
      changeSummary: "Initial step",
    });
    const secondStep = await createQuestStep(client, questA.id, {
      stepKey: "collect-key",
      title: "Collect the key",
      description: "Find the key.",
      stepType: "collect",
      sourceId,
      changeSummary: "Second step",
    });
    expect(firstStep.ok).toBe(true);
    expect(secondStep.ok).toBe(true);
    if (!firstStep.ok || !secondStep.ok) return;
    expect(firstStep.value.position).toBe(0);
    expect(secondStep.value.position).toBe(1);

    const condition = await createStepCondition(client, firstStep.value.id, {
      conditionKey: "has-entry-pass",
      conditionType: "has_item",
      params: { itemSlug: "entry-pass" },
      description: "Possess an entry pass.",
      sourceId,
      changeSummary: "Initial condition",
    });
    expect(condition.ok).toBe(true);
    if (!condition.ok) return;

    const reward = await createStepReward(client, firstStep.value.id, {
      rewardKey: "completion-currency",
      rewardType: "currency",
      itemRevisionId: null,
      amount: "250",
      note: "Quest completion reward",
      isOptimal: true,
      sourceId,
      changeSummary: "Initial reward",
    });
    expect(reward.ok).toBe(true);
    if (!reward.ok) return;

    const invalidItemReward = await createStepReward(client, firstStep.value.id, {
      rewardKey: "invalid-item-reward",
      rewardType: "item",
      itemRevisionId: null,
      amount: "1",
      note: null,
      isOptimal: false,
      sourceId,
      changeSummary: "Must not be persisted",
    });
    expect(invalidItemReward).toEqual({ ok: false, error: "invalid_reference" });

    const edgeAB = await createQuestEdge(client, questA.id, {
      toQuestId: questB.id,
      relation: "prerequisite",
      condition: { faction: "stalker" },
      sourceId,
      changeSummary: "A is required before B",
    });
    const edgeBC = await createQuestEdge(client, questB.id, {
      toQuestId: questC.id,
      relation: "unlocks",
      condition: null,
      sourceId,
      changeSummary: "B unlocks C",
    });
    expect(edgeAB.ok).toBe(true);
    expect(edgeBC.ok).toBe(true);

    const wouldCycle = await createQuestEdge(client, questC.id, {
      toQuestId: questA.id,
      relation: "prerequisite",
      condition: null,
      sourceId,
      changeSummary: "Must be rejected",
    });
    expect(wouldCycle).toEqual({ ok: false, error: "dependency_cycle" });

    const excludes = await createQuestEdge(client, questC.id, {
      toQuestId: questA.id,
      relation: "excludes",
      condition: null,
      sourceId,
      changeSummary: "Non-dependency relation",
    });
    expect(excludes.ok).toBe(true);

    const questRevision = await createQuestRevision(client, questA.id, {
      title: "Quest A updated",
      summary: "Updated summary",
      levelHint: "1000+",
      sourceId,
      changeSummary: "Corrected quest instructions",
    });
    expect(questRevision.ok).toBe(true);
    if (!questRevision.ok) return;
    expect(questRevision.value.revisionNo).toBe(2);

    const stepRevision = await createQuestStepRevision(client, firstStep.value.id, {
      title: "Talk to the quartermaster",
      description: "Talk to the quartermaster instead of the guide.",
      stepType: "talk",
      sourceId,
      changeSummary: "NPC corrected",
    });
    expect(stepRevision.ok).toBe(true);
    if (!stepRevision.ok) return;
    expect(stepRevision.value.revisionNo).toBe(2);

    const conditionRevision = await createStepConditionRevision(client, condition.value.id, {
      conditionType: "has_item",
      params: { itemSlug: "updated-entry-pass" },
      description: "The updated pass is required.",
      sourceId,
      changeSummary: "Corrected item slug",
    });
    expect(conditionRevision.ok).toBe(true);
    if (!conditionRevision.ok) return;
    expect(conditionRevision.value.revisionNo).toBe(2);

    const rewardRevision = await createStepRewardRevision(client, reward.value.id, {
      rewardType: "currency",
      itemRevisionId: null,
      amount: "300",
      note: "Updated currency amount",
      isOptimal: true,
      sourceId,
      changeSummary: "Reward amount updated",
    });
    expect(rewardRevision.ok).toBe(true);
    if (!rewardRevision.ok) return;
    expect(rewardRevision.value.revisionNo).toBe(2);

    if (edgeAB.ok) {
      const edgeRevision = await createQuestEdgeRevision(client, edgeAB.value.id, {
        condition: { faction: "bandit" },
        sourceId,
        changeSummary: "Dependency condition updated",
      });
      expect(edgeRevision.ok).toBe(true);
      if (edgeRevision.ok) expect(edgeRevision.value.revisionNo).toBe(2);
    }

    const historical = await client.pool.query<{
      revision_no: number;
      title: string;
      is_current: boolean;
      confidence: string;
    }>(
      `select revision_no, title, is_current, confidence::text as confidence
         from quest_revisions
        where quest_id = $1
        order by revision_no`,
      [questA.id],
    );
    expect(historical.rows).toEqual([
      { revision_no: 1, title: "Quest A", is_current: false, confidence: "unconfirmed" },
      { revision_no: 2, title: "Quest A updated", is_current: true, confidence: "unconfirmed" },
    ]);

    const detail = await getQuest(client, questA.id);
    expect(detail?.revision?.title).toBe("Quest A updated");
    expect(detail?.steps).toHaveLength(2);
    expect(detail?.steps[0]?.revision?.title).toBe("Talk to the quartermaster");
    expect(detail?.steps[0]?.conditions[0]?.revision?.params).toEqual({
      itemSlug: "updated-entry-pass",
    });
    expect(detail?.steps[0]?.rewards[0]?.revision?.amount).toBe("300");
    expect(detail?.outgoingEdges).toHaveLength(1);
    expect(detail?.outgoingEdges[0]?.revision?.condition).toEqual({ faction: "bandit" });

    const list = await listQuests(client, { search: "updated", page: 1, pageSize: 20 });
    expect(list.total).toBe(1);
    expect(list.items[0]?.id).toBe(questA.id);
  });

  it("rejects missing source references and does not create orphan identities", async () => {
    const result = await createQuest(client, {
      ...questInput("t302-missing-source", "Missing source"),
      sourceId: "0199f0a0-0000-7000-8000-000000009999",
    });
    expect(result).toEqual({ ok: false, error: "source_not_found" });
    const identity = await client.pool.query(
      "select id from quests where slug = 't302-missing-source'",
    );
    expect(identity.rows).toHaveLength(0);
  });
});
