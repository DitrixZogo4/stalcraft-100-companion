"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ChangeEvent, type FormEvent, type JSX } from "react";
import type {
  ClaimImportFormat,
  ClaimImportIssue,
  ClaimImportReport,
  ClaimImportRowReport,
} from "@stalcraft/core";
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
  clearPendingImportOperation,
  computeImportContentDigest,
  getImportOperationStorage,
  resolveImportIdempotencyKey,
} from "@/lib/imports/idempotency";

interface ImportErrorPayload {
  readonly error?: unknown;
  readonly issues?: unknown;
}

function isClaimImportReport(value: unknown): value is ClaimImportReport {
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
  const [format, setFormat] = useState<ClaimImportFormat>("json");
  const [fileInputKey, setFileInputKey] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fileIssues, setFileIssues] = useState<readonly ClaimImportIssue[]>([]);
  const [previewReport, setPreviewReport] = useState<ClaimImportReport | null>(null);
  const [applyReport, setApplyReport] = useState<ClaimImportReport | null>(null);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);

  const canApply =
    previewReport !== null &&
    previewReport.succeeded > 0 &&
    applyReport === null &&
    busy === null &&
    content !== null;

  function clearResults(): void {
    setErrorMessage(null);
    setFileIssues([]);
    setPreviewReport(null);
    setApplyReport(null);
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
    clearResults();
    if (!selected) {
      setFileName(null);
      setFileSize(0);
      setContent(null);
      return;
    }
    setFileName(selected.name);
    setFileSize(selected.size);
    const detected = detectImportFormatFromFileName(selected.name);
    if (detected !== null) {
      setFormat(detected);
    }
    if (selected.size > maxFileBytes) {
      setContent(null);
      setErrorMessage(
        `Файл «${selected.name}» больше допустимого размера ${formatImportFileSize(maxFileBytes)} (${formatImportFileSize(selected.size)}). Импорт отклонён.`,
      );
      return;
    }
    try {
      const text = await selected.text();
      setContent(text);
      if (text.trim().length === 0) {
        setErrorMessage("Файл пуст: нет данных для импорта.");
      }
    } catch {
      setContent(null);
      setErrorMessage("Не удалось прочитать выбранный файл.");
    }
  }

  function handleFormatChange(next: ClaimImportFormat): void {
    if (busy !== null) {
      return;
    }
    setFormat(next);
    setErrorMessage(null);
    setFileIssues([]);
    setPreviewReport(null);
    setApplyReport(null);
  }

  function handleReset(): void {
    if (busy !== null) {
      return;
    }
    clearPendingImportOperation(getImportOperationStorage());
    setFileName(null);
    setFileSize(0);
    setContent(null);
    setFormat("json");
    clearResults();
    setFileInputKey((current) => current + 1);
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
      const response = await fetch("/api/imports/claims/preview", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ format, content }),
      });
      const data: unknown = await response.json().catch(() => null);
      if (response.status === 401) {
        router.replace(`/login?next=${encodeURIComponent("/imports")}`);
        return;
      }
      if (response.ok && isClaimImportReport(data)) {
        setPreviewReport(data);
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
    const storage = getImportOperationStorage();
    let idempotencyKey: string;
    try {
      // One key per Apply intent, bound to this exact format and file text.
      // It stays pending (also across a page reload) until the final report
      // arrives, so a retry after a lost response reuses the same key and the
      // server does not import the file twice.
      const contentDigest = await computeImportContentDigest(format, content);
      idempotencyKey = resolveImportIdempotencyKey(storage, format, contentDigest);
    } catch {
      setBusy(null);
      setErrorMessage(
        "Не удалось подготовить запрос импорта. Обновите страницу и попробуйте ещё раз.",
      );
      return;
    }
    try {
      const response = await fetch("/api/imports/claims/apply", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ format, content, idempotencyKey }),
      });
      const data: unknown = await response.json().catch(() => null);
      if (response.status === 401) {
        router.replace(`/login?next=${encodeURIComponent("/imports")}`);
        return;
      }
      if (response.ok && isClaimImportReport(data)) {
        // Final result received: the operation is closed and the next Apply
        // of any file (even the same one) starts a new operation with a new key.
        clearPendingImportOperation(storage);
        setPreviewReport(null);
        setApplyReport(data);
        return;
      }
      if (response.status === 409) {
        // The key is bound to a different file on the server; a fresh attempt
        // needs a fresh key.
        clearPendingImportOperation(storage);
      }
      applyErrorPayload(response.status, data);
    } catch {
      // Network failure / lost response: keep the pending key so the retry
      // sends the same idempotencyKey and never creates duplicate claims.
      setErrorMessage(
        "Не удалось отправить запрос. Проверьте соединение и попробуйте ещё раз: повторная отправка использует тот же ключ идемпотентности и не создаст дубликаты.",
      );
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
              value={format}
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
                ? `${fileName} · ${formatImportFileSize(fileSize)} · ${IMPORT_FORMAT_LABELS[format]}`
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
          явного подтверждения владельца. Во время импорта повторная отправка заблокирована. Ключ
          идемпотентности операции хранится до получения итогового отчёта: повтор после сетевой
          ошибки или перезагрузки страницы не создаёт дубликаты, а новый намеренный импорт того же
          файла после завершения — отдельная операция.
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
