import type { JSX } from "react";
import Link from "next/link";
import { listDialogues, parseDialogueListQuery } from "@stalcraft/core";
import { getCsrfToken, getDb } from "@/lib/auth";
import { DialogueCreateForm } from "./dialogue-create-form";

export const dynamic = "force-dynamic";

interface PageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function DialoguesPage({ searchParams }: PageProps): Promise<JSX.Element> {
  const raw = await searchParams;
  const parsed = parseDialogueListQuery(raw);
  const query = parsed.success ? parsed.data : { search: "", page: 1, pageSize: 20 };
  const client = getDb();
  const [dialogues, sourceRows, questRows, stepRows] = await Promise.all([
    listDialogues(client, query),
    client.pool.query<{ id: string; code: string; title: string; tier: number }>(
      `select id::text as id, code, title, tier
         from sources
        order by case when code = 'manual_owner_observation' then 0 else 1 end, tier, code`,
    ),
    client.pool.query<{ id: string; slug: string; title: string }>(
      `select q.id::text as id, q.slug, coalesce(qr.title, q.slug) as title
         from quests q
         left join lateral (
           select title from quest_revisions
            where quest_id = q.id and is_current = true
            order by revision_no desc limit 1
         ) qr on true
        where q.archived_at is null
        order by title, q.slug
        limit 500`,
    ),
    client.pool.query<{
      id: string;
      quest_id: string;
      quest_slug: string;
      step_key: string;
      title: string;
    }>(
      `select qs.id::text as id, qs.quest_id::text as quest_id, q.slug as quest_slug,
              qs.step_key, coalesce(sr.title, qs.step_key) as title
         from quest_steps qs
         join quests q on q.id = qs.quest_id
         left join lateral (
           select title from quest_step_revisions
            where quest_step_id = qs.id and is_current = true
            order by revision_no desc limit 1
         ) sr on true
        where qs.archived_at is null and q.archived_at is null
        order by q.slug, qs.position, qs.step_key
        limit 1000`,
    ),
  ]);
  const sources = sourceRows.rows.map((row) => ({
    id: row.id,
    code: row.code,
    title: row.title,
    tier: Number(row.tier),
  }));
  const quests = questRows.rows;
  const steps = stepRows.rows.map((row) => ({
    id: row.id,
    questId: row.quest_id,
    questSlug: row.quest_slug,
    stepKey: row.step_key,
    title: row.title,
  }));

  return (
    <main className="page monitoring-page sources-page dialogues-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">STALCRAFT Companion · Этап 3 · T-303</p>
        <h1>Диалоговые деревья</h1>
        <p className="lead">
          Узлы, реплики NPC, варианты ответов, переходы и последствия выбора. Все сведения хранятся
          как неизменяемые ревизии с обязательным источником. Новые записи автоматически получают
          confidence=unconfirmed.
        </p>
        <div className="badge-row">
          <span className="badge badge-info">Owner-only</span>
          <span className="badge badge-muted">Evidence-gated recommendations</span>
          <span className="badge badge-muted">Автопубликация выключена</span>
        </div>
      </header>

      <section className="monitoring-section">
        <h2>Создать диалог</h2>
        <div className="source-card">
          {sources.length > 0 ? (
            <DialogueCreateForm
              csrfToken={getCsrfToken()}
              sources={sources}
              quests={quests}
              steps={steps}
            />
          ) : (
            <p className="form-error">Нельзя создать диалог без источника сведений.</p>
          )}
        </div>
      </section>

      <section className="monitoring-section">
        <h2>Существующие диалоги</h2>
        <p className="form-hint">Найдено групп диалогов: {dialogues.total}.</p>
        {dialogues.items.length === 0 ? (
          <p className="empty-state">Диалогов пока нет. Создайте первый диалог выше.</p>
        ) : (
          <div className="table-wrap">
            <table className="run-table sources-table dialogue-table">
              <thead>
                <tr>
                  <th>Задание</th>
                  <th>Первый фрагмент</th>
                  <th>Узлы</th>
                  <th>Варианты</th>
                  <th>Открыть</th>
                </tr>
              </thead>
              <tbody>
                {dialogues.items.map((item) => (
                  <tr key={item.dialogueId}>
                    <td>{item.questSlug ?? "Без привязки"}</td>
                    <td>
                      <span className="dialogue-line-preview">
                        {item.firstLine ?? "Нет текста"}
                      </span>
                    </td>
                    <td>{item.nodeCount}</td>
                    <td>{item.optionCount}</td>
                    <td>
                      <Link className="button-secondary" href={"/dialogues/" + item.dialogueId}>
                        Открыть
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="info-card">
        <h2>Правила рекомендаций</h2>
        <ul>
          <li>
            Рекомендованный вариант должен иметь claim на идентичное содержимое и минимум одно
            evidence.
          </li>
          <li>
            Claim создаётся как unconfirmed; подтверждение выполняется вручную через{" "}
            <Link href="/claims">административное ревью</Link>.
          </li>
          <li>
            Допустимые статусы для рекомендации: verified_official или verified_multi. Community не
            подходит.
          </li>
          <li>
            Если текущее содержимое варианта изменилось, старый claim не подтверждает новую
            редакцию.
          </li>
          <li>
            Для последствий действует типизированная матрица T-307 (ADR-0036): quest_unlock/quest_block требуют квест, item требует предмет, остальные типы не имеют target. Сейчас действует
            только ограничение «не более одной точной цели».
          </li>
        </ul>
      </section>
    </main>
  );
}
