import type { DbClient } from "../../../packages/db/src/client.ts";

export interface MonitoringSeedConfig {
  readonly sources: number;
  readonly monitorJobs: number;
  readonly jobRuns: number;
  readonly spanDays: number;
}

export interface MapSeedConfig {
  readonly mapSources: number;
  readonly layers: number;
  readonly activeLayers: number;
  readonly markers: number;
}

export interface MapReferenceParams {
  readonly layerCodes: readonly string[];
  readonly markerTypes: readonly string[];
  readonly regionCodes: readonly string[];
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly limit: number;
}

export interface SeedResult {
  readonly baseNow: string;
  readonly monitoring: {
    readonly sources: number;
    readonly monitorJobs: number;
    readonly jobRuns: number;
    readonly spanDays: number;
    readonly sampleSourceId: string;
    readonly sampleSourceCode: string;
    readonly sampleMonitorJobId: string;
  };
  readonly map: {
    readonly mapSources: number;
    readonly layers: number;
    readonly activeLayers: number;
    readonly markers: number;
    readonly revisions: number;
    readonly referenceParams: MapReferenceParams;
  };
}

function sourceId(index: number): string {
  return `00000000-0000-7000-8001-${String(index).padStart(12, "0")}`;
}

function monitorJobId(index: number): string {
  return `00000000-0000-7000-8002-${String(index).padStart(12, "0")}`;
}

function mapSourceId(index: number): string {
  return `00000000-0000-7000-8003-${String(index).padStart(12, "0")}`;
}

function mapLayerId(index: number): string {
  return `00000000-0000-7000-8004-${String(index).padStart(12, "0")}`;
}

function mapMarkerId(index: number): string {
  return `00000000-0000-7000-8005-${String(index).padStart(12, "0")}`;
}

