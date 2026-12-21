import { NextResponse, type NextRequest } from "next/server";
import { isValidClaimId, listClaimHistory, parseClaimHistoryQuery } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  claimsErrorResponse,
  claimsJsonResponse,
  requireClaimsOwnerSession,
} from "@/lib/claims/api";

export const dynamic = "force-dynamic";

interface ClaimHistoryRouteContext {
  readonly params: Promise<{ readonly claimId: string }>;
}

/**
 * T-203: private owner-only, bounded (newest-first) history of claim review
 * decisions from `claim_history`. History is append-only; this route is
 * read-only and never exposes audit internals, secrets or raw storage keys.
 */
export async function GET(
  request: NextRequest,
  context: ClaimHistoryRouteContext,
): Promise<NextResponse> {
  const auth = await requireClaimsOwnerSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const { claimId } = await context.params;
  if (!isValidClaimId(claimId)) {
    return claimsErrorResponse(400, "invalid_id");
  }
  try {
    const parsed = parseClaimHistoryQuery(request.nextUrl.searchParams);
    if (!parsed.success) {
      return claimsErrorResponse(400, "invalid_query", parsed.issues);
    }
    const page = await listClaimHistory(getDb(), claimId, parsed.data);
    if (!page) {
      return claimsErrorResponse(404, "not_found");
    }
    return claimsJsonResponse(page, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claims_history_error" }));
    return claimsErrorResponse(500, "internal");
  }
}
