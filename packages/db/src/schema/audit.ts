import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { accounts } from "./core.ts";

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);

/**
 * T-203: append-only audit trail for administrative actions (DATA_MODEL.md
 * `audit_log`). Rows are only inserted; UPDATE/DELETE are blocked by the
 * `audit_log_append_only_trg` trigger from migration `0020_audit_log`.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    actorAccountId: uuid("actor_account_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id"),
    before: jsonb("before"),
    after: jsonb("after"),
    requestId: text("request_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("audit_log_entity_created_idx").on(t.entityType, t.entityId, t.createdAt.desc())],
);
