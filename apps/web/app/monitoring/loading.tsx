import type { JSX } from "react";
import Link from "next/link";

export default function MonitoringLoading(): JSX.Element {
  return (
    <main className="page monitoring-page" aria-busy="true">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
      </p>
      <p className="eyebrow">Приватный дашборд владельца</p>
      <h1>Мониторинг источников</h1>
      <p role="status">Загрузка данных мониторинга…</p>
      <div className="skeleton-block" aria-hidden="true" />
    </main>
  );
}
