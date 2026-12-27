import { describe, expect, it } from "vitest";
import {
  MANUAL_OWNER_OBSERVATION_CODE,
  MANUAL_OWNER_OBSERVATION_URL,
  EXBO_ITEM_DATABASE_SOURCE_CODE,
  SOURCES_DEFAULT_PAGE_SIZE,
  defaultSourcesListQuery,
  isProtectedSourceCode,
  isValidSnapshotId,
  isValidSourceId,
  parseCreateSourceInput,
  parseSourceSnapshotsQuery,
  parseSourcesListQuery,
  parseUpdateSourceInput,
  summarizeFetchConfig,
  type SourceValidationIssue,
  type SourceValidationResult,
} from "../../src/index.ts";

const VALID_CREATE = {
  code: "test_source",
  title: "Test source",
  url: "https://example.invalid/feed",
  sourceType: "official_site",
} as const;

function expectIssues<T>(result: SourceValidationResult<T>): SourceValidationIssue[] {
  expect(result.success).toBe(false);
  if (result.success) {
    return [];
  }
  return [...result.issues];
}

function issuePaths<T>(result: SourceValidationResult<T>): string[] {
  return expectIssues(result).map((issue) => issue.path);
}

function issueCodes<T>(result: SourceValidationResult<T>): string[] {
  return expectIssues(result).map((issue) => issue.code);
}

describe("source constants (unit)", () => {
  it("exposes the protected manual seed constants and helpers", () => {
    expect(MANUAL_OWNER_OBSERVATION_CODE).toBe("manual_owner_observation");
    expect(MANUAL_OWNER_OBSERVATION_URL).toBe("manual://owner-observation");
    expect(EXBO_ITEM_DATABASE_SOURCE_CODE).toBe("stalzone_item_database_github");
    expect(isProtectedSourceCode("manual_owner_observation")).toBe(true);
    expect(isProtectedSourceCode(EXBO_ITEM_DATABASE_SOURCE_CODE)).toBe(true);
    expect(isProtectedSourceCode("test_source")).toBe(false);
    expect(isProtectedSourceCode("MANUAL_OWNER_OBSERVATION")).toBe(false);
  });

  it("validates source and snapshot UUID identifiers", () => {
    const id = "0199f0a0-0000-7000-8000-000000000001";
    expect(isValidSourceId(id)).toBe(true);
    expect(isValidSourceId(id.toUpperCase())).toBe(true);
    expect(isValidSourceId("not-a-uuid")).toBe(false);
    expect(isValidSourceId("0199f0a0-0000-7000-8000-00000000000g")).toBe(false);
    expect(isValidSourceId("")).toBe(false);
    expect(isValidSourceId(null)).toBe(false);
    expect(isValidSourceId(42)).toBe(false);
    expect(isValidSnapshotId(id)).toBe(true);
    expect(isValidSnapshotId("snapshot-1")).toBe(false);
    expect(isValidSnapshotId(undefined)).toBe(false);
  });
});

