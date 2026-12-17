import {
  assertPostgres18,
  checkConnection,
  createDbClient,
  loadLocalEnv,
  type DbClient,
} from "@stalcraft/db/client";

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

export async function resetTestDatabase(client: DbClient): Promise<void> {
  await client.pool.query('DROP EXTENSION IF EXISTS "citext" CASCADE');
  await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.pool.query("CREATE SCHEMA public");
}
