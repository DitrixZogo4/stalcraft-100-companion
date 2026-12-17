import { describe, expect, it } from "vitest";
import { PermanentBackupError } from "../../src/backup-errors.ts";
import {
  BACKUP_S3_PREFIX,
  parseStorageManifest,
  sha256Hex,
  storageManifestObjectKey,
  storageObjectCopyKey,
} from "../../src/backup-format.ts";
import {
  createStorageBackup,
  restoreStorageFromBackup,
  verifyStorageBackup,
} from "../../src/backup-storage.ts";
import { S3StorageError, type BackupStorage, type S3ObjectInfo } from "../../src/s3.ts";

class MemoryBackupStorage implements BackupStorage {
  readonly objects = new Map<string, Buffer>();
  readonly putLog: string[] = [];
  getTransform: ((key: string, bytes: Buffer) => Buffer) | null = null;
  listError: Error | null = null;

  seed(key: string, value: string | Buffer): void {
    this.objects.set(key, typeof value === "string" ? Buffer.from(value, "utf8") : value);
  }

  async putObject(key: string, body: Buffer): Promise<void> {
    this.putLog.push(key);
    this.objects.set(key, Buffer.from(body));
  }

  async getObject(key: string): Promise<Buffer> {
    const stored = this.objects.get(key);
    if (!stored) {
      throw new S3StorageError("get", `S3 get failed for key "${key}" with HTTP 404.`, 404);
    }
    if (this.getTransform) {
      return this.getTransform(key, stored);
    }
    return Buffer.from(stored);
  }

  async listObjects(prefix = ""): Promise<S3ObjectInfo[]> {
    if (this.listError) {
      throw this.listError;
    }
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, bytes]) => ({
        key,
        sizeBytes: bytes.byteLength,
        etag: sha256Hex(bytes).slice(0, 32),
      }));
  }
}

const RUN_ID = "run-1";
const STARTED_AT = new Date("2026-12-17T10:11:12.345Z");

async function expectPermanentError(
  action: () => Promise<unknown>,
  code: string,
): Promise<PermanentBackupError> {
  const error = await action().then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(PermanentBackupError);
  const permanent = error as PermanentBackupError;
  expect(permanent.code).toBe(code);
  return permanent;
}

async function seedBackup(storage: MemoryBackupStorage) {
  storage.seed("source-snapshots/b/2.raw", "second-object");
  storage.seed("source-snapshots/a/1.raw", "first-object");
  storage.seed("other/x.bin", Buffer.from([0, 1, 2, 3]));
  storage.seed("backups/previous/run/manifest.json", "{}");
  const result = await createStorageBackup(storage, {
    backupRunId: RUN_ID,
    startedAt: STARTED_AT,
    bucket: "stalcraft-snapshots",
  });
  return result;
}

