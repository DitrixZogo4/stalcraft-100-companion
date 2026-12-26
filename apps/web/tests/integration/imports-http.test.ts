import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  CLAIM_IMPORT_IDEMPOTENCY_CONFLICT_MESSAGE,
  MANUAL_OWNER_OBSERVATION_CODE,
  MANUAL_OWNER_OBSERVATION_URL,
  bootstrapOwner,
  claimImportRequestDigest,
  createCsrfToken,
  createSession,
} from "@stalcraft/core";
import { CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { IMPORTS_MAX_BODY_BYTES } from "../../lib/imports/api.ts";

const OWNER_EMAIL = "owner-imports-http@example.invalid";
const OWNER_PASSWORD = "Imports-Http-Password-12345";
const OWNER_DISPLAY_NAME = "Владелец imports HTTP";
const TEST_AUTH_SECRET = "imports-http-test-auth-secret-0123456789-abcdefghijklmnop";

const webDir = fileURLToPath(new URL("../..", import.meta.url));

const ids = {
  sourceA: "0199f0a0-0000-7000-8000-000000009501",
  sourceB: "0199f0a0-0000-7000-8000-000000009502",
  sourceInactive: "0199f0a0-0000-7000-8000-000000009503",
  missingSource: "0199f0a0-0000-7000-8000-000000009598",
  snapshotA: "0199f0a0-0000-7000-8000-000000009511",
  snapshotB: "0199f0a0-0000-7000-8000-000000009521",
  missingSnapshot: "0199f0a0-0000-7000-8000-000000009597",
  missingRevision: "0199f0a0-0000-7000-8000-000000009599",
  itemRevision: "0199f0a0-0000-7000-8000-000000009531",
  factionRevision: "0199f0a0-0000-7000-8000-000000009532",
} as const;

const SECRET_RAW_KEY = "raw/fixture/imports-http-secret-object-key";
const SECRET_HEADER_TOKEN = "imports-http-source-header-secret";
const SECRET_RECORD_VALUE = "imports-http-secret-record-value-must-not-leak";
const PREVIEW_PATH = "/api/imports/claims/preview";
const APPLY_PATH = "/api/imports/claims/apply";

interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

interface ReportRow {
  rowNumber: number;
  claimKey: string | null;
  status: string;
  claimId: string | null;
  issues: ValidationIssue[];
}

interface ImportReportView {
  mode: string;
  total: number;
  succeeded: number;
  failed: number;
  notProcessed: number;
  aborted: boolean;
  rows: ReportRow[];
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

function expectNoStore(response: Response, label: string): void {
  expect(response.headers.get("cache-control"), label).toBe("no-store");
}

function expectSafeText(text: string, label: string): void {
  const forbidden = [
    SECRET_RAW_KEY,
    SECRET_HEADER_TOKEN,
    SECRET_RECORD_VALUE,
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
  // `invalid_idempotency_key` is a public issue code, not the DB column name.
  const sanitized = text.split("invalid_idempotency_key").join("");
  for (const fragment of forbidden) {
    expect(sanitized, `${label}: ${fragment}`).not.toContain(fragment);
  }
}

function reportOf(body: unknown): ImportReportView {
  const record = asRecord(body);
  if (!Array.isArray(record.rows)) {
    throw new Error(`Expected an import report, got: ${JSON.stringify(body)}`);
  }
  return record as unknown as ImportReportView;
}

function rowOf(report: ImportReportView, rowNumber: number): ReportRow {
  const row = report.rows.find((item) => item.rowNumber === rowNumber);
  if (!row) {
    throw new Error(`Expected row ${rowNumber} in report: ${JSON.stringify(report)}`);
  }
  return row;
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

async function claimsWithPrefix(prefix: string): Promise<Array<{ id: string; claim_key: string }>> {
  return q<{ id: string; claim_key: string }>(
    "select id, claim_key from claims where claim_key like $1 order by claim_key",
    [`${prefix}%`],
  );
}

function validEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: ids.sourceA,
    snapshotId: ids.snapshotA,
    url: "https://example.invalid/imports-http-source-a#evidence",
    quote: "Synthetic import quote",
    locator: "fixture line 1",
    seenAt: "2026-03-12T10:00:00.000Z",
    ...overrides,
  };
}

function sourceBEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: ids.sourceB,
    snapshotId: ids.snapshotB,
    url: "https://example.invalid/imports-http-source-b#evidence",
    quote: "Synthetic source B import quote",
    seenAt: "2026-03-11T10:00:00.000Z",
    ...overrides,
  };
}

function importRecord(
  claimKey: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    claimKey,
    subject: { type: "item_revision_id", revisionId: ids.itemRevision },
    value: { fixture: true, claimKey },
    notes: `Synthetic import note ${claimKey}`,
    evidence: [validEvidence({ quote: `Synthetic quote ${claimKey}` })],
    ...overrides,
  };
}

function applyBody(
  format: "json" | "yaml",
  content: string,
  idempotencyKey: string = randomUUID(),
): Record<string, unknown> {
  return { format, content, idempotencyKey };
}

function importBodyFor(
  path: string,
  format: "json" | "yaml",
  content: string,
  idempotencyKey?: string,
): Record<string, unknown> {
  return path === APPLY_PATH ? applyBody(format, content, idempotencyKey) : { format, content };
}

function jsonImportFile(records: unknown[]): string {
  return JSON.stringify({ schemaVersion: 1, kind: "claims", records });
}

