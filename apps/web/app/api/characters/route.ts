import { NextResponse, type NextRequest } from "next/server";
import { createCharacter, listCharacters, parseCharacterCreateInput } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  characterMutationErrorResponse,
  characterValidationErrorResponse,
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

export async function GET(request: NextRequest): Promise<NextResponse> {
  const owner = await requireCharacterOwner(request);
  if (!owner.ok) return owner.response;
  try {
    const includeArchived = request.nextUrl.searchParams.get("archived") === "true";
    return sourcesJsonResponse(
      { items: await listCharacters(getDb(), owner.accountId, includeArchived) },
      200,
    );
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "characters_list_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const owner = await requireCharacterOwner(request);
  if (!owner.ok) return owner.response;
  const body = await readJsonObjectBody(request);
  if (!body.ok) return body.response;
  if (!isCsrfValid(request, body.csrfToken)) return sourcesErrorResponse(403, "csrf");
  try {
    const parsed = parseCharacterCreateInput(withoutCsrfField(body.body));
    if (!parsed.success) return characterValidationErrorResponse("invalid_body", parsed.issues);
    const result = await createCharacter(getDb(), owner.accountId, parsed.data);
    if (!result.ok) return characterMutationErrorResponse(result.error);
    return sourcesJsonResponse({ character: result.value }, 201, {
      Location: "/api/characters/" + result.value.id,
    });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "character_create_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
