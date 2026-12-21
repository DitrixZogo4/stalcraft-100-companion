import { NextResponse, type NextRequest } from "next/server";
import { parseClaimImportRequestInput, previewClaimsImport } from "@stalcraft/core";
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
 * T-204: owner-only dry-run of a claims import file. Parses and validates the
 * document and every record, runs read-only reference checks and returns the
 * full row-level report. Nothing is written to the database.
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
    const result = await previewClaimsImport(getDb(), parsed.data.content, parsed.data.format);
    if (!result.ok) {
      return result.error === "file_too_large"
        ? importsErrorResponse(413, "file_too_large", result.issues)
        : importsErrorResponse(400, "invalid_file", result.issues);
    }
    return importsJsonResponse(result.report, 200);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "imports_preview_error" }));
    return importsErrorResponse(500, "internal");
  }
}
