import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer, type Socket } from "node:net";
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
import { bootstrapOwner, createCsrfToken, createSession } from "@stalcraft/core";
import { CSRF_FIELD_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";

const OWNER_EMAIL = "owner-http@example.invalid";
const OWNER_PASSWORD = "Http-Correct-Horse-Battery-9";
const OWNER_DISPLAY_NAME = "Владелец HTTP";
const TEST_AUTH_SECRET = "http-test-auth-secret-0123456789-abcdefghijklmnop";
const CSRF_TOKEN_PATTERN = new RegExp(`name="${CSRF_FIELD_NAME}" value="([^"]+)"`);

const webDir = fileURLToPath(new URL("../..", import.meta.url));

let db: DbClient;
let ownerId: string;
let server: ChildProcess | null = null;
let baseUrl = "";
let mainServerLogs: () => string = () => "";
let nextBinPath = "";
const issuedTokens: string[] = [];
const issuedCsrfTokens: string[] = [];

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

async function waitForServer(
  url: string,
  child: ChildProcess | null,
  getLogs: () => string,
  timeoutMs = 30_000,
  probePath = "/login",
  acceptStatus: (status: number) => boolean = (status) => status < 500,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`Next server exited early with code ${child.exitCode}. Logs://n${getLogs()}`);
    }
    try {
      const response = await fetch(`${url}${probePath}`);
      if (acceptStatus(response.status)) {
        return;
      }
    } catch {
      // Not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Next server did not start in time. Logs://n${getLogs()}`);
}

function stopServer(child: ChildProcess | null): void {
  if (!child?.pid) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

async function startNextServer(
  extraEnv: Record<string, string | undefined>,
  probePath = "/login",
  acceptStatus: (status: number) => boolean = (status) => status < 500,
): Promise<{ url: string; child: ChildProcess; getLogs: () => string }> {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_URL: getTestDatabaseUrl(),
    AUTH_SECRET: TEST_AUTH_SECRET,
    ...extraEnv,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) {
      delete env[key];
    }
  }
  const child = spawn(process.execPath, [nextBinPath, "start", "-p", String(port)], {
    cwd: webDir,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });
  const getLogs = () => logs;
  await waitForServer(url, child, getLogs, 30_000, probePath, acceptStatus);
  return { url, child, getLogs };
}

interface StalledPostgresServer {
  url: string;
  setMode: (mode: "stall-query" | "silent") => void;
  getOpenSockets: () => number;
  getQueryCount: () => number;
  getTotalConnections: () => number;
  close: () => Promise<void>;
}

