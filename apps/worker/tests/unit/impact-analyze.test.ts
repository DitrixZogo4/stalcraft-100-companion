import { describe, expect, it } from "vitest";
import {
  parseImpactAnalyzeJobData,
  PermanentImpactAnalyzeError,
  shouldRetryImpactAnalyzeError,
} from "../../src/impact-analyze.ts";
import { buildImpactPlan, type ImpactPlanInput } from "../../src/impact-analyzer.ts";
import { IMPACT_ANALYZE_QUEUE, IMPACT_ANALYZE_QUEUE_OPTIONS } from "../../src/queues.ts";

const CHANGE_EVENT_ID = "01890000-0000-7000-8000-000000000101";
const SOURCE_ID = "01890000-0000-7000-8000-000000000102";
const SNAPSHOT_ID = "01890000-0000-7000-8000-000000000103";
const CLAIM_A = "01890000-0000-7000-8000-000000000201";
const CLAIM_B = "01890000-0000-7000-8000-000000000202";
const ENTITY_A = "01890000-0000-7000-8000-000000000301";
const ENTITY_B = "01890000-0000-7000-8000-000000000302";
const GUIDE_A = "01890000-0000-7000-8000-000000000401";
const GUIDE_VERSION_A = "01890000-0000-7000-8000-000000000402";

describe("impact_analyze payload, retry classification and queue policy", () => {
  it("parses valid payloads and rejects malformed ones permanently", () => {
    expect(
      parseImpactAnalyzeJobData({
        changeEventId: CHANGE_EVENT_ID,
        sourceId: SOURCE_ID,
        snapshotId: SNAPSHOT_ID,
      }),
    ).toEqual({
      changeEventId: CHANGE_EVENT_ID,
      sourceId: SOURCE_ID,
      snapshotId: SNAPSHOT_ID,
    });
    for (const bad of [
      null,
      "string",
      [],
      {},
      { changeEventId: "not-a-uuid", sourceId: SOURCE_ID, snapshotId: SNAPSHOT_ID },
      { changeEventId: CHANGE_EVENT_ID, sourceId: "nope", snapshotId: SNAPSHOT_ID },
      { changeEventId: CHANGE_EVENT_ID, sourceId: SOURCE_ID },
    ]) {
      expect(() => parseImpactAnalyzeJobData(bad)).toThrow(PermanentImpactAnalyzeError);
    }
  });

  it("classifies permanent errors as non-retryable and unknown errors as retryable", () => {
    expect(
      shouldRetryImpactAnalyzeError(new PermanentImpactAnalyzeError("invalid_payload", "bad")),
    ).toBe(false);
    expect(shouldRetryImpactAnalyzeError(new Error("connection terminated"))).toBe(true);
    expect(shouldRetryImpactAnalyzeError({ code: "40001" })).toBe(true);
  });

  it("registers the impact_analyze queue with bounded retry policy", () => {
    expect(IMPACT_ANALYZE_QUEUE).toBe("impact_analyze");
    expect(IMPACT_ANALYZE_QUEUE_OPTIONS).toMatchObject({
      retryLimit: 3,
      retryDelay: 5,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 120,
    });
  });
});

