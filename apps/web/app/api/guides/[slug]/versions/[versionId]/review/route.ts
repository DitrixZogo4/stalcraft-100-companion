import { NextResponse, type NextRequest } from "next/server";
import { submitGuideVersionForReview, listGuideVersions } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  isCsrfValid,
  readJsonObjectBody,
  requireOwnerSession,
  sourcesErrorResponse,
  sourcesJsonResponse,
} from "@/lib/sources/api";
import { guideMutationErrorResponse, isGuideSlug, isGuideUuid } from "@/lib/guides/api";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly slug: string; readonly versionId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { slug, versionId } = await context.params;
  if (!isGuideSlug(slug)) return sourcesErrorResponse(400, "invalid_guide_slug");
  if (!isGuideUuid(versionId)) return sourcesErrorResponse(400, "invalid_version_id");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const history = await listGuideVersions(getDb(), slug);
    if (!history) return sourcesErrorResponse(404, "guide_not_found");
    const versionExists = history.versions.some((version) => {
      // The service only exposes the version number in history. Read the owner
      // endpoint's exact version snapshot below to verify ID-to-slug binding.
      return version.id === versionId;
    });
    if (!versionExists) return sourcesErrorResponse(404, "guide_version_not_found");
    const result = await submitGuideVersionForReview(getDb(), history.guideId, versionId);
    if (!result.ok) return guideMutationErrorResponse(result.error);
    return sourcesJsonResponse({ version: result.value }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "guide_version_review_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
