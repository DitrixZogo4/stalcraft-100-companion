import { getDatabaseUrl } from "@stalcraft/db/client";

export const DEFAULT_PG_BOSS_SCHEMA = "pgboss";
/** pg-boss 12.42.2 rejects schema names longer than 50 bytes (`Name cannot exceed 50 bytes`). */
export const MAX_PG_BOSS_SCHEMA_BYTES = 50;
export const DEFAULT_WORKER_CONCURRENCY = 1;
export const MIN_WORKER_CONCURRENCY = 1;
export const MAX_WORKER_CONCURRENCY = 10;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
export const MIN_SHUTDOWN_TIMEOUT_MS = 1_000;
export const MAX_SHUTDOWN_TIMEOUT_MS = 60_000;

export interface WorkerConfig {
  readonly databaseUrl: string;
  readonly pgBossSchema: string;
  readonly smokeJobEnabled: boolean;
  readonly concurrency: number;
  readonly shutdownTimeoutMs: number;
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
  };
}
