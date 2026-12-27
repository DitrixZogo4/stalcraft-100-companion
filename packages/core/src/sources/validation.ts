import { z } from "zod";
import { SOURCE_TYPES, type SourceType } from "../monitoring/types.ts";
import {
  FETCH_CONFIG_ADAPTERS,
  FETCH_CONFIG_LIMITS,
  MANUAL_OWNER_OBSERVATION_CODE,
  EXBO_ITEM_DATABASE_SOURCE_CODE,
  SOURCES_DEFAULT_PAGE_SIZE,
  SOURCES_MAX_PAGE,
  SOURCES_MAX_PAGE_SIZE,
  SOURCE_CODE_MAX_LENGTH,
  SOURCE_CODE_MIN_LENGTH,
  SOURCE_LICENSE_NOTE_MAX_LENGTH,
  SOURCE_SEARCH_MAX_LENGTH,
  SOURCE_STATUS_FILTERS,
  SOURCE_TIER_MAX,
  SOURCE_TIER_MIN,
  SOURCE_TITLE_MAX_LENGTH,
  SOURCE_URL_MAX_LENGTH,
  type NormalizedFetchConfig,
  type SourceCreateInput,
  type SourceFetchConfigSummary,
  type SourceStatusFilter,
  type SourceUpdateInput,
  type SourceValidationIssue,
  type SourceValidationResult,
  type SourcesListQuery,
  type SourceSnapshotsQuery,
} from "./types.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_CODE_PATTERN = new RegExp(
  `^[a-z][a-z0-9_-]{${SOURCE_CODE_MIN_LENGTH - 1},${SOURCE_CODE_MAX_LENGTH - 1}}$`,
);
const POSITIVE_INT_PATTERN = /^\d{1,9}$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const URL_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/;

const ALLOWED_FETCH_CONFIG_KEYS = new Set([
  "adapter",
  "manual",
  "headers",
  "timeoutMs",
  "maxResponseBytes",
  "maxRedirects",
  "rateLimitPerMinute",
]);

const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "upgrade",
  "expect",
  "te",
  "trailer",
  "accept-encoding",
  "proxy-authorization",
  "proxy-authenticate",
]);

const CREATE_ALLOWED_KEYS = new Set([
  "code",
  "title",
  "url",
  "sourceType",
  "tier",
  "licenseNote",
  "fetchConfig",
]);

const UPDATE_ALLOWED_KEYS = new Set([
  "title",
  "url",
  "sourceType",
  "tier",
  "licenseNote",
  "fetchConfig",
  "isActive",
]);

