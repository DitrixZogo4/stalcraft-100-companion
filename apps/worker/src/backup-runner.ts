import type { DbClient } from "@stalcraft/db/client";
import { backupRuns } from "@stalcraft/db/schema";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { dumpDatabase, restoreDatabaseBackup } from "./backup-db.ts";
import { PermanentBackupError } from "./backup-errors.ts";
import {
  dbBackupObjectKey,
  parseDbBackup,
  parseStorageManifest,
  serializeDbBackup,
  sha256Hex,
} from "./backup-format.ts";
import {
  createStorageBackup,
  restoreStorageFromBackup,
  verifyStorageBackup,
} from "./backup-storage.ts";
import { sanitizeErrorMessage } from "./errors.ts";
import type { Logger } from "./logger.ts";
import { S3StorageError, type BackupStorage } from "./s3.ts";

export type BackupRunType = typeof backupRuns.$inferInsert.backupType;
type BackupRunRow = typeof backupRuns.$inferSelect;

export interface BackupRunnerDeps {
  readonly client: DbClient;
  readonly storage: BackupStorage | null;
  /** S3 bucket name recorded in storage manifests (may be null in tests). */
  readonly bucket?: string | null;
  /** Working database connection URL; used to derive the temporary restore database. */
  readonly databaseUrl: string;
  /** Optional maintenance connection URL override for CREATE/DROP DATABASE. */
  readonly maintenanceUrl?: string | null;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

export interface BackupRunContext {
  readonly jobRunId?: string | null;
}

export interface BackupActionResult {
  readonly stats: Record<string, unknown>;
}

function requireStorage(deps: BackupRunnerDeps): BackupStorage {
  if (!deps.storage) {
    throw new PermanentBackupError(
      "storage_not_configured",
      "Backup storage (S3) is not configured; refusing to run a backup operation.",
    );
  }
  return deps.storage;
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof S3StorageError && error.status === 404;
}

async function startBackupRun(
  client: DbClient,
  input: {
    readonly backupType: BackupRunType;
    readonly jobRunId?: string | null | undefined;
    readonly startedAt: Date;
  },
): Promise<string> {
  const [row] = await client.db
    .insert(backupRuns)
    .values({
      backupType: input.backupType,
      jobRunId: input.jobRunId ?? null,
      startedAt: input.startedAt,
      status: "running",
    })
    .returning({ id: backupRuns.id });
  if (!row) {
    throw new Error("Failed to create a backup_runs row.");
  }
  return row.id;
}

async function finishBackupRunOk(
  client: DbClient,
  input: {
    readonly id: string;
    readonly finishedAt: Date;
    readonly objectKey: string | null;
    readonly sizeBytes: number | null;
    readonly checksum: string | null;
    readonly note: string;
  },
): Promise<void> {
  await client.db
    .update(backupRuns)
    .set({
      status: "ok",
      finishedAt: input.finishedAt,
      objectKey: input.objectKey,
      sizeBytes: input.sizeBytes,
      checksum: input.checksum,
      note: input.note,
    })
    .where(eq(backupRuns.id, input.id));
}

/**
 * Marks a backup run as failed and stores only a sanitized diagnostic note.
 * Never includes connection strings, credentials or tokens.
 */
async function finishBackupRunError(
  client: DbClient,
  logger: Logger | undefined,
  input: { readonly id: string; readonly finishedAt: Date; readonly error: unknown },
): Promise<string> {
  const safeNote = sanitizeErrorMessage(input.error);
  try {
    await client.db
      .update(backupRuns)
      .set({
        status: "error",
        finishedAt: input.finishedAt,
        note: safeNote,
      })
      .where(eq(backupRuns.id, input.id));
  } catch (recordError) {
    logger?.error("backup_run_failure_record_failed", {
      backupRunId: input.id,
      error: sanitizeErrorMessage(recordError),
    });
  }
  return safeNote;
}

async function findLatestSuccessfulBackup(
  client: DbClient,
  backupType: BackupRunType,
): Promise<BackupRunRow | null> {
  const rows = await client.db
    .select()
    .from(backupRuns)
    .where(
      and(
        eq(backupRuns.backupType, backupType),
        eq(backupRuns.status, "ok"),
        isNotNull(backupRuns.objectKey),
      ),
    )
    .orderBy(desc(backupRuns.startedAt), desc(backupRuns.id))
    .limit(1);
  return rows[0] ?? null;
}

function totalRows(tables: readonly { readonly rowCount: number }[]): number {
  return tables.reduce((sum, table) => sum + table.rowCount, 0);
}

/**
 * T-802: consistent PostgreSQL backup stored in S3.
 *
 * A `backup_runs` row (`db_full`) is created first so failures are always
 * journaled; the dump is read in one repeatable-read snapshot, uploaded under
 * `backups/db/<timestamp>-<runId>.json`, read back and compared (size +
 * SHA-256) before the run is marked `ok`.
 */
export async function runDbBackup(
  deps: BackupRunnerDeps,
  context: BackupRunContext = {},
): Promise<BackupActionResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const runId = await startBackupRun(deps.client, {
    backupType: "db_full",
    jobRunId: context.jobRunId,
    startedAt,
  });
  try {
    const storage = requireStorage(deps);
    const document = await dumpDatabase(deps.client, { now });
    const bytes = serializeDbBackup(document);
    const checksum = sha256Hex(bytes);
    const objectKey = dbBackupObjectKey(runId, startedAt);
    await storage.putObject(objectKey, bytes, "application/json");
    const readBack = await storage.getObject(objectKey);
    if (readBack.byteLength !== bytes.byteLength || sha256Hex(readBack) !== checksum) {
      throw new PermanentBackupError(
        "backup_readback_mismatch",
        "DB backup object integrity check failed after upload.",
      );
    }
    const rows = totalRows(document.tables);
    await finishBackupRunOk(deps.client, {
      id: runId,
      finishedAt: now(),
      objectKey,
      sizeBytes: bytes.byteLength,
      checksum,
      note: `db_full ok: tables=${document.tables.length} rows=${rows} bytes=${bytes.byteLength} server=${document.serverVersion}`,
    });
    deps.logger?.info("backup_db_completed", {
      backupRunId: runId,
      backupObjectKey: objectKey,
      sizeBytes: bytes.byteLength,
      checksum,
      tables: document.tables.length,
      rows,
      jobRunId: context.jobRunId ?? null,
    });
    return {
      stats: {
        kind: "db_backup",
        backupRunId: runId,
        backupObjectKey: objectKey,
        sizeBytes: bytes.byteLength,
        checksum,
        tables: document.tables.length,
        rows,
        serverVersion: document.serverVersion,
      },
    };
  } catch (error) {
    await finishBackupRunError(deps.client, deps.logger, {
      id: runId,
      finishedAt: now(),
      error,
    });
    throw error;
  }
}

