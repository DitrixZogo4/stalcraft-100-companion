import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { validateOwnerSessionToken } from "@/lib/auth";
import { sourcesErrorResponse } from "@/lib/sources/api";

export type CharacterOwnerResult =
  | { readonly ok: true; readonly accountId: string }
  | { readonly ok: false; readonly response: NextResponse };

export async function requireCharacterOwner(request: NextRequest): Promise<CharacterOwnerResult> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) return { ok: false, response: sourcesErrorResponse(401, "unauthorized") };
  try {
    const session = await validateOwnerSessionToken(token);
    if (!session) return { ok: false, response: sourcesErrorResponse(401, "unauthorized") };
    return { ok: true, accountId: session.account.id };
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "characters_auth_error" }));
    return { ok: false, response: sourcesErrorResponse(500, "internal") };
  }
}

export function characterValidationErrorResponse(error: string, issues: readonly {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}[]) {
  return sourcesErrorResponse(400, error, issues);
}

const CHARACTER_ERROR_STATUS: Readonly<Record<string, number>> = {
  character_not_found: 404,
  faction_not_found: 404,
  faction_already_current: 409,
  playthrough_not_found: 404,
  playthrough_already_active: 409,
  invalid_reference: 422,
  invalid_input: 400,
};

export function characterMutationErrorResponse(error: string) {
  return sourcesErrorResponse(CHARACTER_ERROR_STATUS[error] ?? 422, error);
}

export function isCharacterUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
