import type { JSX } from "react";
import Link from "next/link";

export default function SourcesLoading(): JSX.Element {
  return (
    <main className="page monitoring-page sources-page" aria-busy="true">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
      </p>
      <p className="eyebrow">Приватный реестр владельца</p>
      <h1>Источники</h1>
      <p role="status">Загрузка реестра источников…</p>
      <div className="skeleton-block" aria-hidden="true" />
    </main>
  );
}
