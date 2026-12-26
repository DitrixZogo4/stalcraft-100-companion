import type { ClaimImportFormat, ClaimImportReport } from "@stalcraft/core";
import {
  clearPendingImportOperation,
  computeImportContentDigest,
  resolveImportIdempotencyKey,
  type ImportOperationStorage,
  type PendingImportOperation,
} from "./idempotency.ts";

/**
 * One Apply attempt of the owner imports UI (T-204), extracted from the React
 * component so the fail-closed idempotency behaviour is unit-testable without
 * a DOM.
 *
 * The flow refuses to send a request unless the single active pending
 * operation (format, file digest and UUID idempotency key) was durably
 * persisted and verified in `sessionStorage`. After a network error or a
 * retryable server error (including 503 `operation_pending`) the state keeps
 * that pending operation so the next attempt sends the same key. A different
 * file/format or a damaged stored record is rejected without writing: while
 * the previous result is unconfirmed its key and digest are never replaced.
 * Only a final Apply report or a confirmed 409 conflict closes the operation;
 * a new intentional Apply then gets a new key.
 */

export interface ImportApplyFlowState {
  readonly pending: PendingImportOperation | null;
  readonly forceNew: boolean;
}

export const INITIAL_IMPORT_APPLY_FLOW_STATE: ImportApplyFlowState = {
  pending: null,
  forceNew: false,
};

export const IMPORT_APPLY_PATH = "/api/imports/claims/apply";

export const IMPORT_APPLY_PREPARATION_ERROR_MESSAGE =
  "Не удалось подготовить запрос импорта. Обновите страницу и попробуйте ещё раз.";

export const IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE =
  "Не удалось надёжно сохранить ключ операции импорта: хранилище сессии (sessionStorage) недоступно. Импорт не отправлен, чтобы не создать дубликаты. Разрешите хранилище сессии в браузере и повторите.";

export const IMPORT_APPLY_NETWORK_ERROR_MESSAGE =
  "Не удалось отправить запрос. Проверьте соединение и попробуйте ещё раз: повторная отправка использует тот же ключ идемпотентности и не создаст дубликаты.";

export const IMPORT_APPLY_PENDING_CONFLICT_MESSAGE =
  "Незавершённый предыдущий импорт ещё не подтверждён сервером. Для повтора выберите тот же исходный файл и формат: другой файл применить нельзя. Сохранённые ключ идемпотентности и контрольная сумма не изменены.";

export const IMPORT_APPLY_PENDING_CORRUPTED_MESSAGE =
  "Сохранённая операция импорта повреждена и не может быть безопасно восстановлена. Применение импорта заблокировано, состояние сервера неизвестно; запись не удаляется автоматически.";

export const IMPORT_APPLY_FORMAT_LOCKED_MESSAGE =
  "Пока предыдущий импорт не подтверждён сервером, формат операции менять нельзя. Повторите исходный файл в исходном формате; сохранённые ключ идемпотентности и контрольная сумма не изменены.";

export const IMPORT_APPLY_RESET_BLOCKED_MESSAGE =
  "Предыдущий импорт ещё не подтверждён сервером: результат Apply не получен. Сброс временно недоступен — повторите тот же исходный файл и формат. Сохранённый ключ идемпотентности не удалён.";

export const IMPORT_APPLY_PENDING_NOTICE_MESSAGE =
  "Предыдущая операция импорта ещё не подтверждена сервером: результат Apply не получен. Для завершения повторите тот же исходный файл и формат — другой файл или формат применить нельзя. Кнопка «Сбросить» временно недоступна, сохранённый ключ идемпотентности не удалён. После получения итогового отчёта форма снова работает как обычно.";

export function isClaimImportReport(value: unknown): value is ClaimImportReport {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.mode === "preview" || candidate.mode === "apply") &&
    typeof candidate.total === "number" &&
    typeof candidate.succeeded === "number" &&
    typeof candidate.failed === "number" &&
    typeof candidate.notProcessed === "number" &&
    typeof candidate.aborted === "boolean" &&
    Array.isArray(candidate.rows)
  );
}

