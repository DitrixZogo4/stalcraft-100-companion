/**
 * T-703 impact planning (pure, database-free).
 *
 * The planner receives only objects that are already proven to be affected:
 * - claims linked to the changed source through `claim_sources`;
 * - the entity each claim points to through its typed revision FK;
 * - guide versions whose `guide_version_items` reference an affected claim's
 *   revision.
 *
 * It never inspects source text or diff fragments and never guesses game
 * meaning: a source change alone only produces review work, never a new game
 * fact or a new revision.
 */

export const IMPACT_ENTITY_SUBJECT_TYPES = [
  "quest",
  "quest_step",
  "quest_edge",
  "step_condition",
  "step_reward",
  "dialogue_option",
  "choice_consequence",
  "map_marker",
  "collectible",
  "item",
  "faction",
  "reward_campaign",
] as const;

export type ImpactEntitySubjectType = (typeof IMPACT_ENTITY_SUBJECT_TYPES)[number];
export type ImpactSubjectType = "claim" | "guide" | ImpactEntitySubjectType;
export type ImpactOutcome = "needs_review" | "recorded";

export interface ImpactPlanClaimSubject {
  readonly subjectType: ImpactEntitySubjectType;
  readonly entityId: string;
  readonly revisionId: string;
}

export interface ImpactPlanClaimInput {
  readonly id: string;
  readonly claimKey: string;
  readonly subject: ImpactPlanClaimSubject | null;
}

export interface ImpactPlanGuideInput {
  readonly guideId: string;
  readonly guideVersionIds: readonly string[];
  readonly matchedRevisionIds: readonly string[];
  readonly claimIds: readonly string[];
}

export interface ImpactPlanInput {
  readonly claims: readonly ImpactPlanClaimInput[];
  readonly guides: readonly ImpactPlanGuideInput[];
  readonly existingReviewItemIdsByClaim?: ReadonlyMap<string, string>;
  readonly existingReviewItemIdsByGuide?: ReadonlyMap<string, string>;
}

export interface ImpactPlanClaimItem {
  readonly subjectType: "claim";
  readonly subjectId: string;
  readonly claimId: string;
  readonly claimKey: string;
  readonly reason: string;
  readonly result: "needs_review";
  readonly existingReviewItemId: string | null;
}

export interface ImpactPlanEntityItem {
  readonly subjectType: ImpactEntitySubjectType;
  readonly subjectId: string;
  readonly claimId: string;
  readonly claimIds: readonly string[];
  readonly reason: string;
  readonly result: "recorded";
}

export interface ImpactPlanGuideItem {
  readonly subjectType: "guide";
  readonly subjectId: string;
  readonly guideVersionIds: readonly string[];
  readonly matchedRevisionIds: readonly string[];
  readonly claimIds: readonly string[];
  readonly reason: string;
  readonly result: "needs_review";
  readonly existingReviewItemId: string | null;
}

export interface ImpactPlan {
  readonly claimItems: readonly ImpactPlanClaimItem[];
  readonly entityItems: readonly ImpactPlanEntityItem[];
  readonly guideItems: readonly ImpactPlanGuideItem[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareStrings);
}

/**
 * Builds a deterministic impact plan.
 *
 * - a claim linked through several `claim_sources` rows is still one claim;
 * - a claim linked to a different source is never present in `input.claims`,
 *   and this function never adds claims on its own;
 * - an entity is included only when a claim in `input.claims` points to it;
 * - a guide is included only when the database query already proved that its
 *   `guide_version_items` reference an affected claim revision;
 * - the same input in any order yields byte-identical output.
 */
