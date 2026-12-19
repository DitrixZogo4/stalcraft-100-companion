import { NextResponse, type NextRequest } from "next/server";
import { isValidSourceId, listSourceSnapshots, parseSourceSnapshotsQuery } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { requireOwnerSession, sourcesErrorResponse, sourcesJsonResponse } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

interface SourceSnapshotsRouteContext {
  readonly params: Promise<{ readonly sourceId: string }>;
}

/**
 * Read-only paginated history of `source_snapshots` for one source, newest
 * first. Snapshots are append-only and never expose raw storage keys.
 */
export async function GET(
  request: NextRequest,
  context: SourceSnapshotsRouteContext,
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
    const parsed = parseSourceSnapshotsQuery(request.nextUrl.searchParams);
    if (!parsed.success) {
      return sourcesErrorResponse(400, "invalid_query", parsed.issues);
    }
    const result = await listSourceSnapshots(getDb(), sourceId, parsed.data);
    if (!result.ok) {
      return sourcesErrorResponse(404, "not_found");
    }
    return sourcesJsonResponse(result.page, 200);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "sources_snapshots_list_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
