import type { Metadata } from "next";
import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { type GuideVersionStatus, listGuides } from "@stalcraft/core";
import { getDb, validateOwnerSessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Гайды · STALCRAFT Companion",
  robots: { index: false, follow: false },
};

interface PageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const GUIDE_TYPE_LABELS: Record<string, string> = {
  walkthrough: "Прохождение",
  quest: "Задание",
  faction: "Фракция",
  collectibles: "Коллекции",
  promo: "Награды",
  other: "Другое",
};
const SIDE_LABELS: Record<string, string> = {
  any: "Любая сторона",
  stalker: "Сталкеры",
  bandit: "Бандиты",
};

function versionStatusLabel(status: GuideVersionStatus | null): string {
  if (status === "needs_review") return "Требует проверки";
  if (status === "published") return "Опубликован";
  return "Нет опубликованной версии";
}

export default async function GuidesPage({ searchParams }: PageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const session = await validateOwnerSessionToken(cookieStore.get(SESSION_COOKIE_NAME)?.value);
  if (!session) redirect("/login?next=%2Fguides");

  const raw = await searchParams;
  const query = typeof raw.q === "string" ? raw.q.trim().slice(0, 100) : "";
  const guides = (await listGuides(getDb(), query)).filter(
    (guide) => guide.latestPublishedVersionNo !== null,
  );

  return (
    <main className="page monitoring-page sources-page guides-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">STALCRAFT Companion · Этап 3 · T-306</p>
        <h1>Гайды по прохождению</h1>
        <p className="lead">
          Опубликованные версии гайдов с неизменяемым содержимым. Если связанные игровые данные
          изменились, сохранённая версия остаётся доступной с предупреждением о необходимости
          проверки.
        </p>
        <div className="badge-row">
          <span className="badge badge-info">Owner-only</span>
          <span className="badge badge-muted">Только опубликованные версии</span>
          <span className="badge badge-muted">Поиск по снимкам контента</span>
        </div>
      </header>

      <section className="monitoring-section">
        <form className="guide-search-form" method="get" action="/guides" role="search">
          <label htmlFor="guide-search">Поиск по названию, описанию или содержимому</label>
          <div className="guide-search-controls">
            <input
              id="guide-search"
              name="q"
              type="search"
              maxLength={100}
              value={query}
              placeholder="Например, тайник или название задания"
            />
            <button type="submit">Найти</button>
            {query ? (
              <Link className="button-secondary" href="/guides">
                Сбросить
              </Link>
            ) : null}
          </div>
        </form>
      </section>

      <section className="monitoring-section">
        <div className="source-card-header">
          <div>
            <h2>Каталог гайдов</h2>
            <p className="source-code">Найдено: {guides.length}</p>
          </div>
        </div>
        {guides.length === 0 ? (
          <p className="empty-state">
            {query
              ? "По этому запросу опубликованные гайды не найдены."
              : "Опубликованных гайдов пока нет. Черновики и версии на ревью здесь не показываются."}
          </p>
        ) : (
          <div className="guide-card-grid">
            {guides.map((guide) => (
              <article className="source-card guide-card" key={guide.id}>
                <div className="badge-row">
                  <span className="badge badge-muted">
                    {GUIDE_TYPE_LABELS[guide.guideType] ?? guide.guideType}
                  </span>
                  <span className="badge badge-muted">
                    {SIDE_LABELS[guide.sideScope] ?? guide.sideScope}
                  </span>
                  <span
                    className={
                      guide.latestVersionStatus === "needs_review"
                        ? "badge badge-warning"
                        : "badge badge-success"
                    }
                  >
                    {versionStatusLabel(guide.latestVersionStatus)}
                  </span>
                </div>
                <h3>
                  <Link href={"/guides/" + guide.slug}>{guide.title}</Link>
                </h3>
                <p className="queue-id">{guide.slug}</p>
                <p>
                  Версия {guide.latestPublishedVersionNo} ·{" "}
                  {guide.latestPublishedAt
                    ? new Date(guide.latestPublishedAt).toLocaleDateString("ru-RU")
                    : "дата публикации неизвестна"}
                </p>
                <p className="source-code">Всего версий: {guide.versionCount}</p>
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
