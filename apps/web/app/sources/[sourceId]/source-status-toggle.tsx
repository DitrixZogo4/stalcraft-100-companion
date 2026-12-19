"use client";

import { useRouter } from "next/navigation";
import { useState, type JSX } from "react";

export function SourceStatusToggle({
  sourceId,
  csrfToken,
  isActive,
}: {
  readonly sourceId: string;
  readonly csrfToken: string;
  readonly isActive: boolean;
}): JSX.Element {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  async function updateActive(nextActive: boolean): Promise<void> {
    if (submitting) {
      return;
    }
    setErrorMessage(null);
    setSuccessMessage(null);
    setSubmitting(true);
    try {
      const response = await fetch(`/api/sources/${sourceId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ isActive: nextActive }),
      });
      if (response.status === 401) {
        router.replace(`/login?next=${encodeURIComponent(`/sources/${sourceId}`)}`);
        return;
      }
      if (response.status === 200) {
        setConfirming(false);
        setSuccessMessage(nextActive ? "Источник активирован." : "Источник деактивирован.");
        router.refresh();
        return;
      }
      if (response.status === 409) {
        setErrorMessage("Этот источник защищён: его нельзя деактивировать или изменять.");
        return;
      }
      if (response.status === 404) {
        setErrorMessage("Источник не найден. Возможно, ссылка устарела.");
        return;
      }
      if (response.status === 403) {
        setErrorMessage("Защита CSRF отклонила запрос. Обновите страницу и повторите действие.");
        return;
      }
      setErrorMessage("Не удалось изменить состояние источника. Попробуйте ещё раз.");
    } catch {
      setErrorMessage("Не удалось отправить запрос. Проверьте соединение и попробуйте ещё раз.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="status-toggle">
      {errorMessage ? (
        <p className="form-error" role="alert">
          {errorMessage}
        </p>
      ) : null}
      {successMessage ? (
        <p className="form-success" role="status">
          {successMessage}
        </p>
      ) : null}

      {isActive ? (
        confirming ? (
          <div
            className="inline-confirm"
            role="group"
            aria-label="Подтверждение деактивации источника"
          >
            <p>
              Деактивировать источник? Запись, данные и история снимков сохранятся. Физическое
              удаление источника недоступно.
            </p>
            <div className="form-actions">
              <button
                type="button"
                className="button-danger"
                disabled={submitting}
                onClick={() => {
                  void updateActive(false);
                }}
              >
                {submitting ? "Деактивация…" : "Подтвердить деактивацию"}
              </button>
              <button
                type="button"
                className="button-secondary"
                disabled={submitting}
                onClick={() => setConfirming(false)}
              >
                Отмена
              </button>
            </div>
          </div>
        ) : (
          <div className="form-actions">
            <button
              type="button"
              className="button-danger"
              disabled={submitting}
              onClick={() => setConfirming(true)}
            >
              Деактивировать источник
            </button>
            <span className="form-hint">
              Деактивация сохраняет источник и историю снимков; физическое удаление невозможно.
            </span>
          </div>
        )
      ) : (
        <div className="form-actions">
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              void updateActive(true);
            }}
          >
            {submitting ? "Активация…" : "Активировать источник"}
          </button>
          <span className="form-hint">
            Активация не запускает опрос сама по себе: расписания мониторинга настраиваются отдельно
            (T-206).
          </span>
        </div>
      )}
    </div>
  );
}