describe("parseCreateSourceInput (unit)", () => {
  it("accepts a minimal payload and applies safe defaults", () => {
    const result = parseCreateSourceInput(VALID_CREATE);
    expect(result).toEqual({
      success: true,
      data: {
        code: "test_source",
        title: "Test source",
        url: "https://example.invalid/feed",
        sourceType: "official_site",
        tier: 4,
        licenseNote: null,
        fetchConfig: {},
      },
    });
  });

  it("trims text fields, normalizes license note and accepts boundary tier values", () => {
    for (const tier of [0, 4]) {
      const result = parseCreateSourceInput({
        ...VALID_CREATE,
        code: "  test_source  ",
        title: "  Test source  ",
        url: "  https://example.invalid/feed  ",
        tier,
        licenseNote: "  CC BY 4.0  ",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.code).toBe("test_source");
        expect(result.data.title).toBe("Test source");
        expect(result.data.url).toBe("https://example.invalid/feed");
        expect(result.data.tier).toBe(tier);
        expect(result.data.licenseNote).toBe("CC BY 4.0");
      }
    }
    const emptyNote = parseCreateSourceInput({ ...VALID_CREATE, licenseNote: "   " });
    expect(emptyNote.success).toBe(true);
    if (emptyNote.success) {
      expect(emptyNote.data.licenseNote).toBeNull();
    }
    const nullNote = parseCreateSourceInput({ ...VALID_CREATE, licenseNote: null });
    expect(nullNote.success).toBe(true);
    if (nullNote.success) {
      expect(nullNote.data.licenseNote).toBeNull();
    }
  });

  it("accepts every non-reserved source type", () => {
    for (const sourceType of [
      "official_site",
      "official_news",
      "official_social",
      "patch_notes",
      "wiki",
      "community_guide",
      "video",
      "other",
    ]) {
      const result = parseCreateSourceInput({ ...VALID_CREATE, sourceType });
      expect(result.success).toBe(true);
    }
  });

  it("rejects non-object bodies with invalid_body", () => {
    for (const raw of [null, undefined, "text", 42, true, [], [{ ...VALID_CREATE }]]) {
      const result = parseCreateSourceInput(raw);
      expect(result).toEqual({
        success: false,
        issues: [
          { path: "", code: "invalid_body", message: "Request body must be a JSON object." },
        ],
      });
    }
  });

  it("rejects missing or invalid required fields with stable codes", () => {
    const missing = expectIssues(parseCreateSourceInput({}));
    expect(missing.map((issue) => issue.path).sort()).toEqual([
      "code",
      "sourceType",
      "title",
      "url",
    ]);
    expect(missing.every((issue) => issue.code.startsWith("invalid_"))).toBe(true);

    const cases: Array<[string, unknown, string]> = [
      ["code", "ab", "invalid_code"],
      ["code", "1source", "invalid_code"],
      ["code", "Source_Upper", "invalid_code"],
      ["code", "source with space", "invalid_code"],
      ["code", "a".repeat(65), "invalid_code"],
      ["code", 123, "invalid_code"],
      ["code", "manual_owner_observation", "reserved_code"],
      ["title", "", "invalid_title"],
      ["title", "   ", "invalid_title"],
      ["title", "x".repeat(201), "invalid_title"],
      ["title", 123, "invalid_title"],
      ["url", "", "invalid_url"],
      ["url", "not-a-url", "invalid_url"],
      ["url", "/relative/path", "invalid_url"],
      ["url", "ftp://example.invalid/feed", "invalid_url"],
      ["url", "javascript:alert(1)", "invalid_url"],
      ["url", "https://user:pass@example.invalid/feed", "invalid_url"],
      ["url", "https://example.invalid/a b", "invalid_url"],
      ["url", "https://example.invalid/\nfeed", "invalid_url"],
      ["url", `https://example.invalid/${"a".repeat(2048)}`, "invalid_url"],
      ["url", 123, "invalid_url"],
      ["sourceType", "blog", "invalid_source_type"],
      ["sourceType", "owner_observation", "reserved_source_type"],
      ["sourceType", null, "invalid_source_type"],
      ["tier", -1, "invalid_tier"],
      ["tier", 5, "invalid_tier"],
      ["tier", 1.5, "invalid_tier"],
      ["tier", "2", "invalid_tier"],
      ["licenseNote", 123, "invalid_license_note"],
      ["licenseNote", "x".repeat(501), "invalid_license_note"],
    ];
    for (const [field, value, expectedCode] of cases) {
      const result = parseCreateSourceInput({ ...VALID_CREATE, [field]: value });
      const issues = expectIssues(result);
      expect(issues, `${field}=${JSON.stringify(value)}`).toHaveLength(1);
      expect(issues[0]?.path).toBe(field);
      expect(issues[0]?.code).toBe(expectedCode);
    }
  });

  it("rejects system, immutable and unknown fields on create", () => {
    const immutableFields: Array<[string, unknown]> = [
      ["id", "0199f0a0-0000-7000-8000-000000000001"],
      ["created_at", "2026-01-01T00:00:00.000Z"],
      ["createdAt", "2026-01-01T00:00:00.000Z"],
      ["updated_at", "2026-01-01T00:00:00.000Z"],
      ["updatedAt", "2026-01-01T00:00:00.000Z"],
      ["last_checked_at", null],
      ["lastCheckedAt", null],
      ["last_success_at", null],
      ["lastSuccessAt", null],
      ["isProtected", false],
      ["snapshotCount", 0],
      ["fetchConfigSummary", {}],
    ];
    for (const [field, value] of immutableFields) {
      const result = parseCreateSourceInput({ ...VALID_CREATE, [field]: value });
      expect(issueCodes(result), field).toEqual(["immutable_field"]);
      expect(issuePaths(result), field).toEqual([field]);
    }

    const active = parseCreateSourceInput({ ...VALID_CREATE, isActive: true });
    expect(issueCodes(active)).toEqual(["field_not_allowed"]);
    expect(issuePaths(active)).toEqual(["isActive"]);

    const unknown = parseCreateSourceInput({ ...VALID_CREATE, somethingElse: 1 });
    expect(issueCodes(unknown)).toEqual(["unknown_field"]);
    expect(issuePaths(unknown)).toEqual(["somethingElse"]);
  });

  it("validates and normalizes fetchConfig", () => {
    const result = parseCreateSourceInput({
      ...VALID_CREATE,
      fetchConfig: {
        adapter: "RSS",
        manual: false,
        headers: {
          "X-Test": "value",
          "User-Agent": "stalcraft-test/1.0",
        },
        timeoutMs: 5000,
        maxResponseBytes: 2048,
        maxRedirects: 2,
        rateLimitPerMinute: 30,
      },
    });
    expect(result).toEqual({
      success: true,
      data: {
        ...VALID_CREATE,
        tier: 4,
        licenseNote: null,
        fetchConfig: {
          adapter: "feed",
          headers: {
            "x-test": "value",
            "user-agent": "stalcraft-test/1.0",
          },
          timeoutMs: 5000,
          maxResponseBytes: 2048,
          maxRedirects: 2,
          rateLimitPerMinute: 30,
        },
      },
    });

    for (const adapter of ["http", "HTTP", "feed", "atom"]) {
      const parsed = parseCreateSourceInput({
        ...VALID_CREATE,
        fetchConfig: { adapter },
      });
      expect(parsed.success).toBe(true);
    }

    const boundary = parseCreateSourceInput({
      ...VALID_CREATE,
      fetchConfig: {
        timeoutMs: 120_000,
        maxResponseBytes: 50 * 1024 * 1024,
        maxRedirects: 0,
        rateLimitPerMinute: 600,
      },
    });
    expect(boundary.success).toBe(true);

    const minimum = parseCreateSourceInput({
      ...VALID_CREATE,
      fetchConfig: {
        timeoutMs: 1_000,
        maxResponseBytes: 1_024,
        maxRedirects: 10,
        rateLimitPerMinute: 1,
      },
    });
    expect(minimum.success).toBe(true);

    // Null bounded values are treated as absent, matching the stored format.
    const nullBounded = parseCreateSourceInput({
      ...VALID_CREATE,
      fetchConfig: { timeoutMs: null, maxRedirects: null },
    });
    expect(nullBounded.success).toBe(true);
    if (nullBounded.success) {
      expect(nullBounded.data.fetchConfig).toEqual({});
    }
  });

  it("rejects invalid fetchConfig values with stable codes", () => {
    const cases: Array<[unknown, string, string]> = [
      ["not-an-object", "fetchConfig", "invalid_fetch_config"],
      [null, "fetchConfig", "invalid_fetch_config"],
      [[], "fetchConfig", "invalid_fetch_config"],
      [{ extra: 1 }, "fetchConfig.extra", "unknown_field"],
      [{ manual: true }, "fetchConfig.manual", "manual_not_allowed"],
      [{ manual: "true" }, "fetchConfig.manual", "invalid_fetch_config"],
      [{ adapter: "ftp" }, "fetchConfig.adapter", "invalid_adapter"],
      [{ adapter: 123 }, "fetchConfig.adapter", "invalid_adapter"],
      [{ timeoutMs: 999 }, "fetchConfig.timeoutMs", "invalid_fetch_config"],
      [{ timeoutMs: 120_001 }, "fetchConfig.timeoutMs", "invalid_fetch_config"],
      [{ timeoutMs: 1.5 }, "fetchConfig.timeoutMs", "invalid_fetch_config"],
      [{ timeoutMs: "5000" }, "fetchConfig.timeoutMs", "invalid_fetch_config"],
      [{ maxResponseBytes: 1_023 }, "fetchConfig.maxResponseBytes", "invalid_fetch_config"],
      [
        { maxResponseBytes: 50 * 1024 * 1024 + 1 },
        "fetchConfig.maxResponseBytes",
        "invalid_fetch_config",
      ],
      [{ maxRedirects: -1 }, "fetchConfig.maxRedirects", "invalid_fetch_config"],
      [{ maxRedirects: 11 }, "fetchConfig.maxRedirects", "invalid_fetch_config"],
      [{ rateLimitPerMinute: 0 }, "fetchConfig.rateLimitPerMinute", "invalid_fetch_config"],
      [{ rateLimitPerMinute: 601 }, "fetchConfig.rateLimitPerMinute", "invalid_fetch_config"],
      [{ headers: "Host: evil" }, "fetchConfig.headers", "invalid_headers"],
      [{ headers: [] }, "fetchConfig.headers", "invalid_headers"],
      [{ headers: { Host: "evil.invalid" } }, "fetchConfig.headers.Host", "forbidden_header"],
      [
        { headers: { "Content-Length": "10" } },
        "fetchConfig.headers.Content-Length",
        "forbidden_header",
      ],
      [
        { headers: { "Transfer-Encoding": "chunked" } },
        "fetchConfig.headers.Transfer-Encoding",
        "forbidden_header",
      ],
      [
        { headers: { "Bad Header": "value" } },
        "fetchConfig.headers.Bad Header",
        "invalid_header_name",
      ],
      [
        { headers: { "X-Test": "line\nbreak" } },
        "fetchConfig.headers.X-Test",
        "invalid_header_value",
      ],
      [
        { headers: { "X-Test": "null\0byte" } },
        "fetchConfig.headers.X-Test",
        "invalid_header_value",
      ],
      [
        { headers: { "X-Test": "x".repeat(1025) } },
        "fetchConfig.headers.X-Test",
        "invalid_header_value",
      ],
      [{ headers: { "X-Test": 123 } }, "fetchConfig.headers.X-Test", "invalid_header_value"],
      [
        { headers: { "X-Test": "a", "x-test": "b" } },
        "fetchConfig.headers.x-test",
        "duplicate_header",
      ],
    ];
    for (const [fetchConfig, expectedPath, expectedCode] of cases) {
      const result = parseCreateSourceInput({ ...VALID_CREATE, fetchConfig });
      const issues = expectIssues(result);
      expect(issues.length, JSON.stringify(fetchConfig)).toBeGreaterThanOrEqual(1);
      expect(issues[0]?.path, JSON.stringify(fetchConfig)).toBe(expectedPath);
      expect(issues[0]?.code, JSON.stringify(fetchConfig)).toBe(expectedCode);
    }

    const tooManyHeaders: Record<string, string> = {};
    for (let index = 0; index < 33; index += 1) {
      tooManyHeaders[`x-header-${index}`] = "value";
    }
    const many = parseCreateSourceInput({
      ...VALID_CREATE,
      fetchConfig: { headers: tooManyHeaders },
    });
    expect(issueCodes(many)).toEqual(["invalid_headers"]);
    expect(issuePaths(many)).toEqual(["fetchConfig.headers"]);

    const maxHeaders: Record<string, string> = {};
    for (let index = 0; index < 32; index += 1) {
      maxHeaders[`x-header-${index}`] = "value";
    }
    const allowed = parseCreateSourceInput({
      ...VALID_CREATE,
      fetchConfig: { headers: maxHeaders },
    });
    expect(allowed.success).toBe(true);
    if (allowed.success) {
      expect(Object.keys(allowed.data.fetchConfig.headers ?? {})).toHaveLength(32);
    }
  });
});

