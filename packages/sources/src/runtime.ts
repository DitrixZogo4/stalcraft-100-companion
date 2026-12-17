import { createResponseCache } from "./cache.ts";
import { createRateLimiter } from "./rate-limit.ts";
import {
  DEFAULT_SOURCE_HTTP_SETTINGS,
  type AdapterRuntime,
  type DnsLookupFn,
  type ParsedFetchConfig,
  type SourceHttpSettings,
} from "./types.ts";

export interface AdapterRuntimeOverrides {
  readonly http?: Partial<SourceHttpSettings>;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly lookup?: DnsLookupFn;
}

/** Merges per-source fetch overrides over the worker-wide HTTP defaults. */
export function resolveHttpSettings(
  config: ParsedFetchConfig,
  defaults: SourceHttpSettings = DEFAULT_SOURCE_HTTP_SETTINGS,
): SourceHttpSettings {
  return {
    ...defaults,
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.maxResponseBytes !== undefined ? { maxResponseBytes: config.maxResponseBytes } : {}),
    ...(config.maxRedirects !== undefined ? { maxRedirects: config.maxRedirects } : {}),
    ...(config.rateLimitPerMinute !== undefined
      ? { rateLimitPerMinute: config.rateLimitPerMinute }
      : {}),
  };
}

/** Creates the shared runtime (settings, rate limiter, response cache, clock) for adapter calls. */
export function createAdapterRuntime(overrides: AdapterRuntimeOverrides = {}): AdapterRuntime {
  const http: SourceHttpSettings = { ...DEFAULT_SOURCE_HTTP_SETTINGS, ...overrides.http };
  const now = overrides.now ?? (() => new Date());
  const sleep =
    overrides.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return {
    http,
    rateLimiter: createRateLimiter({ now, sleep }),
    cache: createResponseCache(http.cacheMaxEntries),
    now,
    sleep,
    ...(overrides.lookup ? { lookup: overrides.lookup } : {}),
  };
}
