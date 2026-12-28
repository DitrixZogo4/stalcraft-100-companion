import { NextResponse, type NextRequest } from "next/server";
import { getGuideVersionSnapshot } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { requireOwnerSession, sourcesErrorResponse, sourcesJsonResponse } from "@/lib/sources/api";
import { isGuideSlug } from "@/lib/guides/api";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly slug: string; readonly versionNo: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { slug, versionNo: rawVersionNo } = await context.params;
  if (!isGuideSlug(slug)) return sourcesErrorResponse(400, "invalid_guide_slug");
  if (!/^[1-9]\d{0,7}$/.test(rawVersionNo)) return sourcesErrorResponse(400, "invalid_version_no");
  const versionNo = Number(rawVersionNo);
  try {
    const snapshot = await getGuideVersionSnapshot(getDb(), slug, versionNo, true);
    if (!snapshot) return sourcesErrorResponse(404, "guide_version_not_found");
    return sourcesJsonResponse(snapshot, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "guide_version_read_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
