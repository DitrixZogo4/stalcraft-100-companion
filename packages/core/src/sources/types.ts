import type { SourceType } from "../monitoring/types.ts";

/** Manual owner-observation seed: it must never be deleted, deactivated or converted. */
export const MANUAL_OWNER_OBSERVATION_CODE = "manual_owner_observation" as const;
export const MANUAL_OWNER_OBSERVATION_URL = "manual://owner-observation" as const;

/** Verified EXBO item source; disabled until a separately reviewed activation migration. */
export const EXBO_ITEM_DATABASE_SOURCE_CODE = "stalzone_item_database_github" as const;

export const SOURCE_TIER_MIN = 0;
export const SOURCE_TIER_MAX = 4;

export const SOURCE_CODE_MIN_LENGTH = 3;
export const SOURCE_CODE_MAX_LENGTH = 64;
export const SOURCE_TITLE_MAX_LENGTH = 200;
export const SOURCE_URL_MAX_LENGTH = 2048;
export const SOURCE_LICENSE_NOTE_MAX_LENGTH = 500;
export const SOURCE_SEARCH_MAX_LENGTH = 100;

export const SOURCES_DEFAULT_PAGE_SIZE = 20;
export const SOURCES_MAX_PAGE_SIZE = 100;
export const SOURCES_MAX_PAGE = 10_000;
export const SOURCE_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

export const SOURCE_STATUS_FILTERS = ["all", "active", "inactive"] as const;
export type SourceStatusFilter = (typeof SOURCE_STATUS_FILTERS)[number];

/** Limits for the safe normalized-text preview returned to the owner UI. */
export const SNAPSHOT_LIST_PREVIEW_MAX_CHARS = 400;
export const SNAPSHOT_DETAIL_PREVIEW_MAX_CHARS = 4_000;

export const FETCH_CONFIG_LIMITS = {
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
  minMaxResponseBytes: 1_024,
  maxMaxResponseBytes: 50 * 1024 * 1024,
  minMaxRedirects: 0,
  maxMaxRedirects: 10,
  minRateLimitPerMinute: 1,
  maxRateLimitPerMinute: 600,
  maxHeaders: 32,
  maxHeaderNameLength: 128,
  maxHeaderValueLength: 1_024,
} as const;

export const FETCH_CONFIG_ADAPTERS = ["http", "feed"] as const;
export type FetchConfigAdapter = (typeof FETCH_CONFIG_ADAPTERS)[number];

/** Validated, normalized fetch configuration stored in `sources.fetch_config`. */
export interface NormalizedFetchConfig {
  readonly adapter?: FetchConfigAdapter;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxRedirects?: number;
  readonly rateLimitPerMinute?: number;
}

/**
 * Non-sensitive summary of `sources.fetch_config`. Header values and any
 * unknown keys are never returned to clients.
 */
export interface SourceFetchConfigSummary {
  readonly adapter: string | null;
  readonly manual: boolean;
  readonly timeoutMs: number | null;
  readonly maxResponseBytes: number | null;
  readonly maxRedirects: number | null;
  readonly rateLimitPerMinute: number | null;
  readonly headerCount: number;
}

export interface SourceRecord {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly url: string;
  readonly sourceType: SourceType;
  readonly tier: number;
  readonly licenseNote: string | null;
  readonly isActive: boolean;
  readonly isProtected: boolean;
  readonly fetchConfigSummary: SourceFetchConfigSummary;
  readonly lastCheckedAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly snapshotCount: number;
}

export interface SourceCreateInput {
  readonly code: string;
  readonly title: string;
  readonly url: string;
  readonly sourceType: SourceType;
  readonly tier: number;
  readonly licenseNote: string | null;
  readonly fetchConfig: NormalizedFetchConfig;
}

export interface SourceUpdateInput {
  readonly title?: string;
  readonly url?: string;
  readonly sourceType?: SourceType;
  readonly tier?: number;
  readonly licenseNote?: string | null;
  readonly fetchConfig?: NormalizedFetchConfig;
  readonly isActive?: boolean;
}

export interface SourcesListQuery {
  readonly search: string | null;
  readonly status: SourceStatusFilter;
  readonly page: number;
  readonly pageSize: number;
}

export interface SourcesListPage {
  readonly generatedAt: string;
  readonly query: SourcesListQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly SourceRecord[];
}

export interface SourceSnapshotsQuery {
  readonly page: number;
  readonly pageSize: number;
}

export interface SourceSnapshotListItem {
  readonly id: string;
  readonly sourceId: string;
  readonly fetchedAt: string;
  readonly url: string;
  readonly httpStatus: number;
  readonly contentHash: string;
  /** Safe bounded preview of `normalized_text`; never raw S3 data or keys. */
  readonly preview: string | null;
  readonly previewTruncated: boolean;
  readonly normalizedTextLength: number | null;
  readonly createdAt: string;
}

export interface SourceSnapshotsPage {
  readonly generatedAt: string;
  readonly sourceId: string;
  readonly query: SourceSnapshotsQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly SourceSnapshotListItem[];
}

export interface SourceValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type SourceValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly SourceValidationIssue[] };

export type SourceMutationResult =
  | { readonly ok: true; readonly source: SourceRecord }
  | { readonly ok: false; readonly error: "source_exists" | "not_found" | "protected_source" };

export type SourceSnapshotsResult =
  | { readonly ok: true; readonly page: SourceSnapshotsPage }
  | { readonly ok: false; readonly error: "not_found" };
