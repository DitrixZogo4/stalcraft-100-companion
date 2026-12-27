import { NextResponse, type NextRequest } from "next/server";
import {
  createDialogue,
  listDialogues,
  parseDialogueCreateInput,
  parseDialogueListQuery,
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
} from "@/lib/dialogues/api";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  try {
    const parsed = parseDialogueListQuery(request.nextUrl.searchParams);
    if (!parsed.success) return dialogueValidationErrorResponse("invalid_query", parsed.issues);
    return sourcesJsonResponse(await listDialogues(getDb(), parsed.data), 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "dialogues_list_error" }));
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
    const parsed = parseDialogueCreateInput(withoutCsrfField(body.body));
    if (!parsed.success) return dialogueValidationErrorResponse("invalid_body", parsed.issues);
    const result = await createDialogue(getDb(), parsed.data);
    if (!result.ok) return dialogueMutationErrorResponse(result.error);
    return sourcesJsonResponse({ dialogue: result.value }, 201, {
      Location: "/api/dialogues/" + result.value.dialogueId,
    });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "dialogue_create_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
