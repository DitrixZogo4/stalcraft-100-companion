import { isIP } from "node:net";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { createDbClient, getDatabaseUrl, type DbClient } from "@stalcraft/db/client";
import {
  createCsrfToken,
  getAuthSecret,
  validateSession,
  verifyCsrfToken,
  type SessionInfo,
} from "@stalcraft/core";

/** Prevents browsers and shared caches from storing auth API responses. */
export const AUTH_NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

let envLoaded = false;

/**
 * Loads the monorepo root `.env` for local development (Next loads `.env`
 * from the app directory only). Existing process environment variables take
 * precedence and are never overridden.
 */
export function loadRootEnv(): void {
  if (envLoaded) {
    return;
  }
  envLoaded = true;
  for (const candidate of [join(process.cwd(), "../../.env"), join(process.cwd(), ".env")]) {
    try {
      process.loadEnvFile(candidate);
    } catch {
      // Missing/unreadable env file is fine; runtime env is validated on use.
    }
  }
}

interface GlobalWithDb {
  __stalcraftDbClient?: DbClient;
}

/** Lazily creates one shared DB client per server process. */
export function getDb(): DbClient {
  loadRootEnv();
  const globalStore = globalThis as typeof globalThis & GlobalWithDb;
  if (!globalStore.__stalcraftDbClient) {
    globalStore.__stalcraftDbClient = createDbClient(getDatabaseUrl());
  }
  return globalStore.__stalcraftDbClient;
}

export function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

export function getCsrfToken(): string {
  loadRootEnv();
  return createCsrfToken(getAuthSecret());
}

export function isCsrfTokenValid(token: string | null | undefined): boolean {
  loadRootEnv();
  return verifyCsrfToken(getAuthSecret(), token);
}

export async function validateSessionToken(
  token: string | null | undefined,
): Promise<SessionInfo | null> {
  if (!token) {
    return null;
  }
  return validateSession(getDb(), token);
}

/**
 * The application has a single-owner account model: accounts can only be
 * created by the one-time CLI bootstrap, and there is no public registration
 * endpoint. Fail closed if that invariant is ever broken by manual DB writes
 * or a future account-creation path.
 */
export async function validateOwnerSessionToken(
  token: string | null | undefined,
): Promise<SessionInfo | null> {
  const session = await validateSessionToken(token);
  if (!session) {
    return null;
  }

  const accounts = await getDb().pool.query<{ id: string }>(
    "select id from accounts limit 2",
  );
  if (accounts.rows.length !== 1 || accounts.rows[0]?.id !== session.account.id) {
    return null;
  }
  return session;
}

/**
 * Origin/Host check as CSRF defense in depth for state-changing requests.
 * Requests without an Origin header (curl, server-to-server, tests) are
 * allowed only if they also present a valid CSRF token.
 */
export function isSameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) {
    return true;
  }
  const host = request.headers.get("host") ?? new URL(request.url).host;
  try {
    const originUrl = new URL(origin);
    return originUrl.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 512) {
    return "/";
  }
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) {
    return "/";
  }
  if (/[\u0000-\u001f]/.test(raw)) {
    return "/";
  }
  return raw;
}

/**
 * Trusted reverse proxy model for client IP extraction.
 *
 * The app never trusts client-supplied headers by default. An operator must
 * explicitly configure `AUTH_TRUSTED_PROXY_IP_HEADER` to the single-value
 * header that their trusted ingress/reverse proxy is guaranteed to strip and
 * overwrite on every incoming request:
 *   - `x-real-ip`         (nginx: proxy_set_header X-Real-IP $remote_addr;
 *                          Caddy: header_up X-Real-IP {remote_host};
 *                          Traefik: forwardedHeaders.trustedIPs)
 *   - `cf-connecting-ip`  (Cloudflare, when traffic only reaches the app via CF)
 *
 * `x-forwarded-for` is intentionally NOT accepted as a trusted header because
 * it is a comma-separated list that proxies often append to rather than
 * overwrite, so clients can prepend arbitrary values. If the variable is
 * unset (or set to an unsupported header name), no client IP is trusted and
 * IP-based rate limiting is skipped — the per-email limit still applies.
 */
export const TRUSTED_PROXY_IP_HEADER_ENV = "AUTH_TRUSTED_PROXY_IP_HEADER";
export const ALLOWED_TRUSTED_PROXY_IP_HEADERS = ["x-real-ip", "cf-connecting-ip"] as const;

export function getTrustedProxyIpHeader(env: NodeJS.ProcessEnv = process.env): string | null {
  loadRootEnv();
  const configured = env[TRUSTED_PROXY_IP_HEADER_ENV]?.trim().toLowerCase();
  if (!configured) {
    return null;
  }
  return (ALLOWED_TRUSTED_PROXY_IP_HEADERS as readonly string[]).includes(configured)
    ? configured
    : null;
}

export function getClientIp(request: NextRequest): string | null {
  const headerName = getTrustedProxyIpHeader();
  if (!headerName) {
    return null;
  }
  const raw = request.headers.get(headerName)?.trim();
  if (!raw || raw.length > 64) {
    return null;
  }
  // Only a single IP literal is accepted: reject comma-separated lists/ports.
  if (raw.includes(",")) {
    return null;
  }
  const candidate =
    raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1).toLowerCase() : raw.toLowerCase();
  if (isIP(candidate) === 0) {
    return null;
  }
  return candidate;
}

export function getUserAgent(request: NextRequest): string | null {
  const value = request.headers.get("user-agent")?.trim();
  return value ? value.slice(0, 512) : null;
}

export function sessionCookieOptions(expiresAt: Date) {
  return {
    httpOnly: true,
    secure: isProduction(),
    sameSite: "lax" as const,
    path: "/",
    expires: expiresAt,
  };
}

export function clearSessionCookieOptions() {
  return {
    httpOnly: true,
    secure: isProduction(),
    sameSite: "lax" as const,
    path: "/",
    maxAge: 0,
    expires: new Date(0),
  };
}
