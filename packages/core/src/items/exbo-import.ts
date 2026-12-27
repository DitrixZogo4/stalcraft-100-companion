import {
  createAdapterRuntime,
  DEFAULT_SOURCE_HTTP_SETTINGS,
  httpGet,
  httpGetStream,
  parseFetchConfig,
  resolveHttpSettings,
} from "@stalcraft/sources";
import type { DbClient } from "@stalcraft/db/client";
import { EXBO_ITEM_DATABASE_SOURCE_CODE } from "../sources/types.ts";
import { Readable } from "node:stream";
import {
  EXBO_ARCHIVE_MAX_COMPRESSED_BYTES,
  scanExboItemTarGz,
  type ExboItemArchiveIssue,
  type ExboItemArchiveSample,
  type ExboItemArchiveScanResult,
} from "./exbo-archive.ts";

export const EXBO_ITEM_SOURCE_CODE = EXBO_ITEM_DATABASE_SOURCE_CODE;
export const EXBO_ITEM_COMMIT_API_URL =
  "https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main";
export const EXBO_ITEM_ARCHIVE_URL_PREFIX =
  "https://codeload.github.com/EXBO-Studio/stalzone-database/tar.gz/";
export const EXBO_ITEM_COMMIT_METADATA_MAX_BYTES = 1024 * 1024;
export const EXBO_ITEM_ARCHIVE_TIMEOUT_MS = 15 * 60 * 1000;
export const EXBO_ITEM_RATE_LIMIT_PER_MINUTE = 1;
export const EXBO_ITEM_MAX_REDIRECTS = 2;
export const EXBO_ITEM_METADATA_TIMEOUT_MS = 15_000;

export interface ExboItemSourceRecord {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly url: string;
  readonly source_type: string;
  readonly tier: number;
  readonly fetch_config: unknown;
  readonly is_active: boolean;
}

export interface ExboItemCommitResponse {
  readonly finalUrl: string;
  readonly status: number;
  readonly body: Buffer;
}

export interface ExboItemArchiveResponse {
  readonly finalUrl: string;
  readonly status: number;
  readonly body: Readable;
}

export interface ExboItemImportTransport {
  fetchCommitMetadata(
    url: string,
    options: {
      readonly timeoutMs: number;
      readonly maxResponseBytes: number;
      readonly rateLimitPerMinute: number;
    },
  ): Promise<ExboItemCommitResponse>;
  fetchArchive(
    url: string,
    options: {
      readonly timeoutMs: number;
      readonly maxResponseBytes: number;
      readonly rateLimitPerMinute: number;
      readonly maxRedirects: number;
    },
  ): Promise<ExboItemArchiveResponse>;
}

export interface ExboItemImportPreview {
  readonly sourceId: string;
  readonly sourceCode: string;
  readonly sourceTitle: string;
  readonly generatedAt: string;
  readonly upstreamCommitSha: string;
  readonly upstreamCommittedAt: string | null;
  readonly archiveUrl: string;
  readonly archiveSha256: string;
  readonly compressedBytes: number;
  readonly expandedBytes: number;
  readonly entriesScanned: number;
  readonly itemFiles: number;
  readonly itemsParsed: number;
  readonly variantFilesSkipped: number;
  readonly invalidFiles: number;
  readonly itemBytes: number;
  readonly iconFiles: number;
  readonly iconsParsed: number;
  readonly invalidIcons: number;
  readonly iconBytes: number;
  readonly canApply: boolean;
  readonly samples: readonly ExboItemArchiveSample[];
  readonly issues: readonly ExboItemArchiveIssue[];
}

export type ExboItemImportErrorCode =
  | "source_not_found"
  | "source_not_inactive"
  | "source_not_official"
  | "source_url_mismatch"
  | "source_config_invalid"
  | "upstream_metadata_invalid"
  | "upstream_host_mismatch"
  | "archive_host_mismatch"
  | "archive_status_invalid"
  | "preview_not_applicable"
  | "archive_changed"
  | "duplicate_item_slug"
  | "icon_storage_unavailable"
  | "item_source_conflict"
  | "archived_item";

export class ExboItemImportError extends Error {
  readonly code: ExboItemImportErrorCode;

