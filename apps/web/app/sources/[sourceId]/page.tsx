import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  SNAPSHOT_LIST_PREVIEW_MAX_CHARS,
  getSource,
  isValidSourceId,
  listSourceSnapshots,
  parseSourceSnapshotsQuery,
  type SourceRecord,
  type SourceSnapshotListItem,
  type SourceSnapshotsPage,
  type SourceSnapshotsQuery,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getCsrfToken, getDb, validateSessionToken } from "@/lib/auth";
import { formatSourceType, formatTier, paginationWindow } from "@/lib/monitoring/format";
import {
  buildSnapshotHistoryHref,
  describeSnapshotPreview,
  formatFetchConfigSummary,
  formatSnapshotHttpStatus,
  formatSourceStatus,
} from "@/lib/sources/format";
import { EditSourceForm } from "./edit-source-form";
import { SourceStatusToggle } from "./source-status-toggle";

export const dynamic = "force-dynamic";

interface SourceDetailPageProps {
  readonly params: Promise<{ readonly sourceId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function SourceNotFound({ message }: { readonly message: string }): JSX.Element {
  return (
    <main className="page monitoring-page sources-page">
      <p className="breadcrumb">
        <Link href="/sources">← Реестр источников</Link>
      </p>
      <section className="info-card error-state" role="alert">
        <h1>Источник не найден</h1>
        <p>{message}</p>
        <p className="empty-state-actions">
          <Link className="button-link" href="/sources">
            Вернуться в реестр
          </Link>
        </p>
      </section>
    </main>
  );
}

function snapshotTone(httpStatus: number): string {
  if (httpStatus >= 200 && httpStatus < 300) {
    return "badge-ok";
  }
  if (httpStatus === 304) {
    return "badge-info";
  }
  return "badge-error";
}

function SnapshotCard({
  sourceId,
  snapshot,
}: {
  readonly sourceId: string;
  readonly snapshot: SourceSnapshotListItem;
}): JSX.Element {
  return (
    <article className="snapshot-card" data-snapshot-id={snapshot.id}>
      <header className="snapshot-card-header">
        <div>
          <h3>{formatSnapshotHttpStatus(snapshot.httpStatus)}</h3>
          <p className="source-code">
            Получен: <time dateTime={snapshot.fetchedAt}>{snapshot.fetchedAt}</time>
          </p>
        </div>
        <div className="badge-row">
          <span className={`badge ${snapshotTone(snapshot.httpStatus)}`}>
            {formatSnapshotHttpStatus(snapshot.httpStatus)}
          </span>
          {snapshot.previewTruncated ? (
            <span className="badge badge-muted">Предпросмотр сокращён</span>
          ) : null}
          <Link
            className="button-secondary"
            href={`/sources/${sourceId}/snapshots/${snapshot.id}`}
            aria-label={`Открыть снимок от ${snapshot.fetchedAt}`}
          >
            Открыть снимок
          </Link>
        </div>
      </header>

      <dl className="source-facts">
        <div>
          <dt>URL снимка</dt>
          <dd>
            <span className="source-url">{snapshot.url}</span>
          </dd>
        </div>
        <div>
          <dt>HTTP-статус</dt>
          <dd>{snapshot.httpStatus}</dd>
        </div>
        <div>
          <dt>Хеш содержимого</dt>
          <dd>
            <code className="mono-small">{snapshot.contentHash}</code>
          </dd>
        </div>
        <div>
          <dt>Длина текста</dt>
          <dd>{snapshot.normalizedTextLength ?? "—"}</dd>
        </div>
      </dl>

      {snapshot.preview !== null ? (
        <pre className="snapshot-preview">{snapshot.preview}</pre>
      ) : null}
      <p className="snapshot-note">{describeSnapshotPreview(snapshot)}</p>
    </article>
  );
}

function SnapshotPagination({
  sourceId,
  page,
}: {
  readonly sourceId: string;
  readonly page: SourceSnapshotsPage;
}): JSX.Element | null {
  if (page.total === 0) {
    return null;
  }
  const first = (page.query.page - 1) * page.query.pageSize + 1;
  const last = Math.min(page.total, page.query.page * page.query.pageSize);
  const pages = paginationWindow(page.query.page, page.totalPages);
  return (
    <div className="pagination-block">
      <p className="pagination-summary" role="status">
        {page.items.length > 0
          ? `Показано ${first}–${last} из ${page.total}`
          : `Страница ${page.query.page} вне диапазона (всего страниц: ${page.totalPages})`}
      </p>
      {page.totalPages > 1 ? (
        <nav className="pagination" aria-label="Постраничная навигация по истории снимков">
          {page.query.page > 1 ? (
            <Link
              href={buildSnapshotHistoryHref(sourceId, page.query, { page: page.query.page - 1 })}
              rel="prev"
            >
              ← Назад
            </Link>
          ) : (
            <span className="pagination-disabled" aria-disabled="true">
              ← Назад
            </span>
          )}
          {pages.map((pageNumber) =>
            pageNumber === page.query.page ? (
              <span key={pageNumber} className="pagination-current" aria-current="page">
                {pageNumber}
              </span>
            ) : (
              <Link
                key={pageNumber}
                href={buildSnapshotHistoryHref(sourceId, page.query, { page: pageNumber })}
              >
                {pageNumber}
              </Link>
            ),
          )}
          {page.query.page < page.totalPages ? (
            <Link
              href={buildSnapshotHistoryHref(sourceId, page.query, { page: page.query.page + 1 })}
              rel="next"
            >
              Вперёд →
            </Link>
          ) : (
            <span className="pagination-disabled" aria-disabled="true">
              Вперёд →
            </span>
          )}
        </nav>
      ) : null}
    </div>
  );
}

export default async function SourceDetailPage({
  params,
  searchParams,
}: SourceDetailPageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login");
  }

  const { sourceId } = await params;
  if (!isValidSourceId(sourceId)) {
    return <SourceNotFound message="Идентификатор источника некорректен." />;
  }

  const rawParams = await searchParams;
  const parsedSnapshotsQuery = parseSourceSnapshotsQuery(rawParams);
  const snapshotFilterError = !parsedSnapshotsQuery.success;
  const snapshotQuery: SourceSnapshotsQuery = parsedSnapshotsQuery.success
    ? parsedSnapshotsQuery.data
    : { page: 1, pageSize: 20 };

  let source: SourceRecord | null = null;
  let snapshots: SourceSnapshotsPage | null = null;
  let loadFailed = false;
  try {
    const db = getDb();
    source = await getSource(db, sourceId);
    if (source) {
      const result = await listSourceSnapshots(db, sourceId, snapshotQuery);
      snapshots = result.ok ? result.page : null;
      if (!result.ok) {
        loadFailed = true;
      }
    }
  } catch {
    loadFailed = true;
    console.error(JSON.stringify({ service: "stalcraft-web", event: "source_detail_page_error" }));
  }

  if (!source) {
    return (
      <SourceNotFound
        message={
          loadFailed
            ? "Произошла ошибка при чтении данных из базы. Попробуйте обновить страницу позже."
            : "Источник с таким идентификатором отсутствует в реестре."
        }
      />
    );
  }

  const csrfToken = getCsrfToken();
  const fetchConfigEntries = formatFetchConfigSummary(source.fetchConfigSummary);

  return (
    <main className="page monitoring-page sources-page">
      <p className="breadcrumb">
        <Link href="/sources">← Реестр источников</Link>
        {" · "}
        <Link href="/monitoring">Мониторинг источников</Link>
      </p>

      <header className="monitoring-header">
        <p className="eyebrow">Карточка источника</p>
        <h1>{source.title}</h1>
        <p className="source-code">
          <code>{source.code}</code>
        </p>
        <div className="badge-row">
          <span className={`badge ${source.isActive ? "badge-ok" : "badge-muted"}`}>
            {formatSourceStatus(source.isActive)}
          </span>
          <span className="badge badge-neutral">{formatSourceType(source.sourceType)}</span>
          <span className="badge badge-neutral">Уровень доверия {formatTier(source.tier)}</span>
          {source.isProtected ? (
            <span className="badge badge-manual">Защищённый источник</span>
          ) : null}
        </div>
      </header>

      {source.isProtected ? (
        <section className="info-card protected-note" aria-label="Защита источника">
          {source.code === "manual_owner_observation" ? (
            <>
              <h2>Защищённый источник manual_owner_observation</h2>
              <p>
                Обязательный источник наблюдения владельца. Его нельзя удалить, деактивировать,
                переименовать, изменить URL, тип или уровень доверия. Редактирование и деактивация в
                интерфейсе недоступны; ограничения дополнительно закреплены триггером PostgreSQL.
              </p>
            </>
          ) : (
            <>
              <h2>Защищённый источник EXBO STALZONE</h2>
              <p>
                Официальная база предметов разрешена только для отдельного ручного Preview/Apply.
                Источник должен оставаться неактивным: URL, параметры загрузки и статус нельзя
                изменить через реестр, а общий мониторинг не запускается. Изменения закреплены
                проверкой в сервисе и триггером PostgreSQL.
              </p>
            </>
          )}
        </section>
      ) : null}

      <section aria-labelledby="source-facts-heading" className="monitoring-section">
        <h2 id="source-facts-heading">Параметры источника</h2>
        <div className="source-card">
          <dl className="source-facts">
            <div>
              <dt>Код</dt>
              <dd>
                <code>{source.code}</code>
              </dd>
            </div>
            <div>
              <dt>URL</dt>
              <dd>
                <span className="source-url">{source.url}</span>
              </dd>
            </div>
            <div>
              <dt>Тип источника</dt>
              <dd>
                {formatSourceType(source.sourceType)}{" "}
                <code className="mono-small">{source.sourceType}</code>
              </dd>
            </div>
            <div>
              <dt>Уровень доверия</dt>
              <dd>{formatTier(source.tier)}</dd>
            </div>
            <div>
              <dt>Состояние</dt>
              <dd>
                <span className={`badge ${source.isActive ? "badge-ok" : "badge-muted"}`}>
                  {formatSourceStatus(source.isActive)}
                </span>
              </dd>
            </div>
            <div>
              <dt>Заметка о лицензии</dt>
              <dd>{source.licenseNote ?? "—"}</dd>
            </div>
            <div>
              <dt>Создан</dt>
              <dd>
                <time dateTime={source.createdAt}>{source.createdAt}</time>
              </dd>
            </div>
            <div>
              <dt>Обновлён</dt>
              <dd>
                <time dateTime={source.updatedAt}>{source.updatedAt}</time>
              </dd>
            </div>
            <div>
              <dt>Последняя проверка</dt>
              <dd>
                {source.lastCheckedAt ? (
                  <time dateTime={source.lastCheckedAt}>{source.lastCheckedAt}</time>
                ) : (
                  <span className="muted">ещё не проверялся</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Последний успех</dt>
              <dd>
                {source.lastSuccessAt ? (
                  <time dateTime={source.lastSuccessAt}>{source.lastSuccessAt}</time>
                ) : (
                  <span className="muted">ещё не было</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Снимков в истории</dt>
              <dd>{source.snapshotCount}</dd>
            </div>
          </dl>

          <div className="source-jobs">
            <h3>Настройки загрузки (безопасная сводка)</h3>
            <dl className="source-facts">
              {fetchConfigEntries.map((entry) => (
                <div key={entry.key}>
                  <dt>{entry.label}</dt>
                  <dd>{entry.value}</dd>
                </div>
              ))}
            </dl>
            <p className="form-hint">
              Значения HTTP-заголовков и сырой <code>fetch_config</code> через API не возвращаются.
            </p>
          </div>
        </div>
      </section>

      {!source.isProtected ? (
        <section aria-labelledby="source-manage-heading" className="monitoring-section">
          <h2 id="source-manage-heading">Управление источником</h2>
          <div className="source-card">
            <h3>Редактирование</h3>
            <p className="form-hint">
              Код, идентификатор и системные поля (даты создания и обновления, последняя проверка и
              последний успех) изменить нельзя. Запросы отправляются через API с CSRF-защитой.
            </p>
            <EditSourceForm
              sourceId={source.id}
              csrfToken={csrfToken}
              initial={{
                title: source.title,
                url: source.url,
                sourceType: source.sourceType,
                tier: source.tier,
                licenseNote: source.licenseNote,
              }}
            />
          </div>
          <div className="source-card source-status-card">
            <h3>Активность</h3>
            <p className="form-hint">
              Деактивация не удаляет источник и историю снимков; источник можно активировать снова.
              Создание и активация источника не запускают автоматический опрос.
            </p>
            <SourceStatusToggle
              sourceId={source.id}
              csrfToken={csrfToken}
              isActive={source.isActive}
            />
          </div>
        </section>
      ) : null}

      <section id="snapshots" aria-labelledby="snapshots-heading" className="monitoring-section">
        <h2 id="snapshots-heading">История снимков{snapshots ? ` (${snapshots.total})` : ""}</h2>
        <p className="form-hint">
          Снимки доступны только для чтения: UPDATE и DELETE запрещены триггером PostgreSQL
          (append-only). Служебные ключи хранилища и внутренние поля не показываются; текст приведён
          в виде безопасного ограниченного предпросмотра (до {SNAPSHOT_LIST_PREVIEW_MAX_CHARS}{" "}
          символов в списке).
        </p>
        {snapshotFilterError ? (
          <p className="form-error" role="alert">
            Параметры пагинации истории снимков некорректны и проигнорированы. Показаны значения по
            умолчанию.
          </p>
        ) : null}

        {!snapshots ? (
          <section className="info-card error-state" role="alert">
            <h3>Не удалось загрузить историю снимков</h3>
            <p>Произошла ошибка при чтении снимков из базы. Попробуйте обновить страницу позже.</p>
            <p>
              <a href={`/sources/${source.id}#snapshots`}>Обновить страницу</a>
            </p>
          </section>
        ) : snapshots.items.length === 0 ? (
          <p className="empty-state">
            {snapshots.total === 0
              ? "Снимков ещё нет. История появится после первых успешных проверок источника (T-206)."
              : "На этой странице нет снимков. Перейдите на первую страницу истории."}
          </p>
        ) : (
          <div className="snapshot-list">
            {snapshots.items.map((snapshot) => (
              <SnapshotCard key={snapshot.id} sourceId={source.id} snapshot={snapshot} />
            ))}
          </div>
        )}
        {snapshots ? <SnapshotPagination sourceId={source.id} page={snapshots} /> : null}
      </section>
    </main>
  );
}
