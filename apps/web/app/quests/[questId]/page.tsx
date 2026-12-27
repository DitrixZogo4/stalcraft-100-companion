import type { JSX } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { defaultQuestListQuery, getQuest, listQuests } from "@stalcraft/core";
import { getCsrfToken, getDb } from "@/lib/auth";
import { QuestEditor } from "../quest-editor";

export const dynamic = "force-dynamic";

interface PageProps {
  readonly params: Promise<{ readonly questId: string }>;
}

const QUEST_TYPE_LABELS: Record<string, string> = {
  main: "Основное",
  side: "Побочное",
  faction: "Фракционное",
  daily: "Ежедневное",
  event: "Событие",
  collection: "Коллекция",
  other: "Другое",
};

export default async function QuestDetailPage({ params }: PageProps): Promise<JSX.Element> {
  const { questId } = await params;
  const client = getDb();
  const quest = await getQuest(client, questId);
  if (!quest) notFound();

  const [sources, items, otherQuests] = await Promise.all([
    client.pool.query<{
      id: string;
      code: string;
      title: string;
      tier: number;
      is_active: boolean;
    }>(
      `select id::text as id, code, title, tier, is_active
         from sources
        order by case when code = 'manual_owner_observation' then 0 else 1 end,
                 tier, code`,
    ),
    client.pool.query<{ id: string; label: string }>(
      `select ir.id::text as id,
              ir.name || coalesce(' · ' || i.slug, '') as label
         from item_revisions ir
         join items i on i.id = ir.item_id
        where ir.is_current = true
          and i.archived_at is null
        order by ir.name, i.slug
        limit 500`,
    ),
    listQuests(client, { ...defaultQuestListQuery(), pageSize: 100 }),
  ]);
  const sourceOptions = sources.rows.map((row) => ({
    id: row.id,
    code: row.code,
    title: row.title,
    tier: Number(row.tier),
    isActive: row.is_active,
  }));
  const outgoing = quest.outgoingEdges;
  const incoming = quest.incomingEdges;

  return (
    <main className="page monitoring-page sources-page quests-page quest-detail-page">
      <p className="breadcrumb">
        <Link href="/quests">← Все задания</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">
          Карточка задания · {QUEST_TYPE_LABELS[quest.questType] ?? quest.questType}
        </p>
        <h1>{quest.revision?.title ?? quest.slug}</h1>
        <p className="lead">{quest.revision?.summary ?? "Описание пока не добавлено."}</p>
        <div className="badge-row quest-status-row">
          <span className="badge badge-neutral">{quest.slug}</span>
          <span className="badge badge-muted">{quest.sideScope}</span>
          <span className="badge badge-muted">Шагов: {quest.steps.length}</span>
          {quest.revision ? (
            <span className="badge badge-muted">
              rev {quest.revision.revisionNo} · {quest.revision.confidence}
            </span>
          ) : null}
        </div>
        {quest.revision?.levelHint ? (
          <p className="form-hint quest-level-hint">Уровень: {quest.revision.levelHint}</p>
        ) : null}
      </header>

      <section className="monitoring-section quest-links-section">
        <div className="quest-links-grid">
          <div className="source-card">
            <h2>Предшествующие задания</h2>
            {incoming.length === 0 ? (
              <p className="form-hint">Нет входящих связей.</p>
            ) : (
              <ul className="quest-edge-list">
                {incoming.map((edge) => (
                  <li key={edge.id}>
                    <Link href={"/quests/" + edge.fromQuestId}>{edge.fromQuestSlug}</Link>
                    <span>{edge.relation}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="source-card">
            <h2>Следующие задания и связи</h2>
            {outgoing.length === 0 ? (
              <p className="form-hint">Нет исходящих связей.</p>
            ) : (
              <ul className="quest-edge-list">
                {outgoing.map((edge) => (
                  <li key={edge.id}>
                    <Link href={"/quests/" + edge.toQuestId}>{edge.toQuestSlug}</Link>
                    <span>{edge.relation}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>

      <QuestEditor
        csrfToken={getCsrfToken()}
        quest={quest}
        targets={otherQuests.items}
        sources={sourceOptions}
        items={items.rows}
      />

      <section className="monitoring-section">
        <h2>Происхождение текущей ревизии</h2>
        {quest.revision ? (
          <dl className="source-facts">
            <div>
              <dt>Revision ID</dt>
              <dd>
                <code>{quest.revision.id}</code>
              </dd>
            </div>
            <div>
              <dt>Source ID</dt>
              <dd>
                <code>{quest.revision.sourceId}</code>
              </dd>
            </div>
            <div>
              <dt>Создано</dt>
              <dd>
                <time dateTime={quest.revision.createdAt}>
                  {new Date(quest.revision.createdAt).toLocaleString("ru-RU")}
                </time>
              </dd>
            </div>
            <div>
              <dt>Confidence</dt>
              <dd>{quest.revision.confidence}</dd>
            </div>
          </dl>
        ) : (
          <p className="empty-state">Для этого задания ещё нет ревизии.</p>
        )}
      </section>
    </main>
  );
}