function pgMessage(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt8(type.charCodeAt(0), 0);
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function pgParameterStatus(key: string, value: string): Buffer {
  return pgMessage("S", Buffer.from(`${key}\0${value}\0`, "utf8"));
}

/**
 * Minimal fake PostgreSQL server for timeout tests:
 * - "stall-query": completes the startup handshake (AuthenticationOk +
 *   ParameterStatus + BackendKeyData + ReadyForQuery) and then never answers
 *   queries, so the client hangs in the query phase;
 * - "silent": accepts TCP but never answers the startup packet, so the client
 *   hangs in the connect/startup phase.
 * It tracks open sockets and received queries so tests can assert cleanup.
 */
async function startStalledPostgresServer(): Promise<StalledPostgresServer> {
  let mode: "stall-query" | "silent" = "stall-query";
  let queryCount = 0;
  let totalConnections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket: Socket) => {
    totalConnections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let startupHandled = false;
    socket.on("data", () => {
      if (!startupHandled) {
        startupHandled = true;
        if (mode === "silent") {
          return;
        }
        const authOk = pgMessage("R", Buffer.from([0, 0, 0, 0]));
        const serverVersion = pgParameterStatus("server_version", "18.7");
        const clientEncoding = pgParameterStatus("client_encoding", "UTF8");
        const backendKey = pgMessage("K", Buffer.alloc(8));
        const ready = pgMessage("Z", Buffer.from("I"));
        socket.write(Buffer.concat([authOk, serverVersion, clientEncoding, backendKey, ready]));
        return;
      }
      // Post-handshake client data is a Query message ('Q'); never respond.
      queryCount += 1;
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/stalcraft_hang`,
    setMode: (next) => {
      mode = next;
    },
    getOpenSockets: () => sockets.size,
    getQueryCount: () => queryCount,
    getTotalConnections: () => totalConnections,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitForSocketsClosed(
  server: StalledPostgresServer,
  timeoutMs = 2_000,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (server.getOpenSockets() === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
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
  issuedCsrfTokens.push(match[1]);
  return match[1];
}

interface RawHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/**
 * Sends a request with the exact raw path (no WHATWG URL dot-segment
 * normalization) to probe proxy/route matching with unusual paths.
 */
function rawRequest(
  rawPath: string,
  options: { method?: string; cookieToken?: string; headers?: Record<string, string> } = {},
): Promise<RawHttpResponse> {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        path: rawPath,
        method: options.method ?? "GET",
        headers: {
          ...(options.cookieToken
            ? { cookie: `${SESSION_COOKIE_NAME}=${options.cookieToken}` }
            : {}),
          ...options.headers,
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}

function expectSecurityHeaders(headers: Headers | RawHttpResponse["headers"]): void {
  const read = (name: string): string | null => {
    if (headers instanceof Headers) {
      return headers.get(name);
    }
    const value = headers[name];
    return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
  };
  expect(read("x-content-type-options")).toBe("nosniff");
  expect(read("x-frame-options")).toBe("DENY");
  expect(read("referrer-policy")).toBe("same-origin");
  const csp = read("content-security-policy") ?? "";
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'self'");
  expect(csp).toContain("form-action 'self'");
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

async function postForm(
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  const params = new URLSearchParams(fields);
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: params.toString(),
  });
}

async function loginJson(
  overrides: {
    email?: string;
    password?: string;
    csrfToken?: string | null;
    headers?: Record<string, string>;
  } = {},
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

    nextBinPath = join(webDir, "node_modules", "next", "dist", "bin", "next");
    try {
      execFileSync(process.execPath, [nextBinPath, "build"], {
        cwd: webDir,
        env: { ...process.env, NODE_ENV: "production" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 150_000,
      });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      throw new Error(`next build failed://n${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
    }

    // Main test server: configured with an explicit trusted reverse-proxy IP
    // header (simulates nginx/Caddy overwriting X-Real-IP from the socket).
    const main = await startNextServer({ AUTH_TRUSTED_PROXY_IP_HEADER: "x-real-ip" });
    baseUrl = main.url;
    server = main.child;
    mainServerLogs = main.getLogs;
  });

  afterAll(async () => {
    stopServer(server);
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
    const body = (await response.json()) as {
      ok: boolean;
      account: { email: string; displayName: string };
    };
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
    const newTokenCheck = await fetch(`${baseUrl}/api/auth/me`, {
      headers: cookieHeader(newToken),
    });
    expect(newTokenCheck.status).toBe(200);
  });

  it("rate-limits brute-force login attempts and returns 429 with Retry-After", async () => {
    await clearAttempts();
    // x-forwarded-for is not a trusted header here; the per-email limit still applies.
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

  it("keeps dot-containing pages and API routes protected by the proxy", async () => {
    const pageWithDot = await fetch(`${baseUrl}/guide/v1.2/quest.1`, { redirect: "manual" });
    expect([302, 303, 307, 308]).toContain(pageWithDot.status);
    const pageLocation = locationUrl(pageWithDot);
    expect(pageLocation.pathname).toBe("/login");
    expect(pageLocation.searchParams.get("next")).toBe("/guide/v1.2/quest.1");

    const exportGet = await fetch(`${baseUrl}/api/v1/export.json`, { redirect: "manual" });
    expect(exportGet.status).toBe(401);
    expect(await exportGet.json()).toEqual({ error: "unauthorized" });

    const exportPost = await postJson("/api/v1/export.json", { hello: "world" });
    expect(exportPost.status).toBe(401);
    expect(await exportPost.json()).toEqual({ error: "unauthorized" });

    // Concrete static/system files stay publicly accessible.
    const favicon = await fetch(`${baseUrl}/favicon.ico`, { redirect: "manual" });
    expect([302, 303, 307, 308, 401]).not.toContain(favicon.status);
    expect([200, 404]).toContain(favicon.status);

    // With a valid session the same dot-containing URLs pass the proxy and
    // reach Next.js routing (404 = no such route, not a redirect/401).
    await clearAttempts();
    const login = await loginJson();
    expect(login.status).toBe(200);
    const token = extractSetCookie(login, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);
    const apiWithSession = await fetch(`${baseUrl}/api/v1/export.json`, {
      headers: cookieHeader(token),
      redirect: "manual",
    });
    expect(apiWithSession.status).toBe(404);
    const pageWithSession = await fetch(`${baseUrl}/guide/v1.2/quest.1`, {
      headers: cookieHeader(token),
      redirect: "manual",
    });
    expect(pageWithSession.status).toBe(404);
  });

  it("uses only the configured trusted proxy header for IP rate limiting (ignores spoofed x-forwarded-for)", async () => {
    await clearAttempts();
    // Spoofed x-forwarded-for must not become the stored IP; trusted x-real-ip is used.
    const wrong = await loginJson({
      password: "Wrong-Password-for-IP-check-1",
      headers: { "x-real-ip": "203.0.113.50", "x-forwarded-for": "198.51.100.1" },
    });
    expect(wrong.status).toBe(401);
    const stored = await db.pool.query<{ ip: string | null }>(
      "select ip from auth_login_attempts order by attempted_at desc limit 1",
    );
    expect(stored.rows[0]?.ip).toBe("203.0.113.50");

    // 20 failures for 20 different emails from the same trusted IP while the
    // attacker rotates x-forwarded-for on every request.
    await clearAttempts();
    for (let index = 0; index < 20; index += 1) {
      const failed = await loginJson({
        email: `ip-spoof-${index}@example.invalid`,
        password: "Wrong-Password-IP-Limit-1",
        headers: { "x-real-ip": "203.0.113.60", "x-forwarded-for": `198.51.100.${index + 1}` },
      });
      expect(failed.status).toBe(401);
    }
    const blocked = await loginJson({
      headers: { "x-real-ip": "203.0.113.60", "x-forwarded-for": "198.51.100.250" },
    });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "rate_limited" });
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(extractSetCookie(blocked, SESSION_COOKIE_NAME)).toBeNull();

    const storedIps = await db.pool.query<{ ip: string | null; count: number }>(
      "select ip, count(*)::int as count from auth_login_attempts group by ip",
    );
    expect(storedIps.rows).toEqual([{ ip: "203.0.113.60", count: 20 }]);

    // A different trusted IP is not affected.
    const otherIp = await loginJson({
      headers: { "x-real-ip": "203.0.113.61", "x-forwarded-for": "198.51.100.60" },
    });
    expect(otherIp.status).toBe(200);
    const token = extractSetCookie(otherIp, SESSION_COOKIE_NAME);
    if (token) issuedTokens.push(token);
  });

  it("does not trust client-supplied headers without the trusted header and keeps the per-email limit", async () => {
    await clearAttempts();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await loginJson({
        password: `Xff-Only-Wrong-${attempt}-xx`,
        headers: { "x-forwarded-for": `198.51.100.${attempt + 10}` },
      });
      expect(failed.status).toBe(401);
    }
    const rows = await db.pool.query<{ ip: string | null }>(
      "select ip from auth_login_attempts where email = $1",
      [OWNER_EMAIL],
    );
    expect(rows.rows).toHaveLength(5);
    expect(rows.rows.every((row) => row.ip === null)).toBe(true);
    // 6th attempt with the correct password is still blocked by the per-email
    // limit even though x-forwarded-for changed on every request.
    const blocked = await loginJson({ headers: { "x-forwarded-for": "198.51.100.99" } });
    expect(blocked.status).toBe(429);
    expect(extractSetCookie(blocked, SESSION_COOKIE_NAME)).toBeNull();
  });

  it("ignores spoofed IP headers in production when no trusted proxy header is configured", async () => {
    await clearAttempts();
    const unconfigured = await startNextServer({ AUTH_TRUSTED_PROXY_IP_HEADER: undefined });
    try {
      const loginPage = await fetch(`${unconfigured.url}/login`);
      expect(loginPage.status).toBe(200);
      const html = await loginPage.text();
      const match = CSRF_TOKEN_PATTERN.exec(html);
      if (!match?.[1]) throw new Error("CSRF token not found");
      const failed = await fetch(`${unconfigured.url}/api/auth/login`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.200",
          "x-real-ip": "203.0.113.201",
          "cf-connecting-ip": "203.0.113.202",
        },
        body: JSON.stringify({
          email: "unconfigured-ip@example.invalid",
          password: "Wrong-Password-Unconfigured-1",
          [CSRF_FIELD_NAME]: match[1],
        }),
      });
      expect(failed.status).toBe(401);
      const rows = await db.pool.query<{ ip: string | null }>(
        "select ip from auth_login_attempts where email = $1",
        ["unconfigured-ip@example.invalid"],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.ip).toBeNull();
    } finally {
      stopServer(unconfigured.child);
    }
  });

  it("serves a public health check without a session and sets Cache-Control: no-store", async () => {
    const health = await fetch(`${baseUrl}/api/health`, { redirect: "manual" });
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toEqual({ status: "ok" });
    expect(extractSetCookie(health, SESSION_COOKIE_NAME)).toBeNull();

    // Public: no session required, even with an invalid session cookie.
    const withInvalidCookie = await fetch(`${baseUrl}/api/health`, {
      headers: cookieHeader("invalid-session-token"),
      redirect: "manual",
    });
    expect(withInvalidCookie.status).toBe(200);
    expect(await withInvalidCookie.json()).toEqual({ status: "ok" });
  });

  it("returns 503 with a neutral payload when PostgreSQL is unreachable", async () => {
    const deadPort = await getFreePort();
    const brokenDbUrl = `postgresql://postgres@127.0.0.1:${deadPort}/secret_db_name`;
    const broken = await startNextServer(
      { DATABASE_URL: brokenDbUrl },
      "/api/health",
      (status) => status > 0,
    );
    try {
      const response = await fetch(`${broken.url}/api/health`, { redirect: "manual" });
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ status: "error" });
      const lower = text.toLowerCase();
      for (const forbidden of [
        "postgres",
        "127.0.0.1",
        "secret_db_name",
        "econnrefused",
        "select",
        "stack",
        "password",
        "database",
        String(deadPort),
      ]) {
        expect(lower).not.toContain(forbidden.toLowerCase());
      }
      const logs = broken.getLogs().toLowerCase();
      for (const forbidden of ["secret_db_name", "econnrefused", "password"]) {
        expect(logs).not.toContain(forbidden);
      }
    } finally {
      stopServer(broken.child);
    }
  });

  it("renders the base layout and project stub for an authenticated owner, with logout and CSRF intact", async () => {
    await clearAttempts();
    const login = await loginJson();
    expect(login.status).toBe(200);
    const token = extractSetCookie(login, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    const home = await fetch(`${baseUrl}/`, { headers: cookieHeader(token) });
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain('class="app-shell"');
    expect(html).toContain('class="app-header"');
    expect(html).toContain("STALCRAFT 100% Companion");
    expect(html).toContain("Статус разработки");
    expect(html).toContain(
      "Базовая инфраструктура, источники и административное ревью утверждений уже работают",
    );
    expect(html).toContain("Этап 2 (источники, достоверность и импорт) завершён");
    expect(html).toContain("В T-302 доступны первые приватные страницы заданий и цепочек");
    expect(html).toContain("В рамках T-206 проверена официальная база предметов EXBO");
    expect(html).toContain('href="/items"');
    expect(html).not.toContain("Идёт этап 1");
    expect(html).toContain(OWNER_EMAIL);
    expect(html).toContain(OWNER_DISPLAY_NAME);
    expect(html).toContain('action="/api/auth/logout"');
    expect(html).toMatch(new RegExp(`name="${CSRF_FIELD_NAME}" value="[^"]+"`));

    // Logout still requires CSRF and revokes the session.
    const logoutNoCsrf = await postJson("/api/auth/logout", {}, cookieHeader(token));
    expect(logoutNoCsrf.status).toBe(403);
    const meStill = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(meStill.status).toBe(200);

    const csrf = await getCsrfToken();
    const logout = await postJson(
      "/api/auth/logout",
      { [CSRF_FIELD_NAME]: csrf },
      cookieHeader(token),
    );
    expect(logout.status).toBe(200);
    const meAfter = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(meAfter.status).toBe(401);
  });

  it("times out a hung PostgreSQL connection in bounded time, returns 503 and leaves no lingering connections", async () => {
    const fake = await startStalledPostgresServer();
    const hung = await startNextServer(
      { DATABASE_URL: fake.url },
      "/api/auth/me",
      (status) => status === 401,
    );
    try {
      // Phase 1: startup handshake succeeds, then SELECT 1 is never answered.
      const firstStarted = Date.now();
      const first = await fetch(`${hung.url}/api/health`, { redirect: "manual" });
      const firstElapsed = Date.now() - firstStarted;
      expect(first.status).toBe(503);
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(await first.json()).toEqual({ status: "error" });
      expect(firstElapsed).toBeGreaterThanOrEqual(1_500);
      expect(firstElapsed).toBeLessThan(6_000);
      expect(fake.getQueryCount()).toBeGreaterThanOrEqual(1);
      await waitForSocketsClosed(fake);
      expect(fake.getOpenSockets()).toBe(0);

      // Repeating the health check must not accumulate sockets/queries.
      const secondStarted = Date.now();
      const second = await fetch(`${hung.url}/api/health`, { redirect: "manual" });
      const secondElapsed = Date.now() - secondStarted;
      expect(second.status).toBe(503);
      expect(await second.json()).toEqual({ status: "error" });
      expect(secondElapsed).toBeLessThan(6_000);
      await waitForSocketsClosed(fake);
      expect(fake.getOpenSockets()).toBe(0);
      expect(fake.getTotalConnections()).toBe(2);

      // Phase 2: TCP accepts but the startup handshake never completes
      // (connect/startup timeout path).
      fake.setMode("silent");
      const silentStarted = Date.now();
      const silent = await fetch(`${hung.url}/api/health`, { redirect: "manual" });
      const silentElapsed = Date.now() - silentStarted;
      expect(silent.status).toBe(503);
      expect(silent.headers.get("cache-control")).toBe("no-store");
      expect(await silent.json()).toEqual({ status: "error" });
      expect(silentElapsed).toBeLessThan(6_000);
      await waitForSocketsClosed(fake);
      expect(fake.getOpenSockets()).toBe(0);
      expect(fake.getTotalConnections()).toBe(3);

      const logs = hung.getLogs().toLowerCase();
      expect(logs).toContain("health_check_failed");
      for (const forbidden of [
        "stalcraft_hang",
        "econnrefused",
        "timeout expired",
        "query read timeout",
        "password",
        "postgresql://",
      ]) {
        expect(logs).not.toContain(forbidden);
      }
    } finally {
      stopServer(hung.child);
      await fake.close();
    }
  });

  it("applies baseline security headers on public pages, redirects and 401 responses", async () => {
    const loginPage = await fetch(`${baseUrl}/login`, { redirect: "manual" });
    expect(loginPage.status).toBe(200);
    expectSecurityHeaders(loginPage.headers);

    const home = await fetch(`${baseUrl}/`, { redirect: "manual" });
    expect([302, 303, 307, 308]).toContain(home.status);
    expectSecurityHeaders(home.headers);

    const me = await fetch(`${baseUrl}/api/auth/me`, { redirect: "manual" });
    expect(me.status).toBe(401);
    expectSecurityHeaders(me.headers);

    const health = await fetch(`${baseUrl}/api/health`, { redirect: "manual" });
    expect(health.status).toBe(200);
    expectSecurityHeaders(health.headers);

    const dotApi = await fetch(`${baseUrl}/api/v1/export.json`, { redirect: "manual" });
    expect(dotApi.status).toBe(401);
    expectSecurityHeaders(dotApi.headers);

    const rawLogin = await rawRequest("/login");
    expect(rawLogin.status).toBe(200);
    expectSecurityHeaders(rawLogin.headers);
  });

  it("marks auth API responses as Cache-Control: no-store", async () => {
    await clearAttempts();
    const meAnon = await fetch(`${baseUrl}/api/auth/me`, { redirect: "manual" });
    expect(meAnon.status).toBe(401);
    expect(meAnon.headers.get("cache-control")).toBe("no-store");

    const noCsrf = await loginJson({ csrfToken: null });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.headers.get("cache-control")).toBe("no-store");

    const badRequest = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect(badRequest.status).toBe(400);
    expect(badRequest.headers.get("cache-control")).toBe("no-store");

    const wrong = await loginJson({ password: "No-Store-Wrong-Password-1" });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("cache-control")).toBe("no-store");

    const login = await loginJson();
    expect(login.status).toBe(200);
    expect(login.headers.get("cache-control")).toBe("no-store");
    const token = extractSetCookie(login, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(me.status).toBe(200);
    expect(me.headers.get("cache-control")).toBe("no-store");

    const logoutNoCsrf = await postJson("/api/auth/logout", {}, cookieHeader(token));
    expect(logoutNoCsrf.status).toBe(403);
    expect(logoutNoCsrf.headers.get("cache-control")).toBe("no-store");

    const csrf = await getCsrfToken();
    const logout = await postJson(
      "/api/auth/logout",
      { [CSRF_FIELD_NAME]: csrf },
      cookieHeader(token),
    );
    expect(logout.status).toBe(200);
    expect(logout.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects expired, forged, wrong-secret and malformed CSRF tokens", async () => {
    await clearAttempts();
    const expired = createCsrfToken(TEST_AUTH_SECRET, { ttlSeconds: -60 });
    const expiredLogin = await loginJson({ csrfToken: expired });
    expect(expiredLogin.status).toBe(403);
    expect(await expiredLogin.json()).toEqual({ error: "csrf" });

    const wrongSecret = createCsrfToken("another-auth-secret-0123456789-abcdefghijklmnop");
    const wrongSecretLogin = await loginJson({ csrfToken: wrongSecret });
    expect(wrongSecretLogin.status).toBe(403);

    const valid = await getCsrfToken();
    const parts = valid.split(".");
    const expiresRaw = parts[0] ?? "";
    const nonce = parts[1] ?? "";
    const signature = parts[2] ?? "";
    const forgedFuture = `${Number(expiresRaw) + 3600}.${nonce}.${signature}`;
    expect((await loginJson({ csrfToken: forgedFuture })).status).toBe(403);
    const tamperedSignature = `${expiresRaw}.${nonce}.${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`;
    expect((await loginJson({ csrfToken: tamperedSignature })).status).toBe(403);
    const shortNonce = `${expiresRaw}.short.${signature}`;
    expect((await loginJson({ csrfToken: shortNonce })).status).toBe(403);
    expect((await loginJson({ csrfToken: `${valid}${"x".repeat(600)}` })).status).toBe(403);
    for (const malformed of ["", "abc", "a.b", "a.b.c.d", "...", "null"]) {
      const response = await loginJson({ csrfToken: malformed });
      expect(response.status, `token ${JSON.stringify(malformed)}`).toBe(403);
    }
    const noSession = await fetch(`${baseUrl}/api/auth/me`, { redirect: "manual" });
    expect(noSession.status).toBe(401);

    // A valid token still works; invalid tokens are also rejected on logout
    // without revoking the active session.
    const login = await loginJson();
    expect(login.status).toBe(200);
    const token = extractSetCookie(login, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    for (const badToken of [expired, wrongSecret, forgedFuture, tamperedSignature]) {
      const logout = await postJson(
        "/api/auth/logout",
        { [CSRF_FIELD_NAME]: badToken },
        cookieHeader(token),
      );
      expect(logout.status).toBe(403);
    }
    const meStill = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(meStill.status).toBe(200);
  });

  it("enforces Origin/Host checks on state-changing requests and blocks open redirects via next", async () => {
    await clearAttempts();
    const csrf = await getCsrfToken();
    const selfOrigin = new URL(baseUrl).origin;
    const otherOrigin = `http://127.0.0.1:${Number(new URL(baseUrl).port) + 1}`;

    // Same host+port Origin is accepted with a valid CSRF token.
    const sameOrigin = await loginJson({ csrfToken: csrf, headers: { origin: selfOrigin } });
    expect(sameOrigin.status).toBe(200);
    const token = extractSetCookie(sameOrigin, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    // Different port/host, malformed and "null" origins are rejected.
    for (const origin of [otherOrigin, "https://evil.example", "null", "not a url"]) {
      const rejected = await loginJson({ csrfToken: csrf, headers: { origin } });
      expect(rejected.status, `origin ${origin}`).toBe(403);
      expect(await rejected.json()).toEqual({ error: "csrf" });
      expect(extractSetCookie(rejected, SESSION_COOKIE_NAME)).toBeNull();
    }

    // Cross-origin logout is rejected (JSON and form) and keeps the session alive.
    const crossLogout = await postJson(
      "/api/auth/logout",
      { [CSRF_FIELD_NAME]: csrf },
      { ...cookieHeader(token), origin: "https://evil.example" },
    );
    expect(crossLogout.status).toBe(403);
    const crossLogoutForm = await postForm(
      "/api/auth/logout",
      { [CSRF_FIELD_NAME]: csrf },
      { ...cookieHeader(token), origin: "https://evil.example" },
    );
    expect(crossLogoutForm.status).toBe(403);
    const meStill = await fetch(`${baseUrl}/api/auth/me`, { headers: cookieHeader(token) });
    expect(meStill.status).toBe(200);

    // Cross-origin form login redirects back with a generic CSRF error.
    const crossForm = await postForm(
      "/api/auth/login",
      {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        [CSRF_FIELD_NAME]: csrf,
        next: "/monitoring",
      },
      { origin: "https://evil.example" },
    );
    expect(crossForm.status).toBe(303);
    const crossLocation = locationUrl(crossForm);
    expect(crossLocation.pathname).toBe("/login");
    expect(crossLocation.searchParams.get("error")).toBe("csrf");
    expect(crossLocation.searchParams.get("next")).toBe("/monitoring");
    expect(extractSetCookie(crossForm, SESSION_COOKIE_NAME)).toBeNull();

    // Open-redirect payloads in `next` collapse to "/" after a successful login.
    const basePort = new URL(baseUrl).port;
    const localOrigins = new Set([selfOrigin, `http://localhost:${basePort}`]);
    const evilNexts = [
      "https://evil.example",
      "https://evil.example/path",
      "//evil.example",
      "///evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "javascript:alert(1)",
      "http:evil.example",
    ];
    for (const evilNext of evilNexts) {
      const response = await postForm("/api/auth/login", {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        [CSRF_FIELD_NAME]: csrf,
        next: evilNext,
      });
      expect(response.status, `next ${JSON.stringify(evilNext)}`).toBe(303);
      const location = new URL(response.headers.get("location") ?? "", baseUrl);
      expect(localOrigins.has(location.origin), `next ${JSON.stringify(evilNext)}`).toBe(true);
      expect(location.pathname, `next ${JSON.stringify(evilNext)}`).toBe("/");
      expect(location.search, `next ${JSON.stringify(evilNext)}`).toBe("");
    }

    // Legitimate internal `next` is preserved.
    const internalForm = await postForm("/api/auth/login", {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      [CSRF_FIELD_NAME]: csrf,
      next: "/monitoring?tab=1",
    });
    expect(internalForm.status).toBe(303);
    const internalLocation = new URL(internalForm.headers.get("location") ?? "", baseUrl);
    expect(localOrigins.has(internalLocation.origin)).toBe(true);
    expect(internalLocation.pathname).toBe("/monitoring");
    expect(internalLocation.search).toBe("?tab=1");
    const internalToken = extractSetCookie(internalForm, SESSION_COOKIE_NAME);
    if (internalToken) issuedTokens.push(internalToken);
  });

  it("keeps login rate limits atomic under parallel requests", async () => {
    await clearAttempts();
    const csrf = await getCsrfToken();
    const parallelEmail = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        loginJson({
          password: `Parallel-Wrong-Password-${index}`,
          csrfToken: csrf,
          headers: { "x-real-ip": "203.0.113.80" },
        }),
      ),
    );
    const emailStatuses = parallelEmail.map((response) => response.status);
    expect(emailStatuses.filter((status) => status === 401)).toHaveLength(5);
    expect(emailStatuses.filter((status) => status === 429)).toHaveLength(5);
    for (const response of parallelEmail) {
      expect(extractSetCookie(response, SESSION_COOKIE_NAME)).toBeNull();
      if (response.status === 429) {
        expect(await response.json()).toEqual({ error: "rate_limited" });
        const retryAfter = Number(response.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(900);
      } else {
        expect(await response.json()).toEqual({ error: "invalid" });
      }
    }
    const emailRows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from auth_login_attempts where email = $1",
      [OWNER_EMAIL],
    );
    expect(emailRows.rows[0]?.count).toBe(5);

    // Per-IP limit across 24 distinct emails fired in parallel from one trusted IP.
    await clearAttempts();
    const parallelIp = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        loginJson({
          email: `ip-parallel-${index}@example.invalid`,
          password: "Parallel-Wrong-Password-IP-1",
          csrfToken: csrf,
          headers: { "x-real-ip": "203.0.113.81" },
        }),
      ),
    );
    const ipStatuses = parallelIp.map((response) => response.status);
    expect(ipStatuses.filter((status) => status === 401)).toHaveLength(20);
    expect(ipStatuses.filter((status) => status === 429)).toHaveLength(4);
    for (const response of parallelIp) {
      expect(extractSetCookie(response, SESSION_COOKIE_NAME)).toBeNull();
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(900);
      }
    }
    const ipRows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from auth_login_attempts where ip = $1",
      ["203.0.113.81"],
    );
    expect(ipRows.rows[0]?.count).toBe(20);
  });

  it("recovers after the rate-limit window, clears email failures on success and prunes old attempts", async () => {
    await clearAttempts();
    const csrf = await getCsrfToken();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await loginJson({
        password: `Window-Wrong-${attempt}-xxxx`,
        csrfToken: csrf,
      });
      expect(failed.status).toBe(401);
    }
    const blocked = await loginJson({ csrfToken: csrf });
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(900);

    // Attempts shifted beyond the 15-minute window no longer block login.
    await db.pool.query(
      "update auth_login_attempts set attempted_at = now() - interval '16 minutes' where email = $1",
      [OWNER_EMAIL],
    );
    const recovered = await loginJson({ csrfToken: csrf });
    expect(recovered.status).toBe(200);
    const recoveredToken = extractSetCookie(recovered, SESSION_COOKIE_NAME);
    if (recoveredToken) issuedTokens.push(recoveredToken);
    const afterRecovery = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from auth_login_attempts where email = $1",
      [OWNER_EMAIL],
    );
    expect(afterRecovery.rows[0]?.count).toBe(0);

    // Four failures followed by a success clear the email counter.
    await clearAttempts();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const failed = await loginJson({
        password: `Clear-Wrong-${attempt}-xxxx`,
        csrfToken: csrf,
      });
      expect(failed.status).toBe(401);
    }
    const success = await loginJson({ csrfToken: csrf });
    expect(success.status).toBe(200);
    const successToken = extractSetCookie(success, SESSION_COOKIE_NAME);
    if (successToken) issuedTokens.push(successToken);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const failed = await loginJson({
        password: `After-Clear-Wrong-${attempt}-xx`,
        csrfToken: csrf,
      });
      expect(failed.status).toBe(401);
    }
    const fifthFailure = await loginJson({
      password: "After-Clear-Wrong-5-xx",
      csrfToken: csrf,
    });
    expect(fifthFailure.status).toBe(401);
    const blockedAgain = await loginJson({ csrfToken: csrf });
    expect(blockedAgain.status).toBe(429);

    // Rows older than the 24-hour retention are pruned on the next failure.
    await clearAttempts();
    const oldEmail = "retention-old@example.invalid";
    await db.pool.query(
      "insert into auth_login_attempts (email, ip, attempted_at) values ($1, null, now() - interval '25 hours')",
      [oldEmail],
    );
    const freshFailure = await loginJson({
      email: oldEmail,
      password: "Retention-Wrong-Password-1",
      csrfToken: csrf,
    });
    expect(freshFailure.status).toBe(401);
    const oldRows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from auth_login_attempts where email = $1",
      [oldEmail],
    );
    expect(oldRows.rows[0]?.count).toBe(1);
    const staleRows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from auth_login_attempts where attempted_at < now() - interval '24 hours'",
    );
    expect(staleRows.rows[0]?.count).toBe(0);
  });

  it("validates and normalizes the trusted proxy IP header (single IP literal only)", async () => {
    await clearAttempts();
    const csrf = await getCsrfToken();
    const cases: { email: string; header: string; expectedIp: string | null }[] = [
      { email: "ip-comma@example.invalid", header: "1.2.3.4, 5.6.7.8", expectedIp: null },
      { email: "ip-port@example.invalid", header: "203.0.113.70:1234", expectedIp: null },
      { email: "ip-garbage@example.invalid", header: "not-an-ip", expectedIp: null },
      { email: "ip-oversized@example.invalid", header: "1".repeat(65), expectedIp: null },
      { email: "ip-empty@example.invalid", header: "   ", expectedIp: null },
      { email: "ip-ipv6@example.invalid", header: "[2001:DB8::1]", expectedIp: "2001:db8::1" },
      { email: "ip-trimmed@example.invalid", header: " 203.0.113.71 ", expectedIp: "203.0.113.71" },
    ];
    for (const testCase of cases) {
      const response = await loginJson({
        email: testCase.email,
        password: "Header-Validation-Wrong-1",
        csrfToken: csrf,
        headers: { "x-real-ip": testCase.header, "x-forwarded-for": "198.51.100.200" },
      });
      expect(response.status).toBe(401);
      const rows = await db.pool.query<{ ip: string | null }>(
        "select ip from auth_login_attempts where email = $1",
        [testCase.email],
      );
      expect(rows.rows, `header ${JSON.stringify(testCase.header)}`).toHaveLength(1);
      expect(rows.rows[0]?.ip, `header ${JSON.stringify(testCase.header)}`).toBe(
        testCase.expectedIp,
      );
    }
    // Malformed trusted headers never fall back to x-forwarded-for.
    const xffRows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from auth_login_attempts where ip = $1",
      ["198.51.100.200"],
    );
    expect(xffRows.rows[0]?.count).toBe(0);
  });

  it("keeps unusual, encoded, dot and traversal-like paths protected", async () => {
    const apiPaths = [
      "/api/monitoring/overview",
      "/api/monitoring/job-runs",
      "/api/monitoring/overview/",
      "/api/monitoring/overview.json",
      "/api//monitoring/overview",
      "/api/./monitoring/overview",
      "/api/%6donitoring/overview",
      "/api/monitoring/%6fverview",
      "/api/monitoring/overview%00",
      "/api/monitoring/overview?limit=1",
      "/api/health/../monitoring/overview",
      "/api/auth/../monitoring/overview",
      "/api/auth/%2e%2e/monitoring/overview",
      "/api/auth/..%2fmonitoring/overview",
      "/api/auth/me/../logout",
      "/API/monitoring/overview",
      "/api/v1/export.json",
    ];
    for (const rawPath of apiPaths) {
      const response = await rawRequest(rawPath);
      expect(response.status, `raw path ${rawPath}`).toBeGreaterThanOrEqual(300);
      expect(response.body, `raw path ${rawPath}`).not.toContain('"summary"');
      expect(response.body, `raw path ${rawPath}`).not.toContain("jobRuns");
    }
    const overview = await rawRequest("/api/monitoring/overview");
    expect(overview.status).toBe(401);
    expect(JSON.parse(overview.body)).toEqual({ error: "unauthorized" });
    const authRoot = await rawRequest("/api/auth");
    expect(authRoot.status).toBe(401);
    const registerGet = await rawRequest("/api/auth/register");
    expect(registerGet.status).toBe(404);

    const pagePaths = [
      "/monitoring",
      "/monitoring/overview.json",
      "/monitoring/.",
      "/monitoring/..",
      "/guide/v1.2/quest.1",
      "/login/../monitoring",
      "/%2e%2e/monitoring",
      "/monitoring%2f..%2fapi%2fmonitoring%2foverview",
      "/monitoring?tab=1",
    ];
    for (const rawPath of pagePaths) {
      const first = await rawRequest(rawPath);
      expect(first.status, `raw path ${rawPath}`).not.toBe(200);
      expect(first.body, `raw path ${rawPath}`).not.toContain('"summary"');
      // Follow same-origin redirects (proxy redirects, Next.js path
      // normalization such as trailing slashes) and require that the chain
      // always ends on the login page, never on private content.
      let status = first.status;
      let location = first.headers.location;
      let body = first.body;
      let currentUrl = new URL(rawPath, baseUrl);
      let hops = 0;
      while ([301, 302, 303, 307, 308].includes(status) && location && hops < 6) {
        const target = new URL(Array.isArray(location) ? (location[0] ?? "/") : location, baseUrl);
        expect(
          target.hostname === "127.0.0.1" || target.hostname === "localhost",
          `raw path ${rawPath} redirected off-origin to ${target.origin}`,
        ).toBe(true);
        const nextResponse = await fetch(target, { redirect: "manual" });
        status = nextResponse.status;
        location = nextResponse.headers.get("location") ?? undefined;
        body = await nextResponse.text();
        currentUrl = target;
        hops += 1;
      }
      if (status === 200) {
        // A 200 is acceptable only when the redirect chain ended on the public login page.
        expect(currentUrl.pathname, `raw path ${rawPath}`).toBe("/login");
        expect(body, `raw path ${rawPath}`).not.toContain('"summary"');
      } else {
        expect([400, 401, 404], `raw path ${rawPath}`).toContain(status);
      }
    }
  });

  it("renders only allow-listed error messages on the login page", async () => {
    const cases: [string, string | null][] = [
      ["invalid", "Неверный email или пароль."],
      ["rate_limited", "Слишком много неудачных попыток входа. Попробуйте позже."],
      ["csrf", "Проверка безопасности формы не пройдена. Обновите страницу и попробуйте снова."],
      ["internal", "Внутренняя ошибка. Попробуйте ещё раз."],
      ["__proto__", null],
      ["constructor", null],
      ["prototype", null],
      ["toString", null],
      ["valueOf", null],
      ["hasOwnProperty", null],
      ["<script>alert(1)</script>", null],
      ["invalid<script>", null],
      ["", null],
    ];
    for (const [code, expected] of cases) {
      const response = await fetch(`${baseUrl}/login?error=${encodeURIComponent(code)}`, {
        redirect: "manual",
      });
      expect(response.status, `error code ${JSON.stringify(code)}`).toBe(200);
      const html = await response.text();
      expect(html, `error code ${JSON.stringify(code)}`).not.toContain("[object Object]");
      expect(html, `error code ${JSON.stringify(code)}`).not.toContain("native code");
      expect(html, `error code ${JSON.stringify(code)}`).not.toContain("<script>alert(1)</script>");
      if (expected) {
        expect(html, `error code ${JSON.stringify(code)}`).toContain('role="alert"');
        expect(html, `error code ${JSON.stringify(code)}`).toContain(expected);
      } else {
        expect(html, `error code ${JSON.stringify(code)}`).not.toContain('role="alert"');
      }
    }

    // The `next` hidden field is sanitized before rendering.
    const evilNextPage = await fetch(
      `${baseUrl}/login?next=${encodeURIComponent("//evil.example")}`,
      { redirect: "manual" },
    );
    const evilNextHtml = await evilNextPage.text();
    expect(evilNextHtml).toContain('name="next" value="/"');
    expect(evilNextHtml).not.toContain('name="next" value="//evil.example"');
    const goodNextPage = await fetch(
      `${baseUrl}/login?next=${encodeURIComponent("/monitoring?tab=1")}`,
      { redirect: "manual" },
    );
    expect(await goodNextPage.text()).toContain('name="next" value="/monitoring?tab=1"');

    // A failed form login redirects to the allow-listed error code and renders it.
    await clearAttempts();
    const csrf = await getCsrfToken();
    const wrongForm = await postForm("/api/auth/login", {
      email: OWNER_EMAIL,
      password: "Login-Page-Error-Wrong-1",
      [CSRF_FIELD_NAME]: csrf,
      next: "/monitoring",
    });
    expect(wrongForm.status).toBe(303);
    const location = locationUrl(wrongForm);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("error")).toBe("invalid");
    expect(location.searchParams.get("next")).toBe("/monitoring");
    const followed = await fetch(location.toString(), { redirect: "manual" });
    expect(followed.status).toBe(200);
    const followedHtml = await followed.text();
    expect(followedHtml).toContain("Неверный email или пароль.");
    expect(followedHtml).toContain('name="next" value="/monitoring"');
  });

  it("rejects injection-like credentials and stores only a SHA-256 session token hash", async () => {
    await clearAttempts();
    const injection = await loginJson({
      email: "' OR '1'='1' --@example.invalid",
      password: "' OR '1'='1",
    });
    expect(injection.status).toBe(401);
    expect(await injection.json()).toEqual({ error: "invalid" });
    expect(extractSetCookie(injection, SESSION_COOKIE_NAME)).toBeNull();

    const quotedEmail = await loginJson({
      email: "o'wner'--@example.invalid",
      password: "' OR 1=1 --",
    });
    expect(quotedEmail.status).toBe(401);
    expect(await quotedEmail.json()).toEqual({ error: "invalid" });
    const accounts = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from accounts",
    );
    expect(accounts.rows[0]?.count).toBe(1);

    const login = await loginJson();
    expect(login.status).toBe(200);
    const token = extractSetCookie(login, SESSION_COOKIE_NAME);
    if (!token) throw new Error("No session token");
    issuedTokens.push(token);

    const expectedHash = createHash("sha256").update(token).digest("hex");
    const hashRows = await db.pool.query<{ token_hash: string }>(
      "select token_hash from sessions where token_hash = $1",
      [expectedHash],
    );
    expect(hashRows.rows).toHaveLength(1);
    expect(hashRows.rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRows.rows[0]?.token_hash).not.toBe(token);
    const rawTokenRows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from sessions where token_hash = $1",
      [token],
    );
    expect(rawTokenRows.rows[0]?.count).toBe(0);

    // Corrupted and unknown session tokens are rejected on API and pages.
    const corruptedTokens = [
      `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`,
      `${token}x`,
      randomBytes(48).toString("base64url"),
      "not-a-session",
    ];
    for (const bad of corruptedTokens) {
      const me = await fetch(`${baseUrl}/api/auth/me`, {
        headers: cookieHeader(bad),
        redirect: "manual",
      });
      expect(me.status, `token ${bad.slice(0, 12)}`).toBe(401);
      const home = await fetch(`${baseUrl}/`, {
        headers: cookieHeader(bad),
        redirect: "manual",
      });
      expect([302, 303, 307, 308]).toContain(home.status);
      expect(locationUrl(home).pathname).toBe("/login");
    }
  });

  it("does not log passwords, session tokens, hashes or the auth secret", async () => {
    const logs = mainServerLogs();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs).toContain("auth_login_success");
    for (const secret of [OWNER_PASSWORD, TEST_AUTH_SECRET, "$argon2id", "Http-Correct-Horse"]) {
      expect(logs).not.toContain(secret);
    }
    for (const token of issuedTokens) {
      expect(logs).not.toContain(token);
    }
    for (const csrfToken of issuedCsrfTokens) {
      expect(logs).not.toContain(csrfToken);
    }
    for (const password of [
      "Wrong-Password",
      "Brute-Force-Wrong",
      "Parallel-Wrong-Password",
      "Header-Validation-Wrong",
      "Window-Wrong",
      "Clear-Wrong",
      "Login-Page-Error-Wrong",
      "No-Store-Wrong-Password",
      "Http-Correct-Horse",
      "Definitely-Wrong",
      "Form-Wrong",
    ]) {
      expect(logs).not.toContain(password);
    }
    const lowerLogs = logs.toLowerCase();
    for (const forbiddenHeader of ["authorization", "set-cookie", "x-csrf-token", "cookie="]) {
      expect(lowerLogs).not.toContain(forbiddenHeader);
    }
    // No PII (IP addresses, email) in logs either.
    expect(logs).not.toContain("203.0.113.");
    expect(logs).not.toContain("198.51.100.");
    expect(logs).not.toContain(OWNER_EMAIL);
    expect(logs).not.toContain("ip-parallel-");
  });
});
