/**
 * Shared adapter contracts for source polling (T-701).
 *
 * Every adapter returns a structured, serializable-in-parts result:
 * raw response bytes, normalized text, final URL, HTTP status, fetch time
 * and a SHA-256 checksum of the normalized content. Adapters never invent
 * content: whatever is returned comes from the fetched response or from an
 * explicit parse error.
 */

export type AdapterId = "http" | "feed";

export const ADAPTER_IDS: readonly AdapterId[] = ["http", "feed"];

export interface SourceHttpSettings {
  /** Total timeout for a single HTTP request (connect + redirects + body), ms. */
  readonly timeoutMs: number;
  /** Maximum accepted response body size in bytes (after decompression). */
  readonly maxResponseBytes: number;
  /** Maximum number of HTTP redirects followed for one fetch. */
  readonly maxRedirects: number;
  /** Polite User-Agent header sent with every request. */
  readonly userAgent: string;
  /**
   * Loopback override for local fixtures/tests. Production default is false:
   * localhost, loopback and every private/reserved destination is rejected
   * before any connection is opened. When true, only loopback (127.0.0.0/8,
   * ::1, localhost) is permitted; private, link-local, metadata and reserved
   * ranges remain blocked, including on redirects.
   */
  readonly allowPrivateNetwork: boolean;
  /** Default per-host rate limit (requests per minute) when a source sets none. */
  readonly rateLimitPerMinute: number;
  /** Number of cached HTTP responses kept for conditional requests. */
  readonly cacheMaxEntries: number;
}

export const DEFAULT_SOURCE_HTTP_SETTINGS: SourceHttpSettings = {
  timeoutMs: 15_000,
  maxResponseBytes: 5 * 1024 * 1024,
  maxRedirects: 3,
  userAgent:
    "STALCRAFT-100-Companion/0.1 (+https://github.com/DitrixZogo4/stalcraft-100-companion)",
  allowPrivateNetwork: false,
  rateLimitPerMinute: 30,
  cacheMaxEntries: 16,
};

export const DEFAULT_CACHE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

export interface AdapterFetchInput {
  readonly sourceId: string;
  readonly url: string;
  readonly config: ParsedFetchConfig;
  readonly monitorJobId: string;
  readonly queueJobId: string;
}

export interface AdapterFetchResult {
  readonly adapter: AdapterId;
  /** URL requested by the adapter (as configured). */
  readonly requestUrl: string;
  /** Final URL after redirects. */
  readonly finalUrl: string;
  readonly httpStatus: number;
  readonly fetchedAt: Date;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  /** Raw response bytes exactly as received (for 304: cached body from the earlier 200). */
  readonly rawBody: Buffer;
  /** Normalized text used for change detection (T-702) and stored in source_snapshots. */
  readonly normalizedText: string;
  /** SHA-256 hex digest of normalizedText encoded as UTF-8. */
  readonly contentHash: string;
  /** True when the server answered 304 and the cached body was reused. */
  readonly notModified: boolean;
}

export interface AdapterRuntime {
  readonly http: SourceHttpSettings;
  readonly rateLimiter: RateLimiter;
  readonly cache: ResponseCacheLike;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  /** Injectable DNS lookup used by SSRF validation in tests. */
  readonly lookup?: DnsLookupFn;
}

export interface RateLimiter {
  acquire(host: string, requestsPerMinute: number): Promise<void>;
}

export interface CachedResponseEntry {
  readonly url: string;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly contentType: string | null;
  readonly rawBody: Buffer;
  readonly normalizedText: string;
  readonly contentHash: string;
  readonly httpStatus: number;
}

export interface ResponseCacheLike {
  get(url: string): CachedResponseEntry | undefined;
  set(url: string, entry: CachedResponseEntry): void;
}

export interface DnsAddress {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsAddress[]>;

export interface SourceAdapter {
  readonly id: AdapterId;
  fetch(input: AdapterFetchInput, runtime: AdapterRuntime): Promise<AdapterFetchResult>;
}

export interface ParsedFetchConfig {
  /** Explicit adapter id, or undefined when the default `http` adapter should be used. */
  readonly adapter: AdapterId | undefined;
  readonly manual: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number | undefined;
  readonly maxResponseBytes: number | undefined;
  readonly maxRedirects: number | undefined;
  readonly rateLimitPerMinute: number | undefined;
}