function yamlImportFile(): string {
  return [
    "schemaVersion: 1",
    "kind: claims",
    "records:",
    "  - claimKey: imports.http.yaml.manualquote",
    "    subject:",
    "      type: item_revision_id",
    `      revisionId: "${ids.itemRevision}"`,
    "    value:",
    "      fixture: true",
    "      kind: yaml-manual-quote",
    '    notes: "Synthetic YAML note"',
    "    evidence:",
    `      - sourceId: "${seedSourceId}"`,
    "        snapshotId: null",
    `        url: "${MANUAL_OWNER_OBSERVATION_URL}"`,
    '        quote: "Synthetic owner observation"',
    "        locator: null",
    "        seenAt: null",
    "  - claimKey: imports.http.yaml.badurl",
    "    subject:",
    "      type: item_revision_id",
    `      revisionId: "${ids.itemRevision}"`,
    "    value:",
    "      fixture: true",
    "      kind: yaml-bad-url",
    "    evidence:",
    `      - sourceId: "${seedSourceId}"`,
    "        snapshotId: null",
    '        url: "https://example.invalid/imports-http-manual"',
    '        quote: "Synthetic owner observation"',
    "        locator: null",
    "        seenAt: null",
    "  - claimKey: imports.http.yaml.nodescription",
    "    subject:",
    "      type: item_revision_id",
    `      revisionId: "${ids.itemRevision}"`,
    "    value:",
    "      fixture: true",
    "      kind: yaml-no-description",
    "    evidence:",
    `      - sourceId: "${seedSourceId}"`,
    "        snapshotId: null",
    `        url: "${MANUAL_OWNER_OBSERVATION_URL}"`,
    "        quote: null",
    "        locator: null",
    "        seenAt: null",
    "  - claimKey: imports.http.yaml.locatoronly",
    "    subject:",
    "      type: faction_revision_id",
    `      revisionId: "${ids.factionRevision}"`,
    "    value:",
    "      fixture: true",
    "      kind: yaml-locator-only",
    "    evidence:",
    `      - sourceId: "${seedSourceId}"`,
    "        snapshotId: null",
    `        url: "${MANUAL_OWNER_OBSERVATION_URL}"`,
    "        quote: null",
    '        locator: "Inventory screen, tab 2"',
    "        seenAt: null",
  ].join("\n");
}

