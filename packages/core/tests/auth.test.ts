import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import {
  ARGON2_OPTIONS,
  OwnerAlreadyExistsError,
  authenticateWithPassword,
  bootstrapOwner,
  createCsrfToken,
  createSession,
  getAuthSecret,
  hashPassword,
  hashSessionToken,
  logAuthEvent,
  revokeSessionByToken,
  validateSession,
  verifyCsrfToken,
  verifyPassword,
} from "../src/index.ts";
import { createTestClient, resetTestDatabase } from "./helpers.ts";

const OWNER_EMAIL = "owner@example.invalid";
const OWNER_PASSWORD = "Correct-Horse-Battery-Staple-1";
const OWNER_DISPLAY_NAME = "Владелец Тест";
const TEST_AUTH_SECRET = "test-auth-secret-0123456789-abcdefghijklmnopqrstuvwxyz";

let client: DbClient;
let ownerId: string;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function clearAttempts(): Promise<void> {
  await client.pool.query("delete from auth_login_attempts");
}

async function countSessions(): Promise<number> {
  const result = await client.pool.query<{ count: number }>(
    "select count(*)::int as count from sessions",
  );
  return result.rows[0]?.count ?? 0;
}

function captureConsole() {
  const entries: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    entries.push(args.map(String).join(" "));
  });
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    entries.push(args.map(String).join(" "));
  });
  return {
    entries,
    restore: () => {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  };
}

