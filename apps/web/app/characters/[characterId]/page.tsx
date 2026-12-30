import type { Metadata } from "next";
import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import {
  getCharacter,
  listCharacterFactionOptions,
} from "@stalcraft/core";
import { getCsrfToken, getDb, validateOwnerSessionToken } from "@/lib/auth";
import { CharacterDetailActions } from "./character-detail-actions";
import { isCharacterUuid } from "@/lib/characters/api";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Профиль персонажа · STALCRAFT Companion",
  robots: { index: false, follow: false },
};

interface PageProps {
  readonly params: Promise<{ readonly characterId: string }>;
}

export default async function CharacterDetailPage({ params }: PageProps): Promise<JSX.Element> {
  const { characterId } = await params;
  if (!isCharacterUuid(characterId)) notFound();
  const cookieStore = await cookies();
  const session = await validateOwnerSessionToken(cookieStore.get(SESSION_COOKIE_NAME)?.value);
  if (!session) redirect("/login?next=" + encodeURIComponent("/characters/" + characterId));

  const db = getDb();
  const character = await getCharacter(db, session.account.id, characterId);
  if (!character) notFound();
  const [factions, guides] = await Promise.all([
    listCharacterFactionOptions(db),
    db.pool.query<{ id: string; title: string; version_no: number }>(
      `select gv.id, g.title, gv.version_no
         from guide_versions gv
         join guides g on g.id = gv.guide_id
        where g.archived_at is null and gv.status in ('published', 'needs_review')
        order by g.title, gv.version_no desc
        limit 300`,
    ),
  ]);

  return (
    <main className="page monitoring-page character-detail-page">
      <p className="breadcrumb"><Link href="/characters">← Все персонажи</Link></p>
      <header className="monitoring-header">
        <p className="eyebrow">STALCRAFT Companion · T-401</p>
        <h1>{character.name}</h1>
        <div className="badge-row">
          <span className="badge badge-info">{character.side === "stalker" ? "Сталкер" : "Бандит"}</span>
          {character.currentFaction ? <span className="badge badge-muted">{character.currentFaction.name}</span> : null}
          {character.isArchived ? <span className="badge badge-warning">В архиве</span> : null}
        </div>
      </header>

      <section className="monitoring-section">
        <h2>История фракций</h2>
        {character.factionHistory.length === 0 ? (
          <p className="empty-state">Записей о фракциях пока нет.</p>
        ) : (
          <ol className="character-history-list">
            {character.factionHistory.map((entry) => (
              <li key={entry.id}>
                <strong>{entry.factionName}</strong>
                {entry.isCurrent ? <span className="badge badge-success">Текущая</span> : <span className="badge badge-muted">История</span>}
                <span>{entry.factionSide ?? "Сторона не указана"}</span>
                <span className="form-hint">Выбрана: {new Date(entry.selectedAt).toLocaleString("ru-RU")}</span>
                {entry.lockedAt ? <span className="form-hint">Зафиксирована: {new Date(entry.lockedAt).toLocaleString("ru-RU")}</span> : null}
                {entry.note ? <span>{entry.note}</span> : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      <CharacterDetailActions
        csrfToken={getCsrfToken()}
        character={character}
        factions={factions}
        guides={guides.rows.map((guide) => ({
          id: guide.id,
          title: guide.title,
          versionNo: Number(guide.version_no),
        }))}
      />
    </main>
  );
}
