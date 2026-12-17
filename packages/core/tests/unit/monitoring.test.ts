import { describe, expect, it } from "vitest";
import {
  MAX_MONITORING_ERROR_LENGTH,
  computeRunDurationMs,
  parseMonitoringJobRunsQuery,
  sanitizeMonitoringError,
  sanitizeQueueJobId,
  summarizeJobStats,
} from "../../src/index.ts";

describe("monitoring query parsing (unit)", () => {
  it("applies defaults for an empty query and ignores unknown/empty values", () => {
    const result = parseMonitoringJobRunsQuery({
      unknown: "value",
      status: "",
      jobType: "   ",
      page: "",
    });
    expect(result).toEqual({
      success: true,
      query: {
        status: null,
        jobType: null,
        sourceId: null,
        from: null,
        to: null,
        page: 1,
        pageSize: 20,
      },
    });
  });

  it("parses all valid filters from URLSearchParams", () => {
    const params = new URLSearchParams({
      status: "error",
      jobType: "source_monitor",
      sourceId: "0199f0a0-0000-7000-8000-000000000001",
      from: "2026-01-10",
      to: "2026-01-12",
      page: "3",
      pageSize: "50",
    });
    const result = parseMonitoringJobRunsQuery(params);
    expect(result).toEqual({
      success: true,
      query: {
        status: "error",
        jobType: "source_monitor",
        sourceId: "0199f0a0-0000-7000-8000-000000000001",
        from: "2026-01-10",
        to: "2026-01-12",
        page: 3,
        pageSize: 50,
      },
    });
  });

  it("trims values and takes the first element of repeated params", () => {
    const result = parseMonitoringJobRunsQuery({
      status: [" ok ", "error"],
      page: ["2", "9"],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.query.status).toBe("ok");
      expect(result.query.page).toBe(2);
    }
  });

  it("rejects invalid enum values, ids, dates and out-of-range paging", () => {
    expect(parseMonitoringJobRunsQuery({ status: "healthy" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ jobType: "poll" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ sourceId: "not-a-uuid" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ from: "2026-02-30" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ to: "12.01.2026" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ page: "0" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ page: "-1" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ page: "10001" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ pageSize: "0" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ pageSize: "101" }).success).toBe(false);
    expect(parseMonitoringJobRunsQuery({ pageSize: "10.5" }).success).toBe(false);
    const reversed = parseMonitoringJobRunsQuery({ from: "2026-01-12", to: "2026-01-10" });
    expect(reversed.success).toBe(false);
    if (!reversed.success) {
      expect(reversed.issues.some((issue) => issue.path === "to")).toBe(true);
    }
  });

  it("accepts the same day for from/to and maximum page size", () => {
    const result = parseMonitoringJobRunsQuery({
      from: "2026-01-10",
      to: "2026-01-10",
      pageSize: "100",
      page: "10000",
    });
    expect(result.success).toBe(true);
  });
});