/** Fields managed by the server that clients must never send. */
const IMMUTABLE_FIELD_KEYS = new Set([
  "id",
  "code",
  "created_at",
  "createdAt",
  "updated_at",
  "updatedAt",
  "last_checked_at",
  "lastCheckedAt",
  "last_success_at",
  "lastSuccessAt",
  "isProtected",
  "snapshotCount",
  "fetchConfigSummary",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function addSourceIssue(
  ctx: z.RefinementCtx,
  path: PropertyKey[],
  sourceCode: string,
  message: string,
): void {
  ctx.addIssue({
    code: "custom",
    path,
    message,
    params: { sourceCode },
  });
}

export function isValidSourceId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isValidSnapshotId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isProtectedSourceCode(code: string): boolean {
  return code === MANUAL_OWNER_OBSERVATION_CODE || code === EXBO_ITEM_DATABASE_SOURCE_CODE;
}

const sourceCodeSchema = z
  .string()
  .trim()
  .min(
    SOURCE_CODE_MIN_LENGTH,
    `code must contain ${SOURCE_CODE_MIN_LENGTH} to ${SOURCE_CODE_MAX_LENGTH} characters.`,
  )
  .max(
    SOURCE_CODE_MAX_LENGTH,
    `code must contain ${SOURCE_CODE_MIN_LENGTH} to ${SOURCE_CODE_MAX_LENGTH} characters.`,
  )
  .regex(
    SOURCE_CODE_PATTERN,
    `code must match ^[a-z][a-z0-9_-]{${SOURCE_CODE_MIN_LENGTH - 1},${SOURCE_CODE_MAX_LENGTH - 1}}$ (lowercase letters, digits, "_" or "-").`,
  );

const titleSchema = z
  .string()
  .trim()
  .min(1, `Title must contain 1 to ${SOURCE_TITLE_MAX_LENGTH} characters.`)
  .max(SOURCE_TITLE_MAX_LENGTH, `Title must contain 1 to ${SOURCE_TITLE_MAX_LENGTH} characters.`);

const urlSchema = z
  .string()
  .trim()
  .min(1, `URL must contain 1 to ${SOURCE_URL_MAX_LENGTH} characters.`)
  .max(SOURCE_URL_MAX_LENGTH, `URL must contain 1 to ${SOURCE_URL_MAX_LENGTH} characters.`)
  .superRefine((value, ctx) => {
    if (URL_FORBIDDEN_CHARS.test(value)) {
      addSourceIssue(
        ctx,
        [],
        "invalid_url",
        "URL must not contain whitespace or control characters.",
      );
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      addSourceIssue(ctx, [], "invalid_url", "URL must be a valid absolute http(s) URL.");
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      addSourceIssue(ctx, [], "invalid_url", "URL scheme must be http or https.");
      return;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      addSourceIssue(ctx, [], "invalid_url", "URL must not contain credentials.");
      return;
    }
    if (parsed.hostname.length === 0) {
      addSourceIssue(ctx, [], "invalid_url", "URL must contain a hostname.");
    }
  });

const licenseNoteSchema = z
  .string()
  .trim()
  .max(
    SOURCE_LICENSE_NOTE_MAX_LENGTH,
    `License note must contain at most ${SOURCE_LICENSE_NOTE_MAX_LENGTH} characters.`,
  )
  .transform((value) => (value.length === 0 ? null : value))
  .nullable();

const sourceTypeSchema = z.enum(SOURCE_TYPES);

const tierSchema = z
  .number()
  .int(`tier must be an integer between ${SOURCE_TIER_MIN} and ${SOURCE_TIER_MAX}.`)
  .min(
    SOURCE_TIER_MIN,
    `tier must be an integer between ${SOURCE_TIER_MIN} and ${SOURCE_TIER_MAX}.`,
  )
  .max(
    SOURCE_TIER_MAX,
    `tier must be an integer between ${SOURCE_TIER_MIN} and ${SOURCE_TIER_MAX}.`,
  );

function boundedFetchConfigIntSchema(
  key: "timeoutMs" | "maxResponseBytes" | "maxRedirects" | "rateLimitPerMinute",
  min: number,
  max: number,
) {
  const message = `fetchConfig.${key} must be an integer between ${min} and ${max}.`;
  return z
    .number()
    .int(message)
    .min(min, message)
    .max(max, message)
    .nullable()
    .optional()
    .transform((value) => value ?? undefined);
}

const headersSchema = z
  .record(z.string(), z.string())
  .superRefine((value, ctx) => {
    const entries = Object.entries(value);
    if (entries.length > FETCH_CONFIG_LIMITS.maxHeaders) {
      addSourceIssue(
        ctx,
        [],
        "invalid_headers",
        `fetchConfig.headers must contain at most ${FETCH_CONFIG_LIMITS.maxHeaders} entries.`,
      );
      return;
    }
    const seen = new Set<string>();
    for (const [rawName, rawValue] of entries) {
      if (
        rawName.length === 0 ||
        rawName.length > FETCH_CONFIG_LIMITS.maxHeaderNameLength ||
        !HEADER_NAME_PATTERN.test(rawName)
      ) {
        addSourceIssue(ctx, [rawName], "invalid_header_name", "Header name is invalid.");
        continue;
      }
      const name = rawName.toLowerCase();
      if (FORBIDDEN_HEADERS.has(name)) {
        addSourceIssue(
          ctx,
          [rawName],
          "forbidden_header",
          `Header "${name}" is managed by the HTTP client and cannot be overridden.`,
        );
        continue;
      }
      if (rawValue.length > FETCH_CONFIG_LIMITS.maxHeaderValueLength || /[\r\n\0]/.test(rawValue)) {
        addSourceIssue(
          ctx,
          [rawName],
          "invalid_header_value",
          `Header "${name}" has an invalid value.`,
        );
        continue;
      }
      if (seen.has(name)) {
        addSourceIssue(
          ctx,
          [rawName],
          "duplicate_header",
          `Header "${name}" is defined more than once.`,
        );
        continue;
      }
      seen.add(name);
    }
  })
  .transform((value) => {
    const normalized: Record<string, string> = {};
    for (const [name, headerValue] of Object.entries(value)) {
      normalized[name.toLowerCase()] = headerValue;
    }
    return normalized;
  });

const fetchConfigSchema = z
  .looseObject({
    adapter: z
      .string()
      .transform((value) => value.trim().toLowerCase())
      .transform((value) => (value === "rss" || value === "atom" ? "feed" : value))
      .pipe(z.enum(FETCH_CONFIG_ADAPTERS))
      .optional(),
    manual: z.boolean().optional(),
    headers: headersSchema.optional(),
    timeoutMs: boundedFetchConfigIntSchema(
      "timeoutMs",
      FETCH_CONFIG_LIMITS.minTimeoutMs,
      FETCH_CONFIG_LIMITS.maxTimeoutMs,
    ),
    maxResponseBytes: boundedFetchConfigIntSchema(
      "maxResponseBytes",
      FETCH_CONFIG_LIMITS.minMaxResponseBytes,
      FETCH_CONFIG_LIMITS.maxMaxResponseBytes,
    ),
    maxRedirects: boundedFetchConfigIntSchema(
      "maxRedirects",
      FETCH_CONFIG_LIMITS.minMaxRedirects,
      FETCH_CONFIG_LIMITS.maxMaxRedirects,
    ),
    rateLimitPerMinute: boundedFetchConfigIntSchema(
      "rateLimitPerMinute",
      FETCH_CONFIG_LIMITS.minRateLimitPerMinute,
      FETCH_CONFIG_LIMITS.maxRateLimitPerMinute,
    ),
  })
  .superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (!ALLOWED_FETCH_CONFIG_KEYS.has(key)) {
        addSourceIssue(
          ctx,
          [key.slice(0, 64)],
          "unknown_field",
          `Unknown fetchConfig key "${key.slice(0, 64)}".`,
        );
      }
    }
    if (value.manual === true) {
      addSourceIssue(
        ctx,
        ["manual"],
        "manual_not_allowed",
        "Manual observation is reserved for the protected manual seed source.",
      );
    }
  })
  .transform((value): NormalizedFetchConfig => {
    return {
      ...(value.adapter !== undefined ? { adapter: value.adapter } : {}),
      ...(value.headers !== undefined && Object.keys(value.headers).length > 0
        ? { headers: value.headers }
        : {}),
      ...(value.timeoutMs !== undefined ? { timeoutMs: value.timeoutMs } : {}),
      ...(value.maxResponseBytes !== undefined ? { maxResponseBytes: value.maxResponseBytes } : {}),
      ...(value.maxRedirects !== undefined ? { maxRedirects: value.maxRedirects } : {}),
      ...(value.rateLimitPerMinute !== undefined
        ? { rateLimitPerMinute: value.rateLimitPerMinute }
        : {}),
    };
  });