describe("buildImpactPlan (pure planning rules)", () => {
  const claimA = {
    id: CLAIM_A,
    claimKey: "quest.step.1.reward",
    subject: {
      subjectType: "quest" as const,
      entityId: ENTITY_A,
      revisionId: "01890000-0000-7000-8000-000000000501",
    },
  };
  const claimB = {
    id: CLAIM_B,
    claimKey: "quest.step.2.reward",
    subject: {
      subjectType: "quest_step" as const,
      entityId: ENTITY_B,
      revisionId: "01890000-0000-7000-8000-000000000502",
    },
  };

  it("includes a claim linked to the changed source and its pointed entity", () => {
    const plan = buildImpactPlan({ claims: [claimA], guides: [] });
    expect(plan.claimItems).toHaveLength(1);
    expect(plan.claimItems[0]).toMatchObject({
      subjectType: "claim",
      subjectId: CLAIM_A,
      result: "needs_review",
      existingReviewItemId: null,
    });
    expect(plan.entityItems).toEqual([
      {
        subjectType: "quest",
        subjectId: ENTITY_A,
        claimId: CLAIM_A,
        claimIds: [CLAIM_A],
        reason: "Pointed to by affected claim(s): quest.step.1.reward",
        result: "recorded",
      },
    ]);
    expect(plan.guideItems).toEqual([]);
  });

  it("returns an empty plan when no claim is linked to the source", () => {
    expect(buildImpactPlan({ claims: [], guides: [] })).toEqual({
      claimItems: [],
      entityItems: [],
      guideItems: [],
    });
  });

  it("deduplicates a claim linked through multiple claim_sources rows", () => {
    const plan = buildImpactPlan({ claims: [claimA, { ...claimA }, { ...claimA }], guides: [] });
    expect(plan.claimItems).toHaveLength(1);
    expect(plan.entityItems).toHaveLength(1);
  });

  it("keeps multiple claims linked to the same source as separate affected claims", () => {
    const plan = buildImpactPlan({ claims: [claimB, claimA], guides: [] });
    expect(plan.claimItems.map((item) => item.subjectId)).toEqual([CLAIM_A, CLAIM_B]);
    expect(plan.entityItems.map((item) => item.subjectId)).toEqual([ENTITY_A, ENTITY_B]);
  });

  it("does not create false dependencies for unrelated guides or claims without a subject", () => {
    const plan = buildImpactPlan({
      claims: [{ id: CLAIM_A, claimKey: "orphan", subject: null }],
      guides: [
        {
          guideId: GUIDE_A,
          guideVersionIds: [],
          matchedRevisionIds: [],
          claimIds: [],
        },
      ],
    });
    expect(plan.claimItems).toHaveLength(1);
    expect(plan.entityItems).toEqual([]);
    expect(plan.guideItems).toEqual([]);
  });

  it("includes a guide only when its items reference an affected revision and deduplicates it", () => {
    const plan = buildImpactPlan({
      claims: [claimA],
      guides: [
        {
          guideId: GUIDE_A,
          guideVersionIds: [GUIDE_VERSION_A],
          matchedRevisionIds: [claimA.subject.revisionId],
          claimIds: [CLAIM_A],
        },
        {
          guideId: GUIDE_A,
          guideVersionIds: [GUIDE_VERSION_A],
          matchedRevisionIds: [claimA.subject.revisionId],
          claimIds: [CLAIM_A],
        },
      ],
    });
    expect(plan.guideItems).toHaveLength(1);
    expect(plan.guideItems[0]).toMatchObject({
      subjectType: "guide",
      subjectId: GUIDE_A,
      guideVersionIds: [GUIDE_VERSION_A],
      claimIds: [CLAIM_A],
      result: "needs_review",
      existingReviewItemId: null,
    });
  });

  it("reuses existing T-702 review items on re-analysis", () => {
    const plan = buildImpactPlan({
      claims: [claimA],
      guides: [],
      existingReviewItemIdsByClaim: new Map([[CLAIM_A, "review-1"]]),
    });
    expect(plan.claimItems[0]?.existingReviewItemId).toBe("review-1");
    const withGuide = buildImpactPlan({
      claims: [claimA],
      guides: [
        {
          guideId: GUIDE_A,
          guideVersionIds: [GUIDE_VERSION_A],
          matchedRevisionIds: [claimA.subject.revisionId],
          claimIds: [CLAIM_A],
        },
      ],
      existingReviewItemIdsByGuide: new Map([[GUIDE_A, "review-2"]]),
    });
    expect(withGuide.guideItems[0]?.existingReviewItemId).toBe("review-2");
  });

  it("is deterministic regardless of input ordering", () => {
    const base: ImpactPlanInput = {
      claims: [claimA, claimB],
      guides: [
        {
          guideId: GUIDE_A,
          guideVersionIds: [GUIDE_VERSION_A],
          matchedRevisionIds: [claimA.subject.revisionId, claimB.subject.revisionId],
          claimIds: [CLAIM_B, CLAIM_A],
        },
      ],
    };
    const reordered: ImpactPlanInput = {
      claims: [claimB, claimA],
      guides: [
        {
          guideId: GUIDE_A,
          guideVersionIds: [GUIDE_VERSION_A],
          matchedRevisionIds: [claimB.subject.revisionId, claimA.subject.revisionId],
          claimIds: [CLAIM_A, CLAIM_B],
        },
      ],
    };
    expect(buildImpactPlan(reordered)).toEqual(buildImpactPlan(base));
  });
});
