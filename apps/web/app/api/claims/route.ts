import { NextResponse, type NextRequest } from "next/server";
import {
  createClaim,
  listClaims,
  parseClaimsListQuery,
  parseCreateClaimInput,
} from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  claimsErrorResponse,
  claimsJsonResponse,
  claimsMutationErrorResponse,
  readClaimsJsonObjectBody,
} from "@/lib/claims/api";
import { isCsrfValid, requireOwnerSession, withoutCsrfField } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

/**
 * Private owner-only listing of claims with bounded pagination and filters by
 * confidence and typed subject type. Claim values are not verified here and
 * no officiality is inferred from evidence sources.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const authError = await requireOwnerSession(request);
  if (authError) {
    return authError;
  }
  try {
    const parsed = parseClaimsListQuery(request.nextUrl.searchParams);
    if (!parsed.success) {
      return claimsErrorResponse(400, "invalid_query", parsed.issues);
    }
    const page = await listClaims(getDb(), parsed.data);
    return claimsJsonResponse(page, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claims_list_error" }));
    return claimsErrorResponse(500, "internal");
  }
}

/**
 * Creates a typed claim together with its evidence in one database
 * transaction. Claims are created only as `unconfirmed`: any other confidence
 * value is rejected before the transaction with `400 invalid_body` and issue
 * code `confidence_review_required` (confidence changes belong to the
 * administrative review process, T-203). No evidence, job or claim_history row
 * is created here and nothing is published automatically.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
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
  try {
    const parsed = parseCreateClaimInput(withoutCsrfField(parsedBody.body));
    if (!parsed.success) {
      return claimsErrorResponse(400, "invalid_body", parsed.issues);
    }
    const result = await createClaim(getDb(), parsed.data);
    if (!result.ok) {
      return claimsMutationErrorResponse(result.error);
    }
    return claimsJsonResponse({ claim: result.claim }, 201, {
      Location: `/api/claims/${result.claim.id}`,
    });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claims_create_error" }));
    return claimsErrorResponse(500, "internal");
  }
}
