import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  getSource,
  getSourceSnapshot,
  isValidSnapshotId,
  isValidSourceId,
  type SourceRecord,
  type SourceSnapshotListItem,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getDb, validateSessionToken } from "@/lib/auth";
import { formatSourceType } from "@/lib/monitoring/format";
import { describeSnapshotPreview } from "@/lib/sources/format";

export const dynamic = "force-dynamic";

interface SnapshotDetailPageProps {
  readonly params: Promise<{
    readonly sourceId: string;
    readonly snapshotId: string;
  }>;
}

function SnapshotNotFound({
  backHref,
  message,
}: {
  readonly backHref: string;
  readonly message: string;
}): JSX.Element {
  return (
    <main className="page monitoring-page sources-page">
      <p className="breadcrumb">
        <Link href={backHref}>← Карточка источника</Link>
        {" · "}
        <Link href="/sources">← Реестр источников</Link>
      </p>
      <section className="info-card error-state" role="alert">
        <h1>Снимок не найден</h1>
        <p>{message}</p>
        <p className="empty-state-actions">
          <Link className="button-link" href={backHref}>
            Вернуться к источнику
          </Link>
        </p>
      </section>
    </main>
  );
}

export default async function SnapshotDetailPage({
  params,
}: SnapshotDetailPageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login");
  }

  const { sourceId, snapshotId } = await params;
  const fallbackBackHref = isValidSourceId(sourceId) ? `/sources/${sourceId}` : "/sources";
  if (!isValidSourceId(sourceId) || !isValidSnapshotId(snapshotId)) {
    return (
      <SnapshotNotFound
        backHref={fallbackBackHref}
        message="Идентификатор источника или снимка некорректен."
      />
    );
  }

  let source: SourceRecord | null = null;
  let snapshot: SourceSnapshotListItem | null = null;
  let loadFailed = false;
  try {
    const db = getDb();
    source = await getSource(db, sourceId);
    if (source) {
      snapshot = await getSourceSnapshot(db, sourceId, snapshotId);
    }
  } catch {
    loadFailed = true;
    console.error(
      JSON.stringify({ service: "stalcraft-web", event: "snapshot_detail_page_error" }),
    );
  }

  if (!source || !snapshot) {
    return (
      <SnapshotNotFound
        backHref={fallbackBackHref}
        message={
          loadFailed
            ? "Произошла ошибка при чтении данных из базы. Попробуйте обновить страницу позже."
            : "Снимок с таким идентификатором не найден у указанного источника."
        }
      />
    );
  }

  return (
    <main className="page monitoring-page sources-page">
      <p className="breadcrumb">
        <Link href={`/sources/${source.id}`}>← Карточка источника</Link>
        {" · "}
        <Link href={`/sources/${source.id}#snapshots`}>← История снимков</Link>
        {" · "}
        <Link href="/sources">Реестр источников</Link>
      </p>

      <header className="monitoring-header">
        <p className="eyebrow">Снимок источника (только чтение)</p>
        <h1>Снимок от {snapshot.fetchedAt}</h1>
        <p className="lead">
          Источник: <strong>{source.title}</strong> (<code>{source.code}</code>,{" "}
          {formatSourceType(source.sourceType)}).
        </p>
        <div className="badge-row">
          <span className="badge badge-info">{`HTTP ${snapshot.httpStatus}`}</span>
          {snapshot.previewTruncated ? (
            <span className="badge badge-muted">Предпросмотр сокращён</span>
          ) : null}
          <span className="badge badge-neutral">Append-only</span>
        </div>
      </header>

      <section aria-labelledby="snapshot-facts-heading" className="monitoring-section">
        <h2 id="snapshot-facts-heading">Сведения о снимке</h2>
        <div className="source-card">
          <dl className="source-facts">
            <div>
              <dt>Источник</dt>
              <dd>
                <Link href={`/sources/${source.id}`}>
                  {source.title} ({source.code})
                </Link>
              </dd>
            </div>
            <div>
              <dt>Дата получения</dt>
              <dd>
                <time dateTime={snapshot.fetchedAt}>{snapshot.fetchedAt}</time>
              </dd>
            </div>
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
                <code>{snapshot.contentHash}</code>
              </dd>
            </div>
            <div>
              <dt>Длина нормализованного текста</dt>
              <dd>{snapshot.normalizedTextLength ?? "—"}</dd>
            </div>
            <div>
              <dt>Создан</dt>
              <dd>
                <time dateTime={snapshot.createdAt}>{snapshot.createdAt}</time>
              </dd>
            </div>
          </dl>
          <p className="form-hint">
            Снимок неизменяем: UPDATE и DELETE запрещены триггером PostgreSQL
            (source_snapshots_append_only_trg). Служебные ключи хранилища не отображаются.
          </p>
        </div>
      </section>

      <section aria-labelledby="snapshot-preview-heading" className="monitoring-section">
        <h2 id="snapshot-preview-heading">Безопасный предпросмотр нормализованного текста</h2>
        <div className="source-card">
          {snapshot.preview !== null ? (
            <pre className="snapshot-preview snapshot-preview-detail">{snapshot.preview}</pre>
          ) : (
            <p className="empty-state">Нормализованный текст для этого снимка отсутствует.</p>
          )}
          <p className="snapshot-note">{describeSnapshotPreview(snapshot)}</p>
        </div>
        <p className="detail-actions">
          <Link className="button-secondary" href={`/sources/${source.id}#snapshots`}>
            ← К истории снимков
          </Link>
        </p>
      </section>
    </main>
  );
}
