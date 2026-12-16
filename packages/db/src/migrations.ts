import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { DbClient } from "./client.ts";

export interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

export interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

export const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
export const journalPath = join(migrationsFolder, "meta", "_journal.json");

export function readJournal(): Journal {
  return JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
}

export function getDatabaseName(databaseUrl: string): string {
  return new URL(databaseUrl).pathname.replace(/^\//, "");
}

/**
 * Rollback is destructive. It is allowed only for disposable databases whose
 * name ends with `_test`; any other database requires an explicit opt-in via
 * `ALLOW_DB_ROLLBACK=confirm` for an intentional manual rollback.
 */
export function assertRollbackAllowed(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const databaseName = getDatabaseName(databaseUrl);
  if (!/_test$/.test(databaseName) && env.ALLOW_DB_ROLLBACK !== "confirm") {
    throw new Error(
      `Refusing to roll back a non-test database "${databaseName}". ` +
        "Use a database whose name ends with _test, or set ALLOW_DB_ROLLBACK=confirm for an intentional manual rollback.",
    );
  }
}

export async function applyMigrations(client: DbClient): Promise<void> {
  await migrate(client.db, { migrationsFolder });
}

export async function countAppliedMigrations(client: DbClient): Promise<number> {
  const exists = await client.pool.query<{ reg: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations')::text as reg",
  );
  if (!exists.rows[0]?.reg) {
    return 0;
  }
  const result = await client.pool.query<{ count: string }>(
    "select count(*)::text as count from drizzle.__drizzle_migrations",
  );
  return Number(result.rows[0]?.count ?? 0);
}

export interface RollbackResult {
  rolledBack: string[];
  remainingApplied: number;
}

/**
 * Verifiable application-level rollback for Drizzle migrations: Drizzle Kit
 * does not provide automatic down migrations, so every migration has an
 * explicit `<tag>.down.sql`. Each step runs inside a transaction together with
 * deletion of the corresponding row from `drizzle.__drizzle_migrations`.
 */
export async function rollbackMigrations(
  client: DbClient,
  options: { steps?: number | null } = {},
): Promise<RollbackResult> {
  const steps = options.steps ?? null;
  if (steps !== null && (!Number.isInteger(steps) || steps < 1)) {
    throw new Error("steps must be a positive integer.");
  }

  const journal = readJournal();
  const tableExists = await client.pool.query<{ reg: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations')::text as reg",
  );
  if (!tableExists.rows[0]?.reg) {
    return { rolledBack: [], remainingApplied: 0 };
  }

  const appliedRows = await client.pool.query<{ created_at: string }>(
    "select created_at::text as created_at from drizzle.__drizzle_migrations order by created_at asc",
  );
  const appliedWhen = new Set(appliedRows.rows.map((row) => Number(row.created_at)));
  const appliedEntries = journal.entries.filter((entry) => appliedWhen.has(entry.when));
  const toRollback =
    steps === null ? [...appliedEntries].reverse() : [...appliedEntries].reverse().slice(0, steps);

  const rolledBack: string[] = [];
  for (const entry of toRollback) {
    const downPath = join(migrationsFolder, "down", `${entry.tag}.down.sql`);
    if (!existsSync(downPath)) {
      throw new Error(`Missing down migration for ${entry.tag}.`);
    }
    const downSql = readFileSync(downPath, "utf8");

    await client.pool.query("begin");
    try {
      await client.pool.query(downSql);
      await client.pool.query("delete from drizzle.__drizzle_migrations where created_at = $1", [
        entry.when,
      ]);
      await client.pool.query("commit");
    } catch (error) {
      await client.pool.query("rollback");
      throw error;
    }
    rolledBack.push(entry.tag);
  }

  return { rolledBack, remainingApplied: appliedEntries.length - rolledBack.length };
}
