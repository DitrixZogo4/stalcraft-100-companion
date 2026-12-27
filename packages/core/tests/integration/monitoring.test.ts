import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  defaultMonitoringJobRunsQuery,
  getMonitoringJobRuns,
  getMonitoringOverview,
  getMonitoringSummary,
  type MonitoringJobRunsQuery,
} from "../../src/index.ts";
import { createTestClient, resetTestDatabase } from "../helpers.ts";

let client: DbClient;

const ids = {
  official: "0199f0a0-0000-7000-8000-000000000101",
  manual: "0199f0a0-0000-7000-8000-000000000102",
  disabled: "0199f0a0-0000-7000-8000-000000000103",
  noJobs: "0199f0a0-0000-7000-8000-000000000104",
  multiSchedule: "0199f0a0-0000-7000-8000-000000000105",
  errorSource: "0199f0a0-0000-7000-8000-000000000106",
} as const;

const jobIds = {
  official: "0199f0a0-0000-7000-8000-000000000201",
  manual: "0199f0a0-0000-7000-8000-000000000202",
  disabled: "0199f0a0-0000-7000-8000-000000000203",
  multiA: "0199f0a0-0000-7000-8000-000000000204",
  multiB: "0199f0a0-0000-7000-8000-000000000205",
  errorSource: "0199f0a0-0000-7000-8000-000000000206",
} as const;

const runIds = {
  ok: "0199f0a0-0000-7000-8000-000000000301",
  running: "0199f0a0-0000-7000-8000-000000000302",
  skipped: "0199f0a0-0000-7000-8000-000000000303",
  error: "0199f0a0-0000-7000-8000-000000000304",
  oldError: "0199f0a0-0000-7000-8000-000000000305",
  manualSkipped: "0199f0a0-0000-7000-8000-000000000306",
  multiB: "0199f0a0-0000-7000-8000-000000000307",
  orphan: "0199f0a0-0000-7000-8000-000000000308",
} as const;

const NOW = new Date("2026-03-15T12:00:00.000Z");

