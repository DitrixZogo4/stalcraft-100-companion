import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { PoolClient } from "pg";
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

export function readJournal(folder: string = migrationsFolder): Journal {
  const path = join(folder, "meta", "_journal.json");
  return JSON.parse(readFileSync(path, "utf8")) as Journal;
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

export interface RollbackOptions {
  steps?: number | null;
  /** Overrides the migrations folder (used by tests for failure injection). */
  migrationsFolder?: string;
  /**
   * Optional observability hook invoked on the dedicated step connection
   * inside the open transaction, after the down SQL and the journal row
   * deletion, right before COMMIT. Not used by production callers.
   */
  onBeforeCommit?: (connection: PoolClient, entry: JournalEntry) => void | Promise<void>;
}

export interface RollbackResult {
  rolledBack: string[];
  remainingApplied: number;
}

interface AppliedMigrationRow {
  created_at: string;
  hash: string;
}

/**
 * Verifiable application-level rollback for Drizzle migrations: Drizzle Kit
 * does not provide automatic down migrations, so every migration has an
 * explicit `<tag>.down.sql`.
 *
 * Each step checks out ONE dedicated connection from the pool and runs BEGIN,
 * the down SQL, the deletion of the matching `drizzle.__drizzle_migrations`
 * row and COMMIT exclusively on that connection. On any error the transaction
 * is rolled back on the same connection; the connection is always released in
 * `finally`.
 */
export async function rollbackMigrations(
  client: DbClient,
  options: RollbackOptions = {},
): Promise<RollbackResult> {
  const steps = options.steps ?? null;
  if (steps !== null && (!Number.isInteger(steps) || steps < 1)) {
    throw new Error("steps must be a positive integer.");
  }

  const folder = options.migrationsFolder ?? migrationsFolder;
  const journal = readJournal(folder);

  const whenToEntry = new Map<number, JournalEntry>();
  for (const entry of journal.entries) {
    if (!Number.isSafeInteger(entry.when)) {
      throw new Error(`Journal entry ${entry.tag} has an invalid "when" value.`);
    }
    if (whenToEntry.has(entry.when)) {
      throw new Error(
        `Duplicate journal "when" value ${entry.when} (entries ${whenToEntry.get(entry.when)?.tag} and ${entry.tag}).`,
      );
    }
    whenToEntry.set(entry.when, entry);
  }

  const tableExists = await client.pool.query<{ reg: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations')::text as reg",
  );
  if (!tableExists.rows[0]?.reg) {
    return { rolledBack: [], remainingApplied: 0 };
  }

  const appliedRows = await client.pool.query<AppliedMigrationRow>(
    "select created_at::text as created_at, hash from drizzle.__drizzle_migrations order by created_at asc",
  );

  // Every applied migration record must map to exactly one journal entry.
  // Unknown or unmatched records are an error: silently ignoring them could
  // leave the schema and the migrations journal out of sync.
  const appliedEntries: JournalEntry[] = [];
  const seenApplied = new Set<number>();
  for (const row of appliedRows.rows) {
    const when = Number(row.created_at);
    const entry = whenToEntry.get(when);
    if (!entry) {
      throw new Error(
        `Applied migration record with created_at=${row.created_at} has no matching entry in ${join(folder, "meta", "_journal.json")}; refusing to roll back.`,
      );
    }
    if (seenApplied.has(when)) {
      throw new Error(
        `Duplicate applied migration record with created_at=${row.created_at} in drizzle.__drizzle_migrations; refusing to roll back.`,
      );
    }
    seenApplied.add(when);
    appliedEntries.push(entry);
  }

  const toRollback =
    steps === null ? [...appliedEntries].reverse() : [...appliedEntries].reverse().slice(0, steps);

  const rolledBack: string[] = [];
  for (const entry of toRollback) {
    const downPath = join(folder, "down", `${entry.tag}.down.sql`);
    if (!existsSync(downPath)) {
      throw new Error(`Missing down migration for ${entry.tag}.`);
    }
    const downSql = readFileSync(downPath, "utf8");

    const connection = await client.pool.connect();
    try {
      await connection.query("begin");
      try {
        await connection.query(downSql);
        await connection.query(
          "delete from drizzle.__drizzle_migrations where created_at = $1",
          [entry.when],
        );
        if (options.onBeforeCommit) {
          await options.onBeforeCommit(connection, entry);
        }
        await connection.query("commit");
      } catch (error) {
        try {
          await connection.query("rollback");
        } catch {
          // Preserve the original error; the connection is still released below.
        }
        throw error;
      }
    } finally {
      connection.release();
    }
    rolledBack.push(entry.tag);
  }

  return { rolledBack, remainingApplied: appliedEntries.length - rolledBack.length };
}
