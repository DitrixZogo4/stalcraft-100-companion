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
 * Only a structurally valid final Apply report (`mode === "apply"`) or a 409
 * whose body confirms `error === "idempotency_conflict"` closes the operation;
 * a new intentional Apply then gets a new key. Preview reports, other 409
 * bodies, malformed JSON and retryable errors keep the pending operation.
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const CLAIM_ID_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isClaimImportReport(value: unknown): value is ClaimImportReport {
  if (!isRecord(value)) {
    return false;
  }

  const candidate = value;
  if (
    (candidate.mode !== "preview" && candidate.mode !== "apply") ||
    !isNonNegativeSafeInteger(candidate.total) ||
    !isNonNegativeSafeInteger(candidate.succeeded) ||
    !isNonNegativeSafeInteger(candidate.failed) ||
    !isNonNegativeSafeInteger(candidate.notProcessed) ||
    typeof candidate.aborted !== "boolean" ||
    !Array.isArray(candidate.rows)
  ) {
    return false;
  }

  if (
    candidate.total !== candidate.rows.length ||
    candidate.total !== candidate.succeeded + candidate.failed + candidate.notProcessed
  ) {
    return false;
  }

  let succeeded = 0;
  let failed = 0;
  let notProcessed = 0;

  for (const [index, rawRow] of candidate.rows.entries()) {
    if (!isRecord(rawRow)) {
      return false;
    }

    const row = rawRow;
    if (
      !isNonNegativeSafeInteger(row.rowNumber) ||
      row.rowNumber !== index + 1 ||
      (row.claimKey !== null && typeof row.claimKey !== "string") ||
      (row.claimId !== null && typeof row.claimId !== "string") ||
      !Array.isArray(row.issues)
    ) {
      return false;
    }

    for (const rawIssue of row.issues) {
      if (
        !isRecord(rawIssue) ||
        typeof rawIssue.path !== "string" ||
        typeof rawIssue.code !== "string" ||
        typeof rawIssue.message !== "string"
      ) {
        return false;
      }
    }

    if (row.status === "success") {
      succeeded += 1;
      if (
        row.issues.length !== 0 ||
        (candidate.mode === "apply"
          ? typeof row.claimId !== "string" || !CLAIM_ID_UUID_PATTERN.test(row.claimId)
          : row.claimId !== null)
      ) {
        return false;
      }
    } else if (row.status === "failed") {
      failed += 1;
      if (row.claimId !== null || row.issues.length === 0) {
        return false;
      }
    } else if (row.status === "not_processed") {
      notProcessed += 1;
      if (row.claimId !== null || row.issues.length !== 0) {
        return false;
      }
    } else {
      return false;
    }
  }

  return (
    succeeded === candidate.succeeded &&
    failed === candidate.failed &&
    notProcessed === candidate.notProcessed
  );
}

/**
 * Terminal Apply result guard: only a structurally valid report whose mode is
 * `apply` confirms the outcome of the Apply request. A Preview-shaped report
 * is not an Apply result and must not close the pending operation.
 */
export function isTerminalImportApplyReport(
  value: unknown,
): value is ClaimImportReport & { readonly mode: "apply" } {
  return isClaimImportReport(value) && value.mode === "apply";
}

/**
 * Confirms the exact 409 body contract. Any other 409 body (proxy/infra/API
 * error) is not proof that the idempotency key permanently conflicts, so it
 * must not clear the pending operation.
 */
export function isConfirmedImportIdempotencyConflict(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return (value as Record<string, unknown>).error === "idempotency_conflict";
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
  if (response.ok && isTerminalImportApplyReport(data)) {
    // Structurally valid final Apply report: the operation is closed and the
    // next Apply of any file (even the same one) starts a new operation with a
    // new key. Preview reports and malformed 2xx bodies are not terminal.
    const cleared = clearPendingImportOperation(options.storage);
    return {
      kind: "report",
      report: data,
      state: { pending: null, forceNew: !cleared },
    };
  }
  if (response.status === 409 && isConfirmedImportIdempotencyConflict(data)) {
    // Confirmed idempotency conflict: the key is bound to different content on
    // the server, so this operation is terminal and a fresh attempt needs a
    // fresh key. A 409 with any other body is retryable with the same key.
    const cleared = clearPendingImportOperation(options.storage);
    return {
      kind: "conflict",
      status: response.status,
      body: data,
      state: { pending: null, forceNew: !cleared },
    };
  }
  // Retryable/unconfirmed responses (including 503 `operation_pending`,
  // Preview-shaped 2xx bodies, malformed JSON and other 409 bodies) keep the
  // pending key so the retry reuses the same idempotencyKey.
  return { kind: "error", status: response.status, body: data, state: pendingState };
}
