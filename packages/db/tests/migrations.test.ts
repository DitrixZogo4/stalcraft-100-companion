import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbClient, type DbClient } from "../src/client.ts";
import {
  applyMigrations,
  assertRollbackAllowed,
  countAppliedMigrations,
  readJournal,
  rollbackMigrations,
} from "../src/migrations.ts";
import {
  createTestClient,
  EXPECTED_MIGRATION_COUNT,
  EXPECTED_TABLE_COUNT,
  getPublicTableNames,
  REVISION_TABLES,
  resetTestDatabase,
} from "./helpers.ts";

async function countRows(client: DbClient, table: string): Promise<number> {
  const result = await client.pool.query<{ count: string }>(
    `select count(*)::text as count from "${table}"`,
  );
  return Number(result.rows[0]?.count ?? 0);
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

    const enumCount = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype = 'e'",
    );
    expect(Number(enumCount.rows[0]?.count)).toBe(27);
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
      "0010_seed_manual_owner_observation",
      "0009_integrity_checks_triggers",
    ]);
    expect(partial.remainingApplied).toBe(EXPECTED_MIGRATION_COUNT - 2);
    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT - 2);
    expect(await countRows(client, "sources")).toBe(0);
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(0);
    expect(await getPublicTableNames(client)).toHaveLength(EXPECTED_TABLE_COUNT);

    await applyMigrations(client);
    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
    expect(await countRows(client, "sources")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
  });

  it("fully rolls back all migrations, removes all objects, and re-applies cleanly", async () => {
    const full = await rollbackMigrations(client);
    expect(full.rolledBack).toHaveLength(EXPECTED_MIGRATION_COUNT);
    expect(full.rolledBack[0]).toBe("0010_seed_manual_owner_observation");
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
});
