import { randomBytes } from "node:crypto";
import { PgClient, type DbClient, type PgPoolClient } from "@stalcraft/db/client";
import { PermanentBackupError } from "./backup-errors.ts";
import {
  DB_BACKUP_FORMAT,
  DB_BACKUP_VERSION,
  type DbBackupDocument,
  type DbBackupSchemaCounts,
  type DbBackupTableInfo,
} from "./backup-format.ts";
import { sanitizeErrorMessage } from "./errors.ts";

const RESTORE_DATABASE_PREFIX = "stalcraft_restore_";
const RESTORE_DATABASE_PATTERN = /^stalcraft_restore_[0-9a-f]{12}$/;

/**
 * Session settings applied to both the dump and the restore connections so
 * text representations (timestamps, intervals, bytea) are deterministic and
 * row checksums are comparable across databases.
 */
const SESSION_SETTINGS = [
  "SET TIME ZONE 'UTC'",
  "SET DateStyle TO 'ISO, MDY'",
  "SET IntervalStyle TO 'postgres'",
  "SET bytea_output TO 'hex'",
] as const;

/**
 * Same settings scoped to the dump transaction (`SET LOCAL`), so pooled
 * application connections are not left with altered session state after the
 * dump connection is released back to the pool.
 */
const DUMP_LOCAL_SETTINGS = SESSION_SETTINGS.map((setting) =>
  setting.replace(/^SET /, "SET LOCAL "),
);

