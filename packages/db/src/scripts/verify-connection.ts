import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  getDatabaseUrl,
  loadLocalEnv,
  redactDatabaseUrl,
} from "../client.ts";

async function main(): Promise<void> {
  loadLocalEnv();
  const databaseUrl = getDatabaseUrl();
  const client = createDbClient(databaseUrl);
  try {
    const info = await checkConnection(client);
    assertPostgres18(info);

    const migrationsTable = await client.pool.query<{ reg: string | null }>(
      "select to_regclass('drizzle.__drizzle_migrations')::text as reg",
    );
    let appliedMigrations = 0;
    if (migrationsTable.rows[0]?.reg) {
      const applied = await client.pool.query<{ count: string }>(
        "select count(*)::text as count from drizzle.__drizzle_migrations",
      );
      appliedMigrations = Number(applied.rows[0]?.count ?? 0);
    }

    console.log(
      JSON.stringify({
        service: "stalcraft-db",
        event: "connection_ok",
        target: redactDatabaseUrl(databaseUrl),
        database: info.database,
        serverVersion: info.serverVersion,
        postgresMajor: 18,
        migrationsTableExists: Boolean(migrationsTable.rows[0]?.reg),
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
      event: "connection_failed",
      error: error instanceof Error ? error.message : "unknown error",
    }),
  );
  process.exitCode = 1;
});
