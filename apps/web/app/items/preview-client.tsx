"use client";

import { useEffect, useRef, useState } from "react";
import { CSRF_HEADER_NAME } from "@stalcraft/shared";
import type {
  ExboItemImportPreview,
  ItemImportApplyRecord,
  ItemImportRunStatus,
} from "@stalcraft/core";

interface ImportRunResponse {
  readonly runId: string;
  readonly status: ItemImportRunStatus;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly attempts: number;
  readonly preview: ExboItemImportPreview | null;
  readonly application: ItemImportApplyRecord | null;
  readonly error: { readonly code: string | null; readonly message: string | null } | null;
}

function formatBytes(bytes: number): string {
  return (
    new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(bytes / (1024 * 1024)) +
    " МБ"
  );
}

function stateLabel(status: ItemImportRunStatus): string {
  switch (status) {
    case "queued":
      return "В очереди";
    case "running":
      return "Проверка датасета";
    case "succeeded":
      return "Preview готов";
    case "failed":
      return "Ошибка";
  }
}

function errorLabel(code: string | null): string {
  switch (code) {
    case "queue_unavailable":
      return "Фоновый обработчик временно недоступен.";
    case "source_unavailable":
      return "Официальный источник отсутствует или включён. Проверьте его статус в реестре.";
    default:
      return "Не удалось подготовить предварительный просмотр датасета.";
  }
}