export async function seedMonitoringData(
  client: DbClient,
  config: MonitoringSeedConfig,
  baseNow: Date,
): Promise<SeedResult["monitoring"]> {
  const baseIso = baseNow.toISOString();
  await client.pool.query(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                          created_at, updated_at)
     select format('00000000-0000-7000-8001-%s', lpad(i::text, 12, '0'))::uuid,
            'perf_test_source_' || lpad(i::text, 5, '0'),
            'Synthetic perf source ' || lpad(i::text, 5, '0'),
            'https://example.invalid/perf/source/' || i,
            (array['official_site','official_news','official_social','patch_notes','wiki','community_guide','video','other'])[1 + (i % 8)]::source_type,
            (i % 4)::smallint,
            case when i % 10 = 0 then '{"manual": true}'::jsonb else '{}'::jsonb end,
            (i % 10 <> 0),
            timestamptz '2026-01-01T00:00:00Z',
            timestamptz '2026-01-01T00:00:00Z'
       from generate_series(1, $1::int) as i`,
    [config.sources],
  );

  await client.pool.query(
    `insert into monitor_jobs (id, source_id, schedule_cron, is_enabled, config,
                               last_run_at, next_run_at, created_at, updated_at)
     select format('00000000-0000-7000-8002-%s', lpad(i::text, 12, '0'))::uuid,
            format('00000000-0000-7000-8001-%s', lpad(i::text, 12, '0'))::uuid,
            '*/15 * * * *',
            (i % 10 <> 0),
            jsonb_build_object('timezone', (array['UTC','Europe/Moscow','Asia/Yekaterinburg'])[1 + (i % 3)]),
            $2::timestamptz - (i % 48) * interval '1 hour',
            $2::timestamptz + (i % 12) * interval '15 minutes',
            timestamptz '2026-01-01T00:00:00Z',
            timestamptz '2026-01-01T00:00:00Z'
       from generate_series(1, $1::int) as i`,
    [config.monitorJobs, baseIso],
  );

  // Deterministic synthetic history: pairs of rows share started_at so the
  // (started_at DESC, id DESC) tie-breaker is exercised, statuses and job types
  // are distributed across the whole time span.
  await client.pool.query(
    `insert into job_runs (job_type, monitor_job_id, queue_job_id, started_at, finished_at,
                           status, stats, error, created_at)
     select q.job_type::job_type,
            q.monitor_job_id,
            'perf-queue-' || q.i,
            q.started_at,
            case
              when q.status = 'running' then null
              else q.started_at + (((q.i * 37) % 5000) || ' milliseconds')::interval
            end,
            q.status::job_run_status,
            jsonb_build_object('attempt', 1 + (q.i % 3), 'synthetic', true),
            case
              when q.status = 'error'
                then 'Synthetic perf failure #' || q.i || ' at synthetic-worker.ts:' || (q.i % 1000)
              else null
            end,
            q.started_at
       from (
         select s.i,
                s.started_at,
                case
                  when s.i % 100 < 70 then 'ok'
                  when s.i % 100 < 82 then 'error'
                  when s.i % 100 < 99 then 'skipped'
                  else 'running'
                end as status,
                case
                  when s.i % 100 < 60 then 'source_monitor'
                  when s.i % 100 < 80 then 'change_detect'
                  when s.i % 100 < 88 then 'impact_analyze'
                  when s.i % 100 < 92 then 'backup'
                  when s.i % 100 < 95 then 'export'
                  when s.i % 100 < 97 then 'link_check'
                  when s.i % 100 < 99 then 'promo_expiry'
                  else 'other'
                end as job_type,
                case
                  when s.i % 100 < 85
                    then format(
                      '00000000-0000-7000-8002-%s',
                      lpad((((s.i::bigint * 13) % $2::bigint) + 1)::text, 12, '0')
                    )::uuid
                  else null
                end as monitor_job_id
           from (
             select i,
                    $3::timestamptz - make_interval(
                      secs => floor(i / 2.0) * (($4::double precision * 86400.0) / ($5::double precision / 2.0))
                    ) as started_at
               from generate_series(1, $1::int) as i
           ) s
       ) q`,
    [config.jobRuns, config.monitorJobs, baseIso, config.spanDays, config.jobRuns],
  );

  await client.pool.query("analyze sources, monitor_jobs, job_runs");

  return {
    sources: config.sources,
    monitorJobs: config.monitorJobs,
    jobRuns: config.jobRuns,
    spanDays: config.spanDays,
    sampleSourceId: sourceId(1),
    sampleSourceCode: "perf_test_source_00001",
    sampleMonitorJobId: monitorJobId(1),
  };
}

export async function seedMapData(
  client: DbClient,
  config: MapSeedConfig,
  monitoringSourceId: string,
): Promise<SeedResult["map"]> {
  await client.pool.query(
    `insert into map_sources (id, title, provider, license_name, attribution_text,
                              tile_url_template, coordinate_system, is_allowed, created_at, updated_at)
     select format('00000000-0000-7000-8003-%s', lpad(i::text, 12, '0'))::uuid,
            'Synthetic perf map source ' || i,
            'synthetic-test',
            'Synthetic test license',
            'Synthetic perf attribution',
            'https://example.invalid/perf/tiles/' || i || '/{z}/{x}/{y}.png',
            '{"type":"normalized","bounds":[0,0,1,1]}'::jsonb,
            true,
            timestamptz '2026-01-01T00:00:00Z',
            timestamptz '2026-01-01T00:00:00Z'
       from generate_series(1, $1::int) as i`,
    [config.mapSources],
  );

  await client.pool.query(
    `insert into map_layers (id, map_source_id, code, title, layer_type, tile_config,
                             coordinate_system, is_visible_default, sort_order, created_at, archived_at)
     select format('00000000-0000-7000-8004-%s', lpad(i::text, 12, '0'))::uuid,
            format('00000000-0000-7000-8003-%s', lpad((1 + ((i - 1) % $2::int))::text, 12, '0'))::uuid,
            'perf_layer_' || i,
            'Synthetic perf layer ' || i,
            'markers'::layer_type,
            '{}'::jsonb,
            '{"type":"normalized","bounds":[0,0,1,1]}'::jsonb,
            true,
            i,
            timestamptz '2026-01-01T00:00:00Z',
            case when i > $3::int then timestamptz '2026-02-01T00:00:00Z' else null end
       from generate_series(1, $1::int) as i`,
    [config.layers, config.mapSources, config.activeLayers],
  );

  await client.pool.query(
    `insert into map_markers (id, layer_id, marker_key, created_at, archived_at)
     select format('00000000-0000-7000-8005-%s', lpad(i::text, 12, '0'))::uuid,
            format('00000000-0000-7000-8004-%s', lpad((1 + (i % $2::int))::text, 12, '0'))::uuid,
            'perf-marker-' || i,
            timestamptz '2026-01-01T00:00:00Z',
            case when i % 25 = 0 then timestamptz '2026-02-01T00:00:00Z' else null end
       from generate_series(1, $1::int) as i`,
    [config.markers, config.layers],
  );

  await client.pool.query(
    `insert into map_marker_revisions (marker_id, revision_no, confidence, source_id, is_current,
                                       created_at, marker_type, title, x_norm, y_norm, region_code)
     select m.id,
            g.rev,
            'unconfirmed'::confidence,
            $2::uuid,
            (g.rev = m.rev_count),
            timestamptz '2026-01-01T00:00:00Z' + make_interval(days => g.rev),
            m.marker_type,
            'Synthetic perf marker ' || m.i || ' rev ' || g.rev,
            m.x_norm,
            m.y_norm,
            m.region_code
       from (
         select i,
                format('00000000-0000-7000-8005-%s', lpad(i::text, 12, '0'))::uuid as id,
                (array['stash','secret','collectible','npc','quest_point','promo','other'])[1 + ((i * 7) % 7)]::marker_type as marker_type,
                round((((i * 37) % 1000) / 1000.0 + 0.0005)::numeric, 6) as x_norm,
                round((((i * 91) % 1000) / 1000.0 + 0.0005)::numeric, 6) as y_norm,
                (array['region_a','region_b','region_c','region_d','region_e','region_f'])[1 + ((i * 11) % 6)] as region_code,
                case when i % 5 = 0 then 3 else 2 end as rev_count
           from generate_series(1, $1::int) as i
       ) m
       cross join lateral generate_series(1, m.rev_count) as g(rev)`,
    [config.markers, monitoringSourceId],
  );

  await client.pool.query("analyze map_sources, map_layers, map_markers, map_marker_revisions");

  const revisions = config.markers * 2 + Math.floor(config.markers / 5);
  const activeLayerCodes = Array.from(
    { length: Math.min(3, config.activeLayers) },
    (_, index) => `perf_layer_${index + 1}`,
  );
  return {
    mapSources: config.mapSources,
    layers: config.layers,
    activeLayers: config.activeLayers,
    markers: config.markers,
    revisions,
    referenceParams: {
      layerCodes: activeLayerCodes,
      markerTypes: ["stash", "secret", "collectible"],
      regionCodes: ["region_a", "region_b", "region_c"],
      xMin: 0.1,
      xMax: 0.7,
      yMin: 0.1,
      yMax: 0.7,
      limit: 5000,
    },
  };
}