describe("sanitizeMonitoringError (unit)", () => {
  it("returns null for missing, empty or non-string values", () => {
    expect(sanitizeMonitoringError(null)).toBeNull();
    expect(sanitizeMonitoringError(undefined)).toBeNull();
    expect(sanitizeMonitoringError(42)).toBeNull();
    expect(sanitizeMonitoringError({ message: "boom" })).toBeNull();
    expect(sanitizeMonitoringError("   \n\t ")).toBeNull();
  });

  it("keeps a normal safe message intact", () => {
    expect(sanitizeMonitoringError("HTTP 503 from upstream source")).toBe(
      "HTTP 503 from upstream source",
    );
  });

  it("strips stack frames and collapses multiline errors", () => {
    const raw = [
      "Error: request failed",
      "    at fetchSource (file:///app/apps/worker/src/source-monitor.ts:42:13)",
      "    at async runJob (/app/node_modules/pg-boss/index.js:10:5)",
      "  /app/apps/worker/dist/run-job.js:7:1",
      '  File "/app/worker.py", line 12, in main',
      "Caused by timeout",
    ].join("\n");
    const result = sanitizeMonitoringError(raw);
    expect(result).toBe("Error: request failed Caused by timeout");
    expect(result).not.toContain("at fetchSource");
    expect(result).not.toContain("node_modules");
    expect(result).not.toContain("File ");
  });

  it("masks connection strings, auth schemes and secret-like fields", () => {
    const raw = [
      "connect failed postgresql://stalcraft:supersecret@db.internal:5432/prod",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "api_key=sk-live-1234567890 password=hunter2",
      '{"token":"abc123","secret": "top-secret"}',
      "GET https://example.invalid/feed?api_key=leak123&page=2",
    ].join(" | ");
    const result = sanitizeMonitoringError(raw);
    expect(result).not.toBeNull();
    if (!result) return;
    for (const forbidden of [
      "supersecret",
      "db.internal",
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-live-1234567890",
      "hunter2",
      "abc123",
      "top-secret",
      "leak123",
    ]) {
      expect(result).not.toContain(forbidden);
    }
    expect(result).toContain("postgresql://***");
    expect(result).toContain("Bearer ***");
    expect(result).toContain("api_key=***");
    expect(result).toContain("page=2");
  });

  it("replaces a JSON stack field and strips control characters", () => {
    const raw = '{"message":"boom","stack":"Error: x\\n    at y"}';
    const result = sanitizeMonitoringError(raw);
    expect(result).not.toBeNull();
    expect(result).not.toContain("\\n    at y");
    expect(result).toContain('"stack":"***"');
  });

  it("truncates long errors to the maximum safe length", () => {
    const raw = "x".repeat(2000);
    const result = sanitizeMonitoringError(raw);
    expect(result).not.toBeNull();
    expect(result?.length).toBe(MAX_MONITORING_ERROR_LENGTH);
    expect(result?.endsWith("…")).toBe(true);
  });

  it("masks non-standard Authorization and Proxy-Authorization header values entirely", () => {
    const raw = [
      "Authorization: Token token_secret_111",
      "authorization: ApiKey apikey_secret_222",
      'AUTHORIZATION = Digest username="digest_secret_333", nonce="digest_nonce_444"',
      "Proxy-Authorization: CustomScheme proxy_secret_555",
      "Authorization : Token spaced_secret_666",
      'Authorization="Token equals_secret_777"',
      'Authorization: "Token quoted_secret_888"',
      "Authorization: 'Bearer bearer_secret_999'",
      "Authorization: Basic basic_secret_000",
      "Proxy-Authorization: Basic proxy_basic_secret_001",
      '{"Authorization":"Token json_secret_aaa","Proxy-Authorization":"ApiKey json_secret_bbb"}',
    ].join("\n");
    const result = sanitizeMonitoringError(raw);
    expect(result).not.toBeNull();
    if (!result) return;
    for (const forbidden of [
      "token_secret_111",
      "apikey_secret_222",
      "digest_secret_333",
      "digest_nonce_444",
      "proxy_secret_555",
      "spaced_secret_666",
      "equals_secret_777",
      "quoted_secret_888",
      "bearer_secret_999",
      "basic_secret_000",
      "proxy_basic_secret_001",
      "json_secret_aaa",
      "json_secret_bbb",
      "Token token_secret_111",
      "ApiKey apikey_secret_222",
    ]) {
      expect(result).not.toContain(forbidden);
    }
    expect(result).toContain("Authorization: ***");
    expect(result).toContain("authorization: ***");
    expect(result).toContain("AUTHORIZATION = ***");
    expect(result).toContain("Proxy-Authorization: ***");
    expect(result).toContain("Authorization : ***");
    expect(result).toContain('Authorization="***"');
    expect(result).toContain("Bearer ***");
    expect(result).toContain("Basic ***");
  });

  it("masks credentials in URLs of any scheme while keeping safe URL parts", () => {
    const raw = [
      "https://url_user:url_pass@example.invalid/feed?page=2",
      "http://plain_user:plain_pass@example.invalid/feed",
      "redis://redis_user:redis_pass@cache.internal:6379/0",
      "postgresql://pg_user:pg_pass@db.internal:5432/prod",
      "https://only_user@example.invalid/profile",
      "https://:only_pass@example.invalid/profile",
      "https://user_only:@example.invalid/profile",
      "email user@example.invalid and https://example.invalid/feed?email=user@example.invalid",
    ].join(" | ");
    const result = sanitizeMonitoringError(raw);
    expect(result).not.toBeNull();
    if (!result) return;
    for (const forbidden of [
      "url_user",
      "url_pass",
      "plain_user",
      "plain_pass",
      "redis_user",
      "redis_pass",
      "pg_user",
      "pg_pass",
      "db.internal",
      "only_user",
      "only_pass",
      "user_only",
    ]) {
      expect(result).not.toContain(forbidden);
    }
    expect(result).toContain("https://***@example.invalid/feed?page=2");
    expect(result).toContain("http://***@example.invalid/feed");
    expect(result).toContain("redis://***@cache.internal:6379/0");
    expect(result).toContain("postgresql://***");
    expect(result).toContain("https://***@example.invalid/profile");
    expect(result).toContain(
      "email user@example.invalid and https://example.invalid/feed?email=user@example.invalid",
    );
  });

  it("keeps masking Bearer, Basic, query secrets and JSON stack fields", () => {
    const raw = [
      "Authorization: Bearer bearer.secret.value",
      "Authorization: Basic dXNlcjpwYXNz",
      "GET https://example.invalid/feed?token=query_secret_123&page=2",
      '{"stack":"Error: boom\\n    at leak (file:///app/x.ts:1:1)","message":"ok"}',
    ].join(" | ");
    const result = sanitizeMonitoringError(raw);
    expect(result).not.toBeNull();
    if (!result) return;
    for (const forbidden of [
      "bearer.secret.value",
      "dXNlcjpwYXNz",
      "query_secret_123",
      "at leak",
      "file:///app/x.ts",
    ]) {
      expect(result).not.toContain(forbidden);
    }
    expect(result).toContain("Bearer ***");
    expect(result).toContain("Basic ***");
    expect(result).toContain("token=***");
    expect(result).toContain("page=2");
    expect(result).toContain('"stack":"***"');
  });

  it("bounds long sanitized errors that contain auth headers and URL credentials", () => {
    const token = `tok_${"a".repeat(40)}`;
    const raw = `https://long_user:long_pass@example.invalid/path | Authorization: Token ${token} | ${"x".repeat(800)}`;
    const result = sanitizeMonitoringError(raw);
    expect(result).not.toBeNull();
    if (!result) return;
    expect(result.length).toBeLessThanOrEqual(MAX_MONITORING_ERROR_LENGTH);
    expect(result.endsWith("…")).toBe(true);
    expect(result).not.toContain("long_user");
    expect(result).not.toContain("long_pass");
    expect(result).not.toContain(token);
    expect(result).toContain("https://***@example.invalid/path");
  });
});

