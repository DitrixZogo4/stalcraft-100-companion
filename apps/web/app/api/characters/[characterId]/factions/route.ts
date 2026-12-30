import { NextResponse, type NextRequest } from "next/server";
import { parseCharacterFactionInput, selectCharacterFaction } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  characterMutationErrorResponse,
  characterValidationErrorResponse,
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
  readonly params: Promise<{ readonly characterId: string }>;
}

export async function POST(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const owner = await requireCharacterOwner(request);
  if (!owner.ok) return owner.response;
  const { characterId } = await context.params;
  if (!isCharacterUuid(characterId)) return sourcesErrorResponse(400, "invalid_character_id");
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseCharacterFactionInput(withoutCsrfField(body.body));
    if (!parsed.success) return characterValidationErrorResponse("invalid_body", parsed.issues);
    const result = await selectCharacterFaction(
      getDb(),
      owner.accountId,
      characterId,
      parsed.data,
    );
    if (!result.ok) return characterMutationErrorResponse(result.error);
    return sourcesJsonResponse({ faction: result.value }, 201);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "character_faction_select_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