const createSourceSchema = z
  .looseObject({
    code: sourceCodeSchema,
    title: titleSchema,
    url: urlSchema,
    sourceType: sourceTypeSchema,
    tier: tierSchema.default(4),
    licenseNote: licenseNoteSchema.optional(),
    fetchConfig: fetchConfigSchema.optional(),
  })
  .superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (CREATE_ALLOWED_KEYS.has(key)) {
        continue;
      }
      if (key === "isActive") {
        addSourceIssue(
          ctx,
          [key],
          "field_not_allowed",
          "New sources are always created inactive and cannot be activated on creation.",
        );
        continue;
      }
      if (IMMUTABLE_FIELD_KEYS.has(key)) {
        addSourceIssue(
          ctx,
          [key],
          "immutable_field",
          `Field "${key.slice(0, 64)}" is managed by the server and cannot be set.`,
        );
        continue;
      }
      addSourceIssue(
        ctx,
        [key.slice(0, 64)],
        "unknown_field",
        `Unknown field "${key.slice(0, 64)}".`,
      );
    }
    if (typeof value.code === "string" && isProtectedSourceCode(value.code)) {
      addSourceIssue(
        ctx,
        ["code"],
        "reserved_code",
        "code manual_owner_observation is reserved for the protected manual seed source.",
      );
    }
    if (value.sourceType === "owner_observation") {
      addSourceIssue(
        ctx,
        ["sourceType"],
        "reserved_source_type",
        "source_type owner_observation is reserved for the protected manual seed source.",
      );
    }
  })
  .transform((value): SourceCreateInput => ({
    code: value.code,
    title: value.title,
    url: value.url,
    sourceType: value.sourceType as SourceType,
    tier: value.tier,
    licenseNote: value.licenseNote ?? null,
    fetchConfig: value.fetchConfig ?? {},
  }));