describe("createStorageBackup", () => {
  it("copies every non-backup object byte-for-byte and writes a verified manifest", async () => {
    const storage = new MemoryBackupStorage();
    const result = await seedBackup(storage);

    expect(result.manifestKey).toBe(storageManifestObjectKey(RUN_ID));
    expect(result.manifest.sourceBucket).toBe("stalcraft-snapshots");
    expect(result.manifest.createdAt).toBe(STARTED_AT.toISOString());
    expect(result.manifest.objects.map((entry) => entry.key)).toEqual([
      "other/x.bin",
      "source-snapshots/a/1.raw",
      "source-snapshots/b/2.raw",
    ]);
    expect(result.objectsCount).toBe(3);
    expect(result.totalBytes).toBe(4 + "first-object".length + "second-object".length);
    expect(result.checksum).toBe(sha256Hex(result.manifestBytes));

    for (const entry of result.manifest.objects) {
      const original = storage.objects.get(entry.key)!;
      const copy = storage.objects.get(storageObjectCopyKey(RUN_ID, entry.key));
      expect(copy?.equals(original)).toBe(true);
      expect(entry.sizeBytes).toBe(original.byteLength);
      expect(entry.sha256).toBe(sha256Hex(original));
    }
    // Internal backup artifacts are never copied into the new backup.
    expect(
      storage.objects.has(storageObjectCopyKey(RUN_ID, "backups/previous/run/manifest.json")),
    ).toBe(false);
    const storedManifest = parseStorageManifest(storage.objects.get(result.manifestKey)!);
    expect(storedManifest).toEqual(result.manifest);
  });

  it("creates an empty manifest for a bucket with only backup artifacts", async () => {
    const storage = new MemoryBackupStorage();
    storage.seed(`${BACKUP_S3_PREFIX}/db/old.json`, "{}");
    const result = await createStorageBackup(storage, {
      backupRunId: RUN_ID,
      startedAt: STARTED_AT,
      bucket: "stalcraft-snapshots",
    });
    expect(result.manifest.objects).toEqual([]);
    expect(result.objectsCount).toBe(0);
    expect(result.totalBytes).toBe(0);
    expect(storage.objects.has(result.manifestKey)).toBe(true);
  });

  it("fails when a listed object disappears or a copy does not match", async () => {
    const disappearing = new MemoryBackupStorage();
    disappearing.seed("a/1.raw", "one");
    const originalList = disappearing.listObjects.bind(disappearing);
    disappearing.listObjects = async (prefix) => [
      ...(await originalList(prefix)),
      { key: "a/ghost.raw", sizeBytes: 1, etag: "x" },
    ];
    await expectPermanentError(
      () =>
        createStorageBackup(disappearing, {
          backupRunId: RUN_ID,
          startedAt: STARTED_AT,
          bucket: "b",
        }),
      "storage_object_missing",
    );

    const corruptCopy = new MemoryBackupStorage();
    corruptCopy.seed("a/1.raw", "one");
    corruptCopy.getTransform = (key, bytes) =>
      key.startsWith(`${BACKUP_S3_PREFIX}/storage/${RUN_ID}/objects/`)
        ? Buffer.from("corrupted")
        : bytes;
    await expectPermanentError(
      () =>
        createStorageBackup(corruptCopy, {
          backupRunId: RUN_ID,
          startedAt: STARTED_AT,
          bucket: "b",
        }),
      "storage_copy_mismatch",
    );
  });

  it("propagates transient storage errors so the job can be retried", async () => {
    const storage = new MemoryBackupStorage();
    storage.listError = new S3StorageError("list", "S3 list failed with HTTP 503.", 503);
    const error = await createStorageBackup(storage, {
      backupRunId: RUN_ID,
      startedAt: STARTED_AT,
      bucket: "b",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(S3StorageError);
    expect(error).not.toBeInstanceOf(PermanentBackupError);
  });
});

describe("verifyStorageBackup", () => {
  it("verifies every backup copy against the manifest", async () => {
    const storage = new MemoryBackupStorage();
    const backup = await seedBackup(storage);
    const verification = await verifyStorageBackup(storage, backup.manifest, RUN_ID);
    expect(verification).toEqual({
      objectsVerified: 3,
      totalBytes: backup.totalBytes,
    });
  });

  it("detects missing and corrupted backup copies", async () => {
    const missingStorage = new MemoryBackupStorage();
    const missingBackup = await seedBackup(missingStorage);
    missingStorage.objects.delete(storageObjectCopyKey(RUN_ID, "source-snapshots/a/1.raw"));
    await expectPermanentError(
      () => verifyStorageBackup(missingStorage, missingBackup.manifest, RUN_ID),
      "storage_backup_missing",
    );

    const corruptStorage = new MemoryBackupStorage();
    const corruptBackup = await seedBackup(corruptStorage);
    const copyKey = storageObjectCopyKey(RUN_ID, "source-snapshots/a/1.raw");
    corruptStorage.seed(copyKey, Buffer.from("first-object-tampered"));
    await expectPermanentError(
      () => verifyStorageBackup(corruptStorage, corruptBackup.manifest, RUN_ID),
      "storage_backup_corrupt",
    );
  });

  it("propagates transient storage errors instead of treating them as corruption", async () => {
    const storage = new MemoryBackupStorage();
    const backup = await seedBackup(storage);
    const originalGet = storage.getObject.bind(storage);
    storage.getObject = async (key) => {
      if (key.includes("/objects/")) {
        throw new S3StorageError("get", "S3 get failed for key with HTTP 503.", 503);
      }
      return originalGet(key);
    };
    const error = await verifyStorageBackup(storage, backup.manifest, RUN_ID).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(S3StorageError);
    expect(error).not.toBeInstanceOf(PermanentBackupError);
  });
});

describe("restoreStorageFromBackup", () => {
  it("restores deleted objects byte-for-byte from the latest backup", async () => {
    const storage = new MemoryBackupStorage();
    const backup = await seedBackup(storage);
    const originals = new Map(
      backup.manifest.objects.map((entry) => [entry.key, storage.objects.get(entry.key)!]),
    );
    for (const key of originals.keys()) {
      storage.objects.delete(key);
    }

    const result = await restoreStorageFromBackup(storage, backup.manifest, RUN_ID);
    expect(result.restoredObjects).toBe(3);
    expect(result.restoredBytes).toBe(backup.totalBytes);
    expect(result.keys).toEqual(backup.manifest.objects.map((entry) => entry.key));
    for (const [key, bytes] of originals) {
      expect(storage.objects.get(key)?.equals(bytes)).toBe(true);
    }

    // Re-running the restore is idempotent and keeps identical bytes.
    const rerun = await restoreStorageFromBackup(storage, backup.manifest, RUN_ID);
    expect(rerun.restoredObjects).toBe(3);
    for (const [key, bytes] of originals) {
      expect(storage.objects.get(key)?.equals(bytes)).toBe(true);
    }
  });

  it("restores only the selected keys and rejects keys not present in the backup", async () => {
    const storage = new MemoryBackupStorage();
    const backup = await seedBackup(storage);
    storage.objects.delete("source-snapshots/a/1.raw");
    storage.objects.delete("source-snapshots/b/2.raw");

    const result = await restoreStorageFromBackup(storage, backup.manifest, RUN_ID, [
      "source-snapshots/a/1.raw",
    ]);
    expect(result.restoredObjects).toBe(1);
    expect(result.keys).toEqual(["source-snapshots/a/1.raw"]);
    expect(storage.objects.get("source-snapshots/a/1.raw")?.toString("utf8")).toBe("first-object");
    expect(storage.objects.has("source-snapshots/b/2.raw")).toBe(false);

    await expectPermanentError(
      () => restoreStorageFromBackup(storage, backup.manifest, RUN_ID, ["unknown/key"]),
      "storage_object_not_in_backup",
    );
  });

  it("refuses to restore from a missing or corrupted backup copy", async () => {
    const corruptStorage = new MemoryBackupStorage();
    const corruptBackup = await seedBackup(corruptStorage);
    corruptStorage.objects.delete("source-snapshots/a/1.raw");
    const copyKey = storageObjectCopyKey(RUN_ID, "source-snapshots/a/1.raw");
    corruptStorage.seed(copyKey, Buffer.from("tampered-copy"));
    await expectPermanentError(
      () => restoreStorageFromBackup(corruptStorage, corruptBackup.manifest, RUN_ID),
      "storage_backup_corrupt",
    );
    expect(corruptStorage.objects.has("source-snapshots/a/1.raw")).toBe(false);

    const missingStorage = new MemoryBackupStorage();
    const missingBackup = await seedBackup(missingStorage);
    missingStorage.objects.delete("source-snapshots/a/1.raw");
    missingStorage.objects.delete(copyKey);
    await expectPermanentError(
      () => restoreStorageFromBackup(missingStorage, missingBackup.manifest, RUN_ID),
      "storage_backup_missing",
    );
    expect(missingStorage.objects.has("source-snapshots/a/1.raw")).toBe(false);
  });

  it("detects a restored object whose bytes do not match the manifest", async () => {
    const storage = new MemoryBackupStorage();
    const backup = await seedBackup(storage);
    storage.objects.delete("source-snapshots/a/1.raw");
    storage.getTransform = (key, bytes) =>
      key === "source-snapshots/a/1.raw" ? Buffer.from("wrong-after-restore") : bytes;
    await expectPermanentError(
      () => restoreStorageFromBackup(storage, backup.manifest, RUN_ID),
      "storage_restore_mismatch",
    );
  });
});
