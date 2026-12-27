import { NextResponse, type NextRequest } from "next/server";
import { createDialogueOptionRecommendation, parseDialogueOptionRecommendationInput } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  isCsrfValid, readJsonObjectBody, requireOwnerSession,
  sourcesErrorResponse, sourcesJsonResponse, withoutCsrfField,
} from "@/lib/sources/api";
import { dialogueMutationErrorResponse, dialogueValidationErrorResponse, isDialogueUuid } from "@/lib/dialogues/api";

export const dynamic = "force-dynamic";
interface RouteContext { readonly params: Promise<{ readonly optionId: string }> }

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { optionId } = await context.params;
  if (!isDialogueUuid(optionId)) return sourcesErrorResponse(400, "invalid_id");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseDialogueOptionRecommendationInput(withoutCsrfField(body.body));
    if (!parsed.success) return dialogueValidationErrorResponse("invalid_body", parsed.issues);
    const result = await createDialogueOptionRecommendation(getDb(), optionId, parsed.data);
    if (!result.ok) return dialogueMutationErrorResponse(result.error);
    return sourcesJsonResponse({ recommendation: result.value }, 201);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "dialogue_recommendation_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