/**
 * T-802: S3 storage manifest backup. Copies every object outside `backups/`
 * under the backup prefix, verifies each copy and stores the manifest.
 */
export async function runStorageBackup(
  deps: BackupRunnerDeps,
  context: BackupRunContext = {},
): Promise<BackupActionResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const runId = await startBackupRun(deps.client, {
    backupType: "storage_manifest",
    jobRunId: context.jobRunId,
    startedAt,
  });
  try {
    const storage = requireStorage(deps);
    const result = await createStorageBackup(storage, {
      backupRunId: runId,
      startedAt,
      bucket: deps.bucket ?? "unknown",
    });
    await finishBackupRunOk(deps.client, {
      id: runId,
      finishedAt: now(),
      objectKey: result.manifestKey,
      sizeBytes: result.manifestBytes.byteLength,
      checksum: result.checksum,
      note: `storage_manifest ok: objects=${result.objectsCount} bytes=${result.totalBytes}`,
    });
    deps.logger?.info("backup_storage_completed", {
      backupRunId: runId,
      manifestObjectKey: result.manifestKey,
      objects: result.objectsCount,
      bytes: result.totalBytes,
      checksum: result.checksum,
      jobRunId: context.jobRunId ?? null,
    });
    return {
      stats: {
        kind: "storage_backup",
        backupRunId: runId,
        manifestObjectKey: result.manifestKey,
        objects: result.objectsCount,
        bytes: result.totalBytes,
        checksum: result.checksum,
      },
    };
  } catch (error) {
    await finishBackupRunError(deps.client, deps.logger, {
      id: runId,
      finishedAt: now(),
      error,
    });
    throw error;
  }
}

