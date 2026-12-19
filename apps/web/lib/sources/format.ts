import type {
  SourceFetchConfigSummary,
  SourceSnapshotListItem,
  SourceSnapshotsQuery,
  SourceStatusFilter,
  SourceType,
  SourcesListQuery,
} from "@stalcraft/core";

/**
 * Source types that the owner may assign to ordinary sources. Kept as a local
 * runtime list so client components never import the server-side core barrel.
 */
export const CREATABLE_SOURCE_TYPES: readonly SourceType[] = [
  "official_site",
  "official_news",
  "official_social",
  "patch_notes",
  "wiki",
  "community_guide",
  "video",
  "other",
];

export const SOURCE_TIER_OPTIONS = [0, 1, 2, 3, 4] as const;

export const SOURCE_STATUS_LABELS: Record<SourceStatusFilter, string> = {
  all: "Все источники",
  active: "Активные",
  inactive: "Неактивные",
};

export const SOURCE_STATUS_FILTER_OPTIONS: readonly SourceStatusFilter[] = [
  "all",
  "active",
  "inactive",
];

/** Human-readable activity state of a registry source. */
export function formatSourceStatus(isActive: boolean): string {
  return isActive ? "Активен" : "Неактивен";
}

export function formatSnapshotHttpStatus(httpStatus: number): string {
  return `HTTP ${httpStatus}`;
}

/**
 * Builds a `/sources` URL preserving active search/status filters and
 * resetting/setting pagination. Default values are omitted for clean URLs.
 */
export function buildSourcesHref(
  query: SourcesListQuery,
  overrides: Partial<Pick<SourcesListQuery, "page">> = {},
): string {
  const params = new URLSearchParams();
  if (query.search) {
    params.set("search", query.search);
  }
  if (query.status !== "all") {
    params.set("status", query.status);
  }
  const page = overrides.page ?? query.page;
  if (page > 1) {
    params.set("page", String(page));
  }
  if (query.pageSize !== 20) {
    params.set("pageSize", String(query.pageSize));
  }
  const serialized = params.toString();
  return serialized.length > 0 ? `/sources?${serialized}` : "/sources";
}

/** Builds a source card URL with pagination for the snapshot history block. */
export function buildSnapshotHistoryHref(
  sourceId: string,
  query: SourceSnapshotsQuery,
  overrides: Partial<Pick<SourceSnapshotsQuery, "page">> = {},
): string {
  const params = new URLSearchParams();
  const page = overrides.page ?? query.page;
  if (page > 1) {
    params.set("page", String(page));
  }
  if (query.pageSize !== 20) {
    params.set("pageSize", String(query.pageSize));
  }
  const base = `/sources/${encodeURIComponent(sourceId)}`;
  const serialized = params.toString();
  return serialized.length > 0 ? `${base}?${serialized}#snapshots` : `${base}#snapshots`;
}

export interface FetchConfigSummaryEntry {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

/**
 * Formats the non-sensitive `fetchConfigSummary`. Header names/values are
 * never available here; only their count is shown.
 */
export function formatFetchConfigSummary(
  summary: SourceFetchConfigSummary,
): FetchConfigSummaryEntry[] {
  return [
    { key: "adapter", label: "Адаптер", value: summary.adapter ?? "не задан" },
    { key: "manual", label: "Ручное наблюдение", value: summary.manual ? "да" : "нет" },
    {
      key: "timeoutMs",
      label: "Таймаут",
      value: summary.timeoutMs !== null ? `${summary.timeoutMs} мс` : "—",
    },
    {
      key: "maxResponseBytes",
      label: "Максимум ответа",
      value: summary.maxResponseBytes !== null ? `${summary.maxResponseBytes} байт` : "—",
    },
    {
      key: "maxRedirects",
      label: "Максимум редиректов",
      value: summary.maxRedirects !== null ? String(summary.maxRedirects) : "—",
    },
    {
      key: "rateLimitPerMinute",
      label: "Лимит запросов в минуту",
      value: summary.rateLimitPerMinute !== null ? String(summary.rateLimitPerMinute) : "—",
    },
    { key: "headerCount", label: "Заголовков", value: String(summary.headerCount) },
  ];
}

/** Explains the bounded snapshot preview without exposing raw storage data. */
export function describeSnapshotPreview(
  snapshot: Pick<SourceSnapshotListItem, "preview" | "previewTruncated" | "normalizedTextLength">,
): string {
  if (snapshot.preview === null) {
    return "Нормализованный текст отсутствует.";
  }
  if (snapshot.previewTruncated) {
    const total = snapshot.normalizedTextLength ?? snapshot.preview.length;
    return `Показаны первые ${snapshot.preview.length} символов из ${total}.`;
  }
  const length = snapshot.normalizedTextLength ?? snapshot.preview.length;
  return `Длина нормализованного текста: ${length} символов.`;
}

const SOURCE_ISSUE_MESSAGES: Record<string, string> = {
  invalid_body: "Тело запроса должно быть корректным JSON-объектом.",
  invalid_code:
    "Код должен содержать 3–64 символа: строчные латинские буквы, цифры, «_» или «-», начинаться с буквы.",
  reserved_code: "Код manual_owner_observation зарезервирован для защищённого источника.",
  invalid_title: "Название обязательно и должно быть не длиннее 200 символов.",
  invalid_url:
    "URL должен быть абсолютным http(s)-адресом без логина, пароля, пробелов и управляющих символов.",
  invalid_source_type: "Недопустимый тип источника.",
  reserved_source_type:
    "Тип «Наблюдение владельца» зарезервирован для защищённого источника manual_owner_observation.",
  invalid_tier: "Уровень доверия должен быть целым числом от 0 до 4.",
  invalid_license_note: "Заметка о лицензии должна быть строкой не длиннее 500 символов.",
  invalid_fetch_config: "Некорректные настройки загрузки fetchConfig.",
  invalid_adapter: "Адаптер загрузки должен быть http или feed (rss/atom нормализуются в feed).",
  manual_not_allowed: "Ручное наблюдение зарезервировано для защищённого источника.",
  invalid_headers: "Заголовки должны быть объектом не более чем из 32 пар имя–значение.",
  invalid_header_name: "Некорректное имя HTTP-заголовка.",
  forbidden_header: "Этот HTTP-заголовок управляется клиентом и не может быть переопределён.",
  invalid_header_value: "Некорректное значение HTTP-заголовка.",
  duplicate_header: "HTTP-заголовок указан более одного раза.",
  invalid_is_active: "Состояние активности должно быть логическим значением.",
  immutable_field: "Это системное поле управляется сервером и не может быть изменено.",
  field_not_allowed: "Новые источники всегда создаются неактивными.",
  empty_patch: "Нет изменений для сохранения.",
  unknown_field: "Неизвестное поле запроса.",
  invalid_search: "Строка поиска должна быть не длиннее 100 символов.",
  invalid_status: "Недопустимый фильтр состояния.",
  invalid_page: "Некорректный номер страницы.",
  invalid_page_size: "Некорректный размер страницы.",
};

/** Translates a validation issue into a human-readable Russian message. */
export function describeSourceIssue(issue: {
  readonly code: string;
  readonly message: string;
}): string {
  return SOURCE_ISSUE_MESSAGES[issue.code] ?? issue.message;
}

export function formatIssueLine(issue: {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}): string {
  const text = describeSourceIssue(issue);
  return issue.path.length > 0 ? `${issue.path}: ${text}` : text;
}
