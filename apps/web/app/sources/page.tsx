import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  SOURCE_PAGE_SIZE_OPTIONS,
  defaultSourcesListQuery,
  listSources,
  parseSourcesListQuery,
  type SourcesListPage,
  type SourcesListQuery,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getDb, validateSessionToken } from "@/lib/auth";
import { formatSourceType, formatTier, paginationWindow } from "@/lib/monitoring/format";
import {
  SOURCE_STATUS_FILTER_OPTIONS,
  SOURCE_STATUS_LABELS,
  buildSourcesHref,
  formatSourceStatus,
} from "@/lib/sources/format";

export const dynamic = "force-dynamic";

interface SourcesPageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function SourcesPagination({ page }: { readonly page: SourcesListPage }): JSX.Element | null {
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
        <nav className="pagination" aria-label="Постраничная навигация по источникам">
          {page.query.page > 1 ? (
            <Link href={buildSourcesHref(page.query, { page: page.query.page - 1 })} rel="prev">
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
              <Link key={pageNumber} href={buildSourcesHref(page.query, { page: pageNumber })}>
                {pageNumber}
              </Link>
            ),
          )}
          {page.query.page < page.totalPages ? (
            <Link href={buildSourcesHref(page.query, { page: page.query.page + 1 })} rel="next">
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

function SourcesFilterForm({ query }: { readonly query: SourcesListQuery }): JSX.Element {
  return (
    <form
      className="filter-form"
      method="get"
      action="/sources"
      aria-label="Поиск и фильтры источников"
    >
      <div className="filter-field">
        <label htmlFor="sources-search">Поиск по названию или коду</label>
        <input
          id="sources-search"
          name="search"
          type="search"
          maxLength={100}
          defaultValue={query.search ?? ""}
          placeholder="например, official или patch"
        />
      </div>
      <div className="filter-field">
        <label htmlFor="sources-status">Состояние</label>
        <select id="sources-status" name="status" defaultValue={query.status}>
          {SOURCE_STATUS_FILTER_OPTIONS.map((status) => (
            <option key={status} value={status}>
              {SOURCE_STATUS_LABELS[status]}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-field">
        <label htmlFor="sources-page-size">На странице</label>
        <select id="sources-page-size" name="pageSize" defaultValue={String(query.pageSize)}>
          {SOURCE_PAGE_SIZE_OPTIONS.map((size) => (
            <option key={size} value={size}>
              {size}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-actions">
        <button type="submit">Применить</button>
        <Link className="button-secondary" href="/sources">
          Сбросить
        </Link>
      </div>
    </form>
  );
}

export default async function SourcesPage({
  searchParams,
}: SourcesPageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login");
  }

  const rawParams = await searchParams;
  const parsedQuery = parseSourcesListQuery(rawParams);
  const filterError = !parsedQuery.success;
  const query = parsedQuery.success ? parsedQuery.data : defaultSourcesListQuery();

  let page: SourcesListPage | null = null;
  try {
    page = await listSources(getDb(), query);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "sources_page_error" }));
  }

  return (
    <main className="page monitoring-page sources-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
        {" · "}
        <Link href="/monitoring">Мониторинг источников</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">Приватный реестр владельца</p>
        <h1>Источники</h1>
        <p className="lead">
          Реестр источников владельца: карточки, редактирование, деактивация и история снимков.
          Источники не удаляются физически — деактивация сохраняет запись, данные и снимки. Новые
          источники создаются неактивными и не запускают автоматический опрос.
        </p>
        <p className="sources-toolbar">
          <Link className="button-link" href="/sources/new">
            Добавить источник
          </Link>
        </p>
      </header>

      <section aria-labelledby="sources-list-heading" className="monitoring-section">
        <h2 id="sources-list-heading">Реестр</h2>
        {filterError ? (
          <p className="form-error" role="alert">
            Параметры фильтра некорректны и проигнорированы. Показаны значения по умолчанию.
          </p>
        ) : null}
        <SourcesFilterForm query={query} />

        {!page ? (
          <section className="info-card error-state" role="alert">
            <h2>Не удалось загрузить источники</h2>
            <p>Произошла ошибка при чтении данных из базы. Попробуйте обновить страницу позже.</p>
            <p>
              <Link href="/sources">Обновить страницу</Link>
            </p>
          </section>
        ) : (
          <>
            {page.items.length === 0 ? (
              <div className="empty-state">
                <p>
                  {page.total === 0
                    ? "Источники не найдены: реестр пуст или не соответствует выбранным фильтрам."
                    : "На этой странице нет записей. Перейдите на первую страницу."}
                </p>
                <p className="empty-state-actions">
                  <Link className="button-link" href="/sources/new">
                    Добавить источник
                  </Link>
                  {query.search !== null || query.status !== "all" || query.page > 1 ? (
                    <Link className="button-secondary" href="/sources">
                      Сбросить фильтры
                    </Link>
                  ) : null}
                </p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="run-table sources-table">
                  <caption className="visually-hidden">
                    Реестр источников: код, название, URL, тип, уровень доверия, состояние и число
                    снимков
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Код</th>
                      <th scope="col">Название</th>
                      <th scope="col">URL</th>
                      <th scope="col">Тип</th>
                      <th scope="col">Уровень</th>
                      <th scope="col">Состояние</th>
                      <th scope="col">Снимки</th>
                      <th scope="col">Действия</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.items.map((source) => (
                      <tr key={source.id} data-source-code={source.code}>
                        <td>
                          <code>{source.code}</code>
                          {source.isProtected ? (
                            <div className="protected-cell">
                              <span className="badge badge-manual">Защищённый источник</span>
                            </div>
                          ) : null}
                        </td>
                        <td>{source.title}</td>
                        <td>
                          <span className="source-url">{source.url}</span>
                        </td>
                        <td>
                          {formatSourceType(source.sourceType)}
                          <br />
                          <code className="mono-small">{source.sourceType}</code>
                        </td>
                        <td>{formatTier(source.tier)}</td>
                        <td>
                          <span className={`badge ${source.isActive ? "badge-ok" : "badge-muted"}`}>
                            {formatSourceStatus(source.isActive)}
                          </span>
                        </td>
                        <td>{source.snapshotCount}</td>
                        <td>
                          <Link className="button-secondary" href={`/sources/${source.id}`}>
                            Открыть
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <SourcesPagination page={page} />
          </>
        )}
      </section>
    </main>
  );
}
