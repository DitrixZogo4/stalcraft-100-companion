import type {
  ClaimImportFormat,
  ClaimImportRowStatus,
  ClaimImportRowReport,
  ClaimImportReport,
} from "@stalcraft/core";

/**
 * Runtime label/option maps for the owner imports UI. Kept local (type-only
 * core imports) so client components never pull server-side core modules.
 */

export const IMPORT_FORMAT_OPTIONS: readonly ClaimImportFormat[] = ["json", "yaml"];

export const IMPORT_FORMAT_LABELS: Record<ClaimImportFormat, string> = {
  json: "JSON",
  yaml: "YAML",
};

export const IMPORT_ROW_STATUS_LABELS: Record<ClaimImportRowStatus, string> = {
  success: "Успешно",
  failed: "Ошибка",
  not_processed: "Не обработано",
};

export const IMPORT_ROW_STATUS_TONES: Record<ClaimImportRowStatus, string> = {
  success: "badge-ok",
  failed: "badge-error",
  not_processed: "badge-muted",
};

/**
 * Detects the import format from a file name extension. Returns null for
 * unknown extensions so the owner can pick the format explicitly.
 */
export function detectImportFormatFromFileName(fileName: string): ClaimImportFormat | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".json")) {
    return "json";
  }
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
    return "yaml";
  }
  return null;
}

/** Human-readable byte size for the selected file hint (binary units). */
export function formatImportFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 Б";
  }
  if (bytes < 1024) {
    return `${bytes} Б`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1).replace(".", ",")} КиБ`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2).replace(".", ",")} МиБ`;
}

/**
 * Russian descriptions for stable import issue codes. Unknown codes fall back
 * to the safe message returned by the server (never a stack trace or raw DB
 * error).
 */
const IMPORT_ISSUE_MESSAGES: Record<string, string> = {
  invalid_file: "Файл не соответствует формату импорта.",
  file_too_large: "Файл больше допустимого размера (256 КиБ).",
  empty_file: "Файл пуст: нет данных для импорта.",
  multiple_documents: "YAML-файл должен содержать ровно один документ.",
  duplicate_key: "В YAML-файле есть повторяющиеся ключи.",
  unsupported_yaml_tag: "YAML-теги и пользовательские типы в файле запрещены.",
  file_too_complex: "Структура файла слишком сложная (слишком много алиасов или вложенности).",
  unsupported_schema_version: "Поддерживается только schemaVersion: 1.",
  invalid_kind: 'kind должен быть "claims".',
  too_many_records: "В файле больше 500 записей.",
  invalid_record: "Запись импорта должна быть объектом.",
  evidence_required: "У каждой записи должно быть хотя бы одно доказательство.",
  evidence_limit_exceeded: "На одну запись допускается не больше 20 доказательств.",
  invalid_value: "value должно быть корректным JSON-значением и не может быть null.",
  value_too_large: "Значение value слишком большое.",
  unknown_field: "Неизвестное поле: импорт не игнорирует лишние поля.",
  immutable_field: "Системное поле управляется сервером и не может быть задано в файле.",
  subject_field_not_allowed:
    "Поле субъекта не допускается: используйте subject.type и subject.revisionId.",
  invalid_claim_key: "Некорректный claimKey.",
  invalid_subject: "Некорректный субъект записи.",
  invalid_subject_type: "Недопустимый тип субъекта (subject.type).",
  invalid_subject_revision_id: "revisionId должен быть корректным UUID.",
  invalid_confidence: "Недопустимое значение confidence.",
  confidence_review_required:
    'Новые утверждения можно импортировать только со статусом "unconfirmed".',
  invalid_notes: "Заметки слишком длинные или некорректные.",
  invalid_evidence: "Некорректное доказательство.",
  invalid_source_id: "sourceId должен быть корректным UUID.",
  invalid_snapshot_id: "snapshotId должен быть корректным UUID или null.",
  invalid_evidence_url: "Некорректный URL доказательства.",
  invalid_manual_url: "URL ручного наблюдения должен быть точно manual://owner-observation.",
  invalid_quote: "Цитата слишком длинная или некорректная.",
  invalid_locator: "Локатор слишком длинный или некорректный.",
  invalid_seen_at: "seenAt должен быть датой ISO-8601 с часовым поясом.",
  manual_observation_description_required:
    "Для ручного наблюдения нужна непустая цитата или локатор.",
  source_not_found: "Источник (sourceId) не существует.",
  snapshot_not_found: "Снимок (snapshotId) не существует.",
  snapshot_source_mismatch: "Снимок принадлежит другому источнику.",
  subject_not_found: "Ревизия субъекта (subject.revisionId) не существует.",
  manual_source_url_mismatch:
    "URL ручного наблюдения должен быть точно manual://owner-observation.",
  manual_url_requires_manual_source:
    "URL ручного наблюдения допустим только для источника manual_owner_observation.",
  internal: "Внутренняя ошибка обработки записи. Обработка остановлена.",
  invalid_idempotency_key:
    "Некорректный ключ идемпотентности операции импорта. Обновите страницу и повторите импорт.",
  idempotency_conflict:
    "Этот ключ идемпотентности уже использован для другого файла импорта. Обновите страницу и повторите импорт.",
  operation_pending:
    "Результат операции импорта ещё не подтверждён сервером. Повторите отправку: будет использован тот же ключ идемпотентности, дубликаты не создаются.",
};

const IMPORT_FILE_ERROR_MESSAGES: Record<string, string> = {
  unauthorized: "Сессия владельца истекла. Войдите заново.",
  csrf: "Защита CSRF отклонила запрос. Обновите страницу и повторите действие.",
  invalid_body:
    "Некорректный запрос: ожидается JSON-объект { format, content } или { format, content, idempotencyKey }.",
  payload_too_large: "Запрос слишком большой: уменьшите файл импорта.",
  file_too_large: "Файл больше допустимого размера (256 КиБ).",
  invalid_file: "Файл не прошёл проверку формата или структуры.",
  idempotency_conflict:
    "Этот ключ идемпотентности уже использован для другого файла импорта. Обновите страницу и повторите импорт.",
  operation_pending:
    "Результат импорта пока не подтверждён сервером. Повторите отправку: используется тот же ключ идемпотентности, дубликаты не создаются.",
  internal: "Внутренняя ошибка сервера. Попробуйте позже.",
};

export function describeImportIssue(issue: {
  readonly code: string;
  readonly message: string;
}): string {
  return IMPORT_ISSUE_MESSAGES[issue.code] ?? issue.message;
}

export function formatImportIssueLine(issue: {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}): string {
  const text = describeImportIssue(issue);
  return issue.path.length > 0 ? `${issue.path}: ${text}` : text;
}

export function describeImportError(code: string | null | undefined): string {
  if (!code) {
    return "Не удалось обработать импорт. Попробуйте ещё раз.";
  }
  return IMPORT_FILE_ERROR_MESSAGES[code] ?? "Не удалось обработать импорт. Попробуйте ещё раз.";
}

/** Formats the totals line of a Preview or Apply report. */
export function formatImportTotals(report: ClaimImportReport): string {
  return `Всего записей: ${report.total} · успешно: ${report.succeeded} · ошибок: ${report.failed} · не обработано: ${report.notProcessed}`;
}

export function describeImportRowStatus(row: ClaimImportRowReport): string {
  if (row.status === "success" && row.claimId !== null) {
    return `Строка ${row.rowNumber}: импортировано утверждение ${row.claimId}`;
  }
  return `Строка ${row.rowNumber}: ${IMPORT_ROW_STATUS_LABELS[row.status]}`;
}
