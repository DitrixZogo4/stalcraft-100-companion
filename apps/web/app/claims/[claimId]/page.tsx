import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  defaultClaimHistoryQuery,
  getClaimReviewDetail,
  isValidClaimId,
  listClaimHistory,
  parseClaimHistoryQuery,
  type ClaimConfidence,
  type ClaimEvidenceReviewRecord,
  type ClaimHistoryPage,
  type ClaimHistoryRecord,
  type ClaimReviewDetail,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getCsrfToken, getDb, validateSessionToken } from "@/lib/auth";
import { formatDateTime, formatTier, paginationWindow } from "@/lib/monitoring/format";
import {
  CLAIM_CONFIDENCE_CRITERIA,
  CLAIM_CONFIDENCE_LABELS,
  CLAIM_CONFIDENCE_OPTIONS,
  CLAIM_CONFIDENCE_TONES,
  CLAIM_SUBJECT_TYPE_LABELS,
  buildClaimHistoryHref,
  formatClaimValue,
} from "@/lib/claims/format";
import { ReviewClaimForm } from "./review-claim-form";

export const dynamic = "force-dynamic";

interface ClaimDetailPageProps {
  readonly params: Promise<{ readonly claimId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function ClaimNotFound({ message }: { readonly message: string }): JSX.Element {
  return (
    <main className="page monitoring-page sources-page claims-page">
      <p className="breadcrumb">
        <Link href="/claims">← Список утверждений</Link>
      </p>
      <section className="info-card error-state" role="alert">
        <h1>Утверждение не найдено</h1>
        <p>{message}</p>
        <p className="empty-state-actions">
          <Link className="button-link" href="/claims">
            Вернуться к списку утверждений
          </Link>
        </p>
      </section>
    </main>
  );
}

function HistoryConfidence({
  confidence,
}: {
  readonly confidence: ClaimConfidence | null;
}): JSX.Element {
  if (!confidence) {
    return <span className="badge badge-neutral">—</span>;
  }
  return (
    <span className="claim-history-confidence">
      <span className={`badge ${CLAIM_CONFIDENCE_TONES[confidence]}`}>
        {CLAIM_CONFIDENCE_LABELS[confidence]}
      </span>{" "}
      <code className="mono-small">{confidence}</code>
    </span>
  );
}

function EvidenceCard({ evidence }: { readonly evidence: ClaimEvidenceReviewRecord }): JSX.Element {
  const snapshot = evidence.snapshot;
  return (
    <article className="snapshot-card claim-evidence-card" data-evidence-id={evidence.id}>
      <header className="snapshot-card-header">
        <div>
          <h3>{evidence.sourceTitle}</h3>
          <p className="source-code">
            <code>{evidence.sourceCode}</code> · доказательство <code>{evidence.id}</code>
          </p>
        </div>
        <div className="badge-row">
          <span className="badge badge-neutral">Уровень {formatTier(evidence.sourceTier)}</span>
          {evidence.sourceIsManual ? (
            <span className="badge badge-manual">manual_owner_observation</span>
          ) : null}
          <span className={`badge ${evidence.sourceIsActive ? "badge-ok" : "badge-muted"}`}>
            {evidence.sourceIsActive ? "Источник активен" : "Источник неактивен"}
          </span>
        </div>
      </header>

      <dl className="source-facts">
        <div>
          <dt>URL доказательства</dt>
          <dd>
            <span className="source-url">{evidence.url}</span>
          </dd>
        </div>
        <div>
          <dt>Цитата</dt>
          <dd>
            {evidence.quote !== null ? (
              <span className="claim-quote">{evidence.quote}</span>
            ) : (
              <span className="muted">—</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Локатор</dt>
          <dd>
            {evidence.locator !== null ? (
              <code className="mono-small">{evidence.locator}</code>
            ) : (
              <span className="muted">—</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Наблюдение</dt>
          <dd>
            <time dateTime={evidence.seenAt}>{formatDateTime(evidence.seenAt)}</time>
          </dd>
        </div>
        <div>
          <dt>Снимок</dt>
          <dd>
            {snapshot ? (
              <div className="claim-snapshot">
                <div>
                  Получен:{" "}
                  <time dateTime={snapshot.fetchedAt}>{formatDateTime(snapshot.fetchedAt)}</time>
                </div>
                <div>
                  URL: <span className="source-url">{snapshot.url}</span>
                </div>
                <div>HTTP-статус: {snapshot.httpStatus}</div>
                <div>
                  Хеш: <code className="mono-small">{snapshot.contentHash}</code>
                </div>
                <div>Длина текста: {snapshot.normalizedTextLength ?? "—"}</div>
                <div>
                  ID снимка: <code className="mono-small">{snapshot.id}</code>
                </div>
              </div>
            ) : (
              <span className="muted">снимок не привязан</span>
            )}
          </dd>
        </div>
      </dl>
    </article>
  );
}

function HistoryCard({ record }: { readonly record: ClaimHistoryRecord }): JSX.Element {
  const valueChanged = formatClaimValue(record.oldValue) !== formatClaimValue(record.newValue);
  return (
    <article className="snapshot-card claim-history-card" data-history-id={record.id}>
      <header className="snapshot-card-header">
        <div>
          <div className="badge-row claim-history-transition">
            <HistoryConfidence confidence={record.oldConfidence} />
            <span aria-hidden="true">→</span>
            <HistoryConfidence confidence={record.newConfidence} />
          </div>
          <p className="source-code">
            Запись истории <code>{record.id}</code>
          </p>
        </div>
        <p className="source-code">
          Время: <time dateTime={record.createdAt}>{formatDateTime(record.createdAt)}</time>
        </p>
      </header>

      <dl className="source-facts">
        <div>
          <dt>Reviewer</dt>
          <dd>
            {record.changedByDisplayName ?? record.changedBy ?? "—"}
            {record.changedBy ? (
              <>
                {" "}
                <code className="mono-small">{record.changedBy}</code>
              </>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Причина</dt>
          <dd>{record.reason ?? "—"}</dd>
        </div>
        <div>
          <dt>Событие изменения</dt>
          <dd>
            {record.changeEventId ? (
              <code className="mono-small">{record.changeEventId}</code>
            ) : (
              <span className="muted">
                не привязано к событию изменения (change_event_id = null)
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Значение</dt>
          <dd>
            {valueChanged ? (
              <div className="claim-history-value-diff">
                <p className="form-hint">Было:</p>
                <pre className="snapshot-preview">{formatClaimValue(record.oldValue)}</pre>
                <p className="form-hint">Стало:</p>
                <pre className="snapshot-preview">{formatClaimValue(record.newValue)}</pre>
              </div>
            ) : (
              <span className="muted">value не изменилось</span>
            )}
          </dd>
        </div>
      </dl>
    </article>
  );
}

function HistoryPagination({
  claimId,
  page,
}: {
  readonly claimId: string;
  readonly page: ClaimHistoryPage;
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
        <nav className="pagination" aria-label="Постраничная навигация по истории решений">
          {page.query.page > 1 ? (
            <Link
              href={buildClaimHistoryHref(claimId, page.query, { page: page.query.page - 1 })}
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
                href={buildClaimHistoryHref(claimId, page.query, { page: pageNumber })}
              >
                {pageNumber}
              </Link>
            ),
          )}
          {page.query.page < page.totalPages ? (
            <Link
              href={buildClaimHistoryHref(claimId, page.query, { page: page.query.page + 1 })}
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

export default async function ClaimDetailPage({
  params,
  searchParams,
}: ClaimDetailPageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login?next=%2Fclaims");
  }

  const { claimId } = await params;
  if (!isValidClaimId(claimId)) {
    return <ClaimNotFound message="Идентификатор утверждения некорректен." />;
  }

  const rawParams = await searchParams;
  const parsedHistoryQuery = parseClaimHistoryQuery(rawParams);
  const historyFilterError = !parsedHistoryQuery.success;
  const historyQuery = parsedHistoryQuery.success
    ? parsedHistoryQuery.data
    : defaultClaimHistoryQuery();

  let claim: ClaimReviewDetail | null = null;
  let history: ClaimHistoryPage | null = null;
  let loadFailed = false;
  try {
    const db = getDb();
    claim = await getClaimReviewDetail(db, claimId);
    if (claim) {
      history = await listClaimHistory(db, claimId, historyQuery);
    }
  } catch {
    loadFailed = true;
    console.error(JSON.stringify({ service: "stalcraft-web", event: "claim_detail_page_error" }));
  }

  if (!claim) {
    return (
      <ClaimNotFound
        message={
          loadFailed
            ? "Произошла ошибка при чтении данных из базы. Попробуйте обновить страницу позже."
            : "Утверждение с таким идентификатором отсутствует в базе."
        }
      />
    );
  }

  const csrfToken = getCsrfToken();
  const reviewEvidence = claim.evidence.map((item) => ({
    id: item.id,
    sourceTitle: item.sourceTitle,
    sourceCode: item.sourceCode,
    sourceTier: item.sourceTier,
    isManual: item.sourceIsManual,
  }));

  return (
    <main className="page monitoring-page sources-page claims-page">
      <p className="breadcrumb">
        <Link href="/claims">← Список утверждений</Link>
        {" · "}
        <Link href="/">Личный кабинет</Link>
      </p>

      <header className="monitoring-header">
        <p className="eyebrow">Карточка утверждения</p>
        <h1>{claim.claimKey}</h1>
        <p className="source-code">
          <code>{claim.id}</code>
        </p>
        <div className="badge-row">
          <span
            className={`badge ${CLAIM_CONFIDENCE_TONES[claim.confidence]}`}
            data-confidence={claim.confidence}
          >
            {CLAIM_CONFIDENCE_LABELS[claim.confidence]}
          </span>
          <span className="badge badge-neutral">
            {CLAIM_SUBJECT_TYPE_LABELS[claim.subject.type]}
          </span>
          {claim.needsReview ? (
            <span className="badge badge-manual" data-needs-review="true">
              Требует ревью (needs_review)
            </span>
          ) : (
            <span className="badge badge-muted" data-needs-review="false">
              needs_review не установлен
            </span>
          )}
        </div>
      </header>

      {claim.needsReview ? (
        <section className="info-card claim-flag" aria-label="Флаг needs_review">
          <h2>Утверждение требует ревью (needs_review)</h2>
          <p>
            Причина: {claim.needsReviewReason ?? "не указана"}. Флаг не снимается автоматически —
            только явным решением владельца с записью в историю и аудит.
          </p>
          {claim.needsReviewAt ? (
            <p>
              Установлен:{" "}
              <time dateTime={claim.needsReviewAt}>{formatDateTime(claim.needsReviewAt)}</time>
            </p>
          ) : null}
        </section>
      ) : null}

      <section aria-labelledby="claim-facts-heading" className="monitoring-section">
        <h2 id="claim-facts-heading">Текущее состояние</h2>
        <div className="source-card">
          <dl className="source-facts">
            <div>
              <dt>Ключ утверждения</dt>
              <dd>
                <code>{claim.claimKey}</code>
              </dd>
            </div>
            <div>
              <dt>Тип субъекта</dt>
              <dd>
                {CLAIM_SUBJECT_TYPE_LABELS[claim.subject.type]}{" "}
                <code className="mono-small">{claim.subject.type}</code>
              </dd>
            </div>
            <div>
              <dt>Идентификатор ревизии субъекта</dt>
              <dd>
                <code className="mono-small">{claim.subject.revisionId}</code>
              </dd>
            </div>
            <div>
              <dt>Текущий статус достоверности</dt>
              <dd>
                <span
                  className={`badge ${CLAIM_CONFIDENCE_TONES[claim.confidence]}`}
                  data-confidence={claim.confidence}
                >
                  {CLAIM_CONFIDENCE_LABELS[claim.confidence]}
                </span>{" "}
                <code className="mono-small">{claim.confidence}</code>
              </dd>
            </div>
            <div>
              <dt>Подтверждён (verified_at)</dt>
              <dd>
                {claim.verifiedAt ? (
                  <time dateTime={claim.verifiedAt}>{formatDateTime(claim.verifiedAt)}</time>
                ) : (
                  <span className="muted">не подтверждён</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Кем подтверждён (verified_by)</dt>
              <dd>
                {claim.verifiedBy ? (
                  <code className="mono-small">{claim.verifiedBy}</code>
                ) : (
                  <span className="muted">—</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Флаг needs_review</dt>
              <dd>
                {claim.needsReview ? (
                  <>
                    <span className="badge badge-manual">установлен</span>
                    {claim.needsReviewReason ? <div>Причина: {claim.needsReviewReason}</div> : null}
                    {claim.needsReviewAt ? (
                      <div>
                        С:{" "}
                        <time dateTime={claim.needsReviewAt}>
                          {formatDateTime(claim.needsReviewAt)}
                        </time>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <span className="muted">не установлен</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Доказательств</dt>
              <dd>{claim.evidenceCount}</dd>
            </div>
            <div>
              <dt>Заметки</dt>
              <dd>{claim.notes ?? "—"}</dd>
            </div>
            <div>
              <dt>Создан</dt>
              <dd>
                <time dateTime={claim.createdAt}>{formatDateTime(claim.createdAt)}</time>
              </dd>
            </div>
            <div>
              <dt>Обновлён</dt>
              <dd>
                <time dateTime={claim.updatedAt}>{formatDateTime(claim.updatedAt)}</time>
              </dd>
            </div>
          </dl>

          <h3>Значение (value)</h3>
          <pre className="snapshot-preview claim-value">{formatClaimValue(claim.value)}</pre>
        </div>
      </section>

      <section
        id="evidence"
        aria-labelledby="claim-evidence-heading"
        className="monitoring-section"
      >
        <h2 id="claim-evidence-heading">Доказательства ({claim.evidence.length})</h2>
        <p className="form-hint">
          Все доказательства из claim_sources с безопасными метаданными источника и снимка. Tier,
          тип, URL и активность источника сами по себе статус не подтверждают: решение принимает
          владелец. Секреты загрузки и ключи хранилища не показываются.
        </p>
        {claim.evidence.length === 0 ? (
          <p className="empty-state">
            Доказательств нет. Утверждение нельзя подтвердить выше unconfirmed без доказательств в
            claim_sources.
          </p>
        ) : (
          <div className="snapshot-list claim-evidence-list">
            {claim.evidence.map((item) => (
              <EvidenceCard key={item.id} evidence={item} />
            ))}
          </div>
        )}
      </section>

      <section id="review" aria-labelledby="claim-review-heading" className="monitoring-section">
        <h2 id="claim-review-heading">Административное ревью</h2>
        <p className="form-hint">
          Решение ревью изменяет статус, при необходимости значение и флаг needs_review, и атомарно
          пишет запись в claim_history и audit_log. Только владелец; запросы защищены сессией и
          CSRF-токеном. Автоматического повышения статуса нет.
        </p>
        <details className="claim-criteria">
          <summary>Критерии статусов достоверности (SOURCES.md)</summary>
          <dl className="source-facts">
            {CLAIM_CONFIDENCE_OPTIONS.map((confidence) => (
              <div key={confidence}>
                <dt>
                  <span className={`badge ${CLAIM_CONFIDENCE_TONES[confidence]}`}>
                    {CLAIM_CONFIDENCE_LABELS[confidence]}
                  </span>{" "}
                  <code className="mono-small">{confidence}</code>
                </dt>
                <dd>{CLAIM_CONFIDENCE_CRITERIA[confidence]}</dd>
              </div>
            ))}
          </dl>
        </details>
        <div className="source-card">
          <ReviewClaimForm
            claimId={claim.id}
            csrfToken={csrfToken}
            evidence={reviewEvidence}
            needsReview={claim.needsReview}
          />
        </div>
      </section>

      <section id="history" aria-labelledby="claim-history-heading" className="monitoring-section">
        <h2 id="claim-history-heading">История решений{history ? ` (${history.total})` : ""}</h2>
        <p className="form-hint">
          Записи claim_history доступны только для чтения: UPDATE и DELETE запрещены триггером
          PostgreSQL (append-only). Показаны прежний и новый статус, причина, время и reviewer.
        </p>
        {historyFilterError ? (
          <p className="form-error" role="alert">
            Параметры пагинации истории некорректны и проигнорированы. Показаны значения по
            умолчанию.
          </p>
        ) : null}

        {!history ? (
          <section className="info-card error-state" role="alert">
            <h3>Не удалось загрузить историю решений</h3>
            <p>Произошла ошибка при чтении истории из базы. Попробуйте обновить страницу позже.</p>
            <p>
              <a href={`/claims/${claim.id}#history`}>Обновить страницу</a>
            </p>
          </section>
        ) : history.items.length === 0 ? (
          <p className="empty-state">
            {history.total === 0
              ? "Решений ревью ещё не было. Первая запись появится здесь после сохранения формы."
              : "На этой странице нет записей истории. Перейдите на первую страницу."}
          </p>
        ) : (
          <div className="snapshot-list claim-history-list">
            {history.items.map((record) => (
              <HistoryCard key={record.id} record={record} />
            ))}
          </div>
        )}
        {history ? <HistoryPagination claimId={claim.id} page={history} /> : null}
      </section>
    </main>
  );
}
