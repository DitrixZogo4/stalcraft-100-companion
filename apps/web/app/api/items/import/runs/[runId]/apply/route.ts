import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { failItemImportApply, ItemImportRunError, requestItemImportApply } from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  importsErrorResponse,
  importsJsonResponse,
  readImportsJsonObjectBody,
  requireImportsOwnerSession,
} from "@/lib/imports/api";
import { isCsrfValid, withoutCsrfField } from "@/lib/sources/api";
import { EXBO_ITEM_APPLY_QUEUE, getItemImportBoss } from "@/lib/items/boss";

export const dynamic = "force-dynamic";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function POST(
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

  const parsed = await readImportsJsonObjectBody(request);
  if (!parsed.ok) {
    return parsed.response;
  }
  if (!isCsrfValid(request, parsed.csrfToken)) {
    return importsErrorResponse(403, "csrf_failed");
  }
  const payload = withoutCsrfField(parsed.body);
  if (Object.keys(payload).length > 0) {
    return importsErrorResponse(400, "invalid_body");
  }

  const db = getDb();
  const queueJobId = randomUUID();
  try {
    await requestItemImportApply(db, runId, auth.accountId, queueJobId);
  } catch (error) {
    if (error instanceof ItemImportRunError) {
      return importsErrorResponse(409, "preview_not_ready");
    }
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "item_import_apply_reserve_error" }),
    );
    return importsErrorResponse(500, "internal");
  }

  try {
    const boss = await getItemImportBoss();
    const sentId = await boss.send(EXBO_ITEM_APPLY_QUEUE, { runId }, { id: queueJobId });
    if (sentId !== queueJobId) {
      throw new Error("pg-boss did not return the requested item Apply job id.");
    }
  } catch {
    try {
      await failItemImportApply(
        db,
        runId,
        queueJobId,
        0,
        "queue_unavailable",
        "Фоновый обработчик временно недоступен. Повторите запуск позже.",
      );
    } catch {
      // Preserve the generic response; an operator can reconcile this queued run.
    }
    return importsErrorResponse(503, "worker_unavailable");
  }

  return importsJsonResponse({ runId, status: "queued" }, 202);
}
