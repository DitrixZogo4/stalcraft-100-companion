import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sourceTypeEnum, changeEventSeverityEnum, changeEventStatusEnum } from "./enums.ts";

export const citext = customType<{ data: string }>({
  dataType() {
    return "citext";
  },
});

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull();

export const accounts = pgTable("accounts", {
  id: id(),
  email: citext("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name").notNull(),
  regionCode: text("region_code"),
  isActive: boolean("is_active").notNull().default(true),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
  },
  (t) => [
    index("sessions_account_id_idx").on(t.accountId),
    index("sessions_expires_at_idx").on(t.expiresAt),
  ],
);

export const appSettings = pgTable("app_settings", {
  id: id(),
  key: text("key").notNull().unique(),
  value: jsonb("value").notNull(),
  updatedAt: updatedAt(),
});

export const sources = pgTable("sources", {
  id: id(),
  code: text("code").notNull().unique(),
  title: text("title").notNull(),
  url: text("url").notNull(),
  sourceType: sourceTypeEnum("source_type").notNull(),
  tier: smallint("tier").notNull(),
  licenseNote: text("license_note"),
  fetchConfig: jsonb("fetch_config").notNull().default({}),
  isActive: boolean("is_active").notNull().default(true),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sourceSnapshots = pgTable(
  "source_snapshots",
  {
    id: id(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
    url: text("url").notNull(),
    httpStatus: integer("http_status").notNull(),
    contentHash: text("content_hash").notNull(),
    rawObjectKey: text("raw_object_key").notNull(),
    normalizedText: text("normalized_text"),
    diffFromPrevious: jsonb("diff_from_previous"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("source_snapshots_id_source_key").on(t.id, t.sourceId),
    unique("source_snapshots_idempotency_key_unique").on(t.idempotencyKey),
    index("source_snapshots_source_fetched_idx").on(t.sourceId, t.fetchedAt.desc()),
    index("source_snapshots_content_hash_idx").on(t.contentHash),
  ],
);

export const gameVersions = pgTable(
  "game_versions",
  {
    id: id(),
    label: text("label").notNull().unique(),
    releasedAt: date("released_at"),
    sourceId: uuid("source_id").references(() => sources.id, { onDelete: "set null" }),
    notes: text("notes"),
    isCurrent: boolean("is_current").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("game_versions_current_uq")
      .on(t.isCurrent)
      .where(sql`${t.isCurrent} = true`),
  ],
);

export const changeEvents = pgTable(
  "change_events",
  {
    id: id(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "restrict" }),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict" }),
    previousSnapshotId: uuid("previous_snapshot_id").references(() => sourceSnapshots.id, {
      onDelete: "restrict",
    }),
    severity: changeEventSeverityEnum("severity").notNull(),
    summary: text("summary").notNull(),
    diff: jsonb("diff").notNull().default({}),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull(),
    status: changeEventStatusEnum("status").notNull().default("new"),
  },
  (t) => [
    uniqueIndex("change_events_snapshot_id_uq").on(t.snapshotId),
    index("change_events_source_detected_idx").on(t.sourceId, t.detectedAt.desc()),
    index("change_events_status_idx").on(t.status),
  ],
);
