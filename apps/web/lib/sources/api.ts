import { NextResponse, type NextRequest } from "next/server";
import { CSRF_FIELD_NAME, CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";
import type { SourceValidationIssue } from "@stalcraft/core";
import { isCsrfTokenValid, isSameOrigin, validateOwnerSessionToken } from "@/lib/auth";

/** Private owner registry API responses must never be cached. */
export const SOURCES_NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export type JsonObject = Record<string, unknown>;

export function sourcesJsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { ...SOURCES_NO_STORE_HEADERS, ...headers },
  });
}

export function sourcesErrorResponse(
  status: number,
  error: string,
  issues?: readonly SourceValidationIssue[],
): NextResponse {
  return sourcesJsonResponse(issues ? { error, issues } : { error }, status);
}

/**
 * Validates the session cookie against the database (not only the proxy
 * cookie presence check). Returns a ready 401/500 response or `null` when the
 * owner session is valid.
 */
export async function requireOwnerSession(request: NextRequest): Promise<NextResponse | null> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return sourcesErrorResponse(401, "unauthorized");
  }
  try {
    const session = await validateOwnerSessionToken(token);
    if (!session) {
      return sourcesErrorResponse(401, "unauthorized");
    }
    return null;
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "sources_auth_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}

export type JsonObjectBodyResult =
  | { readonly ok: true; readonly body: JsonObject; readonly csrfToken: string | null }
  | { readonly ok: false; readonly response: NextResponse };

/**
 * Reads a JSON object body and extracts a CSRF token from the `x-csrf-token`
 * header or the `csrfToken` body field (same mechanism as the auth routes).
 */
export async function readJsonObjectBody(request: NextRequest): Promise<JsonObjectBodyResult> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return {
      ok: false,
      response: sourcesErrorResponse(400, "invalid_body", [
        { path: "", code: "invalid_body", message: "Request body must be valid JSON." },
      ]),
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      response: sourcesErrorResponse(400, "invalid_body", [
        { path: "", code: "invalid_body", message: "Request body must be a JSON object." },
      ]),
    };
  }
  const body = raw as JsonObject;
  const headerToken = request.headers.get(CSRF_HEADER_NAME);
  const bodyToken = typeof body[CSRF_FIELD_NAME] === "string" ? body[CSRF_FIELD_NAME] : null;
  return { ok: true, body, csrfToken: headerToken ?? bodyToken };
}

/** Existing CSRF protection: same-origin check plus a valid CSRF token. */
export function isCsrfValid(request: NextRequest, csrfToken: string | null): boolean {
  return isSameOrigin(request) && isCsrfTokenValid(csrfToken);
}

/** Removes the CSRF transport field before strict payload validation. */
export function withoutCsrfField(body: JsonObject): JsonObject {
  if (!Object.hasOwn(body, CSRF_FIELD_NAME)) {
    return body;
  }
  const copy: JsonObject = { ...body };
  delete copy[CSRF_FIELD_NAME];
  return copy;
}
