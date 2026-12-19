import type { DbClient } from "@stalcraft/db/client";
import { z } from "zod";
import {
  computeRunDurationMs,
  sanitizeMonitoringError,
  sanitizeQueueJobId,
  summarizeJobStats,
} from "./sanitize.ts";
import {
  DEFAULT_JOB_RUNS_PAGE_SIZE,
  JOB_RUN_STATUSES,
  JOB_TYPES,
  MAX_JOB_RUNS_PAGE,
  MAX_JOB_RUNS_PAGE_SIZE,
  type JobRunStatus,
  type JobType,
  type MonitoringJobRun,
  type MonitoringJobRunsPage,
  type MonitoringJobRunsQuery,
  type MonitoringJobRunsQueryParseResult,
  type MonitoringMonitorJob,
  type MonitoringOverview,
  type MonitoringRunSummary,
  type MonitoringSourceLastError,
  type MonitoringSourceOverview,
  type MonitoringSummary,
  type SourceType,
} from "./types.ts";

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_PATTERN = /^\d{1,9}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const ERROR_WINDOW_MS = DAY_MS;

function isValidDateOnly(value: string): boolean {
  const match = DATE_ONLY_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function utcDayStart(dateOnly: string): Date {
  const match = DATE_ONLY_PATTERN.exec(dateOnly);
  if (!match) {
    throw new Error("Invalid date-only value.");
  }
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

function nextUtcDayStart(dateOnly: string): Date {
  return new Date(utcDayStart(dateOnly).getTime() + DAY_MS);
}

function positiveIntString(max: number) {
  return z
    .string()
    .regex(POSITIVE_INT_PATTERN, "must be a positive integer")
    .transform((value) => Number(value))
    .pipe(z.number().int().min(1).max(max));
}

const monitoringJobRunsQuerySchema = z
  .object({
    status: z.enum(JOB_RUN_STATUSES).optional(),
    jobType: z.enum(JOB_TYPES).optional(),
    sourceId: z.string().regex(UUID_PATTERN, "must be a UUID").optional(),
    from: z.string().refine(isValidDateOnly, "must be a valid YYYY-MM-DD date").optional(),
    to: z.string().refine(isValidDateOnly, "must be a valid YYYY-MM-DD date").optional(),
    page: positiveIntString(MAX_JOB_RUNS_PAGE).optional(),
    pageSize: positiveIntString(MAX_JOB_RUNS_PAGE_SIZE).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.from && value.to && value.from > value.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "must not be earlier than from",
      });
    }
  });

function normalizeRawQuery(
  raw: Record<string, unknown> | URLSearchParams,
): Record<string, unknown> {
  let source: Record<string, unknown>;
  if (raw instanceof URLSearchParams) {
    const collected: Record<string, unknown> = {};
    for (const key of new Set(raw.keys())) {
      const value = raw.get(key);
      if (value !== null) {
        collected[key] = value;
      }
    }
    source = collected;
  } else {
    source = raw;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(source)) {
    const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        normalized[key] = trimmed;
      }
      continue;
    }
    if (value !== undefined && value !== null) {
      normalized[key] = value;
    }
  }
  return normalized;
}

/**
 * Validates and normalizes dashboard filter/search params. Empty strings are
 * treated as absent; unknown keys are ignored; page size and depth are bounded.
 */
export function parseMonitoringJobRunsQuery(
  raw: Record<string, unknown> | URLSearchParams,
): MonitoringJobRunsQueryParseResult {
  const parsed = monitoringJobRunsQuerySchema.safeParse(normalizeRawQuery(raw));
  if (!parsed.success) {
    return {
      success: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    };
  }
  const data = parsed.data;
  return {
    success: true,
    query: {
      status: data.status ?? null,
      jobType: data.jobType ?? null,
      sourceId: data.sourceId ?? null,
      from: data.from ?? null,
      to: data.to ?? null,
      page: data.page ?? 1,
      pageSize: data.pageSize ?? DEFAULT_JOB_RUNS_PAGE_SIZE,
    },
  };
}

