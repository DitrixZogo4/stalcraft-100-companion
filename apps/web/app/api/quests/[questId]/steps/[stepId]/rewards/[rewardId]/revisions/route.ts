import { NextResponse, type NextRequest } from "next/server";
import { createStepRewardRevision, parseStepRewardRevisionInput } from "@stalcraft/core";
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
    readonly rewardId: string;
  }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { questId, stepId, rewardId } = await context.params;
  if (![questId, stepId, rewardId].every(isQuestUuid))
    return sourcesErrorResponse(400, "invalid_id");
  const parsedBody = await readJsonObjectBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  if (!isCsrfValid(request, parsedBody.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseStepRewardRevisionInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) return questValidationErrorResponse("invalid_body", parsed.issues);
    const parent = await getDb().pool.query(
      `select sr.id
         from step_rewards sr
         join quest_steps qs on qs.id = sr.step_id
        where sr.id = $1 and sr.step_id = $2 and qs.quest_id = $3
          and sr.archived_at is null and qs.archived_at is null`,
      [rewardId, stepId, questId],
    );
    if (parent.rows.length === 0) return sourcesErrorResponse(404, "reward_not_found");
    const result = await createStepRewardRevision(getDb(), rewardId, parsed.data);
    if (!result.ok) return questMutationErrorResponse(result.error);
    return sourcesJsonResponse({ revision: result.value }, 201);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "quest_reward_revision_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
