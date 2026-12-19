"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type JSX } from "react";
import type { SourceType } from "@stalcraft/core";
import { SOURCE_TYPE_LABELS, formatTier } from "@/lib/monitoring/format";
import { CREATABLE_SOURCE_TYPES, SOURCE_TIER_OPTIONS, formatIssueLine } from "@/lib/sources/format";

interface ValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

interface UpdateSourceResponse {
  readonly error?: string;
  readonly issues?: ValidationIssue[];
  readonly source?: { readonly id?: string };
}

export interface EditSourceFormInitial {
  readonly title: string;
  readonly url: string;
  readonly sourceType: SourceType;
  readonly tier: number;
  readonly licenseNote: string | null;
}

export function EditSourceForm({
  sourceId,
  csrfToken,
  initial,
}: {
  readonly sourceId: string;
  readonly csrfToken: string;
  readonly initial: EditSourceFormInitial;
}): JSX.Element {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [issues, setIssues] = useState<readonly ValidationIssue[]>([]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    setErrorMessage(null);
    setSuccessMessage(null);
    setIssues([]);

    const formData = new FormData(event.currentTarget);
    const title = String(formData.get("title") ?? "").trim();
    const url = String(formData.get("url") ?? "").trim();
    const sourceType = String(formData.get("sourceType") ?? "");
    const tierRaw = Number(String(formData.get("tier") ?? "4"));
    const licenseNoteRaw = String(formData.get("licenseNote") ?? "").trim();
    const fetchConfigRaw = String(formData.get("fetchConfig") ?? "").trim();

    const payload: Record<string, unknown> = {
      title,
      url,
      sourceType,
      tier: Number.isInteger(tierRaw) ? tierRaw : initial.tier,
      licenseNote: licenseNoteRaw.length > 0 ? licenseNoteRaw : null,
    };
    if (fetchConfigRaw.length > 0) {
      let parsedFetch: unknown;
      try {
        parsedFetch = JSON.parse(fetchConfigRaw);
      } catch {
        setIssues([
          {
            path: "fetchConfig",
            code: "invalid_fetch_config",
            message: "Настройки загрузки должны быть корректным JSON-объектом.",
          },
        ]);
        setErrorMessage("Проверьте настройки загрузки: это должен быть корректный JSON-объект.");
        return;
      }
      if (parsedFetch === null || typeof parsedFetch !== "object" || Array.isArray(parsedFetch)) {
        setIssues([
          {
            path: "fetchConfig",
            code: "invalid_fetch_config",
            message: "Настройки загрузки должны быть JSON-объектом.",
          },
        ]);
        setErrorMessage(
          'Настройки загрузки должны быть JSON-объектом, например {"adapter":"http"}.',
        );
        return;
      }
      payload.fetchConfig = parsedFetch;
    }

    setSubmitting(true);
    try {
      const response = await fetch(`/api/sources/${sourceId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => null)) as UpdateSourceResponse | null;
      if (response.status === 401) {
        router.replace(`/login?next=${encodeURIComponent(`/sources/${sourceId}`)}`);
        return;
      }
      if (response.status === 200) {
        setSuccessMessage("Изменения сохранены.");
        router.refresh();
        return;
      }
      if (response.status === 409) {
        setErrorMessage("Этот источник защищён: его нельзя изменять, деактивировать или удалять.");
        return;
      }
      if (response.status === 404) {
        setErrorMessage("Источник не найден. Возможно, он был изменён или ссылка устарела.");
        return;
      }
      if (response.status === 400 && data && Array.isArray(data.issues) && data.issues.length > 0) {
        setIssues(data.issues);
        setErrorMessage("Проверьте заполнение формы: найдены ошибки.");
        return;
      }
      if (response.status === 403) {
        setErrorMessage("Защита CSRF отклонила запрос. Обновите страницу и повторите действие.");
        return;
      }
      setErrorMessage("Не удалось сохранить изменения. Попробуйте ещё раз.");
    } catch {
      setErrorMessage("Не удалось отправить запрос. Проверьте соединение и попробуйте ещё раз.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="source-form" onSubmit={handleSubmit} aria-label="Редактирование источника">
      {errorMessage ? (
        <div className="form-error" role="alert">
          <p>{errorMessage}</p>
          {issues.length > 0 ? (
            <ul className="form-issues">
              {issues.map((issue, index) => (
                <li key={`${issue.path}-${issue.code}-${index}`}>{formatIssueLine(issue)}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {successMessage ? (
        <p className="form-success" role="status">
          {successMessage}
        </p>
      ) : null}

      <div className="form-grid">
        <div className="form-field form-field-wide">
          <label htmlFor="edit-source-title">Название</label>
          <input
            id="edit-source-title"
            name="title"
            type="text"
            required
            maxLength={200}
            defaultValue={initial.title}
          />
        </div>

        <div className="form-field form-field-wide">
          <label htmlFor="edit-source-url">URL источника</label>
          <input
            id="edit-source-url"
            name="url"
            type="url"
            required
            maxLength={2048}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            defaultValue={initial.url}
            aria-describedby="edit-source-url-hint"
          />
          <p id="edit-source-url-hint" className="form-hint">
            Абсолютный http(s)-адрес без логина, пароля и пробелов.
          </p>
        </div>

        <div className="form-field">
          <label htmlFor="edit-source-type">Тип источника</label>
          <select
            id="edit-source-type"
            name="sourceType"
            required
            defaultValue={initial.sourceType}
          >
            {CREATABLE_SOURCE_TYPES.map((sourceType) => (
              <option key={sourceType} value={sourceType}>
                {SOURCE_TYPE_LABELS[sourceType]} ({sourceType})
              </option>
            ))}
          </select>
        </div>

        <div className="form-field">
          <label htmlFor="edit-source-tier">Уровень доверия</label>
          <select id="edit-source-tier" name="tier" defaultValue={String(initial.tier)}>
            {SOURCE_TIER_OPTIONS.map((tier) => (
              <option key={tier} value={tier}>
                {formatTier(tier)} —{" "}
                {tier === 0 ? "наивысший" : tier === 4 ? "минимальный" : "уровень " + tier}
              </option>
            ))}
          </select>
        </div>

        <div className="form-field form-field-wide">
          <label htmlFor="edit-source-license-note">Заметка о лицензии (необязательно)</label>
          <input
            id="edit-source-license-note"
            name="licenseNote"
            type="text"
            maxLength={500}
            defaultValue={initial.licenseNote ?? ""}
            aria-describedby="edit-source-license-note-hint"
          />
          <p id="edit-source-license-note-hint" className="form-hint">
            Оставьте поле пустым, чтобы удалить заметку. До 500 символов.
          </p>
        </div>

        <div className="form-field form-field-wide">
          <label htmlFor="edit-source-fetch-config">
            Настройки загрузки fetchConfig (JSON, необязательно)
          </label>
          <textarea
            id="edit-source-fetch-config"
            name="fetchConfig"
            rows={4}
            className="code-input"
            spellCheck={false}
            aria-describedby="edit-source-fetch-config-hint"
            placeholder='{"adapter":"http","timeoutMs":15000}'
          />
          <p id="edit-source-fetch-config-hint" className="form-hint">
            Оставьте поле пустым, чтобы не изменять текущие настройки загрузки. Введите{" "}
            <code>{"{}"}</code>, чтобы очистить их. Значения заголовков не возвращаются API и не
            отображаются; при изменении fetchConfig заголовки нужно указать заново.
          </p>
        </div>
      </div>

      <div className="form-actions">
        <button type="submit" disabled={submitting}>
          {submitting ? "Сохранение…" : "Сохранить изменения"}
        </button>
        <Link className="button-secondary" href={`/sources/${sourceId}`}>
          Отмена
        </Link>
      </div>
    </form>
  );
}
