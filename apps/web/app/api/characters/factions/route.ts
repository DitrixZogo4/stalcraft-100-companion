import { NextRequest, NextResponse } from "next/server";
import { listCharacterFactionOptions } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { requireCharacterOwner } from "@/lib/characters/api";
import { sourcesErrorResponse, sourcesJsonResponse } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const owner = await requireCharacterOwner(request);
  if (!owner.ok) return owner.response;
  try {
    return sourcesJsonResponse({ items: await listCharacterFactionOptions(getDb()) }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "character_factions_list_error" }));
    return sourcesErrorResponse(500, "internal");
  }
}
