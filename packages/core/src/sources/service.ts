import type { DbClient } from "@stalcraft/db/client";
import { SOURCE_TYPES, type SourceType } from "../monitoring/types.ts";
import {
  SNAPSHOT_DETAIL_PREVIEW_MAX_CHARS,
  SNAPSHOT_LIST_PREVIEW_MAX_CHARS,
  type SourceCreateInput,
  type SourceFetchConfigSummary,
  type SourceMutationResult,
  type SourceRecord,
  type SourceSnapshotListItem,
  type SourceSnapshotsPage,
  type SourceSnapshotsQuery,
  type SourceSnapshotsResult,
  type SourceUpdateInput,
  type SourcesListPage,
  type SourcesListQuery,
} from "./types.ts";
import { isProtectedSourceCode, summarizeFetchConfig } from "./validation.ts";

type TimestampValue = Date | string;

function toIso(value: TimestampValue): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isPgErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

interface SourceRow {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly url: string;
  readonly source_type: string;
  readonly tier: number;
  readonly license_note: string | null;
  readonly fetch_config: unknown;
  readonly is_active: boolean;
  readonly last_checked_at: TimestampValue | null;
  readonly last_success_at: TimestampValue | null;
  readonly created_at: TimestampValue;
  readonly updated_at: TimestampValue;
  readonly snapshot_count: number;
}

const SOURCE_COLUMNS = `
  s.id,
  s.code,
  s.title,
  s.url,
  s.source_type,
  s.tier,
  s.license_note,
  s.fetch_config,
  s.is_active,
  s.last_checked_at,
  s.last_success_at,
  s.created_at,
  s.updated_at,
  (select count(*)::int from source_snapshots ss where ss.source_id = s.id) as snapshot_count
`;

function mapSourceRow(row: SourceRow): SourceRecord {
  const sourceType = (SOURCE_TYPES as readonly string[]).includes(row.source_type)
    ? (row.source_type as SourceType)
    : "other";
  const fetchConfigSummary: SourceFetchConfigSummary = summarizeFetchConfig(row.fetch_config);
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    url: row.url,
    sourceType,
    tier: row.tier,
    licenseNote: row.license_note,
    isActive: row.is_active,
    isProtected: isProtectedSourceCode(row.code),
    fetchConfigSummary,
    lastCheckedAt: row.last_checked_at === null ? null : toIso(row.last_checked_at),
    lastSuccessAt: row.last_success_at === null ? null : toIso(row.last_success_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    snapshotCount: Number(row.snapshot_count ?? 0),
  };
}

/**
 * Private owner registry listing with bounded pagination and search over
 * `code` and `title`. Sources are never physically deleted; status filter
 * operates on `is_active`.
 */