describe("parseUpdateSourceInput (unit)", () => {
  it("accepts editable fields, trims values and keeps only provided fields", () => {
    const result = parseUpdateSourceInput({
      title: "  Updated title  ",
      url: "  https://example.invalid/updated  ",
      sourceType: "wiki",
      tier: 2,
      licenseNote: null,
      fetchConfig: { adapter: "http", timeoutMs: 10_000 },
      isActive: false,
    });
    expect(result).toEqual({
      success: true,
      data: {
        title: "Updated title",
        url: "https://example.invalid/updated",
        sourceType: "wiki",
        tier: 2,
        licenseNote: null,
        fetchConfig: { adapter: "http", timeoutMs: 10_000 },
        isActive: false,
      },
    });

    const subset = parseUpdateSourceInput({ isActive: true });
    expect(subset).toEqual({ success: true, data: { isActive: true } });

    const clearedNote = parseUpdateSourceInput({ licenseNote: "   " });
    expect(clearedNote).toEqual({ success: true, data: { licenseNote: null } });

    const note = parseUpdateSourceInput({ licenseNote: "  Own notes  " });
    expect(note).toEqual({ success: true, data: { licenseNote: "Own notes" } });

    const clearedFetchConfig = parseUpdateSourceInput({ fetchConfig: {} });
    expect(clearedFetchConfig).toEqual({ success: true, data: { fetchConfig: {} } });
  });

  it("rejects empty patches and non-object bodies", () => {
    expect(issueCodes(parseUpdateSourceInput({}))).toEqual(["empty_patch"]);
    expect(issuePaths(parseUpdateSourceInput({}))).toEqual([""]);
    for (const raw of [null, undefined, "text", 42, [], [1]]) {
      expect(issueCodes(parseUpdateSourceInput(raw))).toEqual(["invalid_body"]);
    }
  });

  it("rejects system fields even when combined with valid edits", () => {
    const systemFields: Array<[string, unknown]> = [
      ["id", "0199f0a0-0000-7000-8000-000000000001"],
      ["code", "renamed_code"],
      ["created_at", "2026-01-01T00:00:00.000Z"],
      ["createdAt", "2026-01-01T00:00:00.000Z"],
      ["updated_at", "2026-01-01T00:00:00.000Z"],
      ["updatedAt", "2026-01-01T00:00:00.000Z"],
      ["last_checked_at", "2026-01-01T00:00:00.000Z"],
      ["lastCheckedAt", "2026-01-01T00:00:00.000Z"],
      ["last_success_at", "2026-01-01T00:00:00.000Z"],
      ["lastSuccessAt", "2026-01-01T00:00:00.000Z"],
      ["isProtected", true],
      ["snapshotCount", 5],
      ["fetchConfigSummary", {}],
    ];
    for (const [field, value] of systemFields) {
      const result = parseUpdateSourceInput({ title: "Allowed", [field]: value });
      const issues = expectIssues(result);
      expect(issues, field).toHaveLength(1);
      expect(issues[0]?.path, field).toBe(field);
      expect(issues[0]?.code, field).toBe("immutable_field");
    }

    const unknown = parseUpdateSourceInput({ title: "Allowed", extra: 1 });
    expect(issueCodes(unknown)).toEqual(["unknown_field"]);
    expect(issuePaths(unknown)).toEqual(["extra"]);
  });

  it("rejects invalid editable values with stable codes", () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ title: "" }, "title", "invalid_title"],
      [{ title: "x".repeat(201) }, "title", "invalid_title"],
      [{ title: 123 }, "title", "invalid_title"],
      [{ url: "ftp://example.invalid" }, "url", "invalid_url"],
      [{ url: "https://user:pass@example.invalid" }, "url", "invalid_url"],
      [{ sourceType: "owner_observation" }, "sourceType", "reserved_source_type"],
      [{ sourceType: "blog" }, "sourceType", "invalid_source_type"],
      [{ tier: 5 }, "tier", "invalid_tier"],
      [{ tier: -1 }, "tier", "invalid_tier"],
      [{ tier: 1.5 }, "tier", "invalid_tier"],
      [{ licenseNote: 42 }, "licenseNote", "invalid_license_note"],
      [{ licenseNote: "x".repeat(501) }, "licenseNote", "invalid_license_note"],
      [{ fetchConfig: null }, "fetchConfig", "invalid_fetch_config"],
      [{ fetchConfig: [] }, "fetchConfig", "invalid_fetch_config"],
      [{ fetchConfig: { manual: true } }, "fetchConfig.manual", "manual_not_allowed"],
      [
        { fetchConfig: { headers: { Host: "evil" } } },
        "fetchConfig.headers.Host",
        "forbidden_header",
      ],
      [{ isActive: "true" }, "isActive", "invalid_is_active"],
      [{ isActive: null }, "isActive", "invalid_is_active"],
    ];
    for (const [patch, expectedPath, expectedCode] of cases) {
      const result = parseUpdateSourceInput(patch);
      const issues = expectIssues(result);
      expect(issues, JSON.stringify(patch)).toHaveLength(1);
      expect(issues[0]?.path, JSON.stringify(patch)).toBe(expectedPath);
      expect(issues[0]?.code, JSON.stringify(patch)).toBe(expectedCode);
    }
  });
});

