import { parseFetchConfig, permanentError, type ParsedFetchConfig } from "@stalcraft/sources";

/**
 * Helpers for `monitor_jobs.config` (T-701).
 *
 * `monitor_jobs.config` may contain:
 * - `timezone`: optional IANA time zone used to evaluate `schedule_cron`
 *   (defaults to UTC, matching pg-boss);
 * - fetch overrides for the source adapter (`timeoutMs`, `maxResponseBytes`,
 *   `maxRedirects`, `rateLimitPerMinute`, `headers`, `adapter`, `manual`).
 * Fetch overrides are merged over `sources.fetch_config` and validated by
 * `parseFetchConfig`, which rejects unknown keys.
 */

export const DEFAULT_SCHEDULE_TIMEZONE = "UTC";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.trim().length === 0 || timeZone.length > 64) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function extractScheduleTimezone(rawMonitorConfig: unknown): string {
  if (rawMonitorConfig === undefined || rawMonitorConfig === null) {
    return DEFAULT_SCHEDULE_TIMEZONE;
  }
  if (!isPlainObject(rawMonitorConfig)) {
    throw permanentError("invalid_config", "monitor_jobs.config must be a JSON object.");
  }
  const raw = rawMonitorConfig.timezone;
  if (raw === undefined || raw === null) {
    return DEFAULT_SCHEDULE_TIMEZONE;
  }
  if (typeof raw !== "string" || !isValidTimeZone(raw)) {
    throw permanentError(
      "invalid_config",
      "monitor_jobs.config.timezone must be a valid IANA time zone name.",
    );
  }
  return raw;
}

/**
 * Builds the effective fetch configuration for a monitor job by merging the
 * monitor-level overrides over the source-level `fetch_config`.
 */
export function buildMonitorFetchConfig(
  sourceFetchConfig: unknown,
  monitorConfig: unknown,
): ParsedFetchConfig {
  const sourceObject =
    sourceFetchConfig === undefined || sourceFetchConfig === null ? {} : sourceFetchConfig;
  const monitorObject = monitorConfig === undefined || monitorConfig === null ? {} : monitorConfig;
  if (!isPlainObject(sourceObject)) {
    throw permanentError("invalid_config", "sources.fetch_config must be a JSON object.");
  }
  if (!isPlainObject(monitorObject)) {
    throw permanentError("invalid_config", "monitor_jobs.config must be a JSON object.");
  }
  const overrides: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(monitorObject)) {
    if (key !== "timezone") {
      overrides[key] = value;
    }
  }
  // Validate the time zone as well, so a malformed value fails the job permanently.
  extractScheduleTimezone(monitorObject);
  return parseFetchConfig({ ...sourceObject, ...overrides });
}
