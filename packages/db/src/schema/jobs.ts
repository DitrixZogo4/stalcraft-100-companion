import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { sources } from "./core.ts";
import { jobRunStatusEnum, jobTypeEnum } from "./enums.ts";

/**
 * Monitoring schedule for a source (T-108). The scheduler and source adapters
 * are implemented later (T-701); the table exists so job_runs can reference a
 * monitor job and the data model stays consistent.
 */
export const monitorJobs = pgTable(
  "monitor_jobs",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    scheduleCron: text("schedule_cron").notNull(),
    isEnabled: boolean("is_enabled").notNull().default(true),
    config: jsonb("config").notNull().default({}),
    lastRunId: uuid("last_run_id").references((): AnyPgColumn => jobRuns.id, {
      onDelete: "set null",
    }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [unique("monitor_jobs_source_id_schedule_cron_unique").on(t.sourceId, t.scheduleCron)],
);

/**
 * Unified background job run journal (T-108, ADR-0020). One row is created per
 * queue delivery attempt; retries of the same pg-boss job keep the same
 * `queue_job_id` and add new rows so attempt history is preserved.
 */
export const jobRuns = pgTable(
  "job_runs",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    jobType: jobTypeEnum("job_type").notNull(),
    monitorJobId: uuid("monitor_job_id").references(() => monitorJobs.id, {
      onDelete: "set null",
    }),
    queueJobId: text("queue_job_id"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: jobRunStatusEnum("status").notNull().default("running"),
    stats: jsonb("stats").$type<Record<string, unknown>>().notNull().default({}),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("job_runs_job_type_started_at_idx").on(t.jobType, t.startedAt.desc()),
    index("job_runs_monitor_job_id_started_at_idx").on(t.monitorJobId, t.startedAt.desc()),
    index("job_runs_status_idx").on(t.status),
    index("job_runs_started_at_id_idx").on(t.startedAt.desc(), t.id.desc()),
  ],
);
