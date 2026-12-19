import { PermanentBackupError } from "./backup-errors.ts";
import {
  isBackupInternalKey,
  serializeStorageManifest,
  sha256Hex,
  STORAGE_MANIFEST_FORMAT,
  STORAGE_MANIFEST_VERSION,
  storageManifestObjectKey,
  storageObjectCopyKey,
  type StorageManifestDocument,
  type StorageManifestEntry,
} from "./backup-format.ts";
import { S3StorageError, type BackupStorage } from "./s3.ts";

export interface StorageBackupResult {
  readonly manifestKey: string;
  readonly manifestBytes: Buffer;
  readonly checksum: string;
  readonly manifest: StorageManifestDocument;
  readonly objectsCount: number;
  readonly totalBytes: number;
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof S3StorageError && error.status === 404;
}

/**
 * Creates a full backup of the S3 bucket contents outside the internal
 * `backups/` prefix:
 *
 * 1. lists every object (paginated ListObjectsV2);
 * 2. downloads each object, computes its SHA-256 and copies the exact bytes
 *    to `backups/storage/<runId>/objects/<key>`;
 * 3. reads every copy back and verifies size and SHA-256 (integrity of the
 *    created backup, not just of the upload call);
 * 4. writes and re-verifies the JSON manifest
 *    `backups/storage/<runId>/manifest.json` listing key/size/SHA-256.
 */
export async function createStorageBackup(
  storage: BackupStorage,
  options: {
    readonly backupRunId: string;
    readonly startedAt: Date;
    readonly bucket: string;
  },
): Promise<StorageBackupResult> {
  const listed = await storage.listObjects("");
  const sourceObjects = listed
    .filter((object) => !isBackupInternalKey(object.key))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const entries: StorageManifestEntry[] = [];
  let totalBytes = 0;
  for (const object of sourceObjects) {
    let bytes: Buffer;
    try {
      bytes = await storage.getObject(object.key);
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new PermanentBackupError(
          "storage_object_missing",
          `S3 object listed in the bucket disappeared before it could be backed up: ${object.key}.`,
        );
      }
      throw error;
    }
    const digest = sha256Hex(bytes);
    const copyKey = storageObjectCopyKey(options.backupRunId, object.key);
    await storage.putObject(copyKey, bytes, "application/octet-stream");
    const copyBytes = await storage.getObject(copyKey);
    if (copyBytes.byteLength !== bytes.byteLength || sha256Hex(copyBytes) !== digest) {
      throw new PermanentBackupError(
        "storage_copy_mismatch",
        `S3 backup copy integrity verification failed for object: ${object.key}.`,
      );
    }
    entries.push({ key: object.key, sizeBytes: bytes.byteLength, sha256: digest });
    totalBytes += bytes.byteLength;
  }

  const manifest: StorageManifestDocument = {
    format: STORAGE_MANIFEST_FORMAT,
    version: STORAGE_MANIFEST_VERSION,
    createdAt: options.startedAt.toISOString(),
    sourceBucket: options.bucket,
    objects: entries,
  };
  const manifestBytes = serializeStorageManifest(manifest);
  const manifestKey = storageManifestObjectKey(options.backupRunId);
  await storage.putObject(manifestKey, manifestBytes, "application/json");
  const storedManifest = await storage.getObject(manifestKey);
  const checksum = sha256Hex(manifestBytes);
  if (
    storedManifest.byteLength !== manifestBytes.byteLength ||
    sha256Hex(storedManifest) !== checksum
  ) {
    throw new PermanentBackupError(
      "storage_copy_mismatch",
      "S3 storage manifest integrity verification failed after upload.",
    );
  }
  return {
    manifestKey,
    manifestBytes,
    checksum,
    manifest,
    objectsCount: entries.length,
    totalBytes,
  };
}

export interface StorageVerificationResult {
  readonly objectsVerified: number;
  readonly totalBytes: number;
}

/**
 * Verifies a storage backup by reading back every backup copy listed in the
 * manifest and comparing its size and SHA-256 with the manifest entry. A
 * missing or corrupted copy fails the verification.
 */
export async function verifyStorageBackup(
  storage: BackupStorage,
  manifest: StorageManifestDocument,
  backupRunId: string,
): Promise<StorageVerificationResult> {
  let totalBytes = 0;
  for (const entry of manifest.objects) {
    const copyKey = storageObjectCopyKey(backupRunId, entry.key);
    let bytes: Buffer;
    try {
      bytes = await storage.getObject(copyKey);
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new PermanentBackupError(
          "storage_backup_missing",
          `S3 backup copy is missing for object: ${entry.key}.`,
        );
      }
      throw error;
    }
    if (bytes.byteLength !== entry.sizeBytes || sha256Hex(bytes) !== entry.sha256) {
      throw new PermanentBackupError(
        "storage_backup_corrupt",
        `S3 backup copy integrity check failed for object: ${entry.key}.`,
      );
    }
    totalBytes += bytes.byteLength;
  }
  return { objectsVerified: manifest.objects.length, totalBytes };
}

export interface StorageRestoreResult {
  readonly restoredObjects: number;
  readonly restoredBytes: number;
  readonly keys: readonly string[];
}

/**
 * Restores S3 objects from a storage backup manifest: each backup copy is
 * verified against the manifest (size + SHA-256) before the original object
 * key is rewritten, then the restored object is read back and verified again.
 * Without `keys` every object in the manifest is restored.
 */
export async function restoreStorageFromBackup(
  storage: BackupStorage,
  manifest: StorageManifestDocument,
  backupRunId: string,
  keys?: readonly string[],
): Promise<StorageRestoreResult> {
  let selected: readonly StorageManifestEntry[];
  if (keys && keys.length > 0) {
    const byKey = new Map(manifest.objects.map((entry) => [entry.key, entry]));
    selected = keys.map((key) => {
      const entry = byKey.get(key);
      if (!entry) {
        throw new PermanentBackupError(
          "storage_object_not_in_backup",
          `Requested object is not present in the latest storage backup: ${key}.`,
        );
      }
      return entry;
    });
  } else {
    selected = manifest.objects;
  }

  let restoredBytes = 0;
  const restoredKeys: string[] = [];
  for (const entry of selected) {
    const copyKey = storageObjectCopyKey(backupRunId, entry.key);
    let bytes: Buffer;
    try {
      bytes = await storage.getObject(copyKey);
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new PermanentBackupError(
          "storage_backup_missing",
          `S3 backup copy is missing for object: ${entry.key}.`,
        );
      }
      throw error;
    }
    if (bytes.byteLength !== entry.sizeBytes || sha256Hex(bytes) !== entry.sha256) {
      throw new PermanentBackupError(
        "storage_backup_corrupt",
        `S3 backup copy integrity check failed for object: ${entry.key}.`,
      );
    }
    await storage.putObject(entry.key, bytes, "application/octet-stream");
    const restored = await storage.getObject(entry.key);
    if (restored.byteLength !== entry.sizeBytes || sha256Hex(restored) !== entry.sha256) {
      throw new PermanentBackupError(
        "storage_restore_mismatch",
        `Restored S3 object integrity check failed for object: ${entry.key}.`,
      );
    }
    restoredBytes += restored.byteLength;
    restoredKeys.push(entry.key);
  }
  return { restoredObjects: restoredKeys.length, restoredBytes, keys: restoredKeys };
}
