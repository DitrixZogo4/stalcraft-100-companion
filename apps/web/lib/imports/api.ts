import { NextResponse, type NextRequest } from "next/server";
import { CSRF_FIELD_NAME, CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { CLAIM_IMPORT_MAX_FILE_BYTES, type ClaimImportIssue } from "@stalcraft/core";
import { validateOwnerSessionToken } from "../auth";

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
 * cookie presence check). Import endpoints are owner-only. The single-owner account invariant is checked server-side.
 */
export async function requireImportsOwnerSession(
  request: NextRequest,
): Promise<ImportsOwnerSessionResult> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return { ok: false, response: importsErrorResponse(401, "unauthorized") };
  }
  try {
    const session = await validateOwnerSessionToken(token);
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

async function cancelBodyReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // The stream may already be errored or closed; nothing left to cancel.
  }
}

/**
 * Reads a size-limited JSON object body and extracts the CSRF token from the
 * `x-csrf-token` header or the `csrfToken` body field (same mechanism as the
 * sources, claims and auth routes).
 *
 * The body is streamed and counted in actual received bytes
 * (`Uint8Array.byteLength`) while it arrives: as soon as the running total
 * exceeds `IMPORTS_MAX_BODY_BYTES`, the reader is cancelled immediately and
 * 413 `payload_too_large` is returned. The body is never buffered or decoded
 * before that check, so a chunked request without `Content-Length` cannot
 * make the server hold more than the limit in memory. The declared
 * `Content-Length` header is only an early rejection optimization. Only after
 * the bounded read finishes is the body decoded as strict UTF-8 and parsed as
 * JSON.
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

  const stream = request.body;
  if (stream === null) {
    return {
      ok: false,
      response: invalidBodyResponse("Request body must be valid JSON."),
    };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > IMPORTS_MAX_BODY_BYTES) {
        // Stop pulling chunks from the client at once: the limit is checked
        // on the running byte count, before any buffering beyond the limit.
        await cancelBodyReader(reader);
        return { ok: false, response: payloadTooLargeResponse() };
      }
      chunks.push(value);
    }
  } catch {
    await cancelBodyReader(reader);
    return { ok: false, response: invalidBodyResponse("Request body could not be read.") };
  } finally {
    reader.releaseLock();
  }

  let text: string;
  try {
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    return {
      ok: false,
      response: invalidBodyResponse("Request body must be valid UTF-8 JSON."),
    };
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
