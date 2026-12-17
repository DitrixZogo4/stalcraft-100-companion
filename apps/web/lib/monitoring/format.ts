import type {
  JobRunStatus,
  JobType,
  MonitoringJobRunsQuery,
  SafeJobStats,
  SourceType,
} from "@stalcraft/core";

export const JOB_RUN_STATUS_LABELS: Record<JobRunStatus, string> = {
  running: "Выполняется",
  ok: "Успешно",
  error: "Ошибка",
  skipped: "Пропущено",
};

export const JOB_RUN_STATUS_TONES: Record<JobRunStatus, string> = {
  running: "badge-info",
  ok: "badge-ok",
  error: "badge-error",
  skipped: "badge-muted",
};

export const JOB_TYPE_LABELS: Record<JobType, string> = {
  source_monitor: "Опрос источника",
  change_detect: "Обнаружение изменений",
  impact_analyze: "Анализ влияния",
  backup: "Резервное копирование",
  export: "Экспорт",
  link_check: "Проверка ссылок",
  promo_expiry: "Истечение промокодов",
  other: "Другое",
};

export const SOURCE_TYPE_LABELS: Record<SourceType, string> = {
  official_site: "Официальный сайт",
  official_news: "Официальные новости",
  official_social: "Официальные соцсети",
  patch_notes: "Патчноуты",
  wiki: "Вики",
  community_guide: "Гайд сообщества",
  video: "Видео",
  owner_observation: "Наблюдение владельца",
  other: "Другое",
};

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "UTC",
});

/** Formats an ISO timestamp deterministically in UTC, or "—" when absent. */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return `${DATE_TIME_FORMATTER.format(date)} UTC`;
}

/** Formats a computed duration in milliseconds, or "—" when unavailable. */
export function formatDuration(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
    return "—";
  }
  if (durationMs < 0) {
    return "—";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)} мс`;
  }
  if (durationMs < 60_000) {
    const seconds = (durationMs / 1000).toFixed(1).replace(".", ",");
    return `${seconds} с`;
  }
  const totalSeconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes} мин ${seconds} с`;
  }
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return `${hours} ч ${restMinutes} мин`;
}

export function formatJobRunStatus(status: JobRunStatus): string {
  return JOB_RUN_STATUS_LABELS[status];
}

export function formatJobType(jobType: JobType): string {
  return JOB_TYPE_LABELS[jobType];
}

export function formatSourceType(sourceType: SourceType): string {
  return SOURCE_TYPE_LABELS[sourceType];
}

export function formatTier(tier: number): string {
  return `S${tier}`;
}

const STAT_LABELS: Record<keyof SafeJobStats, string> = {
  attempt: "Попытка",
  httpStatus: "HTTP-статус",
  bytes: "Размер, байт",
  addedLines: "Добавлено строк",
  removedLines: "Удалено строк",
  linkedClaims: "Связанных утверждений",
  claimsMarked: "Помечено утверждений",
  claimsAlreadyNeedsReview: "Уже на проверке",
  entitiesRecorded: "Записано сущностей",
  guidesFlagged: "Затронуто гайдов",
  guideVersionsFlagged: "Помечено версий гайдов",
  reviewItemsCreated: "Создано задач ревью",
  reviewItemsExisting: "Существующих задач ревью",
  impactItems: "Элементов анализа",
  reviewItemLinks: "Связей с ревью",
  skipped: "Пропущено",
  duplicate: "Повторная доставка",
  baseline: "Базовый снимок",
  changed: "Есть изменения",
  notModified: "Без изменений (304)",
  smoke: "Smoke-задание",
  changeDetectJobRequeued: "change_detect переставлено",
  impactAnalyzeJobRequeued: "impact_analyze переставлено",
  reason: "Причина",
  adapter: "Адаптер",
  severity: "Важность",
  changeType: "Тип изменения",
  changeDetectJobState: "Состояние change_detect",
  impactAnalyzeJobState: "Состояние impact_analyze",
};

export interface FormattedStat {
  readonly key: keyof SafeJobStats;
  readonly label: string;
  readonly value: string;
}

/** Turns allow-listed stats into human-readable Russian chips. */
export function formatStats(stats: SafeJobStats): FormattedStat[] {
  const entries: FormattedStat[] = [];
  for (const key of Object.keys(STAT_LABELS) as (keyof SafeJobStats)[]) {
    const value = stats[key];
    if (value === undefined) {
      continue;
    }
    let display: string;
    if (typeof value === "boolean") {
      display = value ? "да" : "нет";
    } else {
      display = String(value);
    }
    entries.push({ key, label: STAT_LABELS[key], value: display });
  }
  return entries;
}

/**
 * Builds a `/monitoring` URL preserving active filters and resetting/setting
 * pagination. Empty/null values are omitted for clean shareable URLs.
 */
export function buildMonitoringHref(
  query: MonitoringJobRunsQuery,
  overrides: Partial<Pick<MonitoringJobRunsQuery, "page">> = {},
): string {
  const params = new URLSearchParams();
  if (query.status) {
    params.set("status", query.status);
  }
  if (query.jobType) {
    params.set("jobType", query.jobType);
  }
  if (query.sourceId) {
    params.set("sourceId", query.sourceId);
  }
  if (query.from) {
    params.set("from", query.from);
  }
  if (query.to) {
    params.set("to", query.to);
  }
  const page = overrides.page ?? query.page;
  if (page > 1) {
    params.set("page", String(page));
  }
  if (query.pageSize !== 20) {
    params.set("pageSize", String(query.pageSize));
  }
  const serialized = params.toString();
  return serialized.length > 0 ? `/monitoring?${serialized}#history` : "/monitoring#history";
}

/** Returns the visible page window (up to 5 pages) around the current page. */
export function paginationWindow(page: number, totalPages: number): number[] {
  if (totalPages <= 0) {
    return [];
  }
  const clampedPage = Math.min(Math.max(page, 1), totalPages);
  const windowSize = Math.min(5, totalPages);
  let start = clampedPage - Math.floor(windowSize / 2);
  if (start < 1) {
    start = 1;
  }
  if (start + windowSize - 1 > totalPages) {
    start = totalPages - windowSize + 1;
  }
  const pages: number[] = [];
  for (let index = 0; index < windowSize; index += 1) {
    pages.push(start + index);
  }
  return pages;
}
