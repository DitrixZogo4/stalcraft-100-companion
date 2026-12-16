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

export function getClientIp(request: NextRequest): string | null {
  const forwarded = request.headers.get("x-forwarded-for");
  const candidate = forwarded?.split(",")[0]?.trim() || request.headers.get("x-real-ip")?.trim();
  if (!candidate) {
    return null;
  }
  return candidate.slice(0, 128);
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
