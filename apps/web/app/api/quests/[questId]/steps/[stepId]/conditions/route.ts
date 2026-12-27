import { NextResponse, type NextRequest } from "next/server";
import { createStepCondition, parseCreateStepConditionInput } from "@stalcraft/core";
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
  readonly params: Promise<{ readonly questId: string; readonly stepId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { questId, stepId } = await context.params;
  if (!isQuestUuid(questId) || !isQuestUuid(stepId)) return sourcesErrorResponse(400, "invalid_id");
  const parsedBody = await readJsonObjectBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  if (!isCsrfValid(request, parsedBody.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseCreateStepConditionInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) return questValidationErrorResponse("invalid_body", parsed.issues);
    const parent = await getDb().pool.query(
      "select id from quest_steps where id = $1 and quest_id = $2 and archived_at is null",
      [stepId, questId],
    );
    if (parent.rows.length === 0) return sourcesErrorResponse(404, "step_not_found");
    const result = await createStepCondition(getDb(), stepId, parsed.data);
    if (!result.ok) return questMutationErrorResponse(result.error);
    return sourcesJsonResponse({ condition: result.value }, 201);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "quest_condition_create_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
