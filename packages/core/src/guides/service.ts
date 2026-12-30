import type { DbClient, PgPoolClient } from "@stalcraft/db/client";
import { hashGuideContentSnapshot, serializeGuideSnapshot } from "./snapshot.ts";
import type {
  GuideCreateInput,
  GuideCreatedRecord,
  GuideDraftVersionInput,
  GuideErrorCode,
  GuideMutationResult,
  GuideVersionCreatedRecord,
  GuideVersionHistory,
  GuideSummary,
  GuideVersionSnapshot,
  GuideVersionStatus,
  GuideVersionSummary,
} from "./types.ts";

type Executor = Pick<PgPoolClient, "query">;
type TimestampValue = Date | string;

function toIso(value: TimestampValue | null): string | null {
  return value === null
    ? null
    : value instanceof Date
      ? value.toISOString()
      : new Date(value).toISOString();
}

async function transaction<T>(
  client: DbClient,
  callback: (connection: PgPoolClient) => Promise<T>,
): Promise<T> {
  const connection = await client.pool.connect();
  try {
    await connection.query("begin");
    const result = await callback(connection);
    await connection.query("commit");
    return result;
  } catch (error) {
    await connection.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

interface PgErrorInfo {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
}

function pgErrorInfo(error: unknown): PgErrorInfo | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as Record<string, unknown>;
  return {
    code: typeof record.code === "string" ? record.code : undefined,
    constraint: typeof record.constraint === "string" ? record.constraint : undefined,
  };
}

function mapPgError(error: unknown): GuideErrorCode | null {
  const info = pgErrorInfo(error);
  if (!info) return null;
  if (
    info.code === "23505" &&
    (info.constraint === "guides_slug_unique" || info.constraint === "guides_slug_key")
  ) {
    return "slug_conflict";
  }
  if (info.code === "23503" && info.constraint?.includes("source")) return "source_not_found";
  if (info.code === "23514" && info.constraint === "guide_version_snapshot_items_match_trg") {
    return "snapshot_reference_mismatch";
  }
  if (info.code === "23503" || info.code === "23514" || info.code === "23502") {
    return "invalid_reference";
  }
  return null;
}

function snapshotMatchesPinnedItems(
  snapshot: Readonly<Record<string, unknown>>,
  items: GuideDraftVersionInput["items"],
): boolean {
  const snapshotItems = snapshot.items;
  if (!Array.isArray(snapshotItems) || snapshotItems.length !== items.length) return false;

  return items.every((item, index) => {
    const snapshotItem = snapshotItems[index];
    if (snapshotItem === null || typeof snapshotItem !== "object" || Array.isArray(snapshotItem)) {
      return false;
    }
    const record = snapshotItem as Record<string, unknown>;
    if (record.itemType !== item.itemType || record.position !== index) return false;
    if (item.itemType === "note") {
      return record.note === item.note && !("revisionId" in record);
    }
    const expectedRevisionId =
      item.questRevisionId ??
      item.questStepRevisionId ??
      item.dialogueOptionRevisionId ??
      item.mapMarkerRevisionId ??
      item.collectibleRevisionId ??
      item.rewardCampaignRevisionId;
    return (
      typeof expectedRevisionId === "string" &&
      record.revisionId === expectedRevisionId &&
      !("note" in record)
    );
  });
}

async function sourceExists(connection: Executor, sourceId: string): Promise<boolean> {
  const result = await connection.query<{ id: string }>(
    "select id from sources where id = $1 and is_active = true",
    [sourceId],
  );
  return result.rows.length > 0;
}

async function lockGuide(connection: Executor, guideId: string): Promise<boolean> {
  await connection.query(
    "select pg_advisory_xact_lock(hashtext('stalcraft.guide.versions'), hashtext($1::text))",
    [guideId],
  );
  const result = await connection.query<{ id: string }>(
    "select id from guides where id = $1 and archived_at is null for update",
    [guideId],
  );
  return result.rows.length > 0;
}

export async function createGuide(
  client: DbClient,
  input: GuideCreateInput,
): Promise<GuideMutationResult<GuideCreatedRecord>> {
  try {
    const result = await client.pool.query<{ id: string }>(
      `insert into guides
         (slug, title, guide_type, faction_id, side_scope, created_at, updated_at)
       values ($1, $2, $3::guide_type, $4, $5::side_scope, now(), now())
       returning id`,
      [input.slug, input.title, input.guideType, input.factionId, input.sideScope],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Guide insert returned no row.");
    return {
      ok: true,
      value: { id: row.id, slug: input.slug, title: input.title },
    };
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

/**
 * Creates a draft version atomically with its immutable exact-revision item
 * references. The complete JSON snapshot is the read model; item rows are
 * provenance and must never be used to reconstruct an already-created guide.
 */
export async function createGuideDraftVersion(
  client: DbClient,
  guideId: string,
  input: GuideDraftVersionInput,
  createdBy: string | null = null,
): Promise<GuideMutationResult<GuideVersionCreatedRecord>> {
  let serializedSnapshot: string;
  let contentHash: string;
  try {
    serializedSnapshot = serializeGuideSnapshot(input.contentSnapshot);
    contentHash = hashGuideContentSnapshot(input.contentSnapshot);
  } catch {
    return { ok: false, error: "invalid_snapshot" };
  }
  if (input.contentHash !== undefined && input.contentHash !== contentHash) {
    return { ok: false, error: "content_hash_mismatch" };
  }
  if (!snapshotMatchesPinnedItems(input.contentSnapshot, input.items)) {
    return { ok: false, error: "snapshot_reference_mismatch" };
  }

  try {
    return await transaction(client, async (connection) => {
      if (!(await lockGuide(connection, guideId))) {
        return { ok: false, error: "guide_not_found" };
      }
      if (!(await sourceExists(connection, input.sourceId))) {
        return { ok: false, error: "source_not_found" };
      }
      const next = await connection.query<{ version_no: number }>(
        "select coalesce(max(version_no), 0)::int + 1 as version_no from guide_versions where guide_id = $1",
        [guideId],
      );
      const versionNo = Number(next.rows[0]?.version_no ?? 1);
      const inserted = await connection.query<{ id: string }>(
        `insert into guide_versions
           (guide_id, version_no, game_version_id, status, change_summary,
            content_snapshot, content_hash, created_at, source_id, change_event_id, created_by)
         values ($1, $2, $3, 'draft', $4, $5::jsonb, $6, now(), $7, $8, $9)
         returning id`,
        [
          guideId,
          versionNo,
          input.gameVersionId,
          input.changeSummary,
          serializedSnapshot,
          contentHash,
          input.sourceId,
          input.changeEventId,
          createdBy,
        ],
      );
      const versionId = inserted.rows[0]?.id;
      if (!versionId) throw new Error("Guide version insert returned no row.");

      for (const [position, item] of input.items.entries()) {
        await connection.query(
          `insert into guide_version_items
             (guide_version_id, position, item_type, quest_revision_id, quest_step_revision_id,
              dialogue_option_revision_id, map_marker_revision_id, collectible_revision_id,
              reward_campaign_revision_id, note)
           values ($1, $2, $3::guide_item_type, $4, $5, $6, $7, $8, $9, $10)`,
          [
            versionId,
            position,
            item.itemType,
            item.questRevisionId,
            item.questStepRevisionId,
            item.dialogueOptionRevisionId,
            item.mapMarkerRevisionId,
            item.collectibleRevisionId,
            item.rewardCampaignRevisionId,
            item.note,
          ],
        );
      }
      return {
        ok: true,
        value: {
          id: versionId,
          guideId,
          versionNo,
          status: "draft",
          contentHash,
          itemCount: input.items.length,
        },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

interface LockedVersionRow {
  readonly id: string;
  readonly guide_id: string;
  readonly version_no: number;
  readonly status: GuideVersionStatus;
  readonly content_snapshot: unknown;
  readonly content_hash: string;
}

async function lockVersion(
  connection: Executor,
  guideId: string,
  versionId: string,
): Promise<LockedVersionRow | null> {
  const result = await connection.query<LockedVersionRow>(
    `select id, guide_id, version_no, status::text as status, content_snapshot, content_hash
       from guide_versions
      where guide_id = $1 and id = $2
      for update`,
    [guideId, versionId],
  );
  return result.rows[0] ?? null;
}

function hashIsValid(row: LockedVersionRow): boolean {
  try {
    return hashGuideContentSnapshot(row.content_snapshot) === row.content_hash;
  } catch {
    return false;
  }
}

export async function submitGuideVersionForReview(
  client: DbClient,
  guideId: string,
  versionId: string,
): Promise<GuideMutationResult<{ id: string; status: "in_review" }>> {
  try {
    return await transaction(client, async (connection) => {
      if (!(await lockGuide(connection, guideId))) return { ok: false, error: "guide_not_found" };
      const version = await lockVersion(connection, guideId, versionId);
      if (!version) return { ok: false, error: "version_not_found" };
      if (version.status !== "draft") return { ok: false, error: "version_state_conflict" };
      if (!hashIsValid(version)) return { ok: false, error: "content_hash_mismatch" };
      await connection.query("update guide_versions set status = 'in_review' where id = $1", [
        versionId,
      ]);
      return { ok: true, value: { id: versionId, status: "in_review" } };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

export async function publishGuideVersion(
  client: DbClient,
  guideId: string,
  versionId: string,
  publishedBy: string | null,
): Promise<GuideMutationResult<{ id: string; versionNo: number; status: "published" }>> {
  try {
    return await transaction(client, async (connection) => {
      if (!(await lockGuide(connection, guideId))) return { ok: false, error: "guide_not_found" };
      const version = await lockVersion(connection, guideId, versionId);
      if (!version) return { ok: false, error: "version_not_found" };
      if (version.status !== "in_review") return { ok: false, error: "version_state_conflict" };
      if (!hashIsValid(version)) return { ok: false, error: "content_hash_mismatch" };

      // Older versions remain addressable from the version selector, but only
      // one version is labelled published/current for a guide at a time.
      await connection.query(
        "update guide_versions set status = 'outdated' where guide_id = $1 and status in ('published', 'needs_review')",
        [guideId],
      );
      const published = await connection.query(
        `update guide_versions
            set status = 'published', published_at = now(), published_by = $3
          where guide_id = $1 and id = $2 and status = 'in_review'`,
        [guideId, versionId, publishedBy],
      );
      if (published.rowCount !== 1) return { ok: false, error: "version_state_conflict" };
      return {
        ok: true,
        value: { id: versionId, versionNo: version.version_no, status: "published" },
      };
    });
  } catch (error) {
    return { ok: false, error: mapPgError(error) ?? "invalid_reference" };
  }
}

interface VersionSummaryRow {
  readonly id: string;
  readonly version_no: number;
  readonly status: GuideVersionStatus;
  readonly game_version_id: string | null;
  readonly change_summary: string | null;
  readonly content_hash: string;
  readonly published_at: TimestampValue | null;
  readonly created_at: TimestampValue;
}

function mapVersionSummary(row: VersionSummaryRow): GuideVersionSummary {
  return {
    id: row.id,
    versionNo: Number(row.version_no),
    status: row.status,
    gameVersionId: row.game_version_id,
    changeSummary: row.change_summary,
    contentHash: row.content_hash,
    publishedAt: toIso(row.published_at),
    createdAt: toIso(row.created_at)!,
  };
}

export async function listGuides(client: DbClient, search = ""): Promise<readonly GuideSummary[]> {
  const normalizedSearch = search.trim().slice(0, 100);
  const result = await client.pool.query<{
    id: string;
    slug: string;
    title: string;
    guide_type: string;
    side_scope: string;
    latest_version_no: number | null;
    latest_published_at: TimestampValue | null;
    latest_version_status: "published" | "needs_review" | null;
    version_count: number;
  }>(
    `select g.id, g.slug, g.title, g.guide_type::text as guide_type,
            g.side_scope::text as side_scope,
            latest.version_no as latest_version_no,
            latest.published_at as latest_published_at,
            latest.status as latest_version_status,
            count(all_versions.id) filter (where all_versions.status in ('published', 'needs_review', 'outdated'))::int as version_count
       from guides g
       left join guide_versions all_versions on all_versions.guide_id = g.id
       left join lateral (
         select version_no, published_at, status::text as status, content_snapshot
           from guide_versions
          where guide_id = g.id and status in ('published', 'needs_review')
          order by published_at desc nulls last, version_no desc
          limit 1
       ) latest on true
      where g.archived_at is null
        and (
          $1 = ''
          or position(lower($1) in lower(g.title)) > 0
          or position(lower($1) in lower(g.slug)) > 0
          or position(lower($1) in lower(coalesce(latest.content_snapshot::text, ''))) > 0
        )
      group by g.id, latest.version_no, latest.published_at, latest.status
      order by g.title, g.slug`,
    [normalizedSearch],
  );
  return result.rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: row.title,
    guideType: row.guide_type as GuideSummary["guideType"],
    sideScope: row.side_scope as GuideSummary["sideScope"],
    latestPublishedVersionNo: row.latest_version_no === null ? null : Number(row.latest_version_no),
    latestPublishedAt: toIso(row.latest_published_at),
    latestVersionStatus: row.latest_version_status,
    versionCount: Number(row.version_count),
  }));
}

export async function listGuideVersions(
  client: DbClient,
  guideSlug: string,
): Promise<GuideVersionHistory | null> {
  const guideResult = await client.pool.query<{
    id: string;
    slug: string;
    title: string;
  }>("select id, slug, title from guides where slug = $1 and archived_at is null", [guideSlug]);
  const guide = guideResult.rows[0];
  if (!guide) return null;
  const versions = await client.pool.query<VersionSummaryRow>(
    `select id, version_no, status::text as status, game_version_id,
            change_summary, content_hash, published_at, created_at
       from guide_versions
      where guide_id = $1
      order by version_no desc`,
    [guide.id],
  );
  return {
    guideId: guide.id,
    slug: guide.slug,
    title: guide.title,
    versions: versions.rows.map(mapVersionSummary),
  };
}

export async function getGuideVersionSnapshot(
  client: DbClient,
  guideSlug: string,
  versionNo?: number,
  includeUnpublished = false,
): Promise<GuideVersionSnapshot | null> {
  const params: unknown[] = [guideSlug];
  let versionFilter = "gv.status in ('published', 'needs_review')";
  if (versionNo !== undefined) {
    params.push(versionNo);
    versionFilter = "gv.version_no = $2";
    if (!includeUnpublished) {
      versionFilter += " and gv.status in ('published', 'needs_review', 'outdated')";
    }
  } else if (includeUnpublished) {
    // Drafts and in-review versions must never become the displayed guide.
    // A published snapshot remains readable with a freshness warning after
    // dependency changes transition it to needs_review.
    versionFilter = "gv.status in ('published', 'needs_review')";
  }
  const result = await client.pool.query<{
    guide_id: string;
    slug: string;
    title: string;
    guide_type: string;
    side_scope: string;
    id: string;
    version_no: number;
    status: GuideVersionStatus;
    game_version_id: string | null;
    change_summary: string | null;
    content_snapshot: unknown;
    content_hash: string;
    source_id: string;
    published_at: TimestampValue | null;
    created_at: TimestampValue;
  }>(
    `select g.id as guide_id, g.slug, g.title, g.guide_type::text as guide_type,
            g.side_scope::text as side_scope, gv.id, gv.version_no,
            gv.status::text as status, gv.game_version_id, gv.change_summary,
            gv.content_snapshot, gv.content_hash, gv.source_id, gv.published_at, gv.created_at
       from guides g
       join guide_versions gv on gv.guide_id = g.id
      where g.slug = $1 and g.archived_at is null and ${versionFilter}
      order by case when gv.status = 'published' then 0 else 1 end,
               gv.published_at desc nulls last, gv.version_no desc
      limit 1`,
    params,
  );
  const row = result.rows[0];
  if (!row) return null;
  let contentSnapshot: Readonly<Record<string, unknown>>;
  try {
    // The only content source for rendering is this stored JSON value. This
    // query intentionally does not join guide_version_items or live revisions.
    const normalized = serializeGuideSnapshot(row.content_snapshot);
    if (hashGuideContentSnapshot(row.content_snapshot) !== row.content_hash) return null;
    contentSnapshot = JSON.parse(normalized) as Readonly<Record<string, unknown>>;
  } catch {
    return null;
  }
  return {
    guide: {
      id: row.guide_id,
      slug: row.slug,
      title: row.title,
      guideType: row.guide_type as GuideVersionSnapshot["guide"]["guideType"],
      sideScope: row.side_scope as GuideVersionSnapshot["guide"]["sideScope"],
    },
    version: {
      ...mapVersionSummary(row),
      sourceId: row.source_id,
      contentSnapshot,
    },
  };
}

export async function verifyGuideVersionHash(
  client: DbClient,
  guideId: string,
  versionId: string,
): Promise<boolean> {
  const result = await client.pool.query<{ content_snapshot: unknown; content_hash: string }>(
    "select content_snapshot, content_hash from guide_versions where guide_id = $1 and id = $2",
    [guideId, versionId],
  );
  const row = result.rows[0];
  if (!row) return false;
  try {
    return hashGuideContentSnapshot(row.content_snapshot) === row.content_hash;
  } catch {
    return false;
  }
}
