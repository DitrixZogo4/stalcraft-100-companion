import {
  completeItemImportRun,
  ExboItemImportError,
  failItemImportRun,
  markItemImportRunRunning,
  previewExboItemDatabase,
  requeueItemImportRun,
} from "@stalcraft/core";
import { SourceAdapterError } from "@stalcraft/sources";
import type { DbClient } from "@stalcraft/db/client";
import { EXBO_ITEM_PREVIEW_QUEUE } from "./queues.ts";
import type { TrackedJobDefinition } from "./run-job.ts";

export interface ExboItemPreviewJobData {
  readonly runId: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJobData(raw: unknown): ExboItemPreviewJobData {
  if (
    !isPlainObject(raw) ||
    typeof raw.runId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.runId)
  ) {
    throw new Error("Invalid EXBO item preview job payload.");
  }
  return { runId: raw.runId };
}

function isRetryablePreviewError(error: unknown): boolean {
  if (error instanceof SourceAdapterError) {
    return error.transient;
  }
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { readonly code?: unknown }).code
      : null;
  return typeof code === "string" && /^(08|40|53|57|58)/.test(code);
}

function safeErrorCode(error: unknown): string {
  if (error instanceof ExboItemImportError || error instanceof SourceAdapterError) {
    return error.code;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string"
  ) {
    return ((error as { readonly code: string }).code).slice(0, 64);
  }
  return "preview_failed";
}

/** Creates the durable T-206 EXBO item import preview worker definition. */
export function createExboItemPreviewDefinition(
  client: DbClient,
): TrackedJobDefinition<ExboItemPreviewJobData> {
  return {
    queueName: EXBO_ITEM_PREVIEW_QUEUE,
    jobType: "item_import",
    parse: parseJobData,
    async execute(data, context) {
      await markItemImportRunRunning(client, data.runId, context.queueJobId, context.attempt);
      try {
        const preview = await previewExboItemDatabase(client);
        const serializable = JSON.parse(JSON.stringify(preview)) as Record<string, unknown>;
        await completeItemImportRun(client, data.runId, serializable);
        return {
          stats: {
            action: "exbo_item_preview",
            importRunId: data.runId,
            upstreamCommitSha: preview.upstreamCommitSha,
            itemFiles: preview.itemFiles,
            itemsParsed: preview.itemsParsed,
            invalidFiles: preview.invalidFiles,
            variantFilesSkipped: preview.variantFilesSkipped,
            archiveSha256: preview.archiveSha256,
          },
        };
      } catch (error) {
        const retryable = isRetryablePreviewError(error);
        const message =
          error instanceof ExboItemImportError
            ? error.message
            : error instanceof SourceAdapterError
              ? "The upstream request failed. The worker may retry it automatically."
              : "The EXBO item preview could not be completed.";
        if (retryable && context.attempt < 3) {
          await requeueItemImportRun(client, data.runId, context.attempt);
        } else {
          await failItemImportRun(
            client,
            data.runId,
            context.attempt,
            safeErrorCode(error),
            message,
          );
        }
        throw error;
      }
    },
    shouldRetry: isRetryablePreviewError,
  };
}
