import { describe, expect, it } from "vitest";
import { PermanentBackupError } from "../../src/backup-errors.ts";
import {
  BACKUP_JOB_ACTIONS,
  createBackupDefinition,
  parseBackupJobData,
  shouldRetryBackupError,
} from "../../src/backup.ts";
import { BACKUP_QUEUE } from "../../src/queues.ts";
import { S3StorageError } from "../../src/s3.ts";

describe("parseBackupJobData", () => {
  it("accepts every supported action with optional restore keys", () => {
    for (const action of BACKUP_JOB_ACTIONS) {
      expect(parseBackupJobData({ action })).toEqual({ action });
    }
    expect(parseBackupJobData({ action: "restore_storage", keys: ["a/1.raw", "b/2.raw"] })).toEqual(
      { action: "restore_storage", keys: ["a/1.raw", "b/2.raw"] },
    );
    expect(parseBackupJobData({ action: "verify_restore", keys: [] })).toEqual({
      action: "verify_restore",
      keys: [],
    });
  });

  it("rejects malformed payloads with a permanent error", () => {
    const invalid: unknown[] = [
      null,
      undefined,
      "db_backup",
      [],
      {},
      { action: "unknown" },
      { action: 1 },
      { action: "db_backup", keys: "not-an-array" },
      { action: "restore_storage", keys: [""] },
      { action: "restore_storage", keys: [123] },
      { action: "restore_storage", keys: ["x".repeat(1025)] },
      { action: "restore_storage", keys: Array.from({ length: 1001 }, (_, i) => `k${i}`) },
    ];
    for (const payload of invalid) {
      let caught: unknown;
      try {
        parseBackupJobData(payload);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(payload)).toBeInstanceOf(PermanentBackupError);
      expect((caught as PermanentBackupError).code).toBe("invalid_payload");
    }
    // Boundary values are accepted.
    expect(
      parseBackupJobData({
        action: "restore_storage",
        keys: Array.from({ length: 1000 }, (_, i) => `k${i}`),
      }).keys,
    ).toHaveLength(1000);
    expect(
      parseBackupJobData({ action: "restore_storage", keys: ["x".repeat(1024)] }).keys?.[0],
    ).toHaveLength(1024);
  });
});

describe("backup retry policy", () => {
  it("never retries permanent backup errors but retries transient storage/database errors", () => {
    expect(shouldRetryBackupError(new PermanentBackupError("no_backup_found", "none"))).toBe(false);
    expect(
      shouldRetryBackupError(new S3StorageError("get", "S3 get failed with HTTP 503.", 503)),
    ).toBe(true);
    expect(shouldRetryBackupError(new S3StorageError("list", "network", null))).toBe(true);
    expect(shouldRetryBackupError(new Error("connection terminated"))).toBe(true);
  });
});

describe("createBackupDefinition", () => {
  const deps = {
    client: {} as never,
    storage: null,
    databaseUrl: "postgresql://postgres@127.0.0.1:55432/stalcraft_test",
  };

  it("registers the backup queue and job type with the shared tracked-job contract", () => {
    const definition = createBackupDefinition(deps);
    expect(definition.queueName).toBe(BACKUP_QUEUE);
    expect(BACKUP_QUEUE).toBe("backup");
    expect(definition.jobType).toBe("backup");
    expect(definition.parse({ action: "db_backup" })).toEqual({ action: "db_backup" });
    expect(
      definition.shouldRetry?.(new PermanentBackupError("backup_object_missing", "missing")),
    ).toBe(false);
    expect(
      definition.shouldRetry?.(new S3StorageError("put", "S3 put failed with HTTP 500.", 500)),
    ).toBe(true);
  });
});