/**
 * T-802 `backup-verify`: proves that the latest backups can actually be
 * restored.
 *
 * 1. Finds the latest successful `db_full` and `storage_manifest` backup runs;
 * 2. downloads the DB backup object, checks its size and SHA-256 against the
 *    recorded `backup_runs` values and validates the artifact structure;
 * 3. restores it into a brand-new isolated temporary database, compares every
 *    table's row count and row-set checksum and all schema object counts, and
 *    drops the temporary database;
 * 4. downloads the storage manifest, checks its size/SHA-256 and verifies
 *    every backup copy listed in it (size + SHA-256);
 * 5. journals the result in `backup_runs` (`verify_restore`, `ok`/`error`).
 */
export async function runVerifyRestore(
  deps: BackupRunnerDeps,
  context: BackupRunContext = {},
): Promise<BackupActionResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const verifyRunId = await startBackupRun(deps.client, {
    backupType: "verify_restore",
    jobRunId: context.jobRunId,
    startedAt,
  });
  try {
    const storage = requireStorage(deps);

    const latestDbBackup = await findLatestSuccessfulBackup(deps.client, "db_full");
    if (!latestDbBackup || !latestDbBackup.objectKey) {
      throw new PermanentBackupError(
        "no_backup_found",
        "No successful db_full backup found to verify.",
      );
    }
    const latestStorageBackup = await findLatestSuccessfulBackup(deps.client, "storage_manifest");
    if (!latestStorageBackup || !latestStorageBackup.objectKey) {
      throw new PermanentBackupError(
        "no_backup_found",
        "No successful storage_manifest backup found to verify.",
      );
    }

    let dbBackupBytes: Buffer;
    try {
      dbBackupBytes = await storage.getObject(latestDbBackup.objectKey);
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new PermanentBackupError(
          "backup_object_missing",
          `DB backup object is missing from storage (backup run ${latestDbBackup.id}).`,
        );
      }
      throw error;
    }
    if (
      latestDbBackup.sizeBytes !== null &&
      dbBackupBytes.byteLength !== latestDbBackup.sizeBytes
    ) {
      throw new PermanentBackupError(
        "backup_checksum_mismatch",
        `DB backup object size mismatch (expected ${latestDbBackup.sizeBytes} bytes, got ${dbBackupBytes.byteLength}).`,
      );
    }
    const dbChecksum = sha256Hex(dbBackupBytes);
    if (latestDbBackup.checksum !== null && dbChecksum !== latestDbBackup.checksum) {
      throw new PermanentBackupError(
        "backup_checksum_mismatch",
        "DB backup object checksum mismatch: the artifact is corrupted or was modified.",
      );
    }
    const dbDocument = parseDbBackup(dbBackupBytes);

    const restoreResult = await restoreDatabaseBackup(
      { databaseUrl: deps.databaseUrl, maintenanceUrl: deps.maintenanceUrl ?? null },
      dbDocument,
    );

    let manifestBytes: Buffer;
    try {
      manifestBytes = await storage.getObject(latestStorageBackup.objectKey);
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new PermanentBackupError(
          "backup_object_missing",
          `Storage manifest object is missing from storage (backup run ${latestStorageBackup.id}).`,
        );
      }
      throw error;
    }
    if (
      latestStorageBackup.sizeBytes !== null &&
      manifestBytes.byteLength !== latestStorageBackup.sizeBytes
    ) {
      throw new PermanentBackupError(
        "backup_checksum_mismatch",
        `Storage manifest size mismatch (expected ${latestStorageBackup.sizeBytes} bytes, got ${manifestBytes.byteLength}).`,
      );
    }
    const manifestChecksum = sha256Hex(manifestBytes);
    if (
      latestStorageBackup.checksum !== null &&
      manifestChecksum !== latestStorageBackup.checksum
    ) {
      throw new PermanentBackupError(
        "backup_checksum_mismatch",
        "Storage manifest checksum mismatch: the artifact is corrupted or was modified.",
      );
    }
    const manifest = parseStorageManifest(manifestBytes);
    const storageVerification = await verifyStorageBackup(
      storage,
      manifest,
      latestStorageBackup.id,
    );

    await finishBackupRunOk(deps.client, {
      id: verifyRunId,
      finishedAt: now(),
      objectKey: latestDbBackup.objectKey,
      sizeBytes: dbBackupBytes.byteLength,
      checksum: dbChecksum,
      note:
        `verify_restore ok: backup=${latestDbBackup.id} tables=${restoreResult.tablesRestored} ` +
        `rows=${restoreResult.rowsRestored} storageBackup=${latestStorageBackup.id} ` +
        `storageObjects=${storageVerification.objectsVerified}`,
    });
    deps.logger?.info("backup_verify_completed", {
      backupRunId: verifyRunId,
      verifiedBackupRunId: latestDbBackup.id,
      backupObjectKey: latestDbBackup.objectKey,
      tablesRestored: restoreResult.tablesRestored,
      rowsRestored: restoreResult.rowsRestored,
      storageBackupRunId: latestStorageBackup.id,
      storageObjectsVerified: storageVerification.objectsVerified,
      storageBytesVerified: storageVerification.totalBytes,
      databaseRestored: true,
      temporaryDatabaseDropped: true,
      jobRunId: context.jobRunId ?? null,
    });
    return {
      stats: {
        kind: "verify_restore",
        verifyBackupRunId: verifyRunId,
        verifiedBackupRunId: latestDbBackup.id,
        backupObjectKey: latestDbBackup.objectKey,
        tablesRestored: restoreResult.tablesRestored,
        rowsRestored: restoreResult.rowsRestored,
        storageBackupRunId: latestStorageBackup.id,
        storageObjectsVerified: storageVerification.objectsVerified,
        storageBytesVerified: storageVerification.totalBytes,
        databaseRestored: true,
        temporaryDatabaseDropped: true,
      },
    };
  } catch (error) {
    await finishBackupRunError(deps.client, deps.logger, {
      id: verifyRunId,
      finishedAt: now(),
      error,
    });
    throw error;
  }
}

