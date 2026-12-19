import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DbClient } from "../../../packages/db/src/client.ts";
import { summarizeLatencies, type LatencySummary } from "./stats.mts";

export const webDir = fileURLToPath(new URL("../../../apps/web/", import.meta.url));

export type HttpGroup = "job-runs" | "overview" | "page";

export interface HttpScenario {
  readonly name: string;
  readonly path: string;
  readonly group: HttpGroup;
  readonly loadOverride?: Partial<LoadConfig>;
  readonly validate: (body: string, status: number, contentType: string | null) => void;
}

export interface LoadConfig {
  readonly concurrency: number;
  readonly warmupRequests: number;
  readonly iterations: number;
  readonly requestsPerIteration: number;
}

export interface ScenarioResult {
  readonly name: string;
  readonly path: string;
  readonly group: HttpGroup;
  readonly stats: LatencySummary;
  readonly iterations: readonly LatencySummary[];
  readonly avgResponseBytes: number;
}

export interface ServerHandle {
  readonly url: string;
  readonly child: ChildProcess;
  readonly getLogs: () => string;
}

export function ensureWebBuild(): void {
  const buildId = join(webDir, ".next", "BUILD_ID");
  if (existsSync(buildId)) {
    return;
  }
  const nextBin = join(webDir, "node_modules", "next", "dist", "bin", "next");
  try {
    execFileSync(process.execPath, [nextBin, "build"], {
      cwd: webDir,
      env: { ...process.env, NODE_ENV: "production" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 300_000,
    });
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    throw new Error(`next build failed:\n${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
  }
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

function waitForServer(url: string, child: ChildProcess, getLogs: () => string): Promise<void> {
  const startedAt = Date.now();
  return (async () => {
    while (Date.now() - startedAt < 30_000) {
      if (child.exitCode !== null) {
        throw new Error(
          `Next server exited early with code ${child.exitCode}. Logs:\n${getLogs()}`,
        );
      }
      try {
        const response = await fetch(`${url}/login`);
        if (response.status < 500) {
          await response.arrayBuffer();
          return;
        }
        await response.arrayBuffer();
      } catch {
        // Not ready yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Next server did not start in time. Logs:\n${getLogs()}`);
  })();
}

export async function startNextServer(options: {
  readonly databaseUrl: string;
  readonly authSecret: string;
}): Promise<ServerHandle> {
  ensureWebBuild();
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const nextBin = join(webDir, "node_modules", "next", "dist", "bin", "next");
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_URL: options.databaseUrl,
    AUTH_SECRET: options.authSecret,
    AUTH_TRUSTED_PROXY_IP_HEADER: "",
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key];
    }
  }
  const child = spawn(process.execPath, [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: webDir,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    logs = (logs + chunk.toString("utf8")).slice(-8000);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    logs = (logs + chunk.toString("utf8")).slice(-8000);
  });
  await waitForServer(url, child, () => logs);
  return { url, child, getLogs: () => logs };
}

export function stopNextServer(server: ServerHandle | null): void {
  if (!server?.child.pid) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(server.child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    server.child.kill("SIGTERM");
  }
}

function toUtcDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function validateJobRuns(body: string, status: number, contentType: string | null): void {
  if (status !== 200) {
    throw new Error(`Expected 200, got ${status}`);
  }
  if (contentType && !contentType.includes("application/json")) {
    throw new Error(`Expected JSON content-type, got ${contentType}`);
  }
  const parsed = JSON.parse(body) as {
    items?: unknown;
    total?: unknown;
    totalPages?: unknown;
    query?: unknown;
  };
  if (!Array.isArray(parsed.items) || typeof parsed.total !== "number") {
    throw new Error("Unexpected job-runs response shape");
  }
  if (typeof parsed.totalPages !== "number" || typeof parsed.query !== "object") {
    throw new Error("Unexpected job-runs pagination fields");
  }
}

function validateOverview(body: string, status: number, contentType: string | null): void {
  if (status !== 200) {
    throw new Error(`Expected 200, got ${status}`);
  }
  if (contentType && !contentType.includes("application/json")) {
    throw new Error(`Expected JSON content-type, got ${contentType}`);
  }
  const parsed = JSON.parse(body) as {
    summary?: { totalSources?: unknown; errorsLast24h?: unknown };
    sources?: unknown;
  };
  if (!parsed.summary || typeof parsed.summary.totalSources !== "number") {
    throw new Error("Unexpected overview summary shape");
  }
  if (!Array.isArray(parsed.sources) || parsed.sources.length !== parsed.summary.totalSources) {
    throw new Error("Unexpected overview sources list");
  }
}

function validateMonitoringPage(body: string, status: number, contentType: string | null): void {
  if (status !== 200) {
    throw new Error(`Expected 200, got ${status}`);
  }
  if (contentType && !contentType.includes("text/html")) {
    throw new Error(`Expected HTML content-type, got ${contentType}`);
  }
  if (!body.includes("<html") || !body.includes("monitoring")) {
    throw new Error("Unexpected monitoring page HTML");
  }
}

