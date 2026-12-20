import { NextResponse, type NextRequest } from "next/server";
import { getClaim, isValidClaimId } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import { claimsErrorResponse, claimsJsonResponse } from "@/lib/claims/api";
import { requireOwnerSession } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

interface ClaimRouteContext {
  readonly params: Promise<{ readonly claimId: string }>;
}

/**
 * Private owner-only read of one claim with its typed subject and append-only
 * evidence rows. Claims are never deleted or updated through this route.
 */
export async function GET(request: NextRequest, context: ClaimRouteContext): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) {
    return authError;
  }
  const { claimId } = await context.params;
  if (!isValidClaimId(claimId)) {
    return claimsErrorResponse(400, "invalid_id");
  }
  try {
    const claim = await getClaim(getDb(), claimId);
    if (!claim) {
      return claimsErrorResponse(404, "not_found");
    }
    return claimsJsonResponse({ claim }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claims_get_error" }));
    return claimsErrorResponse(500, "internal");
  }
}
