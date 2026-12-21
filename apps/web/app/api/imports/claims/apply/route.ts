import { NextResponse, type NextRequest } from "next/server";
import { applyClaimsImport, parseClaimImportApplyRequestInput } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  importsErrorResponse,
  importsJsonResponse,
  readImportsJsonObjectBody,
  requireImportsOwnerSession,
} from "@/lib/imports/api";
import { isCsrfValid, withoutCsrfField } from "@/lib/sources/api";

export const dynamic = "force-dynamic";

/**
 * T-204: owner-only apply of a claims import file. The file is re-parsed and
 * re-validated on the server; every valid record is imported independently
 * through the existing `createClaim` service (one transaction per record, no
 * file-wide transaction) and the result is returned as a row-level report.
 * Imported claims are always created as `unconfirmed`; nothing is promoted,
 * published or polled here.
 *
 * The request wrapper is `{ format, content, idempotencyKey }`: the UUID key
 * is generated once per Apply intent by the UI, scoped to the owner account
 * and bound on the server to the digest of format + file content. A retry
 * with the same key and digest returns the stored report instead of importing
 * again; the same key with different content is rejected with 409
 * `idempotency_conflict`.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await requireImportsOwnerSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const parsedBody = await readImportsJsonObjectBody(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  if (!isCsrfValid(request, parsedBody.csrfToken)) {
    return importsErrorResponse(403, "csrf");
  }
  const parsed = parseClaimImportApplyRequestInput(withoutCsrfField(parsedBody.body));
  if (!parsed.success) {
    return importsErrorResponse(400, "invalid_body", parsed.issues);
  }
  try {
    const result = await applyClaimsImport(getDb(), parsed.data.content, parsed.data.format, {
      accountId: auth.accountId,
      idempotencyKey: parsed.data.idempotencyKey,
    });
    if (!result.ok) {
      if (result.error === "idempotency_conflict") {
        return importsErrorResponse(409, "idempotency_conflict", result.issues);
      }
      if (result.error === "operation_pending") {
        // The record COMMIT outcome could not be confirmed yet; the operation
        // stays in_progress on the server. This is a safe retryable error:
        // the client keeps the same idempotencyKey and retries.
        return importsErrorResponse(503, "operation_pending", result.issues);
      }
      return result.error === "file_too_large"
        ? importsErrorResponse(413, "file_too_large", result.issues)
        : importsErrorResponse(400, "invalid_file", result.issues);
    }
    return importsJsonResponse(result.report, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "imports_apply_error" }));
    return importsErrorResponse(500, "internal");
  }
}