export async function listSources(
  client: DbClient,
  query: SourcesListQuery,
): Promise<SourcesListPage> {
  const now = new Date();
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (query.status === "active") {
    conditions.push("s.is_active = true");
  } else if (query.status === "inactive") {
    conditions.push("s.is_active = false");
  }
  if (query.search !== null) {
    params.push(`%${escapeLikePattern(query.search)}%`);
    const placeholder = `$${params.length}`;
    conditions.push(
      `(s.code ILIKE ${placeholder} ESCAPE '\\' OR s.title ILIKE ${placeholder} ESCAPE '\\')`,
    );
  }
  const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";

  const countResult = await client.pool.query<{ total: number }>(
    `select count(*)::int as total from sources s ${where}`,
    params,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const limitPlaceholder = `$${params.length + 1}`;
  const offsetPlaceholder = `$${params.length + 2}`;
  const rowsResult = await client.pool.query<SourceRow>(
    `select ${SOURCE_COLUMNS}
       from sources s
       ${where}
      order by s.code asc, s.id asc
      limit ${limitPlaceholder} offset ${offsetPlaceholder}`,
    [...params, query.pageSize, (query.page - 1) * query.pageSize],
  );

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
  return {
    generatedAt: now.toISOString(),
    query,
    total,
    totalPages,
    items: rowsResult.rows.map(mapSourceRow),
  };
}

export async function getSource(client: DbClient, sourceId: string): Promise<SourceRecord | null> {
  const result = await client.pool.query<SourceRow>(
    `select ${SOURCE_COLUMNS} from sources s where s.id = $1`,
    [sourceId],
  );
  const row = result.rows[0];
  return row ? mapSourceRow(row) : null;
}

/**
 * Creates a new source in the safe inactive state. It never creates
 * `monitor_jobs`, schedules or triggers polling: connecting and verifying
 * sources is a separate owner task (T-206).
 */
export async function createSource(
  client: DbClient,
  input: SourceCreateInput,
): Promise<SourceMutationResult> {
  try {
    const result = await client.pool.query<{ id: string }>(
      `insert into sources (code, title, url, source_type, tier, license_note, fetch_config,
                            is_active, created_at, updated_at)
       values ($1, $2, $3, $4::source_type, $5, $6, $7::jsonb, false, now(), now())
       returning id`,
      [
        input.code,
        input.title,
        input.url,
        input.sourceType,
        input.tier,
        input.licenseNote,
        JSON.stringify(input.fetchConfig),
      ],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new Error("Source insert returned no row.");
    }
    const source = await getSource(client, id);
    if (!source) {
      throw new Error("Created source could not be read back.");
    }
    return { ok: true, source };
  } catch (error) {
    if (isPgErrorCode(error, "23505")) {
      return { ok: false, error: "source_exists" };
    }
    throw error;
  }
}

/**
 * Updates editable fields of an ordinary source. Both protected seeds
 * (`manual_owner_observation` and `stalzone_item_database_github`) are rejected
 * by the service. PostgreSQL triggers provide an additional database-level
 * guard for the seed invariants. System fields are rejected during validation
 * before this function is called.
 */
export async function updateSource(
  client: DbClient,
  sourceId: string,
  patch: SourceUpdateInput,
): Promise<SourceMutationResult> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.title !== undefined) {
    params.push(patch.title);
    sets.push(`title = $${params.length}`);
  }
  if (patch.url !== undefined) {
    params.push(patch.url);
    sets.push(`url = $${params.length}`);
  }
  if (patch.sourceType !== undefined) {
    params.push(patch.sourceType);
    sets.push(`source_type = $${params.length}::source_type`);
  }
  if (patch.tier !== undefined) {
    params.push(patch.tier);
    sets.push(`tier = $${params.length}`);
  }
  if (patch.licenseNote !== undefined) {
    params.push(patch.licenseNote);
    sets.push(`license_note = $${params.length}`);
  }
  if (patch.fetchConfig !== undefined) {
    params.push(JSON.stringify(patch.fetchConfig));
    sets.push(`fetch_config = $${params.length}::jsonb`);
  }
  if (patch.isActive !== undefined) {
    params.push(patch.isActive);
    sets.push(`is_active = $${params.length}`);
  }
  sets.push("updated_at = now()");
  params.push(sourceId);
  const idPlaceholder = `$${params.length}`;

  const result = await client.pool.query<{ id: string }>(
    `update sources
        set ${sets.join(", ")}
      where id = ${idPlaceholder}
        and code not in ('manual_owner_observation', 'stalzone_item_database_github')
      returning id`,
    params,
  );
  const updatedId = result.rows[0]?.id;
  if (!updatedId) {
    const existing = await client.pool.query<{ code: string }>(
      "select code from sources where id = $1",
      [sourceId],
    );
    const row = existing.rows[0];
    if (!row) {
      return { ok: false, error: "not_found" };
    }
    return { ok: false, error: "protected_source" };
  }
  const source = await getSource(client, updatedId);
  if (!source) {
    throw new Error("Updated source could not be read back.");
  }
  return { ok: true, source };
}

interface SnapshotRow {
  readonly id: string;
  readonly source_id: string;
  readonly fetched_at: TimestampValue;
  readonly url: string;
  readonly http_status: number;
  readonly content_hash: string;
  readonly normalized_text_sample: string | null;
  readonly normalized_text_length: number | null;
  readonly created_at: TimestampValue;
}