  constructor(code: ExboItemImportErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ExboItemImportError";
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseCommitMetadata(body: Buffer): {
  readonly sha: string;
  readonly committedAt: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8")) as unknown;
  } catch (error) {
    throw new ExboItemImportError(
      "upstream_metadata_invalid",
      "GitHub returned invalid commit metadata JSON.",
      error,
    );
  }
  if (
    !isPlainObject(parsed) ||
    typeof parsed.sha !== "string" ||
    !/^[a-f0-9]{40}$/i.test(parsed.sha)
  ) {
    throw new ExboItemImportError(
      "upstream_metadata_invalid",
      "GitHub commit metadata did not contain a valid 40-character commit SHA.",
    );
  }
  const commit = isPlainObject(parsed.commit) ? parsed.commit : null;
  const author = commit && isPlainObject(commit.author) ? commit.author : null;
  const rawDate = asString(author?.date);
  const committedAt =
    rawDate !== null && Number.isFinite(Date.parse(rawDate))
      ? new Date(rawDate).toISOString()
      : null;
  return { sha: parsed.sha.toLowerCase(), committedAt };
}

function assertTrustedFinalUrl(
  rawUrl: string,
  expectedHostname: string,
  expectedPath: string,
): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    throw new ExboItemImportError(
      expectedHostname === "api.github.com" ? "upstream_host_mismatch" : "archive_host_mismatch",
      "The upstream fetch returned an invalid final URL.",
      error,
    );
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== expectedHostname ||
    (parsed.port !== "" && parsed.port !== "443") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== expectedPath ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new ExboItemImportError(
      expectedHostname === "api.github.com" ? "upstream_host_mismatch" : "archive_host_mismatch",
      "The upstream fetch redirected outside the fixed EXBO GitHub endpoint.",
    );
  }
}

function assertTrustedArchiveResponse(response: ExboItemArchiveResponse, commitSha: string): void {
  try {
    assertTrustedFinalUrl(
      response.finalUrl,
      "codeload.github.com",
      `/EXBO-Studio/stalzone-database/tar.gz/${commitSha}`,
    );
  } catch (error) {
    response.body.destroy();
    throw error;
  }
}

function validateSource(source: ExboItemSourceRecord): ReturnType<typeof parseFetchConfig> {
  if (source.code !== EXBO_ITEM_SOURCE_CODE) {
    throw new ExboItemImportError(
      "source_not_found",
      "The EXBO item source registry entry is missing.",
    );
  }
  if (source.is_active) {
    throw new ExboItemImportError(
      "source_not_inactive",
      "The EXBO item source must remain inactive until its importer has been separately approved.",
    );
  }
  if (source.source_type !== "official_site" || source.tier !== 0) {
    throw new ExboItemImportError(
      "source_not_official",
      "The EXBO item source registry metadata does not match the reviewed S0 source.",
    );
  }
  if (source.url !== EXBO_ITEM_COMMIT_API_URL) {
    throw new ExboItemImportError(
      "source_url_mismatch",
      "The EXBO item source URL differs from the fixed GitHub commit metadata endpoint.",
    );
  }
  let config: ReturnType<typeof parseFetchConfig>;
  try {
    config = parseFetchConfig(source.fetch_config);
  } catch (error) {
    throw new ExboItemImportError(
      "source_config_invalid",
      "The EXBO item source fetch configuration is invalid.",
      error,
    );
  }
  if (config.manual || (config.adapter !== undefined && config.adapter !== "http")) {
    throw new ExboItemImportError(
      "source_config_invalid",
      "The EXBO item source must use the HTTP adapter and cannot be a manual source.",
    );
  }
  if (
    config.timeoutMs !== EXBO_ITEM_METADATA_TIMEOUT_MS ||
    config.maxResponseBytes !== EXBO_ITEM_COMMIT_METADATA_MAX_BYTES ||
    config.maxRedirects !== EXBO_ITEM_MAX_REDIRECTS ||
    config.rateLimitPerMinute !== EXBO_ITEM_RATE_LIMIT_PER_MINUTE ||
    Object.keys(config.headers).length !== 0
  ) {
    throw new ExboItemImportError(
      "source_config_invalid",
      "The EXBO source must retain its reviewed 1-request/minute, two-redirect, bounded metadata policy.",
    );
  }
  return config;
}

let sharedDefaultTransport: ExboItemImportTransport | null = null;

/**
 * Reuse one runtime for the whole worker process. createAdapterRuntime owns an
 * in-memory per-host sliding-window rate limiter, so constructing it per job
 * would reset the reviewed EXBO rate policy on every preview/apply request.
 */
