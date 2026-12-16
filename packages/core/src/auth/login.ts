import type { DbClient } from "@stalcraft/db/client";
import {
  LOGIN_MAX_FAILURES_PER_EMAIL,
  LOGIN_MAX_FAILURES_PER_IP,
  LOGIN_RATE_LIMIT_WINDOW_SECONDS,
  SESSION_TTL_SECONDS,
} from "@stalcraft/shared";
import { logAuthEvent } from "./logging.ts";
import { verifyDummyPassword, verifyPassword } from "./password.ts";
import { generateSessionToken, hashSessionToken } from "./sessions.ts";
import { loginInputSchema } from "./validation.ts";

export interface LoginInput {
  email: string;
  password: string;
  ip?: string | null;
  userAgent?: string | null;
  now?: Date;
}

export type LoginResult =
  | {
      status: "ok";
      token: string;
      expiresAt: Date;
      sessionId: string;
      account: { id: string; email: string; displayName: string };
    }
  | { status: "invalid_credentials" }
  | { status: "rate_limited"; retryAfterSeconds: number };

const RETENTION_MS = 24 * 60 * 60 * 1000;

function computeRetryAfterSeconds(oldest: Date | null, now: Date): number {
  if (!oldest) {
    return LOGIN_RATE_LIMIT_WINDOW_SECONDS;
  }
  const remainingMs = oldest.getTime() + LOGIN_RATE_LIMIT_WINDOW_SECONDS * 1000 - now.getTime();
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

interface AttemptStatsRow {
  count: number;
  oldest: Date | null;
}

interface AccountRow {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  is_active: boolean;
}

/**
 * Authenticates email + password with PostgreSQL-backed brute-force
 * protection and creates a server-side session on success.
 *
 * - Generic `invalid_credentials` result for both unknown email and wrong
 *   password; a dummy Argon2id verification equalizes timing for unknown emails.
 * - Failed attempts are stored in `auth_login_attempts`; per-email and per-IP
 *   limits are checked inside the same transaction under advisory locks.
 * - On success the previous failed attempts for the email are cleared.
 */
export async function authenticateWithPassword(
  client: DbClient,
  input: LoginInput,
): Promise<LoginResult> {
  const parsed = loginInputSchema.parse({ email: input.email, password: input.password });
  const email = parsed.email;
  const password = parsed.password;
  const now = input.now ?? new Date();
  const windowStart = new Date(now.getTime() - LOGIN_RATE_LIMIT_WINDOW_SECONDS * 1000);
  const ip = input.ip?.trim() ? input.ip.trim().slice(0, 128) : null;
  const userAgent = input.userAgent?.trim() ? input.userAgent.trim().slice(0, 512) : null;

  const lockKeys = [`login:email:${email}`, ...(ip ? [`login:ip:${ip}`] : [])].sort();

  const connection = await client.pool.connect();
  try {
    await connection.query("begin");
    try {
      for (const key of lockKeys) {
        await connection.query("select pg_advisory_xact_lock(hashtext($1))", [key]);
      }

      const emailAttempts = await connection.query<AttemptStatsRow>(
        `select count(*)::int as count, min(attempted_at) as oldest
           from auth_login_attempts
          where email = $1 and attempted_at >= $2`,
        [email, windowStart],
      );
      if ((emailAttempts.rows[0]?.count ?? 0) >= LOGIN_MAX_FAILURES_PER_EMAIL) {
        await connection.query("rollback");
        logAuthEvent("auth_login_rate_limited", { reason: "email_limit" });
        return {
          status: "rate_limited",
          retryAfterSeconds: computeRetryAfterSeconds(emailAttempts.rows[0]?.oldest ?? null, now),
        };
      }

      if (ip) {
        const ipAttempts = await connection.query<AttemptStatsRow>(
          `select count(*)::int as count, min(attempted_at) as oldest
             from auth_login_attempts
            where ip = $1 and attempted_at >= $2`,
          [ip, windowStart],
        );
        if ((ipAttempts.rows[0]?.count ?? 0) >= LOGIN_MAX_FAILURES_PER_IP) {
          await connection.query("rollback");
          logAuthEvent("auth_login_rate_limited", { reason: "ip_limit" });
          return {
            status: "rate_limited",
            retryAfterSeconds: computeRetryAfterSeconds(ipAttempts.rows[0]?.oldest ?? null, now),
          };
        }
      }

      const accountResult = await connection.query<AccountRow>(
        `select id, email::text as email, password_hash, display_name, is_active
           from accounts
          where email = $1`,
        [email],
      );
      const account = accountResult.rows[0];
      let passwordOk = false;
      if (!account || !account.is_active) {
        await verifyDummyPassword(password);
      } else {
        passwordOk = await verifyPassword(account.password_hash, password);
      }

      if (!account || !account.is_active || !passwordOk) {
        await connection.query(
          "insert into auth_login_attempts (email, ip, attempted_at) values ($1, $2, $3)",
          [email, ip, now],
        );
        await connection.query("delete from auth_login_attempts where attempted_at < $1", [
          new Date(now.getTime() - RETENTION_MS),
        ]);
        await connection.query("commit");
        logAuthEvent("auth_login_failed", { reason: "invalid_credentials" });
        return { status: "invalid_credentials" };
      }

      const token = generateSessionToken();
      const tokenHash = hashSessionToken(token);
      const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
      const sessionResult = await connection.query<{ id: string }>(
        `insert into sessions (account_id, token_hash, expires_at, ip, user_agent, created_at)
         values ($1, $2, $3, $4, $5, $6)
         returning id`,
        [account.id, tokenHash, expiresAt, ip, userAgent, now],
      );
      await connection.query(
        "update accounts set last_login_at = $1, updated_at = $1 where id = $2",
        [now, account.id],
      );
      await connection.query("delete from auth_login_attempts where email = $1", [email]);
      await connection.query("commit");

      const sessionRow = sessionResult.rows[0];
      if (!sessionRow) {
        throw new Error("Session insert returned no row.");
      }
      logAuthEvent("auth_login_success", { accountId: account.id });
      return {
        status: "ok",
        token,
        expiresAt,
        sessionId: sessionRow.id,
        account: { id: account.id, email: account.email, displayName: account.display_name },
      };
    } catch (error) {
      try {
        await connection.query("rollback");
      } catch {
        // Preserve the original error.
      }
      logAuthEvent("auth_internal_error", { reason: "login_transaction_failed" });
      throw error;
    }
  } finally {
    connection.release();
  }
}
