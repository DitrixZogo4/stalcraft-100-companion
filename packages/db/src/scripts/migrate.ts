import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  getDatabaseUrl,
  loadLocalEnv,
  redactDatabaseUrl,
} from "../client.ts";
import { applyMigrations, countAppliedMigrations } from "../migrations.ts";

async function main(): Promise<void> {
  loadLocalEnv();
  const databaseUrl = getDatabaseUrl();
  const client = createDbClient(databaseUrl);
  try {
    const info = await checkConnection(client);
    assertPostgres18(info);

    await applyMigrations(client);
    const appliedMigrations = await countAppliedMigrations(client);

    console.log(
      JSON.stringify({
        service: "stalcraft-db",
        event: "migrate",
        target: redactDatabaseUrl(databaseUrl),
        database: info.database,
        serverVersion: info.serverVersion,
        appliedMigrations,
      }),
    );
  } finally {
    await closeDbClient(client);
  }
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      service: "stalcraft-db",
      event: "migrate_failed",
      error: error instanceof Error ? error.message : "unknown error",
    }),
  );
  process.exitCode = 1;
});