export function buildScenarios(
  sampleSourceId: string,
  baseNow: Date,
  jobRuns: number,
): HttpScenario[] {
  const from = new Date(baseNow.getTime() - 7 * 24 * 60 * 60 * 1000);
  const fromDate = toUtcDateOnly(from);
  const toDate = toUtcDateOnly(baseNow);
  const deepPage = Math.max(1, Math.ceil(jobRuns / 100));
  return [
    {
      name: "job-runs-default",
      path: "/api/monitoring/job-runs",
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "job-runs-page100",
      path: "/api/monitoring/job-runs?pageSize=100",
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "job-runs-deep-page",
      path: `/api/monitoring/job-runs?page=${deepPage}&pageSize=100`,
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "job-runs-status-error",
      path: "/api/monitoring/job-runs?status=error&pageSize=50",
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "job-runs-job-type",
      path: "/api/monitoring/job-runs?jobType=change_detect&pageSize=50",
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "job-runs-source",
      path: `/api/monitoring/job-runs?sourceId=${sampleSourceId}&pageSize=50`,
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "job-runs-date-range",
      path: `/api/monitoring/job-runs?from=${fromDate}&to=${toDate}&pageSize=50`,
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "job-runs-combined",
      path: `/api/monitoring/job-runs?status=error&jobType=source_monitor&from=${fromDate}&to=${toDate}&page=1&pageSize=50`,
      group: "job-runs",
      validate: validateJobRuns,
    },
    {
      name: "overview",
      path: "/api/monitoring/overview",
      group: "overview",
      validate: validateOverview,
    },
    {
      name: "monitoring-page",
      path: "/monitoring",
      group: "page",
      loadOverride: { concurrency: 3, warmupRequests: 3, iterations: 3, requestsPerIteration: 12 },
      validate: validateMonitoringPage,
    },
  ];
}

interface BatchResult {
  readonly samples: number[];
  readonly errors: number;
  readonly statusCounts: Record<string, number>;
  readonly totalBytes: number;
  readonly wallMs: number;
  readonly failureSamples: string[];
}

async function executeBatch(
  baseUrl: string,
  scenario: HttpScenario,
  cookie: string,
  totalRequests: number,
  concurrency: number,
): Promise<BatchResult> {
  const url = `${baseUrl}${scenario.path}`;
  const workers = Math.min(concurrency, totalRequests);
  let nextIndex = 0;
  const samples: number[] = [];
  const statusCounts: Record<string, number> = {};
  const failureSamples: string[] = [];
  let errors = 0;
  let totalBytes = 0;
  const startedAt = performance.now();

  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= totalRequests) {
        return;
      }
      const requestStarted = performance.now();
      try {
        const response = await fetch(url, {
          headers: { cookie },
          redirect: "manual",
          signal: AbortSignal.timeout(120_000),
        });
        const buffer = await response.arrayBuffer();
        const elapsed = performance.now() - requestStarted;
        totalBytes += buffer.byteLength;
        const statusKey = String(response.status);
        statusCounts[statusKey] = (statusCounts[statusKey] ?? 0) + 1;
        if (response.ok) {
          samples.push(elapsed);
        } else {
          errors += 1;
          if (failureSamples.length < 5) {
            failureSamples.push(`HTTP ${response.status}`);
          }
        }
      } catch (error) {
        errors += 1;
        if (failureSamples.length < 5) {
          failureSamples.push(error instanceof Error ? error.message : "unknown error");
        }
      }
    }
  };

  await Promise.all(Array.from({ length: workers }, () => worker()));
  const wallMs = performance.now() - startedAt;
  return { samples, errors, statusCounts, totalBytes, wallMs, failureSamples };
}

export async function validateScenario(
  baseUrl: string,
  scenario: HttpScenario,
  cookie: string,
): Promise<void> {
  const response = await fetch(`${baseUrl}${scenario.path}`, {
    headers: { cookie },
    redirect: "manual",
    signal: AbortSignal.timeout(120_000),
  });
  const body = await response.text();
  scenario.validate(body, response.status, response.headers.get("content-type"));
}

