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
    expect(tables).toContain("review_items");
    expect(tables).toContain("impact_analyses");
    expect(tables).toContain("impact_items");
    expect(tables).toContain("impact_item_review_items");
    expect(tables).toContain("backup_runs");
    expect(tables).toContain("audit_log");
    expect(tables).toContain("claim_import_operations");
    expect(tables).toContain("claim_import_operation_rows");

    const enumCount = await client.pool.query<{ count: string }>(
      "select count(*)::text as count from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype = 'e'",
    );
    expect(Number(enumCount.rows[0]?.count)).toBe(35);

    const itemRevisionMetadata = await client.pool.query<{
      column_name: string;
      is_nullable: string;
      data_type: string;
    }>(
      `select column_name, is_nullable, data_type
         from information_schema.columns
        where table_schema = 'public'
          and table_name = 'item_revisions'
          and column_name in (
            'external_id', 'realm', 'category', 'source_path',
            'upstream_commit_sha', 'source_payload'
          )
        order by column_name`,
    );
    expect(itemRevisionMetadata.rows).toEqual([
      { column_name: "category", is_nullable: "YES", data_type: "text" },
      { column_name: "external_id", is_nullable: "YES", data_type: "text" },
      { column_name: "realm", is_nullable: "YES", data_type: "text" },
      { column_name: "source_path", is_nullable: "YES", data_type: "text" },
      { column_name: "source_payload", is_nullable: "YES", data_type: "jsonb" },
      { column_name: "upstream_commit_sha", is_nullable: "YES", data_type: "text" },
    ]);

    const itemRevisionChecks = await client.pool.query<{ conname: string }>(
      `select conname from pg_constraint
        where conrelid = 'public.item_revisions'::regclass
          and conname in ('item_revisions_realm_chk', 'item_revisions_upstream_commit_sha_chk')
        order by conname`,
    );
    expect(itemRevisionChecks.rows.map((row) => row.conname)).toEqual([
      "item_revisions_realm_chk",
      "item_revisions_upstream_commit_sha_chk",
    ]);
  });

  it("blocks T-307 migration before adding the CHECK when immutable legacy rows violate the matrix", async () => {
    const migrationSql = readFileSync(
      join(migrationsFolder, "0029_choice_consequence_target_matrix.sql"),
      "utf8",
    );
    const statementBreakpoint = migrationSql.indexOf("--> statement-breakpoint");
    expect(statementBreakpoint).toBeGreaterThan(0);
    const preflightSql = migrationSql.slice(0, statementBreakpoint);
    const connection = await client.pool.connect();

    try {
      // A temp table with the same relation name shadows the real table for this
      // connection. This exercises the exact migration preflight without touching
      // application rows or requiring fixture dialogue/quest/item records.
      await connection.query(
        `create temporary table choice_consequence_revisions (
          consequence_type text not null,
          target_quest_revision_id uuid,
          target_step_revision_id uuid,
          target_item_revision_id uuid
        )`,
      );
      await connection.query(
        `insert into choice_consequence_revisions
           (consequence_type, target_item_revision_id)
         values ('reward', '00000000-0000-7000-8000-000000000029'),
                ('item', null),
                ('quest_unlock', null)`,
      );

      let migrationError: unknown;
      try {
        await connection.query(preflightSql);
      } catch (error) {
        migrationError = error;
      }
      expect(migrationError).toMatchObject({ code: "23514" });
      const migrationDiagnostics = migrationError as { message?: string; hint?: string };
      expect(migrationDiagnostics.message).toContain("item=1, quest_unlock=1, reward=1");
      expect(migrationDiagnostics.hint).toMatch(/No data was changed/i);

      const preservedRows = await connection.query<{
        consequence_type: string;
        target_item_revision_id: string | null;
      }>(
        `select consequence_type, target_item_revision_id
           from choice_consequence_revisions
          order by consequence_type`,
      );
      expect(preservedRows.rows).toEqual([
        { consequence_type: "item", target_item_revision_id: null },
        { consequence_type: "quest_unlock", target_item_revision_id: null },
        {
          consequence_type: "reward",
          target_item_revision_id: "00000000-0000-7000-8000-000000000029",
        },
      ]);
    } finally {
      await connection
        .query("drop table if exists choice_consequence_revisions")
        .catch(() => undefined);
      connection.release();
    }
  });

  it("creates review_items with typed FKs, exactly-one CHECK, partial unique indexes and the change_events snapshot unique index", async () => {
    const columns = await client.pool.query<{
      column_name: string;
      is_nullable: string;
      data_type: string;
    }>(
      `select column_name, is_nullable, data_type
         from information_schema.columns
        where table_schema = 'public' and table_name = 'review_items'
        order by ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "id",
      "change_event_id",
      "reason",
      "status",
      "assigned_to",
      "resolution_note",
      "created_at",
      "resolved_at",
      "claim_id",
      "quest_id",
      "quest_step_id",
      "quest_edge_id",
      "step_condition_id",
      "dialogue_option_id",
      "guide_id",
      "map_marker_id",
      "reward_campaign_id",
      "resolution_revision_type",
      "resolution_revision_id",
    ]);
    const nullable = new Map(columns.rows.map((row) => [row.column_name, row.is_nullable]));
    expect(nullable.get("reason")).toBe("NO");
    expect(nullable.get("status")).toBe("NO");
    expect(nullable.get("created_at")).toBe("NO");
    expect(nullable.get("change_event_id")).toBe("YES");
    expect(nullable.get("assigned_to")).toBe("YES");
    expect(nullable.get("resolution_note")).toBe("YES");
    expect(nullable.get("resolved_at")).toBe("YES");
    for (const entityColumn of [
      "claim_id",
      "quest_id",
      "quest_step_id",
      "quest_edge_id",
      "step_condition_id",
      "dialogue_option_id",
      "guide_id",
      "map_marker_id",
      "reward_campaign_id",
    ]) {
      expect(nullable.get(entityColumn), `${entityColumn} nullable`).toBe("YES");
    }

    const enumValues = await client.pool.query<{ enumlabel: string }>(
      `select e.enumlabel
         from pg_enum e
         join pg_type t on t.oid = e.enumtypid
         join pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public' and t.typname = 'review_item_status'
        order by e.enumsortorder`,
    );
    expect(enumValues.rows.map((row) => row.enumlabel)).toEqual([
      "open",
      "in_progress",
      "resolved",
      "rejected",
    ]);

    const fkRows = await client.pool.query<{
      conname: string;
      confrelid: string;
      confdeltype: string;
    }>(
      `select con.conname,
              confrel.relname as confrelid,
              con.confdeltype::text as confdeltype
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_class confrel on confrel.oid = con.confrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public' and rel.relname = 'review_items' and con.contype = 'f'
        order by con.conname`,
    );
    const fkMap = new Map(
      fkRows.rows.map((row) => [`${row.confrelid}:${row.confdeltype}`, row.conname]),
    );
    expect(fkMap.get("change_events:n")).toBe("review_items_change_event_id_change_events_id_fk");
    expect(fkMap.get("accounts:n")).toBe("review_items_assigned_to_accounts_id_fk");
    for (const entityTable of [
      "claims",
      "quests",
      "quest_steps",
      "quest_edges",
      "step_conditions",
      "dialogue_options",
      "guides",
      "map_markers",
      "reward_campaigns",
    ]) {
      expect(
        [...fkMap.keys()].some((key) => key.startsWith(`${entityTable}:c`)),
        entityTable,
      ).toBe(true);
    }

    const checkRow = await client.pool.query<{ conname: string; pg_get_constraintdef: string }>(
      `select con.conname, pg_get_constraintdef(con.oid) as pg_get_constraintdef
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public' and rel.relname = 'review_items' and con.contype = 'c'`,
    );
    expect(checkRow.rows).toHaveLength(2);
    const subjectCheck = checkRow.rows.find(
      (row) => row.conname === "review_items_exactly_one_subject_chk",
    );
    expect(subjectCheck?.pg_get_constraintdef).toMatch(/num_nonnulls\(/);
    const resolutionCheck = checkRow.rows.find(
      (row) => row.conname === "review_items_resolution_revision_chk",
    );
    expect(resolutionCheck?.pg_get_constraintdef).toMatch(/resolution_revision_type/);

    const indexNames = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and tablename = 'review_items'",
    );
    expect(indexNames.rows.map((row) => row.indexname).sort()).toEqual(
      [
        "review_items_pkey",
        "review_items_change_event_idx",
        "review_items_assigned_to_idx",
        "review_items_status_idx",
        "review_items_claim_event_uq",
        "review_items_quest_event_uq",
        "review_items_quest_step_event_uq",
        "review_items_quest_edge_event_uq",
        "review_items_step_condition_event_uq",
        "review_items_dialogue_option_event_uq",
        "review_items_guide_event_uq",
        "review_items_map_marker_event_uq",
        "review_items_reward_campaign_event_uq",
      ].sort(),
    );

    const snapshotIndex = await client.pool.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = 'public' and indexname = 'change_events_snapshot_id_uq'",
    );
    expect(snapshotIndex.rows).toHaveLength(1);
    expect(snapshotIndex.rows[0]?.indexdef).toMatch(/CREATE UNIQUE INDEX/);
    expect(snapshotIndex.rows[0]?.indexdef).toMatch(/\(snapshot_id\)/);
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

  it("creates the bidirectional reward_items CHECK constraint from migration 0016", async () => {
    const constraints = await client.pool.query<{
      conname: string;
      pg_get_constraintdef: string;
    }>(
      `select con.conname, pg_get_constraintdef(con.oid) as pg_get_constraintdef
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public'
          and rel.relname = 'reward_items'
          and con.contype = 'c'
          and con.conname in (
            'reward_items_reward_type_item_chk',
            'reward_items_reward_type_non_item_chk'
          )
        order by con.conname`,
    );
    expect(constraints.rows.map((row) => row.conname)).toEqual([
      "reward_items_reward_type_item_chk",
      "reward_items_reward_type_non_item_chk",
    ]);
    const byName = new Map(constraints.rows.map((row) => [row.conname, row.pg_get_constraintdef]));
    expect(byName.get("reward_items_reward_type_item_chk")).toMatch(
      /reward_type.*item.*item_revision_id IS NOT NULL/i,
    );
    expect(byName.get("reward_items_reward_type_non_item_chk")).toMatch(
      /reward_type.*item.*item_revision_id IS NULL/i,
    );
  });

  it("creates backup_runs with enums, job_runs FK ON DELETE SET NULL and lookup indexes", async () => {
    const columns = await client.pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `select column_name, data_type, is_nullable, column_default
         from information_schema.columns
        where table_schema = 'public' and table_name = 'backup_runs'
        order by ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "id",
      "backup_type",
      "job_run_id",
      "started_at",
      "finished_at",
      "status",
      "object_key",
      "size_bytes",
      "checksum",
      "note",
    ]);
    const byName = new Map(columns.rows.map((row) => [row.column_name, row]));
    expect(byName.get("id")?.data_type).toBe("uuid");
    expect(byName.get("id")?.column_default).toMatch(/uuidv7\(\)/);
    expect(byName.get("backup_type")?.data_type).toBe("USER-DEFINED");
    expect(byName.get("backup_type")?.is_nullable).toBe("NO");
    expect(byName.get("job_run_id")?.is_nullable).toBe("YES");
    expect(byName.get("started_at")?.is_nullable).toBe("NO");
    expect(byName.get("finished_at")?.is_nullable).toBe("YES");
    expect(byName.get("status")?.column_default).toContain("running");
    expect(byName.get("object_key")?.is_nullable).toBe("YES");
    expect(byName.get("size_bytes")?.data_type).toBe("bigint");
    expect(byName.get("checksum")?.is_nullable).toBe("YES");
    expect(byName.get("note")?.is_nullable).toBe("YES");

    const backupTypes = await client.pool.query<{ enumlabel: string }>(
      `select e.enumlabel
         from pg_enum e
         join pg_type t on t.oid = e.enumtypid
         join pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public' and t.typname = 'backup_type'
        order by e.enumsortorder`,
    );
    expect(backupTypes.rows.map((row) => row.enumlabel)).toEqual([
      "db_full",
      "db_incremental",
      "storage_manifest",
      "user_export",
      "verify_restore",
    ]);
    const backupStatuses = await client.pool.query<{ enumlabel: string }>(
      `select e.enumlabel
         from pg_enum e
         join pg_type t on t.oid = e.enumtypid
         join pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public' and t.typname = 'backup_run_status'
        order by e.enumsortorder`,
    );
    expect(backupStatuses.rows.map((row) => row.enumlabel)).toEqual(["running", "ok", "error"]);

    const fk = await client.pool.query<{ confrelid: string; confdeltype: string }>(
      `select confrel.relname as confrelid, con.confdeltype::text as confdeltype
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_class confrel on confrel.oid = con.confrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public' and rel.relname = 'backup_runs' and con.contype = 'f'`,
    );
    expect(fk.rows).toEqual([{ confrelid: "job_runs", confdeltype: "n" }]);

    const indexNames = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and tablename = 'backup_runs'",
    );
    expect(indexNames.rows.map((row) => row.indexname).sort()).toEqual(
      ["backup_runs_pkey", "backup_runs_type_started_at_idx", "backup_runs_status_idx"].sort(),
    );
  });

  it("creates append-only audit_log with account FK, entity index and the shared append-only trigger", async () => {
    const columns = await client.pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `select column_name, data_type, is_nullable, column_default
         from information_schema.columns
        where table_schema = 'public' and table_name = 'audit_log'
        order by ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "id",
      "actor_account_id",
      "action",
      "entity_type",
      "entity_id",
      "before",
      "after",
      "request_id",
      "created_at",
    ]);
    const byName = new Map(columns.rows.map((row) => [row.column_name, row]));
    expect(byName.get("id")?.data_type).toBe("uuid");
    expect(byName.get("id")?.column_default).toMatch(/uuidv7\(\)/);
    expect(byName.get("actor_account_id")?.is_nullable).toBe("YES");
    expect(byName.get("action")?.is_nullable).toBe("NO");
    expect(byName.get("entity_type")?.is_nullable).toBe("NO");
    expect(byName.get("entity_id")?.is_nullable).toBe("YES");
    expect(byName.get("before")?.data_type).toBe("jsonb");
    expect(byName.get("after")?.data_type).toBe("jsonb");
    expect(byName.get("request_id")?.is_nullable).toBe("YES");
    expect(byName.get("created_at")?.is_nullable).toBe("NO");

    const fk = await client.pool.query<{ confrelid: string; confdeltype: string }>(
      `select confrel.relname as confrelid, con.confdeltype::text as confdeltype
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_class confrel on confrel.oid = con.confrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public' and rel.relname = 'audit_log' and con.contype = 'f'`,
    );
    expect(fk.rows).toEqual([{ confrelid: "accounts", confdeltype: "n" }]);

    const indexNames = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and tablename = 'audit_log'",
    );
    expect(indexNames.rows.map((row) => row.indexname).sort()).toEqual(
      ["audit_log_pkey", "audit_log_entity_created_idx"].sort(),
    );
    const indexDef = await client.pool.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = 'public' and indexname = 'audit_log_entity_created_idx'",
    );
    expect(indexDef.rows[0]?.indexdef).toMatch(/\(entity_type, entity_id, created_at DESC/);

    expect(await countTriggers(client, "audit_log_append_only_trg")).toBe(1);
    // The append-only checks run in rolled-back transactions so the audit_log
    // table stays empty for the seed/data assertions below.
    for (const statement of [
      "update audit_log set action = 'fixture.changed' where id = $1",
      "delete from audit_log where id = $1",
    ]) {
      const conn = await client.pool.connect();
      try {
        await conn.query("begin");
        const inserted = await conn.query<{ id: string }>(
          `insert into audit_log (action, entity_type, entity_id, before, after, request_id, created_at)
           values ('fixture.action', 'claim', gen_random_uuid(), '{"fixture":true}'::jsonb,
                   '{"fixture":true}'::jsonb, null, now())
           returning id`,
        );
        expect(inserted.rows).toHaveLength(1);
        await expect(conn.query(statement, [inserted.rows[0]!.id])).rejects.toMatchObject({
          code: "23514",
        });
      } finally {
        await conn.query("rollback").catch(() => {});
        conn.release();
      }
    }
    expect(await countRows(client, "audit_log")).toBe(0);
  });

  it("creates claim import idempotency tables with FKs, indexes and CHECK constraints", async () => {
    const operationColumns = await client.pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `select column_name, data_type, is_nullable, column_default
         from information_schema.columns
        where table_schema = 'public' and table_name = 'claim_import_operations'
        order by ordinal_position`,
    );
    expect(operationColumns.rows.map((row) => row.column_name)).toEqual([
      "id",
      "account_id",
      "idempotency_key",
      "request_digest",
      "format",
      "status",
      "report",
      "created_at",
      "updated_at",
      "completed_at",
    ]);
    const operationByName = new Map(operationColumns.rows.map((row) => [row.column_name, row]));
    expect(operationByName.get("id")?.column_default).toMatch(/uuidv7\(\)/);
    expect(operationByName.get("idempotency_key")?.data_type).toBe("uuid");
    expect(operationByName.get("idempotency_key")?.is_nullable).toBe("NO");
    expect(operationByName.get("request_digest")?.is_nullable).toBe("NO");
    expect(operationByName.get("format")?.is_nullable).toBe("NO");
    expect(operationByName.get("status")?.column_default).toContain("in_progress");
    expect(operationByName.get("report")?.data_type).toBe("jsonb");
    expect(operationByName.get("report")?.is_nullable).toBe("YES");

    const rowColumns = await client.pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `select column_name, data_type, is_nullable, column_default
         from information_schema.columns
        where table_schema = 'public' and table_name = 'claim_import_operation_rows'
        order by ordinal_position`,
    );
    expect(rowColumns.rows.map((row) => row.column_name)).toEqual([
      "id",
      "operation_id",
      "row_number",
      "claim_key",
      "status",
      "claim_id",
      "issues",
      "created_at",
    ]);
    const rowByName = new Map(rowColumns.rows.map((row) => [row.column_name, row]));
    expect(rowByName.get("row_number")?.data_type).toBe("integer");
    expect(rowByName.get("row_number")?.is_nullable).toBe("NO");
    expect(rowByName.get("claim_id")?.is_nullable).toBe("YES");
    expect(rowByName.get("issues")?.data_type).toBe("jsonb");
    expect(rowByName.get("issues")?.column_default).toContain("'[]'::jsonb");

    const fks = await client.pool.query<{
      table_name: string;
      confrelid: string;
      confdeltype: string;
    }>(
      `select rel.relname as table_name, confrel.relname as confrelid, con.confdeltype::text as confdeltype
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_class confrel on confrel.oid = con.confrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public'
          and rel.relname in ('claim_import_operations', 'claim_import_operation_rows')
          and con.contype = 'f'
        order by rel.relname, confrel.relname`,
    );
    expect(fks.rows).toEqual([
      {
        table_name: "claim_import_operation_rows",
        confrelid: "claim_import_operations",
        confdeltype: "c",
      },
      { table_name: "claim_import_operation_rows", confrelid: "claims", confdeltype: "n" },
      { table_name: "claim_import_operations", confrelid: "accounts", confdeltype: "c" },
    ]);

    const operationIndexes = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and tablename = 'claim_import_operations'",
    );
    expect(operationIndexes.rows.map((row) => row.indexname).sort()).toEqual(
      [
        "claim_import_operations_pkey",
        "claim_import_operations_account_key_uq",
        "claim_import_operations_account_created_idx",
      ].sort(),
    );
    const uniqueKeyIndex = await client.pool.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = 'public' and indexname = 'claim_import_operations_account_key_uq'",
    );
    expect(uniqueKeyIndex.rows[0]?.indexdef).toMatch(
      /UNIQUE INDEX .* \(account_id, idempotency_key\)/,
    );

    const rowIndexes = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and tablename = 'claim_import_operation_rows'",
    );
    expect(rowIndexes.rows.map((row) => row.indexname).sort()).toEqual(
      [
        "claim_import_operation_rows_pkey",
        "claim_import_operation_rows_operation_row_uq",
        "claim_import_operation_rows_claim_idx",
      ].sort(),
    );

    const checks = await client.pool.query<{ conname: string }>(
      `select con.conname
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public'
          and rel.relname in ('claim_import_operations', 'claim_import_operation_rows')
          and con.contype = 'c'
        order by con.conname`,
    );
    expect(checks.rows.map((row) => row.conname)).toEqual([
      "claim_import_operation_rows_row_number_chk",
      "claim_import_operation_rows_status_chk",
      "claim_import_operation_rows_success_claim_chk",
      "claim_import_operations_digest_chk",
      "claim_import_operations_format_chk",
      "claim_import_operations_report_chk",
      "claim_import_operations_status_chk",
    ]);

    // CHECK constraints are enforced by PostgreSQL itself (rolled-back
    // transaction so the tables stay empty for later tests).
    const conn = await client.pool.connect();
    try {
      await conn.query("begin");
      const account = await conn.query<{ id: string }>(
        `insert into accounts (email, password_hash, display_name, created_at, updated_at)
         values ('migration-fixture@example.invalid', 'fixture-hash', 'Migration fixture', now(), now())
         returning id`,
      );
      const accountId = account.rows[0]!.id;
      const digest = "a".repeat(64);
      const key = "0199f0a0-0000-7000-8000-00000000a101";
      const inserted = await conn.query<{ id: string }>(
        `insert into claim_import_operations (account_id, idempotency_key, request_digest, format, status, report)
         values ($1, $2, $3, 'json', 'in_progress', null)
         returning id`,
        [accountId, key, digest],
      );
      const operationId = inserted.rows[0]!.id;
      const expectCheckFailure = async (text: string, params: unknown[], code: string) => {
        await conn.query("savepoint fixture_sp");
        await expect(conn.query(text, params)).rejects.toMatchObject({ code });
        await conn.query("rollback to savepoint fixture_sp");
      };
      await expectCheckFailure(
        `insert into claim_import_operations (account_id, idempotency_key, request_digest, format, status, report)
         values ($1, $2, $3, 'json', 'in_progress', null)`,
        [accountId, key, digest],
        "23505",
      );
      await expectCheckFailure(
        `insert into claim_import_operations (account_id, idempotency_key, request_digest, format, status, report)
         values ($1, $2, $3, 'json', 'completed', null)`,
        [accountId, "0199f0a0-0000-7000-8000-00000000a102", digest],
        "23514",
      );
      await expectCheckFailure(
        `insert into claim_import_operation_rows (operation_id, row_number, status, claim_id)
         values ($1, 1, 'success', null)`,
        [operationId],
        "23514",
      );
      await expectCheckFailure(
        `insert into claim_import_operation_rows (operation_id, row_number, status, claim_id)
         values ($1, 0, 'failed', null)`,
        [operationId],
        "23514",
      );
      const failedRow = await conn.query<{ id: string }>(
        `insert into claim_import_operation_rows (operation_id, row_number, claim_key, status, claim_id, issues)
         values ($1, 1, 'fixture.row', 'failed', null, '[{"path":"value","code":"invalid_value","message":"fixture"}]'::jsonb)
         returning id`,
        [operationId],
      );
      await expectCheckFailure(
        `insert into claim_import_operation_rows (operation_id, row_number, status, claim_id)
         values ($1, 1, 'failed', null)`,
        [operationId],
        "23505",
      );
      expect(failedRow.rows).toHaveLength(1);
    } finally {
      await conn.query("rollback").catch(() => {});
      conn.release();
    }
    expect(await countRows(client, "claim_import_operations")).toBe(0);
    expect(await countRows(client, "claim_import_operation_rows")).toBe(0);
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
    expect(await countRows(client, "sources")).toBe(2);
  });

  it("creates the manual_owner_observation seed exactly per DATA_MODEL.md", async () => {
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
      const expected = table === "sources" ? 2 : 0;
      expect(await countRows(client, table), `${table} row count`).toBe(expected);
    }
  });

  it("seeds the official EXBO item database inactive without snapshots or monitor jobs", async () => {
    const result = await client.pool.query<{
      code: string;
      title: string;
      url: string;
      source_type: string;
      tier: number;
      license_note: string;
      fetch_config: unknown;
      is_active: boolean;
      snapshot_count: number;
      monitor_job_count: number;
    }>(
      `select s.code, s.title, s.url, s.source_type, s.tier, s.license_note,
              s.fetch_config, s.is_active,
              (select count(*)::int from source_snapshots ss where ss.source_id = s.id) as snapshot_count,
              (select count(*)::int from monitor_jobs mj where mj.source_id = s.id) as monitor_job_count
         from sources s
        where s.code = 'stalzone_item_database_github'`,
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      code: "stalzone_item_database_github",
      title: "EXBO: база предметов STALZONE (GitHub)",
      url: "https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main",
      source_type: "official_site",
      tier: 0,
      is_active: false,
      fetch_config: {
        adapter: "http",
        timeoutMs: 15_000,
        maxResponseBytes: 1_048_576,
        maxRedirects: 2,
        rateLimitPerMinute: 1,
      },
      snapshot_count: 0,
      monitor_job_count: 0,
    });
    expect(result.rows[0]?.license_note).toMatch(/Apache-2\.0/);
    expect(result.rows[0]?.license_note).toMatch(/upstream commit SHA/);
    expect(await countTriggers(client, "sources_protect_exbo_item_source_trg")).toBe(1);
    expect(await countTriggers(client, "quest_edges_acyclic_trg")).toBe(1);

    await expect(
      client.pool.query(
        "update sources set is_active = true where code = 'stalzone_item_database_github'",
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.pool.query(
        "update sources set url = 'https://example.invalid/unreviewed' where code = 'stalzone_item_database_github'",
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.pool.query(
        `update sources set fetch_config = '{"adapter":"http","rateLimitPerMinute":600}'::jsonb where code = 'stalzone_item_database_github'`,
      ),
    ).rejects.toMatchObject({ code: "23514" });

    const afterRejectedUpdates = await client.pool.query<{
      url: string;
      fetch_config: unknown;
      is_active: boolean;
    }>(
      "select url, fetch_config, is_active from sources where code = 'stalzone_item_database_github'",
    );
    expect(afterRejectedUpdates.rows[0]).toMatchObject({
      url: "https://api.github.com/repos/EXBO-Studio/stalzone-database/commits/main",
      is_active: false,
      fetch_config: {
        adapter: "http",
        timeoutMs: 15_000,
        maxResponseBytes: 1_048_576,
        maxRedirects: 2,
        rateLimitPerMinute: 1,
      },
    });
  });

  it("protects sources from physical deletion with a dedicated trigger while keeping the seed trigger", async () => {
    expect(await countTriggers(client, "sources_no_delete_trg")).toBe(1);
    expect(await countTriggers(client, "sources_no_truncate_trg")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_config_trg")).toBe(1);
    expect(await countTriggers(client, "source_snapshots_append_only_trg")).toBe(1);
    await expect(
      client.pool.query("delete from sources where code = 'manual_owner_observation'"),
    ).rejects.toThrow(/cannot be deleted|check_violation|seed source/i);
    expect(await countRows(client, "sources")).toBe(2);
    const seed = await client.pool.query<{ is_active: boolean }>(
      "select is_active from sources where code = 'manual_owner_observation'",
    );
    expect(seed.rows[0]?.is_active).toBe(true);
  });

  it("protects manual_owner_observation url and fetch_config from direct SQL updates", async () => {
    const before = await client.pool.query<{
      url: string;
      fetch_config: unknown;
      is_active: boolean;
    }>("select url, fetch_config, is_active from sources where code = 'manual_owner_observation'");
    expect(before.rows[0]).toEqual({
      url: "manual://owner-observation",
      fetch_config: { manual: true },
      is_active: true,
    });

    await expect(
      client.pool.query(
        "update sources set url = 'https://example.invalid/seed-hijack' where code = 'manual_owner_observation'",
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.pool.query(
        `update sources set fetch_config = '{"adapter":"http","manual":false}'::jsonb where code = 'manual_owner_observation'`,
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.pool.query(
        "update sources set is_active = true where code = 'stalzone_item_database_github'",
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.pool.query(
        "update sources set url = 'https://example.invalid/unreviewed' where code = 'stalzone_item_database_github'",
      ),
    ).rejects.toMatchObject({ code: "23514" });

    const after = await client.pool.query<{
      url: string;
      fetch_config: unknown;
      is_active: boolean;
    }>("select url, fetch_config, is_active from sources where code = 'manual_owner_observation'");
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("rejects TRUNCATE TABLE sources CASCADE in a rolled-back transaction and preserves the seed", async () => {
    const conn = await client.pool.connect();
    try {
      await conn.query("begin");
      let truncateError: unknown;
      try {
        await conn.query("truncate table sources cascade");
      } catch (error) {
        truncateError = error;
      }
      expect(truncateError).toMatchObject({ code: "23514" });
      expect((truncateError as Error).message).toMatch(/cannot be truncated/i);
    } finally {
      await conn.query("rollback").catch(() => {});
      conn.release();
    }

    expect(await countRows(client, "sources")).toBe(2);
    const seed = await client.pool.query<{
      url: string;
      fetch_config: unknown;
      is_active: boolean;
    }>("select url, fetch_config, is_active from sources where code = 'manual_owner_observation'");
    expect(seed.rows[0]).toEqual({
      url: "manual://owner-observation",
      fetch_config: { manual: true },
      is_active: true,
    });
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

  it("rolls back the last eight migrations and re-applies them", async () => {
    const partial = await rollbackMigrations(client, { steps: 8 });
    expect(partial.rolledBack).toEqual([
      "0029_choice_consequence_target_matrix",
      "0028_guide_version_publish_transition",
      "0027_dialogue_recommendation_evidence_guard",
      "0026_quest_dependency_cycle_guard",
      "0025_protect_exbo_item_source",
      "0024_exbo_item_revision_source_metadata",
      "0023_item_import_runs",
      "0022_seed_stalzone_item_database",
    ]);
    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT - 8);
    expect(await countRows(client, "sources")).toBe(1);
    // 0009/0010 (manual seed), 0013 (idempotency_key), 0015 (impact tables),
    // 0016 (reward_items CHECK) and 0020 (audit_log) remain applied. Migrations
    // 0022–0025 (T-206), 0026 (T-302), 0027 (T-303),
    // T-304 migration 0028 and T-307 migration 0029 were rolled back; migration 0021 remains.
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
    expect(await countTriggers(client, "audit_log_append_only_trg")).toBe(1);
    // Migration 0021+ is not part of this eight-step rollback (0022–0029),
    // so its source immutability triggers and functions must remain installed.
    expect(await countTriggers(client, "sources_no_delete_trg")).toBe(1);
    expect(await countTriggers(client, "sources_no_truncate_trg")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_config_trg")).toBe(1);
    expect(await countTriggers(client, "sources_protect_exbo_item_source_trg")).toBe(0);
    expect(await countTriggers(client, "dialogue_option_recommendations_validate_trg")).toBe(0);
    expect(await countTriggers(client, "dialogue_option_recommendations_append_only_trg")).toBe(0);
    expect(
      await countTriggers(client, "dialogue_option_revision_requires_recommendation_evidence_trg"),
    ).toBe(0);
    expect(await countTriggers(client, "quest_edges_acyclic_trg")).toBe(0);
    expect(await countTriggers(client, "dialogue_option_recommendation_evidence_trg")).toBe(0);
    expect(await countTriggers(client, "claims_dialogue_recommendation_evidence_trg")).toBe(0);
    expect(await countTriggers(client, "source_snapshots_append_only_trg")).toBe(1);
    const functions0019AfterPartial = await client.pool.query<{ proname: string }>(
      "select proname from pg_proc where proname in ('prevent_source_delete', 'prevent_source_truncate', 'protect_manual_owner_source_config') order by proname",
    );
    expect(functions0019AfterPartial.rows).toEqual([
      { proname: "prevent_source_delete" },
      { proname: "prevent_source_truncate" },
      { proname: "protect_manual_owner_source_config" },
    ]);
    const exboProtectionFunctionAfterPartial = await client.pool.query<{ proname: string }>(
      "select proname from pg_proc where proname = 'protect_exbo_item_source'",
    );
    expect(exboProtectionFunctionAfterPartial.rows).toEqual([]);
    // The original 0009 seed protection and migration 0019 protections remain active.
    await expect(
      client.pool.query(
        "update sources set is_active = false where code = 'manual_owner_observation'",
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.pool.query("delete from sources where code = 'manual_owner_observation'"),
    ).rejects.toMatchObject({ code: "23514" });
    const tablesAfterPartial = await getPublicTableNames(client);
    expect(tablesAfterPartial).toHaveLength(EXPECTED_TABLE_COUNT - 1);
    expect(tablesAfterPartial).toContain("claim_import_operations");
    expect(tablesAfterPartial).toContain("claim_import_operation_rows");
    expect(tablesAfterPartial).not.toContain("item_import_runs");
    expect(tablesAfterPartial).toContain("audit_log");
    expect(tablesAfterPartial).toContain("auth_login_attempts");
    expect(tablesAfterPartial).toContain("job_runs");
    expect(tablesAfterPartial).toContain("monitor_jobs");
    expect(tablesAfterPartial).toContain("review_items");
    expect(tablesAfterPartial).toContain("impact_analyses");
    expect(tablesAfterPartial).toContain("impact_items");
    expect(tablesAfterPartial).toContain("impact_item_review_items");
    // Migration 0017 is older than the eight rolled-back migrations (0022–0029),
    // so the backup table and its enum types must remain installed.
    expect(tablesAfterPartial).toContain("backup_runs");
    const indexAfterPartial = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and indexname = 'job_runs_started_at_id_idx'",
    );
    // Migration 0018 is older than the rolled-back range, so its index remains.
    expect(indexAfterPartial.rows).toEqual([{ indexname: "job_runs_started_at_id_idx" }]);
    const columnsAfterPartial = await client.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
    );
    expect(columnsAfterPartial.rows).toEqual([{ column_name: "idempotency_key" }]);
    const exboColumnsAfterPartial = await client.pool.query<{ column_name: string }>(
      `select column_name
         from information_schema.columns
        where table_schema = 'public'
          and table_name = 'item_revisions'
          and column_name in ('external_id', 'realm', 'category', 'source_path', 'upstream_commit_sha', 'source_payload')
        order by column_name`,
    );
    expect(exboColumnsAfterPartial.rows).toEqual([]);
    const claimsNeedsReviewAfterPartial = await client.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'claims' and column_name = 'needs_review'`,
    );
    expect(claimsNeedsReviewAfterPartial.rows).toEqual([{ column_name: "needs_review" }]);
    const snapshotIndexAfterPartial = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and indexname = 'change_events_snapshot_id_uq'",
    );
    expect(snapshotIndexAfterPartial.rows).toEqual([{ indexname: "change_events_snapshot_id_uq" }]);
    const enumAfterPartial = await client.pool.query<{ typname: string }>(
      "select typname from pg_type where typname = 'review_item_status'",
    );
    expect(enumAfterPartial.rows).toEqual([{ typname: "review_item_status" }]);
    const backupEnumsAfterPartial = await client.pool.query<{ typname: string }>(
      "select typname from pg_type where typname in ('backup_type', 'backup_run_status') order by typname",
    );
    expect(backupEnumsAfterPartial.rows).toEqual([
      { typname: "backup_run_status" },
      { typname: "backup_type" },
    ]);
    const impactEnumsAfterPartial = await client.pool.query<{ typname: string }>(
      "select typname from pg_type where typname in ('impact_subject_type', 'impact_outcome', 'revision_kind')",
    );
    expect(impactEnumsAfterPartial.rows).toHaveLength(3);
    const nonItemCheckAfterPartial = await client.pool.query<{ conname: string }>(
      `select con.conname
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public' and rel.relname = 'reward_items'
          and con.conname = 'reward_items_reward_type_non_item_chk'`,
    );
    // 0016 is still applied after rolling back the last eight migrations, so
    // the bidirectional CHECK remains.
    expect(nonItemCheckAfterPartial.rows).toEqual([
      { conname: "reward_items_reward_type_non_item_chk" },
    ]);

    await applyMigrations(client);
    expect(await countAppliedMigrations(client)).toBe(EXPECTED_MIGRATION_COUNT);
    expect(await countRows(client, "sources")).toBe(2);
    expect(await countRows(client, "item_import_runs")).toBe(0);
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
    expect(await countTriggers(client, "sources_no_delete_trg")).toBe(1);
    expect(await countTriggers(client, "sources_no_truncate_trg")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_config_trg")).toBe(1);
    expect(await countTriggers(client, "source_snapshots_append_only_trg")).toBe(1);
    expect(await countTriggers(client, "audit_log_append_only_trg")).toBe(1);
    expect(await countTriggers(client, "sources_protect_exbo_item_source_trg")).toBe(1);
    expect(await countTriggers(client, "quest_edges_acyclic_trg")).toBe(1);
    expect(await countTriggers(client, "dialogue_option_recommendation_evidence_trg")).toBe(1);
    expect(await countTriggers(client, "claims_dialogue_recommendation_evidence_trg")).toBe(1);
    const exboProtectionFunctionAfterReapply = await client.pool.query<{ proname: string }>(
      "select proname from pg_proc where proname = 'protect_exbo_item_source'",
    );
    expect(exboProtectionFunctionAfterReapply.rows).toEqual([
      { proname: "protect_exbo_item_source" },
    ]);
    const exboColumnsAfterReapply = await client.pool.query<{ column_name: string }>(
      `select column_name
         from information_schema.columns
        where table_schema = 'public'
          and table_name = 'item_revisions'
          and column_name in ('external_id', 'realm', 'category', 'source_path', 'upstream_commit_sha', 'source_payload')
        order by column_name`,
    );
    expect(exboColumnsAfterReapply.rows.map((row) => row.column_name)).toEqual([
      "category",
      "external_id",
      "realm",
      "source_path",
      "source_payload",
      "upstream_commit_sha",
    ]);
    const functions0019AfterReapply = await client.pool.query<{ proname: string }>(
      "select proname from pg_proc where proname in ('prevent_source_delete', 'prevent_source_truncate', 'protect_manual_owner_source_config') order by proname",
    );
    expect(functions0019AfterReapply.rows.map((row) => row.proname)).toEqual([
      "prevent_source_delete",
      "prevent_source_truncate",
      "protect_manual_owner_source_config",
    ]);
    // 0019 protections are active again after re-apply, while 0009 was never lost.
    await expect(
      client.pool.query(
        "update sources set url = 'https://example.invalid/seed-hijack' where code = 'manual_owner_observation'",
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.pool.query(
        `update sources set fetch_config = '{"adapter":"http","manual":false}'::jsonb where code = 'manual_owner_observation'`,
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const tablesReapplied = await getPublicTableNames(client);
    expect(tablesReapplied).toContain("claim_import_operations");
    expect(tablesReapplied).toContain("claim_import_operation_rows");
    expect(tablesReapplied).toContain("audit_log");
    expect(tablesReapplied).toContain("auth_login_attempts");
    expect(tablesReapplied).toContain("job_runs");
    expect(tablesReapplied).toContain("monitor_jobs");
    expect(tablesReapplied).toContain("review_items");
    expect(tablesReapplied).toContain("impact_analyses");
    expect(tablesReapplied).toContain("impact_items");
    expect(tablesReapplied).toContain("impact_item_review_items");
    expect(tablesReapplied).toContain("backup_runs");
    const indexReapplied = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and indexname = 'job_runs_started_at_id_idx'",
    );
    expect(indexReapplied.rows).toEqual([{ indexname: "job_runs_started_at_id_idx" }]);
    const columnsReapplied = await client.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
    );
    expect(columnsReapplied.rows).toEqual([{ column_name: "idempotency_key" }]);
    const snapshotIndexReapplied = await client.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and indexname = 'change_events_snapshot_id_uq'",
    );
    expect(snapshotIndexReapplied.rows).toEqual([{ indexname: "change_events_snapshot_id_uq" }]);
    const nonItemCheckReapplied = await client.pool.query<{ conname: string }>(
      `select con.conname
         from pg_constraint con
         join pg_class rel on rel.oid = con.conrelid
         join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public' and rel.relname = 'reward_items'
          and con.conname = 'reward_items_reward_type_non_item_chk'`,
    );
    expect(nonItemCheckReapplied.rows).toEqual([
      { conname: "reward_items_reward_type_non_item_chk" },
    ]);
    const backupTypesReapplied = await client.pool.query<{ typname: string }>(
      "select typname from pg_type where typname in ('backup_type', 'backup_run_status') order by typname",
    );
    expect(backupTypesReapplied.rows).toEqual([
      { typname: "backup_run_status" },
      { typname: "backup_type" },
    ]);
  });

  it("fully rolls back all migrations, removes all objects, and re-applies cleanly", async () => {
    const full = await rollbackMigrations(client);
    expect(full.rolledBack).toHaveLength(EXPECTED_MIGRATION_COUNT);
    expect(full.rolledBack[0]).toBe("0029_choice_consequence_target_matrix");
    expect(full.rolledBack[1]).toBe("0028_guide_version_publish_transition");
    expect(full.rolledBack[2]).toBe("0027_dialogue_recommendation_evidence_guard");
    expect(full.rolledBack[3]).toBe("0026_quest_dependency_cycle_guard");
    expect(full.rolledBack[4]).toBe("0025_protect_exbo_item_source");
    expect(full.rolledBack[5]).toBe("0024_exbo_item_revision_source_metadata");
    expect(full.rolledBack[6]).toBe("0023_item_import_runs");
    expect(full.rolledBack[7]).toBe("0022_seed_stalzone_item_database");
    expect(full.rolledBack[8]).toBe("0021_claim_import_operations");
    expect(full.rolledBack[9]).toBe("0020_audit_log");
    expect(full.rolledBack[10]).toBe("0019_sources_no_physical_delete");
    expect(full.rolledBack[11]).toBe("0018_job_runs_started_at_id_index");
    expect(full.rolledBack[12]).toBe("0017_backup_runs");
    expect(full.rolledBack[13]).toBe("0016_reward_items_type_revision_check");
    expect(full.rolledBack[14]).toBe("0015_impact_analysis");
    expect(full.rolledBack[15]).toBe("0014_review_items");
    expect(full.rolledBack[16]).toBe("0013_source_snapshot_idempotency");
    expect(full.rolledBack[17]).toBe("0012_job_runs_monitor_jobs");
    expect(full.rolledBack[18]).toBe("0011_auth_rate_limits");
    expect(full.rolledBack[19]).toBe("0010_seed_manual_owner_observation");
    expect(full.rolledBack[20]).toBe("0009_integrity_checks_triggers");
    expect(full.rolledBack[21]).toBe("0008_claims_evidence");
    expect(full.rolledBack[22]).toBe("0007_character_rewards");
    expect(full.rolledBack[23]).toBe("0006_characters_progress");
    expect(full.rolledBack[24]).toBe("0005_guides");
    expect(full.rolledBack[25]).toBe("0004_reward_campaigns");
    expect(full.rolledBack[26]).toBe("0003_map_collectibles");
    expect(full.rolledBack[27]).toBe("0002_content_entities");
    expect(full.rolledBack[28]).toBe("0001_core_base");
    expect(full.rolledBack[29]).toBe("0000_extensions_and_enums");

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
    expect(await countRows(client, "sources")).toBe(2);
    expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
    expect(await countTriggers(client, "sources_no_delete_trg")).toBe(1);
    expect(await countTriggers(client, "sources_no_truncate_trg")).toBe(1);
    expect(await countTriggers(client, "sources_protect_seed_config_trg")).toBe(1);
    expect(await countTriggers(client, "source_snapshots_append_only_trg")).toBe(1);
    expect(await countTriggers(client, "audit_log_append_only_trg")).toBe(1);
  });

  describe("rollback atomicity, connection handling and journal mapping", () => {
    it("runs a rollback step on a single dedicated connection inside one transaction", async () => {
      const tempFolder = createTempMigrationsFolder();
      try {
        await client.pool.query("create table public._rollback_probe (pid int not null)");
        const latestTag = readJournal().entries.at(-1)!.tag;
        const downPath = join(tempFolder, "down", `${latestTag}.down.sql`);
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
        expect(result.rolledBack).toEqual([latestTag]);
        expect(result.remainingApplied).toBe(EXPECTED_MIGRATION_COUNT - 1);

        // 0029 only removes the T-307 consequence target matrix CHECK; all previous migrations remain.
        // Earlier item-import tables and source seed remain; the probe is an
        // additional public table while the down migration is still applied.
        const tablesAfterSingleRollback = await getPublicTableNames(client);
        expect(tablesAfterSingleRollback).toHaveLength(EXPECTED_TABLE_COUNT + 1);
        expect(tablesAfterSingleRollback).toContain("claim_import_operations");
        expect(tablesAfterSingleRollback).toContain("claim_import_operation_rows");
        expect(tablesAfterSingleRollback).toContain("item_import_runs");
        expect(tablesAfterSingleRollback).toContain("audit_log");
        expect(tablesAfterSingleRollback).toContain("backup_runs");
        expect(tablesAfterSingleRollback).toContain("impact_analyses");
        expect(tablesAfterSingleRollback).toContain("impact_items");
        expect(tablesAfterSingleRollback).toContain("impact_item_review_items");
        expect(tablesAfterSingleRollback).toContain("review_items");
        expect(tablesAfterSingleRollback).toContain("_rollback_probe");
        expect(tablesAfterSingleRollback).toContain("job_runs");
        expect(tablesAfterSingleRollback).toContain("monitor_jobs");
        expect(tablesAfterSingleRollback).toContain("auth_login_attempts");
        expect(await countTriggers(client, "audit_log_append_only_trg")).toBe(1);
        expect(await countTriggers(client, "sources_no_delete_trg")).toBe(1);
        expect(await countTriggers(client, "sources_no_truncate_trg")).toBe(1);
        expect(await countTriggers(client, "sources_protect_seed_config_trg")).toBe(1);
        expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
        expect(await countTriggers(client, "quest_edges_acyclic_trg")).toBe(1);
        expect(await countTriggers(client, "dialogue_option_recommendation_evidence_trg")).toBe(1);
        expect(await countTriggers(client, "claims_dialogue_recommendation_evidence_trg")).toBe(1);
        const recommendationGuardFunctionAfterSingleRollback = await client.pool.query<{
          proname: string;
        }>(
          "select proname from pg_proc where proname = 'enforce_dialogue_recommendation_evidence'",
        );
        expect(recommendationGuardFunctionAfterSingleRollback.rows).toHaveLength(1);
        const cycleGuardFunctionAfterSingleRollback = await client.pool.query<{ proname: string }>(
          "select proname from pg_proc where proname = 'prevent_quest_dependency_cycle'",
        );
        expect(cycleGuardFunctionAfterSingleRollback.rows).toHaveLength(1);
        // Migration 0029 was rolled back in this eight-step batch; no earlier migration is partially applied.
        expect(await countTriggers(client, "sources_protect_exbo_item_source_trg")).toBe(1);
        const exboFunctionAfterSingleRollback = await client.pool.query<{ proname: string }>(
          "select proname from pg_proc where proname = 'protect_exbo_item_source'",
        );
        expect(exboFunctionAfterSingleRollback.rows).toHaveLength(1);
        const functions0019AfterSingleRollback = await client.pool.query<{ proname: string }>(
          "select proname from pg_proc where proname in ('prevent_source_delete', 'prevent_source_truncate', 'protect_manual_owner_source_config') order by proname",
        );
        expect(functions0019AfterSingleRollback.rows.map((row) => row.proname)).toEqual([
          "prevent_source_delete",
          "prevent_source_truncate",
          "protect_manual_owner_source_config",
        ]);
        // 0009 still protects the seed; 0019 protections remain applied.
        await expect(
          client.pool.query(
            "update sources set is_active = false where code = 'manual_owner_observation'",
          ),
        ).rejects.toMatchObject({ code: "23514" });
        const noDeleteFunctionAfterSingleRollback = await client.pool.query<{ proname: string }>(
          "select proname from pg_proc where proname = 'prevent_source_delete'",
        );
        expect(noDeleteFunctionAfterSingleRollback.rows).toHaveLength(1);
        const indexAfterSingleRollback = await client.pool.query<{ indexname: string }>(
          "select indexname from pg_indexes where schemaname = 'public' and indexname = 'job_runs_started_at_id_idx'",
        );
        // 0018 is still applied, so the index remains.
        expect(indexAfterSingleRollback.rows).toEqual([
          { indexname: "job_runs_started_at_id_idx" },
        ]);
        const claimsNeedsReviewAfterSingleRollback = await client.pool.query<{
          column_name: string;
        }>(
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = 'claims' and column_name = 'needs_review'`,
        );
        expect(claimsNeedsReviewAfterSingleRollback.rows).toEqual([
          { column_name: "needs_review" },
        ]);
        const nonItemCheckAfterSingleRollback = await client.pool.query<{ conname: string }>(
          `select con.conname
             from pg_constraint con
             join pg_class rel on rel.oid = con.conrelid
             join pg_namespace n on n.oid = rel.relnamespace
            where n.nspname = 'public' and rel.relname = 'reward_items'
              and con.conname = 'reward_items_reward_type_non_item_chk'`,
        );
        // 0016 is still applied, so the bidirectional CHECK remains.
        expect(nonItemCheckAfterSingleRollback.rows).toEqual([
          { conname: "reward_items_reward_type_non_item_chk" },
        ]);
        const consequenceTargetCheckAfterRollback = await client.pool.query<{ conname: string }>(
          `select con.conname
             from pg_constraint con
             join pg_class rel on rel.oid = con.conrelid
             join pg_namespace n on n.oid = rel.relnamespace
            where n.nspname = 'public' and rel.relname = 'choice_consequence_revisions'
              and con.conname = 'choice_consequence_revisions_target_matrix_chk'`,
        );
        // 0029 is the only migration rolled back, so its target matrix CHECK is absent.
        expect(consequenceTargetCheckAfterRollback.rows).toEqual([]);
        const backupEnumsAfterSingleRollback = await client.pool.query<{ typname: string }>(
          "select typname from pg_type where typname in ('backup_type', 'backup_run_status') order by typname",
        );
        // 0017 is still applied, so the backup enums remain.
        expect(backupEnumsAfterSingleRollback.rows).toEqual([
          { typname: "backup_run_status" },
          { typname: "backup_type" },
        ]);
        const columnsAfterSingleRollback = await client.pool.query<{ column_name: string }>(
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
        );
        expect(columnsAfterSingleRollback.rows).toEqual([{ column_name: "idempotency_key" }]);
        // The protected source seeds remain; migration 0029 does not change source rows.
        expect(await countRows(client, "sources")).toBe(2);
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
        expect(tablesAfterReapply).toHaveLength(EXPECTED_TABLE_COUNT);
        expect(tablesAfterReapply).toContain("claim_import_operations");
        expect(tablesAfterReapply).toContain("claim_import_operation_rows");
        expect(tablesAfterReapply).toContain("item_import_runs");
        expect(tablesAfterReapply).toContain("audit_log");
        expect(tablesAfterReapply).toContain("review_items");
        expect(tablesAfterReapply).toContain("impact_analyses");
        expect(tablesAfterReapply).toContain("impact_items");
        expect(tablesAfterReapply).toContain("backup_runs");
        expect(tablesAfterReapply).toContain("job_runs");
        expect(tablesAfterReapply).toContain("monitor_jobs");
        expect(tablesAfterReapply).toContain("auth_login_attempts");
        const consequenceTargetCheckAfterReapply = await client.pool.query<{ conname: string }>(
          `select con.conname
             from pg_constraint con
             join pg_class rel on rel.oid = con.conrelid
             join pg_namespace n on n.oid = rel.relnamespace
            where n.nspname = 'public' and rel.relname = 'choice_consequence_revisions'
              and con.conname = 'choice_consequence_revisions_target_matrix_chk'`,
        );
        expect(consequenceTargetCheckAfterReapply.rows).toEqual([
          { conname: "choice_consequence_revisions_target_matrix_chk" },
        ]);
        expect(await countTriggers(client, "sources_no_delete_trg")).toBe(1);
        expect(await countTriggers(client, "sources_no_truncate_trg")).toBe(1);
        expect(await countTriggers(client, "sources_protect_seed_config_trg")).toBe(1);
        expect(await countTriggers(client, "sources_protect_seed_trg")).toBe(1);
        expect(await countTriggers(client, "source_snapshots_append_only_trg")).toBe(1);
        expect(await countTriggers(client, "audit_log_append_only_trg")).toBe(1);
        expect(await countTriggers(client, "sources_protect_exbo_item_source_trg")).toBe(1);
        expect(await countTriggers(client, "quest_edges_acyclic_trg")).toBe(1);
        expect(await countTriggers(client, "dialogue_option_recommendation_evidence_trg")).toBe(1);
        expect(await countTriggers(client, "claims_dialogue_recommendation_evidence_trg")).toBe(1);
        const recommendationGuardFunctionAfterSingleReapply = await client.pool.query<{
          proname: string;
        }>(
          "select proname from pg_proc where proname = 'enforce_dialogue_recommendation_evidence'",
        );
        expect(recommendationGuardFunctionAfterSingleReapply.rows).toHaveLength(1);
        const cycleGuardFunctionAfterSingleReapply = await client.pool.query<{ proname: string }>(
          "select proname from pg_proc where proname = 'prevent_quest_dependency_cycle'",
        );
        expect(cycleGuardFunctionAfterSingleReapply.rows).toHaveLength(1);
        const exboFunctionAfterSingleReapply = await client.pool.query<{ proname: string }>(
          "select proname from pg_proc where proname = 'protect_exbo_item_source'",
        );
        expect(exboFunctionAfterSingleReapply.rows).toHaveLength(1);
        const functions0019AfterSingleReapply = await client.pool.query<{ proname: string }>(
          "select proname from pg_proc where proname in ('prevent_source_delete', 'prevent_source_truncate', 'protect_manual_owner_source_config') order by proname",
        );
        expect(functions0019AfterSingleReapply.rows.map((row) => row.proname)).toEqual([
          "prevent_source_delete",
          "prevent_source_truncate",
          "protect_manual_owner_source_config",
        ]);
        const indexAfterReapply = await client.pool.query<{ indexname: string }>(
          "select indexname from pg_indexes where schemaname = 'public' and indexname = 'job_runs_started_at_id_idx'",
        );
        expect(indexAfterReapply.rows).toEqual([{ indexname: "job_runs_started_at_id_idx" }]);
        const columnsAfterReapply = await client.pool.query<{ column_name: string }>(
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = 'source_snapshots' and column_name = 'idempotency_key'`,
        );
        expect(columnsAfterReapply.rows).toEqual([{ column_name: "idempotency_key" }]);
        const nonItemCheckAfterReapply = await client.pool.query<{ conname: string }>(
          `select con.conname
             from pg_constraint con
             join pg_class rel on rel.oid = con.conrelid
             join pg_namespace n on n.oid = rel.relnamespace
            where n.nspname = 'public' and rel.relname = 'reward_items'
              and con.conname = 'reward_items_reward_type_non_item_chk'`,
        );
        expect(nonItemCheckAfterReapply.rows).toEqual([
          { conname: "reward_items_reward_type_non_item_chk" },
        ]);
        expect(await countRows(client, "sources")).toBe(2);
      } finally {
        rmSync(tempFolder, { recursive: true, force: true });
      }
    });

    it("rolls back DDL, DML and journal changes when the down SQL fails", async () => {
      const tempFolder = createTempMigrationsFolder();
      try {
        const latestTag = readJournal().entries.at(-1)!.tag;
        const downPath = join(tempFolder, "down", `${latestTag}.down.sql`);
        writeFileSync(
          downPath,
          [
            'ALTER TABLE "sources" DISABLE TRIGGER "sources_protect_seed_trg";',
            'ALTER TABLE "sources" DISABLE TRIGGER "sources_no_delete_trg";',
            `DELETE FROM "sources" WHERE "code" = 'manual_owner_observation';`,
            'DROP TABLE IF EXISTS "checklist_items";',
            "DO $$ BEGIN RAISE EXCEPTION 'forced rollback failure'; END $$;",
            'ALTER TABLE "sources" ENABLE TRIGGER "sources_no_delete_trg";',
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
        expect(await countRows(client, "sources")).toBe(2);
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
        const latestTag = readJournal().entries.at(-1)!.tag;
        const downPath = join(tempFolder, "down", `${latestTag}.down.sql`);
        writeFileSync(
          downPath,
          [
            'ALTER TABLE "sources" DISABLE TRIGGER "sources_protect_seed_trg";',
            'ALTER TABLE "sources" DISABLE TRIGGER "sources_no_delete_trg";',
            `DELETE FROM "sources" WHERE "code" = 'manual_owner_observation';`,
            'ALTER TABLE "sources" ENABLE TRIGGER "sources_no_delete_trg";',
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
        expect(await countRows(client, "sources")).toBe(2);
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
        const latestTag = readJournal().entries.at(-1)!.tag;
        const downPath = join(tempFolder, "down", `${latestTag}.down.sql`);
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
        expect(await countRows(client, "sources")).toBe(2);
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
        expect(await countRows(client, "sources")).toBe(2);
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
