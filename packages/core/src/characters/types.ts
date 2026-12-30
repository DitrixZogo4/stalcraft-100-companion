/** T-401: owner-managed character profiles, faction history and playthroughs. */

export const CHARACTER_SIDES = ["stalker", "bandit"] as const;
export type CharacterSide = (typeof CHARACTER_SIDES)[number];

export interface CharacterCreateInput {
  readonly name: string;
  readonly side: CharacterSide;
  readonly notes: string | null;
}

export interface CharacterUpdateInput {
  readonly name?: string | undefined;
  readonly notes?: string | null | undefined;
}

export interface CharacterFactionInput {
  readonly factionId: string;
  readonly note: string | null;
}

export interface PlaythroughCreateInput {
  readonly title: string;
  readonly guideVersionId: string | null;
}

export interface CharacterFactionOption {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly side: "stalker" | "bandit" | "neutral" | null;
}

export interface CharacterFactionHistoryEntry {
  readonly id: string;
  readonly factionId: string;
  readonly factionCode: string;
  readonly factionName: string;
  readonly factionSide: "stalker" | "bandit" | "neutral" | null;
  readonly selectedAt: string;
  readonly lockedAt: string | null;
  readonly isCurrent: boolean;
  readonly note: string | null;
}

export interface CharacterPlaythroughSummary {
  readonly id: string;
  readonly title: string;
  readonly guideVersionId: string | null;
  readonly guideTitle: string | null;
  readonly guideVersionNo: number | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly isActive: boolean;
}

export interface CharacterSummary {
  readonly id: string;
  readonly name: string;
  readonly side: CharacterSide;
  readonly notes: string | null;
  readonly isArchived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly currentFaction: {
    readonly id: string;
    readonly name: string;
    readonly side: "stalker" | "bandit" | "neutral" | null;
  } | null;
  readonly activePlaythrough: {
    readonly id: string;
    readonly title: string;
    readonly startedAt: string;
  } | null;
  readonly factionHistoryCount: number;
  readonly playthroughCount: number;
}

export interface CharacterDetail extends CharacterSummary {
  readonly factionHistory: readonly CharacterFactionHistoryEntry[];
  readonly playthroughs: readonly CharacterPlaythroughSummary[];
}

export type CharacterErrorCode =
  | "character_not_found"
  | "faction_not_found"
  | "faction_already_current"
  | "playthrough_not_found"
  | "playthrough_already_active"
  | "invalid_reference"
  | "invalid_input";

export type CharacterMutationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CharacterErrorCode };

export interface CharacterValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type CharacterValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly CharacterValidationIssue[] };