function createDefaultTransport(
  config: ReturnType<typeof parseFetchConfig>,
): ExboItemImportTransport {
  if (sharedDefaultTransport) {
    return sharedDefaultTransport;
  }
  const resolved = resolveHttpSettings(config);
  const runtime = createAdapterRuntime({
    http: {
      ...resolved,
      timeoutMs: EXBO_ITEM_ARCHIVE_TIMEOUT_MS,
      maxResponseBytes: EXBO_ARCHIVE_MAX_COMPRESSED_BYTES,
      allowPrivateNetwork: false,
      userAgent: DEFAULT_SOURCE_HTTP_SETTINGS.userAgent,
    },
  });
  const maxRedirects = EXBO_ITEM_MAX_REDIRECTS;
  const transport: ExboItemImportTransport = {
    async fetchCommitMetadata(url, options) {
      const result = await httpGet({
        url,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
        },
        timeoutMs: options.timeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        maxRedirects,
        rateLimitPerMinute: EXBO_ITEM_RATE_LIMIT_PER_MINUTE,
        userAgent: DEFAULT_SOURCE_HTTP_SETTINGS.userAgent,
        runtime,
      });
      return { finalUrl: result.finalUrl, status: result.status, body: result.body };
    },
    async fetchArchive(url, options) {
      const result = await httpGetStream({
        url,
        headers: { accept: "application/gzip, application/x-gzip, */*" },
        timeoutMs: options.timeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        maxRedirects,
        rateLimitPerMinute: EXBO_ITEM_RATE_LIMIT_PER_MINUTE,
        userAgent: DEFAULT_SOURCE_HTTP_SETTINGS.userAgent,
        runtime,
      });
      return {
        finalUrl: result.finalUrl,
        status: result.status,
        body: result.body as Readable,
      };
    },
  };
  sharedDefaultTransport = transport;
  return transport;
}

/**
 * Builds a non-persistent import preview from the pinned EXBO item dataset.
 * It only reads the registered, inactive source, requests GitHub commit
 * metadata, downloads the archive for that exact SHA, and scans it in a
 * bounded stream. It never writes snapshots, claims, item records or jobs.
 */
export interface ExboItemIconStorage {
  putObject(key: string, body: Buffer, contentType?: string | null): Promise<void>;
}

export interface ExboItemApplyResult {
  readonly itemsCreated: number;
  readonly revisionsCreated: number;
  readonly itemsUnchanged: number;
  readonly iconsStored: number;
  readonly upstreamCommitSha: string;
  readonly archiveSha256: string;
}

interface ExboItemApplyInput {
  readonly slug: string;
  readonly realm: "global" | "ru";
  readonly id: string;
  readonly category: string;
  readonly name: string;
  readonly itemType: string;
  readonly iconPathCandidate: string;
  readonly sourcePath: string;
  readonly rawPayload: Readonly<Record<string, unknown>>;
}

/**
 * Applies only the exact archive previously approved by preview. The archive
 * is re-downloaded by immutable commit SHA, re-hashed, and fully scanned before
 * the first database write. Icon objects are content-addressed and uploaded
 * before the single PostgreSQL transaction, so a failed import can leave only
 * harmless unreferenced blobs, never partial item revisions.
 */
