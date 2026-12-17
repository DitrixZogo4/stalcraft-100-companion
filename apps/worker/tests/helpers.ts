import {
  assertPostgres18,
  checkConnection,
  createDbClient,
  loadLocalEnv,
  type DbClient,
} from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import { createLogger, type Logger, type LogLevel } from "../src/logger.ts";

export function getTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  loadLocalEnv();
  const raw = env.TEST_DATABASE_URL?.trim();
  if (!raw) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Point it to a disposable PostgreSQL 18 database whose name ends with _test.",
    );
  }
  const name = new URL(raw).pathname.replace(/^\//, "");
  if (!/_test$/.test(name)) {
    throw new Error(`TEST_DATABASE_URL must point to a *_test database, got "${name}".`);
  }
  return raw;
}

export async function createTestClient(): Promise<DbClient> {
  const client = createDbClient(getTestDatabaseUrl());
  const info = await checkConnection(client);
  assertPostgres18(info);
  return client;
}

/** Drops application and pg-boss schemas so every test starts from a clean database. */
export async function resetWorkerTestDatabase(client: DbClient): Promise<void> {
  await client.pool.query('DROP EXTENSION IF EXISTS "citext" CASCADE');
  await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.pool.query("DROP SCHEMA IF EXISTS pgboss CASCADE");
  await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.pool.query("CREATE SCHEMA public");
  await applyMigrations(client);
}

export async function dropPgBossSchema(client: DbClient): Promise<void> {
  await client.pool.query("DROP SCHEMA IF EXISTS pgboss CASCADE");
}

export interface CapturedLog {
  readonly level: LogLevel;
  readonly line: string;
  readonly record: Record<string, unknown>;
}

export function createCapturingLogger(): { logger: Logger; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  const logger = createLogger({
    service: "stalcraft-worker-test",
    sink: (line, level) => {
      logs.push({ level, line, record: JSON.parse(line) as Record<string, unknown> });
    },
  });
  return { logger, logs };
}

export async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for condition${lastError ? `: ${String(lastError)}` : ""}.`,
  );
}
