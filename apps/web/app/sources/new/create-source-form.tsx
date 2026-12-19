"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type JSX } from "react";
import { SOURCE_TYPE_LABELS, formatTier } from "@/lib/monitoring/format";
import { CREATABLE_SOURCE_TYPES, SOURCE_TIER_OPTIONS, formatIssueLine } from "@/lib/sources/format";

interface ValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

interface CreateSourceResponse {
  readonly error?: string;
  readonly issues?: ValidationIssue[];
  readonly source?: { readonly id?: string };
}

export function CreateSourceForm({ csrfToken }: { readonly csrfToken: string }): JSX.Element {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [issues, setIssues] = useState<readonly ValidationIssue[]>([]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    setErrorMessage(null);
    setIssues([]);

    const formData = new FormData(event.currentTarget);
    const code = String(formData.get("code") ?? "").trim();
    const title = String(formData.get("title") ?? "").trim();
    const url = String(formData.get("url") ?? "").trim();
    const sourceType = String(formData.get("sourceType") ?? "");
    const tierRaw = Number(String(formData.get("tier") ?? "4"));
    const licenseNote = String(formData.get("licenseNote") ?? "").trim();
    const fetchConfigRaw = String(formData.get("fetchConfig") ?? "").trim();

    const payload: Record<string, unknown> = {
      code,
      title,
      url,
      sourceType,
      tier: Number.isInteger(tierRaw) ? tierRaw : 4,
    };
    if (licenseNote.length > 0) {
      payload.licenseNote = licenseNote;
    }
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
      const response = await fetch("/api/sources", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => null)) as CreateSourceResponse | null;
      if (response.status === 401) {
        router.replace("/login?next=%2Fsources%2Fnew");
        return;
      }
      if (response.status === 201 && typeof data?.source?.id === "string") {
        router.push(`/sources/${data.source.id}`);
        router.refresh();
        return;
      }
      if (response.status === 409) {
        setErrorMessage("Источник с таким кодом уже существует. Укажите другой код.");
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
      setErrorMessage("Не удалось создать источник. Попробуйте ещё раз.");
    } catch {
      setErrorMessage("Не удалось отправить запрос. Проверьте соединение и попробуйте ещё раз.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="source-form" onSubmit={handleSubmit} aria-label="Создание источника">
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

      <div className="form-grid">
        <div className="form-field">
          <label htmlFor="source-code">Код источника</label>
          <input
            id="source-code"
            name="code"
            type="text"
            required
            minLength={3}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="source-code-hint"
            placeholder="official_patch_notes"
          />
          <p id="source-code-hint" className="form-hint">
            Уникальный код: 3–64 символа, строчные латинские буквы, цифры, «_» или «-», начинается с
            буквы. После создания код изменить нельзя.
          </p>
        </div>

        <div className="form-field">
          <label htmlFor="source-title">Название</label>
          <input
            id="source-title"
            name="title"
            type="text"
            required
            maxLength={200}
            aria-describedby="source-title-hint"
          />
          <p id="source-title-hint" className="form-hint">
            Понятное название для владельца, до 200 символов.
          </p>
        </div>

        <div className="form-field form-field-wide">
          <label htmlFor="source-url">URL источника</label>
          <input
            id="source-url"
            name="url"
            type="url"
            required
            maxLength={2048}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            aria-describedby="source-url-hint"
            placeholder="https://example.invalid/feed"
          />
          <p id="source-url-hint" className="form-hint">
            Абсолютный http(s)-адрес без логина, пароля и пробелов. Запросы по этому адресу при
            создании не выполняются.
          </p>
        </div>

        <div className="form-field">
          <label htmlFor="source-type">Тип источника</label>
          <select id="source-type" name="sourceType" required defaultValue="official_site">
            {CREATABLE_SOURCE_TYPES.map((sourceType) => (
              <option key={sourceType} value={sourceType}>
                {SOURCE_TYPE_LABELS[sourceType]} ({sourceType})
              </option>
            ))}
          </select>
        </div>

        <div className="form-field">
          <label htmlFor="source-tier">Уровень доверия</label>
          <select id="source-tier" name="tier" defaultValue="4">
            {SOURCE_TIER_OPTIONS.map((tier) => (
              <option key={tier} value={tier}>
                {formatTier(tier)} —{" "}
                {tier === 0 ? "наивысший" : tier === 4 ? "минимальный" : "уровень " + tier}
              </option>
            ))}
          </select>
        </div>

        <div className="form-field form-field-wide">
          <label htmlFor="source-license-note">Заметка о лицензии (необязательно)</label>
          <input
            id="source-license-note"
            name="licenseNote"
            type="text"
            maxLength={500}
            aria-describedby="source-license-note-hint"
          />
          <p id="source-license-note-hint" className="form-hint">
            Например, условия использования или ограничения публикации. До 500 символов.
          </p>
        </div>

        <div className="form-field form-field-wide">
          <label htmlFor="source-fetch-config">
            Настройки загрузки fetchConfig (JSON, необязательно)
          </label>
          <textarea
            id="source-fetch-config"
            name="fetchConfig"
            rows={4}
            className="code-input"
            spellCheck={false}
            aria-describedby="source-fetch-config-hint"
            placeholder='{"adapter":"http","timeoutMs":15000,"maxRedirects":3}'
          />
          <p id="source-fetch-config-hint" className="form-hint">
            Допустимые ключи: adapter (http или feed), headers, timeoutMs, maxResponseBytes,
            maxRedirects, rateLimitPerMinute. Ручное наблюдение (manual) и запрещённые заголовки
            недоступны. Значения заголовков не показываются после сохранения.
          </p>
        </div>
      </div>

      <div className="form-actions">
        <button type="submit" disabled={submitting}>
          {submitting ? "Сохранение…" : "Создать источник"}
        </button>
        <Link className="button-secondary" href="/sources">
          Отмена
        </Link>
      </div>
    </form>
  );
}
