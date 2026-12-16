/**
 * Shared authentication constants (safe for both Node.js and Next.js proxy
 * bundling — no native modules or database imports here).
 */
export const SESSION_COOKIE_NAME = "stalcraft_session";
export const CSRF_FIELD_NAME = "csrfToken";
export const CSRF_HEADER_NAME = "x-csrf-token";
export const LOGIN_PATH = "/login";
export const AUTH_API_PREFIX = "/api/auth/";
export const PUBLIC_HEALTH_PATH = "/api/health";

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days (absolute)
export const CSRF_TTL_SECONDS = 12 * 60 * 60; // 12 hours

export const LOGIN_RATE_LIMIT_WINDOW_SECONDS = 15 * 60; // 15 minutes
export const LOGIN_MAX_FAILURES_PER_EMAIL = 5;
export const LOGIN_MAX_FAILURES_PER_IP = 20;

/** Argon2id parameters (OWASP minimum: 19 MiB memory, 2 iterations, 1 lane). */
export const ARGON2_MEMORY_COST_KIB = 19_456;
export const ARGON2_TIME_COST = 2;
export const ARGON2_PARALLELISM = 1;
export const ARGON2_OUTPUT_LENGTH = 32;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 1024;
