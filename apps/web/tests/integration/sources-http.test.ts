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
import { bootstrapOwner, createCsrfToken, createSession } from "@stalcraft/core";
import { CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";

const OWNER_EMAIL = "owner-sources-http@example.invalid";
const OWNER_PASSWORD = "Sources-Http-Password-12345";
const OWNER_DISPLAY_NAME = "Владелец источников HTTP";
const TEST_AUTH_SECRET = "sources-http-test-auth-secret-0123456789-abcdefghijklmnop";

const webDir = fileURLToPath(new URL("../..", import.meta.url));

const ids = {
  snapSourceA: "0199f0a0-0000-7000-8000-000000005101",
  snapSourceB: "0199f0a0-0000-7000-8000-000000005102",
  snapSourceEmpty: "0199f0a0-0000-7000-8000-000000005103",
} as const;

const snapshotIds = {
  a1: "0199f0a0-0000-7000-8000-000000005201",
  a2: "0199f0a0-0000-7000-8000-000000005202",
  b1: "0199f0a0-0000-7000-8000-000000005211",
} as const;

const UNKNOWN_SOURCE_ID = "0199f0a0-0000-7000-8000-000000005999";
const UNKNOWN_SNAPSHOT_ID = "0199f0a0-0000-7000-8000-000000005998";
const SECRET_RAW_KEY = "raw/http-secret-bucket/fixture-object-key";
const SECRET_DIFF = "http-diff-secret";
const SECRET_HEADER_VALUE = "http-source-header-secret";

interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

let db: DbClient;
let ownerId: string;
let sessionToken: string;
let csrfToken: string;
let seedSourceId = "";
let createdSourceId = "";
let server: ChildProcess | null = null;
let baseUrl = "";
let nextBinPath = "";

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
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`Next server exited early with code ${child.exitCode}. Logs:\n${getLogs()}`);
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
  throw new Error(`Next server did not start in time. Logs:\n${getLogs()}`);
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

async function startNextServer(): Promise<{
  url: string;
  child: ChildProcess;
  getLogs: () => string;
}> {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_URL: getTestDatabaseUrl(),
    AUTH_SECRET: TEST_AUTH_SECRET,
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
  await waitForServer(url, child, () => logs);
  return { url, child, getLogs: () => logs };
}

function cookieHeader(token: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function ownerHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...cookieHeader(sessionToken), [CSRF_HEADER_NAME]: csrfToken, ...extra };
}

interface ApiResult {
  readonly response: Response;
  readonly body: unknown;
  readonly text: string;
}

