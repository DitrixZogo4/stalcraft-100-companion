import type { JSX } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDialogue } from "@stalcraft/core";
import { getCsrfToken, getDb } from "@/lib/auth";
import { DialogueEditor } from "../dialogue-editor";

export const dynamic = "force-dynamic";
interface PageProps {
  readonly params: Promise<{ readonly dialogueId: string }>;
}

export default async function DialogueDetailPage({ params }: PageProps): Promise<JSX.Element> {
  const { dialogueId } = await params;
  const client = getDb();
  const dialogue = await getDialogue(client, dialogueId);
  if (!dialogue) notFound();

  const [sources, quests, steps, items] = await Promise.all([
    client.pool.query<{ id: string; code: string; title: string; tier: number }>(
      `select id::text as id, code, title, tier
         from sources
        order by case when code = 'manual_owner_observation' then 0 else 1 end, tier, code`,
    ),
    client.pool.query<{ id: string; label: string }>(
      `select qr.id::text as id,
              q.slug || ' · ' || qr.title || ' · rev ' || qr.revision_no as label
         from quest_revisions qr join quests q on q.id = qr.quest_id
        where q.archived_at is null order by q.slug, qr.revision_no desc limit 500`,
    ),
    client.pool.query<{ id: string; label: string }>(
      `select sr.id::text as id,
              q.slug || ' / ' || qs.step_key || ' · ' || sr.title || ' · rev ' || sr.revision_no as label
         from quest_step_revisions sr
         join quest_steps qs on qs.id = sr.quest_step_id
         join quests q on q.id = qs.quest_id
        where qs.archived_at is null and q.archived_at is null
        order by q.slug, qs.position, sr.revision_no desc limit 1000`,
    ),
    client.pool.query<{ id: string; label: string }>(
      `select ir.id::text as id, i.slug || ' · ' || ir.name || ' · rev ' || ir.revision_no as label
         from item_revisions ir join items i on i.id = ir.item_id
        where i.archived_at is null
        order by i.slug, ir.revision_no desc limit 1000`,
    ),
  ]);

  const sourceOptions = sources.rows.map((row) => ({
    id: row.id,
    code: row.code,
    title: row.title,
    tier: Number(row.tier),
  }));

  return (
    <main className="page monitoring-page sources-page dialogues-page dialogue-detail-page">
      <p className="breadcrumb">
        <Link href="/dialogues">← Все диалоги</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">
          Диалоговая группа · {dialogue.questSlug ?? "Без привязки к заданию"}
        </p>
        <h1>
          {dialogue.nodes[0]?.revision?.npcName ?? "Диалог"} · {dialogue.nodes.length} узл.
        </h1>
        <p className="lead">
          <code>{dialogue.dialogueId}</code>
          {" · "}первый узел <strong>{dialogue.nodes[0]?.nodeKey ?? "—"}</strong>
        </p>
        <div className="badge-row">
          <span className="badge badge-muted">{dialogue.nodes.length} узлов</span>
          <span className="badge badge-muted">
            {dialogue.nodes.reduce((sum, node) => sum + node.options.length, 0)} вариантов
          </span>
        </div>
      </header>
      <DialogueEditor
        csrfToken={getCsrfToken()}
        dialogue={dialogue}
        sources={sourceOptions}
        quests={quests.rows}
        steps={steps.rows}
        items={items.rows}
      />
    </main>
  );
}
