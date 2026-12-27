import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  loadLocalEnv,
  type DbClient,
} from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  bootstrapOwner,
  createSession,
  type MonitoringJobRunsPage,
  type MonitoringOverview,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";

const OWNER_EMAIL = "owner-monitoring-http@example.invalid";
const OWNER_PASSWORD = "Monitoring-Http-Password-12345";
const OWNER_DISPLAY_NAME = "Владелец мониторинга HTTP";
const TEST_AUTH_SECRET = "monitoring-http-test-auth-secret-0123456789-abcdefghijklmnop";

const webDir = fileURLToPath(new URL("../..", import.meta.url));

const ids = {
  official: "0199f0a0-0000-7000-8000-000000001101",
  manual: "0199f0a0-0000-7000-8000-000000001102",
  noJobs: "0199f0a0-0000-7000-8000-000000001103",
  multi: "0199f0a0-0000-7000-8000-000000001104",
  error: "0199f0a0-0000-7000-8000-000000001105",
  tie: "0199f0a0-0000-7000-8000-000000001106",
} as const;

const jobIds = {
  official: "0199f0a0-0000-7000-8000-000000001201",
  manual: "0199f0a0-0000-7000-8000-000000001202",
  multiA: "0199f0a0-0000-7000-8000-000000001204",
  multiB: "0199f0a0-0000-7000-8000-000000001205",
  error: "0199f0a0-0000-7000-8000-000000001206",
  tie: "0199f0a0-0000-7000-8000-000000001207",
} as const;

const runIds = {
  ok: "0199f0a0-0000-7000-8000-000000001301",
  running: "0199f0a0-0000-7000-8000-000000001302",
  skipped: "0199f0a0-0000-7000-8000-000000001303",
  error: "0199f0a0-0000-7000-8000-000000001304",
  oldError: "0199f0a0-0000-7000-8000-000000001305",
  manualSkipped: "0199f0a0-0000-7000-8000-000000001306",
  archive15: "0199f0a0-0000-7000-8000-000000001307",
  archive16: "0199f0a0-0000-7000-8000-000000001308",
} as const;

const tieRunIds = Array.from(
  { length: 12 },
  (_, index) => `0199f0a0-0000-7000-8000-0000000004${String(index + 1).padStart(2, "0")}`,
);

let db: DbClient;
let ownerId: string;
let sessionToken: string;
let server: ChildProcess | null = null;
let baseUrl = "";
let nextBinPath = "";
let fixtureBaseMs = 0;

function getTestDatabaseUrl(): string {
  loadLocalEnv();
  const raw = process.env.TEST_DATABASE_URL?.trim();
  if (!raw) {
    throw new Error("TEST_DATABASE_URL is not set.");
  }
  const name = new URL(raw).pathname.replace(/^\//, "");
  if (!/_test$/.test(name)) {
    throw new Error(`TEST_DATABASE_URL must point to a *_test database, got "${name}".`);
  }
  return raw;
}

async function resetTestDatabase(client: DbClient): Promise<void> {
  await client.pool.query('DROP EXTENSION IF EXISTS "citext" CASCADE');
  await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.pool.query("CREATE SCHEMA public");
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(
  url: string,
  child: ChildProcess | null,
  getLogs: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`Next server exited early with code ${child.exitCode}. Logs:\n${getLogs()}`);
    }
    try {
      const response = await fetch(`${url}/login`);
      if (response.status < 500) {
        return;
      }
    } catch {
      // Not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Next server did not start in time. Logs:\n${getLogs()}`);
}

function stopServer(child: ChildProcess | null): void {
  if (!child?.pid) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

async function startNextServer(): Promise<{
  url: string;
  child: ChildProcess;
  getLogs: () => string;
}> {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_URL: getTestDatabaseUrl(),
    AUTH_SECRET: TEST_AUTH_SECRET,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key];
    }
  }
  const child = spawn(process.execPath, [nextBinPath, "start", "-p", String(port)], {
    cwd: webDir,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });
  await waitForServer(url, child, () => logs);
  return { url, child, getLogs: () => logs };
}

