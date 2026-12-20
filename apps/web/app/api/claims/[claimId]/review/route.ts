import { NextResponse, type NextRequest } from "next/server";
import { isValidClaimId, parseReviewClaimInput, reviewClaim } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  claimsErrorResponse,
  claimsJsonResponse,
  claimsMutationErrorResponse,
  readClaimsJsonObjectBody,
  requireClaimsOwnerSession,
} from "@/lib/claims/api";
import { isCsrfValid, withoutCsrfField } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

interface ClaimReviewRouteContext {
  readonly params: Promise<{ readonly claimId: string }>;
}

/**
 * T-203: submits an explicit owner review decision for one claim. The reviewer
 * account id comes only from the validated owner session; client-supplied
 * reviewer/system fields are rejected by strict validation. The core service
 * is the single source of truth for confidence policy, history and audit.
 */
export async function POST(
  request: NextRequest,
  context: ClaimReviewRouteContext,
): Promise<NextResponse> {
  const auth = await requireClaimsOwnerSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const parsedBody = await readClaimsJsonObjectBody(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  if (!isCsrfValid(request, parsedBody.csrfToken)) {
    return claimsErrorResponse(403, "csrf");
  }
  const { claimId } = await context.params;
  if (!isValidClaimId(claimId)) {
    return claimsErrorResponse(400, "invalid_id");
  }
  try {
    const parsed = parseReviewClaimInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) {
      return claimsErrorResponse(400, "invalid_body", parsed.issues);
    }
    const result = await reviewClaim(getDb(), claimId, parsed.data, {
      reviewerAccountId: auth.accountId,
      // No request-id infrastructure exists yet; the column stays null rather
      // than storing a client-supplied or fabricated value.
      requestId: null,
    });
    if (!result.ok) {
      return claimsMutationErrorResponse(result.error);
    }
    return claimsJsonResponse({ claim: result.claim, history: result.history }, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claims_review_error" }));
    return claimsErrorResponse(500, "internal");
  }
}
