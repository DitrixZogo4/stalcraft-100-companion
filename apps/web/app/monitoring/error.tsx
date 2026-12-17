"use client";

import { useEffect, type JSX } from "react";
import Link from "next/link";

export default function MonitoringError({
  error,
  reset,
}: {
  readonly error: Error & { readonly digest?: string };
  readonly reset: () => void;
}): JSX.Element {
  useEffect(() => {
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "monitoring_page_error_boundary" }),
    );
  }, [error]);

  return (
    <main className="page monitoring-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
      </p>
      <section className="info-card error-state" role="alert">
        <h1>Ошибка мониторинга</h1>
        <p>Не удалось отобразить дашборд. Попробуйте повторить запрос.</p>
        <p className="error-actions">
          <button type="button" onClick={reset}>
            Повторить
          </button>
        </p>
      </section>
    </main>
  );
}