export async function applyExboItemDatabase(
  client: DbClient,
  preview: ExboItemImportPreview,
  storage: ExboItemIconStorage,
  transport?: ExboItemImportTransport,
): Promise<ExboItemApplyResult> {
  if (
    !preview.canApply ||
    preview.invalidFiles !== 0 ||
    preview.invalidIcons !== 0 ||
    !/^[a-f0-9]{40}$/.test(preview.upstreamCommitSha) ||
    !/^[a-f0-9]{64}$/.test(preview.archiveSha256)
  ) {
    throw new ExboItemImportError(
      "preview_not_applicable",
      "The saved preview is not eligible for application.",
    );
  }

  const sourceResult = await client.pool.query<ExboItemSourceRecord>(
    `select id, code, title, url, source_type, tier, fetch_config, is_active
       from sources
      where id = $1`,
    [preview.sourceId],
  );
  const source = sourceResult.rows[0];
  if (!source) {
    throw new ExboItemImportError(
      "source_not_found",
      "The EXBO item source registry entry is missing.",
    );
  }
  validateSource(source);

  const expectedArchiveUrl = `${EXBO_ITEM_ARCHIVE_URL_PREFIX}${preview.upstreamCommitSha}`;
  if (
    source.id !== preview.sourceId ||
    source.code !== preview.sourceCode ||
    preview.sourceCode !== EXBO_ITEM_SOURCE_CODE ||
    preview.archiveUrl !== expectedArchiveUrl
  ) {
    throw new ExboItemImportError(
      "preview_not_applicable",
      "The saved preview does not match the currently registered EXBO source.",
    );
  }

  const config = validateSource(source);
  const fetcher = transport ?? createDefaultTransport(config);
  const archiveResponse = await fetcher.fetchArchive(expectedArchiveUrl, {
    timeoutMs: EXBO_ITEM_ARCHIVE_TIMEOUT_MS,
    maxResponseBytes: EXBO_ARCHIVE_MAX_COMPRESSED_BYTES,
    rateLimitPerMinute: EXBO_ITEM_RATE_LIMIT_PER_MINUTE,
    maxRedirects: EXBO_ITEM_MAX_REDIRECTS,
  });
  assertTrustedArchiveResponse(archiveResponse, preview.upstreamCommitSha);
  if (archiveResponse.status !== 200) {
    archiveResponse.body.destroy();
    throw new ExboItemImportError(
      "archive_status_invalid",
      "GitHub did not return the pinned repository archive.",
    );
  }

  const items: ExboItemApplyInput[] = [];
  const seenSlugs = new Set<string>();
  const icons = new Map<string, import("./exbo-icon.ts").ExboItemIconRecord>();
  const scan = await scanExboItemTarGz(archiveResponse.body, {
    sampleLimit: 0,
    onItem(item) {
      if (seenSlugs.has(item.slug)) {
        throw new ExboItemImportError(
          "duplicate_item_slug",
          "The pinned archive contains multiple item files with the same realm and ID.",
        );
      }
      seenSlugs.add(item.slug);
      items.push({
        slug: item.slug,
        realm: item.realm,
        id: item.id,
        category: item.category,
        name: item.name,
        itemType: item.itemType,
        iconPathCandidate: item.iconPathCandidate,
        sourcePath: item.sourcePath,
        rawPayload: item.rawPayload,
      });
    },
    onIcon(icon) {
      icons.set(icon.sourcePath, icon);
    },
  });

  if (
    scan.archiveSha256 !== preview.archiveSha256 ||
    scan.itemsParsed !== preview.itemsParsed ||
    scan.invalidFiles !== preview.invalidFiles ||
    scan.invalidIcons !== preview.invalidIcons ||
    scan.iconsParsed !== preview.iconsParsed ||
    scan.itemFiles !== preview.itemFiles
  ) {
    throw new ExboItemImportError(
      "archive_changed",
      "The pinned EXBO archive no longer matches the saved preview. Run preview again before applying.",
    );
  }
  if (items.length === 0 || items.length !== preview.itemsParsed) {
    throw new ExboItemImportError(
      "preview_not_applicable",
      "The pinned archive does not contain the expected validated item records.",
    );
  }

  const iconKeys = new Map<string, string>();
  const uploaded = new Set<string>();
  for (const item of items) {
    const icon = icons.get(item.iconPathCandidate);
    if (!icon) {
      continue;
    }
    const key = `items/exbo/icons/${icon.sha256}.png`;
    if (!uploaded.has(key)) {
      await storage.putObject(key, icon.bytes, "image/png");
      uploaded.add(key);
    }
    iconKeys.set(item.slug, key);
  }

  const connection = await client.pool.connect();
  let itemsCreated = 0;
  let revisionsCreated = 0;
  let itemsUnchanged = 0;
  try {
    await connection.query("begin");
    for (const item of items) {
      const insertedItem = await connection.query(
        `insert into items (slug, created_at)
         values ($1, now())
         on conflict (slug) do nothing
         returning id`,
        [item.slug],
      );
      if (insertedItem.rowCount === 1) {
        itemsCreated += 1;
      }
      // Resolve the stable item identity without taking a row lock first.
      // All revision writers share the same per-item advisory lock; acquire it
      // before locking item/revision rows to preserve one global lock order.
      let itemId = insertedItem.rows[0]?.id as string | undefined;
      if (!itemId) {
        const identityResult = await connection.query<{ id: string }>(
          `select id from items where slug = $1`,
          [item.slug],
        );
        itemId = identityResult.rows[0]?.id;
      }
      if (!itemId) {
        throw new Error("An imported item identity could not be resolved.");
      }
      await connection.query(
        `select pg_advisory_xact_lock(hashtext('stalcraft.revision'), hashtext($1::text))`,
        [`item:${itemId}`],
      );

      const itemResult = await connection.query<{
        id: string;
        archived_at: Date | string | null;
      }>(`select id, archived_at from items where id = $1 for update`, [itemId]);
      const itemRow = itemResult.rows[0];
      if (!itemRow) {
        throw new Error("An imported item identity could not be locked.");
      }
      if (itemRow.archived_at !== null) {
        throw new ExboItemImportError(
          "archived_item",
          "The EXBO importer will not automatically restore an archived catalogue item.",
        );
      }

      const iconObjectKey = iconKeys.get(item.slug) ?? null;
      const currentResult = await connection.query<{
        id: string;
        revision_no: number;
        source_id: string;
        name: string;
        item_type: string | null;
        icon_object_key: string | null;
        description: string | null;
        external_id: string | null;
        realm: string | null;
        category: string | null;
        source_path: string | null;
        source_payload_matches: boolean;
      }>(
        `select id, revision_no, source_id, name, item_type, icon_object_key, description,
                external_id, realm, category, source_path,
                source_payload IS NOT DISTINCT FROM $2::jsonb AS source_payload_matches
           from item_revisions
          where item_id = $1 and is_current = true
          for update`,
        [itemRow.id, JSON.stringify(item.rawPayload)],
      );
      const current = currentResult.rows[0];
      if (current && current.source_id !== source.id) {
        throw new ExboItemImportError(
          "item_source_conflict",
          "The EXBO importer will not overwrite a catalogue item owned by another source.",
        );
      }

      // Check the complete immutable revision history, not only the current
      // revision. An EXBO-owned current revision must not hide older revisions
      // that were created by a different source.
      const historyResult = await connection.query<{
        max_revision_no: number | null;
        has_foreign_source: boolean | null;
      }>(
        `select max(revision_no)::int as max_revision_no,
                bool_or(source_id <> $2) as has_foreign_source
           from item_revisions
          where item_id = $1`,
        [itemRow.id, source.id],
      );
      if (historyResult.rows[0]?.has_foreign_source === true) {
        throw new ExboItemImportError(
          "item_source_conflict",
          "The EXBO importer will not alter a catalogue identity with revisions owned by another source.",
        );
      }

      if (
        current &&
        current.name === item.name &&
        current.item_type === item.itemType &&
        current.icon_object_key === iconObjectKey &&
        current.description === null &&
        current.external_id === item.id &&
        current.realm === item.realm &&
        current.category === item.category &&
        current.source_path === item.sourcePath &&
        current.source_payload_matches === true
      ) {
        itemsUnchanged += 1;
        continue;
      }

      let nextRevisionNo: number;
      if (current) {
        nextRevisionNo = Number(current.revision_no) + 1;
        // The database trigger permits only the is_current flag to change.
        await connection.query(`update item_revisions set is_current = false where id = $1`, [
          current.id,
        ]);
      } else {
        nextRevisionNo = Number(historyResult.rows[0]?.max_revision_no ?? 0) + 1;
      }

      await connection.query(
        `insert into item_revisions
           (item_id, revision_no, confidence, source_id, change_summary,
            is_current, created_at, name, item_type, icon_object_key, description,
            external_id, realm, category, source_path, upstream_commit_sha, source_payload)
         values ($1, $2, 'unconfirmed', $3, $4, true, now(), $5, $6, $7, null,
                 $8, $9, $10, $11, $12, $13::jsonb)`,
        [
          itemRow.id,
          nextRevisionNo,
          source.id,
          `EXBO ${preview.upstreamCommitSha.slice(0, 12)} · ${item.sourcePath}`,
          item.name,
          item.itemType,
          iconObjectKey,
          item.id,
          item.realm,
          item.category,
          item.sourcePath,
          preview.upstreamCommitSha,
          JSON.stringify(item.rawPayload),
        ],
      );
      revisionsCreated += 1;
    }
    await connection.query("commit");
  } catch (error) {
    try {
      await connection.query("rollback");
    } catch {
      // Preserve the original transaction failure.
    }
    throw error;
  } finally {
    connection.release();
  }

  return {
    itemsCreated,
    revisionsCreated,
    itemsUnchanged,
    iconsStored: uploaded.size,
    upstreamCommitSha: preview.upstreamCommitSha,
    archiveSha256: scan.archiveSha256,
  };
}