function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function getDatabaseNameFromUrl(databaseUrl: string): string {
  return new URL(databaseUrl).pathname.replace(/^\//, "");
}

/**
 * Maintenance connection used only to CREATE/DROP the isolated temporary
 * restore database. Defaults to the same server/credentials with database
 * `postgres`; can be overridden by `BACKUP_RESTORE_MAINTENANCE_URL`.
 */
export function deriveMaintenanceUrl(databaseUrl: string, maintenanceUrl: string | null): string {
  if (maintenanceUrl) {
    return maintenanceUrl;
  }
  const url = new URL(databaseUrl);
  url.pathname = "/postgres";
  return url.toString();
}

/**
 * Restore safety guard: the target must be a freshly generated temporary
 * database name with the dedicated prefix and must never be the source
 * (working) database. The restore code only ever runs CREATE DATABASE for
 * such a name and only ever drops that same name.
 */
export function assertRestoreTargetAllowed(
  tempDatabaseName: string,
  sourceDatabaseName: string,
): void {
  if (!RESTORE_DATABASE_PATTERN.test(tempDatabaseName)) {
    throw new PermanentBackupError(
      "unsafe_restore_target",
      "Refusing to restore into a database that does not match the temporary restore naming pattern.",
    );
  }
  if (tempDatabaseName === sourceDatabaseName) {
    throw new PermanentBackupError(
      "unsafe_restore_target",
      "Refusing to restore a backup over the source database.",
    );
  }
}

function tableChecksumSql(quotedTableName: string): string {
  // Empty tables use md5('') so every table checksum is a full MD5 hex digest.
  return (
    `select count(*)::text as cnt, coalesce(md5(string_agg(h, '' order by h)), md5('')) as checksum ` +
    `from (select md5(t::text) as h from ONLY "public".${quotedTableName} as t) s`
  );
}

type MutableSchemaCounts = { -readonly [K in keyof DbBackupSchemaCounts]: DbBackupSchemaCounts[K] };

type DumpConnection = PgPoolClient;

interface DumpState {
  preDataSql: string[];
  dataSql: string[];
  postDataSql: string[];
  tables: DbBackupTableInfo[];
  counts: MutableSchemaCounts;
}

async function dumpWithinSnapshot(connection: DumpConnection): Promise<DumpState> {
  const state: DumpState = {
    preDataSql: [],
    dataSql: [],
    postDataSql: [],
    tables: [],
    counts: {
      extensions: 0,
      enums: 0,
      tables: 0,
      functions: 0,
      constraints: 0,
      indexes: 0,
      triggers: 0,
      sequences: 0,
    },
  };

  // Extensions (e.g. citext) must exist before types/tables using them.
  const extensions = await connection.query<{ extname: string; schema: string }>(
    `select e.extname, n.nspname as schema
       from pg_extension e
       join pg_namespace n on n.oid = e.extnamespace
      where e.extname <> 'plpgsql'
      order by e.extname`,
  );
  for (const row of extensions.rows) {
    state.preDataSql.push(
      `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(row.extname)} WITH SCHEMA ${quoteIdent(row.schema)};`,
    );
  }
  state.counts.extensions = extensions.rows.length;

  // Views and materialized views are not part of the application schema;
  // fail loudly instead of silently producing an incomplete backup.
  const views = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('v', 'm')`,
  );
  if ((views.rows[0]?.count ?? 0) > 0) {
    throw new PermanentBackupError(
      "unsupported_schema_object",
      "public schema contains views or materialized views, which the logical backup does not support.",
    );
  }

  // ENUM types.
  const enums = await connection.query<{ typname: string; labels: string[] }>(
    `select t.typname, array_agg(e.enumlabel::text order by e.enumsortorder) as labels
       from pg_type t
       join pg_namespace n on n.oid = t.typnamespace
       join pg_enum e on e.enumtypid = t.oid
      where n.nspname = 'public' and t.typtype = 'e'
      group by t.typname
      order by t.typname`,
  );
  for (const row of enums.rows) {
    state.preDataSql.push(
      `CREATE TYPE "public".${quoteIdent(row.typname)} AS ENUM (${row.labels.map(quoteLiteral).join(", ")});`,
    );
  }
  state.counts.enums = enums.rows.length;

  // Standalone sequences (none in the current schema, supported generically).
  const sequences = await connection.query<{
    relname: string;
    data_type: string;
    start_value: string;
    min_value: string;
    max_value: string;
    increment_by: string;
    cycle: boolean;
    cache_size: string;
    last_value: string | null;
  }>(
    `select c.relname, s.data_type, s.start_value::text, s.min_value::text, s.max_value::text,
            s.increment_by::text, s.cycle, s.cache_size::text, s.last_value::text
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_sequences s on s.schemaname = n.nspname and s.sequencename = c.relname
      where n.nspname = 'public' and c.relkind = 'S'
      order by c.relname`,
  );
  for (const seq of sequences.rows) {
    state.preDataSql.push(
      `CREATE SEQUENCE "public".${quoteIdent(seq.relname)} AS ${seq.data_type} ` +
        `INCREMENT BY ${seq.increment_by} MINVALUE ${seq.min_value} MAXVALUE ${seq.max_value} ` +
        `START WITH ${seq.start_value} CACHE ${seq.cache_size} ${seq.cycle ? "CYCLE" : "NO CYCLE"};`,
    );
    if (seq.last_value !== null) {
      state.postDataSql.push(
        `SELECT pg_catalog.setval(${quoteLiteral(`"public".${quoteIdent(seq.relname)}`)}::regclass, ${seq.last_value}, true);`,
      );
    }
  }
  state.counts.sequences = sequences.rows.length;

  // Tables and data.
  const tables = await connection.query<{ relname: string }>(
    `select c.relname
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relpersistence = 'p'
      order by c.relname`,
  );
  for (const table of tables.rows) {
    const columns = await connection.query<{
      attname: string;
      data_type: string;
      attnotnull: boolean;
      default_expr: string | null;
      identity: string;
      generated: string;
    }>(
      `select a.attname,
              format_type(a.atttypid, a.atttypmod) as data_type,
              a.attnotnull,
              pg_get_expr(d.adbin, d.adrelid) as default_expr,
              a.attidentity::text as identity,
              a.attgenerated::text as generated
         from pg_attribute a
         join pg_class c on c.oid = a.attrelid
         join pg_namespace n on n.oid = c.relnamespace
         left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where n.nspname = 'public' and c.relname = $1 and a.attnum > 0 and not a.attisdropped
        order by a.attnum`,
      [table.relname],
    );
    const columnDefinitions = columns.rows.map((column) => {
      let definition = `${quoteIdent(column.attname)} ${column.data_type}`;
      if (column.generated === "s") {
        definition += ` GENERATED ALWAYS AS (${column.default_expr}) STORED`;
      } else if (column.identity) {
        definition += ` GENERATED ${column.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
      } else if (column.default_expr !== null) {
        definition += ` DEFAULT ${column.default_expr}`;
      }
      if (column.attnotnull) {
        definition += " NOT NULL";
      }
      return definition;
    });
    state.preDataSql.push(
      `CREATE TABLE "public".${quoteIdent(table.relname)} (\n  ${columnDefinitions.join(",\n  ")}\n);`,
    );

    const insertColumns = columns.rows.filter((column) => column.generated !== "s");
    const columnList = insertColumns.map((column) => quoteIdent(column.attname)).join(", ");
    const overridingClause = insertColumns.some((column) => column.identity)
      ? " OVERRIDING SYSTEM VALUE"
      : "";
    const valueExpressions = insertColumns
      .map((column) => `quote_nullable(${quoteIdent(column.attname)})`)
      .join(", ");
    const rowsResult = await connection.query<{ stmt: string }>(
      `select format('INSERT INTO %I.%I (%s)%s VALUES (%s);', $1::text, $2::text, $3::text, $4::text, ` +
        `concat_ws(', ', ${valueExpressions})) as stmt ` +
        `from ONLY "public".${quoteIdent(table.relname)}`,
      ["public", table.relname, columnList, overridingClause],
    );
    for (const row of rowsResult.rows) {
      state.dataSql.push(row.stmt);
    }

    const checksumResult = await connection.query<{ cnt: string; checksum: string }>(
      tableChecksumSql(quoteIdent(table.relname)),
    );
    const checksumRow = checksumResult.rows[0];
    state.tables.push({
      name: table.relname,
      columnCount: columns.rows.length,
      rowCount: Number(checksumRow?.cnt ?? "0"),
      checksum: checksumRow?.checksum ?? "",
    });
  }
  state.counts.tables = tables.rows.length;

  // Functions (trigger functions and application functions, excluding
  // extension-owned functions such as citext operators).
  const functions = await connection.query<{ def: string }>(
    `select pg_get_functiondef(p.oid) as def
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.prokind in ('f', 'p')
        and not exists (
          select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e'
        )
      order by p.proname, p.oid`,
  );
  for (const row of functions.rows) {
    state.postDataSql.push(`${row.def.trimEnd()};`);
  }
  state.counts.functions = functions.rows.length;

  // Constraints: PK/UNIQUE/CHECK/EXCLUDE before FKs so referenced keys exist.
  const constraints = await connection.query<{ table_name: string; conname: string; def: string }>(
    `select c.relname as table_name, con.conname, pg_get_constraintdef(con.oid) as def
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and con.contype in ('p', 'u', 'c', 'f', 'x')
      order by case con.contype when 'p' then 1 when 'u' then 2 when 'c' then 3 when 'x' then 4 else 5 end,
               c.relname, con.conname`,
  );
  for (const row of constraints.rows) {
    state.postDataSql.push(
      `ALTER TABLE ONLY "public".${quoteIdent(row.table_name)} ADD CONSTRAINT ${quoteIdent(row.conname)} ${row.def};`,
    );
  }
  state.counts.constraints = constraints.rows.length;

  // Indexes not backing a constraint.
  const indexes = await connection.query<{ def: string }>(
    `select pg_get_indexdef(i.indexrelid) as def
       from pg_index i
       join pg_class ic on ic.oid = i.indexrelid
       join pg_class tc on tc.oid = i.indrelid
       join pg_namespace n on n.oid = tc.relnamespace
      where n.nspname = 'public' and tc.relkind = 'r'
        and not exists (select 1 from pg_constraint con where con.conindid = i.indexrelid)
        and not exists (select 1 from pg_depend d where d.objid = ic.oid and d.deptype = 'e')
      order by tc.relname, ic.relname`,
  );
  for (const row of indexes.rows) {
    state.postDataSql.push(`${row.def};`);
  }
  state.counts.indexes = indexes.rows.length;

  // User triggers (internal constraint triggers are recreated with constraints).
  const triggers = await connection.query<{ def: string }>(
    `select pg_get_triggerdef(t.oid) as def
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and not t.tgisinternal and c.relkind = 'r'
        and not exists (select 1 from pg_depend d where d.objid = t.oid and d.deptype = 'e')
      order by c.relname, t.tgname`,
  );
  for (const row of triggers.rows) {
    state.postDataSql.push(`${row.def};`);
  }
  state.counts.triggers = triggers.rows.length;

  // Sequence ownership (serial/identity columns).
  const ownedSequences = await connection.query<{ seq: string; tbl: string; col: string }>(
    `select seq.relname as seq, tbl.relname as tbl, a.attname as col
       from pg_depend d
       join pg_class seq on seq.oid = d.objid and seq.relkind = 'S'
       join pg_class tbl on tbl.oid = d.refobjid
       join pg_attribute a on a.attrelid = tbl.oid and a.attnum = d.refobjsubid
       join pg_namespace n on n.oid = seq.relnamespace
      where n.nspname = 'public' and d.deptype in ('a', 'i')`,
  );
  for (const row of ownedSequences.rows) {
    state.postDataSql.push(
      `ALTER SEQUENCE "public".${quoteIdent(row.seq)} OWNED BY "public".${quoteIdent(row.tbl)}.${quoteIdent(row.col)};`,
    );
  }

  return state;
}

