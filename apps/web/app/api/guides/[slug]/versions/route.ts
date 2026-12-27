import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import {
  createGuideDraftVersion,
  listGuideVersions,
  parseGuideDraftVersionInput,
} from "@stalcraft/core";
import { getDb, validateOwnerSessionToken } from "@/lib/auth";
import {
  isCsrfValid,
  readJsonObjectBody,
  requireOwnerSession,
  sourcesErrorResponse,
  sourcesJsonResponse,
  withoutCsrfField,
} from "@/lib/sources/api";
import {
  guideMutationErrorResponse,
  guideValidationErrorResponse,
  isGuideSlug,
} from "@/lib/guides/api";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly slug: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { slug } = await context.params;
  if (!isGuideSlug(slug)) return sourcesErrorResponse(400, "invalid_guide_slug");
  try {
    const history = await listGuideVersions(getDb(), slug);
    if (!history) return sourcesErrorResponse(404, "guide_not_found");
    return sourcesJsonResponse(history, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "guide_versions_list_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { slug } = await context.params;
  if (!isGuideSlug(slug)) return sourcesErrorResponse(400, "invalid_guide_slug");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseGuideDraftVersionInput(withoutCsrfField(body.body));
    if (!parsed.success) return guideValidationErrorResponse("invalid_body", parsed.issues);
    const history = await listGuideVersions(getDb(), slug);
    if (!history) return sourcesErrorResponse(404, "guide_not_found");
    const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
    const session = await validateOwnerSessionToken(token);
    if (!session) return sourcesErrorResponse(401, "unauthorized");
    const result = await createGuideDraftVersion(
      getDb(),
      history.guideId,
      parsed.data,
      session.account.id,
    );
    if (!result.ok) return guideMutationErrorResponse(result.error);
    return sourcesJsonResponse({ version: result.value }, 201, {
      Location: "/api/guides/" + slug + "/versions",
    });
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "guide_version_create_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
