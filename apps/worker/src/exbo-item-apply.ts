import {
  applyExboItemDatabase,
  ExboItemImportError,
  failItemImportApply,
  getItemImportRunForWorker,
  markItemImportApplyRunning,
  completeItemImportApply,
  type ExboItemImportPreview,
} from "@stalcraft/core";
import { SourceAdapterError } from "@stalcraft/sources";
import type { DbClient } from "@stalcraft/db/client";
import { S3StorageError, type SnapshotStorage } from "./s3.ts";
import { EXBO_ITEM_APPLY_QUEUE } from "./queues.ts";
import type { TrackedJobDefinition } from "./run-job.ts";

export interface ExboItemApplyJobData {
  readonly runId: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJobData(raw: unknown): ExboItemApplyJobData {
  if (
    !isPlainObject(raw) ||
    typeof raw.runId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.runId)
  ) {
    throw new Error("Invalid EXBO item Apply job payload.");
  }
  return { runId: raw.runId };
}

function isRetryableApplyError(error: unknown): boolean {
  if (error instanceof SourceAdapterError) {
    return error.transient;
  }
  if (error instanceof S3StorageError) {
    return (
      error.status === null || error.status === 408 || error.status === 429 || error.status >= 500
    );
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
    return (error as { readonly code: string }).code.slice(0, 64);
  }
  return "apply_failed";
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof ExboItemImportError) {
    return error.message;
  }
  if (error instanceof SourceAdapterError) {
    return "The pinned upstream archive request failed. The worker may retry it automatically.";
  }
  if (error instanceof S3StorageError) {
    return "The icon object storage request failed. The worker may retry it automatically.";
  }
  return "The EXBO item import could not be applied. No partial database changes were committed.";
}

/** Executes the separately-confirmed item import using content-addressed icon storage. */
export function createExboItemApplyDefinition(
  client: DbClient,
  storage: SnapshotStorage | null,
): TrackedJobDefinition<ExboItemApplyJobData> {
  return {
    queueName: EXBO_ITEM_APPLY_QUEUE,
    jobType: "item_import",
    parse: parseJobData,
    async execute(data, context) {
      await markItemImportApplyRunning(client, data.runId, context.queueJobId, context.attempt);
      try {
        if (!storage) {
          throw new ExboItemImportError(
            "icon_storage_unavailable",
            "S3-compatible object storage must be configured before item Apply can run.",
          );
        }
        const run = await getItemImportRunForWorker(client, data.runId);
        if (!run || run.status !== "succeeded" || !run.preview) {
          throw new ExboItemImportError(
            "preview_not_applicable",
            "The item import run has no completed preview to apply.",
          );
        }
        const preview = run.preview as unknown as ExboItemImportPreview;
        const result = await applyExboItemDatabase(client, preview, storage);
        await completeItemImportApply(client, data.runId, context.queueJobId, {
          itemsCreated: result.itemsCreated,
          revisionsCreated: result.revisionsCreated,
          itemsUnchanged: result.itemsUnchanged,
          iconsStored: result.iconsStored,
        });
        return {
          stats: {
            action: "exbo_item_apply",
            importRunId: data.runId,
            upstreamCommitSha: result.upstreamCommitSha,
            archiveSha256: result.archiveSha256,
            itemsCreated: result.itemsCreated,
            revisionsCreated: result.revisionsCreated,
            itemsUnchanged: result.itemsUnchanged,
            iconsStored: result.iconsStored,
          },
        };
      } catch (error) {
        if (!isRetryableApplyError(error) || context.attempt >= 3) {
          await failItemImportApply(
            client,
            data.runId,
            context.queueJobId,
            context.attempt,
            safeErrorCode(error),
            safeErrorMessage(error),
          );
        }
        throw error;
      }
    },
    shouldRetry: isRetryableApplyError,
  };
}
