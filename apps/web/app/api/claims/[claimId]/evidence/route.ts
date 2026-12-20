import { NextResponse, type NextRequest } from "next/server";
import { addClaimEvidence, isValidClaimId, parseClaimEvidenceInput } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  claimsErrorResponse,
  claimsJsonResponse,
  claimsMutationErrorResponse,
  readClaimsJsonObjectBody,
} from "@/lib/claims/api";
import { isCsrfValid, requireOwnerSession, withoutCsrfField } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

interface ClaimEvidenceRouteContext {
  readonly params: Promise<{ readonly claimId: string }>;
}

/**
 * Appends one evidence row to an existing claim. `claim_sources` is
 * append-only: evidence can only be added, never updated or deleted, and the
 * claim confidence is never promoted automatically.
 */
export async function POST(
  request: NextRequest,
  context: ClaimEvidenceRouteContext,
): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) {
    return authError;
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
    const parsed = parseClaimEvidenceInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) {
      return claimsErrorResponse(400, "invalid_body", parsed.issues);
    }
    const result = await addClaimEvidence(getDb(), claimId, parsed.data);
    if (!result.ok) {
      return claimsMutationErrorResponse(result.error);
    }
    return claimsJsonResponse({ claim: result.claim }, 201, {
      Location: `/api/claims/${claimId}`,
    });
  } catch {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "claims_evidence_create_error" }),
    );
    return claimsErrorResponse(500, "internal");
  }
}