export function ExboItemPreviewClient({ csrfToken }: { readonly csrfToken: string }) {
  const [run, setRun] = useState<ImportRunResponse | null>(null);
  const [starting, setStarting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (
      !run ||
      (run.status !== "queued" &&
        run.status !== "running" &&
        run.application?.status !== "queued" &&
        run.application?.status !== "running")
    ) {
      return;
    }
    let stopped = false;
    const poll = async () => {
      try {
        const response = await fetch(`/api/items/import/runs/${run.runId}`, {
          cache: "no-store",
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          throw new Error("run_read_failed");
        }
        const data = (await response.json()) as ImportRunResponse;
        if (stopped) {
          return;
        }
        setRun(data);
        if (
          data.status === "queued" ||
          data.status === "running" ||
          data.application?.status === "queued" ||
          data.application?.status === "running"
        ) {
          timer.current = setTimeout(poll, 2500);
        }
      } catch {
        if (!stopped) {
          setRequestError(
            "Не удалось получить состояние фоновой задачи. Обновите страницу для повторной проверки.",
          );
        }
      }
    };
    timer.current = setTimeout(poll, 1000);
    return () => {
      stopped = true;
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [run?.runId, run?.status, run?.application?.status]);

  const startPreview = async () => {
    setStarting(true);
    setRequestError(null);
    setRun(null);
    try {
      const response = await fetch("/api/items/import/preview", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CSRF_HEADER_NAME]: csrfToken,
        },
        body: JSON.stringify({}),
      });
      const payload = (await response.json()) as {
        runId?: string;
        status?: ItemImportRunStatus;
        error?: string;
      };
      if (!response.ok || !payload.runId) {
        setRequestError(
          payload.error === "worker_unavailable"
            ? "Фоновый обработчик недоступен. Проверьте, что worker запущен."
            : "Не удалось поставить проверку датасета в очередь.",
        );
        return;
      }
      setRun({
        runId: payload.runId,
        status: payload.status ?? "queued",
        createdAt: new Date().toISOString(),
        startedAt: null,
        completedAt: null,
        attempts: 0,
        preview: null,
        application: null,
        error: null,
      });
    } catch {
      setRequestError("Не удалось связаться с сервером.");
    } finally {
      setStarting(false);
    }
  };

  const applyPreview = async () => {
    if (!run) return;
    setApplying(true);
    setRequestError(null);
    try {
      const response = await fetch(`/api/items/import/runs/${run.runId}/apply`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CSRF_HEADER_NAME]: csrfToken,
        },
        body: JSON.stringify({}),
      });
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) {
        setRequestError(
          payload.error === "worker_unavailable"
            ? "Фоновый обработчик недоступен. Apply не запущен."
            : "Preview не готов к применению или Apply уже выполняется.",
        );
        return;
      }
      setRun({
        ...run,
        application: {
          status: "queued",
          queueJobId: "pending",
          attempts: 0,
          startedAt: null,
          completedAt: null,
          itemsCreated: 0,
          revisionsCreated: 0,
          itemsUnchanged: 0,
          iconsStored: 0,
          errorCode: null,
          errorMessage: null,
        },
      });
    } catch {
      setRequestError("Не удалось связаться с сервером.");
    } finally {
      setApplying(false);
    }
  };

  const preview = run?.preview ?? null;
  const previewTerminal = run?.status === "succeeded" || run?.status === "failed";
  const applicationPending =
    run?.application?.status === "queued" || run?.application?.status === "running";
  const canStartAnotherPreview = previewTerminal && !applicationPending;

  return (
    <section className="panel stack-lg">
      <div className="row-between">
        <div>
          <h2>Проверка источника</h2>
          <p className="muted">
            Получаем SHA последнего коммита EXBO, скачиваем архив этой версии и проверяем JSON
            карточек.
          </p>
        </div>
        <button
          type="button"
          className="button-primary"
          onClick={startPreview}
          disabled={starting || (run !== null && !canStartAnotherPreview)}
        >
          {starting
            ? "Запуск…"
            : run && !canStartAnotherPreview
              ? "Операция выполняется…"
              : "Запустить preview"}
        </button>
      </div>

      <p className="notice">
        Источник остаётся неактивным. Эта операция не создаёт карточки предметов, ревизии или claims
        и не включает регулярные запросы.
      </p>

      {requestError ? (
        <p className="error-text" role="alert">
          {requestError}
        </p>
      ) : null}

      {run ? (
        <div className="stack-md">
          <div className="row-between">
            <strong>{stateLabel(run.status)}</strong>
            <span className="muted">Попытки: {run.attempts}</span>
          </div>
          <p className="muted">
            <code>{run.runId}</code>
          </p>
          {run.status === "failed" ? (
            <p className="error-text" role="alert">
              {errorLabel(run.error?.code ?? null)}
            </p>
          ) : null}
        </div>
      ) : null}

      {preview ? (
        <div className="stack-lg">
          <div className="stats-grid">
            <div className="stat-card">
              <span>Карточки</span>
              <strong>{preview.itemsParsed.toLocaleString("ru-RU")}</strong>
            </div>
            <div className="stat-card">
              <span>Основные JSON</span>
              <strong>{preview.itemFiles.toLocaleString("ru-RU")}</strong>
            </div>
            <div className="stat-card">
              <span>Пропущено вариантов</span>
              <strong>{preview.variantFilesSkipped.toLocaleString("ru-RU")}</strong>
            </div>
            <div className="stat-card">
              <span>Ошибки JSON</span>
              <strong>{preview.invalidFiles.toLocaleString("ru-RU")}</strong>
            </div>
            <div className="stat-card">
              <span>Иконки PNG</span>
              <strong>{preview.iconsParsed.toLocaleString("ru-RU")}</strong>
            </div>
            <div className="stat-card">
              <span>Ошибки иконок</span>
              <strong>{preview.invalidIcons.toLocaleString("ru-RU")}</strong>
            </div>
          </div>
          <div className="stack-sm">
            <p>
              <strong>Upstream commit:</strong> <code>{preview.upstreamCommitSha}</code>
            </p>
            <p>
              <strong>SHA-256 архива:</strong> <code>{preview.archiveSha256}</code>
            </p>
            <p>
              <strong>Объём архива:</strong> {formatBytes(preview.compressedBytes)} сжатых,{" "}
              {formatBytes(preview.expandedBytes)} распакованных данных
            </p>
            <p>
              <strong>JSON карточек:</strong> {formatBytes(preview.itemBytes)}
            </p>
            <p>
              <strong>Объём PNG-иконок:</strong> {formatBytes(preview.iconBytes)}
            </p>
          </div>
          {preview.issues.length > 0 ? (
            <div className="stack-sm">
              <h3>Проблемные файлы</h3>
              <ul>
                {preview.issues.map((issue) => (
                  <li key={issue.path}>
                    <code>{issue.path}</code> — {issue.code}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="stack-sm">
            <h3>Примеры карточек</h3>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Название</th>
                    <th>ID</th>
                    <th>Тип</th>
                    <th>Realm</th>
                    <th>Категория</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.samples.map((item) => (
                    <tr key={item.slug}>
                      <td>{item.name}</td>
                      <td>
                        <code>{item.id}</code>
                      </td>
                      <td>{item.itemType}</td>
                      <td>{item.realm}</td>
                      <td>
                        <code>{item.category}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {preview.canApply ? (
            <div className="stack-md">
              <p className="notice">
                Проверенный архив готов к применению. Будут созданы или обновлены только карточки с
                источником EXBO; ревизии получат уровень confidence «unconfirmed». Claims и
                мониторинг не запускаются.
              </p>
              {run?.application ? (
                <div className="stack-sm">
                  <strong>
                    {run.application.status === "queued"
                      ? "Применение в очереди"
                      : run.application.status === "running"
                        ? "Применение выполняется"
                        : run.application.status === "succeeded"
                          ? "Применение завершено"
                          : "Применение завершилось ошибкой"}
                  </strong>
                  {run.application.status === "failed" ? (
                    <p className="error-text" role="alert">
                      Не удалось применить архив ({run.application.errorCode ?? "apply_failed"}).
                      Preview сохранён; можно повторить Apply после устранения причины.
                    </p>
                  ) : null}
                  {run.application.status === "succeeded" ? (
                    <p className="muted">
                      Новых карточек: {run.application.itemsCreated.toLocaleString("ru-RU")};
                      ревизий: {run.application.revisionsCreated.toLocaleString("ru-RU")}; без
                      изменений: {run.application.itemsUnchanged.toLocaleString("ru-RU")}; иконок
                      загружено: {run.application.iconsStored.toLocaleString("ru-RU")}.
                    </p>
                  ) : null}
                </div>
              ) : null}
              {run?.application?.status !== "succeeded" ? (
                <button
                  type="button"
                  className="button-primary"
                  disabled={applying || applicationPending}
                  onClick={applyPreview}
                >
                  {applying || applicationPending
                    ? "Применение выполняется…"
                    : run?.application?.status === "failed"
                      ? "Повторить Apply"
                      : "Подтвердить и применить"}
                </button>
              ) : null}
            </div>
          ) : (
            <p className="notice">
              Автоматическое применение заблокировано: в архиве есть ошибки JSON/PNG или не найдено
              ни одной карточки.
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
