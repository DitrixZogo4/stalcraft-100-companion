"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CSRF_HEADER_NAME } from "@stalcraft/shared";
import type {
  CharacterDetail,
  CharacterFactionOption,
  CharacterPlaythroughSummary,
} from "@stalcraft/core";

interface GuideOption {
  readonly id: string;
  readonly title: string;
  readonly versionNo: number;
}

interface Props {
  readonly csrfToken: string;
  readonly character: CharacterDetail;
  readonly factions: readonly CharacterFactionOption[];
  readonly guides: readonly GuideOption[];
}

async function readError(response: Response, fallback: string): Promise<string> {
  const payload = (await response.json().catch(() => ({}))) as { error?: string };
  return payload.error ?? fallback;
}

export function CharacterDetailActions({ csrfToken, character, factions, guides }: Props) {
  const router = useRouter();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function submitProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending("profile");
    setError("");
    setNotice("");
    const values = new FormData(event.currentTarget);
    const response = await fetch("/api/characters/" + character.id, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", [CSRF_HEADER_NAME]: csrfToken },
      body: JSON.stringify({
        name: String(values.get("name") ?? ""),
        notes: String(values.get("notes") ?? "") || null,
      }),
    }).catch(() => null);
    if (!response) {
      setError("Сетевая ошибка. Изменения не сохранены.");
    } else if (!response.ok) {
      setError(await readError(response, "Не удалось сохранить профиль."));
    } else {
      setNotice("Профиль обновлён.");
      router.refresh();
    }
    setPending("");
  }

  async function submitFaction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending("faction");
    setError("");
    setNotice("");
    const values = new FormData(event.currentTarget);
    const response = await fetch("/api/characters/" + character.id + "/factions", {
      method: "POST",
      headers: { "Content-Type": "application/json", [CSRF_HEADER_NAME]: csrfToken },
      body: JSON.stringify({
        factionId: String(values.get("factionId") ?? ""),
        note: String(values.get("note") ?? "") || null,
      }),
    }).catch(() => null);
    if (!response) {
      setError("Сетевая ошибка. Фракция не изменена.");
    } else if (!response.ok) {
      setError(await readError(response, "Не удалось изменить фракцию."));
    } else {
      setNotice("Фракция изменена. Предыдущий выбор сохранён в истории.");
      (event.currentTarget as HTMLFormElement).reset();
      router.refresh();
    }
    setPending("");
  }

  async function submitPlaythrough(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending("playthrough");
    setError("");
    setNotice("");
    const values = new FormData(event.currentTarget);
    const response = await fetch("/api/characters/" + character.id + "/playthroughs", {
      method: "POST",
      headers: { "Content-Type": "application/json", [CSRF_HEADER_NAME]: csrfToken },
      body: JSON.stringify({
        title: String(values.get("title") ?? ""),
        guideVersionId: String(values.get("guideVersionId") ?? "") || null,
      }),
    }).catch(() => null);
    if (!response) {
      setError("Сетевая ошибка. Прохождение не создано.");
    } else if (!response.ok) {
      setError(await readError(response, "Не удалось создать прохождение."));
    } else {
      setNotice("Прохождение начато.");
      (event.currentTarget as HTMLFormElement).reset();
      router.refresh();
    }
    setPending("");
  }

  async function finishPlaythrough(playthrough: CharacterPlaythroughSummary) {
    if (pending) return;
    setPending("finish:" + playthrough.id);
    setError("");
    setNotice("");
    const response = await fetch(
      "/api/characters/" + character.id + "/playthroughs/" + playthrough.id + "/finish",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", [CSRF_HEADER_NAME]: csrfToken },
        body: JSON.stringify({}),
      },
    ).catch(() => null);
    if (!response) {
      setError("Сетевая ошибка. Прохождение осталось активным.");
    } else if (!response.ok) {
      setError(await readError(response, "Не удалось завершить прохождение."));
    } else {
      setNotice("Прохождение завершено. История сохранена.");
      router.refresh();
    }
    setPending("");
  }

  async function setArchived(archived: boolean) {
    if (pending) return;
    setPending("archive");
    setError("");
    setNotice("");
    const response = await fetch("/api/characters/" + character.id + "/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json", [CSRF_HEADER_NAME]: csrfToken },
      body: JSON.stringify({ archived }),
    }).catch(() => null);
    if (!response) {
      setError("Сетевая ошибка. Статус персонажа не изменён.");
    } else if (!response.ok) {
      setError(await readError(response, "Не удалось изменить статус персонажа."));
    } else {
      setNotice(archived ? "Персонаж перемещён в архив." : "Персонаж восстановлен.");
      router.refresh();
    }
    setPending("");
  }

  const activePlaythrough = character.playthroughs.find((item) => item.isActive) ?? null;

  return (
    <div className="character-actions">
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {notice ? <p className="form-success" role="status">{notice}</p> : null}

      <section className="monitoring-section">
        <h2>Профиль персонажа</h2>
        <form className="source-form" onSubmit={submitProfile}>
          <div className="form-grid">
            <div className="form-field">
              <label htmlFor="character-edit-name">Имя</label>
              <input id="character-edit-name" name="name" required maxLength={40} defaultValue={character.name} />
            </div>
            <div className="form-field">
              <label>Сторона</label>
              <input value={character.side === "stalker" ? "Сталкер" : "Бандит"} readOnly />
            </div>
            <div className="form-field form-field-wide">
              <label htmlFor="character-edit-notes">Заметки</label>
              <textarea id="character-edit-notes" name="notes" rows={3} maxLength={2000} defaultValue={character.notes ?? ""} />
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" disabled={Boolean(pending)}>{pending === "profile" ? "Сохранение…" : "Сохранить профиль"}</button>
          </div>
        </form>
      </section>

      <section className="monitoring-section">
        <h2>Фракция</h2>
        {character.currentFaction ? (
          <p className="lead">{character.currentFaction.name}</p>
        ) : (
          <p className="empty-state">Текущая фракция не выбрана.</p>
        )}
        <form className="source-form" onSubmit={submitFaction}>
          <div className="form-grid">
            <div className="form-field">
              <label htmlFor="character-faction">Новая фракция</label>
              <select id="character-faction" name="factionId" required defaultValue="">
                <option value="" disabled>Выберите фракцию</option>
                {factions.map((faction) => (
                  <option key={faction.id} value={faction.id}>
                    {faction.name} · {faction.side ?? "сторона не указана"}
                  </option>
                ))}
              </select>
              <p className="form-hint">История выбора сохраняется. Сторона фракции показана как справочная информация.</p>
            </div>
            <div className="form-field">
              <label htmlFor="character-faction-note">Заметка</label>
              <input id="character-faction-note" name="note" maxLength={2000} />
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" disabled={Boolean(pending) || character.isArchived || factions.length === 0}>
              {pending === "faction" ? "Сохранение…" : "Сменить фракцию"}
            </button>
          </div>
        </form>
      </section>

      <section className="monitoring-section">
        <h2>Прохождение</h2>
        {activePlaythrough ? (
          <div className="source-card">
            <p><strong>Активное:</strong> {activePlaythrough.title}</p>
            <p className="form-hint">Начато: {new Date(activePlaythrough.startedAt).toLocaleString("ru-RU")}</p>
            <button
              type="button"
              disabled={Boolean(pending)}
              onClick={() => void finishPlaythrough(activePlaythrough)}
            >
              {pending === "finish:" + activePlaythrough.id ? "Завершение…" : "Завершить прохождение"}
            </button>
          </div>
        ) : (
          <p className="empty-state">Активного прохождения нет.</p>
        )}
        <form className="source-form" onSubmit={submitPlaythrough}>
          <div className="form-grid">
            <div className="form-field">
              <label htmlFor="playthrough-title">Название прохождения</label>
              <input id="playthrough-title" name="title" required maxLength={120} placeholder="Основное прохождение" />
            </div>
            <div className="form-field">
              <label htmlFor="playthrough-guide">Связать с опубликованной версией гайда (необязательно)</label>
              <select id="playthrough-guide" name="guideVersionId" defaultValue="">
                <option value="">Не связывать</option>
                {guides.map((guide) => (
                  <option key={guide.id} value={guide.id}>{guide.title} · v{guide.versionNo}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" disabled={Boolean(pending) || character.isArchived || Boolean(activePlaythrough)}>
              {pending === "playthrough" ? "Запуск…" : "Начать прохождение"}
            </button>
          </div>
          {activePlaythrough ? <p className="form-hint">Сначала завершите текущее прохождение, чтобы начать новое.</p> : null}
        </form>
        <h3>История прохождений</h3>
        {character.playthroughs.length === 0 ? <p className="empty-state">История пока пуста.</p> : (
          <ul className="character-history-list">
            {character.playthroughs.map((playthrough) => (
              <li key={playthrough.id}>
                <strong>{playthrough.title}</strong>
                <span className="badge badge-muted">{playthrough.isActive ? "Активно" : "Завершено"}</span>
                {playthrough.guideTitle ? <span>{playthrough.guideTitle} · v{playthrough.guideVersionNo}</span> : null}
                <span className="form-hint">{new Date(playthrough.startedAt).toLocaleString("ru-RU")}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="monitoring-section">
        <h2>Архив</h2>
        <p className="form-hint">Архивация скрывает персонажа из активного списка, но сохраняет его фракции и прохождения.</p>
        <button type="button" disabled={Boolean(pending)} onClick={() => void setArchived(!character.isArchived)}>
          {pending === "archive" ? "Сохранение…" : character.isArchived ? "Восстановить персонажа" : "В архив"}
        </button>
      </section>
    </div>
  );
}
