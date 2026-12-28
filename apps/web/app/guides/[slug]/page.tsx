import type { Metadata } from "next";
import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import {
  getGuideVersionSnapshot,
  listGuideVersions,
  type GuideVersionStatus,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getDb, validateOwnerSessionToken } from "@/lib/auth";
import { isGuideSlug } from "@/lib/guides/api";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Гайд · STALCRAFT Companion",
  robots: { index: false, follow: false },
};

interface PageProps {
  readonly params: Promise<{ readonly slug: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return null;
}

function statusLabel(status: GuideVersionStatus): string {
  const labels: Record<GuideVersionStatus, string> = {
    draft: "Черновик",
    in_review: "На ревью",
    published: "Опубликована",
    needs_review: "Требует проверки",
    outdated: "Историческая версия",
    archived: "Архив",
  };
  return labels[status];
}

const ITEM_TYPE_LABELS: Record<string, string> = {
  quest: "Задание",
  quest_step: "Шаг задания",
  dialogue_option: "Вариант диалога",
  map_marker: "Точка на карте",
  collectible: "Коллекционный предмет",
  reward_campaign: "Кампания наград",
  note: "Заметка",
};

export default async function GuideDetailPage({
  params,
  searchParams,
}: PageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const session = await validateOwnerSessionToken(cookieStore.get(SESSION_COOKIE_NAME)?.value);
  if (!session) redirect("/login?next=" + encodeURIComponent("/guides/" + (await params).slug));

  const { slug } = await params;
  if (!isGuideSlug(slug)) notFound();
  const raw = await searchParams;
  const rawVersion = typeof raw.version === "string" ? raw.version : null;
  if (rawVersion !== null && !/^[1-9]\d{0,7}$/.test(rawVersion)) notFound();
  const versionNo = rawVersion === null ? undefined : Number(rawVersion);
  const client = getDb();
  const history = await listGuideVersions(client, slug);
  if (!history) notFound();

  const selectableVersions = history.versions.filter((version) =>
    ["published", "needs_review", "outdated"].includes(version.status),
  );
  if (
    versionNo !== undefined &&
    !selectableVersions.some((version) => version.versionNo === versionNo)
  ) {
    notFound();
  }
  const selected = await getGuideVersionSnapshot(client, slug, versionNo);
  if (
    !selected ||
    !selectableVersions.some((version) => version.versionNo === selected.version.versionNo)
  ) {
    notFound();
  }

  const snapshot = selected.version.contentSnapshot;
  const items = Array.isArray(snapshot.items)
    ? snapshot.items.map((item) => asRecord(item)).filter((item) => item !== null)
    : [];
  const title = textField(snapshot, "title") ?? selected.guide.title;
  const summary = textField(snapshot, "summary", "description");
  const gameVersion = textField(snapshot, "gameVersion", "game_version");
  const freshness = selected.version.status;

  return (
    <main className="page monitoring-page sources-page guides-page guide-detail-page">
      <p className="breadcrumb">
        <Link href="/guides">← Все гайды</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">STALCRAFT Companion · {selected.guide.slug}</p>
        <h1>{title}</h1>
        {summary ? <p className="lead">{summary}</p> : null}
        <div className="badge-row">
          <span className="badge badge-info">Версия {selected.version.versionNo}</span>
          <span className="badge badge-muted">{statusLabel(freshness)}</span>
          {gameVersion ? <span className="badge badge-muted">Версия игры {gameVersion}</span> : null}
        </div>
      </header>

      {freshness === "needs_review" ? (
        <aside className="guide-freshness guide-freshness-warning" role="status">
          <strong>Гайд требует проверки.</strong> Связанные игровые данные изменились после
          публикации. Этот неизменяемый снимок сохранён и показан без подмены актуальными ревизиями.
        </aside>
      ) : freshness === "outdated" ? (
        <aside className="guide-freshness guide-freshness-muted" role="status">
          <strong>Вы открыли историческую версию.</strong> После неё была опубликована более новая
          версия гайда. Переключитесь на последнюю версию, если нужен актуальный маршрут.
        </aside>
      ) : null}

      <section className="monitoring-section">
        <form className="guide-version-form" method="get" action={"/guides/" + selected.guide.slug}>
          <label htmlFor="guide-version">Версия гайда</label>
          <select
            id="guide-version"
            name="version"
            defaultValue={String(selected.version.versionNo)}
          >
            {selectableVersions.map((version) => (
              <option key={version.id} value={version.versionNo}>
                v{version.versionNo} · {statusLabel(version.status)}
              </option>
            ))}
          </select>
          <button type="submit">Открыть версию</button>
        </form>
        {selected.version.changeSummary ? (
          <p className="form-hint">Изменения версии: {selected.version.changeSummary}</p>
        ) : null}
      </section>

      <section className="monitoring-section guide-content-section">
        <div className="source-card-header">
          <div>
            <h2>Содержание гайда</h2>
            <p className="source-code">
              {items.length} {items.length === 1 ? "пункт" : "пунктов"} · SHA-256 snapshot
            </p>
          </div>
        </div>
        {items.length === 0 ? (
          <p className="empty-state">В этой версии пока нет пунктов содержания.</p>
        ) : (
          <ol className="guide-content-list">
            {items.map((item, index) => {
              const itemType =
                typeof item.itemType === "string" ? item.itemType : "note";
              const itemTitle = textField(item, "title", "name", "label") ?? "Пункт " + (index + 1);
              const body = textField(
                item,
                "summary",
                "description",
                "text",
                "content",
                "instructions",
                "note",
              );
              const revisionId = textField(item, "revisionId", "revision_id");
              return (
                <li className="source-card guide-content-item" key={String(item.position ?? index)}>
                  <p className="eyebrow">
                    {ITEM_TYPE_LABELS[itemType] ?? itemType}
                  </p>
                  <h3>{itemTitle}</h3>
                  {body ? (
                    <p className="guide-item-body">{body}</p>
                  ) : (
                    <p className="form-hint">Содержимое пункта сохранено в снимке этой версии.</p>
                  )}
                  {revisionId ? (
                    <details>
                      <summary>Происхождение пункта</summary>
                      <code>{revisionId}</code>
                    </details>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section className="monitoring-section">
        <h2>Неизменяемость версии</h2>
        <dl className="source-facts">
          <div>
            <dt>Опубликовано</dt>
            <dd>
              <time dateTime={selected.version.publishedAt ?? selected.version.createdAt}>
                {new Date(
                  selected.version.publishedAt ?? selected.version.createdAt,
                ).toLocaleString("ru-RU")}
              </time>
            </dd>
          </div>
          <div>
            <dt>Хэш содержимого</dt>
            <dd>
              <code>{selected.version.contentHash}</code>
            </dd>
          </div>
        </dl>
      </section>
    </main>
  );
}
