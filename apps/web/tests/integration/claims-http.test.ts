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
import {
  MANUAL_OWNER_OBSERVATION_CODE,
  MANUAL_OWNER_OBSERVATION_URL,
  bootstrapOwner,
  createCsrfToken,
  createSession,
} from "@stalcraft/core";
import { CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { CLAIMS_MAX_BODY_BYTES } from "../../lib/claims/api.ts";

const OWNER_EMAIL = "owner-claims-http@example.invalid";
const OWNER_PASSWORD = "Claims-Http-Password-12345";
const OWNER_DISPLAY_NAME = "Владелец claims HTTP";
const TEST_AUTH_SECRET = "claims-http-test-auth-secret-0123456789-abcdefghijklmnop";

const webDir = fileURLToPath(new URL("../..", import.meta.url));

const ids = {
  sourceA: "0199f0a0-0000-7000-8000-000000008101",
  sourceB: "0199f0a0-0000-7000-8000-000000008102",
  sourceInactive: "0199f0a0-0000-7000-8000-000000008103",
  missingSource: "0199f0a0-0000-7000-8000-000000008998",
  snapshotA: "0199f0a0-0000-7000-8000-000000008201",
  snapshotB: "0199f0a0-0000-7000-8000-000000008211",
  missingSnapshot: "0199f0a0-0000-7000-8000-000000008997",
  missingRevision: "0199f0a0-0000-7000-8000-000000008999",
  missingClaim: "0199f0a0-0000-7000-8000-000000008996",
  questRevision: "0199f0a0-0000-7000-8000-000000008401",
  itemRevision: "0199f0a0-0000-7000-8000-000000008402",
  factionRevision: "0199f0a0-0000-7000-8000-000000008403",
} as const;

const SECRET_RAW_KEY = "raw/fixture/claims-http-secret-object-key";
const SECRET_HEADER_TOKEN = "claims-http-source-header-secret";
const UNKNOWN_SOURCE_ID = ids.missingSource;

interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

interface EvidenceView {
  id: string;
  claimId: string;
  sourceId: string;
  snapshotId: string | null;
  url: string;
  quote: string | null;
  locator: string | null;
  seenAt: string;
}

interface ClaimView {
  id: string;
  claimKey: string;
  value: unknown;
  confidence: string;
  subject: { type: string; revisionId: string };
  notes: string | null;
  needsReview: boolean;
  evidenceCount: number;
  createdAt: string;
  updatedAt: string;
  evidence?: EvidenceView[];
}

let db: DbClient;
let ownerId: string;
let sessionToken: string;
let csrfToken: string;
let seedSourceId = "";
let server: ChildProcess | null = null;
let baseUrl = "";
let nextBinPath = "";
let seedRowBefore: Record<string, unknown> | null = null;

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

function expectNoStore(response: Response, path: string): void {
  expect(response.headers.get("cache-control"), path).toBe("no-store");
}

function expectSafeErrorText(text: string): void {
  const forbidden = [
    SECRET_RAW_KEY,
    SECRET_HEADER_TOKEN,
    "raw_object_key",
    "fetch_config",
    "idempotency_key",
    "claim_sources_snapshot_same_source_fk",
    "23503",
    "23514",
    "INSERT INTO",
    "insert into",
    "postgres",
    "node_modules",
    "at Object.",
    "at async",
    "stack",
  ];
  for (const fragment of forbidden) {
    expect(text, fragment).not.toContain(fragment);
  }
}

function claimOf(body: unknown): ClaimView {
  const claim = asRecord(body).claim;
  if (claim === null || typeof claim !== "object" || Array.isArray(claim)) {
    throw new Error(`Expected a claim object, got: ${JSON.stringify(body)}`);
  }
  return claim as ClaimView;
}

async function q<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await db.pool.query(text, params);
  return result.rows as T[];
}

async function q1<T extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T> {
  const rows = await q<T>(text, params);
  const row = rows[0];
  if (!row) {
    throw new Error(`Expected a row for query: ${text}`);
  }
  return row;
}

async function countOf(table: string): Promise<number> {
  const row = await q1<{ count: number }>(`select count(*)::int as count from ${table}`);
  return Number(row.count);
}

function ordinaryEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: ids.sourceA,
    snapshotId: ids.snapshotA,
    url: "https://example.invalid/claims-http-source-a#evidence",
    quote: "Synthetic fixture quote",
    locator: "fixture line 1",
    seenAt: "2026-03-10T09:00:00.000Z",
    ...overrides,
  };
}

function sourceBEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: ids.sourceB,
    snapshotId: ids.snapshotB,
    url: "https://example.invalid/claims-http-source-b#evidence",
    quote: "Synthetic source B quote",
    seenAt: "2026-03-11T09:00:00.000Z",
    ...overrides,
  };
}

function manualEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: seedSourceId,
    url: MANUAL_OWNER_OBSERVATION_URL,
    quote: "Synthetic owner observation",
    ...overrides,
  };
}

function validItemClaim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    subject: { type: "item_revision_id", revisionId: ids.itemRevision },
    claimKey: "fixture.http.item",
    value: { fixture: true, note: "synthetic" },
    ...overrides,
  };
}

function validQuestClaim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    subject: { type: "quest_revision_id", revisionId: ids.questRevision },
    claimKey: "fixture.http.quest",
    value: { fixture: true, kind: "quest" },
    ...overrides,
  };
}

function validFactionClaim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    subject: { type: "faction_revision_id", revisionId: ids.factionRevision },
    claimKey: "fixture.http.faction",
    value: { fixture: true, kind: "faction" },
    ...overrides,
  };
}

