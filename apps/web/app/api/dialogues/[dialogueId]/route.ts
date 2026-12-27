import { NextResponse, type NextRequest } from "next/server";
import { getDialogue } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { requireOwnerSession, sourcesErrorResponse, sourcesJsonResponse } from "@/lib/sources/api";
import { isDialogueUuid } from "@/lib/dialogues/api";

export const dynamic = "force-dynamic";
interface RouteContext {
  readonly params: Promise<{ readonly dialogueId: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { dialogueId } = await context.params;
  if (!isDialogueUuid(dialogueId)) return sourcesErrorResponse(400, "invalid_dialogue_id");
  try {
    const dialogue = await getDialogue(getDb(), dialogueId);
    if (!dialogue) return sourcesErrorResponse(404, "dialogue_not_found");
    return sourcesJsonResponse({ dialogue }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "dialogue_read_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
