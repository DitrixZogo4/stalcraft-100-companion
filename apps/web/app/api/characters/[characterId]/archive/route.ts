import { NextResponse, type NextRequest } from "next/server";
import { setCharacterArchived } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { isCharacterUuid, requireCharacterOwner } from "@/lib/characters/api";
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
  const payload = withoutCsrfField(body.body);
  if (
    Object.keys(payload).length !== 1 ||
    typeof payload.archived !== "boolean"
  ) {
    return sourcesErrorResponse(400, "invalid_body");
  }
  try {
    const result = await setCharacterArchived(
      getDb(),
      owner.accountId,
      characterId,
      payload.archived,
    );
    if (!result.ok) return sourcesErrorResponse(404, result.error);
    return sourcesJsonResponse({ character: result.value }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "character_archive_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
