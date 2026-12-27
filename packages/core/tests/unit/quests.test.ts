import { describe, expect, it } from "vitest";
import {
  parseCreateQuestEdgeInput,
  parseCreateQuestInput,
  parseCreateQuestStepInput,
  parseCreateStepConditionInput,
  parseCreateStepRewardInput,
  parseQuestListQuery,
  parseQuestRevisionInput,
  parseStepConditionRevisionInput,
  parseStepRewardRevisionInput,
} from "../../src/quests/validation.ts";

const SOURCE_ID = "0199f0a0-0000-7000-8000-000000000101";
const QUEST_ID = "0199f0a0-0000-7000-8000-000000000102";
const ITEM_REVISION_ID = "0199f0a0-0000-7000-8000-000000000103";

describe("T-302 quest validation", () => {
  it("accepts a source-linked quest and normalizes optional fields", () => {
    expect(
      parseCreateQuestInput({
        slug: "first-quest",
        questType: "main",
        title: "First quest",
        sourceId: SOURCE_ID,
      }),
    ).toEqual({
      success: true,
      data: {
        slug: "first-quest",
        questType: "main",
        sideScope: "any",
        factionId: null,
        title: "First quest",
        summary: null,
        levelHint: null,
        sourceId: SOURCE_ID,
        changeSummary: null,
      },
    });
  });

  it("rejects malformed or unknown quest fields", () => {
    expect(
      parseCreateQuestInput({
        slug: "UPPER CASE",
        questType: "main",
        title: "Quest",
        sourceId: SOURCE_ID,
        confidence: "verified_official",
      }).success,
    ).toBe(false);
  });

  it("rejects empty quest revisions and invalid source references", () => {
    expect(
      parseQuestRevisionInput({
        title: " ",
        sourceId: "not-a-uuid",
      }).success,
    ).toBe(false);
  });

  it("accepts a step and rejects malformed step keys", () => {
    expect(
      parseCreateQuestStepInput({
        stepKey: "step-1",
        title: "Talk to the guide",
        description: "Go to the guide and talk.",
        stepType: "talk",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(true);
    expect(
      parseCreateQuestStepInput({
        stepKey: "Bad Key",
        title: "Talk",
        description: "Talk.",
        stepType: "talk",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
  });

  it("accepts directed dependencies and bounds their JSON conditions", () => {
    expect(
      parseCreateQuestEdgeInput({
        toQuestId: QUEST_ID,
        relation: "prerequisite",
        condition: { faction: "stalker" },
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(true);
    expect(
      parseCreateQuestEdgeInput({
        toQuestId: QUEST_ID,
        relation: "excludes",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(true);
    expect(
      parseCreateQuestEdgeInput({
        toQuestId: QUEST_ID,
        relation: "alternative",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(true);
    expect(
      parseCreateQuestEdgeInput({
        toQuestId: QUEST_ID,
        relation: "other",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
    expect(
      parseCreateQuestEdgeInput({
        toQuestId: QUEST_ID,
        relation: "prerequisite",
        condition: "not-an-object",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
  });

  it("rejects self-targeting edges before they reach the database", () => {
    expect(
      parseCreateQuestEdgeInput({ toQuestId: "bad", relation: "other", sourceId: SOURCE_ID })
        .success,
    ).toBe(false);
  });

  it("accepts bounded conditions and rejects oversized JSON", () => {
    expect(
      parseCreateStepConditionInput({
        conditionKey: "has-key",
        conditionType: "has_item",
        params: { itemSlug: "key-item" },
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(true);
    expect(
      parseStepConditionRevisionInput({
        conditionType: "other",
        params: { payload: "x".repeat(9_000) },
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
  });

  it("requires an exact item revision only for item rewards", () => {
    expect(
      parseCreateStepRewardInput({
        rewardKey: "reward-item",
        rewardType: "item",
        itemRevisionId: ITEM_REVISION_ID,
        amount: "1",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(true);
    expect(
      parseStepRewardRevisionInput({
        rewardType: "item",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
    expect(
      parseStepRewardRevisionInput({
        rewardType: "currency",
        itemRevisionId: ITEM_REVISION_ID,
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
    expect(
      parseStepRewardRevisionInput({
        rewardType: "currency",
        amount: "0",
        sourceId: SOURCE_ID,
      }).success,
    ).toBe(false);
  });

  it("bounds and validates quest list pagination", () => {
    expect(parseQuestListQuery(new URLSearchParams("search=first&page=2&pageSize=50"))).toEqual({
      success: true,
      data: { search: "first", page: 2, pageSize: 50 },
    });
    expect(parseQuestListQuery({ page: "0", pageSize: "999" }).success).toBe(false);
  });
});