function buildSafePreview(
  sample: string | null,
  fullLength: number | null,
  maxChars: number,
): {
  readonly preview: string | null;
  readonly previewTruncated: boolean;
  readonly normalizedTextLength: number | null;
} {
  if (sample === null || fullLength === null) {
    return { preview: null, previewTruncated: false, normalizedTextLength: null };
  }
  const sanitized = sample
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  const chars = Array.from(sanitized);
  const preview = chars.slice(0, maxChars).join("");
  return {
    preview,
    previewTruncated: fullLength > maxChars,
    normalizedTextLength: fullLength,
  };
}

function mapSnapshotRow(row: SnapshotRow, maxChars: number): SourceSnapshotListItem {
  const preview = buildSafePreview(
    row.normalized_text_sample,
    row.normalized_text_length,
    maxChars,
  );
  return {
    id: row.id,
    sourceId: row.source_id,
    fetchedAt: toIso(row.fetched_at),
    url: row.url,
    httpStatus: row.http_status,
    contentHash: row.content_hash,
    preview: preview.preview,
    previewTruncated: preview.previewTruncated,
    normalizedTextLength: preview.normalizedTextLength,
    createdAt: toIso(row.created_at),
  };
}

const SNAPSHOT_LIST_COLUMNS = `
  id,
  source_id,
  fetched_at,
  url,
  http_status,
  content_hash,
  substring(normalized_text from 1 for ${SNAPSHOT_LIST_PREVIEW_MAX_CHARS + 1}) as normalized_text_sample,
  char_length(normalized_text) as normalized_text_length,
  created_at
`;

/**
 * Paginated read-only history of `source_snapshots` for one source, ordered
 * newest first. `raw_object_key`, `idempotency_key` and `diff_from_previous`
 * are never selected or returned; snapshots stay append-only.
 */
export async function listSourceSnapshots(
  client: DbClient,
  sourceId: string,
  query: SourceSnapshotsQuery,
): Promise<SourceSnapshotsResult> {
  const now = new Date();
  const existsResult = await client.pool.query<{ id: string }>(
    "select id from sources where id = $1",
    [sourceId],
  );
  if (existsResult.rows.length === 0) {
    return { ok: false, error: "not_found" };
  }
  const countResult = await client.pool.query<{ total: number }>(
    "select count(*)::int as total from source_snapshots where source_id = $1",
    [sourceId],
  );
  const total = Number(countResult.rows[0]?.total ?? 0);
  const rowsResult = await client.pool.query<SnapshotRow>(
    `select ${SNAPSHOT_LIST_COLUMNS}
       from source_snapshots
      where source_id = $1
      order by fetched_at desc, id desc
      limit $2 offset $3`,
    [sourceId, query.pageSize, (query.page - 1) * query.pageSize],
  );
  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
  const page: SourceSnapshotsPage = {
    generatedAt: now.toISOString(),
    sourceId,
    query,
    total,
    totalPages,
    items: rowsResult.rows.map((row) => mapSnapshotRow(row, SNAPSHOT_LIST_PREVIEW_MAX_CHARS)),
  };
  return { ok: true, page };
}

/**
 * Returns one snapshot only if it belongs to the requested source. A snapshot
 * of another source yields `null` (404), preventing IDOR.
 */
export async function getSourceSnapshot(
  client: DbClient,
  sourceId: string,
  snapshotId: string,
): Promise<SourceSnapshotListItem | null> {
  const result = await client.pool.query<SnapshotRow>(
    `select
       id,
       source_id,
       fetched_at,
       url,
       http_status,
       content_hash,
       substring(normalized_text from 1 for ${SNAPSHOT_DETAIL_PREVIEW_MAX_CHARS + 1}) as normalized_text_sample,
       char_length(normalized_text) as normalized_text_length,
       created_at
     from source_snapshots
     where id = $2 and source_id = $1`,
    [sourceId, snapshotId],
  );
  const row = result.rows[0];
  return row ? mapSnapshotRow(row, SNAPSHOT_DETAIL_PREVIEW_MAX_CHARS) : null;
}
