/**
 * Shared constants for the Playwright E2E suite.
 *
 * These are disposable local/CI test credentials created automatically by
 * `e2e/prepare-database.ts` in a fresh `*_test` database. They are NOT real
 * secrets and must never be used outside tests.
 */
export const E2E_OWNER_EMAIL = "e2e-owner@example.invalid";
export const E2E_OWNER_PASSWORD = "E2e-Owner-Password-12345";
export const E2E_OWNER_DISPLAY_NAME = "E2E Владелец";

/** Fixed test-only signing secret (>= 32 bytes). Never used in production. */
export const E2E_AUTH_SECRET = "e2e-only-auth-secret-0123456789-abcdefghijklmnop";

/** Keep in sync with `SESSION_COOKIE_NAME` from `@stalcraft/shared`. */
export const E2E_SESSION_COOKIE_NAME = "stalcraft_session";

export const E2E_DEFAULT_PORT = 3107;
