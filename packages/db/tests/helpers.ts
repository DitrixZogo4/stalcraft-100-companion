import {
  assertPostgres18,
  checkConnection,
  createDbClient,
  loadLocalEnv,
  type DbClient,
} from "../src/client.ts";

export const EXPECTED_TABLE_COUNT = 67;
export const EXPECTED_MIGRATION_COUNT = 19;

export const REVISION_TABLES = [
  "faction_revisions",
  "item_revisions",
  "quest_revisions",
  "quest_step_revisions",
  "quest_edge_revisions",
  "step_condition_revisions",
  "step_reward_revisions",
  "dialogue_node_revisions",
  "dialogue_option_revisions",
  "choice_consequence_revisions",
  "map_marker_revisions",
  "collectible_revisions",
  "reward_campaign_revisions",
] as const;

export function getTestDatabaseUrl(): string {
  loadLocalEnv();
  const raw = process.env.TEST_DATABASE_URL?.trim();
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

/** Drops all application schemas/objects so tests always start from a clean database. */
export async function resetTestDatabase(client: DbClient): Promise<void> {
  await client.pool.query('DROP EXTENSION IF EXISTS "citext" CASCADE');
  await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.pool.query("CREATE SCHEMA public");
}

export async function getPublicTableNames(client: DbClient): Promise<string[]> {
  const result = await client.pool.query<{ tablename: string }>(
    "select tablename from pg_tables where schemaname = 'public' order by tablename",
  );
  return result.rows.map((row) => row.tablename);
}
