import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  createChoiceConsequence,
  createChoiceConsequenceRevision,
  createClaim,
  createDialogue,
  createDialogueNode,
  createDialogueNodeRevision,
  createDialogueOption,
  createDialogueOptionRevision,
  getDialogue,
  listDialogues,
  reviewClaim,
  type ClaimCreateInput,
  type ClaimReviewInput,
  type ClaimReviewContext,
  type DialogueCreateInput,
} from "../../src/index.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;
const SOURCE_ID = "0199f0a0-0000-7000-8000-000000008101";
const REVIEWER_ID = "0199f0a0-0000-7000-8000-000000008201";

function nodeInput(overrides: Partial<DialogueCreateInput> = {}): DialogueCreateInput {
  return {
    questId: null,
    stepId: null,
    nodeKey: "intro",
    speaker: "npc",
    npcName: "Quartermaster",
    text: "Welcome. What do you need?",
    position: 0,
    sourceId: SOURCE_ID,
    changeSummary: "T-303 integration fixture",
    ...overrides,
  };
}

function reviewInput(evidenceIds: readonly string[]): ClaimReviewInput {
  return {
    decision: "confirm",
    confidence: "verified_official",
    reason: "Synthetic T-303 fixture review: official source checked and criteria confirmed.",
    hasValue: false,
    value: undefined,
    evidenceIds,
    criteriaConfirmed: true,
    independenceConfirmed: false,
    noContradictionConfirmed: false,
    gameChangeConfirmed: false,
    clearNeedsReview: false,
  };
}

function reviewContext(): ClaimReviewContext {
  return { reviewerAccountId: REVIEWER_ID, requestId: null };
}

beforeAll(async () => {
  client = await createTestClient();
  await resetTestDatabase(client);
  await applyMigrations(client);

  const seed = await client.pool.query<{ id: string }>(
    "select id::text as id from sources where code = 'manual_owner_observation'",
  );
  expect(seed.rows).toHaveLength(1);

  await client.pool.query(
    `insert into sources
       (id, code, title, url, source_type, tier, fetch_config, is_active, created_at, updated_at)
     values ($1, 't303_fixture_official', 'T-303 official fixture', 'https://example.invalid/t303-official',
             'official_site', 0, '{}'::jsonb, true, now(), now())`,
    [SOURCE_ID],
  );
  await client.pool.query(
    `insert into accounts
       (id, email, password_hash, display_name, created_at, updated_at)
     values ($1, 't303-reviewer@example.invalid', 'fixture-password-hash', 'T-303 Reviewer', now(), now())`,
    [REVIEWER_ID],
  );
});

afterAll(async () => {
  if (client) await closeDbClient(client);
});