export async function previewExboItemSource(
  source: ExboItemSourceRecord,
  transport?: ExboItemImportTransport,
  options: { readonly sampleLimit?: number } = {},
): Promise<ExboItemImportPreview> {
  const config = validateSource(source);
  const fetcher = transport ?? createDefaultTransport(config);
  const commitResponse = await fetcher.fetchCommitMetadata(source.url, {
    timeoutMs: EXBO_ITEM_METADATA_TIMEOUT_MS,
    maxResponseBytes: EXBO_ITEM_COMMIT_METADATA_MAX_BYTES,
    rateLimitPerMinute: EXBO_ITEM_RATE_LIMIT_PER_MINUTE,
  });
  assertTrustedFinalUrl(
    commitResponse.finalUrl,
    "api.github.com",
    "/repos/EXBO-Studio/stalzone-database/commits/main",
  );
  if (commitResponse.status !== 200) {
    throw new ExboItemImportError(
      "upstream_metadata_invalid",
      "GitHub did not return a valid commit metadata response.",
    );
  }
  const commit = parseCommitMetadata(commitResponse.body);
  const archiveUrl = `${EXBO_ITEM_ARCHIVE_URL_PREFIX}${commit.sha}`;
  const archiveResponse = await fetcher.fetchArchive(archiveUrl, {
    timeoutMs: EXBO_ITEM_ARCHIVE_TIMEOUT_MS,
    maxResponseBytes: EXBO_ARCHIVE_MAX_COMPRESSED_BYTES,
    rateLimitPerMinute: EXBO_ITEM_RATE_LIMIT_PER_MINUTE,
    maxRedirects: EXBO_ITEM_MAX_REDIRECTS,
  });
  assertTrustedArchiveResponse(archiveResponse, commit.sha);
  if (archiveResponse.status !== 200) {
    archiveResponse.body.destroy();
    throw new ExboItemImportError(
      "archive_status_invalid",
      "GitHub did not return a successful repository archive.",
    );
  }

  const scan = await scanExboItemTarGz(
    archiveResponse.body,
    options.sampleLimit === undefined ? {} : { sampleLimit: options.sampleLimit },
  );
  return mapArchivePreview(source, commit, archiveUrl, scan);
}