describe("sanitizeQueueJobId (unit)", () => {
  it("accepts opaque ids and rejects whitespace, markup and overlong values", () => {
    expect(sanitizeQueueJobId(" 0199f0a0-0000-7000-8000-000000000001 ")).toBe(
      "0199f0a0-0000-7000-8000-000000000001",
    );
    expect(sanitizeQueueJobId("job_abc-1.2:3")).toBe("job_abc-1.2:3");
    expect(sanitizeQueueJobId("bad id")).toBeNull();
    expect(sanitizeQueueJobId("<script>")).toBeNull();
    expect(sanitizeQueueJobId("a".repeat(129))).toBeNull();
    expect(sanitizeQueueJobId("")).toBeNull();
    expect(sanitizeQueueJobId(null)).toBeNull();
  });
});

describe("summarizeJobStats (unit)", () => {
  it("keeps only allow-listed scalar fields with valid values", () => {
    const result = summarizeJobStats({
      attempt: 2,
      httpStatus: 200,
      bytes: 1024,
      skipped: false,
      duplicate: true,
      reason: "not_modified",
      adapter: "html-page",
      severity: "major",
      changeType: "modified",
      changeDetectJobState: "created",
      impactAnalyzeJobState: "retry",
    });
    expect(result).toEqual({
      attempt: 2,
      httpStatus: 200,
      bytes: 1024,
      skipped: false,
      duplicate: true,
      reason: "not_modified",
      adapter: "html-page",
      severity: "major",
      changeType: "modified",
      changeDetectJobState: "created",
      impactAnalyzeJobState: "retry",
    });
  });

  it("drops unknown keys, nested objects, secrets and invalid values", () => {
    const result = summarizeJobStats({
      attempt: -1,
      httpStatus: 200.5,
      bytes: "1024",
      linkedClaims: Number.MAX_SAFE_INTEGER,
      changed: "yes",
      reason: "Reason With Spaces",
      adapter: "UPPER",
      severity: "catastrophic",
      changeType: "unknown",
      changeDetectJobState: "running",
      fetchConfig: { headers: { authorization: "Bearer secret" } },
      rawResponse: "<html>secret</html>",
      error: "postgresql://user:pass@host/db",
      sourceId: "0199f0a0-0000-7000-8000-000000000001",
    });
    expect(result).toEqual({});
  });

  it("returns an empty object for non-object stats", () => {
    expect(summarizeJobStats(null)).toEqual({});
    expect(summarizeJobStats([])).toEqual({});
    expect(summarizeJobStats("stats")).toEqual({});
    expect(summarizeJobStats(123)).toEqual({});
  });
});

describe("computeRunDurationMs (unit)", () => {
  it("computes non-negative durations from timestamps", () => {
    expect(computeRunDurationMs("2026-01-10T10:00:00.000Z", "2026-01-10T10:00:01.250Z")).toBe(1250);
    expect(computeRunDurationMs("2026-01-10T10:00:00.000Z", "2026-01-10T10:00:00.000Z")).toBe(0);
  });

  it("returns null for unfinished, invalid or inconsistent timestamps", () => {
    expect(computeRunDurationMs("2026-01-10T10:00:00.000Z", null)).toBeNull();
    expect(computeRunDurationMs("not-a-date", "2026-01-10T10:00:00.000Z")).toBeNull();
    expect(computeRunDurationMs("2026-01-10T10:00:00.000Z", "2026-01-10T09:59:59.000Z")).toBeNull();
  });
});