export async function runHttpScenario(
  baseUrl: string,
  scenario: HttpScenario,
  cookie: string,
  config: LoadConfig,
): Promise<ScenarioResult> {
  await validateScenario(baseUrl, scenario, cookie);
  const warmup = await executeBatch(
    baseUrl,
    scenario,
    cookie,
    config.warmupRequests,
    config.concurrency,
  );
  if (warmup.samples.length === 0) {
    throw new Error(
      `Warmup failed for ${scenario.name}: ${warmup.failureSamples.join("; ") || "no successful responses"}`,
    );
  }

  const allSamples: number[] = [];
  let totalErrors = 0;
  let totalRequests = 0;
  let totalBytes = 0;
  let totalWallMs = 0;
  const iterations: LatencySummary[] = [];
  for (let iteration = 0; iteration < config.iterations; iteration += 1) {
    const batch = await executeBatch(
      baseUrl,
      scenario,
      cookie,
      config.requestsPerIteration,
      config.concurrency,
    );
    iterations.push(
      summarizeLatencies(batch.samples, batch.errors, config.requestsPerIteration, batch.wallMs),
    );
    allSamples.push(...batch.samples);
    totalErrors += batch.errors;
    totalRequests += config.requestsPerIteration;
    totalBytes += batch.totalBytes;
    totalWallMs += batch.wallMs;
  }
  const stats = summarizeLatencies(allSamples, totalErrors, totalRequests, totalWallMs);
  return {
    name: scenario.name,
    path: scenario.path,
    group: scenario.group,
    stats,
    iterations,
    avgResponseBytes: totalRequests > 0 ? Math.round(totalBytes / totalRequests) : 0,
  };
}

function planText(rows: readonly Record<string, unknown>[]): string {
  return rows
    .map((row) => {
      const value = Object.values(row)[0];
      return typeof value === "string" ? value : String(value ?? "");
    })
    .join("\n");
}

export async function collectMonitoringPlans(
  client: DbClient,
  baseNow: Date,
): Promise<Record<string, string>> {
  const listSelect = `select jr.id, jr.job_type, jr.status, jr.monitor_job_id, jr.queue_job_id,
            jr.started_at, jr.finished_at, jr.stats, jr.error,
            mj.source_id, s.code as source_code, s.title as source_title
       from job_runs jr
       left join monitor_jobs mj on mj.id = jr.monitor_job_id
       left join sources s on s.id = mj.source_id`;
  const countSelect = `select count(*)::int as total
       from job_runs jr
       left join monitor_jobs mj on mj.id = jr.monitor_job_id`;
  const windowStart = new Date(baseNow.getTime() - 24 * 60 * 60 * 1000);
  const rangeStart = new Date(baseNow.getTime() - 7 * 24 * 60 * 60 * 1000);
  const plans: Record<string, string> = {};

  const explain = async (name: string, sql: string, params: unknown[] = []): Promise<void> => {
    const result = await client.pool.query<Record<string, unknown>>(
      `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
      params,
    );
    plans[name] = planText(result.rows);
  };

  await explain(
    "job_runs_default_list",
    `${listSelect} order by jr.started_at desc, jr.id desc limit 20 offset 0`,
  );
  await explain("job_runs_default_count", countSelect);
  await explain(
    "job_runs_deep_page_list",
    `${listSelect} order by jr.started_at desc, jr.id desc limit 100 offset 99900`,
  );
  await explain(
    "job_runs_deep_page_count",
    `${countSelect} where jr.started_at >= $1 and jr.started_at < $2`,
    [new Date(baseNow.getTime() - 90 * 24 * 60 * 60 * 1000), baseNow],
  );
  await explain(
    "job_runs_status_error_list",
    `${listSelect} where jr.status = 'error'::job_run_status order by jr.started_at desc, jr.id desc limit 50 offset 0`,
  );
  await explain(
    "job_runs_status_error_count",
    `${countSelect} where jr.status = 'error'::job_run_status`,
  );
  await explain(
    "job_runs_date_range_count",
    `${countSelect} where jr.started_at >= $1 and jr.started_at < $2`,
    [rangeStart, baseNow],
  );
  await explain(
    "summary_errors_last_24h",
    `select count(*)::int as errors_last_24h from job_runs
      where status = 'error' and started_at >= $1 and started_at <= $2`,
    [windowStart, baseNow],
  );
  await explain(
    "overview_jobs_lateral",
    `select mj.id,
            lr.id as last_run_id
       from monitor_jobs mj
       join sources s on s.id = mj.source_id
       left join lateral (
         select jr.id
           from job_runs jr
          where jr.monitor_job_id = mj.id
          order by jr.started_at desc, jr.id desc
          limit 1
       ) lr on true
      order by mj.source_id asc, mj.created_at asc, mj.id asc`,
  );
  await explain(
    "overview_source_runs_lateral",
    `select s.id as source_id,
            lr.id as lr_id,
            le.id as le_id
       from sources s
       left join lateral (
         select jr.id
           from job_runs jr
           join monitor_jobs mj on mj.id = jr.monitor_job_id
          where mj.source_id = s.id
          order by jr.started_at desc, jr.id desc
          limit 1
       ) lr on true
       left join lateral (
         select jr.id
           from job_runs jr
           join monitor_jobs mj on mj.id = jr.monitor_job_id
          where mj.source_id = s.id and jr.status = 'error'
          order by jr.started_at desc, jr.id desc
          limit 1
       ) le on true`,
  );
  return plans;
}
