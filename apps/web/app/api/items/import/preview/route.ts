import { NextRequest } from "next/server";
import {
  createItemImportRun,
  failItemImportRun,
  ItemImportRunError,
  setItemImportRunQueueJob,
} from "@stalcraft/core";
import { getDb } from "@/lib/auth";
import {
  importsErrorResponse,
  importsJsonResponse,
  readImportsJsonObjectBody,
  requireImportsOwnerSession,
} from "@/lib/imports/api";
import { isCsrfValid, withoutCsrfField } from "@/lib/sources/api";
import { EXBO_ITEM_PREVIEW_QUEUE, getItemImportBoss } from "@/lib/items/boss";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

export async function POST(request: NextRequest) {
  const auth = await requireImportsOwnerSession(request);
  if (!auth.ok) {
    return auth.response;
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
  let run: { readonly id: string; readonly sourceId: string };
  try {
    run = await createItemImportRun(db, auth.accountId);
  } catch (error) {
    if (error instanceof ItemImportRunError && error.code === "source_unavailable") {
      return importsErrorResponse(409, "source_unavailable");
    }
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "item_import_run_create_error" }),
    );
    return importsErrorResponse(500, "internal");
  }

  try {
    const boss = await getItemImportBoss();
    const queueJobId = run.id;
    await setItemImportRunQueueJob(db, run.id, auth.accountId, queueJobId);
    const sentId = await boss.send(EXBO_ITEM_PREVIEW_QUEUE, { runId: run.id }, { id: queueJobId });
    if (sentId !== queueJobId) {
      throw new Error("pg-boss did not return the requested item import job id.");
    }
  } catch {
    try {
      await failItemImportRun(
        db,
        run.id,
        0,
        "queue_unavailable",
        "Фоновый обработчик временно недоступен. Повторите запуск позже.",
      );
    } catch {
      // The response remains generic; the run can be reconciled by an operator.
    }
    return importsErrorResponse(503, "worker_unavailable");
  }

  return importsJsonResponse({ runId: run.id, status: "queued" }, 202);
}