describe("sources query parsing (unit)", () => {
  it("applies defaults for an empty query and ignores unknown/empty values", () => {
    expect(parseSourcesListQuery({})).toEqual({
      success: true,
      data: {
        search: null,
        status: "all",
        page: 1,
        pageSize: SOURCES_DEFAULT_PAGE_SIZE,
      },
    });
    expect(
      parseSourcesListQuery({
        unknown: "value",
        search: "   ",
        status: "",
        page: "",
        pageSize: "",
      }),
    ).toEqual({
      success: true,
      data: {
        search: null,
        status: "all",
        page: 1,
        pageSize: 20,
      },
    });
    expect(defaultSourcesListQuery()).toEqual({
      search: null,
      status: "all",
      page: 1,
      pageSize: 20,
    });
  });

  it("parses search, status and pagination from URLSearchParams", () => {
    const params = new URLSearchParams({
      search: "  Official  ",
      status: "active",
      page: "3",
      pageSize: "50",
      ignored: "value",
    });
    expect(parseSourcesListQuery(params)).toEqual({
      success: true,
      data: {
        search: "Official",
        status: "active",
        page: 3,
        pageSize: 50,
      },
    });

    const inactive = parseSourcesListQuery({ status: "inactive" });
    expect(inactive.success).toBe(true);
    if (inactive.success) {
      expect(inactive.data.status).toBe("inactive");
    }

    const repeated = parseSourcesListQuery({
      status: [" active ", "inactive"],
      page: ["2", "9"],
      search: ["first", "second"],
    });
    expect(repeated).toEqual({
      success: true,
      data: { search: "first", status: "active", page: 2, pageSize: 20 },
    });

    const boundaries = parseSourcesListQuery({ page: "10000", pageSize: "100" });
    expect(boundaries).toEqual({
      success: true,
      data: { search: null, status: "all", page: 10000, pageSize: 100 },
    });
  });

  it("rejects invalid search, status and paging values with stable codes", () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ search: "x".repeat(101) }, "search", "invalid_search"],
      [{ search: 123 }, "search", "invalid_search"],
      [{ status: "enabled" }, "status", "invalid_status"],
      [{ status: 1 }, "status", "invalid_status"],
      [{ page: "0" }, "page", "invalid_page"],
      [{ page: "-1" }, "page", "invalid_page"],
      [{ page: "10001" }, "page", "invalid_page"],
      [{ page: "abc" }, "page", "invalid_page"],
      [{ page: "1.5" }, "page", "invalid_page"],
      [{ page: 2 }, "page", "invalid_page"],
      [{ pageSize: "0" }, "pageSize", "invalid_page_size"],
      [{ pageSize: "101" }, "pageSize", "invalid_page_size"],
      [{ pageSize: "10.5" }, "pageSize", "invalid_page_size"],
    ];
    for (const [raw, expectedPath, expectedCode] of cases) {
      const result = parseSourcesListQuery(raw);
      const issues = expectIssues(result);
      expect(issues, JSON.stringify(raw)).toHaveLength(1);
      expect(issues[0]?.path, JSON.stringify(raw)).toBe(expectedPath);
      expect(issues[0]?.code, JSON.stringify(raw)).toBe(expectedCode);
    }

    const multiple = parseSourcesListQuery({ status: "bad", page: "0", pageSize: "999" });
    expect(issueCodes(multiple).sort()).toEqual([
      "invalid_page",
      "invalid_page_size",
      "invalid_status",
    ]);
  });

  it("parses and validates snapshot history queries", () => {
    expect(parseSourceSnapshotsQuery({})).toEqual({
      success: true,
      data: { page: 1, pageSize: 20 },
    });
    expect(
      parseSourceSnapshotsQuery(new URLSearchParams({ page: "2", pageSize: "50", extra: "x" })),
    ).toEqual({
      success: true,
      data: { page: 2, pageSize: 50 },
    });
    const badPage = parseSourceSnapshotsQuery({ page: "0" });
    expect(issueCodes(badPage)).toEqual(["invalid_page"]);
    expect(issuePaths(badPage)).toEqual(["page"]);
    const badPageSize = parseSourceSnapshotsQuery({ pageSize: "101" });
    expect(issueCodes(badPageSize)).toEqual(["invalid_page_size"]);
    expect(issuePaths(badPageSize)).toEqual(["pageSize"]);
  });
});

