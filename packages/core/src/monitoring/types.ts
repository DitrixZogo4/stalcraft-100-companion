import type { SafeJobStats } from "./sanitize.ts";

export const JOB_RUN_STATUSES = ["running", "ok", "error", "skipped"] as const;
export type JobRunStatus = (typeof JOB_RUN_STATUSES)[number];

export const JOB_TYPES = [
  "source_monitor",
  "change_detect",
  "impact_analyze",
  "backup",
  "export",
  "link_check",
  "promo_expiry",
  "other",
] as const;
export type JobType = (typeof JOB_TYPES)[number];

export const SOURCE_TYPES = [
  "official_site",
  "official_news",
  "official_social",
  "patch_notes",
  "wiki",
  "community_guide",
  "video",
  "owner_observation",
  "other",
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const DEFAULT_JOB_RUNS_PAGE_SIZE = 20;
export const MAX_JOB_RUNS_PAGE_SIZE = 100;
export const MAX_JOB_RUNS_PAGE = 10_000;
export const JOB_RUNS_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

export interface MonitoringSummary {
  readonly totalSources: number;
  readonly activeSources: number;
  readonly enabledMonitorJobs: number;
  readonly errorsLast24h: number;
  readonly runningJobRuns: number;
  /** Start of the fixed 24-hour window used for `errorsLast24h` (inclusive). */
  readonly windowStart: string;
  /** End of the window (service "now", inclusive). */
  readonly windowEnd: string;
}

export interface MonitoringRunSummary {
  readonly id: string;
  readonly jobType: JobType;
  readonly status: JobRunStatus;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly error: string | null;
  readonly stats: SafeJobStats;
}

export interface MonitoringJobRun extends MonitoringRunSummary {
  readonly monitorJobId: string | null;
  readonly queueJobId: string | null;
  readonly source: {
    readonly id: string;
    readonly code: string;
    readonly title: string;
  } | null;
}

export interface MonitoringMonitorJob {
  readonly id: string;
  readonly sourceId: string;
  readonly scheduleCron: string;
  readonly isEnabled: boolean;
  readonly timezone: string | null;
  readonly isManual: boolean;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string | null;
  readonly lastRun: MonitoringRunSummary | null;
}

export interface MonitoringSourceLastError {
  readonly id: string;
  readonly jobType: JobType;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly monitorJobId: string | null;
  readonly error: string | null;
}

export interface MonitoringSourceOverview {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly sourceType: SourceType;
  readonly tier: number;
  readonly isActive: boolean;
  readonly isManual: boolean;
  readonly lastCheckedAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastRun: MonitoringRunSummary | null;
  readonly lastError: MonitoringSourceLastError | null;
  readonly monitorJobs: readonly MonitoringMonitorJob[];
}

export interface MonitoringOverview {
  readonly generatedAt: string;
  readonly summary: MonitoringSummary;
  readonly sources: readonly MonitoringSourceOverview[];
}

export interface MonitoringJobRunsQuery {
  readonly status: JobRunStatus | null;
  readonly jobType: JobType | null;
  readonly sourceId: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly page: number;
  readonly pageSize: number;
}

export interface MonitoringJobRunsPage {
  readonly generatedAt: string;
  readonly query: MonitoringJobRunsQuery;
  readonly total: number;
  readonly totalPages: number;
  readonly items: readonly MonitoringJobRun[];
}

export interface MonitoringQueryIssue {
  readonly path: string;
  readonly message: string;
}

export type MonitoringJobRunsQueryParseResult =
  | { readonly success: true; readonly query: MonitoringJobRunsQuery }
  | { readonly success: false; readonly issues: readonly MonitoringQueryIssue[] };
