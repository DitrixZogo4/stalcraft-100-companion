import type { PoolClient } from "pg";

const MANUAL_OWNER_OBSERVATION_CODE = "manual_owner_observation";
const MANUAL_OWNER_OBSERVATION_URL = "manual://owner-observation";

export type DataQualitySeverity = "error" | "warning";

export type DataQualityCheckId =
  | "claim_missing_evidence"
  | "source_url_invalid"
  | "claim_evidence_url_invalid"
  | "snapshot_url_invalid"
  | "claim_snapshot_source_mismatch"
  | "change_event_snapshot_source_mismatch"
  | "manual_observation_snapshot_present"
  | "manual_observation_monitor_job_present"
  | "manual_observation_evidence_metadata_missing"
  | "monitor_job_last_run_mismatch"
  | "quest_dependency_cycle"
  | "review_item_status_inconsistent"
  | "job_run_status_inconsistent"
  | "backup_run_status_inconsistent"
  | "guide_status_inconsistent";

export interface DataQualityIssue {
  readonly checkId: DataQualityCheckId;
  readonly severity: DataQualitySeverity;
  readonly entityType: string;
  readonly entityId: string;
  readonly message: string;
}

export interface DataQualityReport {
  readonly issues: readonly DataQualityIssue[];
  readonly errorCount: number;
  readonly warningCount: number;
}

export interface QuestDependencyEdge {
  readonly fromQuest: string;
  readonly toQuest: string;
  readonly relation: string;
}

type QueryExecutor = Pick<PoolClient, "query">;

interface IdRow {
  readonly id: string;
}

interface ClaimWithoutEvidenceRow extends IdRow {
  readonly confidence: string;
}

interface UrlRow extends IdRow {
  readonly entity_type: string;
  readonly url: string;
  readonly source_code: string;
}

interface SnapshotMismatchRow extends IdRow {
  readonly claim_id: string;
}

interface ManualEvidenceRow extends IdRow {
  readonly claim_id: string;
}

interface QuestEdgeRow {
  readonly from_quest: string;
  readonly to_quest: string;
  readonly relation: string;
}

interface EntityStatusRow extends IdRow {
  readonly entity_type: string;
  readonly status: string;
  readonly reason: string;
}

function createIssue(
  checkId: DataQualityCheckId,
  severity: DataQualitySeverity,
  entityType: string,
  entityId: string,
  message: string,
): DataQualityIssue {
  return { checkId, severity, entityType, entityId, message };
}

/**
 * Validates URL syntax only. It deliberately does not resolve DNS or perform
 * HTTP requests: real game-source reachability belongs to the owner-led T-206
 * verification process. The manual URL is accepted only when explicitly
 * allowed for the protected owner-observation seed.
 */
export function isValidDataQualityUrl(value: string, allowManual = false): boolean {
  if (allowManual && value === MANUAL_OWNER_OBSERVATION_URL) {
    return true;
  }
  if (value.length === 0 || value !== value.trim() || /[\s\u0000-\u001f\u007f]/u.test(value)) {
    return false;
  }

  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0 &&
      parsed.username.length === 0 &&
      parsed.password.length === 0
    );
  } catch {
    return false;
  }
}

/**
 * Finds directed cycles in active prerequisite/unlocks relationships.
 * excludes and alternative are intentionally not dependency edges.
 *
 * The iterative DFS avoids recursion-depth failures on long quest chains.
 * Returned paths are stable and include the repeated start node at the end.
 */
export function findQuestDependencyCycles(
  edges: readonly QuestDependencyEdge[],
): readonly (readonly string[])[] {
  const adjacency = new Map<string, Set<string>>();
  const dependencyRelations = new Set(["prerequisite", "unlocks"]);

  for (const edge of edges) {
    if (!dependencyRelations.has(edge.relation)) {
      continue;
    }
    const neighbours = adjacency.get(edge.fromQuest) ?? new Set<string>();
    neighbours.add(edge.toQuest);
    adjacency.set(edge.fromQuest, neighbours);
    if (!adjacency.has(edge.toQuest)) {
      adjacency.set(edge.toQuest, new Set<string>());
    }
  }

  const sortedAdjacency = new Map<string, readonly string[]>();
  for (const [node, neighbours] of adjacency) {
    sortedAdjacency.set(
      node,
      [...neighbours].sort((a, b) => a.localeCompare(b)),
    );
  }

  const state = new Map<string, 1 | 2>();
  const path: string[] = [];
  const pathIndex = new Map<string, number>();
  const cycles = new Map<string, readonly string[]>();

  for (const start of [...adjacency.keys()].sort((a, b) => a.localeCompare(b))) {
    if (state.has(start)) {
      continue;
    }

    state.set(start, 1);
    pathIndex.set(start, path.length);
    path.push(start);
    const frames: Array<{ readonly node: string; nextIndex: number }> = [
      { node: start, nextIndex: 0 },
    ];

    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const neighbours = sortedAdjacency.get(frame.node) ?? [];

      if (frame.nextIndex >= neighbours.length) {
        frames.pop();
        state.set(frame.node, 2);
        pathIndex.delete(frame.node);
        path.pop();
        continue;
      }

      const next = neighbours[frame.nextIndex]!;
      frame.nextIndex += 1;
      const nextState = state.get(next);

      if (nextState === 1) {
        const cycleStart = pathIndex.get(next);
        if (cycleStart === undefined) {
          continue;
        }
        const cycleNodes = path.slice(cycleStart);
        const first = cycleNodes.reduce(
          (best, node, index) => (node.localeCompare(cycleNodes[best]!) < 0 ? index : best),
          0,
        );
        const canonical = [...cycleNodes.slice(first), ...cycleNodes.slice(0, first)];
        const key = canonical.join("\u0000");
        if (!cycles.has(key)) {
          cycles.set(key, [...canonical, canonical[0]!]);
        }
        continue;
      }

      if (nextState === undefined) {
        state.set(next, 1);
        pathIndex.set(next, path.length);
        path.push(next);
        frames.push({ node: next, nextIndex: 0 });
      }
    }
  }

  return [...cycles.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, cycle]) => cycle);
}

