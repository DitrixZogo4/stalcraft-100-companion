export type AuthLogEvent =
  | "auth_login_success"
  | "auth_login_failed"
  | "auth_login_rate_limited"
  | "auth_logout"
  | "auth_session_invalid"
  | "auth_bootstrap_completed"
  | "auth_bootstrap_failed"
  | "auth_internal_error";

const FORBIDDEN_KEY_PATTERN = /pass(word)?|token|hash|secret|cookie|authorization/i;

/**
 * Structured auth logging without secrets. Forbidden keys (password, token,
 * hash, secret, cookie, authorization) are dropped defensively even if a
 * caller passes them by mistake.
 */
export function logAuthEvent(
  event: AuthLogEvent,
  fields: Record<string, string | number | boolean | null | undefined> = {},
): void {
  const safe: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (FORBIDDEN_KEY_PATTERN.test(key)) {
      continue;
    }
    if (value === undefined) {
      continue;
    }
    safe[key] = typeof value === "string" ? value.slice(0, 120) : value;
  }
  console.log(JSON.stringify({ service: "stalcraft-auth", event, ...safe }));
}
