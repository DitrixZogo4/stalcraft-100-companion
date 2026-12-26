import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  getDatabaseUrl,
  loadLocalEnv,
} from "../client.ts";
import { runDataQualityChecks } from "../data-quality.ts";

async function main(): Promise<void> {
  loadLocalEnv();
  const client = createDbClient(getDatabaseUrl());
  try {
    assertPostgres18(await checkConnection(client));
    const connection = await client.pool.connect();
    let transactionOpen = false;
    try {
      await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      transactionOpen = true;
      const report = await runDataQualityChecks(connection);
      await connection.query("COMMIT");
      transactionOpen = false;

      console.info(
        "Data quality: " + report.errorCount + " error(s), " + report.warningCount + " warning(s).",
      );
      for (const entry of report.issues) {
        const line =
          "[" +
          entry.severity.toUpperCase() +
          "] " +
          entry.checkId +
          " " +
          entry.entityType +
          ":" +
          entry.entityId +
          " — " +
          entry.message;
        if (entry.severity === "error") {
          console.error(line);
        } else {
          console.warn(line);
        }
      }
      if (report.errorCount > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      if (transactionOpen) {
        await connection.query("ROLLBACK").catch(() => undefined);
      }
      throw error;
    } finally {
      connection.release();
    }
  } finally {
    await closeDbClient(client);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown data-quality failure.";
  console.error("Data-quality check could not complete: " + message);
  process.exitCode = 1;
});