describe("summarizeFetchConfig (unit)", () => {
  it("returns a non-sensitive summary without header values or unknown keys", () => {
    const summary = summarizeFetchConfig({
      adapter: "  feed  ",
      manual: true,
      headers: {
        authorization: "Bearer fixture-secret-token",
        "x-custom": "fixture-header-value",
      },
      timeoutMs: 5000,
      maxResponseBytes: 4096,
      maxRedirects: 3,
      rateLimitPerMinute: 30,
      secretKey: "fixture-unknown-secret",
    });
    expect(summary).toEqual({
      adapter: "feed",
      manual: true,
      timeoutMs: 5000,
      maxResponseBytes: 4096,
      maxRedirects: 3,
      rateLimitPerMinute: 30,
      headerCount: 2,
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("fixture-secret-token");
    expect(serialized).not.toContain("fixture-header-value");
    expect(serialized).not.toContain("fixture-unknown-secret");
    expect(serialized).not.toContain("secretKey");
  });

  it("tolerates malformed or missing fetch config values", () => {
    const empty = {
      adapter: null,
      manual: false,
      timeoutMs: null,
      maxResponseBytes: null,
      maxRedirects: null,
      rateLimitPerMinute: null,
      headerCount: 0,
    };
    expect(summarizeFetchConfig(null)).toEqual(empty);
    expect(summarizeFetchConfig(undefined)).toEqual(empty);
    expect(summarizeFetchConfig("raw")).toEqual(empty);
    expect(summarizeFetchConfig([])).toEqual(empty);
    expect(summarizeFetchConfig({ adapter: 123, headers: ["a"], timeoutMs: "fast" })).toEqual(
      empty,
    );
    expect(summarizeFetchConfig({ adapter: "x".repeat(100) })).toEqual({
      ...empty,
      adapter: "x".repeat(32),
    });
  });
});
