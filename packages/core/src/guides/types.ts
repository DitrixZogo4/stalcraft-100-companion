/** T-304: immutable, source-linked guide versions backed by canonical JSON snapshots. */

export const GUIDE_TYPES = [
  "walkthrough",
  "quest",
  "faction",
  "collectibles",
  "promo",
  "other",
] as const;
export type GuideType = (typeof GUIDE_TYPES)[number];

export const GUIDE_SIDE_SCOPES = ["any", "stalker", "bandit"] as const;
export type GuideSideScope = (typeof GUIDE_SIDE_SCOPES)[number];

export const GUIDE_ITEM_TYPES = [
  "quest",
  "quest_step",
  "dialogue_option",
  "map_marker",
  "collectible",
  "reward_campaign",
  "note",
] as const;
export type GuideItemType = (typeof GUIDE_ITEM_TYPES)[number];

export type GuideVersionStatus =
  "draft" | "in_review" | "published" | "needs_review" | "outdated" | "archived";

export interface GuideCreateInput {
  readonly slug: string;
  readonly title: string;
  readonly guideType: GuideType;
  readonly factionId: string | null;
  readonly sideScope: GuideSideScope;
}

export interface GuideCreatedRecord {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
}

export interface GuideVersionItemInput {
  readonly itemType: GuideItemType;
  readonly questRevisionId: string | null;
  readonly questStepRevisionId: string | null;
  readonly dialogueOptionRevisionId: string | null;
  readonly mapMarkerRevisionId: string | null;
  readonly collectibleRevisionId: string | null;
  readonly rewardCampaignRevisionId: string | null;
  readonly note: string | null;
}

export interface GuideDraftVersionInput {
  readonly sourceId: string;
  readonly gameVersionId: string | null;
  readonly changeEventId: string | null;
  readonly changeSummary: string | null;
  readonly contentSnapshot: Readonly<Record<string, unknown>>;
  /** Optional caller checksum; a mismatch is rejected before any row is written. */
  readonly contentHash?: string | undefined;
  readonly items: readonly GuideVersionItemInput[];
}

export interface GuideVersionCreatedRecord {
  readonly id: string;
  readonly guideId: string;
  readonly versionNo: number;
  readonly status: "draft";
  readonly contentHash: string;
  readonly itemCount: number;
}

export interface GuideSummary {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly guideType: GuideType;
  readonly sideScope: GuideSideScope;
  readonly latestPublishedVersionNo: number | null;
  readonly latestPublishedAt: string | null;
  readonly latestVersionStatus: "published" | "needs_review" | null;
  readonly versionCount: number;
}

export interface GuideVersionSummary {
  readonly id: string;
  readonly versionNo: number;
  readonly status: GuideVersionStatus;
  readonly gameVersionId: string | null;
  readonly changeSummary: string | null;
  readonly contentHash: string;
  readonly publishedAt: string | null;
  readonly createdAt: string;
}

export interface GuideVersionHistory {
  readonly guideId: string;
  readonly slug: string;
  readonly title: string;
  readonly versions: readonly GuideVersionSummary[];
}

export interface GuideVersionSnapshot {
  readonly guide: {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly guideType: GuideType;
    readonly sideScope: GuideSideScope;
  };
  readonly version: GuideVersionSummary & {
    readonly sourceId: string;
    readonly contentSnapshot: Readonly<Record<string, unknown>>;
  };
}

export type GuideErrorCode =
  | "invalid_input"
  | "invalid_snapshot"
  | "content_hash_mismatch"
  | "snapshot_reference_mismatch"
  | "guide_not_found"
  | "source_not_found"
  | "slug_conflict"
  | "version_not_found"
  | "version_state_conflict"
  | "invalid_reference";

export type GuideMutationResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: GuideErrorCode };

export interface GuideValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type GuideValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly GuideValidationIssue[] };
