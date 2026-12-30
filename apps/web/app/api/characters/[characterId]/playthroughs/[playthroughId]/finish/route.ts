import { NextResponse, type NextRequest } from "next/server";
import { finishPlaythrough } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  characterMutationErrorResponse,
  isCharacterUuid,
  requireCharacterOwner,
} from "@/lib/characters/api";
import {
  isCsrfValid,
  readJsonObjectBody,
  sourcesErrorResponse,
  sourcesJsonResponse,
  withoutCsrfField,
} from "@/lib/sources/api";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly characterId: string; readonly playthroughId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const owner = await requireCharacterOwner(request);
  if (!owner.ok) return owner.response;
  const { characterId, playthroughId } = await context.params;
  if (!isCharacterUuid(characterId) || !isCharacterUuid(playthroughId)) {
    return sourcesErrorResponse(400, "invalid_character_id");
  }
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (Object.keys(withoutCsrfField(body.body)).length > 0) {
    return sourcesErrorResponse(400, "invalid_body");
  }
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const result = await finishPlaythrough(
      getDb(),
      owner.accountId,
      characterId,
      playthroughId,
    );
    if (!result.ok) return characterMutationErrorResponse(result.error);
    return sourcesJsonResponse({ playthrough: result.value }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "playthrough_finish_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