export function defaultMonitoringJobRunsQuery(): MonitoringJobRunsQuery {
  return {
    status: null,
    jobType: null,
    sourceId: null,
    from: null,
    to: null,
    page: 1,
    pageSize: DEFAULT_JOB_RUNS_PAGE_SIZE,
  };
}

type TimestampValue = Date | string;

function toIso(value: TimestampValue): string {
  // `pg` already returns `Date` for timestamptz; avoid re-wrapping it.
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

const TIME_ZONE_CACHE_LIMIT = 256;
const timeZoneValidityCache = new Map<string, boolean>();

function isValidTimeZone(value: string): boolean {
  const cached = timeZoneValidityCache.get(value);
  if (cached !== undefined) {
    return cached;
  }
  let valid: boolean;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    valid = true;
  } catch {
    valid = false;
  }
  // Bounded cache: only a handful of distinct valid timezones is expected, and
  // building an Intl.DateTimeFormat is expensive relative to the whole mapping.
  if (timeZoneValidityCache.size < TIME_ZONE_CACHE_LIMIT) {
    timeZoneValidityCache.set(value, valid);
  }
  return valid;
}

function sanitizeTimeZone(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    return null;
  }
  return isValidTimeZone(trimmed) ? trimmed : null;
}

interface RunFieldsRow {
  readonly id: string;
  readonly job_type: JobType;
  readonly status: JobRunStatus;
  readonly started_at: TimestampValue;
  readonly finished_at: TimestampValue | null;
  readonly error: string | null;
  readonly stats: unknown;
}

function mapRunSummary(row: RunFieldsRow): MonitoringRunSummary {
  return {
    id: row.id,
    jobType: row.job_type,
    status: row.status,
    startedAt: toIso(row.started_at),
    finishedAt: row.finished_at === null ? null : toIso(row.finished_at),
    durationMs: computeRunDurationMs(row.started_at, row.finished_at),
    error: sanitizeMonitoringError(row.error),
    stats: summarizeJobStats(row.stats),
  };
}

export interface MonitoringQueryOptions {
  readonly now?: Date;
}

interface SummaryRow {
  readonly total_sources: number;
  readonly active_sources: number;
  readonly enabled_monitor_jobs: number;
  readonly errors_last_24h: number;
  readonly running_job_runs: number;
}

/**
 * Summary metrics computed by PostgreSQL aggregates (no history is loaded into
 * memory). Definitions:
 * - totalSources: all rows in `sources`;
 * - activeSources: `sources.is_active = true`;
 * - enabledMonitorJobs: `monitor_jobs.is_enabled = true`;
 * - errorsLast24h: `job_runs.status = 'error'` with `started_at` in
 *   `[now - 24h, now]` (`skipped` is never counted as an error);
 * - runningJobRuns: `job_runs.status = 'running'` (current, no time window).
 */
export async function getMonitoringSummary(
  client: DbClient,
  options: MonitoringQueryOptions = {},
): Promise<MonitoringSummary> {
  const now = options.now ?? new Date();
  const windowStart = new Date(now.getTime() - ERROR_WINDOW_MS);
  const result = await client.pool.query<SummaryRow>(
    `select
       (select count(*)::int from sources) as total_sources,
       (select count(*)::int from sources where is_active) as active_sources,
       (select count(*)::int from monitor_jobs where is_enabled) as enabled_monitor_jobs,
       (select count(*)::int from job_runs
         where status = 'error' and started_at >= $1 and started_at <= $2) as errors_last_24h,
       (select count(*)::int from job_runs where status = 'running') as running_job_runs`,
    [windowStart, now],
  );
  const row = result.rows[0];
  return {
    totalSources: Number(row?.total_sources ?? 0),
    activeSources: Number(row?.active_sources ?? 0),
    enabledMonitorJobs: Number(row?.enabled_monitor_jobs ?? 0),
    errorsLast24h: Number(row?.errors_last_24h ?? 0),
    runningJobRuns: Number(row?.running_job_runs ?? 0),
    windowStart: windowStart.toISOString(),
    windowEnd: now.toISOString(),
  };
}