async function seedFixtures(): Promise<void> {
  // Synthetic HTTP fixtures only (example.invalid, test source codes, test slugs).
  await db.pool.query(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                          created_at, updated_at)
     values
       ($1, 'claims_http_source_a', 'Claims HTTP fixture source A',
        'https://example.invalid/claims-http-source-a', 'official_site', 1, $4::jsonb, true,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
       ($2, 'claims_http_source_b', 'Claims HTTP fixture source B',
        'https://example.invalid/claims-http-source-b', 'community_guide', 3, '{}'::jsonb, true,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
       ($3, 'claims_http_source_inactive', 'Claims HTTP fixture source inactive',
        'https://example.invalid/claims-http-source-inactive', 'wiki', 2, '{}'::jsonb, false,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')`,
    [
      ids.sourceA,
      ids.sourceB,
      ids.sourceInactive,
      JSON.stringify({ headers: { authorization: `Bearer ${SECRET_HEADER_TOKEN}` } }),
    ],
  );
  await db.pool.query(
    `insert into source_snapshots
       (id, source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text,
        idempotency_key, created_at)
     values
       ($1, $2, '2026-03-10T08:00:00.000Z', 'https://example.invalid/claims-http-source-a', 200,
        'fixture-claims-http-hash-a', $4, 'Fixture HTTP snapshot A text',
        'fixture:claims-http:snap:a', '2026-03-10T08:00:00.000Z'),
       ($3, $5, '2026-03-11T08:00:00.000Z', 'https://example.invalid/claims-http-source-b', 200,
        'fixture-claims-http-hash-b', $4, 'Fixture HTTP snapshot B text',
        'fixture:claims-http:snap:b', '2026-03-11T08:00:00.000Z')`,
    [ids.snapshotA, ids.sourceA, ids.snapshotB, SECRET_RAW_KEY, ids.sourceB],
  );

  const seed = await q1<{ id: string }>("select id from sources where code = $1", [
    MANUAL_OWNER_OBSERVATION_CODE,
  ]);
  seedSourceId = seed.id;
  seedRowBefore = await q1(
    `select code, title, url, source_type::text as source_type, tier, is_active,
            fetch_config::text as fetch_config
       from sources where id = $1`,
    [seedSourceId],
  );

  const quest = await q1<{ id: string }>(
    "insert into quests (slug, quest_type, created_at, updated_at) values ('it-claims-http-quest', 'side', now(), now()) returning id",
  );
  await q(
    `insert into quest_revisions (id, quest_id, revision_no, source_id, created_at, title)
     values ($1, $2, 1, $3, now(), 'Fixture HTTP quest')`,
    [ids.questRevision, quest.id, seedSourceId],
  );

  const item = await q1<{ id: string }>(
    "insert into items (slug, created_at) values ('it-claims-http-item', now()) returning id",
  );
  await q(
    `insert into item_revisions (id, item_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture HTTP item')`,
    [ids.itemRevision, item.id, seedSourceId],
  );

  const faction = await q1<{ id: string }>(
    "insert into factions (code, created_at, updated_at) values ('it_claims_http_faction', now(), now()) returning id",
  );
  await q(
    `insert into faction_revisions (id, faction_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture HTTP faction')`,
    [ids.factionRevision, faction.id, seedSourceId],
  );
}

describe("claims API over HTTP (Next.js 16 + PostgreSQL 18)", () => {
  let itemClaimId = "";
  let questClaimId = "";
  let factionClaimId = "";
  let manualClaimId = "";
  let limitClaimId = "";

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

  it("denies unauthenticated and invalid-session access to every claims endpoint", async () => {
    const getPaths = ["/api/claims", `/api/claims/${ids.missingClaim}`];
    for (const headers of [{}, cookieHeader("invalid-session-token")]) {
      for (const path of getPaths) {
        const { response, body } = await apiRequest(path, { headers });
        expect(response.status, path).toBe(401);
        expectNoStore(response, path);
        expect(body, path).toEqual({ error: "unauthorized" });
      }

      const create = await apiRequest("/api/claims", {
        method: "POST",
        headers: { ...headers, [CSRF_HEADER_NAME]: csrfToken },
        body: validItemClaim(),
      });
      expect(create.response.status).toBe(401);
      expectNoStore(create.response, "POST /api/claims");
      expect(create.body).toEqual({ error: "unauthorized" });

      const evidence = await apiRequest(`/api/claims/${ids.missingClaim}/evidence`, {
        method: "POST",
        headers: { ...headers, [CSRF_HEADER_NAME]: csrfToken },
        body: ordinaryEvidence(),
      });
      expect(evidence.response.status).toBe(401);
      expectNoStore(evidence.response, "POST evidence");
      expect(evidence.body).toEqual({ error: "unauthorized" });
    }
    expect(await countOf("claims")).toBe(0);
  });

  it("enforces CSRF protection on claims mutation endpoints", async () => {
    const noCsrf = await apiRequest("/api/claims", {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: validItemClaim(),
    });
    expect(noCsrf.response.status).toBe(403);
    expectNoStore(noCsrf.response, "POST /api/claims");
    expect(noCsrf.body).toEqual({ error: "csrf" });

    const badCsrf = await apiRequest("/api/claims", {
      method: "POST",
      headers: { ...cookieHeader(sessionToken), [CSRF_HEADER_NAME]: "invalid-csrf-token" },
      body: validItemClaim(),
    });
    expect(badCsrf.response.status).toBe(403);
    expect(badCsrf.body).toEqual({ error: "csrf" });

    const crossOrigin = await apiRequest("/api/claims", {
      method: "POST",
      headers: ownerHeaders({ origin: "https://evil.invalid" }),
      body: validItemClaim(),
    });
    expect(crossOrigin.response.status).toBe(403);
    expect(crossOrigin.body).toEqual({ error: "csrf" });

    const wrongBodyToken = await apiRequest("/api/claims", {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: { ...validItemClaim(), csrfToken: "invalid-body-token" },
    });
    expect(wrongBodyToken.response.status).toBe(403);
    expect(wrongBodyToken.body).toEqual({ error: "csrf" });

    // Valid CSRF token in the body field is accepted and stripped before strict validation.
    const bodyTokenAccepted = await apiRequest("/api/claims", {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: { csrfToken },
    });
    expect(bodyTokenAccepted.response.status).toBe(400);
    expect(asRecord(bodyTokenAccepted.body).error).toBe("invalid_body");
    expectIssue(bodyTokenAccepted.body, "subject", "invalid_subject");

    const evidenceNoCsrf = await apiRequest(`/api/claims/${ids.missingClaim}/evidence`, {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: ordinaryEvidence(),
    });
    expect(evidenceNoCsrf.response.status).toBe(403);
    expect(evidenceNoCsrf.body).toEqual({ error: "csrf" });

    const evidenceCrossOrigin = await apiRequest(`/api/claims/${ids.missingClaim}/evidence`, {
      method: "POST",
      headers: ownerHeaders({ origin: "https://evil.invalid" }),
      body: ordinaryEvidence(),
    });
    expect(evidenceCrossOrigin.response.status).toBe(403);
    expect(evidenceCrossOrigin.body).toEqual({ error: "csrf" });

    expect(await countOf("claims")).toBe(0);
  });

  it("validates query parameters, claim ids and rejects unsupported methods", async () => {
    const invalidQueries: Array<{ query: string; path: string; code: string }> = [
      { query: "confidence=trusted", path: "confidence", code: "invalid_confidence" },
      { query: "subjectType=bad_revision_id", path: "subjectType", code: "invalid_subject_type" },
      { query: "page=0", path: "page", code: "invalid_page" },
      { query: "page=10001", path: "page", code: "invalid_page" },
      { query: "page=abc", path: "page", code: "invalid_page" },
      { query: "pageSize=0", path: "pageSize", code: "invalid_page_size" },
      { query: "pageSize=101", path: "pageSize", code: "invalid_page_size" },
    ];
    for (const item of invalidQueries) {
      const { response, body, text } = await apiRequest(`/api/claims?${item.query}`, {
        headers: cookieHeader(sessionToken),
      });
      expect(response.status, item.query).toBe(400);
      expectNoStore(response, item.query);
      expect(asRecord(body).error, item.query).toBe("invalid_query");
      expectIssue(body, item.path, item.code);
      expectSafeErrorText(text);
    }

    for (const path of [
      "/api/claims/not-a-uuid",
      "/api/claims/0199f0a0-0000-7000-8000-00000000000g",
    ]) {
      const { response, body } = await apiRequest(path, { headers: cookieHeader(sessionToken) });
      expect(response.status, path).toBe(400);
      expectNoStore(response, path);
      expect(body, path).toEqual({ error: "invalid_id" });
    }

    const missing = await apiRequest(`/api/claims/${ids.missingClaim}`, {
      headers: cookieHeader(sessionToken),
    });
    expect(missing.response.status).toBe(404);
    expectNoStore(missing.response, "GET missing claim");
    expect(missing.body).toEqual({ error: "not_found" });

    const evidenceBadId = await apiRequest("/api/claims/not-a-uuid/evidence", {
      method: "POST",
      headers: ownerHeaders(),
      body: ordinaryEvidence(),
    });
    expect(evidenceBadId.response.status).toBe(400);
    expect(evidenceBadId.body).toEqual({ error: "invalid_id" });

    const evidenceMissingClaim = await apiRequest(`/api/claims/${ids.missingClaim}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: ordinaryEvidence(),
    });
    expect(evidenceMissingClaim.response.status).toBe(404);
    expectNoStore(evidenceMissingClaim.response, "POST evidence missing claim");
    expect(evidenceMissingClaim.body).toEqual({ error: "not_found" });

    const methodCases: Array<{ path: string; method: string; body?: unknown }> = [
      { path: "/api/claims", method: "DELETE" },
      { path: "/api/claims", method: "PUT", body: validItemClaim() },
      { path: `/api/claims/${ids.missingClaim}`, method: "PATCH", body: { notes: "nope" } },
      { path: `/api/claims/${ids.missingClaim}`, method: "DELETE" },
      { path: `/api/claims/${ids.missingClaim}/evidence`, method: "DELETE" },
      {
        path: `/api/claims/${ids.missingClaim}/evidence`,
        method: "PATCH",
        body: { quote: "nope" },
      },
      { path: `/api/claims/${ids.missingClaim}/evidence`, method: "GET" },
    ];
    for (const item of methodCases) {
      const { response } = await apiRequest(item.path, {
        method: item.method,
        headers: ownerHeaders(),
        ...(item.body === undefined ? {} : { body: item.body }),
      });
      expect(response.status, `${item.method} ${item.path}`).toBe(405);
    }
    expect(await countOf("claims")).toBe(0);
  });

  it("rejects invalid claim bodies, unknown/system fields and limits with 400", async () => {
    const createCases: Array<{
      name: string;
      body: unknown;
      path: string;
      code: string;
    }> = [
      {
        name: "empty object",
        body: {},
        path: "subject",
        code: "invalid_subject",
      },
      {
        name: "missing claimKey",
        body: { subject: { type: "item_revision_id", revisionId: ids.itemRevision }, value: 1 },
        path: "claimKey",
        code: "invalid_claim_key",
      },
      {
        name: "missing value",
        body: {
          subject: { type: "item_revision_id", revisionId: ids.itemRevision },
          claimKey: "fixture.http.a",
        },
        path: "value",
        code: "invalid_value",
      },
      {
        name: "null value",
        body: validItemClaim({ value: null }),
        path: "value",
        code: "invalid_value",
      },
      {
        name: "too large value",
        body: validItemClaim({ value: { pad: "a".repeat(8_200) } }),
        path: "value",
        code: "value_too_large",
      },
      {
        name: "bad subject type",
        body: validItemClaim({
          subject: { type: "unknown_revision_id", revisionId: ids.itemRevision },
        }),
        path: "subject.type",
        code: "invalid_subject_type",
      },
      {
        name: "bad subject revision uuid",
        body: validItemClaim({ subject: { type: "item_revision_id", revisionId: "not-a-uuid" } }),
        path: "subject.revisionId",
        code: "invalid_subject_revision_id",
      },
      {
        name: "subject extra unknown field",
        body: validItemClaim({
          subject: {
            type: "item_revision_id",
            revisionId: ids.itemRevision,
            column: "item_revision_id",
          },
        }),
        path: "subject.column",
        code: "unknown_field",
      },
      {
        name: "subject system field",
        body: validItemClaim({
          subject: { type: "item_revision_id", revisionId: ids.itemRevision, id: ids.itemRevision },
        }),
        path: "subject.id",
        code: "immutable_field",
      },
      {
        name: "zero subjects with typed top-level field",
        body: { claimKey: "fixture.http.zero", value: 1, item_revision_id: ids.itemRevision },
        path: "subject",
        code: "invalid_subject",
      },
      {
        name: "two subjects via camelCase polymorphic field",
        body: validItemClaim({ factionRevisionId: ids.factionRevision }),
        path: "factionRevisionId",
        code: "subject_field_not_allowed",
      },
      {
        name: "two subjects via snake_case polymorphic field",
        body: validItemClaim({ faction_revision_id: ids.factionRevision }),
        path: "faction_revision_id",
        code: "subject_field_not_allowed",
      },
      {
        name: "unknown top-level field",
        body: validItemClaim({ extraField: "nope" }),
        path: "extraField",
        code: "unknown_field",
      },
      {
        name: "system field verifiedAt",
        body: validItemClaim({ verifiedAt: "2026-03-10T00:00:00.000Z" }),
        path: "verifiedAt",
        code: "immutable_field",
      },
      {
        name: "system field needsReview",
        body: validItemClaim({ needsReview: true }),
        path: "needsReview",
        code: "immutable_field",
      },
      {
        name: "system field claimHistory",
        body: validItemClaim({ claimHistory: [] }),
        path: "claimHistory",
        code: "immutable_field",
      },
      {
        name: "invalid claimKey format",
        body: validItemClaim({ claimKey: "Fixture.Bad Key" }),
        path: "claimKey",
        code: "invalid_claim_key",
      },
      {
        name: "claimKey too long",
        body: validItemClaim({ claimKey: `fixture.${"a".repeat(101)}` }),
        path: "claimKey",
        code: "invalid_claim_key",
      },
      {
        name: "invalid confidence",
        body: validItemClaim({ confidence: "trusted" }),
        path: "confidence",
        code: "invalid_confidence",
      },
      {
        name: "community without evidence",
        body: validItemClaim({ confidence: "community" }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "community with ordinary evidence",
        body: validItemClaim({ confidence: "community", evidence: [ordinaryEvidence()] }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "verified_official without evidence",
        body: validItemClaim({ confidence: "verified_official" }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "verified_official with ordinary evidence",
        body: validItemClaim({ confidence: "verified_official", evidence: [ordinaryEvidence()] }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "verified_multi with two ordinary sources",
        body: validItemClaim({
          confidence: "verified_multi",
          evidence: [ordinaryEvidence(), sourceBEvidence()],
        }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "verified_multi with manual-only evidence",
        body: validItemClaim({
          confidence: "verified_multi",
          evidence: [manualEvidence()],
        }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "verified_official with manual-only evidence",
        body: validItemClaim({
          confidence: "verified_official",
          evidence: [manualEvidence()],
        }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "disputed with ordinary evidence",
        body: validItemClaim({ confidence: "disputed", evidence: [ordinaryEvidence()] }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "outdated with ordinary evidence",
        body: validItemClaim({ confidence: "outdated", evidence: [ordinaryEvidence()] }),
        path: "confidence",
        code: "confidence_review_required",
      },
      {
        name: "notes too long",
        body: validItemClaim({ notes: "n".repeat(2_001) }),
        path: "notes",
        code: "invalid_notes",
      },
      {
        name: "evidence not an array",
        body: validItemClaim({ evidence: "not-an-array" }),
        path: "evidence",
        code: "invalid_evidence",
      },
      {
        name: "too many evidence items",
        body: validItemClaim({
          evidence: Array.from({ length: 21 }, (_value, index) =>
            ordinaryEvidence({
              url: `https://example.invalid/claims-http-source-a#too-many-${index}`,
            }),
          ),
        }),
        path: "evidence",
        code: "invalid_evidence",
      },
      {
        name: "evidence missing sourceId",
        body: validItemClaim({
          evidence: [{ url: "https://example.invalid/claims-http-source-a#x" }],
        }),
        path: "evidence.0.sourceId",
        code: "invalid_source_id",
      },
      {
        name: "evidence missing url",
        body: validItemClaim({ evidence: [{ sourceId: ids.sourceA }] }),
        path: "evidence.0.url",
        code: "invalid_evidence_url",
      },
      {
        name: "evidence bad snapshotId",
        body: validItemClaim({ evidence: [ordinaryEvidence({ snapshotId: "not-a-uuid" })] }),
        path: "evidence.0.snapshotId",
        code: "invalid_snapshot_id",
      },
      {
        name: "evidence bad seenAt",
        body: validItemClaim({ evidence: [ordinaryEvidence({ seenAt: "2026-03-10 09:00" })] }),
        path: "evidence.0.seenAt",
        code: "invalid_seen_at",
      },
      {
        name: "evidence quote too long",
        body: validItemClaim({ evidence: [ordinaryEvidence({ quote: "q".repeat(4_001) })] }),
        path: "evidence.0.quote",
        code: "invalid_quote",
      },
      {
        name: "evidence locator too long",
        body: validItemClaim({ evidence: [ordinaryEvidence({ locator: "l".repeat(1_001) })] }),
        path: "evidence.0.locator",
        code: "invalid_locator",
      },
      {
        name: "evidence url too long",
        body: validItemClaim({
          evidence: [ordinaryEvidence({ url: `https://example.invalid/${"u".repeat(2_049)}` })],
        }),
        path: "evidence.0.url",
        code: "invalid_evidence_url",
      },
      {
        name: "evidence manual url without description",
        body: validItemClaim({ evidence: [manualEvidence({ quote: "   ", locator: null })] }),
        path: "evidence.0",
        code: "manual_observation_description_required",
      },
      {
        name: "evidence unknown field",
        body: validItemClaim({ evidence: [ordinaryEvidence({ extraEvidenceField: "nope" })] }),
        path: "evidence.0.extraEvidenceField",
        code: "unknown_field",
      },
      {
        name: "evidence system field",
        body: validItemClaim({ evidence: [ordinaryEvidence({ id: ids.snapshotA })] }),
        path: "evidence.0.id",
        code: "immutable_field",
      },
      {
        name: "evidence claimId system field",
        body: validItemClaim({ evidence: [ordinaryEvidence({ claimId: ids.missingClaim })] }),
        path: "evidence.0.claimId",
        code: "immutable_field",
      },
    ];

    for (const testCase of createCases) {
      const { response, body, text } = await apiRequest("/api/claims", {
        method: "POST",
        headers: ownerHeaders(),
        body: testCase.body,
      });
      expect(response.status, testCase.name).toBe(400);
      expectNoStore(response, testCase.name);
      expect(asRecord(body).error, testCase.name).toBe("invalid_body");
      expectIssue(body, testCase.path, testCase.code);
      expectSafeErrorText(text);
    }

    for (const rawBody of ["", "{", "[1,2,3]", "null", '"text"']) {
      const { response, body } = await apiRequest("/api/claims", {
        method: "POST",
        headers: ownerHeaders(),
        rawBody,
      });
      expect(response.status, rawBody).toBe(400);
      expect(asRecord(body).error, rawBody).toBe("invalid_body");
      expectIssue(body, "", "invalid_body");
    }

    // Invalid evidence POST bodies.
    const evidenceCases: Array<{
      name: string;
      body: unknown;
      path: string;
      code: string;
    }> = [
      { name: "empty evidence", body: {}, path: "sourceId", code: "invalid_source_id" },
      {
        name: "evidence bad url scheme",
        body: ordinaryEvidence({ url: "ftp://example.invalid/file" }),
        path: "url",
        code: "invalid_evidence_url",
      },
      {
        name: "evidence manual url variant",
        body: manualEvidence({ url: "manual://owner-observation-other" }),
        path: "url",
        code: "invalid_manual_url",
      },
      {
        name: "evidence unknown field",
        body: ordinaryEvidence({ surprise: true }),
        path: "surprise",
        code: "unknown_field",
      },
      {
        name: "evidence immutable field",
        body: ordinaryEvidence({ createdAt: "2026-03-10T00:00:00.000Z" }),
        path: "createdAt",
        code: "immutable_field",
      },
      {
        name: "evidence manual without description",
        body: manualEvidence({ quote: null }),
        path: "",
        code: "manual_observation_description_required",
      },
    ];
    for (const testCase of evidenceCases) {
      const { response, body, text } = await apiRequest(
        `/api/claims/${ids.missingClaim}/evidence`,
        {
          method: "POST",
          headers: ownerHeaders(),
          body: testCase.body,
        },
      );
      expect(response.status, testCase.name).toBe(400);
      expectNoStore(response, testCase.name);
      expect(asRecord(body).error, testCase.name).toBe("invalid_body");
      expectIssue(body, testCase.path, testCase.code);
      expectSafeErrorText(text);
    }

    expect(await countOf("claims")).toBe(0);
    expect(await countOf("claim_sources")).toBe(0);
  });

  it("rejects oversized request bodies with 413 payload_too_large", async () => {
    const oversized = JSON.stringify({ pad: "a".repeat(CLAIMS_MAX_BODY_BYTES) });
    const create = await apiRequest("/api/claims", {
      method: "POST",
      headers: ownerHeaders(),
      rawBody: oversized,
    });
    expect(create.response.status).toBe(413);
    expectNoStore(create.response, "oversized create");
    expect(create.body).toEqual({ error: "payload_too_large" });

    const evidence = await apiRequest(`/api/claims/${ids.missingClaim}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      rawBody: oversized,
    });
    expect(evidence.response.status).toBe(413);
    expectNoStore(evidence.response, "oversized evidence");
    expect(evidence.body).toEqual({ error: "payload_too_large" });

    const cyrillic = JSON.stringify({
      pad: "я".repeat(Math.floor(CLAIMS_MAX_BODY_BYTES / 2) + 10),
    });
    const multibyte = await apiRequest("/api/claims", {
      method: "POST",
      headers: ownerHeaders(),
      rawBody: cyrillic,
    });
    expect(multibyte.response.status).toBe(413);
    expect(multibyte.body).toEqual({ error: "payload_too_large" });

    expect(await countOf("claims")).toBe(0);
  });

  it("creates claims and returns typed details without server secrets", async () => {
    const item = await apiRequest("/api/claims", {
      method: "POST",
      headers: ownerHeaders(),
      body: validItemClaim(),
    });
    expect(item.response.status).toBe(201);
    expectNoStore(item.response, "create item claim");
    const itemClaim = claimOf(item.body);
    itemClaimId = itemClaim.id;
    expect(item.response.headers.get("location")).toBe(`/api/claims/${itemClaimId}`);
    expect(itemClaim.confidence).toBe("unconfirmed");
    expect(itemClaim.claimKey).toBe("fixture.http.item");
    expect(itemClaim.value).toEqual({ fixture: true, note: "synthetic" });
    expect(itemClaim.subject).toEqual({
      type: "item_revision_id",
      revisionId: ids.itemRevision,
    });
    expect(itemClaim.notes).toBeNull();
    expect(itemClaim.needsReview).toBe(false);
    expect(itemClaim.evidenceCount).toBe(0);
    expect(itemClaim.evidence).toEqual([]);
    expect(Object.keys(itemClaim).sort()).toEqual(
      [
        "id",
        "claimKey",
        "value",
        "confidence",
        "subject",
        "notes",
        "needsReview",
        "evidenceCount",
        "createdAt",
        "updatedAt",
        "evidence",
      ].sort(),
    );
    expect(Number.isNaN(Date.parse(itemClaim.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(itemClaim.updatedAt))).toBe(false);
    expectSafeErrorText(item.text);

    // CSRF token transported in the body field is accepted and never echoed.
    const quest = await apiRequest("/api/claims", {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: {
        ...validQuestClaim({ confidence: "unconfirmed", evidence: [ordinaryEvidence()] }),
        csrfToken,
      },
    });
    expect(quest.response.status).toBe(201);
    const questClaim = claimOf(quest.body);
    questClaimId = questClaim.id;
    expect(questClaim.confidence).toBe("unconfirmed");
    expect(questClaim.evidenceCount).toBe(1);
    expect(questClaim.evidence).toHaveLength(1);
    const questEvidence = questClaim.evidence?.[0];
    expect(questEvidence).toEqual({
      id: expect.any(String),
      claimId: questClaimId,
      sourceId: ids.sourceA,
      snapshotId: ids.snapshotA,
      url: "https://example.invalid/claims-http-source-a#evidence",
      quote: "Synthetic fixture quote",
      locator: "fixture line 1",
      seenAt: "2026-03-10T09:00:00.000Z",
    });
    expectSafeErrorText(quest.text);

    const faction = await apiRequest("/api/claims", {
      method: "POST",
      headers: ownerHeaders(),
      body: validFactionClaim({
        evidence: [ordinaryEvidence(), sourceBEvidence()],
      }),
    });
    expect(faction.response.status).toBe(201);
    const factionClaim = claimOf(faction.body);
    factionClaimId = factionClaim.id;
    expect(factionClaim.confidence).toBe("unconfirmed");
    expect(factionClaim.subject).toEqual({
      type: "faction_revision_id",
      revisionId: ids.factionRevision,
    });
    expect(factionClaim.evidenceCount).toBe(2);
    expect(factionClaim.evidence?.map((row) => row.sourceId)).toEqual([ids.sourceA, ids.sourceB]);

    const startedAt = Date.now();
    const manual = await apiRequest("/api/claims", {
      method: "POST",
      headers: ownerHeaders(),
      body: validItemClaim({
        claimKey: "fixture.http.manual",
        evidence: [manualEvidence()],
      }),
    });
    const finishedAt = Date.now();
    expect(manual.response.status).toBe(201);
    const manualClaim = claimOf(manual.body);
    manualClaimId = manualClaim.id;
    expect(manualClaim.confidence).toBe("unconfirmed");
    expect(manualClaim.evidenceCount).toBe(1);
    const manualRow = manualClaim.evidence?.[0];
    expect(manualRow?.sourceId).toBe(seedSourceId);
    expect(manualRow?.url).toBe(MANUAL_OWNER_OBSERVATION_URL);
    expect(manualRow?.snapshotId).toBeNull();
    expect(manualRow?.quote).toBe("Synthetic owner observation");
    expect(manualRow?.locator).toBeNull();
    const manualSeenAt = Date.parse(manualRow?.seenAt ?? "");
    expect(Number.isNaN(manualSeenAt)).toBe(false);
    expect(manualSeenAt).toBeGreaterThanOrEqual(startedAt - 5_000);
    expect(manualSeenAt).toBeLessThanOrEqual(finishedAt + 5_000);

    for (const text of [item.text, quest.text, faction.text, manual.text]) {
      expectSafeErrorText(text);
    }
    expect(await countOf("claims")).toBe(4);

    const unconfirmed = await apiRequest("/api/claims?confidence=unconfirmed", {
      headers: cookieHeader(sessionToken),
    });
    expect(unconfirmed.response.status).toBe(200);
    expect(asRecord(unconfirmed.body).total).toBe(4);
    expect(
      (asRecord(unconfirmed.body).items as Array<Record<string, unknown>>).every(
        (claim) => claim.confidence === "unconfirmed",
      ),
    ).toBe(true);
  });

  it("lists claims with confidence and subject filters and bounded pagination", async () => {
    // T-202 creates only unconfirmed claims; promote fixture rows directly in
    // SQL solely to exercise the confidence list filters (no API path does this).
    await q(
      "update claims set confidence = 'community', updated_at = now() where id = any($1::uuid[])",
      [[questClaimId, manualClaimId]],
    );
    await q("update claims set confidence = 'verified_multi', updated_at = now() where id = $1", [
      factionClaimId,
    ]);

    const all = await apiRequest("/api/claims", { headers: cookieHeader(sessionToken) });
    expect(all.response.status).toBe(200);
    expectNoStore(all.response, "GET /api/claims");
    const allPage = asRecord(all.body);
    expect(allPage.total).toBe(4);
    expect(allPage.totalPages).toBe(1);
    expect(allPage.query).toEqual({
      confidence: "all",
      subjectType: "all",
      page: 1,
      pageSize: 20,
    });
    expect(Number.isNaN(Date.parse(String(allPage.generatedAt)))).toBe(false);
    const allItems = allPage.items as Array<Record<string, unknown>>;
    expect(allItems).toHaveLength(4);
    for (const item of allItems) {
      expect(Object.hasOwn(item, "evidence")).toBe(false);
      expect(Object.keys(item).sort()).toEqual(
        [
          "id",
          "claimKey",
          "value",
          "confidence",
          "subject",
          "notes",
          "needsReview",
          "evidenceCount",
          "createdAt",
          "updatedAt",
        ].sort(),
      );
    }
    expectSafeErrorText(all.text);

    const community = await apiRequest("/api/claims?confidence=community", {
      headers: cookieHeader(sessionToken),
    });
    expect(community.response.status).toBe(200);
    const communityPage = asRecord(community.body);
    expect(communityPage.total).toBe(2);
    expect(communityPage.query).toEqual({
      confidence: "community",
      subjectType: "all",
      page: 1,
      pageSize: 20,
    });
    expect(
      (communityPage.items as Array<Record<string, unknown>>).every(
        (item) => item.confidence === "community",
      ),
    ).toBe(true);

    const verifiedMulti = await apiRequest("/api/claims?confidence=verified_multi", {
      headers: cookieHeader(sessionToken),
    });
    const verifiedPage = asRecord(verifiedMulti.body);
    expect(verifiedPage.total).toBe(1);
    expect((verifiedPage.items as Array<Record<string, unknown>>)[0]?.id).toBe(factionClaimId);

    const bySubject = await apiRequest("/api/claims?subjectType=faction_revision_id", {
      headers: cookieHeader(sessionToken),
    });
    const subjectPage = asRecord(bySubject.body);
    expect(subjectPage.total).toBe(1);
    expect((subjectPage.items as Array<Record<string, unknown>>)[0]?.id).toBe(factionClaimId);

    const combined = await apiRequest(
      "/api/claims?confidence=community&subjectType=quest_revision_id",
      { headers: cookieHeader(sessionToken) },
    );
    const combinedPage = asRecord(combined.body);
    expect(combinedPage.total).toBe(1);
    expect((combinedPage.items as Array<Record<string, unknown>>)[0]?.id).toBe(questClaimId);

    const seenIds: string[] = [];
    for (const pageNumber of [1, 2]) {
      const page = await apiRequest(`/api/claims?page=${pageNumber}&pageSize=2`, {
        headers: cookieHeader(sessionToken),
      });
      expect(page.response.status).toBe(200);
      const pageBody = asRecord(page.body);
      expect(pageBody.total).toBe(4);
      expect(pageBody.totalPages).toBe(2);
      expect(pageBody.query).toEqual({
        confidence: "all",
        subjectType: "all",
        page: pageNumber,
        pageSize: 2,
      });
      const items = pageBody.items as Array<Record<string, unknown>>;
      expect(items).toHaveLength(2);
      seenIds.push(...items.map((item) => String(item.id)));
    }
    expect(new Set(seenIds)).toEqual(
      new Set([itemClaimId, questClaimId, factionClaimId, manualClaimId]),
    );

    const outOfRange = await apiRequest("/api/claims?page=3&pageSize=2", {
      headers: cookieHeader(sessionToken),
    });
    expect(outOfRange.response.status).toBe(200);
    const outPage = asRecord(outOfRange.body);
    expect(outPage.total).toBe(4);
    expect(outPage.totalPages).toBe(2);
    expect(outPage.items).toEqual([]);
  });

  it("reads one claim and appends evidence without automatic confidence promotion", async () => {
    const detail = await apiRequest(`/api/claims/${itemClaimId}`, {
      headers: cookieHeader(sessionToken),
    });
    expect(detail.response.status).toBe(200);
    expectNoStore(detail.response, "GET claim detail");
    const detailClaim = claimOf(detail.body);
    expect(detailClaim.id).toBe(itemClaimId);
    expect(detailClaim.confidence).toBe("unconfirmed");
    expect(detailClaim.evidence).toEqual([]);
    expect(detailClaim.evidenceCount).toBe(0);
    expectSafeErrorText(detail.text);

    const first = await apiRequest(`/api/claims/${itemClaimId}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: ordinaryEvidence({
        url: "https://example.invalid/claims-http-source-a#extra",
        quote: "Second synthetic quote",
        seenAt: "2026-03-12T10:00:00Z",
      }),
    });
    expect(first.response.status).toBe(201);
    expectNoStore(first.response, "POST evidence");
    expect(first.response.headers.get("location")).toBe(`/api/claims/${itemClaimId}`);
    const firstClaim = claimOf(first.body);
    expect(firstClaim.confidence).toBe("unconfirmed");
    expect(firstClaim.evidenceCount).toBe(1);
    expect(firstClaim.evidence?.[0]?.seenAt).toBe("2026-03-12T10:00:00.000Z");
    expect(firstClaim.evidence?.[0]?.snapshotId).toBe(ids.snapshotA);
    expectSafeErrorText(first.text);

    const startedAt = Date.now();
    const second = await apiRequest(`/api/claims/${itemClaimId}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: ordinaryEvidence({
        snapshotId: null,
        url: "https://example.invalid/claims-http-source-a#extra-2",
        quote: "Third synthetic quote",
        seenAt: null,
      }),
    });
    const finishedAt = Date.now();
    expect(second.response.status).toBe(201);
    const secondClaim = claimOf(second.body);
    expect(secondClaim.confidence).toBe("unconfirmed");
    expect(secondClaim.evidenceCount).toBe(2);
    expect(secondClaim.evidence).toHaveLength(2);
    const secondRow = secondClaim.evidence?.[1];
    expect(secondRow?.snapshotId).toBeNull();
    const secondSeenAt = Date.parse(secondRow?.seenAt ?? "");
    expect(Number.isNaN(secondSeenAt)).toBe(false);
    expect(secondSeenAt).toBeGreaterThanOrEqual(startedAt - 5_000);
    expect(secondSeenAt).toBeLessThanOrEqual(finishedAt + 5_000);

    const reread = await apiRequest(`/api/claims/${itemClaimId}`, {
      headers: cookieHeader(sessionToken),
    });
    const rereadClaim = claimOf(reread.body);
    expect(rereadClaim.evidenceCount).toBe(2);
    expect(rereadClaim.evidence?.map((row) => row.seenAt)).toEqual([
      "2026-03-12T10:00:00.000Z",
      secondRow?.seenAt,
    ]);

    // Manual owner observation evidence requires a quote or locator; adding a second
    // manual observation keeps the existing confidence unchanged (the manual claim
    // was promoted to community by the SQL fixture in the list test).
    const manualAdd = await apiRequest(`/api/claims/${manualClaimId}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: manualEvidence({
        quote: null,
        locator: "Synthetic owner observation locator",
      }),
    });
    expect(manualAdd.response.status).toBe(201);
    const manualUpdated = claimOf(manualAdd.body);
    expect(manualUpdated.confidence).toBe("community");
    expect(manualUpdated.evidenceCount).toBe(2);
    const manualSecond = manualUpdated.evidence?.[1];
    expect(manualSecond?.quote).toBeNull();
    expect(manualSecond?.locator).toBe("Synthetic owner observation locator");
    expect(manualSecond?.url).toBe(MANUAL_OWNER_OBSERVATION_URL);
    expect(Number.isNaN(Date.parse(manualSecond?.seenAt ?? ""))).toBe(false);

    // With ordinary evidence already present, manual evidence is allowed on the
    // SQL-promoted verified_multi claim and never changes its confidence.
    const verifiedAdd = await apiRequest(`/api/claims/${factionClaimId}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: manualEvidence({ quote: "Synthetic owner observation on verified claim" }),
    });
    expect(verifiedAdd.response.status).toBe(201);
    const verifiedUpdated = claimOf(verifiedAdd.body);
    expect(verifiedUpdated.confidence).toBe("verified_multi");
    expect(verifiedUpdated.evidenceCount).toBe(3);

    const conflict = await apiRequest(`/api/claims/${manualClaimId}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: manualEvidence({ url: "https://example.invalid/not-manual" }),
    });
    expect(conflict.response.status).toBe(409);
    expect(conflict.body).toEqual({ error: "manual_source_url_mismatch" });
    expectSafeErrorText(conflict.text);

    const afterConflict = await apiRequest(`/api/claims/${manualClaimId}`, {
      headers: cookieHeader(sessionToken),
    });
    expect(claimOf(afterConflict.body).evidenceCount).toBe(2);

    expect(await countOf("claim_history")).toBe(0);
  });

  it("maps domain conflicts to 409 and rolls back failed creates atomically", async () => {
    const claimsBefore = await countOf("claims");
    const evidenceBefore = await countOf("claim_sources");

    const createConflicts: Array<{
      name: string;
      body: unknown;
      code: string;
    }> = [
      {
        name: "missing source",
        body: validItemClaim({
          claimKey: "fixture.http.rollback",
          confidence: "unconfirmed",
          evidence: [ordinaryEvidence({ sourceId: UNKNOWN_SOURCE_ID, snapshotId: null })],
        }),
        code: "source_not_found",
      },
      {
        name: "missing snapshot",
        body: validItemClaim({
          claimKey: "fixture.http.rollback",
          confidence: "unconfirmed",
          evidence: [ordinaryEvidence({ snapshotId: ids.missingSnapshot })],
        }),
        code: "snapshot_not_found",
      },
      {
        name: "snapshot belongs to another source",
        body: validItemClaim({
          claimKey: "fixture.http.rollback",
          confidence: "unconfirmed",
          evidence: [ordinaryEvidence({ snapshotId: ids.snapshotB })],
        }),
        code: "snapshot_source_mismatch",
      },
      {
        name: "missing typed revision",
        body: validItemClaim({
          claimKey: "fixture.http.rollback",
          subject: { type: "item_revision_id", revisionId: ids.missingRevision },
          confidence: "unconfirmed",
          evidence: [ordinaryEvidence()],
        }),
        code: "subject_not_found",
      },
      {
        name: "manual source with ordinary url",
        body: validItemClaim({
          claimKey: "fixture.http.rollback",
          confidence: "unconfirmed",
          evidence: [manualEvidence({ url: "https://example.invalid/not-manual" })],
        }),
        code: "manual_source_url_mismatch",
      },
      {
        name: "ordinary source with manual url",
        body: validItemClaim({
          claimKey: "fixture.http.rollback",
          confidence: "unconfirmed",
          evidence: [ordinaryEvidence({ url: MANUAL_OWNER_OBSERVATION_URL })],
        }),
        code: "manual_url_requires_manual_source",
      },
      {
        name: "second evidence fails after first evidence passed",
        body: validItemClaim({
          claimKey: "fixture.http.rollback",
          confidence: "unconfirmed",
          evidence: [
            ordinaryEvidence(),
            ordinaryEvidence({
              sourceId: UNKNOWN_SOURCE_ID,
              snapshotId: null,
              url: "https://example.invalid/claims-http-rollback-second",
            }),
          ],
        }),
        code: "source_not_found",
      },
    ];

    for (const testCase of createConflicts) {
      const { response, body, text } = await apiRequest("/api/claims", {
        method: "POST",
        headers: ownerHeaders(),
        body: testCase.body,
      });
      expect(response.status, testCase.name).toBe(409);
      expectNoStore(response, testCase.name);
      expect(body, testCase.name).toEqual({ error: testCase.code });
      expectSafeErrorText(text);
    }

    expect(await countOf("claims")).toBe(claimsBefore);
    expect(await countOf("claim_sources")).toBe(evidenceBefore);
    expect(await q("select id from claims where claim_key = 'fixture.http.rollback'")).toHaveLength(
      0,
    );

    const evidenceConflicts: Array<{
      name: string;
      body: unknown;
      code: string;
    }> = [
      {
        name: "missing source",
        body: ordinaryEvidence({ sourceId: UNKNOWN_SOURCE_ID, snapshotId: null }),
        code: "source_not_found",
      },
      {
        name: "missing snapshot",
        body: ordinaryEvidence({ snapshotId: ids.missingSnapshot }),
        code: "snapshot_not_found",
      },
      {
        name: "snapshot belongs to another source",
        body: ordinaryEvidence({ snapshotId: ids.snapshotB }),
        code: "snapshot_source_mismatch",
      },
      {
        name: "ordinary source with manual url",
        body: ordinaryEvidence({ url: MANUAL_OWNER_OBSERVATION_URL }),
        code: "manual_url_requires_manual_source",
      },
      {
        name: "manual source with ordinary url",
        body: manualEvidence({ url: "https://example.invalid/not-manual" }),
        code: "manual_source_url_mismatch",
      },
    ];
    for (const testCase of evidenceConflicts) {
      const { response, body, text } = await apiRequest(`/api/claims/${itemClaimId}/evidence`, {
        method: "POST",
        headers: ownerHeaders(),
        body: testCase.body,
      });
      expect(response.status, testCase.name).toBe(409);
      expectNoStore(response, testCase.name);
      expect(body, testCase.name).toEqual({ error: testCase.code });
      expectSafeErrorText(text);
    }

    expect(await countOf("claims")).toBe(claimsBefore);
    expect(await countOf("claim_sources")).toBe(evidenceBefore);
    const unchanged = await apiRequest(`/api/claims/${itemClaimId}`, {
      headers: cookieHeader(sessionToken),
    });
    expect(claimOf(unchanged.body).evidenceCount).toBe(2);
  });

  it("enforces the per-claim evidence limit over HTTP", async () => {
    const created = await apiRequest("/api/claims", {
      method: "POST",
      headers: ownerHeaders(),
      body: validItemClaim({ claimKey: "fixture.http.limit" }),
    });
    expect(created.response.status).toBe(201);
    const claim = claimOf(created.body);
    limitClaimId = claim.id;

    await q(
      `insert into claim_sources (claim_id, source_id, url, quote, seen_at)
       select $1, $2, 'https://example.invalid/claims-http-bulk/' || g,
              'Synthetic bulk fixture quote', now()
         from generate_series(1, 100) as g`,
      [limitClaimId, ids.sourceA],
    );
    const before = await countOf("claim_sources");

    const overflow = await apiRequest(`/api/claims/${limitClaimId}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: ordinaryEvidence({ url: "https://example.invalid/claims-http-overflow" }),
    });
    expect(overflow.response.status).toBe(409);
    expectNoStore(overflow.response, "evidence limit");
    expect(overflow.body).toEqual({ error: "evidence_limit_exceeded" });
    expectSafeErrorText(overflow.text);
    expect(await countOf("claim_sources")).toBe(before);

    const detail = await apiRequest(`/api/claims/${limitClaimId}`, {
      headers: cookieHeader(sessionToken),
    });
    expect(claimOf(detail.body).evidenceCount).toBe(100);
  });

  it("keeps the manual seed, claim_history, monitoring tables and claim_sources append-only", async () => {
    const seedRowAfter = await q1(
      `select code, title, url, source_type::text as source_type, tier, is_active,
              fetch_config::text as fetch_config
         from sources where id = $1`,
      [seedSourceId],
    );
    expect(seedRowAfter).toEqual(seedRowBefore);
    expect(seedRowAfter.code).toBe(MANUAL_OWNER_OBSERVATION_CODE);
    expect(seedRowAfter.url).toBe(MANUAL_OWNER_OBSERVATION_URL);
    expect(seedRowAfter.is_active).toBe(true);
    expect(
      await q("select id from sources where code = $1", [MANUAL_OWNER_OBSERVATION_CODE]),
    ).toHaveLength(1);

    // Fixture source configuration is never exposed or modified through claims.
    const sourceA = await q1<{ fetch_config: string }>(
      "select fetch_config::text as fetch_config from sources where id = $1",
      [ids.sourceA],
    );
    expect(sourceA.fetch_config).toContain(SECRET_HEADER_TOKEN);

    expect(await countOf("monitor_jobs")).toBe(0);
    expect(await countOf("job_runs")).toBe(0);
    expect(await countOf("claim_history")).toBe(0);

    const claimKeys = await q<{ claim_key: string }>("select claim_key from claims");
    expect(claimKeys.length).toBeGreaterThan(0);
    expect(claimKeys.every((row) => row.claim_key.startsWith("fixture.http."))).toBe(true);

    const evidenceCount = await countOf("claim_sources");
    const updateAttempt = await db.pool
      .query("update claim_sources set quote = 'tampered' where claim_id = $1", [itemClaimId])
      .then(() => null)
      .catch((error: { message?: string }) => error.message ?? "");
    expect(updateAttempt).toMatch(/append-only/);
    const deleteAttempt = await db.pool
      .query("delete from claim_sources where claim_id = $1", [itemClaimId])
      .then(() => null)
      .catch((error: { message?: string }) => error.message ?? "");
    expect(deleteAttempt).toMatch(/append-only/);
    expect(await countOf("claim_sources")).toBe(evidenceCount);
  });
});
