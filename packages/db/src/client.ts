import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.ts";

const { Pool } = pg;

export type Database = NodePgDatabase<typeof schema>;

export interface DbClient {
  readonly pool: pg.Pool;
  readonly db: Database;
}

/**
 * Loads the root `.env` file when present. Missing file is not an error:
 * environment variables may be provided by the process environment instead.
 */
export function loadLocalEnv(): void {
  try {
    process.loadEnvFile(new URL("../../../.env", import.meta.url));
  } catch {
    // No .env file — rely on process environment.
  }
}

export function getDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.DATABASE_URL?.trim();
  if (!raw) {
    throw new Error(
      "DATABASE_URL is not set. Copy .env.example to .env and configure a PostgreSQL 18 connection.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL is not a valid connection URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use the postgres:// or postgresql:// scheme.");
  }
  return raw;
}

/**
 * Returns a safe representation of a PostgreSQL connection URL:
 * scheme, host, port and database name only. Credentials and query
 * parameters (which may contain secrets) are never included.
 */
export function redactDatabaseUrl(databaseUrl: string): string {
  try {
    const parsed = new URL(databaseUrl);
    const host = parsed.hostname || "localhost";
    const port = parsed.port || "5432";
    const database = parsed.pathname.replace(/^\//, "") || "(unknown)";
    return `postgresql://${host}:${port}/${database}`;
  } catch {
    return "postgresql://(invalid-url)";
  }
}

export function createDbClient(databaseUrl: string = getDatabaseUrl()): DbClient {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
  });

  pool.on("error", (error: Error & { code?: string }) => {
    // Never log the connection string or credentials from background pool errors.
    console.error(
      JSON.stringify({
        service: "stalcraft-db",
        event: "pool_error",
        code: error.code ?? "unknown",
      }),
    );
  });

  const db = drizzle(pool, { schema });
  return { pool, db };
}

export async function closeDbClient(client: DbClient): Promise<void> {
  await client.pool.end();
}

export interface ConnectionInfo {
  readonly database: string;
  readonly serverVersion: string;
  readonly serverVersionNum: number;
}

export async function checkConnection(client: DbClient): Promise<ConnectionInfo> {
  const result = await client.pool.query<{
    database: string;
    server_version: string;
    server_version_num: string;
  }>(
    "select current_database() as database, current_setting('server_version') as server_version, current_setting('server_version_num') as server_version_num",
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Connection check returned no rows.");
  }
  return {
    database: row.database,
    serverVersion: row.server_version,
    serverVersionNum: Number(row.server_version_num),
  };
}

export function assertPostgres18(info: ConnectionInfo): void {
  if (
    !Number.isFinite(info.serverVersionNum) ||
    info.serverVersionNum < 180000 ||
    info.serverVersionNum >= 190000
  ) {
    throw new Error(`PostgreSQL 18 is required (connected server: ${info.serverVersion}).`);
  }
}
