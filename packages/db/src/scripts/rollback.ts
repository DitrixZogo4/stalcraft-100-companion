import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  getDatabaseUrl,
  loadLocalEnv,
  redactDatabaseUrl,
} from "../client.ts";
import { assertRollbackAllowed, rollbackMigrations } from "../migrations.ts";

function parseSteps(argv: string[]): number | null {
  const index = argv.indexOf("--steps");
  if (index === -1) {
    return null;
  }
  const raw = argv[index + 1];
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error("--steps requires a positive integer.");
  }
  return parsed;
}

async function main(): Promise<void> {
  loadLocalEnv();
  const databaseUrl = getDatabaseUrl();
  assertRollbackAllowed(databaseUrl);

  const steps = parseSteps(process.argv.slice(2));
  const client = createDbClient(databaseUrl);
  try {
    const info = await checkConnection(client);
    assertPostgres18(info);

    const result = await rollbackMigrations(client, { steps });

    console.log(
      JSON.stringify({
        service: "stalcraft-db",
        event: "rollback",
        target: redactDatabaseUrl(databaseUrl),
        database: info.database,
        rolledBack: result.rolledBack,
        remainingApplied: result.remainingApplied,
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
      event: "rollback_failed",
      error: error instanceof Error ? error.message : "unknown error",
    }),
  );
  process.exitCode = 1;
});