describe("owner authentication (T-103) on real PostgreSQL 18", () => {
  beforeAll(async () => {
    client = await createTestClient();
    await resetTestDatabase(client);
    await applyMigrations(client);
  });

  afterAll(async () => {
    await closeDbClient(client);
  });

  describe("one-time owner bootstrap", () => {
    it("creates exactly one owner even under concurrent bootstrap attempts", async () => {
      const captured = captureConsole();
      try {
        const results = await Promise.allSettled([
          bootstrapOwner(client, {
            email: OWNER_EMAIL,
            password: OWNER_PASSWORD,
            displayName: OWNER_DISPLAY_NAME,
          }),
          bootstrapOwner(client, {
            email: OWNER_EMAIL,
            password: OWNER_PASSWORD,
            displayName: OWNER_DISPLAY_NAME,
          }),
        ]);
        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]!.status === "rejected" && rejected[0]!.reason).toBeInstanceOf(
          OwnerAlreadyExistsError,
        );
        if (fulfilled[0]?.status !== "fulfilled") {
          throw new Error("Expected one bootstrap to succeed.");
        }
        ownerId = fulfilled[0].value.accountId;
        expect(fulfilled[0].value.email).toBe(OWNER_EMAIL);
      } finally {
        captured.restore();
      }

      const accounts = await client.pool.query<{
        id: string;
        email: string;
        password_hash: string;
        display_name: string;
      }>("select id, email::text as email, password_hash, display_name from accounts");
      expect(accounts.rows).toHaveLength(1);
      const account = accounts.rows[0]!;
      expect(account.id).toBe(ownerId);
      expect(account.email).toBe(OWNER_EMAIL);
      expect(account.display_name).toBe(OWNER_DISPLAY_NAME);
      expect(account.password_hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
      expect(account.password_hash).not.toContain(OWNER_PASSWORD);
      expect(await verifyPassword(account.password_hash, OWNER_PASSWORD)).toBe(true);
      expect(await verifyPassword(account.password_hash, "Wrong-Password-12345")).toBe(false);
    });

    it("refuses to create a second owner and the CLI bootstrap is closed", async () => {
      const captured = captureConsole();
      try {
        await expect(
          bootstrapOwner(client, {
            email: "second-owner@example.invalid",
            password: "Another-Very-Long-Password-2",
          }),
        ).rejects.toBeInstanceOf(OwnerAlreadyExistsError);
      } finally {
        captured.restore();
      }

      const count = await client.pool.query<{ count: number }>(
        "select count(*)::int as count from accounts",
      );
      expect(count.rows[0]?.count).toBe(1);

      // CLI invocation against the same test DB must fail closed, print no
      // password and keep the accounts table at one row.
      const coreDir = fileURLToPath(new URL("..", import.meta.url));
      const tsxCli = join(coreDir, "node_modules", "tsx", "dist", "cli.mjs");
      const script = join(coreDir, "src", "scripts", "bootstrap-owner.ts");
      let cliOutput = "";
      let exitCode = 0;
      try {
        execFileSync(
          process.execPath,
          [tsxCli, script],
          {
            cwd: coreDir,
            env: {
              ...process.env,
              DATABASE_URL: process.env.TEST_DATABASE_URL,
              OWNER_EMAIL: "cli-second@example.invalid",
              OWNER_PASSWORD: "Cli-Second-Owner-Password-3",
            },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (error) {
        const failure = error as { status?: number; stdout?: string; stderr?: string };
        exitCode = failure.status ?? 1;
        cliOutput = `${failure.stdout ?? ""}${failure.stderr ?? ""}`;
      }
      expect(exitCode).toBe(1);
      expect(cliOutput).toContain("OWNER_ALREADY_EXISTS");
      expect(cliOutput).not.toContain("Cli-Second-Owner-Password-3");
      const after = await client.pool.query<{ count: number }>(
        "select count(*)::int as count from accounts",
      );
      expect(after.rows[0]?.count).toBe(1);
    });
  });

  describe("password hashing (Argon2id)", () => {
    it("produces salted Argon2id hashes with the configured parameters", async () => {
      const first = await hashPassword("same-password-value-123");
      const second = await hashPassword("same-password-value-123");
      expect(first).not.toBe(second);
      expect(ARGON2_OPTIONS).toMatchObject({
        memoryCost: 19456,
        timeCost: 2,
        parallelism: 1,
        outputLen: 32,
      });
      for (const hash of [first, second]) {
        expect(hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
      }
      expect(await verifyPassword(first, "same-password-value-123")).toBe(true);
      expect(await verifyPassword(second, "same-password-value-123")).toBe(true);
      expect(await verifyPassword(first, "different-password-123")).toBe(false);
      expect(await verifyPassword("not-a-valid-hash", "same-password-value-123")).toBe(false);
    });
  });

  describe("login and brute-force protection", () => {
    it("logs in with the correct password and stores only the session token hash", async () => {
      await clearAttempts();
      const captured = captureConsole();
      try {
        const result = await authenticateWithPassword(client, {
          email: OWNER_EMAIL,
          password: OWNER_PASSWORD,
          ip: "203.0.113.10",
          userAgent: "vitest-agent",
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected ok");
        expect(result.account).toEqual({
          id: ownerId,
          email: OWNER_EMAIL,
          displayName: OWNER_DISPLAY_NAME,
        });
        expect(result.token.length).toBeGreaterThanOrEqual(40);
        expect(result.token).not.toContain(OWNER_PASSWORD);
        expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);

        const session = await client.pool.query<{
          token_hash: string;
          ip: string | null;
          user_agent: string | null;
        }>("select token_hash, ip, user_agent from sessions where id = $1", [result.sessionId]);
        expect(session.rows[0]?.token_hash).toBe(hashSessionToken(result.token));
        expect(session.rows[0]?.token_hash).toBe(sha256(result.token));
        expect(session.rows[0]?.token_hash).not.toBe(result.token);
        expect(session.rows[0]?.ip).toBe("203.0.113.10");
        expect(session.rows[0]?.user_agent).toBe("vitest-agent");

        const account = await client.pool.query<{ last_login_at: Date | null }>(
          "select last_login_at from accounts where id = $1",
          [ownerId],
        );
        expect(account.rows[0]?.last_login_at).not.toBeNull();

        const logs = captured.entries.join("\n");
        expect(logs).toContain("auth_login_success");
        expect(logs).not.toContain(OWNER_PASSWORD);
        expect(logs).not.toContain(result.token);
        expect(logs).not.toContain(hashSessionToken(result.token));
      } finally {
        captured.restore();
      }
    });

    it("rejects a wrong password and a non-existent email with the same generic result", async () => {
      await clearAttempts();
      const sessionsBefore = await countSessions();
      const captured = captureConsole();
      let wrongResult;
      let unknownResult;
      try {
        wrongResult = await authenticateWithPassword(client, {
          email: OWNER_EMAIL,
          password: "Wrong-Password-123456",
          ip: "203.0.113.11",
        });
        unknownResult = await authenticateWithPassword(client, {
          email: "nobody@example.invalid",
          password: "Wrong-Password-123456",
          ip: "203.0.113.11",
        });
      } finally {
        captured.restore();
      }
      expect(wrongResult).toEqual({ status: "invalid_credentials" });
      expect(unknownResult).toEqual({ status: "invalid_credentials" });
      expect(await countSessions()).toBe(sessionsBefore);

      const attempts = await client.pool.query<{ email: string }>(
        "select email::text as email from auth_login_attempts order by attempted_at",
      );
      expect(attempts.rows.map((row) => row.email).sort()).toEqual([
        "nobody@example.invalid",
        OWNER_EMAIL,
      ]);
      const logs = captured.entries.join("\n");
      expect(logs).not.toContain("Wrong-Password-123456");
      expect(logs).not.toContain("nobody@example.invalid");
    });

    it("rate-limits repeated failures per email in PostgreSQL and recovers after the window", async () => {
      await clearAttempts();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const result = await authenticateWithPassword(client, {
          email: OWNER_EMAIL,
          password: `Wrong-Password-${attempt}-xxxx`,
          ip: "203.0.113.12",
        });
        expect(result).toEqual({ status: "invalid_credentials" });
      }
      const blocked = await authenticateWithPassword(client, {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        ip: "203.0.113.12",
      });
      expect(blocked.status).toBe("rate_limited");
      if (blocked.status === "rate_limited") {
        expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
        expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
      }

      // Move the failed attempts outside the 15-minute window.
      await client.pool.query(
        "update auth_login_attempts set attempted_at = now() - interval '20 minutes'",
      );
      const recovered = await authenticateWithPassword(client, {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        ip: "203.0.113.12",
      });
      expect(recovered.status).toBe("ok");
    });

    it("rate-limits repeated failures per IP and clears email failures after a successful login", async () => {
      await clearAttempts();
      for (let index = 0; index < 20; index += 1) {
        await client.pool.query(
          "insert into auth_login_attempts (email, ip, attempted_at) values ($1, $2, now())",
          [`ip-victim-${index}@example.invalid`, "203.0.113.20"],
        );
      }
      const blocked = await authenticateWithPassword(client, {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        ip: "203.0.113.20",
      });
      expect(blocked.status).toBe("rate_limited");

      // Different IP is not affected by the IP limit.
      const okFromOtherIp = await authenticateWithPassword(client, {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        ip: "203.0.113.21",
      });
      expect(okFromOtherIp.status).toBe("ok");

      // Successful login clears failures for the email.
      await clearAttempts();
      await authenticateWithPassword(client, {
        email: OWNER_EMAIL,
        password: "Wrong-Password-clear-1",
        ip: "203.0.113.22",
      });
      const before = await client.pool.query<{ count: number }>(
        "select count(*)::int as count from auth_login_attempts where email = $1",
        [OWNER_EMAIL],
      );
      expect(before.rows[0]?.count).toBe(1);
      const ok = await authenticateWithPassword(client, {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        ip: "203.0.113.22",
      });
      expect(ok.status).toBe("ok");
      const after = await client.pool.query<{ count: number }>(
        "select count(*)::int as count from auth_login_attempts where email = $1",
        [OWNER_EMAIL],
      );
      expect(after.rows[0]?.count).toBe(0);
    });
  });

  describe("sessions", () => {
    it("validates an active session, rejects expired sessions and revokes on logout", async () => {
      const created = await createSession(client, { accountId: ownerId, ip: "203.0.113.30" });
      const valid = await validateSession(client, created.token);
      expect(valid).not.toBeNull();
      expect(valid?.sessionId).toBe(created.sessionId);
      expect(valid?.account.id).toBe(ownerId);
      expect(valid?.account.email).toBe(OWNER_EMAIL);

      // Expired session is rejected and removed.
      const expired = await createSession(client, { accountId: ownerId, ttlSeconds: -60 });
      expect(await validateSession(client, expired.token)).toBeNull();
      const expiredRow = await client.pool.query<{ count: number }>(
        "select count(*)::int as count from sessions where id = $1",
        [expired.sessionId],
      );
      expect(expiredRow.rows[0]?.count).toBe(0);

      // Revoked (logged out) session token cannot be reused.
      expect(await revokeSessionByToken(client, created.token)).toBe(true);
      expect(await revokeSessionByToken(client, created.token)).toBe(false);
      expect(await validateSession(client, created.token)).toBeNull();
      expect(await validateSession(client, created.token)).toBeNull();

      // Garbage/absent tokens are rejected.
      expect(await validateSession(client, "not-a-real-token")).toBeNull();
      expect(await validateSession(client, null)).toBeNull();
      expect(await validateSession(client, "")).toBeNull();
    });
  });

  describe("CSRF tokens and auth secret", () => {
    it("creates signed tokens, rejects tampering/expiry/wrong secret and requires a strong AUTH_SECRET", () => {
      const now = new Date("2026-12-16T12:00:00Z");
      const token = createCsrfToken(TEST_AUTH_SECRET, { now, ttlSeconds: 600 });
      expect(token.split(".")).toHaveLength(3);
      expect(verifyCsrfToken(TEST_AUTH_SECRET, token, now)).toBe(true);
      expect(verifyCsrfToken(TEST_AUTH_SECRET, token, new Date(now.getTime() + 601_000))).toBe(false);
      expect(verifyCsrfToken("another-secret-0123456789-abcdefghijklmnop", token, now)).toBe(false);
      const [expires, nonce] = token.split(".");
      expect(verifyCsrfToken(TEST_AUTH_SECRET, `${expires}.${nonce}.tampered`, now)).toBe(false);
      expect(verifyCsrfToken(TEST_AUTH_SECRET, "", now)).toBe(false);
      expect(verifyCsrfToken(TEST_AUTH_SECRET, "a.b", now)).toBe(false);

      expect(getAuthSecret({ AUTH_SECRET: TEST_AUTH_SECRET })).toBe(TEST_AUTH_SECRET);
      expect(() => getAuthSecret({})).toThrow(/AUTH_SECRET/);
      expect(() => getAuthSecret({ AUTH_SECRET: "too-short" })).toThrow(/AUTH_SECRET/);
    });
  });

  describe("logging hygiene", () => {
    it("never logs passwords, tokens, hashes or secrets and strips forbidden keys", async () => {
      const captured = captureConsole();
      try {
        logAuthEvent("auth_login_failed", {
          reason: "invalid_credentials",
          password: "super-secret-password",
          token: "super-secret-token",
          sessionToken: "another-secret",
          passwordHash: "$argon2id$secret",
        });
        const result = await authenticateWithPassword(client, {
          email: OWNER_EMAIL,
          password: OWNER_PASSWORD,
          ip: "203.0.113.40",
        });
        if (result.status !== "ok") throw new Error("Expected ok");
        await validateSession(client, result.token);
        await revokeSessionByToken(client, result.token);
      } finally {
        captured.restore();
      }
      const logs = captured.entries.join("\n");
      expect(logs).toContain("auth_login_failed");
      for (const secret of [
        OWNER_PASSWORD,
        "super-secret-password",
        "super-secret-token",
        "another-secret",
        "$argon2id$secret",
        "Correct-Horse",
      ]) {
        expect(logs).not.toContain(secret);
      }
      for (const line of captured.entries) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    });
  });

  describe("CLI bootstrap", () => {
    it("creates the owner once, never logs the password, and refuses a second run", async () => {
      await resetTestDatabase(client);
      await applyMigrations(client);
      const coreDir = fileURLToPath(new URL("..", import.meta.url));
      const tsxCli = join(coreDir, "node_modules", "tsx", "dist", "cli.mjs");
      const script = join(coreDir, "src", "scripts", "bootstrap-owner.ts");
      const runCli = (email: string, password: string) => {
        try {
          const stdout = execFileSync(process.execPath, [tsxCli, script], {
            cwd: coreDir,
            env: {
              ...process.env,
              DATABASE_URL: process.env.TEST_DATABASE_URL,
              OWNER_EMAIL: email,
              OWNER_PASSWORD: password,
              OWNER_DISPLAY_NAME: "CLI Owner",
            },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { exitCode: 0, output: stdout };
        } catch (error) {
          const failure = error as { status?: number; stdout?: string; stderr?: string };
          return {
            exitCode: failure.status ?? 1,
            output: `${failure.stdout ?? ""}${failure.stderr ?? ""}`,
          };
        }
      };

      const first = runCli("cli-owner@example.invalid", "Cli-Owner-Password-12345");
      expect(first.exitCode).toBe(0);
      expect(first.output).toContain('"status":"created"');
      expect(first.output).not.toContain("Cli-Owner-Password-12345");
      expect(first.output).not.toContain("$argon2id");

      const rows = await client.pool.query<{ email: string; password_hash: string }>(
        "select email::text as email, password_hash from accounts",
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.email).toBe("cli-owner@example.invalid");
      expect(rows.rows[0]?.password_hash.startsWith("$argon2id$")).toBe(true);

      const second = runCli("cli-other@example.invalid", "Cli-Other-Password-67890");
      expect(second.exitCode).toBe(1);
      expect(second.output).toContain("OWNER_ALREADY_EXISTS");
      expect(second.output).not.toContain("Cli-Other-Password-67890");
      const after = await client.pool.query<{ count: number }>(
        "select count(*)::int as count from accounts",
      );
      expect(after.rows[0]?.count).toBe(1);
    });
  });
});