/**
 * Produces a consistent logical dump of the `public` schema. All catalog and
 * data reads happen on one dedicated connection inside a single
 * REPEATABLE READ READ ONLY transaction, so every table is read from the same
 * snapshot even while the application keeps writing.
 */
export async function dumpDatabase(
  client: DbClient,
  options: { readonly now?: () => Date } = {},
): Promise<DbBackupDocument> {
  const now = options.now ?? (() => new Date());
  const connection = await client.pool.connect();
  let transactionOpen = false;
  try {
    await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transactionOpen = true;
    for (const setting of DUMP_LOCAL_SETTINGS) {
      await connection.query(setting);
    }
    const serverVersionResult = await connection.query<{ version: string }>(
      "select current_setting('server_version') as version",
    );
    const state = await dumpWithinSnapshot(connection);
    await connection.query("COMMIT");
    transactionOpen = false;
    return {
      format: DB_BACKUP_FORMAT,
      version: DB_BACKUP_VERSION,
      createdAt: now().toISOString(),
      serverVersion: serverVersionResult.rows[0]?.version ?? "unknown",
      counts: state.counts,
      tables: state.tables,
      preDataSql: state.preDataSql,
      dataSql: state.dataSql,
      postDataSql: state.postDataSql,
    };
  } catch (error) {
    if (transactionOpen) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        // Preserve the original error; the connection is released below.
      }
    }
    throw error;
  } finally {
    connection.release();
  }
}

