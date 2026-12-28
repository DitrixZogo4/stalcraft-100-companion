import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { listGuideVersions, publishGuideVersion } from "@stalcraft/core";
import { getDb, validateOwnerSessionToken } from "@/lib/auth";
import {
  isCsrfValid,
  readJsonObjectBody,
  requireOwnerSession,
  sourcesErrorResponse,
  sourcesJsonResponse,
} from "@/lib/sources/api";
import { guideMutationErrorResponse, isGuideSlug } from "@/lib/guides/api";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly slug: string; readonly versionNo: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { slug, versionNo: rawVersionNo } = await context.params;
  if (!isGuideSlug(slug)) return sourcesErrorResponse(400, "invalid_guide_slug");
  if (!/^[1-9]\\d{0,7}$/.test(rawVersionNo)) return sourcesErrorResponse(400, "invalid_version_no");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const history = await listGuideVersions(getDb(), slug);
    if (!history) return sourcesErrorResponse(404, "guide_not_found");
    const version = history.versions.find((item) => item.versionNo === Number(rawVersionNo));
    if (!version) return sourcesErrorResponse(404, "guide_version_not_found");
    const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
    const session = await validateOwnerSessionToken(token);
    if (!session) return sourcesErrorResponse(401, "unauthorized");
    const result = await publishGuideVersion(
      getDb(),
      history.guideId,
      version.id,
      session.account.id,
    );
    if (!result.ok) return guideMutationErrorResponse(result.error);
    return sourcesJsonResponse({ version: result.value }, 200);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "guide_version_publish_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
