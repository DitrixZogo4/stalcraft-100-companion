import { createHash } from "node:crypto";
import { PermanentBackupError } from "./backup-errors.ts";

/**
 * Versioned, self-describing artifacts for T-802:
 *
 * - DB backup: a logical dump of the `public` application schema produced
 *   inside one REPEATABLE READ READ ONLY transaction and stored as JSON
 *   (`stalcraft-logical-backup`). It contains DDL in pre-data / post-data
 *   phases, data as SQL INSERT statements generated server-side with
 *   `quote_nullable`, and per-table row counts and row-set checksums used to
 *   prove that a restored database matches the backup.
 * - S3 storage backup: a manifest listing every object outside the internal
 *   `backups/` prefix with its size and SHA-256, plus byte-for-byte copies of
 *   those objects under the backup prefix.
 */

export const DB_BACKUP_FORMAT = "stalcraft-logical-backup";
export const DB_BACKUP_VERSION = 1;
export const STORAGE_MANIFEST_FORMAT = "stalcraft-storage-manifest";
export const STORAGE_MANIFEST_VERSION = 1;
/** Prefix under which all backup artifacts are stored; excluded from manifests. */
export const BACKUP_S3_PREFIX = "backups";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface DbBackupTableInfo {
  readonly name: string;
  readonly columnCount: number;
  readonly rowCount: number;
  /** MD5 of the sorted per-row `md5(row::text)` hashes, order-independent. */
  readonly checksum: string;
}

export interface DbBackupSchemaCounts {
  readonly extensions: number;
  readonly enums: number;
  readonly tables: number;
  readonly functions: number;
  readonly constraints: number;
  readonly indexes: number;
  readonly triggers: number;
  readonly sequences: number;
}

export interface DbBackupDocument {
  readonly format: typeof DB_BACKUP_FORMAT;
  readonly version: typeof DB_BACKUP_VERSION;
  readonly createdAt: string;
  readonly serverVersion: string;
  readonly counts: DbBackupSchemaCounts;
  readonly tables: readonly DbBackupTableInfo[];
  readonly preDataSql: readonly string[];
  readonly dataSql: readonly string[];
  readonly postDataSql: readonly string[];
}

export interface StorageManifestEntry {
  readonly key: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface StorageManifestDocument {
  readonly format: typeof STORAGE_MANIFEST_FORMAT;
  readonly version: typeof STORAGE_MANIFEST_VERSION;
  readonly createdAt: string;
  readonly sourceBucket: string;
  readonly objects: readonly StorageManifestEntry[];
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function timestampSegment(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function dbBackupObjectKey(backupRunId: string, startedAt: Date): string {
  return `${BACKUP_S3_PREFIX}/db/${timestampSegment(startedAt)}-${backupRunId}.json`;
}

export function storageManifestObjectKey(backupRunId: string): string {
  return `${BACKUP_S3_PREFIX}/storage/${backupRunId}/manifest.json`;
}

export function storageObjectCopyKey(backupRunId: string, objectKey: string): string {
  return `${BACKUP_S3_PREFIX}/storage/${backupRunId}/objects/${objectKey}`;
}

/** Backup artifacts live under `backups/` and must never be backed up again. */
export function isBackupInternalKey(key: string): boolean {
  return key === BACKUP_S3_PREFIX || key.startsWith(`${BACKUP_S3_PREFIX}/`);
}

export function serializeDbBackup(document: DbBackupDocument): Buffer {
  return Buffer.from(JSON.stringify(document), "utf8");
}

export function serializeStorageManifest(manifest: StorageManifestDocument): Buffer {
  return Buffer.from(JSON.stringify(manifest), "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      `Backup artifact field "${field}" must be an array of strings.`,
    );
  }
  return value as string[];
}

function requireNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      `Backup artifact field "${field}" must be a non-negative integer.`,
    );
  }
  return value;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new PermanentBackupError("invalid_backup_artifact", `${label} must be a JSON object.`);
  }
  return value;
}

