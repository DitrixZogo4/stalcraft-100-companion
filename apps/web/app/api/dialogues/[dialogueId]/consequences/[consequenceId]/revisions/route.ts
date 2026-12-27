import { NextResponse, type NextRequest } from "next/server";
import {
  createChoiceConsequenceRevision,
  parseChoiceConsequenceRevisionInput,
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
import {
  dialogueMutationErrorResponse,
  dialogueValidationErrorResponse,
  isDialogueUuid,
} from "@/lib/dialogues/api";

export const dynamic = "force-dynamic";
interface RouteContext {
  readonly params: Promise<{ readonly dialogueId: string; readonly consequenceId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { dialogueId, consequenceId } = await context.params;
  if (!isDialogueUuid(dialogueId) || !isDialogueUuid(consequenceId))
    return sourcesErrorResponse(400, "invalid_id");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseChoiceConsequenceRevisionInput(withoutCsrfField(body.body));
    if (!parsed.success) return dialogueValidationErrorResponse("invalid_body", parsed.issues);
    const parent = await getDb().pool.query(
      `select c.id
         from choice_consequences c
         join dialogue_options o on o.id = c.option_id
         join dialogue_nodes n on n.id = o.node_id
        where c.id = $1 and n.dialogue_id = $2
          and c.archived_at is null and o.archived_at is null and n.archived_at is null`,
      [consequenceId, dialogueId],
    );
    if (parent.rows.length === 0) return sourcesErrorResponse(404, "consequence_not_found");
    const result = await createChoiceConsequenceRevision(getDb(), consequenceId, parsed.data);
    if (!result.ok) return dialogueMutationErrorResponse(result.error);
    return sourcesJsonResponse({ revision: result.value }, 201);
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "dialogue_consequence_revision_error" }),
    );
    return sourcesErrorResponse(500, "internal");
  }
}