export interface RestoreValidationResult {
  readonly tablesRestored: number;
  readonly rowsRestored: number;
  readonly schemaCounts: DbBackupSchemaCounts;
}

async function countRestoredSchemaObjects(connection: PgClient): Promise<DbBackupSchemaCounts> {
  const extensions = await connection.query<{ count: number }>(
    "select count(*)::int as count from pg_extension where extname <> 'plpgsql'",
  );
  const enums = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_type t join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = 'public' and t.typtype = 'e'`,
  );
  const tables = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and c.relpersistence = 'p'`,
  );
  const functions = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind in ('f', 'p')
        and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
  );
  const constraints = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and con.contype in ('p', 'u', 'c', 'f', 'x')`,
  );
  const indexes = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_index i
       join pg_class ic on ic.oid = i.indexrelid
       join pg_class tc on tc.oid = i.indrelid
       join pg_namespace n on n.oid = tc.relnamespace
      where n.nspname = 'public' and tc.relkind = 'r'
        and not exists (select 1 from pg_constraint con where con.conindid = i.indexrelid)
        and not exists (select 1 from pg_depend d where d.objid = ic.oid and d.deptype = 'e')`,
  );
  const triggers = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and not t.tgisinternal and c.relkind = 'r'
        and not exists (select 1 from pg_depend d where d.objid = t.oid and d.deptype = 'e')`,
  );
  const sequences = await connection.query<{ count: number }>(
    `select count(*)::int as count
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'S'`,
  );
  return {
    extensions: extensions.rows[0]?.count ?? 0,
    enums: enums.rows[0]?.count ?? 0,
    tables: tables.rows[0]?.count ?? 0,
    functions: functions.rows[0]?.count ?? 0,
    constraints: constraints.rows[0]?.count ?? 0,
    indexes: indexes.rows[0]?.count ?? 0,
    triggers: triggers.rows[0]?.count ?? 0,
    sequences: sequences.rows[0]?.count ?? 0,
  };
}

async function restoreIntoDatabase(
  maintenanceUrl: string,
  tempDatabaseName: string,
  document: DbBackupDocument,
): Promise<RestoreValidationResult> {
  const targetUrl = new URL(maintenanceUrl);
  targetUrl.pathname = `/${tempDatabaseName}`;
  const target = new PgClient({
    connectionString: targetUrl.toString(),
    connectionTimeoutMillis: 10_000,
  });
  await target.connect();
  let transactionOpen = false;
  try {
    for (const setting of SESSION_SETTINGS) {
      await target.query(setting);
    }
    await target.query("BEGIN");
    transactionOpen = true;
    if (document.preDataSql.length > 0) {
      await target.query(document.preDataSql.join("\n"));
    }
    if (document.dataSql.length > 0) {
      await target.query(document.dataSql.join("\n"));
    }
    if (document.postDataSql.length > 0) {
      await target.query(document.postDataSql.join("\n"));
    }
    await target.query("COMMIT");
    transactionOpen = false;

    const restoredTables = await target.query<{ relname: string }>(
      `select c.relname
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relpersistence = 'p'
        order by c.relname`,
    );
    const restoredNames = restoredTables.rows.map((row) => row.relname);
    if (restoredNames.length !== document.tables.length) {
      throw new PermanentBackupError(
        "restore_validation_failed",
        `Restored table count ${restoredNames.length} does not match the backup (${document.tables.length}).`,
      );
    }
    for (let index = 0; index < document.tables.length; index += 1) {
      const expected = document.tables[index]!;
      if (restoredNames[index] !== expected.name) {
        throw new PermanentBackupError(
          "restore_validation_failed",
          `Restored table list does not match the backup at position ${index}.`,
        );
      }
    }

    let rowsRestored = 0;
    for (const expected of document.tables) {
      const checksumResult = await target.query<{ cnt: string; checksum: string }>(
        tableChecksumSql(quoteIdent(expected.name)),
      );
      const actual = checksumResult.rows[0];
      const actualCount = Number(actual?.cnt ?? "0");
      if (actualCount !== expected.rowCount || (actual?.checksum ?? "") !== expected.checksum) {
        throw new PermanentBackupError(
          "restore_validation_failed",
          `Restored data does not match the backup for table "${expected.name}" (rows ${actualCount}/${expected.rowCount}).`,
        );
      }
      rowsRestored += actualCount;
    }

    const schemaCounts = await countRestoredSchemaObjects(target);
    for (const key of Object.keys(document.counts) as (keyof DbBackupSchemaCounts)[]) {
      if (schemaCounts[key] !== document.counts[key]) {
        throw new PermanentBackupError(
          "restore_validation_failed",
          `Restored schema object count mismatch for "${key}" (${schemaCounts[key]}/${document.counts[key]}).`,
        );
      }
    }

    return {
      tablesRestored: restoredNames.length,
      rowsRestored,
      schemaCounts,
    };
  } catch (error) {
    if (transactionOpen) {
      try {
        await target.query("ROLLBACK");
      } catch {
        // Preserve the original error; the client is closed below.
      }
    }
    throw error;
  } finally {
    try {
      await target.end();
    } catch {
      // Closing errors must not mask the restore result.
    }
  }
}

export interface RestoreDatabaseOptions {
  readonly databaseUrl: string;
  readonly maintenanceUrl?: string | null;
}

/**
 * Restores a DB backup into a brand-new temporary database on the same
 * PostgreSQL server and verifies the result:
 *
 * 1. CREATE DATABASE "stalcraft_restore_<12 hex>" TEMPLATE template0 — never
 *    touches the source database and cannot overwrite an existing database;
 * 2. applies pre-data DDL, data and post-data DDL in one transaction;
 * 3. compares every table's row count and row-set checksum with the backup
 *    and compares all schema object counts;
 * 4. always drops the temporary database (WITH FORCE) in cleanup, including
 *    on failure.
 */
export async function restoreDatabaseBackup(
  options: RestoreDatabaseOptions,
  document: DbBackupDocument,
): Promise<RestoreValidationResult> {
  const sourceDatabaseName = getDatabaseNameFromUrl(options.databaseUrl);
  const maintenanceUrl = deriveMaintenanceUrl(options.databaseUrl, options.maintenanceUrl ?? null);
  const tempDatabaseName = `${RESTORE_DATABASE_PREFIX}${randomBytes(6).toString("hex")}`;
  assertRestoreTargetAllowed(tempDatabaseName, sourceDatabaseName);

  const maintenance = new PgClient({
    connectionString: maintenanceUrl,
    connectionTimeoutMillis: 10_000,
  });
  await maintenance.connect();
  let created = false;
  let restoreError: unknown = null;
  let validation: RestoreValidationResult | null = null;
  try {
    await maintenance.query(`CREATE DATABASE ${quoteIdent(tempDatabaseName)} TEMPLATE template0`);
    created = true;
    validation = await restoreIntoDatabase(maintenanceUrl, tempDatabaseName, document);
  } catch (error) {
    restoreError = error;
  }

  let cleanupError: unknown = null;
  if (created) {
    try {
      await maintenance.query(
        `DROP DATABASE IF EXISTS ${quoteIdent(tempDatabaseName)} WITH (FORCE)`,
      );
    } catch (error) {
      cleanupError = error;
    }
  }
  try {
    await maintenance.end();
  } catch {
    // Closing errors do not change the restore outcome.
  }

  if (restoreError) {
    if (cleanupError) {
      throw new Error(
        `Restore failed: ${sanitizeErrorMessage(restoreError)}; cleanup of the temporary restore database also failed: ${sanitizeErrorMessage(cleanupError)}`,
      );
    }
    throw restoreError;
  }
  if (cleanupError) {
    throw new Error(
      `Restore verified but dropping the temporary restore database failed: ${sanitizeErrorMessage(cleanupError)}`,
    );
  }
  if (!validation) {
    throw new Error("Restore did not produce a validation result.");
  }
  return validation;
}
