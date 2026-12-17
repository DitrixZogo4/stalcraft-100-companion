import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  JOB_RUN_STATUSES,
  JOB_RUNS_PAGE_SIZE_OPTIONS,
  JOB_TYPES,
  defaultMonitoringJobRunsQuery,
  getMonitoringJobRuns,
  getMonitoringOverview,
  parseMonitoringJobRunsQuery,
  type MonitoringJobRun,
  type MonitoringJobRunsPage,
  type MonitoringJobRunsQuery,
  type MonitoringMonitorJob,
  type MonitoringOverview,
  type MonitoringRunSummary,
  type MonitoringSourceOverview,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getDb, validateSessionToken } from "@/lib/auth";
import {
  JOB_RUN_STATUS_LABELS,
  JOB_RUN_STATUS_TONES,
  JOB_TYPE_LABELS,
  buildMonitoringHref,
  formatDateTime,
  formatDuration,
  formatJobRunStatus,
  formatJobType,
  formatSourceType,
  formatStats,
  formatTier,
  paginationWindow,
} from "@/lib/monitoring/format";

export const dynamic = "force-dynamic";

interface MonitoringPageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function TimeValue({ value }: { readonly value: string | null }): JSX.Element {
  if (!value) {
    return <span className="muted">—</span>;
  }
  return <time dateTime={value}>{formatDateTime(value)}</time>;
}

function StatusBadge({ status }: { readonly status: MonitoringRunSummary["status"] }): JSX.Element {
  return (
    <span className={`badge ${JOB_RUN_STATUS_TONES[status]}`}>{formatJobRunStatus(status)}</span>
  );
}

function StatsChips({ stats }: { readonly stats: MonitoringRunSummary["stats"] }): JSX.Element {
  const entries = formatStats(stats);
  if (entries.length === 0) {
    return <span className="muted">—</span>;
  }
  return (
    <span className="stat-chips">
      {entries.map((entry) => (
        <span className="stat-chip" key={entry.key}>
          {entry.label}: {entry.value}
        </span>
      ))}
    </span>
  );
}

function RunInline({ run }: { readonly run: MonitoringRunSummary }): JSX.Element {
  return (
    <span className="run-inline">
      <StatusBadge status={run.status} />
      <span>{formatJobType(run.jobType)}</span>
      <span className="muted">
        <TimeValue value={run.startedAt} />
      </span>
      <span className="muted">· {formatDuration(run.durationMs)}</span>
      {run.error ? <span className="run-error">{run.error}</span> : null}
      <StatsChips stats={run.stats} />
    </span>
  );
}

