import { NextResponse, type NextRequest } from "next/server";
import { createQuestEdgeRevision, parseQuestEdgeRevisionInput } from "@stalcraft/core";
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
  readonly params: Promise<{ readonly questId: string; readonly edgeId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { questId, edgeId } = await context.params;
  if (!isQuestUuid(questId) || !isQuestUuid(edgeId)) return sourcesErrorResponse(400, "invalid_id");
  const parsedBody = await readJsonObjectBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  if (!isCsrfValid(request, parsedBody.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseQuestEdgeRevisionInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) return questValidationErrorResponse("invalid_body", parsed.issues);
    const parent = await getDb().pool.query(
      "select id from quest_edges where id = $1 and from_quest_id = $2 and archived_at is null",
      [edgeId, questId],
    );
    if (parent.rows.length === 0) return sourcesErrorResponse(404, "edge_not_found");
    const result = await createQuestEdgeRevision(getDb(), edgeId, parsed.data);
    if (!result.ok) return questMutationErrorResponse(result.error);
    return sourcesJsonResponse({ revision: result.value }, 201);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "quest_edge_revision_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
