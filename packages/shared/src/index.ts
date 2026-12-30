/**
 * Shared constants and types (skeleton).
 * Game domain schemas and validation will be added in later stages.
 */
export const APP_NAME = "STALCRAFT 100% Companion" as const;
export const sharedPackageName = "@stalcraft/shared" as const;
export * from "./auth.ts";

/** Browser-safe consequence target policy shared by the editor and server validators. */
export const CHOICE_CONSEQUENCE_TARGET_KIND = {
  reward: "none",
  reputation: "none",
  quest_unlock: "quest",
  quest_block: "quest",
  dialogue_change: "none",
  item: "item",
  other: "none",
} as const;

export type ChoiceConsequenceType = keyof typeof CHOICE_CONSEQUENCE_TARGET_KIND;
export type ChoiceConsequenceTargetKind =
  (typeof CHOICE_CONSEQUENCE_TARGET_KIND)[ChoiceConsequenceType];

