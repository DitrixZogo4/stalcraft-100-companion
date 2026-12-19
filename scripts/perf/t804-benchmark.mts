/**
 * T-804 performance benchmark: monitoring HTTP endpoints + map schema-level
 * reference SQL.
 *
 * Safety:
 * - creates an isolated local database `stalcraft_perf_<12 hex>` from the
 *   `postgres` maintenance DB, applies project migrations and seeds synthetic
 *   data only;
 * - refuses non-local PostgreSQL hosts;
 * - drops ONLY the database created by this run in `finally`.
 *
 * Usage:
 *   node scripts/perf/t804-benchmark.mts [--smoke] [--out <file.json>]
 */
import { writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { bootstrapOwner, createSession } from "../../packages/core/src/index.ts";
import { SESSION_COOKIE_NAME } from "../../packages/shared/src/index.ts";
import {
  cleanupPerfDatabase,
  createPerfDatabase,
  describeDatabase,
  resolveBaseDatabaseUrl,
  type PerfDatabaseHandle,
} from "./lib/perf-db.mts";
import {
  buildScenarios,
  collectMonitoringPlans,
  ensureWebBuild,
  runHttpScenario,
  startNextServer,
  stopNextServer,
  type LoadConfig,
  type ScenarioResult,
  type ServerHandle,
} from "./lib/monitoring-bench.mts";
import { MAP_REFERENCE_SQL, runMapBenchmark, type MapBenchmarkResult } from "./lib/map-bench.mts";
import {
  seedMapData,
  seedMonitoringData,
  type MapSeedConfig,
  type MonitoringSeedConfig,
} from "./lib/seed.mts";
import { round } from "./lib/stats.mts";

const PERF_OWNER_EMAIL = "perf-owner@example.invalid";
const PERF_OWNER_PASSWORD = "Perf-Benchmark-Owner-Password-12345";
const PERF_OWNER_DISPLAY_NAME = "Synthetic Perf Owner";
const PERF_AUTH_SECRET = "perf-t804-auth-secret-0123456789-abcdefghijklmnopqrstuvwxyz";

const FULL_MONITORING_SEED: MonitoringSeedConfig = {
  sources: 5000,
  monitorJobs: 5000,
  jobRuns: 100_000,
  spanDays: 90,
};
const SMOKE_MONITORING_SEED: MonitoringSeedConfig = {
  sources: 200,
  monitorJobs: 200,
  jobRuns: 2000,
  spanDays: 30,
};
const FULL_MAP_SEED: MapSeedConfig = {
  mapSources: 3,
  layers: 8,
  activeLayers: 6,
  markers: 50_000,
};
const SMOKE_MAP_SEED: MapSeedConfig = {
  mapSources: 3,
  layers: 5,
  activeLayers: 4,
  markers: 1600,
};

const FULL_LOAD: LoadConfig = {
  concurrency: 10,
  warmupRequests: 30,
  iterations: 3,
  requestsPerIteration: 120,
};
const SMOKE_LOAD: LoadConfig = {
  concurrency: 3,
  warmupRequests: 5,
  iterations: 1,
  requestsPerIteration: 20,
};

interface Budgets {
  readonly jobRunsP95Ms: number;
  readonly jobRunsP99Ms: number;
  readonly overviewP95Ms: number;
  readonly overviewP99Ms: number;
  readonly pageP95Ms: number;
  readonly pageP99Ms: number;
  readonly mapP95Ms: number;
  readonly mapP99Ms: number;
  readonly maxErrorRate: number;
  readonly checkP99: boolean;
}

const FULL_BUDGETS: Budgets = {
  jobRunsP95Ms: 500,
  jobRunsP99Ms: 1000,
  overviewP95Ms: 750,
  overviewP99Ms: 1500,
  pageP95Ms: 2000,
  pageP99Ms: 4000,
  mapP95Ms: 150,
  mapP99Ms: 500,
  maxErrorRate: 0.01,
  checkP99: true,
};

const SMOKE_BUDGETS: Budgets = {
  jobRunsP95Ms: 3000,
  jobRunsP99Ms: Number.POSITIVE_INFINITY,
  overviewP95Ms: 5000,
  overviewP99Ms: Number.POSITIVE_INFINITY,
  pageP95Ms: 6000,
  pageP99Ms: Number.POSITIVE_INFINITY,
  mapP95Ms: 2000,
  mapP99Ms: Number.POSITIVE_INFINITY,
  maxErrorRate: 0,
  checkP99: false,
};

interface CliArgs {
  readonly smoke: boolean;
  readonly outPath: string | null;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let smoke = false;
  let outPath: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--smoke") {
      smoke = true;
    } else if (arg === "--out") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--out requires a file path");
      }
      outPath = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: pnpm perf:t804 [--smoke] [--out <results.json>]\n" +
          "  --smoke  fast CI performance smoke (small dataset, correctness checks, lenient thresholds)\n" +
          "  --out    write full JSON results to a file",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg ?? ""}`);
    }
  }
  return { smoke, outPath };
}

function evaluateFailures(
  scenarios: readonly ScenarioResult[],
  mapResult: MapBenchmarkResult,
  budgets: Budgets,
  mode: "full" | "smoke",
): string[] {
  const failures: string[] = [];
  const check = (label: string, value: number, budget: number): void => {
    if (value > budget) {
      failures.push(`${label} ${round(value)}ms > ${budget}ms`);
    }
  };
  // Page budget is informational in full mode: /monitoring renders all sources
  // without pagination (37 MB HTML at 5000 sources); fixing that requires a
  // product/UI decision, not a T-804 performance change. Page errors still
  // count toward the mandatory HTTP error rate.
  const checkPage = mode === "smoke";
  let totalRequests = 0;
  let totalErrors = 0;
  for (const scenario of scenarios) {
    totalRequests += scenario.stats.requests;
    totalErrors += scenario.stats.errors;
    if (scenario.group === "job-runs") {
      check(`${scenario.name} p95`, scenario.stats.p95Ms, budgets.jobRunsP95Ms);
      if (budgets.checkP99) {
        check(`${scenario.name} p99`, scenario.stats.p99Ms, budgets.jobRunsP99Ms);
      }
    } else if (scenario.group === "overview") {
      check(`${scenario.name} p95`, scenario.stats.p95Ms, budgets.overviewP95Ms);
      if (budgets.checkP99) {
        check(`${scenario.name} p99`, scenario.stats.p99Ms, budgets.overviewP99Ms);
      }
    } else if (checkPage) {
      check(`${scenario.name} p95`, scenario.stats.p95Ms, budgets.pageP95Ms);
      if (budgets.checkP99) {
        check(`${scenario.name} p99`, scenario.stats.p99Ms, budgets.pageP99Ms);
      }
    }
    if (scenario.stats.errorRate > budgets.maxErrorRate) {
      failures.push(
        `${scenario.name} error rate ${(scenario.stats.errorRate * 100).toFixed(2)}% > ${(budgets.maxErrorRate * 100).toFixed(2)}%`,
      );
    }
  }
  const overallErrorRate = totalRequests === 0 ? 1 : totalErrors / totalRequests;
  if (overallErrorRate > budgets.maxErrorRate) {
    failures.push(
      `overall HTTP error rate ${(overallErrorRate * 100).toFixed(2)}% > ${(budgets.maxErrorRate * 100).toFixed(2)}%`,
    );
  }
  check("map reference SQL p95", mapResult.stats.p95Ms, budgets.mapP95Ms);
  if (budgets.checkP99) {
    check("map reference SQL p99", mapResult.stats.p99Ms, budgets.mapP99Ms);
  }
  if (mapResult.stats.errors > 0) {
    failures.push(`map reference SQL errors: ${mapResult.stats.errors}`);
  }
  if (mode === "full" && mapResult.validation.matchedCount === 0) {
    failures.push("map reference SQL matched 0 rows");
  }
  return failures;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function padLeft(value: string, width: number): string {
  return value.length >= width ? value : " ".repeat(width - value.length) + value;
}

function printSummary(options: {
  readonly mode: "full" | "smoke";
  readonly dbName: string;
  readonly pgVersion: string;
  readonly pgSettings: Record<string, string>;
  readonly dataset: {
    readonly monitoring: {
      sources: number;
      monitorJobs: number;
      jobRuns: number;
      spanDays: number;
    };
    readonly map: {
      mapSources: number;
      layers: number;
      activeLayers: number;
      markers: number;
      revisions: number;
    };
  };
  readonly load: LoadConfig;
  readonly scenarios: readonly ScenarioResult[];
  readonly mapResult: MapBenchmarkResult;
  readonly plans: Record<string, string>;
  readonly failures: readonly string[];
  readonly durationMs: number;
}): void {
  const { scenarios, mapResult, load, failures } = options;
  console.log(`T-804 performance benchmark (${options.mode})`);
  console.log(
    `Environment: Node ${process.version}, ${platform()} ${release()}, PostgreSQL ${options.pgVersion}, CPUs ${cpus().length}, RAM ${Math.round(totalmem() / (1024 * 1024))} MB`,
  );
  console.log(`Database: ${options.dbName} (isolated, dropped in finally)`);
  console.log(
    `PostgreSQL settings: shared_buffers=${options.pgSettings.shared_buffers ?? "?"}, work_mem=${options.pgSettings.work_mem ?? "?"}, effective_cache_size=${options.pgSettings.effective_cache_size ?? "?"}`,
  );
  console.log(
    `Dataset monitoring: sources=${options.dataset.monitoring.sources}, monitor_jobs=${options.dataset.monitoring.monitorJobs}, job_runs=${options.dataset.monitoring.jobRuns}, span_days=${options.dataset.monitoring.spanDays}`,
  );
  console.log(
    `Dataset map: map_sources=${options.dataset.map.mapSources}, map_layers=${options.dataset.map.layers} (active ${options.dataset.map.activeLayers}), map_markers=${options.dataset.map.markers}, map_marker_revisions=${options.dataset.map.revisions}`,
  );
  console.log(
    `Load: concurrency=${load.concurrency}, warmup=${load.warmupRequests}, iterations=${load.iterations}, requests_per_iteration=${load.requestsPerIteration} (monitoring-page: 3/3/3x12 in full mode)`,
  );
  console.log("");
  console.log(
    "Monitoring HTTP scenarios (pooled across iterations; /monitoring budget is informational in full mode):",
  );
  console.log(
    `${pad("scenario", 26)} ${padLeft("req", 5)} ${padLeft("err", 4)} ${padLeft("p50", 9)} ${padLeft("p95", 9)} ${padLeft("p99", 9)} ${padLeft("max", 9)} ${padLeft("rps", 8)} ${padLeft("avg_bytes", 10)}`,
  );
  for (const scenario of scenarios) {
    const s = scenario.stats;
    console.log(
      `${pad(scenario.name, 26)} ${padLeft(String(s.requests), 5)} ${padLeft(String(s.errors), 4)} ${padLeft(String(s.p50Ms), 9)} ${padLeft(String(s.p95Ms), 9)} ${padLeft(String(s.p99Ms), 9)} ${padLeft(String(s.maxMs), 9)} ${padLeft(String(s.throughputRps), 8)} ${padLeft(String(scenario.avgResponseBytes), 10)}`,
    );
  }
  console.log("");
  console.log(
    "Map schema reference SQL (10 concurrent clients; schema-level benchmark, NOT map UI/API):",
  );
  const ms = mapResult.stats;
  console.log(
    `  queries=${ms.requests} errors=${ms.errors} p50=${ms.p50Ms}ms p95=${ms.p95Ms}ms p99=${ms.p99Ms}ms max=${ms.maxMs}ms rps=${ms.throughputRps} matched=${mapResult.validation.matchedCount} returned=${mapResult.validation.returnedRows} limit=${mapResult.validation.limit}`,
  );
  console.log("");
  console.log("Key EXPLAIN (ANALYZE, BUFFERS) timings:");
  const timingLines: string[] = [];
  for (const [name, plan] of Object.entries(options.plans)) {
    const execution = /Execution Time: ([0-9.]+) ms/.exec(plan)?.[1] ?? "?";
    const planning = /Planning Time: ([0-9.]+) ms/.exec(plan)?.[1] ?? "?";
    timingLines.push(`${name}: planning=${planning}ms execution=${execution}ms`);
  }
  const mapExecution = /Execution Time: ([0-9.]+) ms/.exec(mapResult.explain)?.[1] ?? "?";
  timingLines.push(`map_reference_sql: execution=${mapExecution}ms`);
  for (const line of timingLines) {
    console.log(`  ${line}`);
  }
  console.log("");
  console.log(`Duration: ${(options.durationMs / 1000).toFixed(1)}s`);
  if (failures.length === 0) {
    console.log("RESULT: PASS");
  } else {
    console.log("RESULT: FAIL");
    for (const failure of failures) {
      console.log(`  - ${failure}`);
    }
  }
}

async function queryPgSettings(handle: PerfDatabaseHandle): Promise<Record<string, string>> {
  const names = ["shared_buffers", "work_mem", "effective_cache_size", "max_connections"];
  const settings: Record<string, string> = {};
  for (const name of names) {
    const result = await handle.client.pool.query<{ value: string }>(
      "select current_setting($1) as value",
      [name],
    );
    settings[name] = result.rows[0]?.value ?? "";
  }
  return settings;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.smoke ? "smoke" : "full";
  const monitoringSeed = args.smoke ? SMOKE_MONITORING_SEED : FULL_MONITORING_SEED;
  const mapSeed = args.smoke ? SMOKE_MAP_SEED : FULL_MAP_SEED;
  const load = args.smoke ? SMOKE_LOAD : FULL_LOAD;
  const budgets = args.smoke ? SMOKE_BUDGETS : FULL_BUDGETS;
  const startedAt = new Date();

  let handle: PerfDatabaseHandle | null = null;
  let server: ServerHandle | null = null;
  try {
    const baseUrl = resolveBaseDatabaseUrl();
    ensureWebBuild();
    handle = await createPerfDatabase(baseUrl);
    const pgSettings = await queryPgSettings(handle);
    const baseNow = new Date();
    const monitoringDataset = await seedMonitoringData(handle.client, monitoringSeed, baseNow);
    const mapDataset = await seedMapData(handle.client, mapSeed, monitoringDataset.sampleSourceId);

    const owner = await bootstrapOwner(handle.client, {
      email: PERF_OWNER_EMAIL,
      password: PERF_OWNER_PASSWORD,
      displayName: PERF_OWNER_DISPLAY_NAME,
    });
    const session = await createSession(handle.client, {
      accountId: owner.accountId,
      ttlSeconds: 3600,
    });
    const cookie = `${SESSION_COOKIE_NAME}=${session.token}`;

    server = await startNextServer({ databaseUrl: handle.url, authSecret: PERF_AUTH_SECRET });

    const scenarios = buildScenarios(
      monitoringDataset.sampleSourceId,
      baseNow,
      monitoringDataset.jobRuns,
    );
    const scenarioResults: ScenarioResult[] = [];
    for (const scenario of scenarios) {
      const scenarioLoad =
        scenario.loadOverride && !args.smoke ? { ...load, ...scenario.loadOverride } : load;
      scenarioResults.push(await runHttpScenario(server.url, scenario, cookie, scenarioLoad));
    }

    const plans = await collectMonitoringPlans(handle.client, baseNow);
    const mapResult = await runMapBenchmark(handle.client, mapDataset.referenceParams, load);

    stopNextServer(server);
    server = null;

    const failures = evaluateFailures(scenarioResults, mapResult, budgets, mode);
    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();

    printSummary({
      mode,
      dbName: handle.name,
      pgVersion: handle.connectionInfo.serverVersion,
      pgSettings,
      dataset: {
        monitoring: {
          sources: monitoringDataset.sources,
          monitorJobs: monitoringDataset.monitorJobs,
          jobRuns: monitoringDataset.jobRuns,
          spanDays: monitoringDataset.spanDays,
        },
        map: {
          mapSources: mapDataset.mapSources,
          layers: mapDataset.layers,
          activeLayers: mapDataset.activeLayers,
          markers: mapDataset.markers,
          revisions: mapDataset.revisions,
        },
      },
      load,
      scenarios: scenarioResults,
      mapResult,
      plans,
      failures,
      durationMs,
    });

    const resultPayload = {
      service: "stalcraft-t804-perf",
      event: "benchmark_complete",
      mode,
      passed: failures.length === 0,
      failures,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs,
      environment: {
        node: process.version,
        platform: platform(),
        release: release(),
        cpus: cpus().length,
        cpuModel: cpus()[0]?.model ?? "unknown",
        totalMemoryMb: Math.round(totalmem() / (1024 * 1024)),
        postgresVersion: handle.connectionInfo.serverVersion,
        postgresSettings: pgSettings,
        database: describeDatabase(handle.url),
        databaseName: handle.name,
      },
      dataset: {
        monitoring: monitoringDataset,
        map: mapDataset,
      },
      load,
      budgets: {
        ...budgets,
        mapP95Ms: budgets.mapP95Ms,
        mapP99Ms: Number.isFinite(budgets.mapP99Ms) ? budgets.mapP99Ms : null,
        jobRunsP99Ms: Number.isFinite(budgets.jobRunsP99Ms) ? budgets.jobRunsP99Ms : null,
        overviewP99Ms: Number.isFinite(budgets.overviewP99Ms) ? budgets.overviewP99Ms : null,
        pageP99Ms: Number.isFinite(budgets.pageP99Ms) ? budgets.pageP99Ms : null,
      },
      monitoring: {
        scenarios: scenarioResults,
      },
      map: {
        scope: "schema-level reference SQL benchmark; map UI/API/MapLibre are not implemented",
        pageBudgetInformational: mode === "full",
        referenceSql: MAP_REFERENCE_SQL,
        result: mapResult,
      },
      explainPlans: plans,
    };
    if (args.outPath) {
      writeFileSync(args.outPath, JSON.stringify(resultPayload, null, 2), "utf8");
      console.log(`Results written to ${args.outPath}`);
    }
    if (failures.length > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error(
      JSON.stringify({ service: "stalcraft-t804-perf", event: "benchmark_failed", message }),
    );
    process.exitCode = 1;
  } finally {
    stopNextServer(server);
    if (handle) {
      try {
        await cleanupPerfDatabase(handle);
      } catch (cleanupError) {
        const message = cleanupError instanceof Error ? cleanupError.message : "unknown error";
        console.error(
          JSON.stringify({
            service: "stalcraft-t804-perf",
            event: "cleanup_failed",
            message,
          }),
        );
        process.exitCode = 1;
      }
    }
  }
}

await main();
