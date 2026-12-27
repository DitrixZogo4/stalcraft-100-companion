import { NextResponse, type NextRequest } from "next/server";
import {
  createQuest,
  defaultQuestListQuery,
  listQuests,
  parseCreateQuestInput,
  parseQuestListQuery,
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
import { questMutationErrorResponse, questValidationErrorResponse } from "@/lib/quests/api";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  try {
    const parsed = parseQuestListQuery(request.nextUrl.searchParams);
    if (!parsed.success) return questValidationErrorResponse("invalid_query", parsed.issues);
    return sourcesJsonResponse(await listQuests(getDb(), parsed.data), 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "quests_list_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const parsedBody = await readJsonObjectBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  if (!isCsrfValid(request, parsedBody.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseCreateQuestInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) return questValidationErrorResponse("invalid_body", parsed.issues);
    const result = await createQuest(getDb(), parsed.data);
    if (!result.ok) return questMutationErrorResponse(result.error);
    return sourcesJsonResponse({ quest: result.value }, 201, {
      Location: "/api/quests/" + result.value.id,
    });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "quests_create_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
