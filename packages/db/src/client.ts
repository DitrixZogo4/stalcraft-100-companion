import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.ts";

const { Pool } = pg;

/**
 * Low-level `pg` client re-exported for operational tooling (T-802 backup
 * restore creates isolated temporary databases with CREATE/DROP DATABASE,
 * which must run on a dedicated connection rather than the shared pool).
 */
export { Client as PgClient } from "pg";
export type { PoolClient as PgPoolClient } from "pg";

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

export const HEALTH_CHECK_TIMEOUT_MS = 3_000;

export interface DatabaseHealthCheckOptions {
  /** Defaults to `DATABASE_URL`. */
  databaseUrl?: string;
  /** Total timeout budget in milliseconds (default 3000). */
  timeoutMs?: number;
}

/**
 * Bounded PostgreSQL health check (`SELECT 1`) for `/api/health`.
 *
 * Uses a dedicated short-lived `pg.Client` (never the shared pool, so other
 * application queries are unaffected) with pg-native timeout controls:
 * - `connectionTimeoutMillis` bounds TCP connect + startup handshake; pg
 *   destroys the socket and rejects the connect promise on timeout;
 * - `statement_timeout` makes PostgreSQL cancel the query server-side, so no
 *   orphaned backend query keeps running after a timeout;
 * - `query_timeout` bounds the client-side wait for a response (e.g. a hung
 *   or unresponsive server after handshake);
 * - an overall safety timer calls `client.end()`, which force-destroys the
 *   socket if a query/connect is still active at the deadline.
 *
 * The client is always closed in `finally`, so a timed-out check never leaves
 * a pending query, socket or occupied pooled connection behind. Background
 * client errors are swallowed via a no-op `error` listener and never become
 * unhandled events.
 */
export async function checkDatabaseHealth(options: DatabaseHealthCheckOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? HEALTH_CHECK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive number.");
  }
  const timeout = Math.max(1, Math.trunc(timeoutMs));
  const databaseUrl = options.databaseUrl ?? getDatabaseUrl();

  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: timeout,
    statement_timeout: timeout,
    query_timeout: timeout,
    application_name: "stalcraft-health",
  });
  // A destroyed/hung socket must never surface as an unhandled 'error' event.
  client.on("error", () => {});

  const forceClose = () => {
    // end() destroys the socket when a query/connect is still active.
    void client.end().catch(() => {});
  };
  const overallTimer = setTimeout(forceClose, timeout);

  try {
    await client.connect();
    await client.query("select 1");
  } finally {
    clearTimeout(overallTimer);
    try {
      await client.end();
    } catch {
      // end() destroys the socket on an active query/broken connection.
    }
  }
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