function MonitorJobCard({ job }: { readonly job: MonitoringMonitorJob }): JSX.Element {
  return (
    <li className="job-card">
      <div className="job-card-header">
        <span className="job-cron">
          Расписание: <code>{job.scheduleCron}</code>
        </span>
        <span className={`badge ${job.isEnabled ? "badge-ok" : "badge-muted"}`}>
          {job.isEnabled ? "Расписание включено" : "Расписание отключено"}
        </span>
        {job.isManual ? (
          <span className="badge badge-manual">Ручной источник — планирование отключено</span>
        ) : null}
      </div>
      <dl className="job-facts">
        <div>
          <dt>Таймзона</dt>
          <dd>{job.timezone ?? "не задана"}</dd>
        </div>
        <div>
          <dt>Следующий запуск</dt>
          <dd>
            {job.nextRunAt ? (
              <TimeValue value={job.nextRunAt} />
            ) : (
              <span className="muted">не запланирован</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Последний запуск (last_run_at)</dt>
          <dd>
            <TimeValue value={job.lastRunAt} />
          </dd>
        </div>
        <div>
          <dt>Результат последнего запуска</dt>
          <dd>
            {job.lastRun ? (
              <RunInline run={job.lastRun} />
            ) : (
              <span className="muted">запусков ещё не было</span>
            )}
          </dd>
        </div>
      </dl>
    </li>
  );
}

function SourceCard({ source }: { readonly source: MonitoringSourceOverview }): JSX.Element {
  return (
    <article className="source-card" data-source-code={source.code}>
      <header className="source-card-header">
        <div>
          <h3>{source.title}</h3>
          <p className="source-code">
            <code>{source.code}</code>
          </p>
        </div>
        <div className="badge-row">
          <span className={`badge ${source.isActive ? "badge-ok" : "badge-muted"}`}>
            {source.isActive ? "Источник активен" : "Источник неактивен"}
          </span>
          <span className="badge badge-neutral">{formatSourceType(source.sourceType)}</span>
          <span className="badge badge-neutral">Уровень доверия {formatTier(source.tier)}</span>
          {source.isManual ? (
            <span className="badge badge-manual">
              Ручное наблюдение — автоматический опрос отключён
            </span>
          ) : null}
        </div>
      </header>

      <dl className="source-facts">
        <div>
          <dt>Последняя проверка</dt>
          <dd>
            <TimeValue value={source.lastCheckedAt} />
          </dd>
        </div>
        <div>
          <dt>Последний успешный запуск</dt>
          <dd>
            <TimeValue value={source.lastSuccessAt} />
          </dd>
        </div>
        <div>
          <dt>Последний запуск</dt>
          <dd>
            {source.lastRun ? (
              <RunInline run={source.lastRun} />
            ) : (
              <span className="muted">запусков ещё не было</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Последняя ошибка</dt>
          <dd>
            {source.lastError ? (
              <span className="run-inline">
                <span className="badge badge-error">Ошибка</span>
                <span>{formatJobType(source.lastError.jobType)}</span>
                <span className="muted">
                  <TimeValue value={source.lastError.startedAt} />
                </span>
                <span className="run-error">
                  {source.lastError.error ?? "текст ошибки отсутствует"}
                </span>
              </span>
            ) : (
              <span className="muted">ошибок нет</span>
            )}
          </dd>
        </div>
      </dl>

      <div className="source-jobs">
        <h4>Задания мониторинга ({source.monitorJobs.length})</h4>
        {source.monitorJobs.length === 0 ? (
          <p className="muted">Задания мониторинга не настроены.</p>
        ) : (
          <ul className="job-list">
            {source.monitorJobs.map((job) => (
              <MonitorJobCard key={job.id} job={job} />
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

function RunRow({ run }: { readonly run: MonitoringJobRun }): JSX.Element {
  return (
    <tr>
      <td>
        <TimeValue value={run.startedAt} />
      </td>
      <td>
        <TimeValue value={run.finishedAt} />
      </td>
      <td>
        <div>{formatJobType(run.jobType)}</div>
        <code className="mono-small">{run.jobType}</code>
        {run.queueJobId ? (
          <div className="queue-id">
            pg-boss: <code>{run.queueJobId}</code>
          </div>
        ) : null}
      </td>
      <td>
        <StatusBadge status={run.status} />
      </td>
      <td>{formatDuration(run.durationMs)}</td>
      <td>
        {run.source ? (
          <span>
            {run.source.title}
            <br />
            <code className="mono-small">{run.source.code}</code>
          </span>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td>
        <StatsChips stats={run.stats} />
      </td>
      <td>
        {run.error ? (
          <span className="run-error">{run.error}</span>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
    </tr>
  );
}

function HistoryPagination({ runs }: { readonly runs: MonitoringJobRunsPage }): JSX.Element | null {
  if (runs.total === 0) {
    return null;
  }
  const first = (runs.query.page - 1) * runs.query.pageSize + 1;
  const last = Math.min(runs.total, runs.query.page * runs.query.pageSize);
  const pages = paginationWindow(runs.query.page, runs.totalPages);
  return (
    <div className="pagination-block">
      <p className="pagination-summary">
        {runs.items.length > 0
          ? `Показано ${first}–${last} из ${runs.total}`
          : `Страница ${runs.query.page} вне диапазона (всего страниц: ${runs.totalPages})`}
      </p>
      {runs.totalPages > 1 ? (
        <nav className="pagination" aria-label="Постраничная навигация">
          {runs.query.page > 1 ? (
            <a href={buildMonitoringHref(runs.query, { page: runs.query.page - 1 })} rel="prev">
              ← Назад
            </a>
          ) : (
            <span className="pagination-disabled" aria-disabled="true">
              ← Назад
            </span>
          )}
          {pages.map((page) =>
            page === runs.query.page ? (
              <span key={page} className="pagination-current" aria-current="page">
                {page}
              </span>
            ) : (
              <a key={page} href={buildMonitoringHref(runs.query, { page })}>
                {page}
              </a>
            ),
          )}
          {runs.query.page < runs.totalPages ? (
            <a href={buildMonitoringHref(runs.query, { page: runs.query.page + 1 })} rel="next">
              Вперёд →
            </a>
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

function FilterForm({
  query,
  overview,
}: {
  readonly query: MonitoringJobRunsQuery;
  readonly overview: MonitoringOverview;
}): JSX.Element {
  return (
    <form
      className="filter-form"
      method="get"
      action="/monitoring#history"
      aria-label="Фильтры истории запусков"
    >
      <div className="filter-field">
        <label htmlFor="filter-status">Статус</label>
        <select id="filter-status" name="status" defaultValue={query.status ?? ""}>
          <option value="">Все статусы</option>
          {JOB_RUN_STATUSES.map((status) => (
            <option key={status} value={status}>
              {JOB_RUN_STATUS_LABELS[status]}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-field">
        <label htmlFor="filter-job-type">Тип задания</label>
        <select id="filter-job-type" name="jobType" defaultValue={query.jobType ?? ""}>
          <option value="">Все типы</option>
          {JOB_TYPES.map((jobType) => (
            <option key={jobType} value={jobType}>
              {JOB_TYPE_LABELS[jobType]}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-field">
        <label htmlFor="filter-source">Источник</label>
        <select id="filter-source" name="sourceId" defaultValue={query.sourceId ?? ""}>
          <option value="">Все источники</option>
          {overview.sources.map((source) => (
            <option key={source.id} value={source.id}>
              {source.title} ({source.code})
            </option>
          ))}
        </select>
      </div>
      <div className="filter-field">
        <label htmlFor="filter-from">С даты (UTC)</label>
        <input id="filter-from" name="from" type="date" defaultValue={query.from ?? ""} />
      </div>
      <div className="filter-field">
        <label htmlFor="filter-to">По дату (UTC)</label>
        <input id="filter-to" name="to" type="date" defaultValue={query.to ?? ""} />
      </div>
      <div className="filter-field">
        <label htmlFor="filter-page-size">На странице</label>
        <select id="filter-page-size" name="pageSize" defaultValue={String(query.pageSize)}>
          {JOB_RUNS_PAGE_SIZE_OPTIONS.map((size) => (
            <option key={size} value={size}>
              {size}
            </option>
          ))}
        </select>
      </div>
      <div className="filter-actions">
        <button type="submit">Применить</button>
        <a className="button-secondary" href="/monitoring#history">
          Сбросить
        </a>
      </div>
    </form>
  );
}

export default async function MonitoringPage({ searchParams }: MonitoringPageProps) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login");
  }

  const rawParams = await searchParams;
  const parsedQuery = parseMonitoringJobRunsQuery(rawParams);
  const filterError = !parsedQuery.success;
  const query = parsedQuery.success ? parsedQuery.query : defaultMonitoringJobRunsQuery();

  let overview: MonitoringOverview | null = null;
  let runs: MonitoringJobRunsPage | null = null;
  try {
    const db = getDb();
    overview = await getMonitoringOverview(db);
    runs = await getMonitoringJobRuns(db, query);
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "monitoring_page_error" }));
  }

  return (
    <main className="page monitoring-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">Приватный дашборд владельца</p>
        <h1>Мониторинг источников</h1>
        <p className="lead">
          Реальные данные из PostgreSQL: источники, расписания <code>monitor_jobs</code> и журнал
          фоновых заданий <code>job_runs</code>. Страница только для просмотра: ручной опрос,
          повторный запуск и изменение расписаний недоступны.
        </p>
      </header>

      {!overview || !runs ? (
        <section className="info-card error-state" role="alert">
          <h2>Не удалось загрузить данные мониторинга</h2>
          <p>Произошла ошибка при чтении данных из базы. Попробуйте обновить страницу позже.</p>
          <p>
            <a href="/monitoring">Обновить страницу</a>
          </p>
        </section>
      ) : (
        <>
          <section aria-labelledby="summary-heading" className="monitoring-section">
            <h2 id="summary-heading">Сводка</h2>
            <div className="metric-grid">
              <article className="metric-card">
                <p className="metric-label">Всего источников</p>
                <p className="metric-value">{overview.summary.totalSources}</p>
                <p className="metric-hint">Все записи таблицы sources</p>
              </article>
              <article className="metric-card">
                <p className="metric-label">Активные источники</p>
                <p className="metric-value">{overview.summary.activeSources}</p>
                <p className="metric-hint">sources.is_active = true</p>
              </article>
              <article className="metric-card">
                <p className="metric-label">Включённые задания мониторинга</p>
                <p className="metric-value">{overview.summary.enabledMonitorJobs}</p>
                <p className="metric-hint">monitor_jobs.is_enabled = true</p>
              </article>
              <article className="metric-card">
                <p className="metric-label">Ошибки за последние 24 часа</p>
                <p className="metric-value">{overview.summary.errorsLast24h}</p>
                <p className="metric-hint">
                  job_runs.status = error с {formatDateTime(overview.summary.windowStart)} по{" "}
                  {formatDateTime(overview.summary.windowEnd)}; skipped не считается ошибкой
                </p>
              </article>
              <article className="metric-card">
                <p className="metric-label">Выполняющиеся задания</p>
                <p className="metric-value">{overview.summary.runningJobRuns}</p>
                <p className="metric-hint">job_runs.status = running сейчас</p>
              </article>
            </div>
          </section>

          <section aria-labelledby="sources-heading" className="monitoring-section">
            <h2 id="sources-heading">Источники и расписания</h2>
            {overview.sources.length === 0 ? (
              <p className="empty-state">Источники не найдены.</p>
            ) : (
              <div className="source-list">
                {overview.sources.map((source) => (
                  <SourceCard key={source.id} source={source} />
                ))}
              </div>
            )}
          </section>

          <section id="history" aria-labelledby="history-heading" className="monitoring-section">
            <h2 id="history-heading">История запусков</h2>
            {filterError ? (
              <p className="form-error" role="alert">
                Параметры фильтра некорректны и проигнорированы. Показаны значения по умолчанию.
              </p>
            ) : null}
            <FilterForm query={query} overview={overview} />
            {runs.items.length === 0 ? (
              <p className="empty-state">
                {runs.total === 0
                  ? "Запусков не найдено: история job_runs пуста или не соответствует выбранным фильтрам."
                  : "На этой странице нет записей. Перейдите на первую страницу."}
              </p>
            ) : (
              <div className="table-wrap">
                <table className="run-table">
                  <caption className="visually-hidden">
                    История фоновых заданий job_runs, отсортированная от новых к старым
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Начало</th>
                      <th scope="col">Завершение</th>
                      <th scope="col">Задание</th>
                      <th scope="col">Статус</th>
                      <th scope="col">Длительность</th>
                      <th scope="col">Источник</th>
                      <th scope="col">Сводка</th>
                      <th scope="col">Ошибка</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.items.map((run) => (
                      <RunRow key={run.id} run={run} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <HistoryPagination runs={runs} />
          </section>
        </>
      )}
    </main>
  );
}