interface SourceRow {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly source_type: SourceType;
  readonly tier: number;
  readonly is_active: boolean;
  readonly is_manual: boolean;
  readonly last_checked_at: TimestampValue | null;
  readonly last_success_at: TimestampValue | null;
}

interface MonitorJobRow {
  readonly id: string;
  readonly source_id: string;
  readonly schedule_cron: string;
  readonly is_enabled: boolean;
  readonly timezone: string | null;
  readonly is_manual: boolean;
  readonly last_run_at: TimestampValue | null;
  readonly next_run_at: TimestampValue | null;
  readonly last_run_id: string | null;
  readonly last_run_job_type: JobType | null;
  readonly last_run_status: JobRunStatus | null;
  readonly last_run_started_at: TimestampValue | null;
  readonly last_run_finished_at: TimestampValue | null;
  readonly last_run_error: string | null;
  readonly last_run_stats: unknown;
}

interface SourceErrorRow {
  readonly source_id: string;
  readonly le_id: string | null;
  readonly le_job_type: JobType | null;
  readonly le_started_at: TimestampValue | null;
  readonly le_finished_at: TimestampValue | null;
  readonly le_error: string | null;
  readonly le_monitor_job_id: string | null;
}

function isNewerRun(candidate: MonitoringRunSummary, current: MonitoringRunSummary): boolean {
  if (candidate.startedAt !== current.startedAt) {
    return candidate.startedAt > current.startedAt;
  }
  return candidate.id > current.id;
}

/**
 * Read-only overview of all sources, their monitor schedules and latest runs.
 * Uses a constant number of SQL queries (no N+1); raw `fetch_config`,
 * source URLs, monitor `config` and raw `stats`/`error` are never returned.
 * The independent queries run concurrently; a source's latest run is the
 * newest `lastRun` among its monitor jobs (each job's latest run is selected
 * by `started_at DESC, id DESC`), and the latest error per source is selected
 * in PostgreSQL with `DISTINCT ON (source_id)`.
 */
