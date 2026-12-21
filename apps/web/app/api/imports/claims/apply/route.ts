import { NextResponse, type NextRequest } from "next/server";
import { applyClaimsImport, parseClaimImportRequestInput } from "@stalcraft/core";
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
  const parsed = parseClaimImportRequestInput(withoutCsrfField(parsedBody.body));
  if (!parsed.success) {
    return importsErrorResponse(400, "invalid_body", parsed.issues);
  }
  try {
    const result = await applyClaimsImport(getDb(), parsed.data.content, parsed.data.format);
    if (!result.ok) {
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