export type ImportApplyFlowOutcome =
  | {
      readonly kind: "not_sent";
      readonly message: string;
      readonly state: ImportApplyFlowState;
    }
  | { readonly kind: "unauthorized"; readonly state: ImportApplyFlowState }
  | {
      readonly kind: "report";
      readonly report: ClaimImportReport;
      readonly state: ImportApplyFlowState;
    }
  | {
      readonly kind: "conflict";
      readonly status: number;
      readonly body: unknown;
      readonly state: ImportApplyFlowState;
    }
  | {
      readonly kind: "error";
      readonly status: number;
      readonly body: unknown;
      readonly state: ImportApplyFlowState;
    }
  | {
      readonly kind: "network_error";
      readonly message: string;
      readonly state: ImportApplyFlowState;
    };

export interface RunImportApplyFlowOptions {
  readonly storage: ImportOperationStorage | null;
  readonly format: ClaimImportFormat;
  readonly content: string;
  readonly csrfToken: string;
  readonly state: ImportApplyFlowState;
  readonly fetchImpl?: typeof fetch;
  readonly applyPath?: string;
}

export async function runImportApplyFlow(
  options: RunImportApplyFlowOptions,
): Promise<ImportApplyFlowOutcome> {
  let contentDigest: string;
  try {
    contentDigest = await computeImportContentDigest(options.format, options.content);
  } catch {
    return {
      kind: "not_sent",
      message: IMPORT_APPLY_PREPARATION_ERROR_MESSAGE,
      state: options.state,
    };
  }

  const resolution = resolveImportIdempotencyKey(options.storage, options.format, contentDigest, {
    inMemoryPending: options.state.pending,
    forceNew: options.state.forceNew,
  });
  if (!resolution.ok) {
    // Fail-closed: never send Apply when the key could not be persisted, the
    // stored pending operation is damaged, or it belongs to different content.
    const message =
      resolution.error === "pending_operation_conflict"
        ? IMPORT_APPLY_PENDING_CONFLICT_MESSAGE
        : resolution.error === "pending_operation_corrupted"
          ? IMPORT_APPLY_PENDING_CORRUPTED_MESSAGE
          : IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE;
    return {
      kind: "not_sent",
      message,
      state: options.state,
    };
  }

  const pendingState: ImportApplyFlowState = { pending: resolution.pending, forceNew: false };
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(options.applyPath ?? IMPORT_APPLY_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": options.csrfToken },
      body: JSON.stringify({
        format: options.format,
        content: options.content,
        idempotencyKey: resolution.idempotencyKey,
      }),
    });
  } catch {
    // Network failure / lost response: keep the pending key so the retry
    // sends the same idempotencyKey and never creates duplicate claims.
    return {
      kind: "network_error",
      message: IMPORT_APPLY_NETWORK_ERROR_MESSAGE,
      state: pendingState,
    };
  }

  const data: unknown = await response.json().catch(() => null);
  if (response.status === 401) {
    return { kind: "unauthorized", state: pendingState };
  }
  if (response.ok && isClaimImportReport(data)) {
    // Final result received: the operation is closed and the next Apply of
    // any file (even the same one) starts a new operation with a new key.
    const cleared = clearPendingImportOperation(options.storage);
    return {
      kind: "report",
      report: data,
      state: { pending: null, forceNew: !cleared },
    };
  }
  if (response.status === 409) {
    // The key is bound to a different file on the server; a fresh attempt
    // needs a fresh key.
    const cleared = clearPendingImportOperation(options.storage);
    return {
      kind: "conflict",
      status: response.status,
      body: data,
      state: { pending: null, forceNew: !cleared },
    };
  }
  // Retryable errors (including 503 `operation_pending`) keep the pending key
  // so the retry reuses the same idempotencyKey.
  return { kind: "error", status: response.status, body: data, state: pendingState };
}
