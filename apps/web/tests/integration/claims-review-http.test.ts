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

const OWNER_EMAIL = "owner-claims-review-http@example.invalid";
const OWNER_PASSWORD = "Claims-Review-Http-Password-12345";
const OWNER_DISPLAY_NAME = "Владелец ревью claims HTTP";
const TEST_AUTH_SECRET = "claims-review-http-test-auth-secret-0123456789-abcdefghijklmnop";

const webDir = fileURLToPath(new URL("../..", import.meta.url));

const ids = {
  sourceS0: "0199f0a0-0000-7000-8000-000000009101",
  sourceS1: "0199f0a0-0000-7000-8000-000000009102",
  sourceS2: "0199f0a0-0000-7000-8000-000000009103",
  snapshotS0: "0199f0a0-0000-7000-8000-000000009201",
  snapshotS1: "0199f0a0-0000-7000-8000-000000009202",
  snapshotS2: "0199f0a0-0000-7000-8000-000000009203",
  itemRevision: "0199f0a0-0000-7000-8000-000000009401",
  missingClaim: "0199f0a0-0000-7000-8000-000000009996",
  missingAccount: "0199f0a0-0000-7000-8000-000000009999",
} as const;

const REVIEW_SECRET_RAW_KEY = "raw/fixture/claims-review-http-secret-object-key";
const REVIEW_SECRET_HEADER_TOKEN = "claims-review-http-header-secret-token";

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
  verifiedAt?: string | null;
  verifiedBy?: string | null;
  createdAt: string;
  updatedAt: string;
  evidence?: EvidenceView[];
}

interface HistoryView {
  id: string;
  claimId: string;
  oldValue: unknown;
  newValue: unknown;
  oldConfidence: string | null;
  newConfidence: string | null;
  reason: string | null;
  changedBy: string | null;
  changedByDisplayName: string | null;
  changeEventId: string | null;
  createdAt: string;
}

let db: DbClient;
let ownerId: string;
let sessionToken: string;
let csrfToken: string;
let seedSourceId = "";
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

function expectNoStore(response: Response, label: string): void {
  expect(response.headers.get("cache-control"), label).toBe("no-store");
}

function expectSafeText(text: string): void {
  const forbidden = [
    REVIEW_SECRET_RAW_KEY,
    REVIEW_SECRET_HEADER_TOKEN,
    "raw_object_key",
    "fetch_config",
    "secretHeader",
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

function historyOf(body: unknown): HistoryView {
  const history = asRecord(body).history;
  if (history === null || typeof history !== "object" || Array.isArray(history)) {
    throw new Error(`Expected a history object, got: ${JSON.stringify(body)}`);
  }
  return history as HistoryView;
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

async function countsFor(claimId: string): Promise<{ history: number; audit: number }> {
  const history = await q1<{ count: number }>(
    "select count(*)::int as count from claim_history where claim_id = $1",
    [claimId],
  );
  const audit = await q1<{ count: number }>(
    "select count(*)::int as count from audit_log where entity_type = 'claim' and entity_id = $1",
    [claimId],
  );
  return { history: Number(history.count), audit: Number(audit.count) };
}

async function claimRow(claimId: string): Promise<{
  confidence: string;
  verified_at: string | null;
  verified_by: string | null;
  needs_review: boolean;
  needs_review_reason: string | null;
  needs_review_at: string | null;
  needs_review_change_event_id: string | null;
  value: unknown;
}> {
  return q1(
    `select confidence::text as confidence,
            verified_at::text as verified_at,
            verified_by,
            needs_review,
            needs_review_reason,
            needs_review_at::text as needs_review_at,
            needs_review_change_event_id,
            value
       from claims where id = $1`,
    [claimId],
  );
}

function s0Evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: ids.sourceS0,
    snapshotId: ids.snapshotS0,
    url: "https://example.invalid/claims-review-s0#evidence",
    quote: "Synthetic review fixture S0 quote",
    locator: "fixture review locator s0",
    seenAt: "2026-03-12T09:00:00.000Z",
    ...overrides,
  };
}

function s1Evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: ids.sourceS1,
    snapshotId: ids.snapshotS1,
    url: "https://example.invalid/claims-review-s1#evidence",
    quote: "Synthetic review fixture S1 quote",
    locator: "fixture review locator s1",
    seenAt: "2026-03-12T09:05:00.000Z",
    ...overrides,
  };
}

function s2Evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: ids.sourceS2,
    snapshotId: ids.snapshotS2,
    url: "https://example.invalid/claims-review-s2#evidence",
    quote: "Synthetic review fixture S2 quote",
    locator: "fixture review locator s2",
    seenAt: "2026-03-12T09:10:00.000Z",
    ...overrides,
  };
}

function manualEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: seedSourceId,
    url: MANUAL_OWNER_OBSERVATION_URL,
    quote: "Synthetic review owner observation",
    ...overrides,
  };
}

function reviewBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    decision: "confirm",
    confidence: "verified_official",
    reason: "Synthetic review decision: fixture evidence checked against criteria.",
    evidenceIds: [],
    criteriaConfirmed: true,
    independenceConfirmed: false,
    noContradictionConfirmed: false,
    gameChangeConfirmed: false,
    ...overrides,
  };
}

/**
 * Minimal review payload that passes validation without evidence: used for
 * route-level checks (CSRF, unknown claim) where the request must reach the
 * domain layer instead of failing body validation with 400.
 */
function minimalValidReviewBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    decision: "reject",
    confidence: "unconfirmed",
    reason: "Synthetic review rejection: minimal valid payload for route checks.",
    evidenceIds: [],
    criteriaConfirmed: false,
    independenceConfirmed: false,
    noContradictionConfirmed: false,
    gameChangeConfirmed: false,
    ...overrides,
  };
}

async function createClaim(
  claimKey: string,
  evidence: Record<string, unknown>[],
): Promise<ClaimView> {
  const { response, body, text } = await apiRequest("/api/claims", {
    method: "POST",
    headers: ownerHeaders(),
    body: {
      subject: { type: "item_revision_id", revisionId: ids.itemRevision },
      claimKey,
      value: { fixture: true, claimKey },
      evidence,
    },
  });
  expect(response.status, text).toBe(201);
  expectNoStore(response, "POST /api/claims");
  return claimOf(body);
}

function evidenceIdsOf(claim: ClaimView): string[] {
  return (claim.evidence ?? []).map((item) => item.id);
}

async function seedFixtures(): Promise<void> {
  // Synthetic HTTP fixtures only (example.invalid, test source codes, test slugs).
  await db.pool.query(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                          created_at, updated_at)
     values
       ($1, 'claims_review_http_s0', 'Claims review HTTP fixture S0',
        'https://example.invalid/claims-review-s0', 'official_site', 0, $4::jsonb, true,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
       ($2, 'claims_review_http_s1', 'Claims review HTTP fixture S1',
        'https://example.invalid/claims-review-s1', 'official_site', 1, '{}'::jsonb, true,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
       ($3, 'claims_review_http_s2', 'Claims review HTTP fixture S2',
        'https://example.invalid/claims-review-s2', 'community_guide', 2, '{}'::jsonb, true,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')`,
    [
      ids.sourceS0,
      ids.sourceS1,
      ids.sourceS2,
      JSON.stringify({ headers: { authorization: `Bearer ${REVIEW_SECRET_HEADER_TOKEN}` } }),
    ],
  );
  await db.pool.query(
    `insert into source_snapshots
       (id, source_id, fetched_at, url, http_status, content_hash, raw_object_key, normalized_text,
        idempotency_key, created_at)
     values
       ($1, $4, '2026-03-10T08:00:00.000Z', 'https://example.invalid/claims-review-s0', 200,
        'fixture-review-hash-s0', $7, 'Fixture review snapshot S0 text',
        'fixture:claims-review:snap:s0', '2026-03-10T08:00:00.000Z'),
       ($2, $5, '2026-03-10T08:05:00.000Z', 'https://example.invalid/claims-review-s1', 200,
        'fixture-review-hash-s1', $7, 'Fixture review snapshot S1 text',
        'fixture:claims-review:snap:s1', '2026-03-10T08:05:00.000Z'),
       ($3, $6, '2026-03-10T08:10:00.000Z', 'https://example.invalid/claims-review-s2', 200,
        'fixture-review-hash-s2', $7, 'Fixture review snapshot S2 text',
        'fixture:claims-review:snap:s2', '2026-03-10T08:10:00.000Z')`,
    [
      ids.snapshotS0,
      ids.snapshotS1,
      ids.snapshotS2,
      ids.sourceS0,
      ids.sourceS1,
      ids.sourceS2,
      REVIEW_SECRET_RAW_KEY,
    ],
  );

  const seed = await q1<{ id: string }>("select id from sources where code = $1", [
    MANUAL_OWNER_OBSERVATION_CODE,
  ]);
  seedSourceId = seed.id;

  const item = await q1<{ id: string }>(
    "insert into items (slug, created_at) values ('it-claims-review-http-item', now()) returning id",
  );
  await q(
    `insert into item_revisions (id, item_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture review item')`,
    [ids.itemRevision, item.id, seedSourceId],
  );
}

describe("claims review, history and audit API over HTTP (T-203)", () => {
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

  it("denies unauthenticated and invalid-session access to review and history endpoints", async () => {
    for (const headers of [{}, cookieHeader("invalid-session-token")]) {
      const review = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
        method: "POST",
        headers: { ...headers, [CSRF_HEADER_NAME]: csrfToken },
        body: reviewBody(),
      });
      expect(review.response.status).toBe(401);
      expectNoStore(review.response, "POST review");
      expect(review.body).toEqual({ error: "unauthorized" });

      const history = await apiRequest(`/api/claims/${ids.missingClaim}/history`, { headers });
      expect(history.response.status).toBe(401);
      expectNoStore(history.response, "GET history");
      expect(history.body).toEqual({ error: "unauthorized" });
    }
    expect(await countOf("claims")).toBe(0);
    expect(await countOf("claim_history")).toBe(0);
    expect(await countOf("audit_log")).toBe(0);
  });

  it("enforces CSRF protection on the review endpoint", async () => {
    const noCsrf = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: reviewBody(),
    });
    expect(noCsrf.response.status).toBe(403);
    expectNoStore(noCsrf.response, "review no csrf");
    expect(noCsrf.body).toEqual({ error: "csrf" });

    const badCsrf = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: { ...cookieHeader(sessionToken), [CSRF_HEADER_NAME]: "invalid-csrf-token" },
      body: reviewBody(),
    });
    expect(badCsrf.response.status).toBe(403);
    expect(badCsrf.body).toEqual({ error: "csrf" });

    const crossOrigin = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: ownerHeaders({ origin: "https://evil.invalid" }),
      body: reviewBody(),
    });
    expect(crossOrigin.response.status).toBe(403);
    expect(crossOrigin.body).toEqual({ error: "csrf" });

    const wrongBodyToken = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: { ...reviewBody(), csrfToken: "invalid-body-token" },
    });
    expect(wrongBodyToken.response.status).toBe(403);
    expect(wrongBodyToken.body).toEqual({ error: "csrf" });

    // A valid CSRF token in the body field passes CSRF and reaches the domain layer.
    const bodyTokenAccepted = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: { ...minimalValidReviewBody(), csrfToken },
    });
    expect(bodyTokenAccepted.response.status).toBe(404);
    expectNoStore(bodyTokenAccepted.response, "review body token");
    expect(bodyTokenAccepted.body).toEqual({ error: "not_found" });

    expect(await countOf("claim_history")).toBe(0);
    expect(await countOf("audit_log")).toBe(0);
  });

  it("validates claim ids, query parameters, body size and unsupported methods", async () => {
    const badIdReview = await apiRequest("/api/claims/not-a-uuid/review", {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody(),
    });
    expect(badIdReview.response.status).toBe(400);
    expectNoStore(badIdReview.response, "bad id review");
    expect(badIdReview.body).toEqual({ error: "invalid_id" });

    const missingReview = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: minimalValidReviewBody(),
    });
    expect(missingReview.response.status).toBe(404);
    expectNoStore(missingReview.response, "missing review");
    expect(missingReview.body).toEqual({ error: "not_found" });

    const badIdHistory = await apiRequest("/api/claims/not-a-uuid/history", {
      headers: cookieHeader(sessionToken),
    });
    expect(badIdHistory.response.status).toBe(400);
    expectNoStore(badIdHistory.response, "bad id history");
    expect(badIdHistory.body).toEqual({ error: "invalid_id" });

    const missingHistory = await apiRequest(`/api/claims/${ids.missingClaim}/history`, {
      headers: cookieHeader(sessionToken),
    });
    expect(missingHistory.response.status).toBe(404);
    expectNoStore(missingHistory.response, "missing history");
    expect(missingHistory.body).toEqual({ error: "not_found" });

    const invalidQueries: Array<{ query: string; path: string; code: string }> = [
      { query: "page=0", path: "page", code: "invalid_page" },
      { query: "page=10001", path: "page", code: "invalid_page" },
      { query: "page=abc", path: "page", code: "invalid_page" },
      { query: "pageSize=0", path: "pageSize", code: "invalid_page_size" },
      { query: "pageSize=101", path: "pageSize", code: "invalid_page_size" },
      { query: "pageSize=abc", path: "pageSize", code: "invalid_page_size" },
    ];
    for (const item of invalidQueries) {
      const result = await apiRequest(`/api/claims/${ids.missingClaim}/history?${item.query}`, {
        headers: cookieHeader(sessionToken),
      });
      expect(result.response.status, item.query).toBe(400);
      expectNoStore(result.response, item.query);
      expect(asRecord(result.body).error, item.query).toBe("invalid_query");
      expectIssue(result.body, item.path, item.code);
      expectSafeText(result.text);
    }

    const invalidJson = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      rawBody: "{",
    });
    expect(invalidJson.response.status).toBe(400);
    expect(asRecord(invalidJson.body).error).toBe("invalid_body");

    const arrayBody = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: [reviewBody()],
    });
    expect(arrayBody.response.status).toBe(400);
    expect(asRecord(arrayBody.body).error).toBe("invalid_body");

    const oversized = await apiRequest(`/api/claims/${ids.missingClaim}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: { ...reviewBody(), reason: "a".repeat(300 * 1024) },
    });
    expect(oversized.response.status).toBe(413);
    expectNoStore(oversized.response, "oversized review");
    expect(oversized.body).toEqual({ error: "payload_too_large" });

    const methodCases: Array<{ path: string; method: string; body?: unknown }> = [
      { path: `/api/claims/${ids.missingClaim}/review`, method: "GET" },
      { path: `/api/claims/${ids.missingClaim}/review`, method: "PUT", body: reviewBody() },
      { path: `/api/claims/${ids.missingClaim}/review`, method: "DELETE" },
      { path: `/api/claims/${ids.missingClaim}/history`, method: "POST", body: reviewBody() },
      { path: `/api/claims/${ids.missingClaim}/history`, method: "DELETE" },
    ];
    for (const item of methodCases) {
      const result = await apiRequest(item.path, {
        method: item.method,
        headers: ownerHeaders(),
        ...(item.body === undefined ? {} : { body: item.body }),
      });
      expect(result.response.status, `${item.method} ${item.path}`).toBe(405);
    }
    expect(await countOf("claim_history")).toBe(0);
    expect(await countOf("audit_log")).toBe(0);
  });

  it("rejects bad bodies, missing reasons and client-supplied reviewer/system fields with 400", async () => {
    const claim = await createClaim("fixture.review.http.badbody", [s0Evidence()]);
    const evidenceId = evidenceIdsOf(claim)[0]!;
    const originalValue = claim.value;

    const cases: Array<{
      name: string;
      body: Record<string, unknown>;
      path: string;
      code: string;
    }> = [
      {
        name: "empty reason",
        body: reviewBody({ reason: "" }),
        path: "reason",
        code: "review_reason_required",
      },
      {
        name: "whitespace reason",
        body: reviewBody({ reason: "           " }),
        path: "reason",
        code: "review_reason_required",
      },
      {
        name: "short reason",
        body: reviewBody({ reason: "short" }),
        path: "reason",
        code: "review_reason_required",
      },
      {
        name: "long reason",
        body: reviewBody({ reason: "я".repeat(2001) }),
        path: "reason",
        code: "review_reason_too_long",
      },
      {
        name: "invalid decision",
        body: reviewBody({ decision: "approve" }),
        path: "decision",
        code: "invalid_decision",
      },
      {
        name: "invalid confidence",
        body: reviewBody({ confidence: "trusted" }),
        path: "confidence",
        code: "invalid_confidence",
      },
      {
        name: "decision/confidence mismatch: reject with verified_official",
        body: reviewBody({
          decision: "reject",
          confidence: "verified_official",
          evidenceIds: [evidenceId],
          criteriaConfirmed: true,
        }),
        path: "confidence",
        code: "decision_confidence_mismatch",
      },
      {
        name: "decision/confidence mismatch: dispute with community",
        body: reviewBody({
          decision: "dispute",
          confidence: "community",
          evidenceIds: [evidenceId],
          criteriaConfirmed: true,
          noContradictionConfirmed: true,
        }),
        path: "confidence",
        code: "decision_confidence_mismatch",
      },
      {
        name: "decision/confidence mismatch: mark_outdated with verified_multi",
        body: reviewBody({
          decision: "mark_outdated",
          confidence: "verified_multi",
          evidenceIds: [evidenceId],
          criteriaConfirmed: true,
          independenceConfirmed: true,
          noContradictionConfirmed: true,
          gameChangeConfirmed: true,
        }),
        path: "confidence",
        code: "decision_confidence_mismatch",
      },
      {
        name: "confirm without evidence",
        body: reviewBody({ evidenceIds: [], criteriaConfirmed: true }),
        path: "evidenceIds",
        code: "review_evidence_required",
      },
      {
        name: "confirm without criteria confirmation",
        body: reviewBody({ evidenceIds: [evidenceId], criteriaConfirmed: false }),
        path: "criteriaConfirmed",
        code: "review_confirmation_required",
      },
      {
        name: "multi without independence confirmation",
        body: reviewBody({
          confidence: "verified_multi",
          evidenceIds: [evidenceId],
          criteriaConfirmed: true,
          independenceConfirmed: false,
          noContradictionConfirmed: true,
        }),
        path: "independenceConfirmed",
        code: "independence_confirmation_required",
      },
      {
        name: "multi without no-contradiction confirmation",
        body: reviewBody({
          confidence: "verified_multi",
          evidenceIds: [evidenceId],
          criteriaConfirmed: true,
          independenceConfirmed: true,
          noContradictionConfirmed: false,
        }),
        path: "noContradictionConfirmed",
        code: "no_contradiction_confirmation_required",
      },
      {
        name: "community without no-contradiction confirmation",
        body: reviewBody({
          confidence: "community",
          evidenceIds: [evidenceId],
          criteriaConfirmed: true,
          noContradictionConfirmed: false,
        }),
        path: "noContradictionConfirmed",
        code: "no_contradiction_confirmation_required",
      },
      {
        name: "dispute with fewer than two evidence rows",
        body: reviewBody({
          decision: "dispute",
          confidence: "disputed",
          evidenceIds: [evidenceId],
          criteriaConfirmed: false,
        }),
        path: "evidenceIds",
        code: "review_evidence_required",
      },
      {
        name: "outdated without game-change confirmation",
        body: reviewBody({
          decision: "mark_outdated",
          confidence: "outdated",
          evidenceIds: [],
          criteriaConfirmed: false,
          gameChangeConfirmed: false,
        }),
        path: "gameChangeConfirmed",
        code: "game_change_confirmation_required",
      },
      {
        name: "invalid evidence uuid",
        body: reviewBody({ evidenceIds: ["not-a-uuid"] }),
        path: "evidenceIds.0",
        code: "invalid_evidence_id",
      },
      {
        name: "duplicate evidence ids",
        body: reviewBody({ evidenceIds: [evidenceId, evidenceId] }),
        path: "evidenceIds",
        code: "duplicate_evidence_id",
      },
      {
        name: "null value override",
        body: reviewBody({ evidenceIds: [evidenceId], value: null }),
        path: "value",
        code: "invalid_value",
      },
      {
        name: "oversized value override",
        body: reviewBody({ evidenceIds: [evidenceId], value: { pad: "a".repeat(8200) } }),
        path: "value",
        code: "value_too_large",
      },
      {
        name: "unknown field",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), foo: "bar" },
        path: "foo",
        code: "unknown_field",
      },
      {
        name: "client-supplied reviewerId",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), reviewerId: ids.missingAccount },
        path: "reviewerId",
        code: "immutable_field",
      },
      {
        name: "client-supplied changedBy",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), changedBy: ownerId },
        path: "changedBy",
        code: "immutable_field",
      },
      {
        name: "client-supplied verifiedBy",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), verifiedBy: ownerId },
        path: "verifiedBy",
        code: "immutable_field",
      },
      {
        name: "client-supplied verifiedAt",
        body: {
          ...reviewBody({ evidenceIds: [evidenceId] }),
          verifiedAt: "2026-03-12T00:00:00.000Z",
        },
        path: "verifiedAt",
        code: "immutable_field",
      },
      {
        name: "client-supplied claimId",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), claimId: claim.id },
        path: "claimId",
        code: "immutable_field",
      },
      {
        name: "client-supplied requestId",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), requestId: "fixture-request" },
        path: "requestId",
        code: "immutable_field",
      },
      {
        name: "client-supplied auditLog",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), auditLog: [] },
        path: "auditLog",
        code: "immutable_field",
      },
      {
        name: "client-supplied changeEventId",
        body: { ...reviewBody({ evidenceIds: [evidenceId] }), changeEventId: ids.missingClaim },
        path: "changeEventId",
        code: "immutable_field",
      },
    ];

    for (const item of cases) {
      const result = await apiRequest(`/api/claims/${claim.id}/review`, {
        method: "POST",
        headers: ownerHeaders(),
        body: item.body,
      });
      expect(result.response.status, item.name).toBe(400);
      expectNoStore(result.response, item.name);
      expect(asRecord(result.body).error, item.name).toBe("invalid_body");
      expectIssue(result.body, item.path, item.code);
      expectSafeText(result.text);
    }

    const row = await claimRow(claim.id);
    expect(row.confidence).toBe("unconfirmed");
    expect(row.verified_at).toBeNull();
    expect(row.verified_by).toBeNull();
    expect(row.value).toEqual(originalValue);
    expect(await countsFor(claim.id)).toEqual({ history: 0, audit: 0 });
  });

  it("returns stable 409 policy errors without partial writes", async () => {
    const s1Only = await createClaim("fixture.review.http.s1only", [s1Evidence()]);
    const s1OnlyEvidenceId = evidenceIdsOf(s1Only)[0]!;
    const s1Official = await apiRequest(`/api/claims/${s1Only.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({ evidenceIds: [s1OnlyEvidenceId] }),
    });
    expect(s1Official.response.status).toBe(409);
    expectNoStore(s1Official.response, "s1 official");
    expect(s1Official.body).toEqual({ error: "confidence_policy_failed" });
    expectSafeText(s1Official.text);

    const s0Only = await createClaim("fixture.review.http.s0only", [s0Evidence()]);
    const s0EvidenceId = evidenceIdsOf(s0Only)[0]!;
    const s0Community = await apiRequest(`/api/claims/${s0Only.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "community",
        evidenceIds: [s0EvidenceId],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
    });
    expect(s0Community.response.status).toBe(409);
    expect(s0Community.body).toEqual({ error: "confidence_policy_failed" });

    const crossClaim = await apiRequest(`/api/claims/${s0Only.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({ evidenceIds: [s1OnlyEvidenceId] }),
    });
    expect(crossClaim.response.status).toBe(409);
    expect(crossClaim.body).toEqual({ error: "evidence_not_found" });

    const sameSource = await createClaim("fixture.review.http.samesource", [
      s1Evidence({ url: "https://example.invalid/claims-review-s1#a" }),
      s1Evidence({ url: "https://example.invalid/claims-review-s1#b" }),
    ]);
    const sameSourceEvidenceIds = evidenceIdsOf(sameSource);
    expect(sameSourceEvidenceIds).toHaveLength(2);
    const multiSameSource = await apiRequest(`/api/claims/${sameSource.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "verified_multi",
        evidenceIds: sameSourceEvidenceIds,
        criteriaConfirmed: true,
        independenceConfirmed: true,
        noContradictionConfirmed: true,
      }),
    });
    expect(multiSameSource.response.status).toBe(409);
    expect(multiSameSource.body).toEqual({ error: "confidence_policy_failed" });

    const disputeSameSource = await apiRequest(`/api/claims/${sameSource.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        decision: "dispute",
        confidence: "disputed",
        evidenceIds: sameSourceEvidenceIds,
        criteriaConfirmed: false,
        noContradictionConfirmed: false,
      }),
    });
    expect(disputeSameSource.response.status).toBe(409);
    expect(disputeSameSource.body).toEqual({ error: "confidence_policy_failed" });

    const manualOnly = await createClaim("fixture.review.http.manualonly", [manualEvidence()]);
    const manualEvidenceId = evidenceIdsOf(manualOnly)[0]!;
    const manualOfficial = await apiRequest(`/api/claims/${manualOnly.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({ evidenceIds: [manualEvidenceId] }),
    });
    expect(manualOfficial.response.status).toBe(409);
    expect(manualOfficial.body).toEqual({ error: "manual_only_confidence" });

    const manualMulti = await apiRequest(`/api/claims/${manualOnly.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "verified_multi",
        evidenceIds: [manualEvidenceId],
        criteriaConfirmed: true,
        independenceConfirmed: true,
        noContradictionConfirmed: true,
      }),
    });
    expect(manualMulti.response.status).toBe(409);
    expect(manualMulti.body).toEqual({ error: "manual_only_confidence" });

    const noEvidence = await createClaim("fixture.review.http.noevidence", []);
    // Validation requires explicit evidenceIds for confirming decisions; an
    // evidence id that does not belong to a claim without evidence is rejected
    // by the service as evidence_not_found.
    const noEvidenceConfirm = await apiRequest(`/api/claims/${noEvidence.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "community",
        evidenceIds: [ids.missingAccount],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
    });
    expect(noEvidenceConfirm.response.status).toBe(409);
    expect(noEvidenceConfirm.body).toEqual({ error: "evidence_not_found" });

    const noEvidenceWithoutIds = await apiRequest(`/api/claims/${noEvidence.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "community",
        evidenceIds: [],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
      }),
    });
    expect(noEvidenceWithoutIds.response.status).toBe(400);
    expect(asRecord(noEvidenceWithoutIds.body).error).toBe("invalid_body");
    expectIssue(noEvidenceWithoutIds.body, "evidenceIds", "review_evidence_required");

    for (const claimId of [s1Only.id, s0Only.id, sameSource.id, manualOnly.id, noEvidence.id]) {
      const row = await claimRow(claimId);
      expect(row.confidence, claimId).toBe("unconfirmed");
      expect(row.verified_at, claimId).toBeNull();
      expect(row.verified_by, claimId).toBeNull();
      expect(await countsFor(claimId), claimId).toEqual({ history: 0, audit: 0 });
    }
  });

  it("reviews a claim atomically with history and audit, then lists sequential history", async () => {
    const claim = await createClaim("fixture.review.http.official", [s0Evidence()]);
    const s0EvidenceId = evidenceIdsOf(claim)[0]!;
    const originalValue = claim.value;
    const newValue = { fixture: true, claimKey: claim.claimKey, tier: "legendary" };
    const officialReason = "Synthetic official review: S0 fixture evidence checked and confirmed.";

    const first = await apiRequest(`/api/claims/${claim.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        evidenceIds: [s0EvidenceId],
        criteriaConfirmed: true,
        value: newValue,
        reason: officialReason,
      }),
    });
    expect(first.response.status, first.text).toBe(200);
    expectNoStore(first.response, "successful review");
    expectSafeText(first.text);

    const reviewed = claimOf(first.body);
    expect(reviewed.id).toBe(claim.id);
    expect(reviewed.confidence).toBe("verified_official");
    expect(reviewed.value).toEqual(newValue);
    expect(reviewed.needsReview).toBe(false);
    expect(typeof reviewed.verifiedAt).toBe("string");
    expect(reviewed.verifiedAt).not.toBeNull();
    expect(reviewed.verifiedBy).toBe(ownerId);
    expect(reviewed.evidence).toHaveLength(1);
    expect(reviewed.evidence?.[0]?.id).toBe(s0EvidenceId);

    const firstHistory = historyOf(first.body);
    expect(firstHistory.claimId).toBe(claim.id);
    expect(firstHistory.oldConfidence).toBe("unconfirmed");
    expect(firstHistory.newConfidence).toBe("verified_official");
    expect(firstHistory.oldValue).toEqual(originalValue);
    expect(firstHistory.newValue).toEqual(newValue);
    expect(firstHistory.reason).toBe(officialReason);
    expect(firstHistory.changedBy).toBe(ownerId);
    expect(firstHistory.changedByDisplayName).toBe(OWNER_DISPLAY_NAME);
    expect(firstHistory.changeEventId).toBeNull();
    expect(Number.isNaN(Date.parse(firstHistory.createdAt))).toBe(false);

    const afterFirst = await claimRow(claim.id);
    expect(afterFirst.confidence).toBe("verified_official");
    expect(afterFirst.verified_by).toBe(ownerId);
    expect(afterFirst.verified_at).not.toBeNull();
    expect(afterFirst.value).toEqual(newValue);

    const historyRows = await q<{
      id: string;
      old_confidence: string;
      new_confidence: string;
      reason: string;
      changed_by: string;
      change_event_id: string | null;
    }>(
      `select id, old_confidence::text as old_confidence, new_confidence::text as new_confidence,
              reason, changed_by, change_event_id
         from claim_history where claim_id = $1`,
      [claim.id],
    );
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]).toMatchObject({
      id: firstHistory.id,
      old_confidence: "unconfirmed",
      new_confidence: "verified_official",
      reason: officialReason,
      changed_by: ownerId,
      change_event_id: null,
    });

    const auditRows = await q<{
      actor_account_id: string | null;
      action: string;
      entity_type: string;
      entity_id: string | null;
      request_id: string | null;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      before_text: string;
      after_text: string;
    }>(
      `select actor_account_id, action, entity_type, entity_id, request_id, before, after,
              before::text as before_text, after::text as after_text
         from audit_log where entity_type = 'claim' and entity_id = $1`,
      [claim.id],
    );
    expect(auditRows).toHaveLength(1);
    const audit = auditRows[0]!;
    expect(audit.actor_account_id).toBe(ownerId);
    expect(audit.action).toBe("claim.reviewed");
    expect(audit.entity_type).toBe("claim");
    expect(audit.entity_id).toBe(claim.id);
    expect(audit.request_id).toBeNull();
    expect(audit.before).toMatchObject({
      claimKey: claim.claimKey,
      value: originalValue,
      confidence: "unconfirmed",
      verifiedAt: null,
      verifiedBy: null,
      needsReview: false,
    });
    expect(audit.after).toMatchObject({
      claimKey: claim.claimKey,
      decision: "confirm",
      value: newValue,
      confidence: "verified_official",
      verifiedBy: ownerId,
      needsReview: false,
      clearNeedsReview: false,
      reviewedEvidenceIds: [s0EvidenceId],
      reviewedSourceIds: [ids.sourceS0],
      reason: officialReason,
      valueChanged: true,
      confirmations: {
        criteriaConfirmed: true,
        independenceConfirmed: false,
        noContradictionConfirmed: false,
        gameChangeConfirmed: false,
      },
    });
    expect(JSON.stringify(audit.after.confirmations)).toContain("criteriaConfirmed");
    expectSafeText(audit.before_text);
    expectSafeText(audit.after_text);

    // GET /api/claims/[id] reflects the new status.
    const fetched = await apiRequest(`/api/claims/${claim.id}`, {
      headers: cookieHeader(sessionToken),
    });
    expect(fetched.response.status).toBe(200);
    expectNoStore(fetched.response, "GET claim after review");
    expect(claimOf(fetched.body).confidence).toBe("verified_official");

    // Add an S2 evidence row, then dispute with two conflicting sources.
    const addEvidence = await apiRequest(`/api/claims/${claim.id}/evidence`, {
      method: "POST",
      headers: ownerHeaders(),
      body: s2Evidence(),
    });
    expect(addEvidence.response.status, addEvidence.text).toBe(201);
    const withS2 = claimOf(addEvidence.body);
    const s2EvidenceId = evidenceIdsOf(withS2).find((_, index) => index === 1);
    expect(s2EvidenceId).toBeDefined();

    const disputeReason = "Synthetic dispute: S0 and S2 fixture evidence contradict each other.";
    const dispute = await apiRequest(`/api/claims/${claim.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        decision: "dispute",
        confidence: "disputed",
        evidenceIds: [s0EvidenceId, s2EvidenceId!],
        criteriaConfirmed: false,
        noContradictionConfirmed: false,
        reason: disputeReason,
      }),
    });
    expect(dispute.response.status, dispute.text).toBe(200);
    expectNoStore(dispute.response, "dispute review");
    const disputed = claimOf(dispute.body);
    expect(disputed.confidence).toBe("disputed");
    expect(disputed.verifiedAt).toBeNull();
    expect(disputed.verifiedBy).toBeNull();
    expect(disputed.value).toEqual(newValue);
    const disputeHistory = historyOf(dispute.body);
    expect(disputeHistory.oldConfidence).toBe("verified_official");
    expect(disputeHistory.newConfidence).toBe("disputed");
    expect(disputeHistory.oldValue).toEqual(newValue);
    expect(disputeHistory.newValue).toEqual(newValue);
    expect(disputeHistory.reason).toBe(disputeReason);
    const disputedRow = await claimRow(claim.id);
    expect(disputedRow.confidence).toBe("disputed");
    expect(disputedRow.verified_at).toBeNull();
    expect(disputedRow.verified_by).toBeNull();

    // Reject back to unconfirmed.
    const reject = await apiRequest(`/api/claims/${claim.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        decision: "reject",
        confidence: "unconfirmed",
        evidenceIds: [],
        criteriaConfirmed: false,
        noContradictionConfirmed: false,
        reason: "Synthetic rejection: evidence insufficient after dispute.",
      }),
    });
    expect(reject.response.status, reject.text).toBe(200);
    expect(claimOf(reject.body).confidence).toBe("unconfirmed");
    expect(claimOf(reject.body).verifiedAt).toBeNull();
    expect(claimOf(reject.body).verifiedBy).toBeNull();

    // Confirm community with the S2 evidence.
    const communityReason = "Synthetic community review: S2 fixture evidence, no contradiction.";
    const community = await apiRequest(`/api/claims/${claim.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "community",
        evidenceIds: [s2EvidenceId!],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
        reason: communityReason,
      }),
    });
    expect(community.response.status, community.text).toBe(200);
    const communityClaim = claimOf(community.body);
    expect(communityClaim.confidence).toBe("community");
    expect(communityClaim.verifiedBy).toBe(ownerId);
    expect(typeof communityClaim.verifiedAt).toBe("string");

    // Full history, newest first.
    const historyResult = await apiRequest(`/api/claims/${claim.id}/history`, {
      headers: cookieHeader(sessionToken),
    });
    expect(historyResult.response.status, historyResult.text).toBe(200);
    expectNoStore(historyResult.response, "GET history");
    expectSafeText(historyResult.text);
    const historyPage = asRecord(historyResult.body);
    expect(historyPage.claimId).toBe(claim.id);
    expect(historyPage.query).toEqual({ page: 1, pageSize: 20 });
    expect(historyPage.total).toBe(4);
    expect(historyPage.totalPages).toBe(1);
    const items = historyPage.items as HistoryView[];
    expect(items).toHaveLength(4);
    expect(items.map((item) => [item.oldConfidence, item.newConfidence])).toEqual([
      ["unconfirmed", "community"],
      ["disputed", "unconfirmed"],
      ["verified_official", "disputed"],
      ["unconfirmed", "verified_official"],
    ]);
    for (const item of items) {
      expect(item.claimId).toBe(claim.id);
      expect(item.changedBy).toBe(ownerId);
      expect(item.changedByDisplayName).toBe(OWNER_DISPLAY_NAME);
      expect(item.changeEventId).toBeNull();
      expect(typeof item.reason).toBe("string");
      expect(Number.isNaN(Date.parse(item.createdAt))).toBe(false);
    }
    expect(items[0]?.reason).toBe(communityReason);
    expect(items[3]?.reason).toBe(officialReason);
    expect(items[3]?.oldValue).toEqual(originalValue);
    expect(items[3]?.newValue).toEqual(newValue);

    // Bounded pagination.
    const pageOne = await apiRequest(`/api/claims/${claim.id}/history?page=1&pageSize=2`, {
      headers: cookieHeader(sessionToken),
    });
    expect(pageOne.response.status).toBe(200);
    const pageOneBody = asRecord(pageOne.body);
    expect(pageOneBody.query).toEqual({ page: 1, pageSize: 2 });
    expect(pageOneBody.total).toBe(4);
    expect(pageOneBody.totalPages).toBe(2);
    expect((pageOneBody.items as HistoryView[]).map((item) => item.id)).toEqual(
      items.slice(0, 2).map((item) => item.id),
    );

    const pageTwo = await apiRequest(`/api/claims/${claim.id}/history?page=2&pageSize=2`, {
      headers: cookieHeader(sessionToken),
    });
    expect(pageTwo.response.status).toBe(200);
    const pageTwoBody = asRecord(pageTwo.body);
    expect((pageTwoBody.items as HistoryView[]).map((item) => item.id)).toEqual(
      items.slice(2, 4).map((item) => item.id),
    );

    const pageThree = await apiRequest(`/api/claims/${claim.id}/history?page=3&pageSize=2`, {
      headers: cookieHeader(sessionToken),
    });
    expect(pageThree.response.status).toBe(200);
    expect(asRecord(pageThree.body).items).toEqual([]);
    expect(asRecord(pageThree.body).total).toBe(4);

    expect(await countsFor(claim.id)).toEqual({ history: 4, audit: 4 });

    // claim_history and audit_log stay append-only for the owner API as well.
    const historyRowId = firstHistory.id;
    await expect(
      db.pool.query("update claim_history set reason = 'tampered' where id = $1", [historyRowId]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.pool.query("delete from claim_history where id = $1", [historyRowId]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.pool.query("update audit_log set action = 'tampered' where entity_id = $1", [claim.id]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.pool.query("delete from audit_log where entity_id = $1", [claim.id]),
    ).rejects.toMatchObject({ code: "23514" });

    const unchanged = await apiRequest(`/api/claims/${claim.id}/history`, {
      headers: cookieHeader(sessionToken),
    });
    const unchangedItems = asRecord(unchanged.body).items as HistoryView[];
    expect(unchangedItems).toHaveLength(4);
    expect(unchangedItems[3]?.reason).toBe(officialReason);
  });

  it("never clears needs_review automatically and clears it only on explicit request", async () => {
    const claim = await createClaim("fixture.review.http.needsreview", [s2Evidence()]);
    const s2EvidenceId = evidenceIdsOf(claim)[0]!;
    await q(
      `update claims
          set needs_review = true,
              needs_review_reason = 'Synthetic needs_review fixture reason',
              needs_review_at = '2026-03-12T10:00:00.000Z'
        where id = $1`,
      [claim.id],
    );

    const kept = await apiRequest(`/api/claims/${claim.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "community",
        evidenceIds: [s2EvidenceId],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
        reason: "Synthetic community review keeping needs_review open.",
      }),
    });
    expect(kept.response.status, kept.text).toBe(200);
    expect(claimOf(kept.body).needsReview).toBe(true);
    const keptRow = await claimRow(claim.id);
    expect(keptRow.needs_review).toBe(true);
    expect(keptRow.needs_review_reason).toBe("Synthetic needs_review fixture reason");
    expect(keptRow.needs_review_at).not.toBeNull();

    const keptAudit = await q<{ before: Record<string, unknown>; after: Record<string, unknown> }>(
      "select before, after from audit_log where entity_type = 'claim' and entity_id = $1 order by created_at asc, id asc",
      [claim.id],
    );
    expect(keptAudit).toHaveLength(1);
    expect(keptAudit[0]?.before.needsReview).toBe(true);
    expect(keptAudit[0]?.after).toMatchObject({
      needsReview: true,
      clearNeedsReview: false,
      needsReviewReason: "Synthetic needs_review fixture reason",
    });

    const cleared = await apiRequest(`/api/claims/${claim.id}/review`, {
      method: "POST",
      headers: ownerHeaders(),
      body: reviewBody({
        confidence: "community",
        evidenceIds: [s2EvidenceId],
        criteriaConfirmed: true,
        noContradictionConfirmed: true,
        clearNeedsReview: true,
        reason: "Synthetic community review closing the needs_review question.",
      }),
    });
    expect(cleared.response.status, cleared.text).toBe(200);
    expect(claimOf(cleared.body).needsReview).toBe(false);
    const clearedRow = await claimRow(claim.id);
    expect(clearedRow.needs_review).toBe(false);
    expect(clearedRow.needs_review_reason).toBeNull();
    expect(clearedRow.needs_review_at).toBeNull();
    expect(clearedRow.needs_review_change_event_id).toBeNull();

    const allAudit = await q<{ before: Record<string, unknown>; after: Record<string, unknown> }>(
      "select before, after from audit_log where entity_type = 'claim' and entity_id = $1 order by created_at asc, id asc",
      [claim.id],
    );
    expect(allAudit).toHaveLength(2);
    expect(allAudit[1]?.before.needsReview).toBe(true);
    expect(allAudit[1]?.after).toMatchObject({
      needsReview: false,
      clearNeedsReview: true,
      needsReviewReason: null,
      needsReviewAt: null,
    });
    expect(await countsFor(claim.id)).toEqual({ history: 2, audit: 2 });
  });
});
