import { NextResponse, type NextRequest } from "next/server";
import { createDialogueNodeRevision, parseDialogueNodeRevisionInput } from "@stalcraft/core";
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
  dialogueMutationErrorResponse,
  dialogueValidationErrorResponse,
  isDialogueUuid,
} from "@/lib/dialogues/api";

export const dynamic = "force-dynamic";
interface RouteContext {
  readonly params: Promise<{ readonly dialogueId: string; readonly nodeId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { dialogueId, nodeId } = await context.params;
  if (!isDialogueUuid(dialogueId) || !isDialogueUuid(nodeId))
    return sourcesErrorResponse(400, "invalid_id");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseDialogueNodeRevisionInput(withoutCsrfField(body.body));
    if (!parsed.success) return dialogueValidationErrorResponse("invalid_body", parsed.issues);
    const parent = await getDb().pool.query(
      "select id from dialogue_nodes where id = $1 and dialogue_id = $2 and archived_at is null",
      [nodeId, dialogueId],
    );
    if (parent.rows.length === 0) return sourcesErrorResponse(404, "node_not_found");
    const result = await createDialogueNodeRevision(getDb(), nodeId, parsed.data);
    if (!result.ok) return dialogueMutationErrorResponse(result.error);
    return sourcesJsonResponse({ revision: result.value }, 201);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "dialogue_node_revision_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
