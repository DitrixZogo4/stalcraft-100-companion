/**
 * Prepares a clean, disposable PostgreSQL 18 database for Playwright E2E:
 * drops application schemas, applies all migrations and bootstraps the single
 * test owner account. Runs against a `*_test` database only.
 *
 * Executed with Node.js native TypeScript support before `playwright test`.
 */
import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  loadLocalEnv,
  redactDatabaseUrl,
} from "@stalcraft/db/client";
import {
  applyMigrations,
  countAppliedMigrations,
  readJournal,
} from "@stalcraft/db/migrations";
import { bootstrapOwner, hasOwnerAccount } from "@stalcraft/core";
import {
  E2E_OWNER_DISPLAY_NAME,
  E2E_OWNER_EMAIL,
  E2E_OWNER_PASSWORD,
} from "./constants.ts";

function getE2eDatabaseUrl(): string {
  loadLocalEnv();
  const raw = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!raw) {
    throw new Error(
      "TEST_DATABASE_URL is required for E2E tests (disposable PostgreSQL 18 database ending with _test).",
    );
  }
  const name = new URL(raw).pathname.replace(/^\//, "");
  if (!/_test$/.test(name)) {
    throw new Error(`E2E tests require a *_test database, got "${name}".`);
  }
  return raw;
}

async function main(): Promise<void> {
  const databaseUrl = getE2eDatabaseUrl();
  const client = createDbClient(databaseUrl);
  try {
    const info = await checkConnection(client);
    assertPostgres18(info);

    await client.pool.query('DROP EXTENSION IF EXISTS "citext" CASCADE');
    await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await client.pool.query("CREATE SCHEMA public");

    await applyMigrations(client);
    const appliedMigrations = await countAppliedMigrations(client);
    const expectedMigrations = readJournal().entries.length;
    if (appliedMigrations !== expectedMigrations) {
      throw new Error(
        `Expected ${expectedMigrations} applied migrations, found ${appliedMigrations}.`,
      );
    }
    const owner = await bootstrapOwner(client, {
      email: E2E_OWNER_EMAIL,
      password: E2E_OWNER_PASSWORD,
      displayName: E2E_OWNER_DISPLAY_NAME,
    });
    if (!(await hasOwnerAccount(client))) {
      throw new Error("Owner bootstrap did not create an account.");
    }

    console.log(
      JSON.stringify({
        service: "stalcraft-e2e",
        event: "database_prepared",
        target: redactDatabaseUrl(databaseUrl),
        postgresMajor: Math.trunc(info.serverVersionNum / 10000),
        appliedMigrations,
        ownerAccountId: owner.accountId,
      }),
    );
  } finally {
    await closeDbClient(client);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "unknown error";
  console.error(JSON.stringify({ service: "stalcraft-e2e", event: "prepare_failed", message }));
  process.exitCode = 1;
});
