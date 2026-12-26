"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
  type JSX,
} from "react";
import type {
  ClaimImportFormat,
  ClaimImportIssue,
  ClaimImportReport,
  ClaimImportRowReport,
} from "@stalcraft/core";
import {
  INITIAL_IMPORT_APPLY_FLOW_STATE,
  IMPORT_APPLY_FORMAT_LOCKED_MESSAGE,
  IMPORT_APPLY_PENDING_CONFLICT_MESSAGE,
  IMPORT_APPLY_PENDING_CORRUPTED_MESSAGE,
  IMPORT_APPLY_PENDING_NOTICE_MESSAGE,
  IMPORT_APPLY_PREPARATION_ERROR_MESSAGE,
  IMPORT_APPLY_RESET_BLOCKED_MESSAGE,
  IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE,
  isClaimImportReport,
  runImportApplyFlow,
  type ImportApplyFlowState,
} from "@/lib/imports/apply-flow";
import {
  IMPORT_FORMAT_LABELS,
  IMPORT_FORMAT_OPTIONS,
  IMPORT_ROW_STATUS_LABELS,
  IMPORT_ROW_STATUS_TONES,
  describeImportError,
  describeImportIssue,
  detectImportFormatFromFileName,
  formatImportFileSize,
  formatImportTotals,
} from "@/lib/imports/format";
import {
  IMPORT_PENDING_OPERATION_STORAGE_KEY,
  classifyPendingImportOperationRaw,
  clearPendingImportOperation,
  computeImportContentDigest,
  getImportOperationStorage,
  inspectPendingImportOperation,
  type PendingImportOperation,
  type PendingImportOperationState,
} from "@/lib/imports/idempotency";

interface ImportErrorPayload {
  readonly error?: unknown;
  readonly issues?: unknown;
}

function parseIssueList(value: unknown): readonly ClaimImportIssue[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const issues: ClaimImportIssue[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.path === "string" &&
      typeof candidate.code === "string" &&
      typeof candidate.message === "string"
    ) {
      issues.push({ path: candidate.path, code: candidate.code, message: candidate.message });
    }
  }
  return issues;
}

