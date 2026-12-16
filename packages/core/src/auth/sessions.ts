import { createHash, randomBytes } from "node:crypto";
import type { DbClient } from "@stalcraft/db/client";
import { SESSION_TTL_SECONDS } from "@stalcraft/shared";

export interface AuthenticatedAccount {
  id: string;
  email: string;
  displayName: string;
}

export interface SessionInfo {
  sessionId: string;
  expiresAt: Date;
  account: AuthenticatedAccount;
}

export interface CreatedSession {
  sessionId: string;
  token: string;
  expiresAt: Date;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Cryptographically strong opaque session token (256 bits, base64url). */
export function generateSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface CreateSessionInput {
  accountId: string;
  ip?: string | null;
  userAgent?: string | null;
  ttlSeconds?: number;
  now?: Date;
}

export async function createSession(
  client: DbClient,
  input: CreateSessionInput,
): Promise<CreatedSession> {
  const now = input.now ?? new Date();
  const ttlSeconds = input.ttlSeconds ?? SESSION_TTL_SECONDS;
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);

  const result = await client.pool.query<{ id: string }>(
    `insert into sessions (account_id, token_hash, expires_at, ip, user_agent, created_at)
     values ($1, $2, $3, $4, $5, $6)
     returning id`,
    [input.accountId, tokenHash, expiresAt, input.ip ?? null, input.userAgent ?? null, now],
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error("Session insert returned no row.");
  }
  return { sessionId: row.id, token, expiresAt };
}

interface SessionRow {
  session_id: string;
  account_id: string;
  expires_at: Date;
  email: string;
  display_name: string;
  is_active: boolean;
}

/**
 * Validates a raw session token against the database. Only the SHA-256 hash
 * of the token is stored in `sessions.token_hash`. Expired sessions are
 * rejected and removed; revoked sessions (deleted rows) are simply not found.
 */
export async function validateSession(
  client: DbClient,
  token: string | null | undefined,
  options: { now?: Date } = {},
): Promise<SessionInfo | null> {
  if (!token || token.length > 512) {
    return null;
  }
  const now = options.now ?? new Date();
  const tokenHash = hashSessionToken(token);
  const result = await client.pool.query<SessionRow>(
    `select s.id as session_id,
            s.account_id,
            s.expires_at,
            a.email::text as email,
            a.display_name,
            a.is_active
       from sessions s
       join accounts a on a.id = s.account_id
      where s.token_hash = $1`,
    [tokenHash],
  );
  const row = result.rows[0];
  if (!row || !row.is_active) {
    return null;
  }
  const expiresAt = new Date(row.expires_at);
  if (expiresAt.getTime() <= now.getTime()) {
    await client.pool.query("delete from sessions where id = $1", [row.session_id]);
    return null;
  }
  return {
    sessionId: row.session_id,
    expiresAt,
    account: {
      id: row.account_id,
      email: row.email,
      displayName: row.display_name,
    },
  };
}

export async function revokeSessionByToken(
  client: DbClient,
  token: string | null | undefined,
): Promise<boolean> {
  if (!token || token.length > 512) {
    return false;
  }
  const result = await client.pool.query(
    "delete from sessions where token_hash = $1 returning id",
    [hashSessionToken(token)],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function revokeSessionById(client: DbClient, sessionId: string): Promise<boolean> {
  const result = await client.pool.query("delete from sessions where id = $1 returning id", [
    sessionId,
  ]);
  return (result.rowCount ?? 0) > 0;
}