describe("T-303 dialogue services on PostgreSQL 18", () => {
  it("creates and reads a dialogue tree with immutable node, option and consequence revisions", async () => {
    const created = await createDialogue(client, nodeInput());
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const second = await createDialogueNode(client, created.value.dialogueId, {
      nodeKey: "ask-about-work",
      stepId: null,
      speaker: "npc",
      npcName: "Quartermaster",
      text: "I have a task for you.",
      position: 1,
      sourceId: SOURCE_ID,
      changeSummary: "Second node",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const firstOption = await createDialogueOption(client, created.value.nodeId, {
      optionKey: "ask-for-task",
      text: "Do you have any work?",
      position: 0,
      nextNodeId: second.value.nodeId,
      requirement: null,
      isRecommended: false,
      recommendationReason: null,
      sourceId: SOURCE_ID,
      changeSummary: "First option",
    });
    expect(firstOption.ok).toBe(true);
    if (!firstOption.ok) return;

    const foreignDialogue = await createDialogue(
      client,
      nodeInput({
        nodeKey: "foreign-start",
        text: "A separate dialogue group.",
      }),
    );
    expect(foreignDialogue.ok).toBe(true);
    if (!foreignDialogue.ok) return;

    const foreignNext = await createDialogueOption(client, created.value.nodeId, {
      optionKey: "invalid-foreign-transition",
      text: "Jump to another conversation.",
      position: 1,
      nextNodeId: foreignDialogue.value.nodeId,
      requirement: null,
      isRecommended: false,
      recommendationReason: null,
      sourceId: SOURCE_ID,
      changeSummary: "Must be rejected",
    });
    expect(foreignNext).toEqual({ ok: false, error: "next_node_not_found" });

    const nodeRevision = await createDialogueNodeRevision(client, created.value.nodeId, {
      speaker: "npc",
      npcName: "Quartermaster",
      text: "Welcome back. What do you need?",
      position: 0,
      sourceId: SOURCE_ID,
      changeSummary: "Corrected greeting",
    });
    expect(nodeRevision.ok).toBe(true);
    if (nodeRevision.ok) expect(nodeRevision.value.revisionNo).toBe(2);

    const consequence = await createChoiceConsequence(client, firstOption.value.id, {
      consequenceKey: "reputation-change",
      consequenceType: "reputation",
      targetQuestRevisionId: null,
      targetStepRevisionId: null,
      targetItemRevisionId: null,
      params: { amount: 25, faction: "stalker" },
      description: "Reputation changes after accepting the task.",
      isPositive: true,
      sourceId: SOURCE_ID,
      changeSummary: "Initial consequence",
    });
    expect(consequence.ok).toBe(true);
    if (!consequence.ok) return;

    expect(
      await createChoiceConsequence(client, firstOption.value.id, {
        consequenceKey: "invalid-unlock-without-target",
        consequenceType: "quest_unlock",
        targetQuestRevisionId: null,
        targetStepRevisionId: null,
        targetItemRevisionId: null,
        params: {},
        description: "This unlock has no target and must be rejected.",
        isPositive: true,
        sourceId: SOURCE_ID,
        changeSummary: "T-307 service validation test",
      }),
    ).toEqual({ ok: false, error: "invalid_consequence_target" });

    const consequenceRevision = await createChoiceConsequenceRevision(
      client,
      consequence.value.id,
      {
        consequenceType: "reputation",
        targetQuestRevisionId: null,
        targetStepRevisionId: null,
        targetItemRevisionId: null,
        params: { amount: 30, faction: "stalker" },
        description: "Updated reputation consequence.",
        isPositive: true,
        sourceId: SOURCE_ID,
        changeSummary: "Adjusted reputation amount",
      },
    );
    expect(consequenceRevision.ok).toBe(true);
    if (!consequenceRevision.ok) return;
    expect(consequenceRevision.value.revisionNo).toBe(2);

    expect(
      await createChoiceConsequenceRevision(client, consequence.value.id, {
        consequenceType: "item",
        targetQuestRevisionId: null,
        targetStepRevisionId: null,
        targetItemRevisionId: null,
        params: {},
        description: "An item consequence without an item target must be rejected.",
        isPositive: true,
        sourceId: SOURCE_ID,
        changeSummary: "T-307 service revision validation test",
      }),
    ).toEqual({ ok: false, error: "invalid_consequence_target" });

    const detail = await getDialogue(client, created.value.dialogueId);
    expect(detail?.nodes).toHaveLength(2);
    expect(detail?.nodes[0]?.revision?.text).toBe("Welcome back. What do you need?");
    expect(detail?.nodes[0]?.options).toHaveLength(1);
    expect(detail?.nodes[0]?.options[0]?.revision?.text).toBe("Do you have any work?");
    expect(detail?.nodes[0]?.options[0]?.revision?.nextNodeId).toBe(second.value.nodeId);
    expect(detail?.nodes[0]?.options[0]?.consequences[0]?.revision?.params).toEqual({
      amount: 30,
      faction: "stalker",
    });

    const nodeHistory = await client.pool.query<{
      revision_no: number;
      text: string;
      is_current: boolean;
    }>(
      `select revision_no, text, is_current
         from dialogue_node_revisions
        where node_id = $1 order by revision_no`,
      [created.value.nodeId],
    );
    expect(nodeHistory.rows).toEqual([
      { revision_no: 1, text: "Welcome. What do you need?", is_current: false },
      { revision_no: 2, text: "Welcome back. What do you need?", is_current: true },
    ]);

    const list = await listDialogues(client, { search: "Quartermaster", page: 1, pageSize: 20 });
    expect(list.total).toBe(2);
    expect(list.items.some((item) => item.dialogueId === created.value.dialogueId)).toBe(true);
  });

  it("requires a verified official claim with evidence before a choice can be recommended", async () => {
    const dialogue = await createDialogue(
      client,
      nodeInput({
        nodeKey: "recommendation-intro",
        text: "A choice should only be recommended with proof.",
      }),
    );
    expect(dialogue.ok).toBe(true);
    if (!dialogue.ok) return;

    const option = await createDialogueOption(client, dialogue.value.nodeId, {
      optionKey: "verified-choice",
      text: "Take the confirmed route.",
      position: 0,
      nextNodeId: null,
      requirement: { faction: "stalker" },
      isRecommended: false,
      recommendationReason: null,
      sourceId: SOURCE_ID,
      changeSummary: "Initial option",
    });
    expect(option.ok).toBe(true);
    if (!option.ok) return;

    const firstRevision = await client.pool.query<{ id: string }>(
      "select id from dialogue_option_revisions where option_id = $1 and is_current = true",
      [option.value.id],
    );
    const optionRevisionId = firstRevision.rows[0]!.id;

    const claimInput: ClaimCreateInput = {
      subject: { type: "dialogue_option_revision_id", revisionId: optionRevisionId },
      claimKey: "t303.dialogue.verified-choice",
      value: {
        text: "Take the confirmed route.",
        position: 0,
        nextNodeId: null,
        requirement: { faction: "stalker" },
      },
      confidence: "unconfirmed",
      notes: "Synthetic fixture claim for evidence-gated recommendation test.",
      evidence: [
        {
          sourceId: SOURCE_ID,
          snapshotId: null,
          url: "https://example.invalid/t303-official/choice#route",
          quote: "The official source shows this exact option text and requirement.",
          locator: "fixture:dialogue-option:verified-choice",
          seenAt: null,
        },
      ],
    };
    const claim = await createClaim(client, claimInput);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.claim.confidence).toBe("unconfirmed");
    expect(claim.claim.evidence).toHaveLength(1);

    const unsupportedBeforeReview = await createDialogueOptionRevision(client, option.value.id, {
      text: "Take the confirmed route.",
      position: 0,
      nextNodeId: null,
      requirement: { faction: "stalker" },
      isRecommended: true,
      recommendationReason: "This appears to be the best route.",
      sourceId: SOURCE_ID,
      changeSummary: "Attempt before claim verification",
    });
    expect(unsupportedBeforeReview).toEqual({
      ok: false,
      error: "recommendation_evidence_required",
    });

    const evidenceId = claim.claim.evidence[0]!.id;
    const reviewed = await reviewClaim(
      client,
      claim.claim.id,
      reviewInput([evidenceId]),
      reviewContext(),
    );
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) return;
    expect(reviewed.claim.confidence).toBe("verified_official");

    const recommendation = await createDialogueOptionRevision(client, option.value.id, {
      text: "Take the confirmed route.",
      position: 0,
      nextNodeId: null,
      requirement: { faction: "stalker" },
      isRecommended: true,
      recommendationReason: "Official source confirms this route and requirement.",
      sourceId: SOURCE_ID,
      changeSummary: "Owner marks evidence-backed recommendation",
    });
    expect(recommendation.ok).toBe(true);
    if (!recommendation.ok) return;
    expect(recommendation.value.revisionNo).toBe(2);

    const detail = await getDialogue(client, dialogue.value.dialogueId);
    const currentOption = detail?.nodes[0]?.options[0]?.revision;
    expect(currentOption?.isRecommended).toBe(true);
    expect(currentOption?.confidence).toBe("unconfirmed");
    expect(currentOption?.supportingClaims).toEqual([
      {
        id: claim.claim.id,
        claimKey: "t303.dialogue.verified-choice",
        confidence: "verified_official",
        evidenceCount: 1,
      },
    ]);

    // Withdraw the active recommendation so the following two transactions
    // can race: one creates a new recommendation while the other downgrades its claim.
    const withdrawnBeforeRace = await createDialogueOptionRevision(client, option.value.id, {
      text: "Take the confirmed route.",
      position: 0,
      nextNodeId: null,
      requirement: { faction: "stalker" },
      isRecommended: false,
      recommendationReason: null,
      sourceId: SOURCE_ID,
      changeSummary: "Withdraw recommendation before concurrency test",
    });
    expect(withdrawnBeforeRace.ok).toBe(true);
    if (!withdrawnBeforeRace.ok) return;

    const recommendationWriter = await client.pool.connect();
    const claimReviewer = await client.pool.connect();
    try {
      await recommendationWriter.query("begin");
      const previous = await recommendationWriter.query<{ id: string; revision_no: number }>(
        "select id, revision_no from dialogue_option_revisions where option_id = $1 and is_current = true for update",
        [option.value.id],
      );
      expect(previous.rows).toHaveLength(1);
      const nextRevisionNo = previous.rows[0]!.revision_no + 1;
      await recommendationWriter.query(
        "update dialogue_option_revisions set is_current = false where id = $1",
        [previous.rows[0]!.id],
      );
      await recommendationWriter.query(
        `insert into dialogue_option_revisions
           (option_id, revision_no, confidence, source_id, change_summary, created_by,
            is_current, created_at, text, position, next_node_id, requirement,
            is_recommended, recommendation_reason)
         values ($1, $2, 'unconfirmed', $3, $4, null, true, now(), $5, 0, null,
                 $6::jsonb, true, $7)`,
        [
          option.value.id,
          nextRevisionNo,
          SOURCE_ID,
          "Concurrent direct SQL recommendation",
          "Take the confirmed route.",
          JSON.stringify({ faction: "stalker" }),
          "Evidence confirms this exact option and requirement.",
        ],
      );

      await claimReviewer.query("begin");
      const reviewerPid = await claimReviewer.query<{ pid: number }>(
        "select pg_backend_pid() as pid",
      );
      let downgradeSettled = false;
      const downgradeAttempt = claimReviewer
        .query("update claims set confidence = 'unconfirmed' where id = $1", [claim.claim.id])
        .then(
          () => {
            downgradeSettled = true;
            return { ok: true as const };
          },
          (error: unknown) => {
            downgradeSettled = true;
            return { ok: false as const, error };
          },
        );

      let waitingForRecommendationLock = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const activity = await recommendationWriter.query<{
          state: string;
          wait_event_type: string | null;
          wait_event: string | null;
        }>("select state, wait_event_type, wait_event from pg_stat_activity where pid = $1", [
          reviewerPid.rows[0]!.pid,
        ]);
        if (activity.rows[0]?.wait_event_type === "Lock") {
          waitingForRecommendationLock = true;
          break;
        }
        if (downgradeSettled) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waitingForRecommendationLock).toBe(true);

      await recommendationWriter.query("commit");
      const downgrade = await downgradeAttempt;
      expect(downgrade.ok).toBe(false);
      if (downgrade.ok) throw new Error("Concurrent claim downgrade unexpectedly succeeded.");
      expect(downgrade.error).toMatchObject({
        code: "23514",
        constraint: "dialogue_option_recommendation_evidence_trg",
      });
      await claimReviewer.query("rollback");
    } finally {
      await recommendationWriter.query("rollback").catch(() => undefined);
      await claimReviewer.query("rollback").catch(() => undefined);
      recommendationWriter.release();
      claimReviewer.release();
    }

    // The database trigger also prevents a sequential direct SQL downgrade.
    await expect(
      client.pool.query("update claims set confidence = 'unconfirmed' where id = $1", [
        claim.claim.id,
      ]),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "dialogue_option_recommendation_evidence_trg",
    });
    await expect(
      client.pool.query(
        "update claims set value = jsonb_set(value, '{text}', to_jsonb($2::text)) where id = $1",
        [claim.claim.id, "Edited claim value no longer matching the recommended option"],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "dialogue_option_recommendation_evidence_trg",
    });

    const safeReplacement = await createDialogueOptionRevision(client, option.value.id, {
      text: "Take the confirmed route.",
      position: 0,
      nextNodeId: null,
      requirement: { faction: "stalker" },
      isRecommended: false,
      recommendationReason: null,
      sourceId: SOURCE_ID,
      changeSummary: "Recommendation withdrawn pending re-review",
    });
    expect(safeReplacement.ok).toBe(true);
    if (!safeReplacement.ok) return;

    await client.pool.query("update claims set confidence = 'unconfirmed' where id = $1", [
      claim.claim.id,
    ]);
    const noLongerRecommended = await getDialogue(client, dialogue.value.dialogueId);
    expect(noLongerRecommended?.nodes[0]?.options[0]?.revision?.isRecommended).toBe(false);
  });

  it("maps duplicate identities and missing source references to stable domain errors", async () => {
    const dialogue = await createDialogue(
      client,
      nodeInput({
        nodeKey: "duplicate-check",
        text: "Fixture node.",
      }),
    );
    expect(dialogue.ok).toBe(true);
    if (!dialogue.ok) return;
    const duplicate = await createDialogueNode(client, dialogue.value.dialogueId, {
      nodeKey: "duplicate-check",
      stepId: null,
      speaker: "npc",
      npcName: "Quartermaster",
      text: "Duplicate node key.",
      position: 1,
      sourceId: SOURCE_ID,
      changeSummary: "Must fail",
    });
    expect(duplicate).toEqual({ ok: false, error: "node_key_conflict" });

    const missingSource = await createDialogueOption(client, dialogue.value.nodeId, {
      optionKey: "bad-source",
      text: "Option.",
      position: 0,
      nextNodeId: null,
      requirement: null,
      isRecommended: false,
      recommendationReason: null,
      sourceId: "0199f0a0-0000-7000-8000-000000009999",
      changeSummary: "Must fail",
    });
    expect(missingSource).toEqual({ ok: false, error: "source_not_found" });
  });
});