async function apiRequest(
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers["content-type"] = "application/json";
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    redirect: "manual",
  };
  if (body !== undefined) {
    init.body = body;
  }
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { response, body: parsed, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function issuesOf(body: unknown): ValidationIssue[] {
  const issues = asRecord(body).issues;
  return Array.isArray(issues) ? (issues as ValidationIssue[]) : [];
}

function expectIssue(body: unknown, path: string, code: string): void {
  const issues = issuesOf(body);
  expect(
    issues.some((issue) => issue.path === path && issue.code === code),
    JSON.stringify(issues),
  ).toBe(true);
}

async function insertSource(source: {
  id: string;
  code: string;
  title: string;
  url?: string;
  sourceType: string;
  tier: number;
  isActive?: boolean;
  fetchConfig?: unknown;
}): Promise<void> {
  await db.pool.query(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                          created_at, updated_at)
     values ($1, $2, $3, $4, $5::source_type, $6, $7::jsonb, $8,
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    [
      source.id,
      source.code,
      source.title,
      source.url ?? "https://example.invalid/http-sources-fixture",
      source.sourceType,
      source.tier,
      JSON.stringify(source.fetchConfig ?? {}),
      source.isActive ?? true,
    ],
  );
}

async function insertSnapshot(snapshot: {
  id: string;
  sourceId: string;
  fetchedAt: string;
  url: string;
  httpStatus: number;
  contentHash: string;
  normalizedText: string | null;
  idempotencyKey: string;
  diffFromPrevious?: unknown;
}): Promise<void> {
  await db.pool.query(
    `insert into source_snapshots (id, source_id, fetched_at, url, http_status, content_hash,
                                    raw_object_key, normalized_text, diff_from_previous,
                                    idempotency_key, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $3)`,
    [
      snapshot.id,
      snapshot.sourceId,
      snapshot.fetchedAt,
      snapshot.url,
      snapshot.httpStatus,
      snapshot.contentHash,
      SECRET_RAW_KEY,
      snapshot.normalizedText,
      snapshot.diffFromPrevious === undefined ? null : JSON.stringify(snapshot.diffFromPrevious),
      snapshot.idempotencyKey,
    ],
  );
}

async function seedFixtures(): Promise<void> {
  // Synthetic HTTP fixtures only (example.invalid, test source codes).
  await insertSource({
    id: ids.snapSourceA,
    code: "http_snap_source_a",
    title: "HTTP источник со снимками A",
    sourceType: "official_site",
    tier: 1,
    isActive: true,
    fetchConfig: { headers: { authorization: `Bearer ${SECRET_HEADER_VALUE}` } },
  });
  await insertSource({
    id: ids.snapSourceB,
    code: "http_snap_source_b",
    title: "HTTP источник со снимками B",
    sourceType: "official_news",
    tier: 2,
    isActive: true,
  });
  await insertSource({
    id: ids.snapSourceEmpty,
    code: "http_snap_source_empty",
    title: "HTTP источник без снимков",
    sourceType: "wiki",
    tier: 3,
    isActive: false,
  });

  await insertSnapshot({
    id: snapshotIds.a1,
    sourceId: ids.snapSourceA,
    fetchedAt: "2026-03-10T08:00:00.000Z",
    url: "https://example.invalid/http-snapshots/a1",
    httpStatus: 200,
    contentHash: "hash-http-a1",
    normalizedText: "First snapshot text",
    idempotencyKey: "fixture:http-snap:a1",
    diffFromPrevious: { secret: SECRET_DIFF },
  });
  await insertSnapshot({
    id: snapshotIds.a2,
    sourceId: ids.snapSourceA,
    fetchedAt: "2026-03-11T08:00:00.000Z",
    url: "https://example.invalid/http-snapshots/a2",
    httpStatus: 304,
    contentHash: "hash-http-a2",
    normalizedText: null,
    idempotencyKey: "fixture:http-snap:a2",
  });
  await insertSnapshot({
    id: snapshotIds.b1,
    sourceId: ids.snapSourceB,
    fetchedAt: "2026-03-12T08:00:00.000Z",
    url: "https://example.invalid/http-snapshots/b1",
    httpStatus: 503,
    contentHash: "hash-http-b1",
    normalizedText: "Source B snapshot text",
    idempotencyKey: "fixture:http-snap:b1",
  });
}

const VALID_CREATE_BODY = {
  code: "http_created_source",
  title: "HTTP created source",
  url: "https://example.invalid/http-created",
  sourceType: "official_news",
  tier: 2,
  licenseNote: "HTTP fixture note",
  fetchConfig: {
    adapter: "rss",
    headers: { "X-Test": "http-fixture-header-secret" },
    timeoutMs: 5000,
  },
} as const;

describe("sources registry API over HTTP (Next.js 16 + PostgreSQL 18)", () => {
  beforeAll(async () => {
    db = createDbClient(getTestDatabaseUrl());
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
    const session = await createSession(db, { accountId: ownerId, ttlSeconds: 3600 });
    sessionToken = session.token;
    csrfToken = createCsrfToken(TEST_AUTH_SECRET);
    await seedFixtures();
    const seed = await db.pool.query<{ id: string }>(
      "select id from sources where code = 'manual_owner_observation'",
    );
    seedSourceId = seed.rows[0]?.id ?? "";
    expect(seedSourceId).not.toBe("");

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
      throw new Error(`next build failed:\n${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
    }

    const started = await startNextServer();
    baseUrl = started.url;
    server = started.child;
  });

  afterAll(async () => {
    stopServer(server);
    await closeDbClient(db);
  });

  it("denies unauthenticated and invalid-session access to every sources endpoint", async () => {
    const getPaths = [
      "/api/sources",
      `/api/sources/${ids.snapSourceA}`,
      `/api/sources/${ids.snapSourceA}/snapshots`,
      `/api/sources/${ids.snapSourceA}/snapshots/${snapshotIds.a1}`,
    ];
    for (const headers of [{}, cookieHeader("invalid-session-token")]) {
      for (const path of getPaths) {
        const { response, body } = await apiRequest(path, { headers });
        expect(response.status, path).toBe(401);
        expect(response.headers.get("cache-control"), path).toBe("no-store");
        expect(body, path).toEqual({ error: "unauthorized" });
      }

      const post = await apiRequest("/api/sources", {
        method: "POST",
        headers: { ...headers, [CSRF_HEADER_NAME]: csrfToken },
        body: VALID_CREATE_BODY,
      });
      expect(post.response.status).toBe(401);
      expect(post.response.headers.get("cache-control")).toBe("no-store");
      expect(post.body).toEqual({ error: "unauthorized" });

      const patch = await apiRequest(`/api/sources/${ids.snapSourceA}`, {
        method: "PATCH",
        headers: { ...headers, [CSRF_HEADER_NAME]: csrfToken },
        body: { title: "Should not update" },
      });
      expect(patch.response.status).toBe(401);
      expect(patch.body).toEqual({ error: "unauthorized" });
    }

    const rows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from sources where code = $1",
      [VALID_CREATE_BODY.code],
    );
    expect(rows.rows[0]?.count).toBe(0);
  });

  it("enforces CSRF and same-origin protection on create and update", async () => {
    // No CSRF token at all.
    const noToken = await apiRequest("/api/sources", {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: VALID_CREATE_BODY,
    });
    expect(noToken.response.status).toBe(403);
    expect(noToken.response.headers.get("cache-control")).toBe("no-store");
    expect(noToken.body).toEqual({ error: "csrf" });

    // Invalid CSRF token.
    const badToken = await apiRequest("/api/sources", {
      method: "POST",
      headers: { ...cookieHeader(sessionToken), [CSRF_HEADER_NAME]: "not.a.valid-token" },
      body: VALID_CREATE_BODY,
    });
    expect(badToken.response.status).toBe(403);
    expect(badToken.body).toEqual({ error: "csrf" });

    // Valid token but cross-origin request.
    const crossOrigin = await apiRequest("/api/sources", {
      method: "POST",
      headers: ownerHeaders({ origin: "https://evil.example" }),
      body: VALID_CREATE_BODY,
    });
    expect(crossOrigin.response.status).toBe(403);
    expect(crossOrigin.body).toEqual({ error: "csrf" });

    // PATCH without CSRF token or with a bad token / cross-origin header.
    for (const headers of [
      cookieHeader(sessionToken),
      { ...cookieHeader(sessionToken), [CSRF_HEADER_NAME]: "bad-token" },
      ownerHeaders({ origin: "https://evil.example" }),
    ]) {
      const patch = await apiRequest(`/api/sources/${ids.snapSourceA}`, {
        method: "PATCH",
        headers,
        body: { title: "Hijacked title" },
      });
      expect(patch.response.status).toBe(403);
      expect(patch.body).toEqual({ error: "csrf" });
    }

    const rows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from sources where code = $1",
      [VALID_CREATE_BODY.code],
    );
    expect(rows.rows[0]?.count).toBe(0);
    const unchanged = await db.pool.query<{ title: string }>(
      "select title from sources where id = $1",
      [ids.snapSourceA],
    );
    expect(unchanged.rows[0]?.title).toBe("HTTP источник со снимками A");
  });

  it("creates sources in the safe inactive state via POST and accepts header or body CSRF token", async () => {
    const created = await apiRequest("/api/sources", {
      method: "POST",
      headers: ownerHeaders(),
      body: VALID_CREATE_BODY,
    });
    expect(created.response.status).toBe(201);
    expect(created.response.headers.get("cache-control")).toBe("no-store");
    const source = asRecord(asRecord(created.body).source);
    createdSourceId = typeof source.id === "string" ? source.id : "";
    expect(createdSourceId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created.response.headers.get("location")).toBe(`/api/sources/${createdSourceId}`);
    expect(source).toMatchObject({
      id: createdSourceId,
      code: "http_created_source",
      title: "HTTP created source",
      url: "https://example.invalid/http-created",
      sourceType: "official_news",
      tier: 2,
      licenseNote: "HTTP fixture note",
      isActive: false,
      isProtected: false,
      snapshotCount: 0,
      lastCheckedAt: null,
      lastSuccessAt: null,
      fetchConfigSummary: {
        adapter: "feed",
        manual: false,
        timeoutMs: 5000,
        maxResponseBytes: null,
        maxRedirects: null,
        rateLimitPerMinute: null,
        headerCount: 1,
      },
    });
    const serialized = JSON.stringify(created.body);
    for (const forbidden of [
      "http-fixture-header-secret",
      "X-Test",
      "x-test",
      "fetch_config",
      "raw_object_key",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    const stored = await db.pool.query<{ is_active: boolean }>(
      "select is_active from sources where id = $1",
      [createdSourceId],
    );
    expect(stored.rows[0]?.is_active).toBe(false);
    const jobs = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from monitor_jobs where source_id = $1",
      [createdSourceId],
    );
    expect(jobs.rows[0]?.count).toBe(0);
    const runs = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from job_runs",
    );
    expect(runs.rows[0]?.count).toBe(0);

    // Duplicate code with body CSRF token: the token field is stripped before
    // validation, so the request reaches the service and returns 409.
    const duplicate = await apiRequest("/api/sources", {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: { ...VALID_CREATE_BODY, csrfToken },
    });
    expect(duplicate.response.status).toBe(409);
    expect(duplicate.body).toEqual({ error: "source_exists" });

    const viaBodyToken = await apiRequest("/api/sources", {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: {
        code: "http_created_via_body_token",
        title: "Created with body CSRF token",
        url: "https://example.invalid/http-created-body-token",
        sourceType: "other",
        tier: 4,
        csrfToken,
      },
    });
    expect(viaBodyToken.response.status).toBe(201);
    expect(asRecord(asRecord(viaBodyToken.body).source).code).toBe("http_created_via_body_token");
    expect(asRecord(asRecord(viaBodyToken.body).source).isActive).toBe(false);

    // Malformed or non-object JSON bodies.
    const malformed = await apiRequest("/api/sources", {
      method: "POST",
      headers: ownerHeaders(),
      rawBody: "{not-json",
    });
    expect(malformed.response.status).toBe(400);
    expect(asRecord(malformed.body).error).toBe("invalid_body");
    expectIssue(malformed.body, "", "invalid_body");

    const arrayBody = await apiRequest("/api/sources", {
      method: "POST",
      headers: ownerHeaders(),
      body: [VALID_CREATE_BODY],
    });
    expect(arrayBody.response.status).toBe(400);
    expect(asRecord(arrayBody.body).error).toBe("invalid_body");

    const missing = await apiRequest("/api/sources", {
      method: "POST",
      headers: ownerHeaders(),
      body: { code: "http_missing_fields" },
    });
    expect(missing.response.status).toBe(400);
    expect(asRecord(missing.body).error).toBe("invalid_body");
    expect(issuePaths(issuesOf(missing.body))).toEqual(["sourceType", "title", "url"]);
  });

  it("rejects invalid create payloads with stable issue codes", async () => {
    const cases: Array<{ body: Record<string, unknown>; path: string; code: string }> = [
      {
        body: { ...VALID_CREATE_BODY, code: "http_invalid_tier", tier: 5 },
        path: "tier",
        code: "invalid_tier",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_invalid_tier2", tier: -1 },
        path: "tier",
        code: "invalid_tier",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "manual_owner_observation" },
        path: "code",
        code: "reserved_code",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_owner_type", sourceType: "owner_observation" },
        path: "sourceType",
        code: "reserved_source_type",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_active_flag", isActive: true },
        path: "isActive",
        code: "field_not_allowed",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_immutable_id", id: ids.snapSourceA },
        path: "id",
        code: "immutable_field",
      },
      {
        body: {
          ...VALID_CREATE_BODY,
          code: "http_immutable_created",
          created_at: "2026-01-01T00:00:00Z",
        },
        path: "created_at",
        code: "immutable_field",
      },
      {
        body: {
          ...VALID_CREATE_BODY,
          code: "http_immutable_updated",
          updated_at: "2026-01-01T00:00:00Z",
        },
        path: "updated_at",
        code: "immutable_field",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_immutable_checked", last_checked_at: null },
        path: "last_checked_at",
        code: "immutable_field",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_immutable_success", last_success_at: null },
        path: "last_success_at",
        code: "immutable_field",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_bad_url", url: "ftp://example.invalid/feed" },
        path: "url",
        code: "invalid_url",
      },
      {
        body: {
          ...VALID_CREATE_BODY,
          code: "http_manual_fetch",
          fetchConfig: { manual: true },
        },
        path: "fetchConfig.manual",
        code: "manual_not_allowed",
      },
      {
        body: {
          ...VALID_CREATE_BODY,
          code: "http_forbidden_header",
          fetchConfig: { headers: { Host: "evil.invalid" } },
        },
        path: "fetchConfig.headers.Host",
        code: "forbidden_header",
      },
      {
        body: {
          ...VALID_CREATE_BODY,
          code: "http_unknown_fetch_key",
          fetchConfig: { unknownKey: 1 },
        },
        path: "fetchConfig.unknownKey",
        code: "unknown_field",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_empty_title", title: "   " },
        path: "title",
        code: "invalid_title",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_bad_type", sourceType: "blog" },
        path: "sourceType",
        code: "invalid_source_type",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_long_note", licenseNote: "x".repeat(501) },
        path: "licenseNote",
        code: "invalid_license_note",
      },
      {
        body: { ...VALID_CREATE_BODY, code: "http_bad_code", title: "x", unknownField: "value" },
        path: "unknownField",
        code: "unknown_field",
      },
    ];

    for (const testCase of cases) {
      const { response, body, text } = await apiRequest("/api/sources", {
        method: "POST",
        headers: ownerHeaders(),
        body: testCase.body,
      });
      expect(response.status, testCase.code).toBe(400);
      expect(response.headers.get("cache-control"), testCase.code).toBe("no-store");
      expect(asRecord(body).error, testCase.code).toBe("invalid_body");
      expectIssue(body, testCase.path, testCase.code);
      for (const forbidden of [
        "stack",
        "postgres",
        "SELECT ",
        "insert into",
        "sources_no_delete",
      ]) {
        expect(text, testCase.code).not.toContain(forbidden);
      }
    }

    // None of the rejected payloads created a source.
    const rows = await db.pool.query<{ count: number }>(
      "select count(*)::int as count from sources where code like 'http_%'",
    );
    // Only the fixture sources and the two sources created in the previous test.
    expect(rows.rows[0]?.count).toBe(3 + 2);
  });

  it("lists, searches, filters and paginates sources via GET /api/sources", async () => {
    const headers = cookieHeader(sessionToken);

    const filtered = await apiRequest("/api/sources?search=http_snap_source", { headers });
    expect(filtered.response.status).toBe(200);
    expect(filtered.response.headers.get("cache-control")).toBe("no-store");
    const page = asRecord(filtered.body);
    expect(page.total).toBe(3);
    expect(page.totalPages).toBe(1);
    expect(page.query).toEqual({
      search: "http_snap_source",
      status: "all",
      page: 1,
      pageSize: 20,
    });
    const items = page.items as Array<Record<string, unknown>>;
    expect(items.map((item) => item.code)).toEqual([
      "http_snap_source_a",
      "http_snap_source_b",
      "http_snap_source_empty",
    ]);
    expect(items.map((item) => item.isActive)).toEqual([true, true, false]);
    expect(items[0]?.snapshotCount).toBe(2);
    expect(items[1]?.snapshotCount).toBe(1);
    expect(items[2]?.snapshotCount).toBe(0);
    expect(filtered.text).not.toContain(SECRET_HEADER_VALUE);
    expect(filtered.text).not.toContain("authorization");
    expect(filtered.text).not.toContain("fetch_config");

    const active = await apiRequest("/api/sources?search=http_snap_source&status=active", {
      headers,
    });
    expect(
      (asRecord(active.body).items as Array<Record<string, unknown>>).map((item) => item.code),
    ).toEqual(["http_snap_source_a", "http_snap_source_b"]);
    const inactive = await apiRequest("/api/sources?search=http_snap_source&status=inactive", {
      headers,
    });
    expect(
      (asRecord(inactive.body).items as Array<Record<string, unknown>>).map((item) => item.code),
    ).toEqual(["http_snap_source_empty"]);

    const caseInsensitive = await apiRequest("/api/sources?search=HTTP_SNAP_SOURCE", { headers });
    expect(asRecord(caseInsensitive.body).total).toBe(3);

    const createdSearch = await apiRequest("/api/sources?search=http_created_source", { headers });
    const createdItems = asRecord(createdSearch.body).items as Array<Record<string, unknown>>;
    expect(createdItems).toHaveLength(1);
    expect(createdItems[0]?.id).toBe(createdSourceId);
    expect(createdItems[0]?.isActive).toBe(false);

    const firstPage = await apiRequest("/api/sources?search=http_snap_source&pageSize=2&page=1", {
      headers,
    });
    expect(asRecord(firstPage.body).total).toBe(3);
    expect(asRecord(firstPage.body).totalPages).toBe(2);
    expect((asRecord(firstPage.body).items as Array<Record<string, unknown>>).length).toBe(2);
    const secondPage = await apiRequest("/api/sources?search=http_snap_source&pageSize=2&page=2", {
      headers,
    });
    expect(
      (asRecord(secondPage.body).items as Array<Record<string, unknown>>).map((item) => item.code),
    ).toEqual(["http_snap_source_empty"]);
    const outOfRange = await apiRequest("/api/sources?search=http_snap_source&pageSize=2&page=3", {
      headers,
    });
    expect(asRecord(outOfRange.body).total).toBe(3);
    expect(asRecord(outOfRange.body).items).toEqual([]);

    for (const queryString of [
      "status=healthy",
      "page=0",
      "page=10001",
      "page=abc",
      "pageSize=0",
      "pageSize=101",
      `search=${"x".repeat(101)}`,
    ]) {
      const { response, body } = await apiRequest(`/api/sources?${queryString}`, { headers });
      expect(response.status, queryString).toBe(400);
      expect(response.headers.get("cache-control"), queryString).toBe("no-store");
      expect(asRecord(body).error, queryString).toBe("invalid_query");
      expect(issuesOf(body).length, queryString).toBeGreaterThan(0);
    }
  });

  it("reads one source and updates editable fields including deactivate and reactivate via PATCH", async () => {
    const headers = ownerHeaders();
    const single = await apiRequest(`/api/sources/${createdSourceId}`, { headers });
    expect(single.response.status).toBe(200);
    expect(single.response.headers.get("cache-control")).toBe("no-store");
    expect(asRecord(asRecord(single.body).source)).toMatchObject({
      id: createdSourceId,
      code: "http_created_source",
      isActive: false,
    });

    const invalidId = await apiRequest("/api/sources/not-a-uuid", { headers });
    expect(invalidId.response.status).toBe(400);
    expect(invalidId.body).toEqual({ error: "invalid_id" });

    const unknownId = await apiRequest(`/api/sources/${UNKNOWN_SOURCE_ID}`, { headers });
    expect(unknownId.response.status).toBe(404);
    expect(unknownId.body).toEqual({ error: "not_found" });

    const updated = await apiRequest(`/api/sources/${createdSourceId}`, {
      method: "PATCH",
      headers,
      body: {
        title: "HTTP updated title",
        url: "https://example.invalid/http-updated",
        sourceType: "wiki",
        tier: 0,
        licenseNote: null,
        fetchConfig: { adapter: "http", timeoutMs: 9000 },
        isActive: true,
      },
    });
    expect(updated.response.status).toBe(200);
    expect(updated.response.headers.get("cache-control")).toBe("no-store");
    expect(asRecord(asRecord(updated.body).source)).toMatchObject({
      id: createdSourceId,
      code: "http_created_source",
      title: "HTTP updated title",
      url: "https://example.invalid/http-updated",
      sourceType: "wiki",
      tier: 0,
      licenseNote: null,
      isActive: true,
      fetchConfigSummary: {
        adapter: "http",
        manual: false,
        timeoutMs: 9000,
        maxResponseBytes: null,
        maxRedirects: null,
        rateLimitPerMinute: null,
        headerCount: 0,
      },
    });

    const deactivated = await apiRequest(`/api/sources/${createdSourceId}`, {
      method: "PATCH",
      headers,
      body: { isActive: false },
    });
    expect(deactivated.response.status).toBe(200);
    expect(asRecord(asRecord(deactivated.body).source).isActive).toBe(false);

    const stillReadable = await apiRequest(`/api/sources/${createdSourceId}`, { headers });
    expect(stillReadable.response.status).toBe(200);
    expect(asRecord(asRecord(stillReadable.body).source).isActive).toBe(false);

    const reactivated = await apiRequest(`/api/sources/${createdSourceId}`, {
      method: "PATCH",
      headers,
      body: { isActive: true },
    });
    expect(reactivated.response.status).toBe(200);
    expect(asRecord(asRecord(reactivated.body).source).isActive).toBe(true);

    const patchInvalidId = await apiRequest("/api/sources/not-a-uuid", {
      method: "PATCH",
      headers,
      body: { title: "Nope" },
    });
    expect(patchInvalidId.response.status).toBe(400);
    expect(patchInvalidId.body).toEqual({ error: "invalid_id" });

    const patchUnknown = await apiRequest(`/api/sources/${UNKNOWN_SOURCE_ID}`, {
      method: "PATCH",
      headers,
      body: { title: "Nobody" },
    });
    expect(patchUnknown.response.status).toBe(404);
    expect(patchUnknown.body).toEqual({ error: "not_found" });
  });

  it("rejects system fields and invalid PATCH payloads without changing the source", async () => {
    const headers = ownerHeaders();
    const before = await apiRequest(`/api/sources/${createdSourceId}`, { headers });
    const beforeSource = asRecord(asRecord(before.body).source);

    const cases: Array<{ body: Record<string, unknown>; path: string; code: string }> = [
      { body: {}, path: "", code: "empty_patch" },
      { body: { id: ids.snapSourceA }, path: "id", code: "immutable_field" },
      { body: { code: "renamed_code" }, path: "code", code: "immutable_field" },
      { body: { created_at: "2026-01-01T00:00:00Z" }, path: "created_at", code: "immutable_field" },
      { body: { updated_at: "2026-01-01T00:00:00Z" }, path: "updated_at", code: "immutable_field" },
      { body: { last_checked_at: null }, path: "last_checked_at", code: "immutable_field" },
      { body: { last_success_at: null }, path: "last_success_at", code: "immutable_field" },
      { body: { createdAt: "2026-01-01T00:00:00Z" }, path: "createdAt", code: "immutable_field" },
      { body: { updatedAt: "2026-01-01T00:00:00Z" }, path: "updatedAt", code: "immutable_field" },
      { body: { lastCheckedAt: null }, path: "lastCheckedAt", code: "immutable_field" },
      { body: { lastSuccessAt: null }, path: "lastSuccessAt", code: "immutable_field" },
      { body: { title: "Valid", id: "x" }, path: "id", code: "immutable_field" },
      { body: { tier: 9 }, path: "tier", code: "invalid_tier" },
      { body: { tier: -1 }, path: "tier", code: "invalid_tier" },
      { body: { title: "" }, path: "title", code: "invalid_title" },
      { body: { url: "https://user:pass@example.invalid/x" }, path: "url", code: "invalid_url" },
      {
        body: { sourceType: "owner_observation" },
        path: "sourceType",
        code: "reserved_source_type",
      },
      { body: { sourceType: "blog" }, path: "sourceType", code: "invalid_source_type" },
      {
        body: { fetchConfig: { manual: true } },
        path: "fetchConfig.manual",
        code: "manual_not_allowed",
      },
      { body: { fetchConfig: null }, path: "fetchConfig", code: "invalid_fetch_config" },
      { body: { isActive: "yes" }, path: "isActive", code: "invalid_is_active" },
      { body: { title: "Valid", extraField: 1 }, path: "extraField", code: "unknown_field" },
    ];
    for (const testCase of cases) {
      const { response, body } = await apiRequest(`/api/sources/${createdSourceId}`, {
        method: "PATCH",
        headers,
        body: testCase.body,
      });
      expect(response.status, testCase.code).toBe(400);
      expect(asRecord(body).error, testCase.code).toBe("invalid_body");
      expectIssue(body, testCase.path, testCase.code);
    }

    const after = await apiRequest(`/api/sources/${createdSourceId}`, { headers });
    expect(asRecord(asRecord(after.body).source)).toEqual(beforeSource);
  });

  it("protects the EXBO item source from activation or mutation through the generic registry", async () => {
    const headers = ownerHeaders();
    const before = await apiRequest("/api/sources?search=stalzone_item_database_github", {
      headers,
    });
    expect(before.response.status).toBe(200);
    const listed = asRecord(before.body);
    const items = Array.isArray(listed.items) ? listed.items : [];
    const source = items
      .map(asRecord)
      .find((item) => item.code === "stalzone_item_database_github");
    expect(source).toMatchObject({
      code: "stalzone_item_database_github",
      isActive: false,
      isProtected: true,
    });
    const detail = await apiRequest(`/api/sources/${String(source?.id)}`, { headers });
    expect(detail.response.status).toBe(200);
    const sourceRecord = asRecord(asRecord(detail.body).source);
    expect(sourceRecord).toMatchObject({
      code: "stalzone_item_database_github",
      isActive: false,
      isProtected: true,
    });

    for (const body of [
      { isActive: true },
      { url: "https://example.invalid/unreviewed" },
      { fetchConfig: { adapter: "http", rateLimitPerMinute: 600 } },
      { sourceType: "wiki" },
      { tier: 3 },
    ]) {
      const result = await apiRequest(`/api/sources/${String(source?.id)}`, {
        method: "PATCH",
        headers,
        body,
      });
      expect(result.response.status, JSON.stringify(body)).toBe(409);
      expect(result.body, JSON.stringify(body)).toEqual({ error: "protected_source" });
    }

    const after = await apiRequest(`/api/sources/${String(source?.id)}`, { headers });
    expect(asRecord(asRecord(after.body).source)).toEqual(sourceRecord);
  });

  it("protects the manual seed source from updates and does not expose physical deletion", async () => {
    const headers = ownerHeaders();
    const seedBefore = await apiRequest(`/api/sources/${seedSourceId}`, { headers });
    expect(seedBefore.response.status).toBe(200);
    const seedSource = asRecord(asRecord(seedBefore.body).source);
    expect(seedSource.code).toBe("manual_owner_observation");
    expect(seedSource.isProtected).toBe(true);

    const patches: Array<Record<string, unknown>> = [
      { title: "Hijacked seed" },
      { url: "https://example.invalid/hijack" },
      { sourceType: "official_site" },
      { tier: 0 },
      { licenseNote: null },
      { fetchConfig: { adapter: "http" } },
      { isActive: false },
      { isActive: true },
    ];
    for (const body of patches) {
      const result = await apiRequest(`/api/sources/${seedSourceId}`, {
        method: "PATCH",
        headers,
        body,
      });
      expect(result.response.status, JSON.stringify(body)).toBe(409);
      expect(result.body, JSON.stringify(body)).toEqual({ error: "protected_source" });
    }

    const seedAfter = await apiRequest(`/api/sources/${seedSourceId}`, { headers });
    expect(asRecord(asRecord(seedAfter.body).source)).toEqual(seedSource);

    // No DELETE handler is exposed for sources; physical deletion is also blocked in PostgreSQL.
    const deleteResponse = await apiRequest(`/api/sources/${createdSourceId}`, {
      method: "DELETE",
      headers,
    });
    expect(deleteResponse.response.status).toBe(405);
    const stillThere = await apiRequest(`/api/sources/${createdSourceId}`, { headers });
    expect(stillThere.response.status).toBe(200);

    let deleteError: { code?: string; message?: string } = {};
    try {
      await db.pool.query("delete from sources where id = $1", [createdSourceId]);
    } catch (error) {
      deleteError = error as { code?: string; message?: string };
    }
    expect(deleteError.code).toBe("23514");
    expect(deleteError.message).toMatch(/cannot be deleted physically/i);
  });

  it("serves read-only snapshot history with pagination, bounded previews and no IDOR", async () => {
    const headers = cookieHeader(sessionToken);

    const list = await apiRequest(`/api/sources/${ids.snapSourceA}/snapshots`, { headers });
    expect(list.response.status).toBe(200);
    expect(list.response.headers.get("cache-control")).toBe("no-store");
    const page = asRecord(list.body);
    expect(page.sourceId).toBe(ids.snapSourceA);
    expect(page.total).toBe(2);
    expect(page.totalPages).toBe(1);
    expect(page.query).toEqual({ page: 1, pageSize: 20 });
    const items = page.items as Array<Record<string, unknown>>;
    expect(items.map((item) => item.id)).toEqual([snapshotIds.a2, snapshotIds.a1]);
    expect(items[1]).toEqual({
      id: snapshotIds.a1,
      sourceId: ids.snapSourceA,
      fetchedAt: "2026-03-10T08:00:00.000Z",
      url: "https://example.invalid/http-snapshots/a1",
      httpStatus: 200,
      contentHash: "hash-http-a1",
      preview: "First snapshot text",
      previewTruncated: false,
      normalizedTextLength: 19,
      createdAt: "2026-03-10T08:00:00.000Z",
    });
    expect(items[0]).toEqual({
      id: snapshotIds.a2,
      sourceId: ids.snapSourceA,
      fetchedAt: "2026-03-11T08:00:00.000Z",
      url: "https://example.invalid/http-snapshots/a2",
      httpStatus: 304,
      contentHash: "hash-http-a2",
      preview: null,
      previewTruncated: false,
      normalizedTextLength: null,
      createdAt: "2026-03-11T08:00:00.000Z",
    });
    for (const forbidden of [
      SECRET_RAW_KEY,
      SECRET_DIFF,
      "fixture:http-snap",
      "raw_object_key",
      "rawObjectKey",
      "idempotency",
      "diff_from_previous",
      "diffFromPrevious",
    ]) {
      expect(list.text).not.toContain(forbidden);
    }

    const secondPage = await apiRequest(
      `/api/sources/${ids.snapSourceA}/snapshots?pageSize=1&page=2`,
      { headers },
    );
    expect(secondPage.response.status).toBe(200);
    expect(asRecord(secondPage.body).total).toBe(2);
    expect(asRecord(secondPage.body).totalPages).toBe(2);
    expect(
      (asRecord(secondPage.body).items as Array<Record<string, unknown>>).map((item) => item.id),
    ).toEqual([snapshotIds.a1]);
    const outOfRange = await apiRequest(
      `/api/sources/${ids.snapSourceA}/snapshots?pageSize=1&page=3`,
      { headers },
    );
    expect(asRecord(outOfRange.body).items).toEqual([]);

    const empty = await apiRequest(`/api/sources/${ids.snapSourceEmpty}/snapshots`, { headers });
    expect(empty.response.status).toBe(200);
    expect(asRecord(empty.body).total).toBe(0);
    expect(asRecord(empty.body).totalPages).toBe(0);
    expect(asRecord(empty.body).items).toEqual([]);

    const unknownSource = await apiRequest(`/api/sources/${UNKNOWN_SOURCE_ID}/snapshots`, {
      headers,
    });
    expect(unknownSource.response.status).toBe(404);
    expect(unknownSource.body).toEqual({ error: "not_found" });

    const invalidSource = await apiRequest("/api/sources/not-a-uuid/snapshots", { headers });
    expect(invalidSource.response.status).toBe(400);
    expect(invalidSource.body).toEqual({ error: "invalid_id" });

    for (const queryString of ["page=0", "pageSize=101", "page=abc"]) {
      const invalidQuery = await apiRequest(
        `/api/sources/${ids.snapSourceA}/snapshots?${queryString}`,
        { headers },
      );
      expect(invalidQuery.response.status, queryString).toBe(400);
      expect(asRecord(invalidQuery.body).error, queryString).toBe("invalid_query");
      expect(issuesOf(invalidQuery.body).length, queryString).toBeGreaterThan(0);
    }

    const detail = await apiRequest(`/api/sources/${ids.snapSourceA}/snapshots/${snapshotIds.a1}`, {
      headers,
    });
    expect(detail.response.status).toBe(200);
    expect(detail.response.headers.get("cache-control")).toBe("no-store");
    expect(asRecord(asRecord(detail.body).snapshot)).toEqual(items[1]);
    expect(detail.text).not.toContain(SECRET_RAW_KEY);
    expect(detail.text).not.toContain(SECRET_DIFF);

    // Snapshot from another source must not be readable through this sourceId.
    const foreignSnapshot = await apiRequest(
      `/api/sources/${ids.snapSourceB}/snapshots/${snapshotIds.a1}`,
      { headers },
    );
    expect(foreignSnapshot.response.status).toBe(404);
    expect(foreignSnapshot.body).toEqual({ error: "not_found" });

    const mismatchedSource = await apiRequest(
      `/api/sources/${ids.snapSourceA}/snapshots/${snapshotIds.b1}`,
      { headers },
    );
    expect(mismatchedSource.response.status).toBe(404);
    expect(mismatchedSource.body).toEqual({ error: "not_found" });

    const unknownSnapshot = await apiRequest(
      `/api/sources/${ids.snapSourceA}/snapshots/${UNKNOWN_SNAPSHOT_ID}`,
      { headers },
    );
    expect(unknownSnapshot.response.status).toBe(404);
    expect(unknownSnapshot.body).toEqual({ error: "not_found" });

    const invalidSnapshotId = await apiRequest(
      `/api/sources/${ids.snapSourceA}/snapshots/not-a-uuid`,
      { headers },
    );
    expect(invalidSnapshotId.response.status).toBe(400);
    expect(invalidSnapshotId.body).toEqual({ error: "invalid_id" });

    const invalidDetailSource = await apiRequest(
      `/api/sources/not-a-uuid/snapshots/${snapshotIds.a1}`,
      { headers },
    );
    expect(invalidDetailSource.response.status).toBe(400);
    expect(invalidDetailSource.body).toEqual({ error: "invalid_id" });

    // Snapshots are read-only through the API: no mutation handlers exist.
    for (const method of ["PATCH", "DELETE", "PUT", "POST"]) {
      const mutation = await apiRequest(
        `/api/sources/${ids.snapSourceA}/snapshots/${snapshotIds.a1}`,
        { method, headers: ownerHeaders(), body: { httpStatus: 500 } },
      );
      expect(mutation.response.status, method).toBe(405);
    }

    // Direct SQL UPDATE/DELETE are rejected by the append-only trigger.
    for (const sql of [
      "update source_snapshots set http_status = 500 where id = $1",
      "delete from source_snapshots where id = $1",
    ]) {
      let error: { code?: string; message?: string } = {};
      try {
        await db.pool.query(sql, [snapshotIds.a1]);
      } catch (caught) {
        error = caught as { code?: string; message?: string };
      }
      expect(error.code, sql).toBe("23514");
      expect(error.message, sql).toMatch(/append-only/i);
    }
    const unchanged = await apiRequest(
      `/api/sources/${ids.snapSourceA}/snapshots/${snapshotIds.a1}`,
      { headers },
    );
    expect(asRecord(asRecord(unchanged.body).snapshot).httpStatus).toBe(200);
  });
});

function issuePaths(issues: ValidationIssue[]): string[] {
  return issues.map((issue) => issue.path).sort();
}
