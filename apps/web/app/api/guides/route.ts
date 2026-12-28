import { NextResponse, type NextRequest } from "next/server";
import { createGuide, listGuides, parseGuideCreateInput } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  isCsrfValid,
  readJsonObjectBody,
  requireOwnerSession,
  sourcesErrorResponse,
  sourcesJsonResponse,
  withoutCsrfField,
} from "@/lib/sources/api";
import { guideMutationErrorResponse, guideValidationErrorResponse } from "@/lib/guides/api";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  try {
    return sourcesJsonResponse({ items: await listGuides(getDb()) }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "guides_list_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseGuideCreateInput(withoutCsrfField(body.body));
    if (!parsed.success) return guideValidationErrorResponse("invalid_body", parsed.issues);
    const created = await createGuide(getDb(), parsed.data);
    if (!created.ok) return guideMutationErrorResponse(created.error);
    return sourcesJsonResponse({ guide: created.value }, 201, {
      Location: "/api/guides/" + created.value.slug + "/versions",
    });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "guides_create_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
