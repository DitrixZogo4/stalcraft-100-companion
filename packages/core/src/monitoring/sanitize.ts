/**
 * Safe presentation helpers for the monitoring dashboard (T-704).
 *
 * `job_runs.error` is already sanitized by the worker before persisting, but
 * the dashboard must never rely on that alone: any string read from the
 * database is bounded, stripped of stack frames, connection strings and
 * secret-like values before it is returned to the UI or API.
 *
 * `job_runs.stats` is untrusted JSONB from the dashboard's point of view: only
 * explicitly allow-listed scalar fields with validated types are exposed.
 */

export const MAX_MONITORING_ERROR_LENGTH = 500;
const MAX_RAW_ERROR_LENGTH = 4_000;
const MAX_SAFE_CODE_LENGTH = 64;

const SENSITIVE_KEY_PATTERN =
  "[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|session|csrf|credential|private[_-]?key|signature)[A-Za-z0-9_.-]*";

const QUOTED_SECRET_PATTERN = new RegExp(
  `(["']?)(${SENSITIVE_KEY_PATTERN})\\1(\\s*[=:]\\s*)(["'])((?!Bearer\\b|Basic\\b)(?:\\\\[\\s\\S]|(?!\\4)[\\s\\S])*)\\4`,
  "gi",
);

const UNQUOTED_SECRET_PATTERN = new RegExp(
  `(["']?)(${SENSITIVE_KEY_PATTERN})\\1(\\s*[=:]\\s*)(["']?)(?!Bearer\\b|Basic\\b)([^\\s,;&}"']+)`,
  "gi",
);

const QUERY_SECRET_PATTERN = new RegExp(`([?&]${SENSITIVE_KEY_PATTERN}=)[^&\\s#]+`, "gi");

const CONNECTION_STRING_PATTERN = /(postgres(?:ql)?:\/\/)[^\s"'<>]+/gi;
const URL_USERINFO_PATTERN = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#@"'<>]+)@/g;
const AUTH_HEADER_PATTERN =
  /\b((?:[A-Za-z0-9]+-)*Authorization)([ \t]*[:=][ \t]*)((?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\r\n|;}\]]+))/gi;
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=%-]+/gi;
const JSON_STACK_PATTERN = /"stack"\s*:\s*"(?:\\.|[^"\\])*"/gi;

function maskAuthorizationHeaderValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.exec(trimmed);
  const quote = quoted ? quoted[0][0] : "";
  const inner = quoted ? trimmed.slice(1, -1) : trimmed;
  const scheme = /^(Bearer|Basic)\b/i.exec(inner);
  if (scheme) {
    return `${quote}${scheme[1]} ***${quote}`;
  }
  return `${quote}***${quote}`;
}

function stripStackFrames(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*at\s+/.test(line)) {
      continue;
    }
    if (/^\s*(?:[A-Za-z]:)?[\\/].*:\d+(?::\d+)?\s*$/.test(line)) {
      continue;
    }
    if (/node_modules[\\/]/.test(line) && /:\d+/.test(line)) {
      continue;
    }
    if (/^\s*File ".*", line \d+/.test(line)) {
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/**
 * Returns a bounded, single-line, secret-free description of a job error, or
 * `null` when there is no usable message left. Stack frames, connection
 * strings, URL credentials, authorization header values and secret-like
 * key/value pairs are removed.
 */
export function sanitizeMonitoringError(error: unknown): string | null {
  if (typeof error !== "string") {
    return null;
  }
  const normalized = error.replace(/\r\n?/g, "\n").replace(JSON_STACK_PATTERN, '"stack":"***"');
  const raw = stripStackFrames(normalized).slice(0, MAX_RAW_ERROR_LENGTH);
  const sanitized = raw
    .replace(URL_USERINFO_PATTERN, "$1***@")
    .replace(CONNECTION_STRING_PATTERN, "$1***")
    .replace(
      AUTH_HEADER_PATTERN,
      (_match, header: string, separator: string, value: string) =>
        `${header}${separator}${maskAuthorizationHeaderValue(value)}`,
    )
    .replace(AUTH_SCHEME_PATTERN, "$1 ***")
    .replace(
      QUOTED_SECRET_PATTERN,
      (_match, quote1: string, key: string, separator: string, quote2: string) =>
        `${quote1}${key}${quote1}${separator}${quote2}***${quote2}`,
    )
    .replace(
      UNQUOTED_SECRET_PATTERN,
      (_match, quote1: string, key: string, separator: string, quote2: string) =>
        `${quote1}${key}${quote1}${separator}${quote2}***`,
    )
    .replace(QUERY_SECRET_PATTERN, "$1***")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (sanitized.length === 0) {
    return null;
  }
  if (sanitized.length > MAX_MONITORING_ERROR_LENGTH) {
    return `${sanitized.slice(0, MAX_MONITORING_ERROR_LENGTH - 1)}…`;
  }
  return sanitized;
}

/** Allows only a short, opaque pg-boss job id without whitespace or markup. */
export function sanitizeQueueJobId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    return null;
  }
  return /^[A-Za-z0-9._:-]+$/.test(trimmed) ? trimmed : null;
}

