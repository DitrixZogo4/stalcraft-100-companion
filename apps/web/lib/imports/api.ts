import { NextResponse, type NextRequest } from "next/server";
import { CSRF_FIELD_NAME, CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { CLAIM_IMPORT_MAX_FILE_BYTES, type ClaimImportIssue } from "@stalcraft/core";
import { validateSessionToken } from "../auth";

/** Private owner imports API responses must never be cached. */
export const IMPORTS_NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

/**
 * Upper bound for the JSON request envelope `{ format, content }` in bytes.
 * The import file itself is limited to 256 KiB (`CLAIM_IMPORT_MAX_FILE_BYTES`,
 * enforced by the core parser); JSON-escaping that content into a string can
 * grow it up to ~3x, so the envelope limit is 3x the file limit. Oversized
 * requests are rejected with 413 before parsing.
 */
export const IMPORTS_MAX_BODY_BYTES = CLAIM_IMPORT_MAX_FILE_BYTES * 3;

export type ImportsJsonObject = Record<string, unknown>;

export function importsJsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { ...IMPORTS_NO_STORE_HEADERS, ...headers },
  });
}

export function importsErrorResponse(
  status: number,
  error: string,
  issues?: readonly ClaimImportIssue[],
): NextResponse {
  return importsJsonResponse(issues ? { error, issues } : { error }, status);
}

export type ImportsOwnerSessionResult =
  | { readonly ok: true; readonly accountId: string }
  | { readonly ok: false; readonly response: NextResponse };

/**
 * Validates the owner session cookie against the database (not only the proxy
 * cookie presence check). Both import endpoints are owner-only.
 */
export async function requireImportsOwnerSession(
  request: NextRequest,
): Promise<ImportsOwnerSessionResult> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return { ok: false, response: importsErrorResponse(401, "unauthorized") };
  }
  try {
    const session = await validateSessionToken(token);
    if (!session) {
      return { ok: false, response: importsErrorResponse(401, "unauthorized") };
    }
    return { ok: true, accountId: session.account.id };
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "imports_auth_error" }));
    return { ok: false, response: importsErrorResponse(500, "internal") };
  }
}

function invalidBodyResponse(message: string): NextResponse {
  return importsErrorResponse(400, "invalid_body", [{ path: "", code: "invalid_body", message }]);
}

function payloadTooLargeResponse(): NextResponse {
  return importsErrorResponse(413, "payload_too_large");
}

export type ImportsJsonBodyResult =
  | { readonly ok: true; readonly body: ImportsJsonObject; readonly csrfToken: string | null }
  | { readonly ok: false; readonly response: NextResponse };

/**
 * Reads a size-limited JSON object body and extracts the CSRF token from the
 * `x-csrf-token` header or the `csrfToken` body field (same mechanism as the
 * sources, claims and auth routes). Oversized bodies are rejected with 413
 * before JSON parsing.
 */
export async function readImportsJsonObjectBody(
  request: NextRequest,
): Promise<ImportsJsonBodyResult> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > IMPORTS_MAX_BODY_BYTES) {
      return { ok: false, response: payloadTooLargeResponse() };
    }
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: invalidBodyResponse("Request body could not be read.") };
  }
  if (new TextEncoder().encode(text).length > IMPORTS_MAX_BODY_BYTES) {
    return { ok: false, response: payloadTooLargeResponse() };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return {
      ok: false,
      response: invalidBodyResponse("Request body must be valid JSON."),
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      response: invalidBodyResponse("Request body must be a JSON object."),
    };
  }

  const body = raw as ImportsJsonObject;
  const headerToken = request.headers.get(CSRF_HEADER_NAME);
  const bodyToken = typeof body[CSRF_FIELD_NAME] === "string" ? body[CSRF_FIELD_NAME] : null;
  return { ok: true, body, csrfToken: headerToken ?? bodyToken };
}
