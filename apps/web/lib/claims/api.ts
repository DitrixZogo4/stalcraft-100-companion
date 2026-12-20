import { NextResponse, type NextRequest } from "next/server";
import { CSRF_FIELD_NAME, CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";
import type { ClaimErrorCode, ClaimValidationIssue } from "@stalcraft/core";
import { validateSessionToken } from "../auth";

/** Private owner claims API responses must never be cached. */
export const CLAIMS_NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

/**
 * Upper bound for a claims request body (bytes). It covers the largest valid
 * payload (bounded evidence list and text lengths from core validation) while
 * protecting the route from oversized requests before parsing.
 */
export const CLAIMS_MAX_BODY_BYTES = 256 * 1024;

export type ClaimsJsonObject = Record<string, unknown>;

export function claimsJsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { ...CLAIMS_NO_STORE_HEADERS, ...headers },
  });
}

export function claimsErrorResponse(
  status: number,
  error: string,
  issues?: readonly ClaimValidationIssue[],
): NextResponse {
  return claimsJsonResponse(issues ? { error, issues } : { error }, status);
}

/**
 * Maps a core claims domain error to a stable HTTP status. `not_found` is a
 * missing route resource (404); every other error is a conflict between the
 * request and the current database state (409): missing or mismatched source,
 * snapshot or typed revision, manual_owner_observation evidence rules,
 * confidence evidence policy, evidence ids that do not belong to the claim,
 * the per-claim evidence limit and an unknown reviewer account. Creation with
 * a confidence above `unconfirmed` is rejected earlier by core validation as
 * `400 invalid_body` with issue code `confidence_review_required`.
 */
export function claimErrorStatus(error: ClaimErrorCode): number {
  return error === "not_found" ? 404 : 409;
}

export type ClaimsOwnerSessionResult =
  | { readonly ok: true; readonly accountId: string }
  | { readonly ok: false; readonly response: NextResponse };

/**
 * Validates the owner session cookie against the database and returns the
 * trusted account id for server-managed audit/review fields. The account id is
 * never read from the request body.
 */
export async function requireClaimsOwnerSession(
  request: NextRequest,
): Promise<ClaimsOwnerSessionResult> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return { ok: false, response: claimsErrorResponse(401, "unauthorized") };
  }
  try {
    const session = await validateSessionToken(token);
    if (!session) {
      return { ok: false, response: claimsErrorResponse(401, "unauthorized") };
    }
    return { ok: true, accountId: session.account.id };
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claims_auth_error" }));
    return { ok: false, response: claimsErrorResponse(500, "internal") };
  }
}

export function claimsMutationErrorResponse(error: ClaimErrorCode): NextResponse {
  return claimsErrorResponse(claimErrorStatus(error), error);
}

function invalidBodyResponse(message: string): NextResponse {
  return claimsErrorResponse(400, "invalid_body", [{ path: "", code: "invalid_body", message }]);
}

function payloadTooLargeResponse(): NextResponse {
  return claimsErrorResponse(413, "payload_too_large");
}

export type ClaimsJsonBodyResult =
  | { readonly ok: true; readonly body: ClaimsJsonObject; readonly csrfToken: string | null }
  | { readonly ok: false; readonly response: NextResponse };

/**
 * Reads a size-limited JSON object body and extracts the CSRF token from the
 * `x-csrf-token` header or the `csrfToken` body field (same mechanism as the
 * sources and auth routes). Oversized bodies are rejected with 413 before
 * JSON parsing.
 */
export async function readClaimsJsonObjectBody(
  request: NextRequest,
): Promise<ClaimsJsonBodyResult> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > CLAIMS_MAX_BODY_BYTES) {
      return { ok: false, response: payloadTooLargeResponse() };
    }
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: invalidBodyResponse("Request body could not be read.") };
  }
  if (new TextEncoder().encode(text).length > CLAIMS_MAX_BODY_BYTES) {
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

  const body = raw as ClaimsJsonObject;
  const headerToken = request.headers.get(CSRF_HEADER_NAME);
  const bodyToken = typeof body[CSRF_FIELD_NAME] === "string" ? body[CSRF_FIELD_NAME] : null;
  return { ok: true, body, csrfToken: headerToken ?? bodyToken };
}
