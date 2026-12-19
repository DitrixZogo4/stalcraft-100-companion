import type { DbClient } from "../../../packages/db/src/client.ts";
import type { MapReferenceParams } from "./seed.mts";
import { summarizeLatencies, type LatencySummary } from "./stats.mts";
import type { LoadConfig } from "./monitoring-bench.mts";

export const MAP_REFERENCE_SQL = `select r.id,
       r.marker_id,
       m.layer_id,
       r.marker_type,
       r.title,
       r.x_norm,
       r.y_norm,
       r.region_code
  from map_marker_revisions r
  join map_markers m on m.id = r.marker_id
  join map_layers l on l.id = m.layer_id
 where r.is_current = true
   and l.archived_at is null
   and m.archived_at is null
   and l.code = any($1::text[])
   and r.marker_type = any($2::marker_type[])
   and r.region_code = any($3::text[])
   and r.x_norm between $4 and $5
   and r.y_norm between $6 and $7
 order by r.marker_type asc, r.region_code asc, r.id asc
 limit $8`;

export const MAP_REFERENCE_COUNT_SQL = `select count(*)::int as total
  from map_marker_revisions r
  join map_markers m on m.id = r.marker_id
  join map_layers l on l.id = m.layer_id
 where r.is_current = true
   and l.archived_at is null
   and m.archived_at is null
   and l.code = any($1::text[])
   and r.marker_type = any($2::marker_type[])
   and r.region_code = any($3::text[])
   and r.x_norm between $4 and $5
   and r.y_norm between $6 and $7`;

interface MapRow {
  readonly id: string;
  readonly marker_id: string;
  readonly layer_id: string;
  readonly marker_type: string;
  readonly title: string;
  readonly x_norm: string;
  readonly y_norm: string;
  readonly region_code: string | null;
}

export function mapReferenceParams(params: MapReferenceParams): unknown[] {
  return [
    params.layerCodes,
    params.markerTypes,
    params.regionCodes,
    params.xMin,
    params.xMax,
    params.yMin,
    params.yMax,
    params.limit,
  ];
}

export interface MapValidation {
  readonly matchedCount: number;
  readonly returnedRows: number;
  readonly limit: number;
}

export async function validateMapReference(
  client: DbClient,
  params: MapReferenceParams,
): Promise<MapValidation> {
  const queryParams = mapReferenceParams(params);
  const rowsResult = await client.pool.query<MapRow>(MAP_REFERENCE_SQL, queryParams);
  const countResult = await client.pool.query<{ total: number }>(
    MAP_REFERENCE_COUNT_SQL,
    queryParams.slice(0, 7),
  );
  const matchedCount = Number(countResult.rows[0]?.total ?? 0);
  const expectedRows = Math.min(matchedCount, params.limit);
  if (rowsResult.rows.length !== expectedRows) {
    throw new Error(
      `Map reference SQL returned ${rowsResult.rows.length} rows, expected ${expectedRows} (matched ${matchedCount}, limit ${params.limit}).`,
    );
  }
  const seen = new Set<string>();
  const allowedTypes = new Set(params.markerTypes);
  const allowedRegions = new Set(params.regionCodes);
  for (const row of rowsResult.rows) {
    if (seen.has(row.id)) {
      throw new Error("Map reference SQL returned duplicate revision ids.");
    }
    seen.add(row.id);
    if (!allowedTypes.has(row.marker_type)) {
      throw new Error(`Unexpected marker_type in map reference result: ${row.marker_type}`);
    }
    if (row.region_code === null || !allowedRegions.has(row.region_code)) {
      throw new Error(
        `Unexpected region_code in map reference result: ${row.region_code ?? "null"}`,
      );
    }
    const x = Number(row.x_norm);
    const y = Number(row.y_norm);
    if (!(x >= params.xMin && x <= params.xMax && y >= params.yMin && y <= params.yMax)) {
      throw new Error(`Map reference result is outside the bounding box: x=${x}, y=${y}`);
    }
  }
  return { matchedCount, returnedRows: rowsResult.rows.length, limit: params.limit };
}

interface SqlBatchResult {
  readonly samples: number[];
  readonly errors: number;
  readonly wallMs: number;
  readonly failureSamples: string[];
}

async function executeSqlBatch(
  client: DbClient,
  params: unknown[],
  totalQueries: number,
  concurrency: number,
): Promise<SqlBatchResult> {
  const workers = Math.min(concurrency, totalQueries);
  let nextIndex = 0;
  const samples: number[] = [];
  const failureSamples: string[] = [];
  let errors = 0;
  const startedAt = performance.now();
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= totalQueries) {
        return;
      }
      const queryStarted = performance.now();
      try {
        await client.pool.query(MAP_REFERENCE_SQL, params);
        samples.push(performance.now() - queryStarted);
      } catch (error) {
        errors += 1;
        if (failureSamples.length < 5) {
          failureSamples.push(error instanceof Error ? error.message : "unknown error");
        }
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return { samples, errors, wallMs: performance.now() - startedAt, failureSamples };
}

export interface MapBenchmarkResult {
  readonly params: MapReferenceParams;
  readonly validation: MapValidation;
  readonly stats: LatencySummary;
  readonly iterations: readonly LatencySummary[];
  readonly explain: string;
  readonly explainCount: string;
}

function planText(rows: readonly Record<string, unknown>[]): string {
  return rows
    .map((row) => {
      const value = Object.values(row)[0];
      return typeof value === "string" ? value : String(value ?? "");
    })
    .join("\n");
}

export async function runMapBenchmark(
  client: DbClient,
  params: MapReferenceParams,
  config: LoadConfig,
): Promise<MapBenchmarkResult> {
  const queryParams = mapReferenceParams(params);
  const validation = await validateMapReference(client, params);

  const warmup = await executeSqlBatch(
    client,
    queryParams,
    config.warmupRequests,
    config.concurrency,
  );
  if (warmup.samples.length === 0) {
    throw new Error(
      `Map SQL warmup failed: ${warmup.failureSamples.join("; ") || "no successful queries"}`,
    );
  }

  const allSamples: number[] = [];
  let totalErrors = 0;
  let totalQueries = 0;
  let totalWallMs = 0;
  const iterations: LatencySummary[] = [];
  for (let iteration = 0; iteration < config.iterations; iteration += 1) {
    const batch = await executeSqlBatch(
      client,
      queryParams,
      config.requestsPerIteration,
      config.concurrency,
    );
    iterations.push(
      summarizeLatencies(batch.samples, batch.errors, config.requestsPerIteration, batch.wallMs),
    );
    allSamples.push(...batch.samples);
    totalErrors += batch.errors;
    totalQueries += config.requestsPerIteration;
    totalWallMs += batch.wallMs;
  }

  const explainResult = await client.pool.query<Record<string, unknown>>(
    `EXPLAIN (ANALYZE, BUFFERS) ${MAP_REFERENCE_SQL}`,
    queryParams,
  );
  const explainCountResult = await client.pool.query<Record<string, unknown>>(
    `EXPLAIN (ANALYZE, BUFFERS) ${MAP_REFERENCE_COUNT_SQL}`,
    queryParams.slice(0, 7),
  );

  return {
    params,
    validation,
    stats: summarizeLatencies(allSamples, totalErrors, totalQueries, totalWallMs),
    iterations,
    explain: planText(explainResult.rows),
    explainCount: planText(explainCountResult.rows),
  };
}
