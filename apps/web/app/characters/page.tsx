import type { Metadata } from "next";
import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { listCharacters } from "@stalcraft/core";
import { getCsrfToken, getDb, validateOwnerSessionToken } from "@/lib/auth";
import { CharacterCreateForm } from "./character-create-form";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Персонажи · STALCRAFT Companion",
  robots: { index: false, follow: false },
};

interface PageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function CharactersPage({ searchParams }: PageProps): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const session = await validateOwnerSessionToken(cookieStore.get(SESSION_COOKIE_NAME)?.value);
  if (!session) redirect("/login?next=%2Fcharacters");

  const params = await searchParams;
  const includeArchived = params.archived === "true";
  const characters = await listCharacters(getDb(), session.account.id, includeArchived);

  return (
    <main className="page monitoring-page characters-page">
      <p className="breadcrumb"><Link href="/">← Личный кабинет</Link></p>
      <header className="monitoring-header">
        <p className="eyebrow">STALCRAFT Companion · Этап 4 · T-401</p>
        <h1>Персонажи и прохождения</h1>
        <p className="lead">
          Отдельный профиль для каждого сталкера или бандита. История фракций и прохождений
          сохраняется независимо для каждого персонажа.
        </p>
        <div className="badge-row">
          <span className="badge badge-info">Owner-only</span>
          <span className="badge badge-muted">Изоляция по персонажам</span>
          <span className="badge badge-muted">История не удаляется</span>
        </div>
      </header>

      <section className="monitoring-section">
        <div className="source-card-header">
          <div>
            <h2>{includeArchived ? "Персонажи, включая архив" : "Активные персонажи"}</h2>
            <p className="source-code">Найдено: {characters.length}</p>
          </div>
          <Link className="button-secondary" href={includeArchived ? "/characters" : "/characters?archived=true"}>
            {includeArchived ? "Скрыть архив" : "Показать архив"}
          </Link>
        </div>
        {characters.length === 0 ? (
          <p className="empty-state">
            {includeArchived ? "Персонажей пока нет." : "Персонажи ещё не созданы. Добавьте первого ниже."}
          </p>
        ) : (
          <div className="character-card-grid">
            {characters.map((character) => (
              <article className="source-card character-card" key={character.id}>
                <div className="badge-row">
                  <span className="badge badge-muted">{character.side === "stalker" ? "Сталкер" : "Бандит"}</span>
                  {character.isArchived ? <span className="badge badge-warning">Архив</span> : null}
                  {character.activePlaythrough ? <span className="badge badge-success">Есть активное прохождение</span> : null}
                </div>
                <h3><Link href={"/characters/" + character.id}>{character.name}</Link></h3>
                <p>Фракция: {character.currentFaction?.name ?? "не выбрана"}</p>
                <p>Прохождений: {character.playthroughCount} · История фракций: {character.factionHistoryCount}</p>
                {character.activePlaythrough ? <p className="form-hint">Сейчас: {character.activePlaythrough.title}</p> : null}
                {character.notes ? <p>{character.notes}</p> : null}
                <Link className="button-secondary" href={"/characters/" + character.id}>Открыть профиль</Link>
              </article>
            ))}
          </div>
        )}
      </section>

      {!includeArchived ? (
        <section className="monitoring-section">
          <h2>Создать персонажа</h2>
          <CharacterCreateForm csrfToken={getCsrfToken()} />
        </section>
      ) : null}
    </main>
  );
}