export async function getMonitoringOverview(
  client: DbClient,
  options: MonitoringQueryOptions = {},
): Promise<MonitoringOverview> {
  const now = options.now ?? new Date();
  const [summary, sourceResult, jobResult, errorResult] = await Promise.all([
    getMonitoringSummary(client, { now }),
    client.pool.query<SourceRow>(
      `select s.id,
              s.code,
              s.title,
              s.source_type,
              s.tier,
              s.is_active,
              (s.source_type = 'owner_observation'
                or lower(coalesce(s.fetch_config->>'manual', 'false')) = 'true') as is_manual,
              s.last_checked_at,
              s.last_success_at
         from sources s
        order by lower(s.title) asc, s.id asc`,
    ),
    client.pool.query<MonitorJobRow>(
      `select mj.id,
              mj.source_id,
              mj.schedule_cron,
              mj.is_enabled,
              case
                when jsonb_typeof(mj.config->'timezone') = 'string'
                  then left(mj.config->>'timezone', 64)
                else null
              end as timezone,
              (s.source_type = 'owner_observation'
                or lower(coalesce(s.fetch_config->>'manual', 'false')) = 'true'
                or lower(coalesce(mj.config->>'manual', 'false')) = 'true') as is_manual,
              mj.last_run_at,
              mj.next_run_at,
              lr.id as last_run_id,
              lr.job_type as last_run_job_type,
              lr.status as last_run_status,
              lr.started_at as last_run_started_at,
              lr.finished_at as last_run_finished_at,
              lr.error as last_run_error,
              lr.stats as last_run_stats
         from monitor_jobs mj
         join sources s on s.id = mj.source_id
         left join lateral (
           select jr.id, jr.job_type, jr.status, jr.started_at, jr.finished_at, jr.error, jr.stats
             from job_runs jr
            where jr.monitor_job_id = mj.id
            order by jr.started_at desc nulls last, jr.id desc nulls last
            limit 1
         ) lr on true
        order by mj.source_id asc, mj.created_at asc, mj.id asc`,
    ),
    client.pool.query<SourceErrorRow>(
      `select e.source_id,
              e.id as le_id,
              e.job_type as le_job_type,
              e.started_at as le_started_at,
              e.finished_at as le_finished_at,
              e.error as le_error,
              e.monitor_job_id as le_monitor_job_id
         from (
           select distinct on (mj.source_id)
                  mj.source_id,
                  jr.id,
                  jr.job_type,
                  jr.started_at,
                  jr.finished_at,
                  jr.error,
                  jr.monitor_job_id
             from job_runs jr
             join monitor_jobs mj on mj.id = jr.monitor_job_id
            where jr.status = 'error'
            order by mj.source_id asc, jr.started_at desc nulls last, jr.id desc nulls last
         ) e`,
    ),
  ]);

  const jobsBySource = new Map<string, MonitoringMonitorJob[]>();
  const latestRunBySource = new Map<string, MonitoringRunSummary>();
  for (const row of jobResult.rows) {
    let lastRun: MonitoringRunSummary | null = null;
    if (
      row.last_run_id !== null &&
      row.last_run_job_type !== null &&
      row.last_run_status !== null &&
      row.last_run_started_at !== null
    ) {
      lastRun = mapRunSummary({
        id: row.last_run_id,
        job_type: row.last_run_job_type,
        status: row.last_run_status,
        started_at: row.last_run_started_at,
        finished_at: row.last_run_finished_at,
        error: row.last_run_error,
        stats: row.last_run_stats,
      });
      const currentLatest = latestRunBySource.get(row.source_id);
      if (currentLatest === undefined || isNewerRun(lastRun, currentLatest)) {
        latestRunBySource.set(row.source_id, lastRun);
      }
    }
    const job: MonitoringMonitorJob = {
      id: row.id,
      sourceId: row.source_id,
      scheduleCron: row.schedule_cron,
      isEnabled: row.is_enabled,
      timezone: sanitizeTimeZone(row.timezone),
      isManual: row.is_manual,
      lastRunAt: row.last_run_at === null ? null : toIso(row.last_run_at),
      nextRunAt: row.next_run_at === null ? null : toIso(row.next_run_at),
      lastRun,
    };
    const existing = jobsBySource.get(row.source_id);
    if (existing) {
      existing.push(job);
    } else {
      jobsBySource.set(row.source_id, [job]);
    }
  }

  const lastErrorBySource = new Map<string, MonitoringSourceLastError>();
  for (const row of errorResult.rows) {
    if (row.le_id !== null && row.le_job_type !== null && row.le_started_at !== null) {
      lastErrorBySource.set(row.source_id, {
        id: row.le_id,
        jobType: row.le_job_type,
        startedAt: toIso(row.le_started_at),
        finishedAt: row.le_finished_at === null ? null : toIso(row.le_finished_at),
        monitorJobId: row.le_monitor_job_id,
        error: sanitizeMonitoringError(row.le_error),
      });
    }
  }

  const sources: MonitoringSourceOverview[] = sourceResult.rows.map((row) => ({
    id: row.id,
    code: row.code,
    title: row.title,
    sourceType: row.source_type,
    tier: Number(row.tier),
    isActive: row.is_active,
    isManual: row.is_manual,
    lastCheckedAt: row.last_checked_at === null ? null : toIso(row.last_checked_at),
    lastSuccessAt: row.last_success_at === null ? null : toIso(row.last_success_at),
    lastRun: latestRunBySource.get(row.id) ?? null,
    lastError: lastErrorBySource.get(row.id) ?? null,
    monitorJobs: jobsBySource.get(row.id) ?? [],
  }));

  return { generatedAt: now.toISOString(), summary, sources };
}

interface JobRunRow extends RunFieldsRow {
  readonly monitor_job_id: string | null;
  readonly queue_job_id: string | null;
  readonly source_id: string | null;
  readonly source_code: string | null;
  readonly source_title: string | null;
}

