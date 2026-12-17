import { getDatabaseUrl } from "@stalcraft/db/client";
import { DEFAULT_S3_TIMEOUT_MS, type S3Config } from "./s3.ts";

export const DEFAULT_PG_BOSS_SCHEMA = "pgboss";
/** pg-boss 12.42.2 rejects schema names longer than 50 bytes (`Name cannot exceed 50 bytes`). */
export const MAX_PG_BOSS_SCHEMA_BYTES = 50;
export const DEFAULT_WORKER_CONCURRENCY = 1;
export const MIN_WORKER_CONCURRENCY = 1;
export const MAX_WORKER_CONCURRENCY = 10;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
export const MIN_SHUTDOWN_TIMEOUT_MS = 1_000;
export const MAX_SHUTDOWN_TIMEOUT_MS = 60_000;
export const DEFAULT_S3_REGION = "us-east-1";
export const MIN_S3_TIMEOUT_MS = 1_000;
export const MAX_S3_TIMEOUT_MS = 60_000;

export interface WorkerConfig {
  readonly databaseUrl: string;
  readonly pgBossSchema: string;
  readonly smokeJobEnabled: boolean;
  readonly concurrency: number;
  readonly shutdownTimeoutMs: number;
  /** S3/MinIO snapshot storage; null when S3_* variables are not configured. */
  readonly s3: S3Config | null;
  /**
   * Optional maintenance connection used only to CREATE/DROP the isolated
   * temporary database during `backup-verify`. When null the worker connects
   * to database `postgres` on the same server with the DATABASE_URL
   * credentials.
   */
  readonly backupRestoreMaintenanceUrl: string | null;
}

function parseBooleanFlag(name: string, raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "false") {
    return false;
  }
  if (value === "true") {
    return true;
  }
  throw new Error(`${name} must be "true" or "false".`);
}

function parseBoundedInt(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = raw?.trim();
  if (!value) {
    return fallback;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

/**
 * Reads optional S3/MinIO snapshot storage settings. When none of the S3_*
 * variables are set the worker still starts (scheduler/smoke job work), but
 * source polling fails loudly instead of pretending a snapshot was saved.
 * Error messages name the offending variable and never include secret values.
 */
export function loadS3Config(env: NodeJS.ProcessEnv = process.env): S3Config | null {
  const endpointRaw = env.S3_ENDPOINT?.trim();
  const bucket = env.S3_BUCKET?.trim();
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  const anySet = Boolean(endpointRaw || bucket || accessKeyId || secretAccessKey);
  if (!anySet) {
    return null;
  }
  if (!endpointRaw) {
    throw new Error("S3_ENDPOINT is required when S3 snapshot storage is configured.");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    throw new Error("S3_ENDPOINT must be a valid http:// or https:// URL.");
  }
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    throw new Error("S3_ENDPOINT must use http:// or https://.");
  }
  if (endpoint.username !== "" || endpoint.password !== "") {
    throw new Error("S3_ENDPOINT must not contain embedded credentials.");
  }
  if (!bucket) {
    throw new Error("S3_BUCKET is required when S3 snapshot storage is configured.");
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error("S3_BUCKET must be a valid S3 bucket name (3-63 lowercase characters).");
  }
  if (!accessKeyId) {
    throw new Error("S3_ACCESS_KEY_ID is required when S3 snapshot storage is configured.");
  }
  if (!secretAccessKey) {
    throw new Error("S3_SECRET_ACCESS_KEY is required when S3 snapshot storage is configured.");
  }
  const region = env.S3_REGION?.trim() || DEFAULT_S3_REGION;
  if (!/^[a-z0-9-]{2,32}$/.test(region)) {
    throw new Error("S3_REGION must be a valid AWS region name.");
  }
  const timeoutMs = parseBoundedInt(
    "S3_TIMEOUT_MS",
    env.S3_TIMEOUT_MS,
    DEFAULT_S3_TIMEOUT_MS,
    MIN_S3_TIMEOUT_MS,
    MAX_S3_TIMEOUT_MS,
  );
  return {
    endpoint: `${endpoint.protocol}//${endpoint.host}${endpoint.pathname.replace(/\/$/, "")}`,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: parseBooleanFlagWithDefault(
      "S3_FORCE_PATH_STYLE",
      env.S3_FORCE_PATH_STYLE,
      true,
    ),
    timeoutMs,
  };
}

function parseBooleanFlagWithDefault(
  name: string,
  raw: string | undefined,
  fallback: boolean,
): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    return fallback;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  throw new Error(`${name} must be "true" or "false".`);
}

/**
 * Reads the optional maintenance connection URL for backup-verify restores.
 * Error messages name the variable and never include the URL or credentials.
 */
export function loadBackupRestoreMaintenanceUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env.BACKUP_RESTORE_MAINTENANCE_URL?.trim();
  if (!raw) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      "BACKUP_RESTORE_MAINTENANCE_URL must be a valid postgres:// or postgresql:// URL.",
    );
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      "BACKUP_RESTORE_MAINTENANCE_URL must use the postgres:// or postgresql:// scheme.",
    );
  }
  const databaseName = parsed.pathname.replace(/^\//, "");
  if (!databaseName) {
    throw new Error("BACKUP_RESTORE_MAINTENANCE_URL must include a database name.");
  }
  return raw;
}

/**
 * Reads and validates worker configuration from the environment.
 * Error messages never include DATABASE_URL or other secret values.
 */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const databaseUrl = getDatabaseUrl(env);

  const pgBossSchema = env.WORKER_PG_BOSS_SCHEMA?.trim() || DEFAULT_PG_BOSS_SCHEMA;
  if (!/^[a-z_][a-z0-9_]*$/i.test(pgBossSchema)) {
    throw new Error(
      "WORKER_PG_BOSS_SCHEMA must be a valid PostgreSQL identifier (letters, digits, underscores; cannot start with a digit).",
    );
  }
  if (Buffer.byteLength(pgBossSchema, "utf8") > MAX_PG_BOSS_SCHEMA_BYTES) {
    throw new Error(
      `WORKER_PG_BOSS_SCHEMA must not exceed ${MAX_PG_BOSS_SCHEMA_BYTES} bytes (pg-boss schema name limit).`,
    );
  }

  return {
    databaseUrl,
    pgBossSchema,
    smokeJobEnabled: parseBooleanFlag("WORKER_SMOKE_JOB", env.WORKER_SMOKE_JOB),
    concurrency: parseBoundedInt(
      "WORKER_CONCURRENCY",
      env.WORKER_CONCURRENCY,
      DEFAULT_WORKER_CONCURRENCY,
      MIN_WORKER_CONCURRENCY,
      MAX_WORKER_CONCURRENCY,
    ),
    shutdownTimeoutMs: parseBoundedInt(
      "WORKER_SHUTDOWN_TIMEOUT_MS",
      env.WORKER_SHUTDOWN_TIMEOUT_MS,
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
      MIN_SHUTDOWN_TIMEOUT_MS,
      MAX_SHUTDOWN_TIMEOUT_MS,
    ),
    s3: loadS3Config(env),
    backupRestoreMaintenanceUrl: loadBackupRestoreMaintenanceUrl(env),
  };
}
