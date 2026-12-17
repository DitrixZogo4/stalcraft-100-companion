import { PermanentBackupError } from "./backup-errors.ts";
import {
  runDbBackup,
  runStorageBackup,
  runStorageRestore,
  runVerifyRestore,
  type BackupRunnerDeps,
} from "./backup-runner.ts";
import { BACKUP_QUEUE } from "./queues.ts";
import type { TrackedJobDefinition } from "./run-job.ts";

export const BACKUP_JOB_ACTIONS = [
  "db_backup",
  "storage_backup",
  "verify_restore",
  "restore_storage",
] as const;

export type BackupJobAction = (typeof BACKUP_JOB_ACTIONS)[number];

export interface BackupJobData {
  readonly action: BackupJobAction;
  readonly keys?: readonly string[];
}

const MAX_RESTORE_KEYS = 1_000;
const MAX_KEY_LENGTH = 1_024;

export function parseBackupJobData(data: unknown): BackupJobData {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new PermanentBackupError("invalid_payload", "backup payload must be an object.");
  }
  const record = data as Record<string, unknown>;
  const action = record.action;
  if (typeof action !== "string" || !(BACKUP_JOB_ACTIONS as readonly string[]).includes(action)) {
    throw new PermanentBackupError(
      "invalid_payload",
      `backup payload.action must be one of: ${BACKUP_JOB_ACTIONS.join(", ")}.`,
    );
  }
  if (record.keys !== undefined) {
    if (!Array.isArray(record.keys)) {
      throw new PermanentBackupError("invalid_payload", "backup payload.keys must be an array.");
    }
    if (record.keys.length > MAX_RESTORE_KEYS) {
      throw new PermanentBackupError(
        "invalid_payload",
        `backup payload.keys must not contain more than ${MAX_RESTORE_KEYS} entries.`,
      );
    }
    for (const key of record.keys) {
      if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) {
        throw new PermanentBackupError(
          "invalid_payload",
          "backup payload.keys entries must be non-empty strings up to 1024 characters.",
        );
      }
    }
    return { action: action as BackupJobAction, keys: record.keys as string[] };
  }
  return { action: action as BackupJobAction };
}

export function shouldRetryBackupError(error: unknown): boolean {
  if (error instanceof PermanentBackupError) {
    return false;
  }
  return true;
}

/**
 * Worker job definition for the `backup` queue (T-802).
 *
 * Every attempt is journaled in `job_runs` (`job_type = 'backup'`) by the
 * shared tracked-job wrapper; the backup/verify operations additionally write
 * `backup_runs` rows. Permanent errors (missing/corrupted backup, unsupported
 * schema, missing S3 configuration, invalid payload) are recorded as `error`
 * and not retried; transient storage/database errors are retried by pg-boss.
 */
export function createBackupDefinition(
  deps: BackupRunnerDeps,
): TrackedJobDefinition<BackupJobData> {
  return {
    queueName: BACKUP_QUEUE,
    jobType: "backup",
    parse: parseBackupJobData,
    shouldRetry: shouldRetryBackupError,
    async execute(data, context) {
      const runContext = { jobRunId: context.jobRunId };
      switch (data.action) {
        case "db_backup":
          return runDbBackup(deps, runContext);
        case "storage_backup":
          return runStorageBackup(deps, runContext);
        case "verify_restore":
          return runVerifyRestore(deps, runContext);
        case "restore_storage":
          return runStorageRestore(deps, data.keys ? { keys: data.keys } : {}, runContext);
      }
    },
  };
}
