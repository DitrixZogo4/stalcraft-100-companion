import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "../src/client.ts";
import {
  applyMigrations,
  assertRollbackAllowed,
  countAppliedMigrations,
  migrationsFolder,
  readJournal,
  rollbackMigrations,
} from "../src/migrations.ts";
import {
  createTestClient,
  EXPECTED_MIGRATION_COUNT,
  EXPECTED_TABLE_COUNT,
  getPublicTableNames,
  getTestDatabaseUrl,
  REVISION_TABLES,
  resetTestDatabase,
} from "./helpers.ts";

async function countRows(client: DbClient, table: string): Promise<number> {
  const result = await client.pool.query<{ count: string }>(
    `select count(*)::text as count from "${table}"`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

function createTempMigrationsFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "stalcraft-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  return dir;
}

async function countIdleInTransaction(client: DbClient): Promise<number> {
  const result = await client.pool.query<{ count: number }>(
    "select count(*)::int as count from pg_stat_activity where datname = current_database() and state = 'idle in transaction'",
  );
  return result.rows[0]?.count ?? -1;
}

async function countTriggers(client: DbClient, name: string): Promise<number> {
  const result = await client.pool.query<{ count: string }>(
    "select count(*)::text as count from pg_trigger where tgname = $1 and not tgisinternal",
    [name],
  );
  return Number(result.rows[0]?.count ?? 0);
}

describe("migrations against real PostgreSQL 18", () => {
  let client: DbClient;

  beforeAll(async () => {
    client = await createTestClient();
    await resetTestDatabase(client);
  });

  afterAll(async () => {
    await closeDbClient(client);
  });

  it("starts from an empty database and applies all migrations", async () => {
    expect(await getPublicTableNames(client)).toEqual([]);

    await applyMigrations(client);

    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
    expect(readJournal().entries).toHaveLength(EXPECTED_MIGRATION_COUNT);

    const tables = await getPublicTableNames(client);
    expect(tables).toHaveLength(EXPECTED_TABLE_COUNT);
    expect(tables).toContain("sources");
    expect(tables).toContain("claims");
    expect(tables).toContain("guide_version_items");
    expect(tables).toContain("checklist_items");
    expect(tables).toContain("character_reward_claims");
    expect(tables).toContain("job_runs");
    expect(tables).toContain("monitor_jobs");

    const enumCount = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype = 'e'",
    );
    expect(Number(enumCount.rows[0]?.count)).toBe(29);
  });

  it("stores a NOT NULL unique idempotency key on source_snapshots", async () => {
    const columns = await client.pool.query<{ is_nullable: string }>(
      `select is_nullable
         from information_schema.columns
        where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
    );
    expect(columns.rows).toEqual([{ is_nullable: "NO" }]);

    const constraint = await client.pool.query<{ contype: string }>(
      `select con.contype::text as contype
         from pg_constraint con
         join pg_class c on c.oid = con.conrelid
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname = 'source_snapshots'
          and con.conname = 'source_snapshots_idempotency_key_unique'`,
    );
    expect(constraint.rows).toEqual([{ contype: "u" }]);
  });

  it("creates every table with a single-column uuid primary key `id`", async () => {
    const result = await client.pool.query<{
      table_name: string;
      pk_cols: string[];
      pk_types: string[];
    }>(`
      select c.relname as table_name,
             array_agg(a.attname::text order by k.ord) as pk_cols,
             array_agg(t.typname::text order by k.ord) as pk_types
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_constraint con on con.conrelid = c.oid and con.contype = 'p'
      cross join lateral unnest(con.conkey) with ordinality as k(attnum, ord)
      join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
      join pg_type t on t.oid = a.atttypid
      where n.nspname = 'public' and c.relkind = 'r'
      group by c.relname
      order by c.relname
    `);

    expect(result.rows).toHaveLength(EXPECTED_TABLE_COUNT);
    for (const row of result.rows) {
      expect(row.pk_cols, `${row.table_name} primary key columns`).toEqual(["id"]);
      expect(row.pk_types, `${row.table_name} primary key type`).toEqual(["uuid"]);
    }
  });

  it("requires source_id NOT NULL with ON DELETE RESTRICT on all 13 revision tables", async () => {
    for (const table of REVISION_TABLES) {
      const result = await client.pool.query<{ not_null: boolean; del_type: string | null }>(
        `select a.attnotnull as not_null,
                (select con.confdeltype::text
                   from pg_constraint con
                  where con.conrelid = c.oid
                    and con.contype = 'f'
                    and con.confrelid = 'public.sources'::regclass
                    and con.conkey = array[a.attnum]) as del_type
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
           join pg_attribute a on a.attrelid = c.oid and a.attname = 'source_id'
          where n.nspname = 'public' and c.relname = $1`,
        [table],
      );
      expect(result.rows, `${table}.source_id exists`).toHaveLength(1);
      expect(result.rows[0]?.not_null, `${table}.source_id NOT NULL`).toBe(true);
      expect(result.rows[0]?.del_type, `${table}.source_id ON DELETE RESTRICT`).toBe("r");
    }
  });

  it("re-running migrate does not corrupt the schema or duplicate tracking rows", async () => {
    await applyMigrations(client);
    await applyMigrations(client);

    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
    expect(await getPublicTableNames(client)).toHaveLength(EXPECTED_TABLE_COUNT);
    expect(await countRows(client, "sources")).toBe(1);
  });

  it("creates the manual_owner_observation seed exactly per DATA_MODEL.md and no other data", async () => {
    const seed = await client.pool.query<{
      code: string;
      title: string;
      url: string;
      source_type: string;
      tier: number;
      license_note: string;
      fetch_config: unknown;
      is_active: boolean;
    }>(
      "select code, title, url, source_type, tier, license_note, fetch_config, is_active from sources where code = 'manual_owner_observation'",
    );
    expect(seed.rows).toHaveLength(1);
    expect(seed.rows[0]).toEqual({
      code: "manual_owner_observation",
      title: "Ручное наблюдение владельца",
      url: "manual://owner-observation",
      source_type: "owner_observation",
      tier: 3,
      license_note: "Внутреннее наблюдение владельца; не является официальным подтверждением",
      fetch_config: { manual: true },
      is_active: true,
    });

    const tables = await getPublicTableNames(client);
    for (const table of tables) {
      const expected = table === "sources" ? 1 : 0;
      expect(await countRows(client, table), `${table} row count`).toBe(expected);
    }
  });

  it("refuses destructive rollback on non-test databases", () => {
    expect(() =>
      assertRollbackAllowed("postgresql://postgres@localhost:5432/stalcraft", {}),
    ).toThrow(/Refusing to roll back a non-test database/);
    expect(() =>
      assertRollbackAllowed("postgresql://postgres@localhost:5432/stalcraft", {
        ALLOW_DB_ROLLBACK: "confirm",
      }),
    ).not.toThrow();
    expect(() =>
      assertRollbackAllowed("postgresql://postgres@localhost:5432/stalcraft_test", {}),
    ).not.toThrow();
  });

  it("rolls back the last two migrations and re-applies them", async () => {
    const partial = await rollbackMigrations(client, { steps: 2 });
    expect(partial.rolledBack).toEqual([
      "0013_source_snapshot_idempotency",
      "0012_job_runs_monitor_jobs",
    ]);
    expect(partial.remainingApplied).toBe(EXPECTED_MIGRATION_COUNT - 2);
    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT - 2);
    expect(await countRows(client, "sources")).toBe(1);
    // 0009 (triggers) and 0010 (seed row) are still applied; only 0013 and 0012 were rolled back.
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
    // 0012 dropped job_runs and monitor_jobs; 0013 only dropped the idempotency_key column.
    const tablesAfterPartial = await getPublicTableNames(client);
    expect(tablesAfterPartial).toHaveLength(EXPECTED_TABLE_COUNT - 2);
    expect(tablesAfterPartial).toContain("auth_login_attempts");
    expect(tablesAfterPartial).not.toContain("job_runs");
    expect(tablesAfterPartial).not.toContain("monitor_jobs");
    const columnsAfterPartial = await client.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
    );
    expect(columnsAfterPartial.rows).toHaveLength(0);

    await applyMigrations(client);
    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
    expect(await countRows(client, "sources")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
    const tablesReapplied = await getPublicTableNames(client);
    expect(tablesReapplied).toContain("auth_login_attempts");
    expect(tablesReapplied).toContain("job_runs");
    expect(tablesReapplied).toContain("monitor_jobs");
    const columnsReapplied = await client.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
    );
    expect(columnsReapplied.rows).toEqual([{ column_name: "idempotency_key" }]);
  });

  it("fully rolls back all migrations, removes all objects, and re-applies cleanly", async () => {
    const full = await rollbackMigrations(client);
    expect(full.rolledBack).toHaveLength(EXPECTED_MIGRATION_COUNT);
    expect(full.rolledBack[0]).toBe("0013_source_snapshot_idempotency");
    expect(full.rolledBack[1]).toBe("0012_job_runs_monitor_jobs");
    expect(full.rolledBack[2]).toBe("0011_auth_rate_limits");
    expect(full.rolledBack[3]).toBe("0010_seed_manual_owner_observation");
    expect(full.rolledBack.at(-1)).toBe("0000_extensions_and_enums");
    expect(full.remainingApplied).toBe(0);
    expect(await countAppliedMigrations(client)).toBe(0);
    expect(await getPublicTableNames(client)).toEqual([]);

    const enumCount = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype = 'e'",
    );
    expect(Number(enumCount.rows[0]?.count)).toBe(0);
    const extensionCount = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from pg_extension where extname = 'citext'",
    );
    expect(Number(extensionCount.rows[0]?.count)).toBe(0);

    await applyMigrations(client);
    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
    expect(await getPublicTableNames(client)).toHaveLength(EXPECTED_TABLE_COUNT);
    expect(await countRows(client, "sources")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
  });

  describe("rollback atomicity, connection handling and journal mapping", () => {
    it("runs a rollback step on a single dedicated connection inside one transaction", async () => {
      const tempFolder = createTempMigrationsFolder();
      try {
        await client.pool.query("create table public._rollback_probe (pid int not null)");
        const downPath = join(tempFolder, "down", "0013_source_snapshot_idempotency.down.sql");
        writeFileSync(
          downPath,
          readFileSync(downPath, "utf8") +
            "\nINSERT INTO public._rollback_probe (pid) VALUES (pg_backend_pid());\n",
        );

        let hookPid = -1;
        const result = await rollbackMigrations(client, {
          steps: 1,
          migrationsFolder: tempFolder,
          onBeforeCommit: async (connection) => {
            const pidResult = await connection.query<{ pid: number }>(
              "select pg_backend_pid() as pid",
            );
            const connectionPid = pidResult.rows[0]!.pid;
            hookPid = connectionPid;

            // The down SQL and the journal deletion are visible on this very
            // connection, inside the still-open transaction.
            const probe = await connection.query<{ pid: number }>(
              "select pid from public._rollback_probe",
            );
            expect(probe.rows).toHaveLength(1);
            expect(probe.rows[0]!.pid).toBe(connectionPid);

            const ownJournal = await connection.query<{ count: number }>(
              "select count(*)::int as count from drizzle.__drizzle_migrations",
            );
            expect(ownJournal.rows[0]!.count).toBe(EXPECTED_MIGRATION_COUNT - 1);

            // Another connection must not see the uncommitted changes.
            const other = await client.pool.connect();
            try {
              const otherJournal = await other.query<{ count: number }>(
                "select count(*)::int as count from drizzle.__drizzle_migrations",
              );
              expect(otherJournal.rows[0]!.count).toBe(EXPECTED_MIGRATION_COUNT);
              const otherProbe = await other.query<{ count: number }>(
                "select count(*)::int as count from public._rollback_probe",
              );
              expect(otherProbe.rows[0]!.count).toBe(0);
            } finally {
              other.release();
            }
          },
        });

        expect(hookPid).toBeGreaterThan(0);
        expect(result.rolledBack).toEqual(["0013_source_snapshot_idempotency"]);
        expect(result.remainingApplied).toBe(EXPECTED_MIGRATION_COUNT - 1);

        // After COMMIT both the column and the journal row are gone.
        const tablesAfterSingleRollback = await getPublicTableNames(client);
        expect(tablesAfterSingleRollback).toContain("job_runs");
        expect(tablesAfterSingleRollback).toContain("monitor_jobs");
        expect(tablesAfterSingleRollback).toContain("auth_login_attempts");
        const columnsAfterSingleRollback = await client.pool.query<{ column_name: string }>(
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
        );
        expect(columnsAfterSingleRollback.rows).toHaveLength(0);
        expect(await countRows(client, "sources")).toBe(1);
        expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT - 1);
        const probeAfter = await client.pool.query<{ pid: number }>(
          "select pid from public._rollback_probe",
        );
        expect(probeAfter.rows).toHaveLength(1);
        expect(probeAfter.rows[0]!.pid).toBe(hookPid);

        // The connection was returned to the pool.
        expect(client.pool.idleCount).toBe(client.pool.totalCount);
        expect(client.pool.waitingCount).toBe(0);
        expect(await countIdleInTransaction(client)).toBe(0);

        await client.pool.query("drop table public._rollback_probe");
        await applyMigrations(client);
        expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
        const tablesAfterReapply = await getPublicTableNames(client);
        expect(tablesAfterReapply).toContain("job_runs");
        expect(tablesAfterReapply).toContain("monitor_jobs");
        expect(tablesAfterReapply).toContain("auth_login_attempts");
        const columnsAfterReapply = await client.pool.query<{ column_name: string }>(
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
        );
        expect(columnsAfterReapply.rows).toEqual([{ column_name: "idempotency_key" }]);
        expect(await countRows(client, "sources")).toBe(1);
      } finally {
        rmSync(tempFolder, { recursive: true, force: true });
      }
    });

    it("rolls back DDL, DML and journal changes when the down SQL fails", async () => {
      const tempFolder = createTempMigrationsFolder();
      try {
        const downPath = join(tempFolder, "down", "0013_source_snapshot_idempotency.down.sql");
        writeFileSync(
          downPath,
          [
            'ALTER TABLE "sources" DISABLE TRIGGER "sources_protect_seed_trg";',
            `DELETE FROM "sources" WHERE "code" = 'manual_owner_observation';`,
            'DROP TABLE IF EXISTS "checklist_items";',
            "DO $$ BEGIN RAISE EXCEPTION 'forced rollback failure'; END $$;",
            'ALTER TABLE "sources" ENABLE TRIGGER "sources_protect_seed_trg";',
          ].join("\n") + "\n",
        );

        await expect(
          rollbackMigrations(client, { steps: 1, migrationsFolder: tempFolder }),
        ).rejects.toThrow(/forced rollback failure/);

        // The original schema, data, trigger state and journal are untouched.
        const tablesAfter = await getPublicTableNames(client);
        expect(tablesAfter).toHaveLength(EXPECTED_TABLE_COUNT);
        expect(tablesAfter).toContain("checklist_items");
        expect(await countRows(client, "sources")).toBe(1);
        const seed = await client.pool.query<{ is_active: boolean }>(
          "select is_active from sources where code = 'manual_owner_observation'",
        );
        expect(seed.rows[0]?.is_active).toBe(true);
        const trigger = await client.pool.query<{ tgenabled: string }>(
          "select tgenabled::text as tgenabled from pg_trigger where tgname = 'sources_protect_seed_trg'",
        );
        expect(trigger.rows[0]?.tgenabled).toBe("O");
        expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);

        // The transaction was rolled back and the connection was released.
        expect(await countIdleInTransaction(client)).toBe(0);
        expect(client.pool.idleCount).toBe(client.pool.totalCount);
        expect(client.pool.waitingCount).toBe(0);
        await expect(client.pool.query("select 1")).resolves.toBeDefined();
      } finally {
        rmSync(tempFolder, { recursive: true, force: true });
      }
    });

    it("rolls back down SQL and the journal deletion together when an error occurs after DELETE", async () => {
      const tempFolder = createTempMigrationsFolder();
      try {
        const downPath = join(tempFolder, "down", "0013_source_snapshot_idempotency.down.sql");
        writeFileSync(
          downPath,
          [
            'ALTER TABLE "sources" DISABLE TRIGGER "sources_protect_seed_trg";',
            `DELETE FROM "sources" WHERE "code" = 'manual_owner_observation';`,
            'ALTER TABLE "sources" ENABLE TRIGGER "sources_protect_seed_trg";',
            'DROP TABLE IF EXISTS "checklist_items";',
          ].join("\n") + "\n",
        );

        await expect(
          rollbackMigrations(client, {
            steps: 1,
            migrationsFolder: tempFolder,
            onBeforeCommit: async () => {
              throw new Error("forced failure after journal delete");
            },
          }),
        ).rejects.toThrow(/forced failure after journal delete/);

        // Down SQL changes (seed deletion, dropped table) and the journal row
        // deletion were all part of the same transaction and were rolled back.
        expect(await getPublicTableNames(client)).toHaveLength(EXPECTED_TABLE_COUNT);
        expect(await getPublicTableNames(client)).toContain("checklist_items");
        expect(await countRows(client, "sources")).toBe(1);
        expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
        const trigger = await client.pool.query<{ tgenabled: string }>(
          "select tgenabled::text as tgenabled from pg_trigger where tgname = 'sources_protect_seed_trg'",
        );
        expect(trigger.rows[0]?.tgenabled).toBe("O");
        expect(await countIdleInTransaction(client)).toBe(0);
        expect(client.pool.idleCount).toBe(client.pool.totalCount);
        expect(client.pool.waitingCount).toBe(0);
      } finally {
        rmSync(tempFolder, { recursive: true, force: true });
      }
    });

    it("releases the connection after a failed rollback even with a one-connection pool", async () => {
      const tempFolder = createTempMigrationsFolder();
      const singlePool = new pg.Pool({ connectionString: getTestDatabaseUrl(), max: 1 });
      try {
        const downPath = join(tempFolder, "down", "0013_source_snapshot_idempotency.down.sql");
        writeFileSync(
          downPath,
          `DO $$ BEGIN RAISE EXCEPTION 'forced single-connection failure'; END $$;\n`,
        );
        const singleClient = { pool: singlePool } as unknown as DbClient;

        await expect(
          rollbackMigrations(singleClient, { steps: 1, migrationsFolder: tempFolder }),
        ).rejects.toThrow(/forced single-connection failure/);

        // If the connection had leaked, the pool would be exhausted and this
        // query would hang until timeout.
        expect(singlePool.totalCount).toBe(1);
        expect(singlePool.idleCount).toBe(1);
        expect(singlePool.waitingCount).toBe(0);
        const check = await singlePool.query<{ ok: number }>("select 1 as ok");
        expect(check.rows[0]?.ok).toBe(1);
        expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
        expect(await countRows(client, "sources")).toBe(1);
      } finally {
        await singlePool.end();
        rmSync(tempFolder, { recursive: true, force: true });
      }
    });

    it("refuses to roll back when an applied migration has no matching journal entry", async () => {
      const unknownWhen = 9999999999999;
      await client.pool.query(
        "insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)",
        ["unknown-migration-hash", unknownWhen],
      );
      try {
        await expect(rollbackMigrations(client, { steps: 1 })).rejects.toThrow(
          new RegExp(`created_at=${unknownWhen} has no matching entry`),
        );

        // Nothing was rolled back and the schema is unchanged.
        expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT + 1);
        expect(await getPublicTableNames(client)).toHaveLength(EXPECTED_TABLE_COUNT);
        expect(await countRows(client, "sources")).toBe(1);
        expect(await countIdleInTransaction(client)).toBe(0);
        expect(client.pool.idleCount).toBe(client.pool.totalCount);
      } finally {
        await client.pool.query("delete from drizzle.__drizzle_migrations where created_at = $1", [
          unknownWhen,
        ]);
      }
      expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
    });
  });
});
