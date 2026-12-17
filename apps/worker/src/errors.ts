/**
 * Safe error message sanitization for logs and `job_runs.error`.
 * Removes credentials, connection strings with passwords, bearer/basic tokens,
 * query-string secrets and secret-like key/value pairs (including compound names
 * such as AUTH_SECRET, access_token, refresh_token, client_secret, sessionToken
 * and api_key), then bounds the message length while keeping useful diagnostics
 * (error name, SQLSTATE/code and the non-secret part of the message).
 */
export const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_RAW_LENGTH = 4_000;

// Key names that carry secrets: plain (`token`, `secret`, `password`, `api_key`)
// and compound (`AUTH_SECRET`, `access_token`, `refresh_token`, `client_secret`,
// `sessionToken`, `x-api-key`, ...). The pattern is used with the `i` flag.
const SENSITIVE_KEY_PATTERN =
  "[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|authorization)[A-Za-z0-9_.-]*";

// Quoted values (JSON, env-style): KEY="value with spaces", "key": "value", 'key': 'value'.
const QUOTED_SECRET_PATTERN = new RegExp(
  `(["']?)(${SENSITIVE_KEY_PATTERN})\\1(\\s*[=:]\\s*)(["'])((?!Bearer\\b|Basic\\b)(?:\\\\[\\s\\S]|(?!\\4)[\\s\\S])*)\\4`,
  "gi",
);

// Unquoted values: KEY=value, KEY: value, "key": value.
const UNQUOTED_SECRET_PATTERN = new RegExp(
  `(["']?)(${SENSITIVE_KEY_PATTERN})\\1(\\s*[=:]\\s*)(["']?)(?!Bearer\\b|Basic\\b)([^\\s,;&}"']+)`,
  "gi",
);

// URL query parameters carrying secrets, including compound key names.
const QUERY_SECRET_PATTERN = new RegExp(`([?&]${SENSITIVE_KEY_PATTERN}=)[^&\\s#]+`, "gi");

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const codeSuffix = typeof code === "string" || typeof code === "number" ? ` [${code}]` : "";
    return `${error.name}${codeSuffix}: ${error.message}`;
  }
  if (typeof error === "string") {
    return error;
  }
  if (error === null || error === undefined) {
    return "Unknown error";
  }
  try {
    const json = JSON.stringify(error);
    return json ?? String(error);
  } catch {
    return String(error);
  }
}

export function sanitizeErrorMessage(error: unknown): string {
  const raw = rawErrorMessage(error).slice(0, MAX_RAW_LENGTH);
  const sanitized = raw
    // postgresql://user:password@host:5432/db -> postgresql://***@host:5432/db
    .replace(/(postgres(?:ql)?:\/\/)[^\s"'<>]+@/gi, "$1***@")
    // Authorization header values (before key/value masking so "Bearer ***" stays readable)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=%-]+/gi, "$1 ***")
    // Quoted secret values (including values with spaces and nested JSON objects)
    .replace(
      QUOTED_SECRET_PATTERN,
      (_match, quote1: string, key: string, separator: string, quote2: string) =>
        `${quote1}${key}${quote1}${separator}${quote2}***${quote2}`,
    )
    // Unquoted secret values
    .replace(
      UNQUOTED_SECRET_PATTERN,
      (_match, quote1: string, key: string, separator: string, quote2: string) =>
        `${quote1}${key}${quote1}${separator}${quote2}***`,
    )
    // URL query parameters carrying secrets
    .replace(QUERY_SECRET_PATTERN, "$1***")
    .replace(/\s+/g, " ")
    .trim();

  if (sanitized.length === 0) {
    return "Unknown error";
  }
  if (sanitized.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`;
  }
  return sanitized;
}