async function seedFixtures(): Promise<void> {
  // Synthetic HTTP fixtures only (example.invalid, test source codes, test slugs).
  await db.pool.query(
    `insert into sources (id, code, title, url, source_type, tier, fetch_config, is_active,
                          created_at, updated_at)
     values
       ($1, 'imports_http_source_a', 'Imports HTTP fixture source A',
        'https://example.invalid/imports-http-source-a', 'official_site', 1, $4::jsonb, true,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
       ($2, 'imports_http_source_b', 'Imports HTTP fixture source B',
        'https://example.invalid/imports-http-source-b', 'community_guide', 3, '{}'::jsonb, true,
        '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
       ($3, 'imports_http_source_inactive', 'Imports HTTP fixture source inactive',
        'https://example.invalid/imports-http-source-inactive', 'wiki', 2, '{}'::jsonb, false,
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
       ($1, $2, '2026-03-10T08:00:00.000Z', 'https://example.invalid/imports-http-source-a', 200,
        'fixture-imports-http-hash-a', $4, 'Fixture HTTP snapshot A text',
        'fixture:imports-http:snap:a', '2026-03-10T08:00:00.000Z'),
       ($3, $5, '2026-03-11T08:00:00.000Z', 'https://example.invalid/imports-http-source-b', 200,
        'fixture-imports-http-hash-b', $4, 'Fixture HTTP snapshot B text',
        'fixture:imports-http:snap:b', '2026-03-11T08:00:00.000Z')`,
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

  const item = await q1<{ id: string }>(
    "insert into items (slug, created_at) values ('it-imports-http-item', now()) returning id",
  );
  await q(
    `insert into item_revisions (id, item_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture HTTP import item')`,
    [ids.itemRevision, item.id, seedSourceId],
  );

  const faction = await q1<{ id: string }>(
    "insert into factions (code, created_at, updated_at) values ('it_imports_http_faction', now(), now()) returning id",
  );
  await q(
    `insert into faction_revisions (id, faction_id, revision_no, source_id, created_at, name)
     values ($1, $2, 1, $3, now(), 'Fixture HTTP import faction')`,
    [ids.factionRevision, faction.id, seedSourceId],
  );
}

describe("claims importer HTTP API (Next.js 16 + PostgreSQL 18, T-204)", () => {
  let itemClaimId = "";
  let factionClaimId = "";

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

  it("denies every private owner area when a second account violates the single-owner invariant", async () => {
    const secondary = await db.pool.query<{ id: string }>(
      `insert into accounts (email, password_hash, display_name, created_at, updated_at)
       values ($1, $2, $3, now(), now())
       returning id`,
      ["secondary-owner-bypass@example.invalid", "not-a-login-capable-password-hash", "Secondary"],
    );
    const secondaryAccountId = secondary.rows[0]?.id;
    expect(secondaryAccountId).toBeTruthy();
    if (!secondaryAccountId) return;

    try {
      const session = await createSession(db, {
        accountId: secondaryAccountId,
        ttlSeconds: 3600,
      });
      const headers = {
        ...cookieHeader(session.token),
        [CSRF_HEADER_NAME]: csrfToken,
      };
      const privateApiPaths = [
        PREVIEW_PATH,
        "/api/items/import/preview",
        `/api/items/import/runs/${randomUUID()}/apply`,
      ];

      for (const path of privateApiPaths) {
        const { response, body } = await apiRequest(path, {
          method: "POST",
          headers,
          body: {},
        });
        expect(response.status, path).toBe(401);
        expectNoStore(response, path);
        expect(body, path).toEqual({ error: "unauthorized" });
      }

      const page = await fetch(`${baseUrl}/items`, {
        headers: cookieHeader(session.token),
        redirect: "manual",
      });
      expect(page.status).toBe(307);
      expect(page.headers.get("location")).toContain("/login");
    } finally {
      await db.pool.query("delete from accounts where id = $1", [secondaryAccountId]);
    }
  });

  it("denies unauthenticated and invalid-session access to both import endpoints", async () => {
    const content = jsonImportFile([importRecord("imports.http.unauthorized")]);
    for (const headers of [{}, cookieHeader("invalid-session-token")]) {
      for (const path of [PREVIEW_PATH, APPLY_PATH]) {
        const { response, body } = await apiRequest(path, {
          method: "POST",
          headers: { ...headers, [CSRF_HEADER_NAME]: csrfToken },
          body: importBodyFor(path, "json", content),
        });
        expect(response.status, path).toBe(401);
        expectNoStore(response, path);
        expect(body, path).toEqual({ error: "unauthorized" });
      }
    }
    expect(await countOf("claims")).toBe(0);
    expect(await countOf("claim_sources")).toBe(0);
  });

  it("enforces CSRF protection on both import endpoints", async () => {
    const content = jsonImportFile([importRecord("imports.http.csrf")]);
    for (const path of [PREVIEW_PATH, APPLY_PATH]) {
      const noCsrf = await apiRequest(path, {
        method: "POST",
        headers: cookieHeader(sessionToken),
        body: importBodyFor(path, "json", content),
      });
      expect(noCsrf.response.status, `${path} no csrf`).toBe(403);
      expectNoStore(noCsrf.response, `${path} no csrf`);
      expect(noCsrf.body).toEqual({ error: "csrf" });

      const badCsrf = await apiRequest(path, {
        method: "POST",
        headers: { ...cookieHeader(sessionToken), [CSRF_HEADER_NAME]: "invalid-csrf-token" },
        body: importBodyFor(path, "json", content),
      });
      expect(badCsrf.response.status, `${path} bad csrf`).toBe(403);
      expect(badCsrf.body).toEqual({ error: "csrf" });

      const crossOrigin = await apiRequest(path, {
        method: "POST",
        headers: ownerHeaders({ origin: "https://evil.invalid" }),
        body: importBodyFor(path, "json", content),
      });
      expect(crossOrigin.response.status, `${path} cross-origin`).toBe(403);
      expect(crossOrigin.body).toEqual({ error: "csrf" });

      const wrongBodyToken = await apiRequest(path, {
        method: "POST",
        headers: cookieHeader(sessionToken),
        body: { ...importBodyFor(path, "json", content), csrfToken: "invalid-body-token" },
      });
      expect(wrongBodyToken.response.status, `${path} wrong body token`).toBe(403);
      expect(wrongBodyToken.body).toEqual({ error: "csrf" });
    }

    // The body CSRF field is accepted as an alternative to the header.
    const bodyToken = await apiRequest(PREVIEW_PATH, {
      method: "POST",
      headers: cookieHeader(sessionToken),
      body: { format: "json", content, csrfToken },
    });
    expect(bodyToken.response.status).toBe(200);
    expectNoStore(bodyToken.response, "preview body token");
    expect(reportOf(bodyToken.body).succeeded).toBe(1);

    expect(await countOf("claims")).toBe(0);
    expect(await countOf("claim_sources")).toBe(0);
  });

  it("rejects malformed request bodies with 400 invalid_body", async () => {
    const cases: Array<{
      label: string;
      rawBody: string;
      path: string;
      code: string;
    }> = [
      {
        label: "invalid json",
        rawBody: "{",
        path: "",
        code: "invalid_body",
      },
      {
        label: "array body",
        rawBody: "[]",
        path: "",
        code: "invalid_body",
      },
      {
        label: "bad format",
        rawBody: JSON.stringify({ format: "xml", content: "x" }),
        path: "format",
        code: "invalid_format",
      },
      {
        label: "non-string content",
        rawBody: JSON.stringify({ format: "json", content: 42 }),
        path: "content",
        code: "invalid_content",
      },
      {
        label: "missing content",
        rawBody: JSON.stringify({ format: "json" }),
        path: "content",
        code: "invalid_content",
      },
      {
        label: "unknown wrapper field",
        rawBody: JSON.stringify({
          format: "json",
          content: jsonImportFile([]),
          verifiedBy: "0199f0a0-0000-7000-8000-000000009999",
        }),
        path: "verifiedBy",
        code: "unknown_field",
      },
    ];
    for (const testCase of cases) {
      for (const path of [PREVIEW_PATH, APPLY_PATH]) {
        const result = await apiRequest(path, {
          method: "POST",
          headers: ownerHeaders(),
          rawBody: testCase.rawBody,
        });
        expect(result.response.status, `${testCase.label} ${path}`).toBe(400);
        expectNoStore(result.response, `${testCase.label} ${path}`);
        expect(asRecord(result.body).error, `${testCase.label} ${path}`).toBe("invalid_body");
        expectIssue(result.body, testCase.path, testCase.code);
        expectSafeText(result.text, `${testCase.label} ${path}`);
      }
    }
    expect(await countOf("claims")).toBe(0);
  });

  it("rejects oversized requests and files with 413 and invalid files with 400", async () => {
    // Request envelope above the HTTP body limit.
    const oversizedRequest = await apiRequest(PREVIEW_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      rawBody: JSON.stringify({ format: "json", content: "a".repeat(IMPORTS_MAX_BODY_BYTES) }),
    });
    expect(oversizedRequest.response.status).toBe(413);
    expectNoStore(oversizedRequest.response, "oversized request");
    expect(oversizedRequest.body).toEqual({ error: "payload_too_large" });

    // File content above the 256 KiB core file limit but inside the envelope.
    const oversizedFile = "x".repeat(256 * 1024 + 1);
    for (const path of [PREVIEW_PATH, APPLY_PATH]) {
      const result = await apiRequest(path, {
        method: "POST",
        headers: ownerHeaders(),
        body: importBodyFor(path, "json", oversizedFile),
      });
      expect(result.response.status, path).toBe(413);
      expectNoStore(result.response, path);
      expect(asRecord(result.body).error, path).toBe("file_too_large");
      expectIssue(result.body, "", "file_too_large");
      expectSafeText(result.text, `oversized file ${path}`);
    }

    const invalidFiles: Array<{
      label: string;
      format: "json" | "yaml";
      content: string;
      path: string;
      code: string;
    }> = [
      {
        label: "invalid json",
        format: "json",
        content: "{ not json",
        path: "",
        code: "invalid_file",
      },
      {
        label: "unsupported version",
        format: "json",
        content: JSON.stringify({ schemaVersion: 2, kind: "claims", records: [] }),
        path: "schemaVersion",
        code: "unsupported_schema_version",
      },
      {
        label: "wrong kind",
        format: "json",
        content: JSON.stringify({ schemaVersion: 1, kind: "sources", records: [] }),
        path: "kind",
        code: "invalid_kind",
      },
      {
        label: "empty file",
        format: "json",
        content: "  \n\t ",
        path: "",
        code: "empty_file",
      },
      {
        label: "too many records",
        format: "json",
        content: JSON.stringify({
          schemaVersion: 1,
          kind: "claims",
          records: Array.from({ length: 501 }, () => ({})),
        }),
        path: "records",
        code: "too_many_records",
      },
      {
        label: "duplicate yaml key",
        format: "yaml",
        content: "schemaVersion: 1\nkind: claims\nrecords: []\nschemaVersion: 1\n",
        path: "",
        code: "duplicate_key",
      },
      {
        label: "multiple yaml documents",
        format: "yaml",
        content: "schemaVersion: 1\nkind: claims\nrecords: []\n---\nschemaVersion: 1\n",
        path: "",
        code: "multiple_documents",
      },
      {
        label: "yaml tag",
        format: "yaml",
        content: "schemaVersion: 1\nkind: claims\nrecords: !secret []\n",
        path: "",
        code: "unsupported_yaml_tag",
      },
    ];
    for (const testCase of invalidFiles) {
      for (const path of [PREVIEW_PATH, APPLY_PATH]) {
        const result = await apiRequest(path, {
          method: "POST",
          headers: ownerHeaders(),
          body: importBodyFor(path, testCase.format, testCase.content),
        });
        expect(result.response.status, `${testCase.label} ${path}`).toBe(400);
        expectNoStore(result.response, `${testCase.label} ${path}`);
        expect(asRecord(result.body).error, `${testCase.label} ${path}`).toBe("invalid_file");
        expectIssue(result.body, testCase.path, testCase.code);
        expectSafeText(result.text, `${testCase.label} ${path}`);
      }
    }

    expect(await countOf("claims")).toBe(0);
    expect(await countOf("claim_sources")).toBe(0);
  });

  it("returns a 200 Preview report with per-row results and writes nothing to the database", async () => {
    const content = jsonImportFile([
      importRecord("imports.http.preview.valid"),
      importRecord("imports.http.preview.noevidence", { evidence: [] }),
      importRecord("imports.http.preview.missingsource", {
        evidence: [
          validEvidence({
            sourceId: ids.missingSource,
            snapshotId: null,
            url: "https://example.invalid/imports-http-missing-source",
            quote: "Synthetic missing source quote",
          }),
        ],
      }),
    ]);
    const result = await apiRequest(PREVIEW_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: { format: "json", content },
    });
    expect(result.response.status).toBe(200);
    expectNoStore(result.response, "preview");
    expectSafeText(result.text, "preview report");

    const report = reportOf(result.body);
    expect(report.mode).toBe("preview");
    expect(report.total).toBe(3);
    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(2);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3]);
    expect(report.rows.map((row) => row.status)).toEqual(["success", "failed", "failed"]);
    expect(report.rows.map((row) => row.claimKey)).toEqual([
      "imports.http.preview.valid",
      "imports.http.preview.noevidence",
      "imports.http.preview.missingsource",
    ]);

    const validRow = rowOf(report, 1);
    expect(validRow.claimId).toBeNull();
    expect(validRow.issues).toEqual([]);

    const noEvidenceRow = rowOf(report, 2);
    expect(noEvidenceRow.claimId).toBeNull();
    expect(noEvidenceRow.issues).toEqual([
      {
        path: "evidence",
        code: "evidence_required",
        message: "At least one evidence item is required for each imported claim.",
      },
    ]);

    const missingSourceRow = rowOf(report, 3);
    expect(missingSourceRow.issues).toEqual([
      {
        path: "evidence[0].sourceId",
        code: "source_not_found",
        message: "Source does not exist.",
      },
    ]);

    expect(await countOf("claims")).toBe(0);
    expect(await countOf("claim_sources")).toBe(0);
    expect(await countOf("claim_history")).toBe(0);
    expect(await countOf("audit_log")).toBe(0);
  });

  it("applies a mixed JSON file per row: valid records are imported as unconfirmed, bad rows do not block them", async () => {
    const content = jsonImportFile([
      importRecord("imports.http.apply.item"),
      importRecord("imports.http.apply.badconfidence", { confidence: "verified_official" }),
      importRecord("imports.http.apply.faction", {
        subject: { type: "faction_revision_id", revisionId: ids.factionRevision },
        value: { fixture: true, kind: "faction" },
        evidence: [sourceBEvidence({ quote: "Synthetic faction quote" })],
      }),
      importRecord("imports.http.apply.missingrevision", {
        subject: { type: "item_revision_id", revisionId: ids.missingRevision },
      }),
      importRecord("imports.http.apply.missingsource", {
        evidence: [
          validEvidence({
            sourceId: ids.missingSource,
            snapshotId: null,
            url: "https://example.invalid/imports-http-missing-source",
            quote: "Synthetic missing source quote",
          }),
        ],
      }),
      importRecord("imports.http.apply.unknownfield", { extraField: SECRET_RECORD_VALUE }),
      importRecord("imports.http.apply.snapshotmismatch", {
        evidence: [
          validEvidence({
            sourceId: ids.sourceA,
            snapshotId: ids.snapshotB,
            url: "https://example.invalid/imports-http-source-a#wrong-snapshot",
            quote: "Synthetic wrong snapshot quote",
          }),
        ],
      }),
    ]);
    const result = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", content),
    });
    expect(result.response.status).toBe(200);
    expectNoStore(result.response, "apply");
    expectSafeText(result.text, "apply report");

    const report = reportOf(result.body);
    expect(report.mode).toBe("apply");
    expect(report.total).toBe(7);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(5);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(report.rows.map((row) => row.status)).toEqual([
      "success",
      "failed",
      "success",
      "failed",
      "failed",
      "failed",
      "failed",
    ]);
    expect(report.rows.map((row) => row.claimKey)).toEqual([
      "imports.http.apply.item",
      "imports.http.apply.badconfidence",
      "imports.http.apply.faction",
      "imports.http.apply.missingrevision",
      "imports.http.apply.missingsource",
      "imports.http.apply.unknownfield",
      "imports.http.apply.snapshotmismatch",
    ]);

    const itemRow = rowOf(report, 1);
    expect(typeof itemRow.claimId).toBe("string");
    expect(itemRow.issues).toEqual([]);
    const factionRow = rowOf(report, 3);
    expect(typeof factionRow.claimId).toBe("string");
    expect(factionRow.issues).toEqual([]);
    expect(itemRow.claimId).not.toBe(factionRow.claimId);
    if (itemRow.claimId !== null && factionRow.claimId !== null) {
      itemClaimId = itemRow.claimId;
      factionClaimId = factionRow.claimId;
    }

    expect(rowOf(report, 2).claimId).toBeNull();
    expect(rowOf(report, 2).issues).toEqual([
      expect.objectContaining({
        path: "confidence",
        code: "confidence_review_required",
        message: expect.any(String),
      }),
    ]);
    expect(rowOf(report, 4).issues).toEqual([
      {
        path: "subject.revisionId",
        code: "subject_not_found",
        message: "Subject revision does not exist.",
      },
    ]);
    expect(rowOf(report, 5).issues).toEqual([
      {
        path: "evidence[0].sourceId",
        code: "source_not_found",
        message: "Source does not exist.",
      },
    ]);
    expect(rowOf(report, 6).issues).toEqual([
      {
        path: "extraField",
        code: "unknown_field",
        message: 'Unknown field "extraField".',
      },
    ]);
    expect(rowOf(report, 7).issues).toEqual([
      {
        path: "evidence[0].snapshotId",
        code: "snapshot_source_mismatch",
        message: "Snapshot belongs to a different source.",
      },
    ]);

    const claims = await q<{
      id: string;
      claim_key: string;
      confidence: string;
      verified_at: string | null;
      verified_by: string | null;
      needs_review: boolean;
      item_revision_id: string | null;
      faction_revision_id: string | null;
    }>(
      `select id, claim_key, confidence, verified_at, verified_by, needs_review,
              item_revision_id, faction_revision_id
         from claims where claim_key like 'imports.http.apply.%'
        order by claim_key`,
    );
    expect(claims.map((claim) => claim.claim_key)).toEqual([
      "imports.http.apply.faction",
      "imports.http.apply.item",
    ]);
    for (const claim of claims) {
      expect(claim.confidence).toBe("unconfirmed");
      expect(claim.verified_at).toBeNull();
      expect(claim.verified_by).toBeNull();
      expect(claim.needs_review).toBe(false);
    }
    const itemClaim = claims.find((claim) => claim.claim_key === "imports.http.apply.item");
    expect(itemClaim?.item_revision_id).toBe(ids.itemRevision);
    expect(itemClaim?.faction_revision_id).toBeNull();
    const factionClaim = claims.find((claim) => claim.claim_key === "imports.http.apply.faction");
    expect(factionClaim?.faction_revision_id).toBe(ids.factionRevision);
    expect(factionClaim?.item_revision_id).toBeNull();

    expect(await countOf("claim_sources")).toBe(2);
    const evidenceRows = await q<{
      claim_id: string;
      source_id: string;
      snapshot_id: string | null;
      url: string;
    }>(
      `select claim_id, source_id, snapshot_id, url from claim_sources
        where claim_id = any($1::uuid[]) order by source_id`,
      [[itemClaimId, factionClaimId]],
    );
    expect(evidenceRows).toEqual([
      {
        claim_id: itemClaimId,
        source_id: ids.sourceA,
        snapshot_id: ids.snapshotA,
        url: "https://example.invalid/imports-http-source-a#evidence",
      },
      {
        claim_id: factionClaimId,
        source_id: ids.sourceB,
        snapshot_id: ids.snapshotB,
        url: "https://example.invalid/imports-http-source-b#evidence",
      },
    ]);

    expect(await countOf("claim_history")).toBe(0);
    expect(await countOf("audit_log")).toBe(0);
    expect(await countOf("monitor_jobs")).toBe(0);
    expect(await countOf("job_runs")).toBe(0);
  });

  it("applies a YAML file and enforces manual_owner_observation rules per row without touching the seed source", async () => {
    const result = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("yaml", yamlImportFile()),
    });
    expect(result.response.status).toBe(200);
    expectNoStore(result.response, "apply yaml");
    expectSafeText(result.text, "apply yaml report");

    const report = reportOf(result.body);
    expect(report.mode).toBe("apply");
    expect(report.total).toBe(4);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(2);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3, 4]);
    expect(report.rows.map((row) => row.status)).toEqual([
      "success",
      "failed",
      "failed",
      "success",
    ]);
    expect(report.rows.map((row) => row.claimKey)).toEqual([
      "imports.http.yaml.manualquote",
      "imports.http.yaml.badurl",
      "imports.http.yaml.nodescription",
      "imports.http.yaml.locatoronly",
    ]);

    expect(typeof rowOf(report, 1).claimId).toBe("string");
    expect(typeof rowOf(report, 4).claimId).toBe("string");
    expect(rowOf(report, 2).issues).toEqual([
      {
        path: "evidence[0].url",
        code: "manual_source_url_mismatch",
        message: `Manual owner observation evidence URL must be exactly ${MANUAL_OWNER_OBSERVATION_URL}.`,
      },
    ]);
    expect(rowOf(report, 3).issues).toEqual([
      {
        path: "evidence[0]",
        code: "manual_observation_description_required",
        message:
          "Manual owner observation evidence requires a non-empty quote or locator describing what was observed.",
      },
    ]);

    const claims = await q<{
      id: string;
      claim_key: string;
      confidence: string;
      item_revision_id: string | null;
      faction_revision_id: string | null;
    }>(
      `select id, claim_key, confidence, item_revision_id, faction_revision_id
         from claims where claim_key like 'imports.http.yaml.%'
        order by claim_key`,
    );
    expect(claims.map((claim) => claim.claim_key)).toEqual([
      "imports.http.yaml.locatoronly",
      "imports.http.yaml.manualquote",
    ]);
    expect(claims.every((claim) => claim.confidence === "unconfirmed")).toBe(true);
    const locatorClaim = claims.find(
      (claim) => claim.claim_key === "imports.http.yaml.locatoronly",
    );
    expect(locatorClaim?.faction_revision_id).toBe(ids.factionRevision);
    const quoteClaim = claims.find((claim) => claim.claim_key === "imports.http.yaml.manualquote");
    expect(quoteClaim?.item_revision_id).toBe(ids.itemRevision);

    const evidenceRows = await q<{
      claim_key: string;
      source_id: string;
      snapshot_id: string | null;
      url: string;
      quote: string | null;
      locator: string | null;
      seen_at: string | Date | null;
    }>(
      `select c.claim_key, cs.source_id, cs.snapshot_id, cs.url, cs.quote, cs.locator, cs.seen_at
         from claim_sources cs join claims c on c.id = cs.claim_id
        where c.claim_key like 'imports.http.yaml.%'
        order by c.claim_key`,
    );
    expect(evidenceRows).toHaveLength(2);
    for (const row of evidenceRows) {
      expect(row.source_id).toBe(seedSourceId);
      expect(row.snapshot_id).toBeNull();
      expect(row.url).toBe(MANUAL_OWNER_OBSERVATION_URL);
      expect(row.seen_at).not.toBeNull();
    }
    const quoteEvidence = evidenceRows.find(
      (row) => row.claim_key === "imports.http.yaml.manualquote",
    );
    expect(quoteEvidence?.quote).toBe("Synthetic owner observation");
    expect(quoteEvidence?.locator).toBeNull();
    const locatorEvidence = evidenceRows.find(
      (row) => row.claim_key === "imports.http.yaml.locatoronly",
    );
    expect(locatorEvidence?.quote).toBeNull();
    expect(locatorEvidence?.locator).toBe("Inventory screen, tab 2");

    // The manual seed source is never modified, activated or polled by imports.
    const seedRowAfter = await q1(
      `select code, title, url, source_type::text as source_type, tier, is_active,
              fetch_config::text as fetch_config
         from sources where id = $1`,
      [seedSourceId],
    );
    expect(seedRowAfter).toEqual(seedRowBefore);
    const seedJobs = await q1<{ count: number }>(
      "select count(*)::int as count from monitor_jobs where source_id = $1",
      [seedSourceId],
    );
    expect(Number(seedJobs.count)).toBe(0);
    expect(await countOf("claim_history")).toBe(0);
    expect(await countOf("audit_log")).toBe(0);
  });

  it("keeps imported claims visible as unconfirmed via the claims API and leaves sources/snapshots/jobs untouched", async () => {
    expect(itemClaimId).not.toBe("");
    expect(factionClaimId).not.toBe("");

    const sources = await countOf("sources");
    const snapshots = await countOf("source_snapshots");
    const inactive = await q1<{ is_active: boolean }>(
      "select is_active from sources where id = $1",
      [ids.sourceInactive],
    );
    expect(inactive.is_active).toBe(false);

    const list = await apiRequest("/api/claims?pageSize=100", {
      headers: cookieHeader(sessionToken),
    });
    expect(list.response.status).toBe(200);
    expectNoStore(list.response, "claims list");
    const items = asRecord(list.body).items;
    expect(Array.isArray(items)).toBe(true);
    const listItems = items as Array<Record<string, unknown>>;
    expect(listItems).toHaveLength(4);
    for (const item of listItems) {
      expect(item.confidence).toBe("unconfirmed");
      expect(item.needsReview).toBe(false);
    }
    expect(listItems.map((item) => item.claimKey).sort()).toEqual([
      "imports.http.apply.faction",
      "imports.http.apply.item",
      "imports.http.yaml.locatoronly",
      "imports.http.yaml.manualquote",
    ]);

    const detail = await apiRequest(`/api/claims/${itemClaimId}`, {
      headers: cookieHeader(sessionToken),
    });
    expect(detail.response.status).toBe(200);
    expectNoStore(detail.response, "claim detail");
    const claim = asRecord(asRecord(detail.body).claim);
    expect(claim.confidence).toBe("unconfirmed");
    const evidence = claim.evidence;
    expect(Array.isArray(evidence)).toBe(true);
    expect(evidence as unknown[]).toHaveLength(1);

    // Append-only protection stays in force for HTTP-imported evidence.
    const evidenceId = (evidence as Array<Record<string, unknown>>)[0]?.id;
    expect(typeof evidenceId).toBe("string");
    let updateError: { code?: string; message?: string } | null = null;
    try {
      await db.pool.query("update claim_sources set url = $1 where id = $2", [
        "https://example.invalid/changed",
        evidenceId,
      ]);
    } catch (error) {
      updateError = error as { code?: string; message?: string };
    }
    expect(updateError?.code).toBe("23514");
    expect(updateError?.message ?? "").toMatch(/append-only/i);

    expect(await countOf("sources")).toBe(sources);
    expect(await countOf("source_snapshots")).toBe(snapshots);
    expect(await countOf("monitor_jobs")).toBe(0);
    expect(await countOf("job_runs")).toBe(0);
    expect(await countOf("claim_history")).toBe(0);
    expect(await countOf("audit_log")).toBe(0);
  });

  it("validates the Apply idempotencyKey wrapper before touching the database", async () => {
    const content = jsonImportFile([importRecord("imports.http.key.one")]);
    const operationsBefore = await countOf("claim_import_operations");
    const rowsBefore = await countOf("claim_import_operation_rows");

    const missingKey = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: { format: "json", content },
    });
    expect(missingKey.response.status).toBe(400);
    expectNoStore(missingKey.response, "missing key");
    expect(asRecord(missingKey.body).error).toBe("invalid_body");
    expectIssue(missingKey.body, "idempotencyKey", "invalid_idempotency_key");
    expectSafeText(missingKey.text, "missing key");

    for (const bad of ["not-a-uuid", "", 42, null, randomUUID().slice(1)]) {
      const result = await apiRequest(APPLY_PATH, {
        method: "POST",
        headers: ownerHeaders(),
        body: { format: "json", content, idempotencyKey: bad },
      });
      expect(result.response.status, String(bad)).toBe(400);
      expectNoStore(result.response, `bad key ${String(bad)}`);
      expect(asRecord(result.body).error, String(bad)).toBe("invalid_body");
      expectIssue(result.body, "idempotencyKey", "invalid_idempotency_key");
      expectSafeText(result.text, `bad key ${String(bad)}`);
    }

    const previewWithKey = await apiRequest(PREVIEW_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: { format: "json", content, idempotencyKey: randomUUID() },
    });
    expect(previewWithKey.response.status).toBe(400);
    expectNoStore(previewWithKey.response, "preview with key");
    expectIssue(previewWithKey.body, "idempotencyKey", "unknown_field");

    expect(await claimsWithPrefix("imports.http.key.")).toHaveLength(0);
    expect(await countOf("claim_import_operations")).toBe(operationsBefore);
    expect(await countOf("claim_import_operation_rows")).toBe(rowsBefore);
  });

  it("treats a retried Apply with the same key and digest as one operation and rejects a different digest with 409", async () => {
    const content = jsonImportFile([
      importRecord("imports.http.idem.one"),
      importRecord("imports.http.idem.two"),
    ]);
    const idempotencyKey = randomUUID();
    const first = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", content, idempotencyKey),
    });
    expect(first.response.status).toBe(200);
    expectNoStore(first.response, "first apply");
    expectSafeText(first.text, "first apply");
    const firstReport = reportOf(first.body);
    expect(firstReport.mode).toBe("apply");
    expect(firstReport.total).toBe(2);
    expect(firstReport.succeeded).toBe(2);
    expect(firstReport.failed).toBe(0);
    expect(firstReport.aborted).toBe(false);
    const firstIds = firstReport.rows.map((row) => row.claimId);
    expect(firstIds.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(await claimsWithPrefix("imports.http.idem.")).toHaveLength(2);

    // Retry after a lost HTTP response or page reload: same report, no new claims.
    const retry = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", content, idempotencyKey),
    });
    expect(retry.response.status).toBe(200);
    expectNoStore(retry.response, "retry apply");
    expect(retry.body).toEqual(first.body);
    expect(await claimsWithPrefix("imports.http.idem.")).toHaveLength(2);

    // The stored operation is completed with one row per processed record.
    const operation = await q1<{ id: string; status: string; request_digest: string }>(
      "select id, status, request_digest from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [ownerId, idempotencyKey],
    );
    expect(operation.status).toBe("completed");
    expect(operation.request_digest).toBe(claimImportRequestDigest("json", content));
    const storedRows = await q(
      "select row_number, status, claim_id from claim_import_operation_rows where operation_id = $1 order by row_number",
      [operation.id],
    );
    expect(storedRows).toEqual([
      { row_number: 1, status: "success", claim_id: firstIds[0] },
      { row_number: 2, status: "success", claim_id: firstIds[1] },
    ]);

    // Same key with a different file content: 409 conflict, nothing written.
    const differentContent = jsonImportFile([
      importRecord("imports.http.idem.one"),
      importRecord("imports.http.idem.other"),
    ]);
    const conflict = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", differentContent, idempotencyKey),
    });
    expect(conflict.response.status).toBe(409);
    expectNoStore(conflict.response, "idempotency conflict");
    expect(conflict.body).toEqual({
      error: "idempotency_conflict",
      issues: [
        {
          path: "idempotencyKey",
          code: "idempotency_conflict",
          message: CLAIM_IMPORT_IDEMPOTENCY_CONFLICT_MESSAGE,
        },
      ],
    });
    expectSafeText(conflict.text, "idempotency conflict");
    expect(await claimsWithPrefix("imports.http.idem.")).toHaveLength(2);
    expect(
      (await q("select id from claims where claim_key = 'imports.http.idem.other'")).length,
    ).toBe(0);

    // A new intentional Apply of the same file with a new key is a separate operation.
    const secondKey = randomUUID();
    const second = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", content, secondKey),
    });
    expect(second.response.status).toBe(200);
    const secondReport = reportOf(second.body);
    expect(secondReport.succeeded).toBe(2);
    expect(secondReport.rows.map((row) => row.claimId)).not.toEqual(firstIds);
    expect(await claimsWithPrefix("imports.http.idem.")).toHaveLength(4);
  });

  it("serializes concurrent Apply requests with the same key so only one import runs", async () => {
    const content = jsonImportFile([
      importRecord("imports.http.concurrent.one"),
      importRecord("imports.http.concurrent.two"),
      importRecord("imports.http.concurrent.three"),
    ]);
    const idempotencyKey = randomUUID();
    const [first, second] = await Promise.all([
      apiRequest(APPLY_PATH, {
        method: "POST",
        headers: ownerHeaders(),
        body: applyBody("json", content, idempotencyKey),
      }),
      apiRequest(APPLY_PATH, {
        method: "POST",
        headers: ownerHeaders(),
        body: applyBody("json", content, idempotencyKey),
      }),
    ]);
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    expectNoStore(first.response, "concurrent first");
    expectNoStore(second.response, "concurrent second");
    expect(second.body).toEqual(first.body);
    const report = reportOf(first.body);
    expect(report.succeeded).toBe(3);
    expect(report.aborted).toBe(false);
    expect(await claimsWithPrefix("imports.http.concurrent.")).toHaveLength(3);
    const operations = await q<{ id: string }>(
      "select id from claim_import_operations where account_id = $1 and idempotency_key = $2",
      [ownerId, idempotencyKey],
    );
    expect(operations).toHaveLength(1);
    const rows = await q<{ row_number: number }>(
      "select row_number from claim_import_operation_rows where operation_id = $1 order by row_number",
      [operations[0]?.id],
    );
    expect(rows.map((row) => row.row_number)).toEqual([1, 2, 3]);
  });

  it("accepts a streamed Apply body without Content-Length and rejects an oversized stream with 413", async () => {
    const content = jsonImportFile([importRecord("imports.http.stream.one")]);
    const idempotencyKey = randomUUID();
    const payload = JSON.stringify({ format: "json", content, idempotencyKey });
    const bytes = new TextEncoder().encode(payload);
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < bytes.length; offset += 64) {
      chunks.push(bytes.slice(offset, offset + 64));
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const response = await fetch(`${baseUrl}${APPLY_PATH}`, {
      method: "POST",
      headers: { ...ownerHeaders(), "content-type": "application/json" },
      body: stream,
      duplex: "half",
      redirect: "manual",
    } as RequestInit & { duplex: "half" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const report = reportOf(await response.json());
    expect(report.succeeded).toBe(1);
    expect(await claimsWithPrefix("imports.http.stream.")).toHaveLength(1);

    // Oversized chunked stream without Content-Length: 413 payload_too_large.
    const oversizedChunk = new Uint8Array(256 * 1024).fill(0x61);
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 4; index += 1) {
          controller.enqueue(oversizedChunk);
        }
        controller.close();
      },
    });
    const oversizeResponse = await fetch(`${baseUrl}${PREVIEW_PATH}`, {
      method: "POST",
      headers: { ...ownerHeaders(), "content-type": "application/json" },
      body: oversized,
      duplex: "half",
      redirect: "manual",
    } as RequestInit & { duplex: "half" });
    expect(oversizeResponse.status).toBe(413);
    expect(oversizeResponse.headers.get("cache-control")).toBe("no-store");
    expect(await oversizeResponse.json()).toEqual({ error: "payload_too_large" });
  });

  it("resumes an in_progress Apply operation from stored rows without rewriting saved claims", async () => {
    // A claim that was already imported by row 1 of a crashed operation.
    const rowOneContent = jsonImportFile([importRecord("imports.http.resume.one")]);
    const rowOneApply = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", rowOneContent),
    });
    expect(rowOneApply.response.status).toBe(200);
    const existingClaimId = reportOf(rowOneApply.body).rows[0]?.claimId;
    expect(typeof existingClaimId).toBe("string");

    const content = jsonImportFile([
      importRecord("imports.http.resume.one"),
      importRecord("imports.http.resume.two"),
      importRecord("imports.http.resume.three"),
    ]);
    const idempotencyKey = randomUUID();
    const digest = claimImportRequestDigest("json", content);
    const operation = await q1<{ id: string }>(
      `insert into claim_import_operations
         (account_id, idempotency_key, request_digest, format, status, created_at, updated_at)
       values ($1, $2, $3, 'json', 'in_progress', now(), now())
       returning id`,
      [ownerId, idempotencyKey, digest],
    );
    // Row 1 was durably committed before the crash; row 2 was recorded as failed.
    await q(
      `insert into claim_import_operation_rows
         (operation_id, row_number, claim_key, status, claim_id, issues, created_at)
       values
         ($1, 1, 'imports.http.resume.one', 'success', $2, '[]'::jsonb, now()),
         ($1, 2, 'imports.http.resume.two', 'failed', null, $3::jsonb, now())`,
      [
        operation.id,
        existingClaimId,
        JSON.stringify([
          {
            path: "evidence[0].sourceId",
            code: "source_not_found",
            message: "Source does not exist.",
          },
        ]),
      ],
    );

    const recovered = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", content, idempotencyKey),
    });
    expect(recovered.response.status).toBe(200);
    expectNoStore(recovered.response, "recovered apply");
    expectSafeText(recovered.text, "recovered apply");
    const report = reportOf(recovered.body);
    expect(report.mode).toBe("apply");
    expect(report.total).toBe(3);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(1);
    expect(report.notProcessed).toBe(0);
    expect(report.aborted).toBe(false);
    expect(report.rows.map((row) => row.status)).toEqual(["success", "failed", "success"]);
    expect(rowOf(report, 1).claimId).toBe(existingClaimId);
    expect(rowOf(report, 2).issues).toEqual([
      {
        path: "evidence[0].sourceId",
        code: "source_not_found",
        message: "Source does not exist.",
      },
    ]);
    expect(rowOf(report, 2).claimId).toBeNull();
    expect(typeof rowOf(report, 3).claimId).toBe("string");
    expect(rowOf(report, 3).claimId).not.toBe(existingClaimId);

    // Row 1 was reused, row 2 stayed failed, only row 3 created a new claim.
    const claims = await claimsWithPrefix("imports.http.resume.");
    expect(claims.map((claim) => claim.claim_key).sort()).toEqual([
      "imports.http.resume.one",
      "imports.http.resume.three",
    ]);
    expect(claims.find((claim) => claim.claim_key === "imports.http.resume.one")?.id).toBe(
      existingClaimId,
    );
    const storedRows = await q(
      "select row_number, status, claim_id from claim_import_operation_rows where operation_id = $1 order by row_number",
      [operation.id],
    );
    expect(storedRows).toEqual([
      { row_number: 1, status: "success", claim_id: existingClaimId },
      { row_number: 2, status: "failed", claim_id: null },
      { row_number: 3, status: "success", claim_id: rowOf(report, 3).claimId },
    ]);
    const finished = await q1<{ status: string; report: unknown }>(
      "select status, report from claim_import_operations where id = $1",
      [operation.id],
    );
    expect(finished.status).toBe("completed");
    expect(finished.report).toEqual(report);

    // A further retry replays the stored report without creating new claims.
    const replay = await apiRequest(APPLY_PATH, {
      method: "POST",
      headers: ownerHeaders(),
      body: applyBody("json", content, idempotencyKey),
    });
    expect(replay.response.status).toBe(200);
    expect(replay.body).toEqual(recovered.body);
    expect(await claimsWithPrefix("imports.http.resume.")).toHaveLength(2);
  });
});