/**
 * Paginated, filtered history of `job_runs`. Filtering, stable ordering
 * (`started_at DESC, id DESC`) and pagination are executed in PostgreSQL;
 * `error` and `stats` are sanitized before being returned.
 *
 * Date filters (`from`/`to`) are inclusive UTC calendar days: `from` matches
 * `started_at >= from 00:00:00Z`, `to` matches `started_at < next day 00:00:00Z`.
 * `sourceId` matches runs linked to a monitor job of that source; runs without
 * `monitor_job_id` are not matched by a source filter.
 */
export async function getMonitoringJobRuns(
  client: DbClient,
  query: MonitoringJobRunsQuery,
  options: MonitoringQueryOptions = {},
): Promise<MonitoringJobRunsPage> {
  const now = options.now ?? new Date();
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (query.status !== null) {
    params.push(query.status);
    conditions.push(`jr.status = $${params.length}::job_run_status`);
  }
  if (query.jobType !== null) {
    params.push(query.jobType);
    conditions.push(`jr.job_type = $${params.length}::job_type`);
  }
  if (query.sourceId !== null) {
    params.push(query.sourceId);
    conditions.push(`mj.source_id = $${params.length}::uuid`);
  }
  if (query.from !== null) {
    params.push(utcDayStart(query.from));
    conditions.push(`jr.started_at >= $${params.length}`);
  }
  if (query.to !== null) {
    params.push(nextUtcDayStart(query.to));
    conditions.push(`jr.started_at < $${params.length}`);
  }
  const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
  // Only the source filter needs `monitor_jobs`; `count(*)` over a left join
  // on the `monitor_jobs` primary key returns the same total as over `job_runs`.
  const hasSourceFilter = query.sourceId !== null;

  const countResult = await client.pool.query<{ total: number }>(
    `select count(*)::int as total
       from job_runs jr
       ${hasSourceFilter ? "left join monitor_jobs mj on mj.id = jr.monitor_job_id" : ""}
       ${where}`,
    params,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const offset = (query.page - 1) * query.pageSize;
  const rowParams = [...params, query.pageSize, offset];
  const limitPlaceholder = `$${rowParams.length - 1}`;
  const offsetPlaceholder = `$${rowParams.length}`;
  // Top-N page ids are selected (and ordered) before joining the small
  // `monitor_jobs`/`sources` lookup tables, so deep OFFSET does not join or
  // sort the whole history.
  const rowsResult = await client.pool.query<JobRunRow>(
    `select jr.id,
            jr.job_type,
            jr.status,
            jr.monitor_job_id,
            jr.queue_job_id,
            jr.started_at,
            jr.finished_at,
            jr.stats,
            jr.error,
            mj.source_id,
            s.code as source_code,
            s.title as source_title
       from (
         select jr.id,
                jr.job_type,
                jr.status,
                jr.monitor_job_id,
                jr.queue_job_id,
                jr.started_at,
                jr.finished_at,
                jr.stats,
                jr.error
           from job_runs jr
           ${hasSourceFilter ? "join monitor_jobs mj on mj.id = jr.monitor_job_id" : ""}
           ${where}
          order by jr.started_at desc nulls last, jr.id desc nulls last
          limit ${limitPlaceholder} offset ${offsetPlaceholder}
       ) jr
       left join monitor_jobs mj on mj.id = jr.monitor_job_id
       left join sources s on s.id = mj.source_id
      order by jr.started_at desc nulls last, jr.id desc nulls last`,
    rowParams,
  );

  const items: MonitoringJobRun[] = rowsResult.rows.map((row) => ({
    ...mapRunSummary(row),
    monitorJobId: row.monitor_job_id,
    queueJobId: sanitizeQueueJobId(row.queue_job_id),
    source:
      row.source_id !== null && row.source_code !== null && row.source_title !== null
        ? { id: row.source_id, code: row.source_code, title: row.source_title }
        : null,
  }));

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
  return {
    generatedAt: now.toISOString(),
    query,
    total,
    totalPages,
    items,
  };
}
