import { NextResponse, type NextRequest } from "next/server";
import { createDialogueOptionRevision, parseDialogueOptionRevisionInput } from "@stalcraft/core";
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
  readonly params: Promise<{ readonly dialogueId: string; readonly optionId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { dialogueId, optionId } = await context.params;
  if (!isDialogueUuid(dialogueId) || !isDialogueUuid(optionId))
    return sourcesErrorResponse(400, "invalid_id");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseDialogueOptionRevisionInput(withoutCsrfField(body.body));
    if (!parsed.success) return dialogueValidationErrorResponse("invalid_body", parsed.issues);
    const parent = await getDb().pool.query(
      `select o.id from dialogue_options o
         join dialogue_nodes n on n.id = o.node_id
        where o.id = $1 and n.dialogue_id = $2 and o.archived_at is null and n.archived_at is null`,
      [optionId, dialogueId],
    );
    if (parent.rows.length === 0) return sourcesErrorResponse(404, "option_not_found");
    const result = await createDialogueOptionRevision(getDb(), optionId, parsed.data);
    if (!result.ok) return dialogueMutationErrorResponse(result.error);
    return sourcesJsonResponse({ revision: result.value }, 201);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "dialogue_option_revision_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
