import { NextResponse, type NextRequest } from "next/server";
import { createQuestRevision, parseQuestRevisionInput } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  isCsrfValid,
  readJsonObjectBody,
  requireOwnerSession,
  sourcesErrorResponse,
  sourcesJsonResponse,
  withoutCsrfField,
} from "@/lib/sources/api";
import {
  isQuestUuid,
  questMutationErrorResponse,
  questValidationErrorResponse,
} from "@/lib/quests/api";

export const dynamic = "force-dynamic";
interface RouteContext {
  readonly params: Promise<{ readonly questId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { questId } = await context.params;
  if (!isQuestUuid(questId)) return sourcesErrorResponse(400, "invalid_quest_id");
  const parsedBody = await readJsonObjectBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  if (!isCsrfValid(request, parsedBody.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseQuestRevisionInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) return questValidationErrorResponse("invalid_body", parsed.issues);
    const result = await createQuestRevision(getDb(), questId, parsed.data);
    if (!result.ok) return questMutationErrorResponse(result.error);
    return sourcesJsonResponse({ revision: result.value }, 201);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "quest_revision_create_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