function cookieHeader(token: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function isoAt(offsetMs: number): string {
  return new Date(fixtureBaseMs + offsetMs).toISOString();
}

async function insertSource(source: {
  id: string;
  code: string;
  title: string;
  url?: string;
  sourceType: string;
  tier: number;
  isActive?: boolean;
  fetchConfig?: unknown;
}): Promise<void> {
  await db.pool.query(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                          created_at, updated_at)
     values ($1, $2, $3, $4, $5::source_type, $6, $7::jsonb, $8,
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    [
      source.id,
      source.code,
      source.title,
      source.url ?? "https://example.invalid/http-fixture-source",
      source.sourceType,
      source.tier,
      JSON.stringify(source.fetchConfig ?? {}),
      source.isActive ?? true,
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
  await db.pool.query(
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
      job.createdAt ?? "2026-01-01T00:00:00.000Z",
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
  await db.pool.query(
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

async function seedMonitoringFixtures(): Promise<void> {
  fixtureBaseMs = Date.now();

  // Synthetic HTTP test fixtures only (example.invalid, test source codes).
  await insertSource({
    id: ids.official,
    code: "http_test_official",
    title: "HTTP тестовый официальный источник",
    sourceType: "official_site",
    tier: 0,
    fetchConfig: {
      secretHeader: "Bearer http-fixture-secret",
      headers: { authorization: "Bearer http-fixture-secret" },
    },
  });
  await insertSource({
    id: ids.manual,
    code: "http_test_manual",
    title: "HTTP тестовое ручное наблюдение",
    sourceType: "owner_observation",
    tier: 3,
    fetchConfig: { manual: true },
  });
  await insertSource({
    id: ids.noJobs,
    code: "http_test_no_jobs",
    title: "HTTP тестовый источник без заданий",
    sourceType: "wiki",
    tier: 2,
    isActive: false,
  });
  await insertSource({
    id: ids.multi,
    code: "http_test_multi",
    title: "HTTP тестовый источник с двумя расписаниями",
    sourceType: "patch_notes",
    tier: 1,
  });
  await insertSource({
    id: ids.error,
    code: "http_test_error",
    title: "HTTP тестовый источник с ошибкой",
    sourceType: "official_news",
    tier: 1,
  });
  await insertSource({
    id: ids.tie,
    code: "http_test_equal_started_at",
    title: "HTTP тестовый источник с равным started_at",
    sourceType: "other",
    tier: 4,
  });

  await insertMonitorJob({
    id: jobIds.official,
    sourceId: ids.official,
    scheduleCron: "*/15 * * * *",
    isEnabled: true,
    config: { timezone: "Europe/Moscow", secretToken: "http-fixture-token" },
    lastRunAt: isoAt(-3 * 60 * 60 * 1000),
    nextRunAt: isoAt(15 * 60 * 1000),
  });
  await insertMonitorJob({
    id: jobIds.manual,
    sourceId: ids.manual,
    scheduleCron: "0 0 * * *",
    isEnabled: false,
    config: { manual: true },
  });
  await insertMonitorJob({
    id: jobIds.multiA,
    sourceId: ids.multi,
    scheduleCron: "0 * * * *",
    isEnabled: true,
    config: { timezone: "UTC" },
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await insertMonitorJob({
    id: jobIds.multiB,
    sourceId: ids.multi,
    scheduleCron: "30 4 * * 1",
    isEnabled: false,
    config: {},
    createdAt: "2026-01-02T00:00:00.000Z",
  });
  await insertMonitorJob({
    id: jobIds.error,
    sourceId: ids.error,
    scheduleCron: "0 * * * *",
    isEnabled: true,
    config: { timezone: "UTC" },
  });
  await insertMonitorJob({
    id: jobIds.tie,
    sourceId: ids.tie,
    scheduleCron: "*/5 * * * *",
    isEnabled: true,
    config: {},
  });

  await insertRun({
    id: runIds.ok,
    jobType: "source_monitor",
    monitorJobId: jobIds.official,
    queueJobId: "http-ok-001",
    startedAt: isoAt(-3 * 60 * 60 * 1000),
    finishedAt: isoAt(-3 * 60 * 60 * 1000 + 1500),
    status: "ok",
    stats: { attempt: 1, httpStatus: 200, bytes: 512, notModified: false },
  });
  await insertRun({
    id: runIds.running,
    jobType: "source_monitor",
    monitorJobId: jobIds.official,
    queueJobId: "http-running-002",
    startedAt: isoAt(-5 * 60 * 1000),
    status: "running",
    stats: { attempt: 1 },
  });
  await insertRun({
    id: runIds.skipped,
    jobType: "source_monitor",
    monitorJobId: jobIds.multiB,
    queueJobId: "http-skipped-003",
    startedAt: isoAt(-2 * 60 * 60 * 1000),
    finishedAt: isoAt(-2 * 60 * 60 * 1000 + 100),
    status: "skipped",
    stats: { skipped: true, reason: "monitor_job_disabled" },
  });
  await insertRun({
    id: runIds.error,
    jobType: "source_monitor",
    monitorJobId: jobIds.error,
    queueJobId: "http-error-004",
    startedAt: isoAt(-1 * 60 * 60 * 1000),
    finishedAt: isoAt(-1 * 60 * 60 * 1000 + 3000),
    status: "error",
    error:
      "Fetch failed postgresql://owner:http-fixture-db-password@db.internal:5432/prod Authorization: Bearer http-fixture-bearer api_key=http-fixture-api-key\n    at fetchSource (/app/apps/worker/src/source-monitor.ts:42:13)",
    stats: {
      attempt: 2,
      httpStatus: 503,
      reason: "fetch_failed",
      rawResponse: "http-fixture-raw-body",
      nested: { token: "http-fixture-nested" },
    },
  });
  await insertRun({
    id: runIds.oldError,
    jobType: "change_detect",
    monitorJobId: jobIds.error,
    queueJobId: "http-old-error-005",
    startedAt: isoAt(-48 * 60 * 60 * 1000),
    finishedAt: isoAt(-48 * 60 * 60 * 1000 + 1000),
    status: "error",
    error: "Old change_detect error outside the 24h window",
  });
  await insertRun({
    id: runIds.manualSkipped,
    jobType: "source_monitor",
    monitorJobId: jobIds.manual,
    queueJobId: "http-manual-skipped-006",
    startedAt: isoAt(-4 * 60 * 60 * 1000),
    finishedAt: isoAt(-4 * 60 * 60 * 1000 + 50),
    status: "skipped",
    stats: { skipped: true, reason: "manual_source" },
  });
  await insertRun({
    id: runIds.archive15,
    jobType: "export",
    queueJobId: "http-archive-15",
    startedAt: "2020-01-15T12:00:00.000Z",
    finishedAt: "2020-01-15T12:00:01.000Z",
    status: "ok",
  });
  await insertRun({
    id: runIds.archive16,
    jobType: "export",
    queueJobId: "http-archive-16",
    startedAt: "2020-01-16T12:00:00.000Z",
    finishedAt: "2020-01-16T12:00:01.000Z",
    status: "ok",
  });

  const tiedStartedAt = isoAt(-10 * 60 * 60 * 1000);
  for (let index = 0; index < tieRunIds.length; index += 1) {
    await insertRun({
      id: tieRunIds[index]!,
      jobType: "source_monitor",
      monitorJobId: jobIds.tie,
      queueJobId: `http-tie-${String(index + 1).padStart(2, "0")}`,
      startedAt: tiedStartedAt,
      finishedAt: isoAt(-10 * 60 * 60 * 1000 + 500),
      status: "ok",
      stats: { attempt: 1 },
    });
  }
}

async function fetchJson<T>(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ response: Response; body: T }> {
  const response = await fetch(`${baseUrl}${path}`, { headers, redirect: "manual" });
  const body = (await response.json()) as T;
  return { response, body };
}

describe("monitoring dashboard over HTTP (Next.js 16 + PostgreSQL 18)", () => {
  beforeAll(async () => {
    db = createDbClient(getTestDatabaseUrl());
    const info = await checkConnection(db);
    assertPostgres18(info);
    await resetTestDatabase(db);
    await applyMigrations(db);
    const boot = await bootstrapOwner(db, {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      displayName: OWNER_DISPLAY_NAME,
    });
    ownerId = boot.accountId;
    const session = await createSession(db, { accountId: ownerId, ttlSeconds: 3600 });
    sessionToken = session.token;
    await seedMonitoringFixtures();

    nextBinPath = join(webDir, "node_modules", "next", "dist", "bin", "next");
    try {
      execFileSync(process.execPath, [nextBinPath, "build"], {
        cwd: webDir,
        env: { ...process.env, NODE_ENV: "production" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 150_000,
      });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      throw new Error(`next build failed:\n${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
    }

    const started = await startNextServer();
    baseUrl = started.url;
    server = started.child;
  });

  afterAll(async () => {
    stopServer(server);
    await closeDbClient(db);
  });

  it("blocks unauthenticated access to the page and monitoring APIs", async () => {
    const page = await fetch(`${baseUrl}/monitoring`, { redirect: "manual" });
    expect([302, 303, 307, 308]).toContain(page.status);
    const location = new URL(page.headers.get("location") ?? "", baseUrl);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("next")).toBe("/monitoring");

    for (const path of ["/api/monitoring/overview", "/api/monitoring/job-runs"]) {
      const api = await fetch(`${baseUrl}${path}`, { redirect: "manual" });
      expect(api.status).toBe(401);
      expect(await api.json()).toEqual({ error: "unauthorized" });
    }

    // Invalid/revoked session cookie: proxy lets it through, server handlers reject it.
    const invalidHeaders = cookieHeader("invalid-session-token");
    const pageInvalid = await fetch(`${baseUrl}/monitoring`, {
      redirect: "manual",
      headers: invalidHeaders,
    });
    expect([302, 303, 307, 308]).toContain(pageInvalid.status);
    expect(new URL(pageInvalid.headers.get("location") ?? "", baseUrl).pathname).toBe("/login");

    for (const path of ["/api/monitoring/overview", "/api/monitoring/job-runs"]) {
      const api = await fetch(`${baseUrl}${path}`, {
        redirect: "manual",
        headers: invalidHeaders,
      });
      expect(api.status).toBe(401);
      expect(api.headers.get("cache-control")).toBe("no-store");
      expect(await api.json()).toEqual({ error: "unauthorized" });
    }
  });

  it("renders real database data for the owner with manual labels and safe errors only", async () => {
    const response = await fetch(`${baseUrl}/monitoring`, {
      headers: cookieHeader(sessionToken),
      redirect: "manual",
    });
    expect(response.status).toBe(200);
    const html = await response.text();

    for (const expected of [
      "Мониторинг источников",
      "Всего источников",
      "Активные источники",
      "Включённые задания мониторинга",
      "Ошибки за последние 24 часа",
      "Выполняющиеся задания",
      "HTTP тестовый официальный источник",
      "http_test_official",
      "HTTP тестовое ручное наблюдение",
      "Ручное наблюдение — автоматический опрос отключён",
      "HTTP тестовый источник без заданий",
      "Задания мониторинга не настроены.",
      "HTTP тестовый источник с двумя расписаниями",
      "*/15 * * * *",
      "30 4 * * 1",
      "Расписание включено",
      "Расписание отключено",
      "Выполняется",
      "Успешно",
      "Ошибка",
      "Пропущено",
      "http-ok-001",
      "http-running-002",
      "http-error-004",
      "http-skipped-003",
      "http-manual-skipped-006",
      "История запусков",
      "Показано 1–20 из 20",
      "postgresql://***",
    ]) {
      expect(html).toContain(expected);
    }

    // The dashboard is read-only: no poll/retry/schedule mutation controls.
    expect(html).not.toContain("Запустить опрос");
    expect(html).not.toContain("Повторить запуск");

    for (const forbidden of [
      "http-fixture-secret",
      "http-fixture-token",
      "http-fixture-db-password",
      "db.internal",
      "http-fixture-bearer",
      "http-fixture-api-key",
      "http-fixture-raw-body",
      "http-fixture-nested",
      "at fetchSource",
      "source-monitor.ts",
      "example.invalid",
      "fetch_config",
      "fetchConfig",
      "secretHeader",
      "secretToken",
    ]) {
      expect(html).not.toContain(forbidden);
    }
  });

  it("serves a consistent overview JSON with summary metrics matching the database", async () => {
    const { response, body } = await fetchJson<MonitoringOverview>(
      "/api/monitoring/overview",
      cookieHeader(sessionToken),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");

    // Direct SQL counts (independent from dashboard queries).
    const direct = await db.pool.query<{
      total_sources: number;
      active_sources: number;
      enabled_jobs: number;
      total_runs: number;
    }>(
      `select
         (select count(*)::int from sources) as total_sources,
         (select count(*)::int from sources where is_active) as active_sources,
         (select count(*)::int from monitor_jobs where is_enabled) as enabled_jobs,
         (select count(*)::int from job_runs) as total_runs`,
    );
    const row = direct.rows[0];
    expect(row).toBeDefined();
    expect(body.summary.totalSources).toBe(row?.total_sources);
    expect(body.summary.activeSources).toBe(row?.active_sources);
    expect(body.summary.enabledMonitorJobs).toBe(row?.enabled_jobs);
    // 8 sources (manual seed + inactive EXBO seed + 6 fixtures), 6 active (http_test_no_jobs is inactive),
    // 4 enabled monitor jobs, 1 error inside 24h, 1 running.
    expect(body.summary.totalSources).toBe(8);
    expect(body.summary.activeSources).toBe(6);
    expect(body.summary.enabledMonitorJobs).toBe(4);
    expect(body.summary.errorsLast24h).toBe(1);
    expect(body.summary.runningJobRuns).toBe(1);
    const windowStart = new Date(body.summary.windowStart).getTime();
    const windowEnd = new Date(body.summary.windowEnd).getTime();
    expect(windowEnd - windowStart).toBe(24 * 60 * 60 * 1000);

    expect(body.sources).toHaveLength(8);
    const byCode = new Map(body.sources.map((source) => [source.code, source]));
    const manual = byCode.get("http_test_manual");
    expect(manual?.isManual).toBe(true);
    expect(manual?.lastRun?.status).toBe("skipped");
    expect(manual?.lastRun?.stats.reason).toBe("manual_source");
    expect(manual?.monitorJobs).toHaveLength(1);
    expect(manual?.monitorJobs[0]?.isManual).toBe(true);
    expect(manual?.monitorJobs[0]?.isEnabled).toBe(false);

    const seededManual = byCode.get("manual_owner_observation");
    expect(seededManual?.isManual).toBe(true);
    expect(seededManual?.monitorJobs).toEqual([]);

    const multi = byCode.get("http_test_multi");
    expect(multi?.monitorJobs.map((job) => job.scheduleCron)).toEqual(["0 * * * *", "30 4 * * 1"]);
    expect(multi?.monitorJobs.map((job) => job.isEnabled)).toEqual([true, false]);

    const noJobs = byCode.get("http_test_no_jobs");
    expect(noJobs?.isActive).toBe(false);
    expect(noJobs?.monitorJobs).toEqual([]);
    expect(noJobs?.lastRun).toBeNull();
    expect(noJobs?.lastError).toBeNull();

    const errorSource = byCode.get("http_test_error");
    expect(errorSource?.lastRun?.status).toBe("error");
    expect(errorSource?.lastError?.jobType).toBe("source_monitor");
    expect(errorSource?.lastRun?.error).toContain("postgresql://***");
    expect(errorSource?.lastRun?.error).not.toContain("http-fixture-db-password");
    expect(errorSource?.lastRun?.stats).toEqual({
      attempt: 2,
      httpStatus: 503,
      reason: "fetch_failed",
    });

    // Healthy sources are unaffected by the failing source.
    expect(byCode.get("http_test_official")?.lastRun?.status).toBe("running");
    expect(byCode.get("http_test_equal_started_at")?.lastRun?.status).toBe("ok");

    const serialized = JSON.stringify(body);
    for (const forbidden of [
      "http-fixture-secret",
      "http-fixture-token",
      "http-fixture-db-password",
      "db.internal",
      "http-fixture-bearer",
      "http-fixture-api-key",
      "http-fixture-raw-body",
      "http-fixture-nested",
      "example.invalid",
      "fetch_config",
      "fetchConfig",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("filters, orders and paginates job_runs in PostgreSQL without duplicates or gaps", async () => {
    const headers = cookieHeader(sessionToken);

    const all = await fetchJson<MonitoringJobRunsPage>("/api/monitoring/job-runs", headers);
    expect(all.response.status).toBe(200);
    expect(all.response.headers.get("cache-control")).toBe("no-store");
    expect(all.body.total).toBe(20);
    expect(all.body.totalPages).toBe(1);
    expect(all.body.items).toHaveLength(20);
    expect(all.body.query).toEqual({
      status: null,
      jobType: null,
      sourceId: null,
      from: null,
      to: null,
      page: 1,
      pageSize: 20,
    });
    // Newest first (fixtures are relative to now; archive runs are oldest).
    const starts = all.body.items.map((item) => new Date(item.startedAt).getTime());
    expect(starts).toEqual([...starts].sort((a, b) => b - a));
    expect(all.body.items[all.body.items.length - 1]?.queueJobId).toBe("http-archive-15");

    const errors = await fetchJson<MonitoringJobRunsPage>(
      "/api/monitoring/job-runs?status=error",
      headers,
    );
    expect(errors.body.total).toBe(2);
    expect(errors.body.items.every((item) => item.status === "error")).toBe(true);
    expect(errors.body.items.map((item) => item.queueJobId)).toEqual([
      "http-error-004",
      "http-old-error-005",
    ]);

    const skipped = await fetchJson<MonitoringJobRunsPage>(
      "/api/monitoring/job-runs?status=skipped",
      headers,
    );
    expect(skipped.body.total).toBe(2);
    expect(skipped.body.items.map((item) => item.queueJobId)).toEqual([
      "http-skipped-003",
      "http-manual-skipped-006",
    ]);

    const byType = await fetchJson<MonitoringJobRunsPage>(
      "/api/monitoring/job-runs?jobType=change_detect",
      headers,
    );
    expect(byType.body.total).toBe(1);
    expect(byType.body.items[0]?.queueJobId).toBe("http-old-error-005");

    const combined = await fetchJson<MonitoringJobRunsPage>(
      "/api/monitoring/job-runs?status=error&jobType=source_monitor",
      headers,
    );
    expect(combined.body.total).toBe(1);
    expect(combined.body.items[0]?.queueJobId).toBe("http-error-004");

    const bySource = await fetchJson<MonitoringJobRunsPage>(
      `/api/monitoring/job-runs?sourceId=${ids.multi}`,
      headers,
    );
    expect(bySource.body.total).toBe(1);
    expect(bySource.body.items[0]?.source?.code).toBe("http_test_multi");

    const noRuns = await fetchJson<MonitoringJobRunsPage>(
      `/api/monitoring/job-runs?sourceId=${ids.noJobs}`,
      headers,
    );
    expect(noRuns.body.total).toBe(0);
    expect(noRuns.body.totalPages).toBe(0);
    expect(noRuns.body.items).toEqual([]);

    const dateFilter = await fetchJson<MonitoringJobRunsPage>(
      "/api/monitoring/job-runs?from=2020-01-15&to=2020-01-15",
      headers,
    );
    expect(dateFilter.body.total).toBe(1);
    expect(dateFilter.body.items[0]?.queueJobId).toBe("http-archive-15");

    // 12 runs with identical started_at on one source: pages of 10 + 2, no duplicates/gaps.
    const firstTiePage = await fetchJson<MonitoringJobRunsPage>(
      `/api/monitoring/job-runs?sourceId=${ids.tie}&pageSize=10&page=1`,
      headers,
    );
    const secondTiePage = await fetchJson<MonitoringJobRunsPage>(
      `/api/monitoring/job-runs?sourceId=${ids.tie}&pageSize=10&page=2`,
      headers,
    );
    expect(firstTiePage.body.total).toBe(12);
    expect(firstTiePage.body.totalPages).toBe(2);
    expect(firstTiePage.body.items).toHaveLength(10);
    expect(secondTiePage.body.items).toHaveLength(2);
    const tiedQueueIds = [
      ...firstTiePage.body.items.map((item) => item.queueJobId),
      ...secondTiePage.body.items.map((item) => item.queueJobId),
    ];
    expect(new Set(tiedQueueIds).size).toBe(12);
    expect(tiedQueueIds).toEqual(
      Array.from({ length: 12 }, (_, index) => `http-tie-${String(12 - index).padStart(2, "0")}`),
    );

    const thirdTiePage = await fetchJson<MonitoringJobRunsPage>(
      `/api/monitoring/job-runs?sourceId=${ids.tie}&pageSize=10&page=3`,
      headers,
    );
    expect(thirdTiePage.body.total).toBe(12);
    expect(thirdTiePage.body.totalPages).toBe(2);
    expect(thirdTiePage.body.items).toEqual([]);
  });

  it("rejects invalid query parameters with 400 and renders a filter error state on the page", async () => {
    const headers = cookieHeader(sessionToken);
    for (const queryString of [
      "status=healthy",
      "jobType=poll",
      "sourceId=not-a-uuid",
      "from=2026-02-30",
      "from=2026-01-12&to=2026-01-10",
      "page=0",
      "page=10001",
      "pageSize=0",
      "pageSize=101",
    ]) {
      const { response, body } = await fetchJson<{
        error: string;
        issues: { path: string; message: string }[];
      }>(`/api/monitoring/job-runs?${queryString}`, headers);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(body.error).toBe("invalid_query");
      expect(body.issues.length).toBeGreaterThan(0);
    }

    const page = await fetch(`${baseUrl}/monitoring?status=healthy&page=0`, {
      headers,
      redirect: "manual",
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Параметры фильтра некорректны и проигнорированы");
    expect(html).toContain("Показано 1–20 из 20");

    const filteredPage = await fetch(`${baseUrl}/monitoring?status=error&pageSize=10`, {
      headers,
      redirect: "manual",
    });
    expect(filteredPage.status).toBe(200);
    const filteredHtml = await filteredPage.text();
    expect(filteredHtml).toContain("http-error-004");
    expect(filteredHtml).toContain("http-old-error-005");
    expect(filteredHtml).not.toContain("http-ok-001");
    expect(filteredHtml).toContain("Показано 1–2 из 2");
    expect(filteredHtml).toContain("postgresql://***");
    expect(filteredHtml).not.toContain("http-fixture-db-password");

    const emptySourcePage = await fetch(`${baseUrl}/monitoring?sourceId=${ids.noJobs}`, {
      headers,
      redirect: "manual",
    });
    expect(emptySourcePage.status).toBe(200);
    const emptyHtml = await emptySourcePage.text();
    expect(emptyHtml).toContain("Запусков не найдено");
  });
});
