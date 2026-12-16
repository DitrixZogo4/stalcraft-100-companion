import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertPostgres18,
  checkConnection,
  closeDbClient,
  createDbClient,
  loadLocalEnv,
  type DbClient,
} from "@stalcraft/db/client";
import { applyMigrations } from "@stalcraft/db/migrations";
import { bootstrapOwner, createSession } from "@stalcraft/core";
import { CSRF_FIELD_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";

const OWNER_EMAIL = "owner-http@example.invalid";
const OWNER_PASSWORD = "Http-Correct-Horse-Battery-9";
const OWNER_DISPLAY_NAME = "Владелец HTTP";
const TEST_AUTH_SECRET = "http-test-auth-secret-0123456789-abcdefghijklmnop";
const CSRF_TOKEN_PATTERN = new RegExp(`name="${CSRF_FIELD_NAME}" value="([^"]+)"`);

const webDir = fileURLToPath(new URL("..", import.meta.url));

let db: DbClient;
let ownerId: string;
let server: ChildProcess | null = null;
let baseUrl = "";
let serverLogs = "";
const issuedTokens: string[] = [];

function getTestDatabaseUrl(): string {
  loadLocalEnv();
  const raw = process.env.TEST_DATABASE_URL?.trim();
  if (!raw) {
    throw new Error("TEST_DATABASE_URL is not set.");
  }
  const name = new URL(raw).pathname.replace(/^\//, "");
  if (!/_test$/.test(name)) {
    throw new Error(`TEST_DATABASE_URL must point to a *_test database, got "${name}".`);
  }
  return raw;
}

async function resetTestDatabase(client: DbClient): Promise<void> {
  await client.pool.query('DROP EXTENSION IF EXISTS "citext" CASCADE');
  await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.pool.query("CREATE SCHEMA public");
}

async function clearAttempts(): Promise<void> {
  await db.pool.query("delete from auth_login_attempts");
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(url: string, timeoutMs = 30_000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (server?.exitCode !== null && server?.exitCode !== undefined) {
      throw new Error(`Next server exited early with code ${server.exitCode}. Logs:/n${serverLogs}`);
    }
    try {
      const response = await fetch(`${url}/login`);
      if (response.status < 500) {
        return;
      }
    } catch {
      // Not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Next server did not start in time. Logs:/n${serverLogs}`);
}

function extractSetCookie(response: Response, name: string): string | null {
  const setCookies = response.headers.getSetCookie();
  for (const cookie of setCookies) {
    const pair = cookie.split(";")[0];
    if (pair?.startsWith(`${name}=`)) {
      return pair.slice(name.length + 1);
    }
  }
  return null;
}

function getSetCookieHeader(response: Response, name: string): string | null {
  return response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`)) ?? null;
}

function cookieHeader(token: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function locationUrl(response: Response): URL {
  return new URL(response.headers.get("location") ?? "", baseUrl);
}

async function getCsrfToken(): Promise<string> {
  const response = await fetch(`${baseUrl}/login`, { redirect: "manual" });
  expect(response.status).toBe(200);
  const html = await response.text();
  const match = CSRF_TOKEN_PATTERN.exec(html);
  if (!match?.[1]) {
    throw new Error("CSRF token not found in /login HTML");
  }
  return match[1];
}

async function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function postForm(path: string, fields: Record<string, string>): Promise<Response> {
  const params = new URLSearchParams(fields);
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
}

async function loginJson(
  overrides: { email?: string; password?: string; csrfToken?: string | null; headers?: Record<string, string> } = {},
): Promise<Response> {
  const csrfToken = overrides.csrfToken === undefined ? await getCsrfToken() : overrides.csrfToken;
  const body: Record<string, string> = {
    email: overrides.email ?? OWNER_EMAIL,
    password: overrides.password ?? OWNER_PASSWORD,
  };
  if (csrfToken) {
    body[CSRF_FIELD_NAME] = csrfToken;
  }
  return postJson("/api/auth/login", body, overrides.headers ?? {});
}

describe("private owner authentication over HTTP (Next.js 16 + PostgreSQL 18)", () => {
  beforeAll(async () => {
    const testUrl = getTestDatabaseUrl();
    db = createDbClient(testUrl);
    const info = await checkConnection(db);
    assertPostgres18(info);
    await resetTestDatabase(db);
    await applyMigrations(db);
    const boot = await bootstrapOwner(db, {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      displayName: OWNER_DISPLAY_NAME,
    });
    ownerId = boot.accountId;

    const nextBin = join(webDir, "node_modules", "next", "dist", "bin", "next");
    try {
      execFileSync(process.execPath, [nextBin, "build"], {
        cwd: webDir,
        env: { ...process.env, NODE_ENV: "production" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 150_000,
      });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      throw new Error(`next build failed:/n${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
    }

    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [nextBin, "start", "-p", String(port)], {
      cwd: webDir,
      env: {
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: testUrl,
        AUTH_SECRET: TEST_AUTH_SECRET,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (chunk: Buffer) => {
      serverLogs += chunk.toString("utf8");
    });
    server.stderr?.on("data", (chunk: Buffer) => {
      serverLogs += chunk.toString("utf8");
    });
    await waitForServer(baseUrl);
  });

  afterAll(async () => {
    if (server?.pid) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        server.kill("SIGTERM");
      }
    }
    await closeDbClient(db);
  });

  it("protects private routes without a session: redirect for pages, 401 for API", async () => {
    const home = await fetch(`${baseUrl}/`, { redirect: "manual" });
    expect([302, 303, 307, 308]).toContain(home.status);
    const homeLocation = locationUrl(home);
    expect(homeLocation.pathname).toBe("/login");

    const deep = await fetch(`${baseUrl}/some-private-page?tab=2`, { redirect: "manual" });
    expect([302, 303, 307, 308]).toContain(deep.status);
    const deepLocation = locationUrl(deep);
    expect(deepLocation.pathname).toBe("/login");
    expect(deepLocation.searchParams.get("next")).toBe("/some-private-page?tab=2");

    const me = await fetch(`${baseUrl}/api/auth/me`, { redirect: "manual" });
    expect(me.status).toBe(401);
    expect(await me.json()).toEqual({ error: "unauthorized" });
  });

  it("login page is public, has no registration, and does not loop with an invalid cookie", async () => {
    const response = await fetch(`${baseUrl}/login`, { redirect: "manual" });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="/api/auth/login"');
    expect(html).toContain('name="email"');
    expect(html).toContain('type="password"');
    expect(html).toMatch(CSRF_TOKEN_PATTERN);
    expect(html.toLowerCase()).not.toContain("register");
    expect(html).not.toContain("Регистрация через интерфейс");

    const invalidCookie = await fetch(`${baseUrl}/login`, {
      redirect: "manual",
      headers: cookieHeader("invalid-session-token"),
    });
    expect(invalidCookie.status).toBe(200);

    const register = await postJson("/api/auth/register", {
      email: "new@example.invalid",
      password: "Some-Long-Password-123",
    });
    expect(register.status).toBe(404);

    const registerPage = await fetch(`${baseUrl}/register`, { redirect: "manual" });
    expect([302, 303, 307, 308]).toContain(registerPage.status);
    expect(locationUrl(registerPage).pathname).toBe("/login");
  });

  it("logs in with the correct password, sets a secure HttpOnly cookie and grants access", async () => {
    await clearAttempts();
    const response = await loginJson();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; account: { email: string; displayName: string } };
    expect(body.ok).toBe(true);
    expect(body.account.email).toBe(OWNER_EMAIL);
    expect(body.account.displayName).toBe(OWNER_DISPLAY_NAME);

    const setCookie = getSetCookieHeader(response, SESSION_COOKIE_NAME);
    expect(setCookie).not.toBeNull();
    const setCookieLower = setCookie?.toLowerCase() ?? "";
    expect(setCookieLower).toContain("httponly");
    expect(setCookieLower).toContain("samesite=lax");
    expect(setCookieLower).toContain("secure");
    expect(setCookieLower).toContain("path=/");
    const token = extractSetCookie(response, SESSION_COOKIE_NAME);
    expect(token).toBeTruthy();
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { account: { id: string; email: string } };
    expect(meBody.account.id).toBe(ownerId);
    expect(meBody.account.email).toBe(OWNER_EMAIL);

    const home = await fetch(`${baseUrl}/`, { headers: cookieHeader(token) });
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain("STALCRAFT 100% Companion");
    expect(html).toContain(OWNER_EMAIL);
    expect(html).toContain(OWNER_DISPLAY_NAME);
    expect(html).toContain('action="/api/auth/logout"');

    const loginWithSession = await fetch(`${baseUrl}/login`, {
      redirect: "manual",
      headers: cookieHeader(token),
    });
    expect([302, 303, 307, 308]).toContain(loginWithSession.status);
    expect(locationUrl(loginWithSession).pathname).toBe("/");

    const registerWithSession = await fetch(`${baseUrl}/register`, {
      headers: cookieHeader(token),
      redirect: "manual",
    });
    expect(registerWithSession.status).toBe(404);
  });

  it("rejects a wrong password and an unknown email with a generic 401 and no session cookie", async () => {
    await clearAttempts();
    const wrong = await loginJson({ password: "Definitely-Wrong-Password-1" });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "invalid" });
    expect(extractSetCookie(wrong, SESSION_COOKIE_NAME)).toBeNull();

    const unknown = await loginJson({
      email: "unknown@example.invalid",
      password: "Definitely-Wrong-Password-1",
    });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "invalid" });
    expect(extractSetCookie(unknown, SESSION_COOKIE_NAME)).toBeNull();
  });

  it("enforces CSRF protection on login and logout without revoking the session", async () => {
    const noToken = await loginJson({ csrfToken: null });
    expect(noToken.status).toBe(403);
    expect(await noToken.json()).toEqual({ error: "csrf" });

    const badToken = await loginJson({ csrfToken: "not.a.valid-token" });
    expect(badToken.status).toBe(403);

    const csrf = await getCsrfToken();
    const crossOrigin = await loginJson({
      csrfToken: csrf,
      headers: { origin: "https://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);

    // A valid session exists from the previous login test; reuse it via a fresh login.
    const login = await loginJson();
    expect(login.status).toBe(200);
    const token = extractSetCookie(login, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    // Logout without CSRF token is rejected and does not revoke the session.
    const logoutNoCsrf = await postJson("/api/auth/logout", {}, cookieHeader(token));
    expect(logoutNoCsrf.status).toBe(403);
    const logoutBadCsrf = await postJson(
      "/api/auth/logout",
      { [CSRF_FIELD_NAME]: "bad-token" },
      cookieHeader(token),
    );
    expect(logoutBadCsrf.status).toBe(403);
    const stillValid = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(stillValid.status).toBe(200);
  });

  it("rejects an expired session on API and pages", async () => {
    const expired = await createSession(db, { accountId: ownerId, ttlSeconds: -60 });
    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(expired.token) });
    expect(me.status).toBe(401);
    const home = await fetch(`${baseUrl}/`, {
      redirect: "manual",
      headers: cookieHeader(expired.token),
    });
    expect([302, 303, 307, 308]).toContain(home.status);
    expect(locationUrl(home).pathname).toBe("/login");
  });

  it("logout revokes the current session and a revoked token cannot be reused", async () => {
    const login = await loginJson();
    expect(login.status).toBe(200);
    const token = extractSetCookie(login, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    const csrf = await getCsrfToken();
    const logout = await postJson(
      "/api/auth/logout",
      { [CSRF_FIELD_NAME]: csrf },
      cookieHeader(token),
    );
    expect(logout.status).toBe(200);
    expect(await logout.json()).toEqual({ ok: true });
    const cleared = getSetCookieHeader(logout, SESSION_COOKIE_NAME);
    expect(cleared).not.toBeNull();
    expect(cleared).toContain("Max-Age=0");

    const meAfter = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(meAfter.status).toBe(401);
    const homeAfter = await fetch(`${baseUrl}/`, {
      redirect: "manual",
      headers: cookieHeader(token),
    });
    expect([302, 303, 307, 308]).toContain(homeAfter.status);
    expect(locationUrl(homeAfter).pathname).toBe("/login");

    // Re-using the revoked token after a new login still fails.
    const newLogin = await loginJson();
    expect(newLogin.status).toBe(200);
    const newToken = extractSetCookie(newLogin, SESSION_COOKIE_NAME);
    if (!newToken) throw new Error("No new session token");
    issuedTokens.push(newToken);
    const oldTokenCheck = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(oldTokenCheck.status).toBe(401);
    const newTokenCheck = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(newToken) });
    expect(newTokenCheck.status).toBe(200);
  });

  it("rate-limits brute-force login attempts and returns 429 with Retry-After", async () => {
    await clearAttempts();
    const ipHeaders = { "x-forwarded-for": "198.51.100.7" };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await loginJson({
        password: `Brute-Force-Wrong-${attempt}-xx`,
        headers: ipHeaders,
      });
      expect(failed.status).toBe(401);
    }
    const blocked = await loginJson({ headers: ipHeaders });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "rate_limited" });
    const retryAfter = Number(blocked.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(extractSetCookie(blocked, SESSION_COOKIE_NAME)).toBeNull();

    await clearAttempts();
    const recovered = await loginJson({ headers: { "x-forwarded-for": "198.51.100.8" } });
    expect(recovered.status).toBe(200);
    const token = extractSetCookie(recovered, SESSION_COOKIE_NAME);
    if (token) issuedTokens.push(token);
  });

  it("supports the HTML form login/logout flow with redirects and cookies", async () => {
    await clearAttempts();
    const csrf = await getCsrfToken();
    const wrongForm = await postForm("/api/auth/login", {
      email: OWNER_EMAIL,
      password: "Form-Wrong-Password-123",
      [CSRF_FIELD_NAME]: csrf,
      next: "/",
    });
    expect(wrongForm.status).toBe(303);
    const wrongLocation = locationUrl(wrongForm);
    expect(wrongLocation.pathname).toBe("/login");
    expect(wrongLocation.searchParams.get("error")).toBe("invalid");
    expect(extractSetCookie(wrongForm, SESSION_COOKIE_NAME)).toBeNull();

    const csrf2 = await getCsrfToken();
    const formLogin = await postForm("/api/auth/login", {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      [CSRF_FIELD_NAME]: csrf2,
      next: "/",
    });
    expect(formLogin.status).toBe(303);
    expect(locationUrl(formLogin).pathname).toBe("/");
    const token = extractSetCookie(formLogin, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No form session token");
    issuedTokens.push(token);

    const home = await fetch(`${baseUrl}/`, { headers: cookieHeader(token) });
    expect(home.status).toBe(200);

    const csrf3 = await getCsrfToken();
    const formLogout = await postForm("/api/auth/logout", { [CSRF_FIELD_NAME]: csrf3 });
    // Logout form post must include the session cookie as well.
    expect(formLogout.status).toBe(303);
    const realLogout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...cookieHeader(token),
      },
      body: new URLSearchParams({ [CSRF_FIELD_NAME]: csrf3 }).toString(),
    });
    expect(realLogout.status).toBe(303);
    expect(locationUrl(realLogout).pathname).toBe("/login");
    const meAfter = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(meAfter.status).toBe(401);
  });

  it("does not log passwords, session tokens, hashes or the auth secret", async () => {
    const logs = serverLogs;
    expect(logs.length).toBeGreaterThan(0);
    expect(logs).toContain("auth_login_success");
    for (const secret of [OWNER_PASSWORD, TEST_AUTH_SECRET, "$argon2id", "Http-Correct-Horse"]) {
      expect(logs).not.toContain(secret);
    }
    for (const token of issuedTokens) {
      expect(logs).not.toContain(token);
    }
  });
});