const updateSourceSchema = z
  .looseObject({
    title: titleSchema.optional(),
    url: urlSchema.optional(),
    sourceType: sourceTypeSchema.optional(),
    tier: tierSchema.optional(),
    licenseNote: licenseNoteSchema.optional(),
    fetchConfig: fetchConfigSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      addSourceIssue(
        ctx,
        [],
        "empty_patch",
        "PATCH body must contain at least one editable field.",
      );
      return;
    }
    for (const key of keys) {
      if (UPDATE_ALLOWED_KEYS.has(key)) {
        continue;
      }
      if (IMMUTABLE_FIELD_KEYS.has(key)) {
        addSourceIssue(
          ctx,
          [key],
          "immutable_field",
          `Field "${key.slice(0, 64)}" is managed by the server and cannot be changed.`,
        );
        continue;
      }
      addSourceIssue(
        ctx,
        [key.slice(0, 64)],
        "unknown_field",
        `Unknown field "${key.slice(0, 64)}".`,
      );
    }
    if (value.sourceType === "owner_observation") {
      addSourceIssue(
        ctx,
        ["sourceType"],
        "reserved_source_type",
        "source_type owner_observation is reserved for the protected manual seed source.",
      );
    }
  });

function fallbackIssueCode(path: string): string {
  if (path === "") {
    return "invalid_body";
  }
  switch (path) {
    case "code":
      return "invalid_code";
    case "title":
      return "invalid_title";
    case "url":
      return "invalid_url";
    case "sourceType":
      return "invalid_source_type";
    case "tier":
      return "invalid_tier";
    case "licenseNote":
      return "invalid_license_note";
    case "isActive":
      return "invalid_is_active";
    case "fetchConfig":
      return "invalid_fetch_config";
    case "fetchConfig.adapter":
      return "invalid_adapter";
    case "fetchConfig.headers":
      return "invalid_headers";
    case "search":
      return "invalid_search";
    case "status":
      return "invalid_status";
    case "page":
      return "invalid_page";
    case "pageSize":
      return "invalid_page_size";
    default:
      if (path.startsWith("fetchConfig.headers.")) {
        return "invalid_header_value";
      }
      if (path.startsWith("fetchConfig.")) {
        return "invalid_fetch_config";
      }
      return "invalid_value";
  }
}