export function buildImpactPlan(input: ImpactPlanInput): ImpactPlan {
  const claimById = new Map<string, ImpactPlanClaimInput>();
  for (const claim of input.claims) {
    if (!claimById.has(claim.id)) {
      claimById.set(claim.id, claim);
    }
  }
  const claims = [...claimById.values()].sort((a, b) => compareStrings(a.id, b.id));
  const claimKeyById = new Map(claims.map((claim) => [claim.id, claim.claimKey]));

  const claimItems: ImpactPlanClaimItem[] = claims.map((claim) => ({
    subjectType: "claim",
    subjectId: claim.id,
    claimId: claim.id,
    claimKey: claim.claimKey,
    reason: `Source change affects claim ${claim.claimKey} linked via claim_sources`,
    result: "needs_review",
    existingReviewItemId: input.existingReviewItemIdsByClaim?.get(claim.id) ?? null,
  }));

  interface EntityAccumulator {
    readonly subjectType: ImpactEntitySubjectType;
    readonly subjectId: string;
    readonly claimIds: Set<string>;
  }
  const entities = new Map<string, EntityAccumulator>();
  for (const claim of claims) {
    if (!claim.subject) {
      continue;
    }
    const key = `${claim.subject.subjectType}:${claim.subject.entityId}`;
    const existing = entities.get(key);
    if (existing) {
      existing.claimIds.add(claim.id);
    } else {
      entities.set(key, {
        subjectType: claim.subject.subjectType,
        subjectId: claim.subject.entityId,
        claimIds: new Set([claim.id]),
      });
    }
  }
  const entityItems: ImpactPlanEntityItem[] = [...entities.values()]
    .sort((a, b) =>
      a.subjectType === b.subjectType
        ? compareStrings(a.subjectId, b.subjectId)
        : compareStrings(a.subjectType, b.subjectType),
    )
    .map((entity) => {
      const claimIds = sortedUnique(entity.claimIds);
      const claimKeys = claimIds
        .map((claimId) => claimKeyById.get(claimId) ?? claimId)
        .sort(compareStrings);
      return {
        subjectType: entity.subjectType,
        subjectId: entity.subjectId,
        claimId: claimIds[0] ?? "",
        claimIds,
        reason: `Pointed to by affected claim(s): ${claimKeys.join(", ")}`,
        result: "recorded" as const,
      };
    });

  interface GuideAccumulator {
    readonly guideId: string;
    readonly guideVersionIds: Set<string>;
    readonly matchedRevisionIds: Set<string>;
    readonly claimIds: Set<string>;
  }
  const guides = new Map<string, GuideAccumulator>();
  for (const guide of input.guides) {
    if (guide.guideVersionIds.length === 0) {
      continue;
    }
    const existing = guides.get(guide.guideId);
    if (existing) {
      for (const id of guide.guideVersionIds) existing.guideVersionIds.add(id);
      for (const id of guide.matchedRevisionIds) existing.matchedRevisionIds.add(id);
      for (const id of guide.claimIds) existing.claimIds.add(id);
    } else {
      guides.set(guide.guideId, {
        guideId: guide.guideId,
        guideVersionIds: new Set(guide.guideVersionIds),
        matchedRevisionIds: new Set(guide.matchedRevisionIds),
        claimIds: new Set(guide.claimIds),
      });
    }
  }
  const guideItems: ImpactPlanGuideItem[] = [...guides.values()]
    .sort((a, b) => compareStrings(a.guideId, b.guideId))
    .map((guide) => {
      const claimIds = sortedUnique(guide.claimIds);
      const claimKeys = claimIds
        .map((claimId) => claimKeyById.get(claimId) ?? claimId)
        .sort(compareStrings);
      return {
        subjectType: "guide",
        subjectId: guide.guideId,
        guideVersionIds: sortedUnique(guide.guideVersionIds),
        matchedRevisionIds: sortedUnique(guide.matchedRevisionIds),
        claimIds,
        reason:
          claimKeys.length > 0
            ? `Guide content depends on affected claim(s): ${claimKeys.join(", ")}`
            : "Guide content depends on an affected claim revision",
        result: "needs_review" as const,
        existingReviewItemId: input.existingReviewItemIdsByGuide?.get(guide.guideId) ?? null,
      };
    });

  return { claimItems, entityItems, guideItems };
}