function parseErrorCode(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function ImportReportView({
  report,
  headingId,
  title,
  idPrefix,
}: {
  readonly report: ClaimImportReport;
  readonly headingId: string;
  readonly title: string;
  readonly idPrefix: string;
}): JSX.Element {
  const failedRows = report.rows.filter((row) => row.status === "failed");
  const errorHeadingId = `${idPrefix}-errors-heading`;
  return (
    <section
      className="monitoring-section imports-report"
      aria-labelledby={headingId}
      data-import-report={report.mode}
    >
      <h2 id={headingId}>{title}</h2>
      {report.aborted ? (
        <p className="form-error" role="alert">
          Обработка остановлена из-за внутренней ошибки. Уже импортированные записи сохранены;
          оставшиеся записи не обрабатывались и отмечены как not_processed.
        </p>
      ) : null}
      <div className="info-card imports-summary">
        <p className="imports-totals" role="status">
          {formatImportTotals(report)}
        </p>
        <dl className="imports-total-grid">
          <div>
            <dt>Всего</dt>
            <dd data-import-total="total">{report.total}</dd>
          </div>
          <div>
            <dt>Успешно</dt>
            <dd data-import-total="succeeded">{report.succeeded}</dd>
          </div>
          <div>
            <dt>Ошибки</dt>
            <dd data-import-total="failed">{report.failed}</dd>
          </div>
          <div>
            <dt>Не обработано</dt>
            <dd data-import-total="notProcessed">{report.notProcessed}</dd>
          </div>
        </dl>
        {report.mode === "preview" ? (
          <p className="form-hint">
            {report.succeeded > 0
              ? `Preview ничего не записал в базу. К импорту готово валидных записей: ${report.succeeded}. Ошибочные записи будут пропущены, остальные обработаны независимо.`
              : "Preview ничего не записал в базу. Валидных записей нет — применять импорт нечего."}
          </p>
        ) : (
          <p className="form-hint">
            Импортированные утверждения созданы в статусе unconfirmed через createClaim. Каждая
            запись обрабатывалась в отдельной транзакции.
          </p>
        )}
      </div>

      <div className="table-wrap">
        <table className="run-table sources-table claims-table imports-table">
          <caption className="visually-hidden">
            {title}: отчёт по строкам файла импорта (номер строки, статус, claimKey, результат и
            ошибки)
          </caption>
          <thead>
            <tr>
              <th scope="col">Строка</th>
              <th scope="col">Статус</th>
              <th scope="col">claimKey</th>
              <th scope="col">Результат</th>
            </tr>
          </thead>
          <tbody>
            {report.rows.map((row: ClaimImportRowReport) => (
              <tr
                key={row.rowNumber}
                data-import-row={row.rowNumber}
                data-import-status={row.status}
              >
                <td>{row.rowNumber}</td>
                <td>
                  <span className={`badge ${IMPORT_ROW_STATUS_TONES[row.status]}`}>
                    {IMPORT_ROW_STATUS_LABELS[row.status]}
                  </span>
                  <div>
                    <code className="mono-small">{row.status}</code>
                  </div>
                </td>
                <td>
                  {row.claimKey !== null ? (
                    <strong>{row.claimKey}</strong>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td>
                  {row.status === "success" && report.mode === "apply" && row.claimId !== null ? (
                    <>
                      <Link className="button-secondary" href={`/claims/${row.claimId}`}>
                        Открыть утверждение
                      </Link>
                      <div>
                        <code className="mono-small">{row.claimId}</code>
                      </div>
                    </>
                  ) : null}
                  {row.status === "success" && report.mode === "preview" ? (
                    <span>Проверка пройдена; запись ещё не импортирована.</span>
                  ) : null}
                  {row.status === "failed" && row.issues.length > 0 ? (
                    <ul className="import-row-issues">
                      {row.issues.map((issue, index) => (
                        <li key={`${issue.path}-${issue.code}-${index}`}>
                          <code className="mono-small">{issue.path || "(запись)"}</code>
                          {" · "}
                          <code className="mono-small">{issue.code}</code>
                          <div>{describeImportIssue(issue)}</div>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {row.status === "not_processed" ? (
                    <span className="muted">
                      Запись не обрабатывалась: импорт остановлен из-за внутренней ошибки.
                    </span>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="imports-error-list">
        <h3 id={errorHeadingId}>Ошибки по строкам</h3>
        {failedRows.length === 0 ? (
          <p className="form-success" role="status">
            Ошибок валидации нет.
          </p>
        ) : (
          <ul className="form-issues imports-issues" aria-labelledby={errorHeadingId}>
            {failedRows.flatMap((row) =>
              row.issues.map((issue, index) => (
                <li
                  key={`${row.rowNumber}-${issue.path}-${issue.code}-${index}`}
                  data-import-error-row={row.rowNumber}
                  data-import-error-path={issue.path}
                  data-import-error-code={issue.code}
                >
                  Строка {row.rowNumber} · поле {issue.path.length > 0 ? issue.path : "(запись)"} ·
                  код {issue.code} · {describeImportIssue(issue)}
                </li>
              )),
            )}
          </ul>
        )}
      </div>
    </section>
  );
}

function subscribeToImportStorageAvailability(): () => void {
  return () => undefined;
}

function getImportStorageAvailabilitySnapshot(): boolean {
  return getImportOperationStorage() !== null;
}

function getImportStorageAvailabilityServerSnapshot(): null {
  return null;
}

// The pending-operation snapshot is a primitive string so
// `useSyncExternalStore` sees a stable value between renders. Storage errors
// and the server snapshot are distinguished from an absent key; any present
// value is classified (and validated) without ever writing to storage.
const PENDING_SNAPSHOT_SERVER = "\u0000server";
const PENDING_SNAPSHOT_UNAVAILABLE = "\u0000unavailable";
const PENDING_SNAPSHOT_ABSENT = "\u0000absent";
const PENDING_SNAPSHOT_RAW_PREFIX = "raw:";

function getPendingOperationStorageSnapshot(): string {
  const storage = getImportOperationStorage();
  if (storage === null) {
    return PENDING_SNAPSHOT_UNAVAILABLE;
  }
  try {
    const raw = storage.getItem(IMPORT_PENDING_OPERATION_STORAGE_KEY);
    return raw === null ? PENDING_SNAPSHOT_ABSENT : `${PENDING_SNAPSHOT_RAW_PREFIX}${raw}`;
  } catch {
    return PENDING_SNAPSHOT_UNAVAILABLE;
  }
}

function getPendingOperationStorageServerSnapshot(): string {
  return PENDING_SNAPSHOT_SERVER;
}

function pendingOperationStateFromSnapshot(
  snapshot: string,
  inMemoryPending: PendingImportOperation | null,
  forceNew: boolean,
): PendingImportOperationState {
  if (forceNew || snapshot === PENDING_SNAPSHOT_SERVER) {
    return { kind: "none" };
  }
  if (snapshot === PENDING_SNAPSHOT_UNAVAILABLE) {
    return { kind: "unavailable" };
  }
  if (snapshot === PENDING_SNAPSHOT_ABSENT) {
    return inMemoryPending === null
      ? { kind: "none" }
      : { kind: "pending", pending: inMemoryPending };
  }
  if (snapshot.startsWith(PENDING_SNAPSHOT_RAW_PREFIX)) {
    return classifyPendingImportOperationRaw(snapshot.slice(PENDING_SNAPSHOT_RAW_PREFIX.length));
  }
  return { kind: "unavailable" };
}

export function ImportClient({
  csrfToken,
  maxFileBytes,
  maxRecords,
  maxEvidencePerRecord,
}: {
  readonly csrfToken: string;
  readonly maxFileBytes: number;
  readonly maxRecords: number;
  readonly maxEvidencePerRecord: number;
}): JSX.Element {
  const router = useRouter();
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState(0);
  const [content, setContent] = useState<string | null>(null);
  const [contentDigest, setContentDigest] = useState<string | null>(null);
  const [format, setFormat] = useState<ClaimImportFormat>("json");
  const [fileInputKey, setFileInputKey] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fileIssues, setFileIssues] = useState<readonly ClaimImportIssue[]>([]);
  const [previewReport, setPreviewReport] = useState<ClaimImportReport | null>(null);
  const [applyReport, setApplyReport] = useState<ClaimImportReport | null>(null);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  // Client-only capability flag: the server snapshot is `null` (unknown) and
  // the browser snapshot reports whether sessionStorage can be accessed.
  const storageAvailable = useSyncExternalStore<boolean | null>(
    subscribeToImportStorageAvailability,
    getImportStorageAvailabilitySnapshot,
    getImportStorageAvailabilityServerSnapshot,
  );
  // Pending Apply intent of this tab (key, format, digest). Retries after a
  // network error reuse the same idempotency key; it is still persisted and
  // verified in sessionStorage before every request.
  const [pendingFlowState, setPendingFlowState] = useState<ImportApplyFlowState>(
    INITIAL_IMPORT_APPLY_FLOW_STATE,
  );
  const fileSelectionSequenceRef = useRef(0);
  // Read-only inspection of the stored pending operation (hydrated on the
  // client after mount). It never writes, deletes or replaces the record.
  const pendingStorageSnapshot = useSyncExternalStore<string>(
    subscribeToImportStorageAvailability,
    getPendingOperationStorageSnapshot,
    getPendingOperationStorageServerSnapshot,
  );
  const pendingOperationState = pendingOperationStateFromSnapshot(
    pendingStorageSnapshot,
    pendingFlowState.pending,
    pendingFlowState.forceNew,
  );
  const pendingOperation =
    pendingOperationState.kind === "pending" ? pendingOperationState.pending : null;
  const pendingCorrupted = pendingOperationState.kind === "corrupted";
  const pendingUnavailable = pendingOperationState.kind === "unavailable";
  const effectiveFormat: ClaimImportFormat = pendingOperation?.format ?? format;

  const canApply =
    previewReport !== null &&
    previewReport.succeeded > 0 &&
    applyReport === null &&
    busy === null &&
    content !== null &&
    !pendingCorrupted &&
    (pendingOperation === null ||
      (format === pendingOperation.format && contentDigest === pendingOperation.contentDigest));

  function inspectLivePending(): PendingImportOperationState {
    if (pendingFlowState.forceNew) {
      // The previous operation already produced a terminal result; any stale
      // stored record belongs to that closed operation.
      return { kind: "none" };
    }
    const inspected = inspectPendingImportOperation(getImportOperationStorage());
    if (inspected.kind === "none" && pendingFlowState.pending !== null) {
      // Storage was evicted mid-tab; the in-memory pending operation of this
      // tab still blocks a different file/format and Reset.
      return { kind: "pending", pending: pendingFlowState.pending };
    }
    return inspected;
  }

  function clearResults(): void {
    setErrorMessage(null);
    setFileIssues([]);
    setPreviewReport(null);
    setApplyReport(null);
  }

  function resetLoadedFileState(): void {
    setFileName(null);
    setFileSize(0);
    setContent(null);
    setContentDigest(null);
    setFileInputKey((current) => current + 1);
  }

  function applyErrorPayload(status: number, data: unknown): void {
    const payload: ImportErrorPayload =
      data !== null && typeof data === "object" ? (data as ImportErrorPayload) : {};
    const issues = parseIssueList(payload.issues);
    setFileIssues(issues);
    const code = status === 403 ? "csrf" : parseErrorCode(payload.error);
    setErrorMessage(describeImportError(code));
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const selected = event.currentTarget.files?.[0] ?? null;
    fileSelectionSequenceRef.current += 1;
    const sequence = fileSelectionSequenceRef.current;
    const livePending = inspectLivePending();

    if (selected === null) {
      clearResults();
      resetLoadedFileState();
      return;
    }

    if (livePending.kind === "pending") {
      const pending = livePending.pending;
      const rejectSelection = (message: string): void => {
        // Another file/digest cannot replace the active content of the
        // unconfirmed operation: keep key, format and digest untouched and
        // return the owner to choosing the original file.
        clearResults();
        setFormat(pending.format);
        resetLoadedFileState();
        setErrorMessage(message);
      };
      if (selected.size > maxFileBytes) {
        rejectSelection(
          `Файл «${selected.name}» больше допустимого размера ${formatImportFileSize(maxFileBytes)} (${formatImportFileSize(selected.size)}). Импорт отклонён.`,
        );
        return;
      }
      const detected = detectImportFormatFromFileName(selected.name);
      if (detected !== null && detected !== pending.format) {
        rejectSelection(IMPORT_APPLY_PENDING_CONFLICT_MESSAGE);
        return;
      }
      let text: string;
      try {
        text = await selected.text();
      } catch {
        if (sequence !== fileSelectionSequenceRef.current) {
          return;
        }
        rejectSelection("Не удалось прочитать выбранный файл.");
        return;
      }
      if (sequence !== fileSelectionSequenceRef.current) {
        return;
      }
      let digest: string;
      try {
        digest = await computeImportContentDigest(pending.format, text);
      } catch {
        if (sequence !== fileSelectionSequenceRef.current) {
          return;
        }
        rejectSelection(IMPORT_APPLY_PREPARATION_ERROR_MESSAGE);
        return;
      }
      if (sequence !== fileSelectionSequenceRef.current) {
        return;
      }
      if (digest !== pending.contentDigest) {
        rejectSelection(IMPORT_APPLY_PENDING_CONFLICT_MESSAGE);
        return;
      }
      // The selected file matches the single stored pending operation:
      // restore that operation and its UUID (never generate a new key).
      setPendingFlowState({ pending, forceNew: false });
      clearResults();
      setFileName(selected.name);
      setFileSize(selected.size);
      setFormat(pending.format);
      setContent(text);
      setContentDigest(digest);
      if (text.trim().length === 0) {
        setErrorMessage("Файл пуст: нет данных для импорта.");
      }
      return;
    }

    clearResults();
    setFileName(selected.name);
    setFileSize(selected.size);
    const detected = detectImportFormatFromFileName(selected.name);
    const candidateFormat = detected ?? format;
    if (detected !== null) {
      setFormat(detected);
    }
    if (selected.size > maxFileBytes) {
      setContent(null);
      setContentDigest(null);
      setErrorMessage(
        `Файл «${selected.name}» больше допустимого размера ${formatImportFileSize(maxFileBytes)} (${formatImportFileSize(selected.size)}). Импорт отклонён.`,
      );
      return;
    }
    try {
      const text = await selected.text();
      if (sequence !== fileSelectionSequenceRef.current) {
        return;
      }
      const digest = await computeImportContentDigest(candidateFormat, text).catch(() => null);
      if (sequence !== fileSelectionSequenceRef.current) {
        return;
      }
      setContent(text);
      setContentDigest(digest);
      if (text.trim().length === 0) {
        setErrorMessage("Файл пуст: нет данных для импорта.");
      }
    } catch {
      if (sequence !== fileSelectionSequenceRef.current) {
        return;
      }
      setContent(null);
      setContentDigest(null);
      setErrorMessage("Не удалось прочитать выбранный файл.");
    }
  }

  function handleFormatChange(next: ClaimImportFormat): void {
    if (busy !== null) {
      return;
    }
    const livePending = inspectLivePending();
    if (livePending.kind === "pending") {
      // While the previous operation is unconfirmed its format is locked:
      // never change it, never issue a new key, never rewrite the record.
      if (next !== livePending.pending.format) {
        setErrorMessage(IMPORT_APPLY_FORMAT_LOCKED_MESSAGE);
      }
      return;
    }
    setFormat(next);
    setContentDigest(null);
    setErrorMessage(null);
    setFileIssues([]);
    setPreviewReport(null);
    setApplyReport(null);
  }

  function handleReset(): void {
    if (busy !== null) {
      return;
    }
    const livePending = inspectLivePending();
    if (livePending.kind === "pending") {
      // Reset must not discard the pending operation, clear its key or hide
      // the fact that the previous import is still unconfirmed.
      setErrorMessage(IMPORT_APPLY_RESET_BLOCKED_MESSAGE);
      return;
    }
    if (livePending.kind === "corrupted") {
      setErrorMessage(IMPORT_APPLY_PENDING_CORRUPTED_MESSAGE);
      return;
    }
    if (livePending.kind === "unavailable") {
      setErrorMessage(IMPORT_APPLY_STORAGE_UNAVAILABLE_MESSAGE);
      return;
    }
    const hadForceNew = pendingFlowState.forceNew;
    const cleared = clearPendingImportOperation(getImportOperationStorage());
    setPendingFlowState(
      hadForceNew && !cleared ? { pending: null, forceNew: true } : INITIAL_IMPORT_APPLY_FLOW_STATE,
    );
    resetLoadedFileState();
    setFormat("json");
    clearResults();
  }

  async function handlePreview(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy !== null) {
      return;
    }
    if (content === null) {
      setErrorMessage("Выберите файл импорта (JSON или YAML).");
      return;
    }
    if (content.trim().length === 0) {
      setErrorMessage("Файл пуст: нет данных для импорта.");
      return;
    }
    setBusy("preview");
    clearResults();
    try {
      const livePending = inspectLivePending();
      const requestContent = content;
      const requestFormat: ClaimImportFormat =
        livePending.kind === "pending" ? livePending.pending.format : format;
      let digest: string;
      try {
        digest = await computeImportContentDigest(requestFormat, requestContent);
      } catch {
        setErrorMessage(IMPORT_APPLY_PREPARATION_ERROR_MESSAGE);
        return;
      }
      if (livePending.kind === "pending" && digest !== livePending.pending.contentDigest) {
        // Preview stays read-only and cannot be used with content that
        // differs from the unconfirmed Apply operation.
        setErrorMessage(IMPORT_APPLY_PENDING_CONFLICT_MESSAGE);
        return;
      }
      const response = await fetch("/api/imports/claims/preview", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ format: requestFormat, content: requestContent }),
      });
      const data: unknown = await response.json().catch(() => null);
      if (response.status === 401) {
        router.replace(`/login?next=${encodeURIComponent("/imports")}`);
        return;
      }
      if (response.ok && isClaimImportReport(data)) {
        setPreviewReport(data);
        setContentDigest(digest);
        setFormat(requestFormat);
        return;
      }
      applyErrorPayload(response.status, data);
    } catch {
      setErrorMessage("Не удалось отправить запрос. Проверьте соединение и попробуйте ещё раз.");
    } finally {
      setBusy(null);
    }
  }

  async function handleApply(): Promise<void> {
    if (busy !== null) {
      return;
    }
    if (content === null || previewReport === null || previewReport.succeeded === 0) {
      return;
    }
    const confirmed = window.confirm(
      `Импортировать валидные записи: ${previewReport.succeeded} из ${previewReport.total}? ` +
        `Будут созданы новые утверждения (claims) в статусе unconfirmed; ошибочные записи (${previewReport.failed}) будут пропущены. ` +
        "Каждая запись обрабатывается отдельно, отменить импорт автоматически нельзя.",
    );
    if (!confirmed) {
      return;
    }
    setBusy("apply");
    setErrorMessage(null);
    setFileIssues([]);
    setApplyReport(null);
    try {
      // One key per Apply intent, bound to this exact format and file text.
      // The flow refuses to send the request unless the key was durably
      // persisted in sessionStorage; retryable errors keep the pending key.
      const outcome = await runImportApplyFlow({
        storage: getImportOperationStorage(),
        format: effectiveFormat,
        content,
        csrfToken,
        state: pendingFlowState,
      });
      setPendingFlowState(outcome.state);
      if (outcome.kind === "not_sent") {
        setErrorMessage(outcome.message);
        return;
      }
      if (outcome.kind === "unauthorized") {
        router.replace(`/login?next=${encodeURIComponent("/imports")}`);
        return;
      }
      if (outcome.kind === "report") {
        setPreviewReport(null);
        setApplyReport(outcome.report);
        return;
      }
      if (outcome.kind === "network_error") {
        setErrorMessage(outcome.message);
        return;
      }
      applyErrorPayload(outcome.status, outcome.body);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <form
        className="source-form imports-form"
        onSubmit={handlePreview}
        aria-label="Форма импорта утверждений"
      >
        {pendingOperation !== null ? (
          <div className="info-card" role="status" data-import-pending-notice>
            <p>
              {IMPORT_APPLY_PENDING_NOTICE_MESSAGE} Формат операции:{" "}
              {IMPORT_FORMAT_LABELS[pendingOperation.format]}.
            </p>
          </div>
        ) : null}

        {pendingCorrupted ? (
          <div className="form-error" role="alert" data-import-pending-corrupted>
            <p>{IMPORT_APPLY_PENDING_CORRUPTED_MESSAGE}</p>
          </div>
        ) : null}

        {errorMessage ? (
          <div className="form-error" role="alert">
            <p>{errorMessage}</p>
            {fileIssues.length > 0 ? (
              <ul className="form-issues">
                {fileIssues.map((issue, index) => (
                  <li key={`${issue.path}-${issue.code}-${index}`}>
                    {issue.path.length > 0 ? `${issue.path} · ` : ""}код {issue.code} ·{" "}
                    {describeImportIssue(issue)}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <div className="form-grid">
          <div className="form-field form-field-wide">
            <label htmlFor="import-file">Файл импорта (JSON или YAML)</label>
            <input
              key={fileInputKey}
              id="import-file"
              name="file"
              type="file"
              accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml,text/x-yaml"
              onChange={handleFileChange}
              disabled={busy !== null}
              aria-describedby="import-file-hint"
            />
            <p id="import-file-hint" className="form-hint">
              Максимум {formatImportFileSize(maxFileBytes)}, не более {maxRecords} записей и{" "}
              {maxEvidencePerRecord} доказательств на запись. Файл обрабатывается в памяти и не
              сохраняется на диске или в публичном хранилище.
            </p>
          </div>
          <div className="form-field">
            <label htmlFor="import-format">Формат файла</label>
            <select
              id="import-format"
              name="format"
              value={effectiveFormat}
              onChange={(event) =>
                handleFormatChange(event.target.value === "yaml" ? "yaml" : "json")
              }
              disabled={busy !== null}
            >
              {IMPORT_FORMAT_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {IMPORT_FORMAT_LABELS[option]}
                </option>
              ))}
            </select>
          </div>
          <div className="form-field">
            <p className="form-label">Выбранный файл</p>
            <p className="form-hint" data-import-file-info>
              {fileName !== null
                ? `${fileName} · ${formatImportFileSize(fileSize)} · ${IMPORT_FORMAT_LABELS[effectiveFormat]}`
                : "Файл не выбран."}
            </p>
          </div>
        </div>

        <div className="form-actions">
          <button type="submit" disabled={content === null || busy !== null}>
            {busy === "preview" ? "Проверка…" : "Preview — проверить файл"}
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => {
              void handleApply();
            }}
            disabled={!canApply}
          >
            {busy === "apply" ? "Импорт…" : "Применить импорт"}
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={handleReset}
            disabled={busy !== null}
          >
            Сбросить
          </button>
        </div>
        <p className="form-hint">
          Preview (dry-run) проверяет файл и каждую запись, ничего не записывая в базу. Кнопка
          «Применить импорт» доступна только после Preview, если есть валидные записи, и требует
          явного подтверждения владельца. Во время импорта повторная отправка заблокирована.{" "}
          {storageAvailable === false || pendingUnavailable
            ? "Хранилище сессии (sessionStorage) недоступно: импорт не будет отправлен, пока ключ идемпотентности нельзя надёжно сохранить, поэтому повтор после перезагрузки страницы не защищён."
            : storageAvailable === true
              ? "Ключ идемпотентности операции сохраняется в sessionStorage до получения итогового отчёта: повтор после сетевой ошибки или перезагрузки страницы не создаёт дубликаты, а новый намеренный импорт того же файла после завершения — отдельная операция."
              : null}
        </p>
      </form>

      {previewReport ? (
        <ImportReportView
          report={previewReport}
          headingId="import-preview-heading"
          title="Результат проверки (Preview)"
          idPrefix="import-preview"
        />
      ) : null}

      {applyReport ? (
        <ImportReportView
          report={applyReport}
          headingId="import-apply-heading"
          title="Итоговый отчёт импорта"
          idPrefix="import-apply"
        />
      ) : null}
    </>
  );
}
