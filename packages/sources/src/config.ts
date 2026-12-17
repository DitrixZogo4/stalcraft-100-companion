import { ADAPTER_IDS, type AdapterId, type ParsedFetchConfig } from "./types.ts";
import { permanentError } from "./errors.ts";

export const FETCH_CONFIG_LIMITS = {
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
  minMaxResponseBytes: 1_024,
  maxMaxResponseBytes: 50 * 1024 * 1024,
  minMaxRedirects: 0,
  maxMaxRedirects: 10,
  minRateLimitPerMinute: 1,
  maxRateLimitPerMinute: 600,
  maxHeaders: 32,
  maxHeaderNameLength: 128,
  maxHeaderValueLength: 1_024,
} as const;

const ALLOWED_FETCH_CONFIG_KEYS = new Set([
  "adapter",
  "manual",
  "headers",
  "timeoutMs",
  "maxResponseBytes",
  "maxRedirects",
  "rateLimitPerMinute",
]);

const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "upgrade",
  "expect",
  "te",
  "trailer",
  "accept-encoding",
  "proxy-authorization",
  "proxy-authenticate",
]);

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function invalidConfig(message: string): never {
  throw permanentError("invalid_config", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseOptionalBoundedInt(
  key: string,
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    invalidConfig(`${key} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isPlainObject(raw)) {
    invalidConfig("headers must be an object mapping header names to string values.");
  }
  const entries = Object.entries(raw);
  if (entries.length > FETCH_CONFIG_LIMITS.maxHeaders) {
    invalidConfig(`headers must contain at most ${FETCH_CONFIG_LIMITS.maxHeaders} entries.`);
  }
  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of entries) {
    if (rawName.length === 0 || rawName.length > FETCH_CONFIG_LIMITS.maxHeaderNameLength) {
      invalidConfig("header name has an invalid length.");
    }
    if (!HEADER_NAME_PATTERN.test(rawName)) {
      invalidConfig("header name contains invalid characters.");
    }
    const name = rawName.toLowerCase();
    if (FORBIDDEN_HEADERS.has(name)) {
      invalidConfig(`header "${name}" is managed by the HTTP client and cannot be overridden.`);
    }
    if (typeof rawValue !== "string") {
      invalidConfig(`header "${name}" must have a string value.`);
    }
    if (rawValue.length > FETCH_CONFIG_LIMITS.maxHeaderValueLength || /[\r\n\0]/.test(rawValue)) {
      invalidConfig(`header "${name}" has an invalid value.`);
    }
    if (name in headers) {
      invalidConfig(`header "${name}" is defined more than once.`);
    }
    headers[name] = rawValue;
  }
  return headers;
}

function parseAdapterId(raw: unknown): AdapterId | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    invalidConfig("adapter must be a string.");
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "rss" || normalized === "atom") {
    return "feed";
  }
  if ((ADAPTER_IDS as readonly string[]).includes(normalized)) {
    return normalized as AdapterId;
  }
  invalidConfig(`Unknown source adapter "${raw.slice(0, 64)}".`);
}

/**
 * Validates and normalizes `sources.fetch_config` JSON. Unknown keys are
 * rejected so typos in source configuration fail loudly instead of silently
 * fetching with defaults.
 */
export function parseFetchConfig(raw: unknown): ParsedFetchConfig {
  if (raw === undefined || raw === null) {
    return {
      adapter: undefined,
      manual: false,
      headers: {},
      timeoutMs: undefined,
      maxResponseBytes: undefined,
      maxRedirects: undefined,
      rateLimitPerMinute: undefined,
    };
  }
  if (!isPlainObject(raw)) {
    invalidConfig("fetch_config must be a JSON object.");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FETCH_CONFIG_KEYS.has(key)) {
      invalidConfig(`Unknown fetch_config key "${key.slice(0, 64)}".`);
    }
  }
  if (raw.manual !== undefined && typeof raw.manual !== "boolean") {
    invalidConfig("fetch_config.manual must be a boolean.");
  }
  return {
    adapter: parseAdapterId(raw.adapter),
    manual: raw.manual === true,
    headers: parseHeaders(raw.headers),
    timeoutMs: parseOptionalBoundedInt(
      "fetch_config.timeoutMs",
      raw.timeoutMs,
      FETCH_CONFIG_LIMITS.minTimeoutMs,
      FETCH_CONFIG_LIMITS.maxTimeoutMs,
    ),
    maxResponseBytes: parseOptionalBoundedInt(
      "fetch_config.maxResponseBytes",
      raw.maxResponseBytes,
      FETCH_CONFIG_LIMITS.minMaxResponseBytes,
      FETCH_CONFIG_LIMITS.maxMaxResponseBytes,
    ),
    maxRedirects: parseOptionalBoundedInt(
      "fetch_config.maxRedirects",
      raw.maxRedirects,
      FETCH_CONFIG_LIMITS.minMaxRedirects,
      FETCH_CONFIG_LIMITS.maxMaxRedirects,
    ),
    rateLimitPerMinute: parseOptionalBoundedInt(
      "fetch_config.rateLimitPerMinute",
      raw.rateLimitPerMinute,
      FETCH_CONFIG_LIMITS.minRateLimitPerMinute,
      FETCH_CONFIG_LIMITS.maxRateLimitPerMinute,
    ),
  };
}