function mapZodIssues(error: z.ZodError): SourceValidationIssue[] {
  const mapped: SourceValidationIssue[] = [];
  const seen = new Set<string>();
  for (const issue of error.issues) {
    const path = issue.path.map(String).join(".");
    let code: string;
    if (issue.code === "custom") {
      const explicit = (issue.params as { sourceCode?: unknown } | undefined)?.sourceCode;
      code = typeof explicit === "string" ? explicit : fallbackIssueCode(path);
    } else {
      code = fallbackIssueCode(path);
    }
    const dedupeKey = `${path}|${code}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    mapped.push({ path, code, message: issue.message });
  }
  return mapped;
}

export function parseCreateSourceInput(raw: unknown): SourceValidationResult<SourceCreateInput> {
  if (!isPlainObject(raw)) {
    return {
      success: false,
      issues: [{ path: "", code: "invalid_body", message: "Request body must be a JSON object." }],
    };
  }
  const parsed = createSourceSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  return { success: true, data: parsed.data };
}

export function parseUpdateSourceInput(raw: unknown): SourceValidationResult<SourceUpdateInput> {
  if (!isPlainObject(raw)) {
    return {
      success: false,
      issues: [{ path: "", code: "invalid_body", message: "Request body must be a JSON object." }],
    };
  }
  const parsed = updateSourceSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  const data = parsed.data;
  const patch: {
    title?: string;
    url?: string;
    sourceType?: SourceType;
    tier?: number;
    licenseNote?: string | null;
    fetchConfig?: NormalizedFetchConfig;
    isActive?: boolean;
  } = {};
  if (Object.hasOwn(raw, "title") && data.title !== undefined) {
    patch.title = data.title;
  }
  if (Object.hasOwn(raw, "url") && data.url !== undefined) {
    patch.url = data.url;
  }
  if (Object.hasOwn(raw, "sourceType") && data.sourceType !== undefined) {
    patch.sourceType = data.sourceType;
  }
  if (Object.hasOwn(raw, "tier") && data.tier !== undefined) {
    patch.tier = data.tier;
  }
  if (Object.hasOwn(raw, "licenseNote")) {
    patch.licenseNote = data.licenseNote ?? null;
  }
  if (Object.hasOwn(raw, "fetchConfig") && data.fetchConfig !== undefined) {
    patch.fetchConfig = data.fetchConfig;
  }
  if (Object.hasOwn(raw, "isActive") && data.isActive !== undefined) {
    patch.isActive = data.isActive;
  }
  if (Object.keys(patch).length === 0) {
    return {
      success: false,
      issues: [
        {
          path: "",
          code: "empty_patch",
          message: "PATCH body must contain at least one editable field.",
        },
      ],
    };
  }
  return { success: true, data: patch };
}

function normalizeRawQuery(
  raw: Record<string, unknown> | URLSearchParams,
): Record<string, unknown> {
  let source: Record<string, unknown>;
  if (raw instanceof URLSearchParams) {
    const collected: Record<string, unknown> = {};
    for (const key of new Set(raw.keys())) {
      const value = raw.get(key);
      if (value !== null) {
        collected[key] = value;
      }
    }
    source = collected;
  } else {
    source = raw;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(source)) {
    const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        normalized[key] = trimmed;
      }
      continue;
    }
    if (value !== undefined && value !== null) {
      normalized[key] = value;
    }
  }
  return normalized;
}

function positiveIntString(max: number, message: string) {
  return z
    .string()
    .regex(POSITIVE_INT_PATTERN, message)
    .transform((value) => Number(value))
    .pipe(z.number().int().min(1, message).max(max, message));
}

const sourcesListQuerySchema = z.object({
  search: z
    .string()
    .max(
      SOURCE_SEARCH_MAX_LENGTH,
      `search must contain at most ${SOURCE_SEARCH_MAX_LENGTH} characters.`,
    )
    .optional(),
  status: z.enum(SOURCE_STATUS_FILTERS).optional(),
  page: positiveIntString(
    SOURCES_MAX_PAGE,
    `page must be an integer between 1 and ${SOURCES_MAX_PAGE}.`,
  ).optional(),
  pageSize: positiveIntString(
    SOURCES_MAX_PAGE_SIZE,
    `pageSize must be an integer between 1 and ${SOURCES_MAX_PAGE_SIZE}.`,
  ).optional(),
});

export function parseSourcesListQuery(
  raw: Record<string, unknown> | URLSearchParams,
): SourceValidationResult<SourcesListQuery> {
  const parsed = sourcesListQuerySchema.safeParse(normalizeRawQuery(raw));
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  const data = parsed.data;
  return {
    success: true,
    data: {
      search: data.search ?? null,
      status: (data.status ?? "all") as SourceStatusFilter,
      page: data.page ?? 1,
      pageSize: data.pageSize ?? SOURCES_DEFAULT_PAGE_SIZE,
    },
  };
}

export function defaultSourcesListQuery(): SourcesListQuery {
  return {
    search: null,
    status: "all",
    page: 1,
    pageSize: SOURCES_DEFAULT_PAGE_SIZE,
  };
}

const sourceSnapshotsQuerySchema = z.object({
  page: positiveIntString(
    SOURCES_MAX_PAGE,
    `page must be an integer between 1 and ${SOURCES_MAX_PAGE}.`,
  ).optional(),
  pageSize: positiveIntString(
    SOURCES_MAX_PAGE_SIZE,
    `pageSize must be an integer between 1 and ${SOURCES_MAX_PAGE_SIZE}.`,
  ).optional(),
});

export function parseSourceSnapshotsQuery(
  raw: Record<string, unknown> | URLSearchParams,
): SourceValidationResult<SourceSnapshotsQuery> {
  const parsed = sourceSnapshotsQuerySchema.safeParse(normalizeRawQuery(raw));
  if (!parsed.success) {
    return { success: false, issues: mapZodIssues(parsed.error) };
  }
  const data = parsed.data;
  return {
    success: true,
    data: {
      page: data.page ?? 1,
      pageSize: data.pageSize ?? SOURCES_DEFAULT_PAGE_SIZE,
    },
  };
}

/**
 * Leniently extracts the non-sensitive parts of a stored `fetch_config`.
 * Header values and unknown keys are intentionally never returned.
 */
export function summarizeFetchConfig(raw: unknown): SourceFetchConfigSummary {
  const source = isPlainObject(raw) ? raw : {};
  const adapter =
    typeof source.adapter === "string" && source.adapter.trim().length > 0
      ? source.adapter.trim().slice(0, 32)
      : null;
  const bounded = (key: string): number | null => {
    const value = source[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  const headers = isPlainObject(source.headers) ? Object.keys(source.headers) : [];
  return {
    adapter,
    manual: source.manual === true,
    timeoutMs: bounded("timeoutMs"),
    maxResponseBytes: bounded("maxResponseBytes"),
    maxRedirects: bounded("maxRedirects"),
    rateLimitPerMinute: bounded("rateLimitPerMinute"),
    headerCount: headers.length,
  };
}
