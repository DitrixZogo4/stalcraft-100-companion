import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { citext } from "./core.ts";

/**
 * Failed password-login attempts used for PostgreSQL-backed brute-force
 * protection (T-103, ADR-0034). Operational/security data only — not game data.
 */
export const authLoginAttempts = pgTable(
  "auth_login_attempts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    email: citext("email").notNull(),
    ip: text("ip"),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("auth_login_attempts_email_attempted_idx").on(t.email, t.attemptedAt.desc()),
    index("auth_login_attempts_ip_attempted_idx").on(t.ip, t.attemptedAt.desc()),
  ],
);
