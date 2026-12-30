import { describe, expect, it } from "vitest";
import {
  parseChoiceConsequenceCreateInput,
  parseChoiceConsequenceRevisionInput,
  parseDialogueCreateInput,
  parseDialogueListQuery,
  parseDialogueNodeCreateInput,
  parseDialogueOptionCreateInput,
  parseDialogueOptionRevisionInput,
} from "../../src/dialogues/validation.ts";

const SOURCE_ID = "0199f0a0-0000-7000-8000-000000000101";
const QUEST_ID = "0199f0a0-0000-7000-8000-000000000102";
const STEP_ID = "0199f0a0-0000-7000-8000-000000000103";
const NODE_ID = "0199f0a0-0000-7000-8000-000000000104";
const QUEST_REVISION = "0199f0a0-0000-7000-8000-000000000105";
const ITEM_REVISION = "0199f0a0-0000-7000-8000-000000000106";

describe("T-303 dialogue validation", () => {
  it("accepts a source-linked first dialogue node and requires quest context for a step", () => {
    expect(
      parseDialogueCreateInput({
        questId: QUEST_ID,
        stepId: STEP_ID,
        nodeKey: "intro",
        speaker: "npc",
        npcName: "Quartermaster",
        text: "Welcome.",
        position: 0,
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(true);
    expect(
      parseDialogueCreateInput({
        stepId: STEP_ID,
        nodeKey: "intro",
        speaker: "npc",
        text: "Welcome.",
        position: 0,
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
  });

  it("rejects malformed keys, empty lines and unsupported speakers", () => {
    expect(
      parseDialogueNodeCreateInput({
        nodeKey: "Bad Key",
        speaker: "god",
        text: " ",
        position: -1,
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
  });

  it("does not allow a new dialogue option to start recommended", () => {
    const base = {
      optionKey: "ask-about-work",
      text: "Ask about the work.",
      position: 0,
      sourceId: SOURCE_ID,
    };
    expect(parseDialogueOptionCreateInput(base).success).toBe(true);
    expect(
      parseDialogueOptionCreateInput({
        ...base,
        isRecommended: true,
        recommendationReason: "This is the best evidenced route.",
      }).success,
    ).toBe(false);
  });

  it("requires a meaningful recommendation reason on later revisions", () => {
    const base = {
      text: "Ask about the work.",
      position: 0,
      sourceId: SOURCE_ID,
      isRecommended: true,
    };
    expect(
      parseDialogueOptionRevisionInput({
        ...base,
        recommendationReason: "Best evidenced route.",
      }).success,
    ).toBe(true);
    expect(
      parseDialogueOptionRevisionInput({
        ...base,
        recommendationReason: "Best",
      }).success,
    ).toBe(false);
  });

  it("enforces all 28 consequence type/target combinations for create and revision inputs", () => {
    const targets = {
      none: {
        targetQuestRevisionId: null,
        targetStepRevisionId: null,
        targetItemRevisionId: null,
      },
      quest: {
        targetQuestRevisionId: QUEST_REVISION,
        targetStepRevisionId: null,
        targetItemRevisionId: null,
      },
      step: {
        targetQuestRevisionId: null,
        targetStepRevisionId: STEP_ID,
        targetItemRevisionId: null,
      },
      item: {
        targetQuestRevisionId: null,
        targetStepRevisionId: null,
        targetItemRevisionId: ITEM_REVISION,
      },
    } as const;
    const allowedTarget = {
      reward: "none",
      reputation: "none",
      quest_unlock: "quest",
      quest_block: "quest",
      dialogue_change: "none",
      item: "item",
      other: "none",
    } as const;

    for (const [consequenceType, allowed] of Object.entries(allowedTarget) as Array<
      [keyof typeof allowedTarget, (typeof allowedTarget)[keyof typeof allowedTarget]]
    >) {
      for (const [targetKind, targetFields] of Object.entries(targets) as Array<
        [keyof typeof targets, (typeof targets)[keyof typeof targets]]
      >) {
        const expected = targetKind === allowed;
        const revisionInput = {
          consequenceType,
          ...targetFields,
          sourceId: SOURCE_ID,
          description: "Matrix test consequence.",
        };
        expect(parseChoiceConsequenceRevisionInput(revisionInput).success).toBe(expected);
        expect(
          parseChoiceConsequenceCreateInput({
            consequenceKey: "matrix-case",
            ...revisionInput,
          }).success,
        ).toBe(expected);
      }
    }
  });

  it("bounds search pagination and JSON objects", () => {
    expect(parseDialogueListQuery(new URLSearchParams("search=quest&page=2&pageSize=50"))).toEqual({
      success: true,
      data: { search: "quest", page: 2, pageSize: 50 },
    });
    expect(parseDialogueListQuery({ page: "0", pageSize: "200" }).success).toBe(false);
    expect(
      parseDialogueOptionRevisionInput({
        text: "Option",
        position: 0,
        requirement: "not-an-object",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
    expect(
      parseDialogueOptionRevisionInput({
        text: "Option",
        position: 0,
        nextNodeId: NODE_ID,
        requirement: { payload: "x".repeat(9000) },
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
  });
});