export function parseDbBackup(bytes: Buffer): DbBackupDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      "DB backup artifact is not valid JSON.",
    );
  }
  const record = requireObject(raw, "DB backup artifact");
  if (record.format !== DB_BACKUP_FORMAT || record.version !== DB_BACKUP_VERSION) {
    throw new PermanentBackupError(
      "unsupported_backup_artifact",
      "DB backup artifact has an unsupported format or version.",
    );
  }
  if (typeof record.createdAt !== "string" || typeof record.serverVersion !== "string") {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      "DB backup artifact is missing createdAt or serverVersion.",
    );
  }
  const countsRecord = requireObject(record.counts, "DB backup artifact counts");
  const counts: DbBackupSchemaCounts = {
    extensions: requireNonNegativeInt(countsRecord.extensions, "counts.extensions"),
    enums: requireNonNegativeInt(countsRecord.enums, "counts.enums"),
    tables: requireNonNegativeInt(countsRecord.tables, "counts.tables"),
    functions: requireNonNegativeInt(countsRecord.functions, "counts.functions"),
    constraints: requireNonNegativeInt(countsRecord.constraints, "counts.constraints"),
    indexes: requireNonNegativeInt(countsRecord.indexes, "counts.indexes"),
    triggers: requireNonNegativeInt(countsRecord.triggers, "counts.triggers"),
    sequences: requireNonNegativeInt(countsRecord.sequences, "counts.sequences"),
  };
  if (!Array.isArray(record.tables)) {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      'DB backup artifact field "tables" must be an array.',
    );
  }
  const tables: DbBackupTableInfo[] = record.tables.map((item, index) => {
    const table = requireObject(item, `DB backup artifact tables[${index}]`);
    if (typeof table.name !== "string" || table.name.length === 0) {
      throw new PermanentBackupError(
        "invalid_backup_artifact",
        `DB backup artifact tables[${index}].name must be a non-empty string.`,
      );
    }
    if (typeof table.checksum !== "string" || !/^[0-9a-f]{32}$/.test(table.checksum)) {
      throw new PermanentBackupError(
        "invalid_backup_artifact",
        `DB backup artifact tables[${index}].checksum must be an MD5 hex digest.`,
      );
    }
    return {
      name: table.name,
      columnCount: requireNonNegativeInt(table.columnCount, `tables[${index}].columnCount`),
      rowCount: requireNonNegativeInt(table.rowCount, `tables[${index}].rowCount`),
      checksum: table.checksum,
    };
  });
  if (counts.tables !== tables.length) {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      "DB backup artifact table count does not match its table list.",
    );
  }
  return {
    format: DB_BACKUP_FORMAT,
    version: DB_BACKUP_VERSION,
    createdAt: record.createdAt,
    serverVersion: record.serverVersion,
    counts,
    tables,
    preDataSql: requireStringArray(record.preDataSql, "preDataSql"),
    dataSql: requireStringArray(record.dataSql, "dataSql"),
    postDataSql: requireStringArray(record.postDataSql, "postDataSql"),
  };
}

export function parseStorageManifest(bytes: Buffer): StorageManifestDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      "Storage manifest is not valid JSON.",
    );
  }
  const record = requireObject(raw, "Storage manifest");
  if (record.format !== STORAGE_MANIFEST_FORMAT || record.version !== STORAGE_MANIFEST_VERSION) {
    throw new PermanentBackupError(
      "unsupported_backup_artifact",
      "Storage manifest has an unsupported format or version.",
    );
  }
  if (typeof record.createdAt !== "string" || typeof record.sourceBucket !== "string") {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      "Storage manifest is missing createdAt or sourceBucket.",
    );
  }
  if (!Array.isArray(record.objects)) {
    throw new PermanentBackupError(
      "invalid_backup_artifact",
      'Storage manifest field "objects" must be an array.',
    );
  }
  const seen = new Set<string>();
  const objects: StorageManifestEntry[] = record.objects.map((item, index) => {
    const entry = requireObject(item, `Storage manifest objects[${index}]`);
    if (typeof entry.key !== "string" || entry.key.length === 0) {
      throw new PermanentBackupError(
        "invalid_backup_artifact",
        `Storage manifest objects[${index}].key must be a non-empty string.`,
      );
    }
    if (isBackupInternalKey(entry.key)) {
      throw new PermanentBackupError(
        "invalid_backup_artifact",
        "Storage manifest must not reference internal backup objects.",
      );
    }
    if (seen.has(entry.key)) {
      throw new PermanentBackupError(
        "invalid_backup_artifact",
        `Storage manifest contains a duplicate key: ${entry.key}.`,
      );
    }
    seen.add(entry.key);
    if (typeof entry.sha256 !== "string" || !SHA256_HEX_PATTERN.test(entry.sha256)) {
      throw new PermanentBackupError(
        "invalid_backup_artifact",
        `Storage manifest objects[${index}].sha256 must be a SHA-256 hex digest.`,
      );
    }
    return {
      key: entry.key,
      sizeBytes: requireNonNegativeInt(entry.sizeBytes, `objects[${index}].sizeBytes`),
      sha256: entry.sha256,
    };
  });
  return {
    format: STORAGE_MANIFEST_FORMAT,
    version: STORAGE_MANIFEST_VERSION,
    createdAt: record.createdAt,
    sourceBucket: record.sourceBucket,
    objects,
  };
}