export async function previewExboItemDatabase(
  client: DbClient,
  options: { readonly sampleLimit?: number } = {},
): Promise<ExboItemImportPreview> {
  const result = await client.pool.query<ExboItemSourceRecord>(
    `select id, code, title, url, source_type, tier, fetch_config, is_active
       from sources
      where code = $1`,
    [EXBO_ITEM_SOURCE_CODE],
  );
  const source = result.rows[0];
  if (!source) {
    throw new ExboItemImportError(
      "source_not_found",
      "The EXBO item source registry entry is missing.",
    );
  }
  return previewExboItemSource(source, undefined, options);
}

function mapArchivePreview(
  source: ExboItemSourceRecord,
  commit: { readonly sha: string; readonly committedAt: string | null },
  archiveUrl: string,
  scan: ExboItemArchiveScanResult,
): ExboItemImportPreview {
  return {
    sourceId: source.id,
    sourceCode: source.code,
    sourceTitle: source.title,
    generatedAt: new Date().toISOString(),
    upstreamCommitSha: commit.sha,
    upstreamCommittedAt: commit.committedAt,
    archiveUrl,
    archiveSha256: scan.archiveSha256,
    compressedBytes: scan.compressedBytes,
    expandedBytes: scan.expandedBytes,
    entriesScanned: scan.entriesScanned,
    itemFiles: scan.itemFiles,
    itemsParsed: scan.itemsParsed,
    variantFilesSkipped: scan.variantFilesSkipped,
    invalidFiles: scan.invalidFiles,
    itemBytes: scan.itemBytes,
    iconFiles: scan.iconFiles,
    iconsParsed: scan.iconsParsed,
    invalidIcons: scan.invalidIcons,
    iconBytes: scan.iconBytes,
    canApply: scan.itemsParsed > 0 && scan.invalidFiles === 0 && scan.invalidIcons === 0,
    samples: scan.samples,
    issues: scan.issues,
  };
}
