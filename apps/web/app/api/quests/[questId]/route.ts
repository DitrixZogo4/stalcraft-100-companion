import { NextResponse, type NextRequest } from "next/server";
import { getQuest } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { requireOwnerSession, sourcesErrorResponse, sourcesJsonResponse } from "@/lib/sources/api";
import { isQuestUuid } from "@/lib/quests/api";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly questId: string }>;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) return authError;
  const { questId } = await context.params;
  if (!isQuestUuid(questId)) return sourcesErrorResponse(400, "invalid_quest_id");
  try {
    const quest = await getQuest(getDb(), questId);
    if (!quest) return sourcesErrorResponse(404, "quest_not_found");
    return sourcesJsonResponse({ quest }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "quest_read_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
