import {
  createAdapterRuntime,
  DEFAULT_SOURCE_HTTP_SETTINGS,
  httpGet,
  httpGetStream,
  parseFetchConfig,
  resolveHttpSettings,
} from "@stalcraft/sources";
import type { DbClient } from "@stalcraft/db/client";
import { Readable } from "node:stream";
import {
  EXBO_ARCHIVE_MAX_COMPRESSED_BYTES,
  scanExboItemTarGz,
  type ExboItemArchiveIssue,
  type ExboItemArchiveSample,
  type ExboItemArchiveScanResult,
} from "./exbo-archive.ts";

export const EXBO_ITEM_SOURCE_CODE = "stalzone_item_database_github";
export const EXBO_ITEM_COMMIT_API_URL =
  "https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main";
export const EXBO_ITEM_ARCHIVE_URL_PREFIX =
  "https://codeload.github.com/EXBO-Studio/stalzone-database/tar.gz/";
export const EXBO_ITEM_COMMIT_METADATA_MAX_BYTES = 1024 * 1024;
export const EXBO_ITEM_ARCHIVE_TIMEOUT_MS = 15 * 60 * 1000;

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
  | "archive_status_invalid";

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
  if (!isPlainObject(parsed) || typeof parsed.sha !== "string" || !/^[a-f0-9]{40}$/i.test(parsed.sha)) {
    throw new ExboItemImportError(
      "upstream_metadata_invalid",
      "GitHub commit metadata did not contain a valid 40-character commit SHA.",
    );
  }
  const commit = isPlainObject(parsed.commit) ? parsed.commit : null;
  const author = commit && isPlainObject(commit.author) ? commit.author : null;
  const rawDate = asString(author?.date);
  const committedAt =
    rawDate !== null && Number.isFinite(Date.parse(rawDate)) ? new Date(rawDate).toISOString() : null;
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

function validateSource(source: ExboItemSourceRecord): ReturnType<typeof parseFetchConfig> {
  if (source.code !== EXBO_ITEM_SOURCE_CODE) {
    throw new ExboItemImportError("source_not_found", "The EXBO item source registry entry is missing.");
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
  return config;
}

function createDefaultTransport(
  config: ReturnType<typeof parseFetchConfig>,
): ExboItemImportTransport {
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
  const maxRedirects = config.maxRedirects ?? DEFAULT_SOURCE_HTTP_SETTINGS.maxRedirects;
  const rateLimitPerMinute = config.rateLimitPerMinute ?? 1;

  return {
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
        rateLimitPerMinute: options.rateLimitPerMinute,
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
        maxRedirects: options.maxRedirects,
        rateLimitPerMinute: options.rateLimitPerMinute,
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
}

/**
 * Builds a non-persistent import preview from the pinned EXBO item dataset.
 * It only reads the registered, inactive source, requests GitHub commit
 * metadata, downloads the archive for that exact SHA, and scans it in a
 * bounded stream. It never writes snapshots, claims, item records or jobs.
 */
export async function previewExboItemSource(
  source: ExboItemSourceRecord,
  transport?: ExboItemImportTransport,
  options: { readonly sampleLimit?: number } = {},
): Promise<ExboItemImportPreview> {
  const config = validateSource(source);
  const fetcher = transport ?? createDefaultTransport(config);
  const commitResponse = await fetcher.fetchCommitMetadata(source.url, {
    timeoutMs: config.timeoutMs ?? DEFAULT_SOURCE_HTTP_SETTINGS.timeoutMs,
    maxResponseBytes: EXBO_ITEM_COMMIT_METADATA_MAX_BYTES,
    rateLimitPerMinute: config.rateLimitPerMinute ?? 1,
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
    rateLimitPerMinute: config.rateLimitPerMinute ?? 1,
    maxRedirects: config.maxRedirects ?? 2,
  });
  assertTrustedFinalUrl(
    archiveResponse.finalUrl,
    "codeload.github.com",
    `/EXBO-Studio/stalzone-database/tar.gz/${commit.sha}`,
  );
  if (archiveResponse.status !== 200) {
    archiveResponse.body.destroy();
    throw new ExboItemImportError(
      "archive_status_invalid",
      "GitHub did not return a successful repository archive.",
    );
  }

  const scan = await scanExboItemTarGz(archiveResponse.body, {
    sampleLimit: options.sampleLimit,
  });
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
