import { sql } from "drizzle-orm";
import { bigint, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { backupRunStatusEnum, backupTypeEnum } from "./enums.ts";
import { jobRuns } from "./jobs.ts";

/**
 * Journal of backup, restore-verification and export runs (T-802, ADR-0011).
 *
 * One row is written per backup operation: `running` when it starts, then
 * `ok` or `error` with `finished_at` and a safe diagnostic `note` (never
 * credentials or connection strings). `object_key`, `size_bytes` and
 * `checksum` (SHA-256 of the stored object) identify the backup artifact in
 * S3-compatible storage; `verify_restore` rows reference the backup artifact
 * that was actually restored into an isolated temporary database.
 */
export const backupRuns = pgTable(
  "backup_runs",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    backupType: backupTypeEnum("backup_type").notNull(),
    jobRunId: uuid("job_run_id").references(() => jobRuns.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: backupRunStatusEnum("status").notNull().default("running"),
    objectKey: text("object_key"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    checksum: text("checksum"),
    note: text("note"),
  },
  (t) => [
    index("backup_runs_type_started_at_idx").on(t.backupType, t.startedAt.desc()),
    index("backup_runs_status_idx").on(t.status),
  ],
);
