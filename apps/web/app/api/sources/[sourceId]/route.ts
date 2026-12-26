import { NextResponse, type NextRequest } from "next/server";
import { getSource, isValidSourceId, parseUpdateSourceInput, updateSource } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  isCsrfValid,
  readJsonObjectBody,
  requireOwnerSession,
  sourcesErrorResponse,
  sourcesJsonResponse,
  withoutCsrfField,
} from "@/lib/sources/api";

export const dynamic = "force-dynamic";

interface SourceRouteContext {
  readonly params: Promise<{ readonly sourceId: string }>;
}

export async function GET(
  request: NextRequest,
  context: SourceRouteContext,
): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) {
    return authError;
  }
  const { sourceId } = await context.params;
  if (!isValidSourceId(sourceId)) {
    return sourcesErrorResponse(400, "invalid_id");
  }
  try {
    const source = await getSource(getDb(), sourceId);
    if (!source) {
      return sourcesErrorResponse(404, "not_found");
    }
    return sourcesJsonResponse({ source }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "sources_get_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}

/**
 * Updates editable fields of an ordinary source. System fields are rejected by
 * validation, protected seed sources are rejected with 409 `protected_source`,
 * and sources are never physically deleted (deactivate via `isActive: false`).
 */
export async function PATCH(
  request: NextRequest,
  context: SourceRouteContext,
): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) {
    return authError;
  }
  const parsedBody = await readJsonObjectBody(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  if (!isCsrfValid(request, parsedBody.csrfToken)) {
    return sourcesErrorResponse(403, "csrf");
  }
  const { sourceId } = await context.params;
  if (!isValidSourceId(sourceId)) {
    return sourcesErrorResponse(400, "invalid_id");
  }
  try {
    const parsed = parseUpdateSourceInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) {
      return sourcesErrorResponse(400, "invalid_body", parsed.issues);
    }
    const result = await updateSource(getDb(), sourceId, parsed.data);
    if (!result.ok) {
      if (result.error === "not_found") {
        return sourcesErrorResponse(404, "not_found");
      }
      return sourcesErrorResponse(409, result.error);
    }
    return sourcesJsonResponse({ source: result.source }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "sources_update_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
