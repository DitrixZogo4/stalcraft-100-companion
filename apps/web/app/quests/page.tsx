import type { JSX } from "react";
import Link from "next/link";
import { defaultQuestListQuery, listQuests } from "@stalcraft/core";
import { getCsrfToken, getDb } from "@/lib/auth";
import { QuestCreateForm } from "./quest-create-form";

export const dynamic = "force-dynamic";

const QUEST_TYPE_LABELS: Record<string, string> = {
  main: "Основное",
  side: "Побочное",
  faction: "Фракционное",
  daily: "Ежедневное",
  event: "Событие",
  collection: "Коллекция",
  other: "Другое",
};
const SIDE_LABELS: Record<string, string> = {
  any: "Любая",
  stalker: "Сталкеры",
  bandit: "Бандиты",
};

export default async function QuestsPage(): Promise<JSX.Element> {
  const client = getDb();
  const [page, sourceRows, factionRows] = await Promise.all([
    listQuests(client, defaultQuestListQuery()),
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
      `select f.id::text as id, coalesce(fr.name, f.code) as label
         from factions f
         left join lateral (
           select name from faction_revisions
            where faction_id = f.id and is_current = true
            order by revision_no desc limit 1
         ) fr on true
        where f.archived_at is null
        order by label, f.code`,
    ),
  ]);
  const csrfToken = getCsrfToken();
  const sources = sourceRows.rows.map((row) => ({
    id: row.id,
    code: row.code,
    title: row.title,
    tier: Number(row.tier),
    isActive: row.is_active,
  }));

  return (
    <main className="page monitoring-page sources-page quests-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">STALCRAFT Companion · Этап 3 · T-302</p>
        <h1>Задания и цепочки прохождения</h1>
        <p className="lead">
          Реестр заданий хранит отдельные неизменяемые ревизии, шаги прохождения, условия, награды и
          направленные зависимости. Новые сведения создаются со статусом «не подтверждено» и
          обязательной ссылкой на источник.
        </p>
        <div className="badge-row quest-status-row">
          <span className="badge badge-info">Owner-only</span>
          <span className="badge badge-muted">Автопубликация выключена</span>
          <span className="badge badge-muted">Автоопрос источников выключен</span>
        </div>
      </header>

      <section className="monitoring-section">
        <h2>Создать задание</h2>
        <div className="source-card">
          {sources.length > 0 ? (
            <QuestCreateForm csrfToken={csrfToken} sources={sources} factions={factionRows.rows} />
          ) : (
            <p className="form-error">
              Нельзя создать задание без источника данных. Сначала добавьте источник в реестр.
            </p>
          )}
        </div>
      </section>

      <section className="monitoring-section">
        <div className="source-card-header quest-list-heading">
          <div>
            <h2>Существующие задания</h2>
            <p className="source-code">
              Найдено: {page.total}. На странице: {page.items.length}.
            </p>
          </div>
        </div>
        {page.items.length === 0 ? (
          <p className="empty-state">Заданий пока нет. Создайте первое задание выше.</p>
        ) : (
          <div className="table-wrap">
            <table className="run-table sources-table quest-table">
              <thead>
                <tr>
                  <th>Задание</th>
                  <th>Тип</th>
                  <th>Сторона</th>
                  <th>Шаги</th>
                  <th>Текущая ревизия</th>
                  <th>Открыть</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((quest) => (
                  <tr key={quest.id} data-quest-id={quest.id}>
                    <td>
                      <strong>{quest.revision?.title ?? quest.slug}</strong>
                      <div className="queue-id">{quest.slug}</div>
                    </td>
                    <td>{QUEST_TYPE_LABELS[quest.questType] ?? quest.questType}</td>
                    <td>{SIDE_LABELS[quest.sideScope] ?? quest.sideScope}</td>
                    <td>{quest.stepCount}</td>
                    <td>
                      {quest.revision ? (
                        <>
                          <span className="badge badge-muted">{quest.revision.confidence}</span>
                          <div className="queue-id">rev {quest.revision.revisionNo}</div>
                        </>
                      ) : (
                        "Нет ревизии"
                      )}
                    </td>
                    <td>
                      <Link className="button-secondary" href={"/quests/" + quest.id}>
                        Карточка
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="info-card quest-rules-card">
        <h2>Правила целостности</h2>
        <ul>
          <li>
            Изменения записываются новой ревизией; старые значения и происхождение не
            перезаписываются.
          </li>
          <li>Новая ревизия всегда начинается с confidence = unconfirmed и source_id.</li>
          <li>
            Циклы в активных prerequisite/unlocks запрещены; excludes и alternative не образуют
            зависимость.
          </li>
          <li>
            Награда за завершение задания хранится у соответствующего шага; отдельной таблицы
            quest_rewards нет.
          </li>
        </ul>
      </section>
    </main>
  );
}
