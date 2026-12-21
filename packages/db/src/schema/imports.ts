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
import { accounts } from "./core.ts";
import { claims } from "./claims.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);

/**
 * T-204 review fix: server-side idempotency record for one claims import
 * Apply intent (migration `0021_claim_import_operations`).
 *
 * One row per `(account_id, idempotency_key)` pair. `request_digest` binds the
 * key to the exact format and file content: a retry with the same key and the
 * same digest never creates claims again (the stored `report` is returned for
 * `completed` / `aborted` operations, and an `in_progress` operation is
 * resumed without re-creating already recorded rows); a request with the same
 * key but a different digest is rejected as a conflict.
 */
export const claimImportOperations = pgTable(
  "claim_import_operations",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    idempotencyKey: uuid("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    format: text("format").notNull(),
    status: text("status").notNull().default("in_progress"),
    report: jsonb("report"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("claim_import_operations_account_key_uq").on(t.accountId, t.idempotencyKey),
    index("claim_import_operations_account_created_idx").on(t.accountId, t.createdAt.desc()),
    check(
      "claim_import_operations_status_chk",
      sql`${t.status} in ('in_progress', 'completed', 'aborted')`,
    ),
    check("claim_import_operations_format_chk", sql`${t.format} in ('json', 'yaml')`),
    check("claim_import_operations_digest_chk", sql`length(${t.requestDigest}) = 64`),
    check(
      "claim_import_operations_report_chk",
      sql`(${t.status} = 'in_progress' and ${t.report} is null) or (${t.status} <> 'in_progress' and ${t.report} is not null)`,
    ),
  ],
);

/**
 * Per-row journal of one import operation. A `success` row is inserted in the
 * same transaction as its claim (`claims` + `claim_sources` + this row commit
 * or roll back together), so a retry or a resumed `in_progress` operation
 * never creates a duplicate claim for a row that is already recorded.
 */
export const claimImportOperationRows = pgTable(
  "claim_import_operation_rows",
  {
    id: id(),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => claimImportOperations.id, { onDelete: "cascade" }),
    rowNumber: integer("row_number").notNull(),
    claimKey: text("claim_key"),
    status: text("status").notNull(),
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "set null" }),
    issues: jsonb("issues")
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("claim_import_operation_rows_operation_row_uq").on(t.operationId, t.rowNumber),
    index("claim_import_operation_rows_claim_idx").on(t.claimId),
    check("claim_import_operation_rows_row_number_chk", sql`${t.rowNumber} >= 1`),
    check(
      "claim_import_operation_rows_status_chk",
      sql`${t.status} in ('success', 'failed', 'not_processed')`,
    ),
    check(
      "claim_import_operation_rows_success_claim_chk",
      sql`${t.status} <> 'success' or ${t.claimId} is not null`,
    ),
  ],
);
