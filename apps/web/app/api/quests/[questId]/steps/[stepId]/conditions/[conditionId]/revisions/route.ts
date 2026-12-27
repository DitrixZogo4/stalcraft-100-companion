import { NextResponse, type NextRequest } from "next/server";
import { createStepConditionRevision, parseStepConditionRevisionInput } from "@stalcraft/core";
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
  readonly params: Promise<{
    readonly questId: string;
    readonly stepId: string;
    readonly conditionId: string;
  }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { questId, stepId, conditionId } = await context.params;
  if (![questId, stepId, conditionId].every(isQuestUuid))
    return sourcesErrorResponse(400, "invalid_id");
  const parsedBody = await readJsonObjectBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  if (!isCsrfValid(request, parsedBody.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseStepConditionRevisionInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) return questValidationErrorResponse("invalid_body", parsed.issues);
    const parent = await getDb().pool.query(
      `select sc.id
         from step_conditions sc
         join quest_steps qs on qs.id = sc.step_id
        where sc.id = $1 and sc.step_id = $2 and qs.quest_id = $3
          and sc.archived_at is null and qs.archived_at is null`,
      [conditionId, stepId, questId],
    );
    if (parent.rows.length === 0) return sourcesErrorResponse(404, "condition_not_found");
    const result = await createStepConditionRevision(getDb(), conditionId, parsed.data);
    if (!result.ok) return questMutationErrorResponse(result.error);
    return sourcesJsonResponse({ revision: result.value }, 201);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "quest_condition_revision_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