const NUMERIC_STAT_KEYS = [
  "attempt",
  "httpStatus",
  "bytes",
  "addedLines",
  "removedLines",
  "linkedClaims",
  "claimsMarked",
  "claimsAlreadyNeedsReview",
  "entitiesRecorded",
  "guidesFlagged",
  "guideVersionsFlagged",
  "reviewItemsCreated",
  "reviewItemsExisting",
  "impactItems",
  "reviewItemLinks",
] as const;

const BOOLEAN_STAT_KEYS = [
  "skipped",
  "duplicate",
  "baseline",
  "changed",
  "notModified",
  "smoke",
  "changeDetectJobRequeued",
  "impactAnalyzeJobRequeued",
] as const;

const SEVERITY_VALUES = new Set(["info", "minor", "major", "critical"]);
const CHANGE_TYPE_VALUES = new Set(["added", "removed", "modified"]);
const JOB_STATE_VALUES = new Set([
  "created",
  "active",
  "retry",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);

const SAFE_CODE_PATTERN = /^[a-z0-9][a-z0-9_]{0,63}$/;
const SAFE_ADAPTER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type SafeJobStatValue = string | number | boolean;

export interface SafeJobStats {
  readonly attempt?: number;
  readonly httpStatus?: number;
  readonly bytes?: number;
  readonly addedLines?: number;
  readonly removedLines?: number;
  readonly linkedClaims?: number;
  readonly claimsMarked?: number;
  readonly claimsAlreadyNeedsReview?: number;
  readonly entitiesRecorded?: number;
  readonly guidesFlagged?: number;
  readonly guideVersionsFlagged?: number;
  readonly reviewItemsCreated?: number;
  readonly reviewItemsExisting?: number;
  readonly impactItems?: number;
  readonly reviewItemLinks?: number;
  readonly skipped?: boolean;
  readonly duplicate?: boolean;
  readonly baseline?: boolean;
  readonly changed?: boolean;
  readonly notModified?: boolean;
  readonly smoke?: boolean;
  readonly changeDetectJobRequeued?: boolean;
  readonly impactAnalyzeJobRequeued?: boolean;
  readonly reason?: string;
  readonly adapter?: string;
  readonly severity?: string;
  readonly changeType?: string;
  readonly changeDetectJobState?: string;
  readonly impactAnalyzeJobState?: string;
}

/**
 * Extracts only safe, allow-listed summary fields from `job_runs.stats`.
 * Unknown keys, nested objects/arrays, non-scalar values and out-of-range
 * numbers are dropped; string values must match a strict safe pattern.
 */
export function summarizeJobStats(raw: unknown): SafeJobStats {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const record = raw as Record<string, unknown>;
  const result: Record<string, SafeJobStatValue> = {};

  for (const key of NUMERIC_STAT_KEYS) {
    const value = record[key];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 1_000_000_000_000
    ) {
      result[key] = value;
    }
  }
  for (const key of BOOLEAN_STAT_KEYS) {
    const value = record[key];
    if (typeof value === "boolean") {
      result[key] = value;
    }
  }

  const reason = record.reason;
  if (
    typeof reason === "string" &&
    reason.length <= MAX_SAFE_CODE_LENGTH &&
    SAFE_CODE_PATTERN.test(reason)
  ) {
    result.reason = reason;
  }
  const adapter = record.adapter;
  if (typeof adapter === "string" && adapter.length <= 32 && SAFE_ADAPTER_PATTERN.test(adapter)) {
    result.adapter = adapter;
  }
  const severity = record.severity;
  if (typeof severity === "string" && SEVERITY_VALUES.has(severity)) {
    result.severity = severity;
  }
  const changeType = record.changeType;
  if (typeof changeType === "string" && CHANGE_TYPE_VALUES.has(changeType)) {
    result.changeType = changeType;
  }
  const changeDetectJobState = record.changeDetectJobState;
  if (typeof changeDetectJobState === "string" && JOB_STATE_VALUES.has(changeDetectJobState)) {
    result.changeDetectJobState = changeDetectJobState;
  }
  const impactAnalyzeJobState = record.impactAnalyzeJobState;
  if (typeof impactAnalyzeJobState === "string" && JOB_STATE_VALUES.has(impactAnalyzeJobState)) {
    result.impactAnalyzeJobState = impactAnalyzeJobState;
  }

  return result as SafeJobStats;
}

/**
 * Computes duration from persisted timestamps only. Returns `null` when the
 * run has not finished yet or the timestamps are inconsistent (finished before
 * started), so the UI never displays a negative or invented duration.
 */
function toEpochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

export function computeRunDurationMs(
  startedAt: Date | string,
  finishedAt: Date | string | null,
): number | null {
  if (finishedAt === null) {
    return null;
  }
  const startedMs = toEpochMs(startedAt);
  const finishedMs = toEpochMs(finishedAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs)) {
    return null;
  }
  const duration = finishedMs - startedMs;
  return duration >= 0 ? duration : null;
}
