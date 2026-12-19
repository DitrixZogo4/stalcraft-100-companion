import { NextResponse, type NextRequest } from "next/server";
import { getSourceSnapshot, isValidSnapshotId, isValidSourceId } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { requireOwnerSession, sourcesErrorResponse, sourcesJsonResponse } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

interface SourceSnapshotDetailRouteContext {
  readonly params: Promise<{ readonly sourceId: string; readonly snapshotId: string }>;
}

/**
 * Read-only snapshot detail. A snapshot is returned only when it belongs to
 * the requested source; otherwise 404 (no IDOR). The preview is bounded and
 * raw storage keys are never exposed.
 */
export async function GET(
  request: NextRequest,
  context: SourceSnapshotDetailRouteContext,
): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) {
    return authError;
  }
  const { sourceId, snapshotId } = await context.params;
  if (!isValidSourceId(sourceId) || !isValidSnapshotId(snapshotId)) {
    return sourcesErrorResponse(400, "invalid_id");
  }
  try {
    const snapshot = await getSourceSnapshot(getDb(), sourceId, snapshotId);
    if (!snapshot) {
      return sourcesErrorResponse(404, "not_found");
    }
    return sourcesJsonResponse({ snapshot }, 200);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "sources_snapshot_detail_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
