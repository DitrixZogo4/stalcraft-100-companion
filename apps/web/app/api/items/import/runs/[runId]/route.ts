import { NextRequest } from "next/server";
import { getItemImportRun } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  importsErrorResponse,
  importsJsonResponse,
  requireImportsOwnerSession,
} from "@/lib/imports/api";

export const dynamic = "force-dynamic";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(
  request: NextRequest,
  context: { readonly params: Promise<{ readonly runId: string }> },
) {
  const auth = await requireImportsOwnerSession(request);
  if (!auth.ok) {
    return auth.response;
  }

  const { runId } = await context.params;
  if (!UUID_PATTERN.test(runId)) {
    return importsErrorResponse(404, "not_found");
  }

  try {
    const run = await getItemImportRun(getDb(), runId, auth.accountId);
    if (!run) {
      return importsErrorResponse(404, "not_found");
    }
    return importsJsonResponse(
      {
        runId: run.id,
        status: run.status,
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        attempts: run.attempts,
        preview: run.preview,
        application: run.application,
        error: run.status === "failed"
          ? { code: run.errorCode, message: run.errorMessage }
          : null,
      },
      200,
    );
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "item_import_run_read_error" }));
    return importsErrorResponse(500, "internal");
  }
}
