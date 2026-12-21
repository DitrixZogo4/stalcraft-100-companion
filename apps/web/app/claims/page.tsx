import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  defaultClaimsListQuery,
  listClaims,
  parseClaimsListQuery,
  type ClaimsListPage,
  type ClaimsListQuery,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getDb, validateSessionToken } from "@/lib/auth";
import { formatDateTime, paginationWindow } from "@/lib/monitoring/format";
import {
  CLAIM_CONFIDENCE_FILTER_OPTIONS,
  CLAIM_CONFIDENCE_LABELS,
  CLAIM_CONFIDENCE_TONES,
  CLAIM_PAGE_SIZE_OPTIONS,
  CLAIM_SUBJECT_TYPE_FILTER_OPTIONS,
  CLAIM_SUBJECT_TYPE_LABELS,
  buildClaimsHref,
  formatClaimConfidenceFilter,
  formatClaimSubjectTypeFilter,
} from "@/lib/claims/format";

export const dynamic = "force-dynamic";

interface ClaimsPageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function ClaimsPagination({ page }: { readonly page: ClaimsListPage }): JSX.Element | null {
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
        <nav className="pagination" aria-label="Постраничная навигация по утверждениям">
          {page.query.page > 1 ? (
            <Link href={buildClaimsHref(page.query, { page: page.query.page - 1 })} rel="prev">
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
              <Link key={pageNumber} href={buildClaimsHref(page.query, { page: pageNumber })}>
                {pageNumber}
              </Link>
            ),
          )}
          {page.query.page < page.totalPages ? (
            <Link href={buildClaimsHref(page.query, { page: page.query.page + 1 })} rel="next">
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

function ClaimsFilterForm({ query }: { readonly query: ClaimsListQuery }): JSX.Element {
  return (
    <form
      key={`${query.confidence}-${query.subjectType}-${query.pageSize}`}
      className="filter-form"
      method="get"
      action="/claims"
      aria-label="Фильтры утверждений"
    >
      <div className="filter-field">
        <label htmlFor="claims-confidence">Статус достоверности</label>
        <select id="claims-confidence" name="confidence" defaultValue={query.confidence}>
          {CLAIM_CONFIDENCE_FILTER_OPTIONS.map((confidence) => (
            <option key={confidence} value={confidence}>
              {formatClaimConfidenceFilter(confidence)}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-field">
        <label htmlFor="claims-subject-type">Тип субъекта</label>
        <select id="claims-subject-type" name="subjectType" defaultValue={query.subjectType}>
          {CLAIM_SUBJECT_TYPE_FILTER_OPTIONS.map((subjectType) => (
            <option key={subjectType} value={subjectType}>
              {formatClaimSubjectTypeFilter(subjectType)}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-field">
        <label htmlFor="claims-page-size">На странице</label>
        <select id="claims-page-size" name="pageSize" defaultValue={String(query.pageSize)}>
          {CLAIM_PAGE_SIZE_OPTIONS.map((size) => (
            <option key={size} value={size}>
              {size}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-actions">
        <button type="submit">Применить</button>
        <Link className="button-secondary" href="/claims">
          Сбросить
        </Link>
      </div>
    </form>
  );
}

export default async function ClaimsPage({ searchParams }: ClaimsPageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login?next=%2Fclaims");
  }

  const rawParams = await searchParams;
  const parsedQuery = parseClaimsListQuery(rawParams);
  const filterError = !parsedQuery.success;
  const query = parsedQuery.success ? parsedQuery.data : defaultClaimsListQuery();

  let page: ClaimsListPage | null = null;
  try {
    page = await listClaims(getDb(), query);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claims_page_error" }));
  }

  return (
    <main className="page monitoring-page sources-page claims-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
        {" · "}
        <Link href="/sources">Реестр источников</Link>
        {" · "}
        <Link href="/monitoring">Мониторинг источников</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">Приватное административное ревью</p>
        <h1>Утверждения (claims)</h1>
        <p className="lead">
          Список утверждений о игровых данных с текущим статусом достоверности. Решение ревью
          принимает только владелец: каждое изменение статуса, значения и флага needs_review
          записывается в claim_history и audit_log. Автоматического повышения статуса нет.
        </p>
      </header>

      <section aria-labelledby="claims-list-heading" className="monitoring-section">
        <h2 id="claims-list-heading">Список утверждений</h2>
        {filterError ? (
          <p className="form-error" role="alert">
            Параметры фильтра некорректны и проигнорированы. Показаны значения по умолчанию.
          </p>
        ) : null}
        <ClaimsFilterForm query={query} />

        {!page ? (
          <section className="info-card error-state" role="alert">
            <h2>Не удалось загрузить утверждения</h2>
            <p>Произошла ошибка при чтении данных из базы. Попробуйте обновить страницу позже.</p>
            <p>
              <Link href="/claims">Обновить страницу</Link>
            </p>
          </section>
        ) : (
          <>
            {page.items.length === 0 ? (
              <div className="empty-state">
                <p>
                  {page.total === 0
                    ? "Утверждения не найдены: база утверждений пуста или не соответствует выбранным фильтрам."
                    : "На этой странице нет записей. Перейдите на первую страницу."}
                </p>
                <p className="empty-state-actions">
                  {query.confidence !== "all" || query.subjectType !== "all" || query.page > 1 ? (
                    <Link className="button-secondary" href="/claims">
                      Сбросить фильтры
                    </Link>
                  ) : null}
                </p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="run-table sources-table claims-table">
                  <caption className="visually-hidden">
                    Утверждения: ключ, субъект, статус достоверности, флаг needs_review, число
                    доказательств и время обновления
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Утверждение</th>
                      <th scope="col">Субъект</th>
                      <th scope="col">Статус</th>
                      <th scope="col">Needs review</th>
                      <th scope="col">Доказательств</th>
                      <th scope="col">Обновлено</th>
                      <th scope="col">Действия</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.items.map((claim) => (
                      <tr key={claim.id} data-claim-id={claim.id}>
                        <td>
                          <strong>{claim.claimKey}</strong>
                          <div>
                            <code className="mono-small">{claim.id}</code>
                          </div>
                        </td>
                        <td>
                          {CLAIM_SUBJECT_TYPE_LABELS[claim.subject.type]}
                          <br />
                          <code className="mono-small">{claim.subject.type}</code>
                          <div>
                            <code className="mono-small">{claim.subject.revisionId}</code>
                          </div>
                        </td>
                        <td>
                          <span
                            className={`badge ${CLAIM_CONFIDENCE_TONES[claim.confidence]}`}
                            data-confidence={claim.confidence}
                          >
                            {CLAIM_CONFIDENCE_LABELS[claim.confidence]}
                          </span>
                          <div>
                            <code className="mono-small">{claim.confidence}</code>
                          </div>
                        </td>
                        <td>
                          {claim.needsReview ? (
                            <span className="badge badge-manual">Требует ревью</span>
                          ) : (
                            <span className="muted">нет</span>
                          )}
                        </td>
                        <td>{claim.evidenceCount}</td>
                        <td>
                          <time dateTime={claim.updatedAt}>{formatDateTime(claim.updatedAt)}</time>
                        </td>
                        <td>
                          <Link className="button-secondary" href={`/claims/${claim.id}`}>
                            Открыть
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <ClaimsPagination page={page} />
          </>
        )}
      </section>
    </main>
  );
}
