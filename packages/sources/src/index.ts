/**
 * @stalcraft/sources — source adapter contracts, HTTP client with SSRF
 * protection, RSS/Atom parsing, normalization and adapter registry (T-701).
 */
export { createFeedAdapter, createHttpAdapter } from "./adapter.ts";
export { createResponseCache } from "./cache.ts";
export {
  computeSnapshotDiff,
  countCodePoints,
  MAX_DIFF_FRAGMENT_CHARS,
  MAX_DIFF_FRAGMENTS,
  MAX_DIFF_LCS_CELLS,
  SNAPSHOT_DIFF_ALGORITHM,
  SNAPSHOT_DIFF_VERSION,
  type DiffFragment,
  type DiffTruncationReason,
  type SnapshotDiff,
  type SnapshotDiffResult,
  type SnapshotDiffSummary,
  type SnapshotDiffTruncation,
} from "./change-diff.ts";
export { FETCH_CONFIG_LIMITS, parseFetchConfig } from "./config.ts";
export {
  isTransientSourceError,
  permanentError,
  redactUrlForMessage,
  SourceAdapterError,
  transientError,
  type SourceAdapterErrorOptions,
  type SourceErrorCode,
} from "./errors.ts";
export { formatNormalizedFeed, parseFeedXml, type FeedEntry, type ParsedFeed } from "./feed.ts";
export { httpGet, type HttpGetOptions, type HttpGetResult } from "./http-client.ts";
export {
  httpGetStream,
  type HttpGetStreamOptions,
  type HttpGetStreamResult,
} from "./streaming-http.ts";
export { normalizeResponseText, sha256Hex } from "./normalize.ts";
export { createRateLimiter, type RateLimiterOptions } from "./rate-limit.ts";
export {
  createSourceAdapterRegistry,
  defaultSourceAdapterRegistry,
  type SourceAdapterRegistry,
} from "./registry.ts";
export {
  createAdapterRuntime,
  resolveHttpSettings,
  type AdapterRuntimeOverrides,
} from "./runtime.ts";
export {
  assertAllowedHttpUrl,
  createPinnedLookup,
  defaultDnsLookup,
  isBlockedAddress,
  isIpLiteral,
  isLoopbackAddress,
  resolveValidatedDestination,
  type ValidatedDestination,
} from "./ssrf.ts";
export {
  ADAPTER_IDS,
  DEFAULT_CACHE_MAX_TOTAL_BYTES,
  DEFAULT_SOURCE_HTTP_SETTINGS,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type AdapterId,
  type AdapterRuntime,
  type CachedResponseEntry,
  type DnsAddress,
  type DnsLookupFn,
  type ParsedFetchConfig,
  type RateLimiter,
  type ResponseCacheLike,
  type SourceAdapter,
  type SourceHttpSettings,
} from "./types.ts";