/**
 * Restores S3 objects (all or selected keys) from the latest successful
 * storage manifest backup. Each backup copy and each restored object is
 * verified by size and SHA-256. Journaled in `job_runs` by the job wrapper.
 */
export async function runStorageRestore(
  deps: BackupRunnerDeps,
  input: { readonly keys?: readonly string[] } = {},
  context: BackupRunContext = {},
): Promise<BackupActionResult> {
  const storage = requireStorage(deps);
  const latestStorageBackup = await findLatestSuccessfulBackup(deps.client, "storage_manifest");
  if (!latestStorageBackup || !latestStorageBackup.objectKey) {
    throw new PermanentBackupError(
      "no_backup_found",
      "No successful storage_manifest backup found to restore from.",
    );
  }
  let manifestBytes: Buffer;
  try {
    manifestBytes = await storage.getObject(latestStorageBackup.objectKey);
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new PermanentBackupError(
        "backup_object_missing",
        `Storage manifest object is missing from storage (backup run ${latestStorageBackup.id}).`,
      );
    }
    throw error;
  }
  if (
    latestStorageBackup.sizeBytes !== null &&
    manifestBytes.byteLength !== latestStorageBackup.sizeBytes
  ) {
    throw new PermanentBackupError(
      "backup_checksum_mismatch",
      "Storage manifest size mismatch: the artifact is corrupted or was modified.",
    );
  }
  const manifestChecksum = sha256Hex(manifestBytes);
  if (latestStorageBackup.checksum !== null && manifestChecksum !== latestStorageBackup.checksum) {
    throw new PermanentBackupError(
      "backup_checksum_mismatch",
      "Storage manifest checksum mismatch: the artifact is corrupted or was modified.",
    );
  }
  const manifest = parseStorageManifest(manifestBytes);
  const result = await restoreStorageFromBackup(
    storage,
    manifest,
    latestStorageBackup.id,
    input.keys,
  );
  deps.logger?.info("backup_storage_restored", {
    storageBackupRunId: latestStorageBackup.id,
    restoredObjects: result.restoredObjects,
    restoredBytes: result.restoredBytes,
    jobRunId: context.jobRunId ?? null,
  });
  return {
    stats: {
      kind: "restore_storage",
      storageBackupRunId: latestStorageBackup.id,
      restoredObjects: result.restoredObjects,
      restoredBytes: result.restoredBytes,
    },
  };
}
