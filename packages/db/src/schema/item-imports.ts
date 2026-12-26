import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts, sources } from "./core.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);

/**
 * Durable owner-requested source import preview. The row is created before
 * the pg-boss job is enqueued and is updated by the worker. A successful
 * preview is immutable input for a later explicit Apply operation; it does
 * not itself create item revisions or claims.
 */
export const itemImportRuns = pgTable(
  "item_import_runs",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    queueJobId: text("queue_job_id"),
    status: text("status").notNull().default("queued"),
    preview: jsonb("preview").$type<Record<string, unknown> | null>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("item_import_runs_queue_job_id_uq").on(t.queueJobId),
    index("item_import_runs_account_created_idx").on(t.accountId, t.createdAt.desc()),
    index("item_import_runs_status_created_idx").on(t.status, t.createdAt.desc()),
    check(
      "item_import_runs_status_chk",
      sql`${t.status} in ('queued', 'running', 'succeeded', 'failed')`,
    ),
    check("item_import_runs_attempts_chk", sql`${t.attempts} >= 0`),
    check(
      "item_import_runs_success_result_chk",
      sql`${t.status} <> 'succeeded' or (${t.preview} is not null and ${t.completedAt} is not null and ${t.errorCode} is null and ${t.errorMessage} is null)`,
    ),
    check(
      "item_import_runs_failure_result_chk",
      sql`${t.status} <> 'failed' or (${t.preview} is null and ${t.completedAt} is not null and ${t.errorCode} is not null and ${t.errorMessage} is not null)`,
    ),
    check(
      "item_import_runs_pending_result_chk",
      sql`${t.status} not in ('queued', 'running') or (${t.preview} is null and ${t.completedAt} is null and ${t.errorCode} is null and ${t.errorMessage} is null)`,
    ),
  ],
);
