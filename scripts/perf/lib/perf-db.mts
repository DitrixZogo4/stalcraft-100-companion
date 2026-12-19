import { randomBytes } from "node:crypto";
import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  loadLocalEnv,
  redactDatabaseUrl,
  type DbClient,
  type ConnectionInfo,
} from "../../../packages/db/src/client.ts";
import {
  applyMigrations,
  countAppliedMigrations,
  readJournal,
} from "../../../packages/db/src/migrations.ts";

const PERF_DB_PATTERN = /^stalcraft_perf_[0-9a-f]{12}$/;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface PerfDatabaseHandle {
  readonly name: string;
  readonly url: string;
  readonly adminUrl: string;
  readonly admin: DbClient;
  readonly client: DbClient;
  readonly connectionInfo: ConnectionInfo;
  readonly appliedMigrations: number;
  readonly expectedMigrations: number;
  dropped: boolean;
}

export function resolveBaseDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  loadLocalEnv();
  const raw =
    env.PERF_DATABASE_URL?.trim() ||
    env.TEST_DATABASE_URL?.trim() ||
    env.DATABASE_URL?.trim() ||
    "";
  if (!raw) {
    throw new Error(
      "T-804 benchmark requires PERF_DATABASE_URL, TEST_DATABASE_URL or DATABASE_URL pointing to a local PostgreSQL 18 server.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Database URL is not a valid connection URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Database URL must use the postgres:// or postgresql:// scheme.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to run the T-804 benchmark against non-local PostgreSQL host "${host}". Only 127.0.0.1/localhost/::1 are allowed.`,
    );
  }
  return raw;
}

export function assertLocalDatabaseUrl(databaseUrl: string): URL {
  const parsed = new URL(databaseUrl);
  const host = parsed.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing non-local PostgreSQL host "${host}".`);
  }
  return parsed;
}

function adminUrlFor(baseUrl: string): string {
  const parsed = assertLocalDatabaseUrl(baseUrl);
  const admin = new URL(parsed.toString());
  admin.pathname = "/postgres";
  return admin.toString();
}

function databaseNameFromUrl(databaseUrl: string): string {
  return new URL(databaseUrl).pathname.replace(/^\//, "");
}

export function isValidPerfDatabaseName(name: string): boolean {
  return PERF_DB_PATTERN.test(name);
}

export function generatePerfDatabaseName(): string {
  return `stalcraft_perf_${randomBytes(6).toString("hex")}`;
}

export async function createPerfDatabase(baseUrl: string): Promise<PerfDatabaseHandle> {
  const baseName = databaseNameFromUrl(baseUrl);
  const adminUrl = adminUrlFor(baseUrl);
  const admin = createDbClient(adminUrl);
  let name = "";
  try {
    const info = await checkConnection(admin);
    assertPostgres18(info);
    const current = await admin.pool.query<{ db: string }>("select current_database() as db");
    if (current.rows[0]?.db !== "postgres") {
      throw new Error(
        `Administrative connection must use the "postgres" maintenance database, got "${current.rows[0]?.db ?? "unknown"}".`,
      );
    }
    name = generatePerfDatabaseName();
    if (!isValidPerfDatabaseName(name) || name === baseName || name === "postgres") {
      throw new Error("Generated performance database name failed validation.");
    }
    await admin.pool.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    const parsed = new URL(baseUrl);
    parsed.pathname = `/${name}`;
    const url = parsed.toString();
    const client = createDbClient(url);
    try {
      await applyMigrations(client);
      const appliedMigrations = await countAppliedMigrations(client);
      const expectedMigrations = readJournal().entries.length;
      if (appliedMigrations !== expectedMigrations) {
        throw new Error(
          `Expected ${expectedMigrations} applied migrations in ${name}, found ${appliedMigrations}.`,
        );
      }
      const perfInfo = await checkConnection(client);
      assertPostgres18(perfInfo);
      return {
        name,
        url,
        adminUrl,
        admin,
        client,
        connectionInfo: perfInfo,
        appliedMigrations,
        expectedMigrations,
        dropped: false,
      };
    } catch (error) {
      await closeDbClient(client).catch(() => undefined);
      await dropCreatedDatabase(admin, name, adminUrl).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await closeDbClient(admin).catch(() => undefined);
    throw error;
  }
}

async function dropCreatedDatabase(admin: DbClient, name: string, adminUrl: string): Promise<void> {
  assertLocalDatabaseUrl(adminUrl);
  if (!isValidPerfDatabaseName(name) || name === "postgres") {
    throw new Error(`Refusing to drop database with unexpected name "${name}".`);
  }
  const current = await admin.pool.query<{ db: string }>("select current_database() as db");
  if (current.rows[0]?.db !== "postgres" || current.rows[0]?.db === name) {
    throw new Error("Refusing to drop a database from an unexpected maintenance connection.");
  }
  const exists = await admin.pool.query<{ datname: string }>(
    "select datname from pg_database where datname = $1",
    [name],
  );
  if (exists.rows.length === 0) {
    return;
  }
  await admin.pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

/**
 * Closes the performance database pools and drops ONLY the database created by
 * this run. Safe to call multiple times; never touches the base/working DB.
 */
export async function cleanupPerfDatabase(handle: PerfDatabaseHandle): Promise<void> {
  if (handle.dropped) {
    return;
  }
  handle.dropped = true;
  await closeDbClient(handle.client).catch(() => undefined);
  try {
    await dropCreatedDatabase(handle.admin, handle.name, handle.adminUrl);
  } finally {
    await closeDbClient(handle.admin).catch(() => undefined);
  }
}

export function describeDatabase(url: string): string {
  return redactDatabaseUrl(url);
}