/**
 * Runs read-only integrity checks against the supplied PostgreSQL executor.
 * The caller owns the transaction: production/CI uses a repeatable-read,
 * read-only snapshot, while integration tests use a rollback-only fixture.
 */
export async function runDataQualityChecks(executor: QueryExecutor): Promise<DataQualityReport> {
  const issues: DataQualityIssue[] = [];

  const missingEvidence = await executor.query<ClaimWithoutEvidenceRow>(
    `select c.id::text as id, c.confidence::text as confidence
       from claims c
      where not exists (
        select 1 from claim_sources cs where cs.claim_id = c.id
      )
      order by c.id`,
  );
  for (const row of missingEvidence.rows) {
    const isUnconfirmed = row.confidence === "unconfirmed";
    issues.push(
      createIssue(
        "claim_missing_evidence",
        isUnconfirmed ? "warning" : "error",
        "claim",
        row.id,
        isUnconfirmed
          ? "Claim has no source evidence yet; this is allowed only while confidence remains unconfirmed."
          : 'Claim has confidence "' + row.confidence + '" but has no source evidence.',
      ),
    );
  }

  const urls = await executor.query<UrlRow>(
    `select 'source'::text as entity_type, s.id::text as id, s.url, s.code as source_code
       from sources s
      union all
     select 'claim_source'::text as entity_type, cs.id::text as id, cs.url, s.code as source_code
       from claim_sources cs
       join sources s on s.id = cs.source_id
      union all
     select 'source_snapshot'::text as entity_type, ss.id::text as id, ss.url, s.code as source_code
       from source_snapshots ss
       join sources s on s.id = ss.source_id
      order by entity_type, id`,
  );
  for (const row of urls.rows) {
    const allowManual = row.source_code === MANUAL_OWNER_OBSERVATION_CODE;
    const validUrl = allowManual
      ? row.url === MANUAL_OWNER_OBSERVATION_URL
      : isValidDataQualityUrl(row.url);
    if (!validUrl) {
      const checkId: DataQualityCheckId =
        row.entity_type === "source"
          ? "source_url_invalid"
          : row.entity_type === "claim_source"
            ? "claim_evidence_url_invalid"
            : "snapshot_url_invalid";
      issues.push(
        createIssue(
          checkId,
          "error",
          row.entity_type,
          row.id,
          allowManual
            ? "Manual owner-observation URLs must exactly match the protected manual URL."
            : "URL must be an absolute http(s) URL with a hostname and no credentials, whitespace or control characters.",
        ),
      );
    }
  }

  const claimSnapshotMismatches = await executor.query<SnapshotMismatchRow>(
    `select cs.id::text as id, cs.claim_id::text as claim_id
       from claim_sources cs
      where cs.snapshot_id is not null
        and not exists (
          select 1
            from source_snapshots ss
           where ss.id = cs.snapshot_id
             and ss.source_id = cs.source_id
        )
      order by cs.id`,
  );
  for (const row of claimSnapshotMismatches.rows) {
    issues.push(
      createIssue(
        "claim_snapshot_source_mismatch",
        "error",
        "claim_source",
        row.id,
        "Evidence snapshot does not belong to the evidence source (claim " + row.claim_id + ").",
      ),
    );
  }

  const changeEventMismatches = await executor.query<IdRow>(
    `select ce.id::text as id
       from change_events ce
       join source_snapshots ss on ss.id = ce.snapshot_id
      where ce.source_id <> ss.source_id
      order by ce.id`,
  );
  for (const row of changeEventMismatches.rows) {
    issues.push(
      createIssue(
        "change_event_snapshot_source_mismatch",
        "error",
        "change_event",
        row.id,
        "Change event source does not match the source that owns its snapshot.",
      ),
    );
  }

  const manualSnapshots = await executor.query<IdRow>(
    `select ss.id::text as id
       from source_snapshots ss
       join sources s on s.id = ss.source_id
      where s.code = $1
      order by ss.id`,
    [MANUAL_OWNER_OBSERVATION_CODE],
  );
  for (const row of manualSnapshots.rows) {
    issues.push(
      createIssue(
        "manual_observation_snapshot_present",
        "error",
        "source_snapshot",
        row.id,
        "The protected manual owner-observation source must never be polled or have snapshots.",
      ),
    );
  }

  const manualMonitorJobs = await executor.query<IdRow>(
    `select mj.id::text as id
       from monitor_jobs mj
       join sources s on s.id = mj.source_id
      where s.code = $1
      order by mj.id`,
    [MANUAL_OWNER_OBSERVATION_CODE],
  );
  for (const row of manualMonitorJobs.rows) {
    issues.push(
      createIssue(
        "manual_observation_monitor_job_present",
        "error",
        "monitor_job",
        row.id,
        "The protected manual owner-observation source must never have a monitor job.",
      ),
    );
  }

  const manualEvidence = await executor.query<ManualEvidenceRow>(
    `select cs.id::text as id, cs.claim_id::text as claim_id
       from claim_sources cs
       join sources s on s.id = cs.source_id
      where s.code = $1
        and coalesce(btrim(cs.quote), '') = ''
        and coalesce(btrim(cs.locator), '') = ''
      order by cs.id`,
    [MANUAL_OWNER_OBSERVATION_CODE],
  );
  for (const row of manualEvidence.rows) {
    issues.push(
      createIssue(
        "manual_observation_evidence_metadata_missing",
        "error",
        "claim_source",
        row.id,
        "Manual evidence must include a quote or locator describing the observation (claim " +
          row.claim_id +
          ").",
      ),
    );
  }

  const monitorRunMismatches = await executor.query<IdRow>(
    `select mj.id::text as id
       from monitor_jobs mj
       join job_runs jr on jr.id = mj.last_run_id
      where jr.monitor_job_id is distinct from mj.id
      order by mj.id`,
  );
  for (const row of monitorRunMismatches.rows) {
    issues.push(
      createIssue(
        "monitor_job_last_run_mismatch",
        "error",
        "monitor_job",
        row.id,
        "last_run_id does not point to a job run owned by this monitor job.",
      ),
    );
  }

  const questEdges = await executor.query<QuestEdgeRow>(
    `select q_from.slug as from_quest,
            q_to.slug as to_quest,
            qe.relation::text as relation
       from quest_edges qe
       join quests q_from on q_from.id = qe.from_quest_id
       join quests q_to on q_to.id = qe.to_quest_id
      where qe.archived_at is null
        and q_from.archived_at is null
        and q_to.archived_at is null
        and qe.relation in ('prerequisite', 'unlocks')
      order by q_from.slug, q_to.slug, qe.relation`,
  );
  const cycles = findQuestDependencyCycles(
    questEdges.rows.map((row) => ({
      fromQuest: row.from_quest,
      toQuest: row.to_quest,
      relation: row.relation,
    })),
  );
  for (const cycle of cycles) {
    issues.push(
      createIssue(
        "quest_dependency_cycle",
        "error",
        "quest_dependency",
        cycle[0] ?? "unknown",
        "Active quest dependency cycle: " + cycle.join(" -> ") + ".",
      ),
    );
  }

  const statusIssues = await executor.query<EntityStatusRow>(
    `select 'review_item'::text as entity_type,
            ri.id::text as id,
            ri.status::text as status,
            'terminal review item must have resolved_at and a non-empty resolution_note; non-terminal item must not have resolved_at'::text as reason
       from review_items ri
      where (ri.status in ('resolved', 'rejected')
             and (ri.resolved_at is null or coalesce(btrim(ri.resolution_note), '') = ''))
         or (ri.status in ('open', 'in_progress') and ri.resolved_at is not null)
      union all
     select 'job_run'::text as entity_type,
            jr.id::text as id,
            jr.status::text as status,
            'running job run must not have finished_at; terminal job run must have finished_at'::text as reason
       from job_runs jr
      where (jr.status = 'running' and jr.finished_at is not null)
         or (jr.status <> 'running' and jr.finished_at is null)
      union all
     select 'backup_run'::text as entity_type,
            br.id::text as id,
            br.status::text as status,
            'running backup run must not have finished_at; terminal backup run must have finished_at'::text as reason
       from backup_runs br
      where (br.status = 'running' and br.finished_at is not null)
         or (br.status <> 'running' and br.finished_at is null)
      union all
     select 'guide_version'::text as entity_type,
            gv.id::text as id,
            gv.status::text as status,
            'published guide version must have published_at'::text as reason
       from guide_versions gv
      where gv.status = 'published' and gv.published_at is null
      order by entity_type, id`,
  );
  for (const row of statusIssues.rows) {
    const checkId: DataQualityCheckId =
      row.entity_type === "review_item"
        ? "review_item_status_inconsistent"
        : row.entity_type === "job_run"
          ? "job_run_status_inconsistent"
          : row.entity_type === "backup_run"
            ? "backup_run_status_inconsistent"
            : "guide_status_inconsistent";
    issues.push(createIssue(checkId, "error", row.entity_type, row.id, row.reason));
  }

  const errorCount = issues.filter((entry) => entry.severity === "error").length;
  return { issues, errorCount, warningCount: issues.length - errorCount };
}
