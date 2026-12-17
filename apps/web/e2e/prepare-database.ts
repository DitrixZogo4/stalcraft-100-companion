/**
 * Prepares a clean, disposable PostgreSQL 18 database for Playwright E2E:
 * drops application schemas, applies all migrations and bootstraps the single
 * test owner account. Runs against a `*_test` database only.
 *
 * Executed with Node.js native TypeScript support before `playwright test`.
 */
import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  loadLocalEnv,
  redactDatabaseUrl,
} from "@stalcraft/db/client";
import { applyMigrations, countAppliedMigrations, readJournal } from "@stalcraft/db/migrations";
import { bootstrapOwner, hasOwnerAccount } from "@stalcraft/core";
import { E2E_OWNER_DISPLAY_NAME, E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "./constants.ts";

function getE2eDatabaseUrl(): string {
  loadLocalEnv();
  const raw = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!raw) {
    throw new Error(
      "TEST_DATABASE_URL is required for E2E tests (disposable PostgreSQL 18 database ending with _test).",
    );
  }
  const name = new URL(raw).pathname.replace(/^\//, "");
  if (!/_test$/.test(name)) {
    throw new Error(`E2E tests require a *_test database, got "${name}".`);
  }
  return raw;
}

/**
 * Seeds synthetic monitoring fixtures for the monitoring dashboard E2E tests.
 * All codes/titles/URLs are test-only (example.invalid, `e2e_test_*` prefix);
 * no real game sources or real facts are created.
 */
async function seedMonitoringFixtures(client: {
  pool: { query: (text: string, values?: unknown[]) => Promise<unknown> };
}): Promise<void> {
  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  const hour = 60 * 60 * 1000;

  const sources: {
    id: string;
    code: string;
    title: string;
    sourceType: string;
    tier: number;
    isActive: boolean;
    fetchConfig: Record<string, unknown>;
  }[] = [
    {
      id: "0199f0a0-0000-7000-8000-000000002101",
      code: "e2e_test_official",
      title: "E2E тестовый официальный источник",
      sourceType: "official_site",
      tier: 0,
      isActive: true,
      fetchConfig: { secretHeader: "Bearer e2e-fixture-secret" },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002102",
      code: "e2e_test_manual",
      title: "E2E тестовое ручное наблюдение",
      sourceType: "owner_observation",
      tier: 3,
      isActive: true,
      fetchConfig: { manual: true },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002103",
      code: "e2e_test_no_jobs",
      title: "E2E тестовый источник без заданий",
      sourceType: "wiki",
      tier: 2,
      isActive: true,
      fetchConfig: {},
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002104",
      code: "e2e_test_error",
      title: "E2E тестовый источник с ошибкой",
      sourceType: "official_news",
      tier: 1,
      isActive: true,
      fetchConfig: {},
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002105",
      code: "e2e_test_multi",
      title: "E2E тестовый источник с двумя расписаниями",
      sourceType: "patch_notes",
      tier: 1,
      isActive: true,
      fetchConfig: {},
    },
  ];
  for (const source of sources) {
    await client.pool.query(
      `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                            created_at, updated_at)
       values ($1, $2, $3, 'https://example.invalid/e2e-fixture', $4::source_type, $5, $6::jsonb, $7,
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      [
        source.id,
        source.code,
        source.title,
        source.sourceType,
        source.tier,
        JSON.stringify(source.fetchConfig),
        source.isActive,
      ],
    );
  }

  const jobs: {
    id: string;
    sourceId: string;
    cron: string;
    isEnabled: boolean;
    config: Record<string, unknown>;
    createdAt?: string;
  }[] = [
    {
      id: "0199f0a0-0000-7000-8000-000000002201",
      sourceId: "0199f0a0-0000-7000-8000-000000002101",
      cron: "*/15 * * * *",
      isEnabled: true,
      config: { timezone: "Europe/Moscow", secretToken: "e2e-fixture-token" },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002202",
      sourceId: "0199f0a0-0000-7000-8000-000000002102",
      cron: "0 0 * * *",
      isEnabled: false,
      config: { manual: true },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002203",
      sourceId: "0199f0a0-0000-7000-8000-000000002104",
      cron: "0 * * * *",
      isEnabled: true,
      config: { timezone: "UTC" },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002204",
      sourceId: "0199f0a0-0000-7000-8000-000000002105",
      cron: "0 * * * *",
      isEnabled: true,
      config: { timezone: "UTC" },
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002205",
      sourceId: "0199f0a0-0000-7000-8000-000000002105",
      cron: "30 4 * * 1",
      isEnabled: false,
      config: {},
      createdAt: "2026-01-02T00:00:00.000Z",
    },
  ];
  for (const job of jobs) {
    await client.pool.query(
      `insert into monitor_jobs (id, source_id, schedule_cron, is_enabled, config,
                                 created_at, updated_at)
       values ($1, $2, $3, $4, $5::jsonb, $6, $6)`,
      [
        job.id,
        job.sourceId,
        job.cron,
        job.isEnabled,
        JSON.stringify(job.config),
        job.createdAt ?? "2026-01-01T00:00:00.000Z",
      ],
    );
  }

  const runs: {
    id: string;
    jobType: string;
    monitorJobId: string | null;
    queueJobId: string;
    startedAt: string;
    finishedAt: string | null;
    status: string;
    stats: Record<string, unknown>;
    error?: string;
  }[] = [
    {
      id: "0199f0a0-0000-7000-8000-000000002301",
      jobType: "source_monitor",
      monitorJobId: "0199f0a0-0000-7000-8000-000000002201",
      queueJobId: "e2e-run-ok",
      startedAt: iso(-3 * hour),
      finishedAt: iso(-3 * hour + 1200),
      status: "ok",
      stats: { attempt: 1, httpStatus: 200, bytes: 256 },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002302",
      jobType: "source_monitor",
      monitorJobId: "0199f0a0-0000-7000-8000-000000002201",
      queueJobId: "e2e-run-running",
      startedAt: iso(-5 * 60 * 1000),
      finishedAt: null,
      status: "running",
      stats: { attempt: 1 },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002303",
      jobType: "source_monitor",
      monitorJobId: "0199f0a0-0000-7000-8000-000000002205",
      queueJobId: "e2e-run-skipped",
      startedAt: iso(-2 * hour),
      finishedAt: iso(-2 * hour + 80),
      status: "skipped",
      stats: { skipped: true, reason: "monitor_job_disabled" },
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002304",
      jobType: "source_monitor",
      monitorJobId: "0199f0a0-0000-7000-8000-000000002203",
      queueJobId: "e2e-run-error",
      startedAt: iso(-1 * hour),
      finishedAt: iso(-1 * hour + 2500),
      status: "error",
      stats: { attempt: 2, httpStatus: 503, reason: "fetch_failed" },
      error:
        "E2E fetch failed postgresql://owner:e2e-secret-password@db.internal:5432/prod\n    at fetchSource (/app/apps/worker/src/source-monitor.ts:42:13)",
    },
    {
      id: "0199f0a0-0000-7000-8000-000000002305",
      jobType: "source_monitor",
      monitorJobId: "0199f0a0-0000-7000-8000-000000002202",
      queueJobId: "e2e-run-manual",
      startedAt: iso(-4 * hour),
      finishedAt: iso(-4 * hour + 40),
      status: "skipped",
      stats: { skipped: true, reason: "manual_source" },
    },
  ];
  for (let index = 0; index < 7; index += 1) {
    runs.push({
      id: `0199f0a0-0000-7000-8000-0000000005${String(index + 1).padStart(2, "0")}`,
      jobType: "source_monitor",
      monitorJobId: "0199f0a0-0000-7000-8000-000000002204",
      queueJobId: `e2e-run-extra-${String(index + 1).padStart(2, "0")}`,
      startedAt: iso(-(6 + index) * hour),
      finishedAt: iso(-(6 + index) * hour + 600),
      status: "ok",
      stats: { attempt: 1, changed: false },
    });
  }
  for (const run of runs) {
    await client.pool.query(
      `insert into job_runs (id, job_type, monitor_job_id, queue_job_id, started_at, finished_at,
                             status, stats, error, created_at)
       values ($1, $2::job_type, $3, $4, $5, $6, $7::job_run_status, $8::jsonb, $9, $5)`,
      [
        run.id,
        run.jobType,
        run.monitorJobId,
        run.queueJobId,
        run.startedAt,
        run.finishedAt,
        run.status,
        JSON.stringify(run.stats),
        run.error ?? null,
      ],
    );
  }
}

async function main(): Promise<void> {
  const databaseUrl = getE2eDatabaseUrl();
  const client = createDbClient(databaseUrl);
  try {
    const info = await checkConnection(client);
    assertPostgres18(info);

    await client.pool.query('DROP EXTENSION IF EXISTS "citext" CASCADE');
    await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await client.pool.query("CREATE SCHEMA public");

    await applyMigrations(client);
    const appliedMigrations = await countAppliedMigrations(client);
    const expectedMigrations = readJournal().entries.length;
    if (appliedMigrations !== expectedMigrations) {
      throw new Error(
        `Expected ${expectedMigrations} applied migrations, found ${appliedMigrations}.`,
      );
    }
    const owner = await bootstrapOwner(client, {
      email: E2E_OWNER_EMAIL,
      password: E2E_OWNER_PASSWORD,
      displayName: E2E_OWNER_DISPLAY_NAME,
    });
    if (!(await hasOwnerAccount(client))) {
      throw new Error("Owner bootstrap did not create an account.");
    }

    await seedMonitoringFixtures(client);

    console.log(
      JSON.stringify({
        service: "stalcraft-e2e",
        event: "database_prepared",
        target: redactDatabaseUrl(databaseUrl),
        postgresMajor: Math.trunc(info.serverVersionNum / 10000),
        appliedMigrations,
        ownerAccountId: owner.accountId,
      }),
    );
  } finally {
    await closeDbClient(client);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "unknown error";
  console.error(JSON.stringify({ service: "stalcraft-e2e", event: "prepare_failed", message }));
  process.exitCode = 1;
});