async function insertSource(source: {
  id: string;
  code: string;
  title: string;
  url?: string;
  sourceType: string;
  tier: number;
  isActive?: boolean;
  fetchConfig?: unknown;
  lastCheckedAt?: string | null;
  lastSuccessAt?: string | null;
}): Promise<void> {
  await client.pool.query(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                          last_checked_at, last_success_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5::source_type, $6, $7::jsonb, $8, $9, $10, $11, $11)`,
    [
      source.id,
      source.code,
      source.title,
      source.url ?? "https://example.invalid/source",
      source.sourceType,
      source.tier,
      JSON.stringify(source.fetchConfig ?? {}),
      source.isActive ?? true,
      source.lastCheckedAt ?? null,
      source.lastSuccessAt ?? null,
      "2026-03-01T00:00:00.000Z",
    ],
  );
}

async function insertMonitorJob(job: {
  id: string;
  sourceId: string;
  scheduleCron: string;
  isEnabled: boolean;
  config?: unknown;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  createdAt?: string;
}): Promise<void> {
  await client.pool.query(
    `insert into monitor_jobs (id, source_id, schedule_cron, is_enabled, config,
                               last_run_at, next_run_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $8)`,
    [
      job.id,
      job.sourceId,
      job.scheduleCron,
      job.isEnabled,
      JSON.stringify(job.config ?? {}),
      job.lastRunAt ?? null,
      job.nextRunAt ?? null,
      job.createdAt ?? "2026-03-01T00:00:00.000Z",
    ],
  );
}

async function insertRun(run: {
  id: string;
  jobType: string;
  monitorJobId?: string | null;
  queueJobId?: string | null;
  startedAt: string;
  finishedAt?: string | null;
  status: string;
  stats?: unknown;
  error?: string | null;
}): Promise<void> {
  await client.pool.query(
    `insert into job_runs (id, job_type, monitor_job_id, queue_job_id, started_at, finished_at,
                           status, stats, error, created_at)
     values ($1, $2::job_type, $3, $4, $5, $6, $7::job_run_status, $8::jsonb, $9, $5)`,
    [
      run.id,
      run.jobType,
      run.monitorJobId ?? null,
      run.queueJobId ?? null,
      run.startedAt,
      run.finishedAt ?? null,
      run.status,
      JSON.stringify(run.stats ?? {}),
      run.error ?? null,
    ],
  );
}

function query(overrides: Partial<MonitoringJobRunsQuery> = {}): MonitoringJobRunsQuery {
  return { ...defaultMonitoringJobRunsQuery(), ...overrides };
}

beforeAll(async () => {
  client = await createTestClient();
  await resetTestDatabase(client);
  await applyMigrations(client);
});

afterAll(async () => {
  await closeDbClient(client);
});

describe("monitoring dashboard queries with only the seeded manual source and no history", () => {
  it("returns baseline aggregates, the seeded manual source without jobs and empty history", async () => {
    const summary = await getMonitoringSummary(client, { now: NOW });
    expect(summary).toEqual({
      totalSources: 2,
      activeSources: 1,
      enabledMonitorJobs: 0,
      errorsLast24h: 0,
      runningJobRuns: 0,
      windowStart: "2026-03-14T12:00:00.000Z",
      windowEnd: "2026-03-15T12:00:00.000Z",
    });

    const overview = await getMonitoringOverview(client, { now: NOW });
    expect(overview.generatedAt).toBe("2026-03-15T12:00:00.000Z");
    expect(overview.summary).toEqual(summary);
    expect(overview.sources).toHaveLength(2);
    const seeded = overview.sources.find((source) => source.code === "manual_owner_observation");
    expect(seeded).toBeDefined();
    expect(seeded?.sourceType).toBe("owner_observation");
    expect(seeded?.isManual).toBe(true);
    expect(seeded?.monitorJobs).toEqual([]);
    expect(seeded?.lastRun).toBeNull();
    expect(seeded?.lastError).toBeNull();
    const exbo = overview.sources.find((source) => source.code === "stalzone_item_database_github");
    expect(exbo).toBeDefined();
    expect(exbo?.isActive).toBe(false);
    expect(exbo?.isManual).toBe(false);
    expect(exbo?.monitorJobs).toEqual([]);
    expect(exbo?.lastRun).toBeNull();
    expect(exbo?.lastError).toBeNull();

    const runs = await getMonitoringJobRuns(client, query(), { now: NOW });
    expect(runs.total).toBe(0);
    expect(runs.totalPages).toBe(0);
    expect(runs.items).toEqual([]);
  });
});

describe("monitoring dashboard queries with fixtures", () => {
  beforeAll(async () => {
    // All rows below are synthetic test fixtures (example.invalid, test codes).
    await insertSource({
      id: ids.official,
      code: "test_official_site",
      title: "Тестовый официальный источник",
      sourceType: "official_site",
      tier: 0,
      fetchConfig: {
        secretHeader: "Bearer fixture-secret-token",
        url: "https://example.invalid/feed",
      },
      lastCheckedAt: "2026-03-15T10:00:00.000Z",
      lastSuccessAt: "2026-03-15T10:00:00.000Z",
    });
    await insertSource({
      id: ids.manual,
      code: "test_manual_observation_fixture",
      title: "Ручное наблюдение владельца (тест)",
      sourceType: "owner_observation",
      tier: 3,
      fetchConfig: { manual: true },
    });
    await insertSource({
      id: ids.disabled,
      code: "test_disabled_source",
      title: "Тестовый отключённый источник",
      sourceType: "official_news",
      tier: 1,
      isActive: false,
    });
    await insertSource({
      id: ids.noJobs,
      code: "test_source_without_jobs",
      title: "Тестовый источник без заданий",
      sourceType: "wiki",
      tier: 2,
    });
    await insertSource({
      id: ids.multiSchedule,
      code: "test_multi_schedule",
      title: "Тестовый источник с несколькими расписаниями",
      sourceType: "patch_notes",
      tier: 1,
    });
    await insertSource({
      id: ids.errorSource,
      code: "test_error_source",
      title: "Тестовый источник с ошибкой",
      sourceType: "official_social",
      tier: 1,
      fetchConfig: { manual: false },
      lastCheckedAt: "2026-03-15T09:00:00.000Z",
      lastSuccessAt: "2026-03-14T09:00:00.000Z",
    });

    await insertMonitorJob({
      id: jobIds.official,
      sourceId: ids.official,
      scheduleCron: "*/15 * * * *",
      isEnabled: true,
      config: { timezone: "Europe/Moscow", secretToken: "fixture-job-token" },
      lastRunAt: "2026-03-15T10:00:00.000Z",
      nextRunAt: "2026-03-15T12:15:00.000Z",
    });
    await insertMonitorJob({
      id: jobIds.manual,
      sourceId: ids.manual,
      scheduleCron: "0 0 * * *",
      isEnabled: false,
      config: { manual: true, timezone: "Invalid/Zone" },
    });
    await insertMonitorJob({
      id: jobIds.disabled,
      sourceId: ids.disabled,
      scheduleCron: "0 */6 * * *",
      isEnabled: false,
      config: {},
    });
    await insertMonitorJob({
      id: jobIds.multiA,
      sourceId: ids.multiSchedule,
      scheduleCron: "0 * * * *",
      isEnabled: true,
      config: { timezone: "UTC" },
      createdAt: "2026-03-01T00:00:00.000Z",
    });
    await insertMonitorJob({
      id: jobIds.multiB,
      sourceId: ids.multiSchedule,
      scheduleCron: "30 4 * * 1",
      isEnabled: false,
      config: {},
      createdAt: "2026-03-02T00:00:00.000Z",
    });
    await insertMonitorJob({
      id: jobIds.errorSource,
      sourceId: ids.errorSource,
      scheduleCron: "0 * * * *",
      isEnabled: true,
      config: { timezone: "UTC" },
    });

    await insertRun({
      id: runIds.ok,
      jobType: "source_monitor",
      monitorJobId: jobIds.official,
      queueJobId: "pg-boss-fixture-ok",
      startedAt: "2026-03-15T10:00:00.000Z",
      finishedAt: "2026-03-15T10:00:02.500Z",
      status: "ok",
      stats: { attempt: 1, httpStatus: 200, bytes: 2048, notModified: false },
    });
    await insertRun({
      id: runIds.running,
      jobType: "source_monitor",
      monitorJobId: jobIds.official,
      queueJobId: "pg-boss-fixture-running",
      startedAt: "2026-03-15T11:59:00.000Z",
      status: "running",
      stats: { attempt: 1 },
    });
    await insertRun({
      id: runIds.skipped,
      jobType: "source_monitor",
      monitorJobId: jobIds.disabled,
      startedAt: "2026-03-15T11:00:00.000Z",
      finishedAt: "2026-03-15T11:00:00.100Z",
      status: "skipped",
      stats: { skipped: true, reason: "monitor_job_disabled" },
    });
    await insertRun({
      id: runIds.error,
      jobType: "source_monitor",
      monitorJobId: jobIds.errorSource,
      queueJobId: "pg-boss-fixture-error",
      startedAt: "2026-03-15T09:00:00.000Z",
      finishedAt: "2026-03-15T09:00:03.000Z",
      status: "error",
      error:
        "Upstream failed postgresql://owner:fixture-db-password@db.internal:5432/prod Authorization: Bearer fixture-bearer-token api_key=fixture-api-key\n    at fetchSource (/app/apps/worker/src/source-monitor.ts:42:13)",
      stats: {
        attempt: 2,
        httpStatus: 503,
        skipped: false,
        reason: "fetch_failed",
        nested: { secret: "fixture-nested-secret" },
        rawResponse: "<html>fixture raw body</html>",
      },
    });
    await insertRun({
      id: runIds.oldError,
      jobType: "change_detect",
      monitorJobId: jobIds.official,
      startedAt: "2026-03-14T11:59:59.000Z",
      finishedAt: "2026-03-14T12:00:01.000Z",
      status: "error",
      error: "Old error outside the 24h window",
    });
    await insertRun({
      id: runIds.manualSkipped,
      jobType: "source_monitor",
      monitorJobId: jobIds.manual,
      startedAt: "2026-03-15T08:00:00.000Z",
      finishedAt: "2026-03-15T08:00:00.050Z",
      status: "skipped",
      stats: { skipped: true, reason: "manual_source" },
    });
    await insertRun({
      id: runIds.multiB,
      jobType: "source_monitor",
      monitorJobId: jobIds.multiB,
      startedAt: "2026-03-15T07:00:00.000Z",
      finishedAt: "2026-03-15T07:00:01.000Z",
      status: "ok",
      stats: { attempt: 1, changed: true },
    });
    await insertRun({
      id: runIds.orphan,
      jobType: "other",
      startedAt: "2026-03-15T06:00:00.000Z",
      finishedAt: "2026-03-15T06:00:00.250Z",
      status: "ok",
      stats: { smoke: true },
    });
  });

  it("computes summary aggregates from PostgreSQL matching direct counts and the 24h window", async () => {
    const summary = await getMonitoringSummary(client, { now: NOW });
    const direct = await client.pool.query<{
      total_sources: number;
      active_sources: number;
      enabled_jobs: number;
      errors_in_window: number;
      running: number;
    }>(
      `select
         (select count(*)::int from sources) as total_sources,
         (select count(*)::int from sources where is_active) as active_sources,
         (select count(*)::int from monitor_jobs where is_enabled) as enabled_jobs,
         (select count(*)::int from job_runs
           where status = 'error' and started_at >= $1 and started_at <= $2) as errors_in_window,
         (select count(*)::int from job_runs where status = 'running') as running`,
      [new Date(NOW.getTime() - 24 * 60 * 60 * 1000), NOW],
    );
    const expected = direct.rows[0];
    expect(expected).toBeDefined();
    expect(summary.totalSources).toBe(expected?.total_sources);
    expect(summary.activeSources).toBe(expected?.active_sources);
    expect(summary.enabledMonitorJobs).toBe(expected?.enabled_jobs);
    expect(summary.errorsLast24h).toBe(expected?.errors_in_window);
    expect(summary.runningJobRuns).toBe(expected?.running);

    // Fixture-specific checks: 8 sources (manual seed + inactive EXBO seed + 6 fixtures), 6 active, 3 enabled jobs,
    // 1 error inside the window (the old error is outside; skipped is not an error),
    // 1 running job.
    expect(summary.totalSources).toBe(8);
    expect(summary.activeSources).toBe(6);
    expect(summary.enabledMonitorJobs).toBe(3);
    expect(summary.errorsLast24h).toBe(1);
    expect(summary.runningJobRuns).toBe(1);
    expect(summary.windowStart).toBe("2026-03-14T12:00:00.000Z");
    expect(summary.windowEnd).toBe("2026-03-15T12:00:00.000Z");

    // A different `now` shifts the window: the old error becomes "recent" only if
    // the window still includes its started_at; moving far ahead excludes both.
    const future = await getMonitoringSummary(client, {
      now: new Date("2026-03-20T00:00:00.000Z"),
    });
    expect(future.errorsLast24h).toBe(0);
    expect(future.runningJobRuns).toBe(1);
  });

  it("returns sources with schedules, manual flags and latest run/error per source", async () => {
    const overview = await getMonitoringOverview(client, { now: NOW });
    expect(overview.sources).toHaveLength(8);
    const byCode = new Map(overview.sources.map((source) => [source.code, source]));

    const official = byCode.get("test_official_site");
    expect(official).toBeDefined();
    expect(official?.title).toBe("Тестовый официальный источник");
    expect(official?.sourceType).toBe("official_site");
    expect(official?.tier).toBe(0);
    expect(official?.isActive).toBe(true);
    expect(official?.isManual).toBe(false);
    expect(official?.lastCheckedAt).toBe("2026-03-15T10:00:00.000Z");
    expect(official?.lastSuccessAt).toBe("2026-03-15T10:00:00.000Z");
    expect(official?.monitorJobs).toHaveLength(1);
    const officialJob = official?.monitorJobs[0];
    expect(officialJob?.scheduleCron).toBe("*/15 * * * *");
    expect(officialJob?.isEnabled).toBe(true);
    expect(officialJob?.timezone).toBe("Europe/Moscow");
    expect(officialJob?.isManual).toBe(false);
    expect(officialJob?.nextRunAt).toBe("2026-03-15T12:15:00.000Z");
    expect(officialJob?.lastRunAt).toBe("2026-03-15T10:00:00.000Z");
    // Latest run of this monitor job is the currently running one (newest started_at).
    expect(officialJob?.lastRun?.id).toBe(runIds.running);
    expect(officialJob?.lastRun?.status).toBe("running");
    expect(officialJob?.lastRun?.durationMs).toBeNull();
    expect(officialJob?.lastRun?.finishedAt).toBeNull();
    // Latest run of the source across all its jobs is also the running one;
    // the last error of the source is the old change_detect error.
    expect(official?.lastRun?.id).toBe(runIds.running);
    expect(official?.lastError?.id).toBe(runIds.oldError);
    expect(official?.lastError?.jobType).toBe("change_detect");
    expect(official?.lastError?.error).toBe("Old error outside the 24h window");

    const manual = byCode.get("test_manual_observation_fixture");
    expect(manual?.isManual).toBe(true);
    expect(manual?.sourceType).toBe("owner_observation");
    expect(manual?.tier).toBe(3);
    expect(manual?.lastRun?.status).toBe("skipped");
    expect(manual?.lastRun?.stats).toEqual({ skipped: true, reason: "manual_source" });
    expect(manual?.monitorJobs[0]?.isManual).toBe(true);
    expect(manual?.monitorJobs[0]?.isEnabled).toBe(false);
    // Invalid timezone from monitor_jobs.config is not exposed as-is.
    expect(manual?.monitorJobs[0]?.timezone).toBeNull();

    const disabled = byCode.get("test_disabled_source");
    expect(disabled?.isActive).toBe(false);
    expect(disabled?.monitorJobs[0]?.isEnabled).toBe(false);
    expect(disabled?.lastRun?.status).toBe("skipped");

    const noJobs = byCode.get("test_source_without_jobs");
    expect(noJobs?.monitorJobs).toEqual([]);
    expect(noJobs?.lastRun).toBeNull();
    expect(noJobs?.lastError).toBeNull();

    const multi = byCode.get("test_multi_schedule");
    expect(multi?.monitorJobs.map((job) => job.scheduleCron)).toEqual(["0 * * * *", "30 4 * * 1"]);
    expect(multi?.monitorJobs.map((job) => job.isEnabled)).toEqual([true, false]);
    expect(multi?.lastRun?.id).toBe(runIds.multiB);
    expect(multi?.lastRun?.durationMs).toBe(1000);

    const errorSource = byCode.get("test_error_source");
    expect(errorSource?.lastRun?.id).toBe(runIds.error);
    expect(errorSource?.lastRun?.status).toBe("error");
    expect(errorSource?.lastRun?.durationMs).toBe(3000);
    expect(errorSource?.lastError?.id).toBe(runIds.error);
    expect(errorSource?.lastError?.monitorJobId).toBe(jobIds.errorSource);
    // Safe error text only: no secrets, stack frames, raw URL credentials.
    expect(errorSource?.lastError?.error).not.toBeNull();
    const safeError = errorSource?.lastError?.error ?? "";
    for (const forbidden of [
      "fixture-db-password",
      "db.internal",
      "fixture-bearer-token",
      "fixture-api-key",
      "at fetchSource",
      "source-monitor.ts",
      "fixture-nested-secret",
      "fixture raw body",
      "fixture-secret-token",
      "fixture-job-token",
    ]) {
      expect(safeError).not.toContain(forbidden);
    }
    expect(safeError.length).toBeLessThanOrEqual(500);

    // Raw stats allow-list: unknown keys and nested values are dropped.
    expect(errorSource?.lastRun?.stats).toEqual({
      attempt: 2,
      httpStatus: 503,
      skipped: false,
      reason: "fetch_failed",
    });

    // Source isolation: an error on one source does not affect others.
    expect(official?.lastRun?.status).toBe("running");
    expect(multi?.lastRun?.status).toBe("ok");
  });

  it("never exposes raw fetch_config, source URLs or monitor config in the overview", async () => {
    const overview = await getMonitoringOverview(client, { now: NOW });
    const serialized = JSON.stringify(overview);
    for (const forbidden of [
      "fixture-secret-token",
      "fixture-job-token",
      "fixture-db-password",
      "fixture-bearer-token",
      "fixture-api-key",
      "https://example.invalid",
      "fetchConfig",
      "fetch_config",
      "secretHeader",
      "secretToken",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("lists job runs newest first with statuses, durations, stats and safe errors", async () => {
    const page = await getMonitoringJobRuns(client, query({ pageSize: 100 }), { now: NOW });
    expect(page.total).toBe(8);
    expect(page.totalPages).toBe(1);
    expect(page.items).toHaveLength(8);

    const idsInOrder = page.items.map((item) => item.id);
    expect(idsInOrder).toEqual([
      runIds.running,
      runIds.skipped,
      runIds.ok,
      runIds.error,
      runIds.manualSkipped,
      runIds.multiB,
      runIds.orphan,
      runIds.oldError,
    ]);

    const byId = new Map(page.items.map((item) => [item.id, item]));
    expect(byId.get(runIds.running)?.status).toBe("running");
    expect(byId.get(runIds.running)?.durationMs).toBeNull();
    expect(byId.get(runIds.running)?.source?.code).toBe("test_official_site");
    expect(byId.get(runIds.ok)?.status).toBe("ok");
    expect(byId.get(runIds.ok)?.durationMs).toBe(2500);
    expect(byId.get(runIds.ok)?.queueJobId).toBe("pg-boss-fixture-ok");
    expect(byId.get(runIds.skipped)?.status).toBe("skipped");
    expect(byId.get(runIds.error)?.status).toBe("error");
    expect(byId.get(runIds.error)?.source?.code).toBe("test_error_source");
    expect(byId.get(runIds.orphan)?.source).toBeNull();
    expect(byId.get(runIds.orphan)?.monitorJobId).toBeNull();
    expect(byId.get(runIds.orphan)?.stats).toEqual({ smoke: true });

    const errorRun = byId.get(runIds.error);
    expect(errorRun?.error).not.toBeNull();
    expect(errorRun?.error).not.toContain("fixture-db-password");
    expect(errorRun?.error).not.toContain("at fetchSource");
    expect(errorRun?.stats).toEqual({
      attempt: 2,
      httpStatus: 503,
      skipped: false,
      reason: "fetch_failed",
    });
  });

  it("filters history by status, job type, source and inclusive UTC date range", async () => {
    const errors = await getMonitoringJobRuns(client, query({ status: "error" }), { now: NOW });
    expect(errors.items.map((item) => item.id)).toEqual([runIds.error, runIds.oldError]);

    const skipped = await getMonitoringJobRuns(client, query({ status: "skipped" }), { now: NOW });
    expect(skipped.items.map((item) => item.id)).toEqual([runIds.skipped, runIds.manualSkipped]);

    const changeDetect = await getMonitoringJobRuns(client, query({ jobType: "change_detect" }), {
      now: NOW,
    });
    expect(changeDetect.items.map((item) => item.id)).toEqual([runIds.oldError]);

    const multiSource = await getMonitoringJobRuns(client, query({ sourceId: ids.multiSchedule }), {
      now: NOW,
    });
    expect(multiSource.items.map((item) => item.id)).toEqual([runIds.multiB]);

    const officialSource = await getMonitoringJobRuns(client, query({ sourceId: ids.official }), {
      now: NOW,
    });
    expect(officialSource.items.map((item) => item.id)).toEqual([
      runIds.running,
      runIds.ok,
      runIds.oldError,
    ]);

    const combined = await getMonitoringJobRuns(
      client,
      query({ sourceId: ids.official, status: "error" }),
      { now: NOW },
    );
    expect(combined.items.map((item) => item.id)).toEqual([runIds.oldError]);

    // Inclusive UTC day boundaries: from=to=2026-03-14 includes only started_at in that UTC day.
    const dayOnly = await getMonitoringJobRuns(
      client,
      query({ from: "2026-03-14", to: "2026-03-14" }),
      { now: NOW },
    );
    expect(dayOnly.items.map((item) => item.id)).toEqual([runIds.oldError]);

    const fromDay = await getMonitoringJobRuns(client, query({ from: "2026-03-15" }), { now: NOW });
    expect(fromDay.total).toBe(7);
    expect(fromDay.items.some((item) => item.id === runIds.oldError)).toBe(false);

    const toDay = await getMonitoringJobRuns(client, query({ to: "2026-03-14" }), { now: NOW });
    expect(toDay.items.map((item) => item.id)).toEqual([runIds.oldError]);

    const noMatch = await getMonitoringJobRuns(client, query({ sourceId: ids.noJobs }), {
      now: NOW,
    });
    expect(noMatch.total).toBe(0);
    expect(noMatch.totalPages).toBe(0);
    expect(noMatch.items).toEqual([]);
  });

  it("paginates stably with equal started_at timestamps without duplicates or gaps", async () => {
    const tiedSourceId = "0199f0a0-0000-7000-8000-000000000107";
    const tiedJobId = "0199f0a0-0000-7000-8000-000000000207";
    const tiedStartedAt = "2026-03-10T05:00:00.000Z";
    const tiedIds = [
      "0199f0a0-0000-7000-8000-000000000401",
      "0199f0a0-0000-7000-8000-000000000402",
      "0199f0a0-0000-7000-8000-000000000403",
      "0199f0a0-0000-7000-8000-000000000404",
      "0199f0a0-0000-7000-8000-000000000405",
      "0199f0a0-0000-7000-8000-000000000406",
      "0199f0a0-0000-7000-8000-000000000407",
    ];
    await insertSource({
      id: tiedSourceId,
      code: "test_equal_started_at",
      title: "Тестовый источник с равным started_at",
      sourceType: "other",
      tier: 4,
    });
    await insertMonitorJob({
      id: tiedJobId,
      sourceId: tiedSourceId,
      scheduleCron: "*/5 * * * *",
      isEnabled: true,
    });
    for (const id of tiedIds) {
      await insertRun({
        id,
        jobType: "source_monitor",
        monitorJobId: tiedJobId,
        startedAt: tiedStartedAt,
        finishedAt: "2026-03-10T05:00:01.000Z",
        status: "ok",
      });
    }

    const seen: string[] = [];
    for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1) {
      const page = await getMonitoringJobRuns(
        client,
        query({ sourceId: tiedSourceId, page: pageNumber, pageSize: 3 }),
        { now: NOW },
      );
      expect(page.total).toBe(7);
      expect(page.totalPages).toBe(3);
      expect(page.items.map((item) => item.id)).toEqual(
        tiedIds
          .slice()
          .reverse()
          .slice((pageNumber - 1) * 3, pageNumber * 3),
      );
      seen.push(...page.items.map((item) => item.id));
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect(seen).toEqual(tiedIds.slice().reverse());

    const outOfRange = await getMonitoringJobRuns(
      client,
      query({ sourceId: tiedSourceId, page: 4, pageSize: 3 }),
      { now: NOW },
    );
    expect(outOfRange.total).toBe(7);
    expect(outOfRange.totalPages).toBe(3);
    expect(outOfRange.items).toEqual([]);
  });
});
