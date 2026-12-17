/**
 * Safe error message sanitization for logs and `job_runs.error`.
 * Removes credentials, connection strings with passwords, bearer tokens and
 * secret-like key/value pairs, then bounds the message length.
 */
export const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_RAW_LENGTH = 4_000;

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
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***")
    // password=..., "password": "...", token: ..., secret=..., authorization: ...
    .replace(
      /(["']?)\b(password|passwd|pwd|secret|token|api[_-]?key|authorization)\b\1(\s*[=:]\s*)(["']?)(?!Bearer\b|Basic\b)([^\s,;&}"']+)\4/gi,
      (_match, quote1: string, key: string, separator: string, quote2: string) =>
        `${quote1}${key}${quote1}${separator}${quote2}***${quote2}`,
    )
    // URL query parameters carrying secrets
    .replace(/([?&](?:password|passwd|pwd|secret|token|api[_-]?key)=)[^&\s]+/gi, "$1***")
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
