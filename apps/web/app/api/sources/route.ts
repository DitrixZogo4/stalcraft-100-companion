import { NextResponse, type NextRequest } from "next/server";
import {
  createSource,
  listSources,
  parseCreateSourceInput,
  parseSourcesListQuery,
} from "@stalcraft/core";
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

/**
 * Private owner-only registry listing with bounded pagination and search.
 * Query parameters: search (<=100 chars over code/title), status
 * (all|active|inactive), page (1..10000), pageSize (1..100).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) {
    return authError;
  }
  try {
    const parsed = parseSourcesListQuery(request.nextUrl.searchParams);
    if (!parsed.success) {
      return sourcesErrorResponse(400, "invalid_query", parsed.issues);
    }
    const page = await listSources(getDb(), parsed.data);
    return sourcesJsonResponse(page, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "sources_list_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}

/**
 * Creates a registry source in the safe inactive state. Never schedules or
 * triggers polling and never creates monitor jobs.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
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
  try {
    const parsed = parseCreateSourceInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) {
      return sourcesErrorResponse(400, "invalid_body", parsed.issues);
    }
    const result = await createSource(getDb(), parsed.data);
    if (!result.ok) {
      return sourcesErrorResponse(409, result.error);
    }
    return sourcesJsonResponse({ source: result.source }, 201, {
      Location: `/api/sources/${result.source.id}`,
    });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "sources_create_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
