import type { DbClient } from "@stalcraft/db/client";
import { logAuthEvent } from "./logging.ts";
import { hashPassword } from "./password.ts";
import { bootstrapOwnerInputSchema } from "./validation.ts";

export class OwnerAlreadyExistsError extends Error {
  constructor() {
    super("Owner account already exists; bootstrap is closed.");
    this.name = "OwnerAlreadyExistsError";
  }
}

export interface BootstrapOwnerResult {
  accountId: string;
  email: string;
  displayName: string;
}

export async function hasOwnerAccount(client: DbClient): Promise<boolean> {
  const result = await client.pool.query<{ count: number }>(
    "select count(*)::int as count from accounts",
  );
  return (result.rows[0]?.count ?? 0) > 0;
}

/**
 * One-time local owner bootstrap. There is no HTTP endpoint for this: it is
 * only callable from the CLI/scripts with database access. A transaction-level
 * advisory lock plus a `count(*) = 0` check guarantees that a second owner can
 * never be created, even under concurrent invocations.
 */
export async function bootstrapOwner(
  client: DbClient,
  input: { email: string; password: string; displayName?: string },
): Promise<BootstrapOwnerResult> {
  const parsed = bootstrapOwnerInputSchema.parse(input);
  const displayName = parsed.displayName ?? "Владелец";

  const connection = await client.pool.connect();
  try {
    await connection.query("begin");
    try {
      await connection.query("select pg_advisory_xact_lock(hashtext('stalcraft_owner_bootstrap'))");
      const existing = await connection.query<{ count: number }>(
        "select count(*)::int as count from accounts",
      );
      if ((existing.rows[0]?.count ?? 0) > 0) {
        throw new OwnerAlreadyExistsError();
      }

      const passwordHash = await hashPassword(parsed.password);
      const inserted = await connection.query<{ id: string; email: string; display_name: string }>(
        `insert into accounts (email, password_hash, display_name, created_at, updated_at)
         values ($1, $2, $3, now(), now())
         returning id, email::text as email, display_name`,
        [parsed.email, passwordHash, displayName],
      );
      const row = inserted.rows[0];
      if (!row) {
        throw new Error("Account insert returned no row.");
      }
      await connection.query("commit");
      logAuthEvent("auth_bootstrap_completed", { accountId: row.id });
      return { accountId: row.id, email: row.email, displayName: row.display_name };
    } catch (error) {
      try {
        await connection.query("rollback");
      } catch {
        // Preserve the original error.
      }
      if (error instanceof OwnerAlreadyExistsError) {
        logAuthEvent("auth_bootstrap_failed", { reason: "owner_already_exists" });
      }
      throw error;
    }
  } finally {
    connection.release();
  }
}
