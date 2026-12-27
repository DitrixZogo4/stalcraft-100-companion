"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CSRF_HEADER_NAME } from "@stalcraft/shared";

interface SourceOption {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly tier: number;
  readonly isActive: boolean;
}
interface FactionOption {
  readonly id: string;
  readonly label: string;
}

interface Props {
  readonly csrfToken: string;
  readonly sources: readonly SourceOption[];
  readonly factions: readonly FactionOption[];
}

const QUEST_TYPE_OPTIONS = [
  ["main", "Основное"],
  ["side", "Побочное"],
  ["faction", "Фракционное"],
  ["daily", "Ежедневное"],
  ["event", "Событие"],
  ["collection", "Коллекция"],
  ["other", "Другое"],
] as const;
const SIDE_OPTIONS = [
  ["any", "Любая сторона"],
  ["stalker", "Сталкеры"],
  ["bandit", "Бандиты"],
] as const;

export function QuestCreateForm({ csrfToken, sources, factions }: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    setMessage("");
    const form = event.currentTarget;
    const values = new FormData(form);
    const payload = {
      slug: String(values.get("slug") ?? ""),
      questType: String(values.get("questType") ?? "side"),
      sideScope: String(values.get("sideScope") ?? "any"),
      factionId: String(values.get("factionId") ?? "") || null,
      title: String(values.get("title") ?? ""),
      summary: String(values.get("summary") ?? "") || null,
      levelHint: String(values.get("levelHint") ?? "") || null,
      sourceId: String(values.get("sourceId") ?? ""),
      changeSummary: String(values.get("changeSummary") ?? "") || "Первичная запись задания",
    };
    try {
      const response = await fetch("/api/quests", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [CSRF_HEADER_NAME]: csrfToken,
        },
        body: JSON.stringify(payload),
      });
      const result = (await response.json().catch(() => ({}))) as {
        error?: string;
        quest?: { id?: string };
      };
      if (!response.ok || !result.quest?.id) {
        setError(result.error ?? "Не удалось создать задание.");
        return;
      }
      setMessage("Задание создано. Перехожу к его шагам.");
      router.push("/quests/" + result.quest.id);
      router.refresh();
    } catch {
      setError("Сетевая ошибка. Повторите отправку.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="source-form" onSubmit={submit}>
      <div className="form-grid">
        <div className="form-field">
          <label htmlFor="quest-slug">Системный slug</label>
          <input
            id="quest-slug"
            name="slug"
            required
            minLength={2}
            maxLength={80}
            pattern="[a-z0-9][a-z0-9-]{1,79}"
            placeholder="first-quest"
          />
          <p className="form-hint">Уникальный идентификатор: латиница, цифры и дефисы.</p>
        </div>
        <div className="form-field">
          <label htmlFor="quest-title">Название</label>
          <input id="quest-title" name="title" required maxLength={200} />
        </div>
        <div className="form-field">
          <label htmlFor="quest-type">Тип задания</label>
          <select id="quest-type" name="questType" defaultValue="side">
            {QUEST_TYPE_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor="quest-side">Сторона</label>
          <select id="quest-side" name="sideScope" defaultValue="any">
            {SIDE_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor="quest-faction">Фракция</label>
          <select id="quest-faction" name="factionId" defaultValue="">
            <option value="">Не указана</option>
            {factions.map((faction) => (
              <option key={faction.id} value={faction.id}>
                {faction.label}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor="quest-level">Подсказка по уровню</label>
          <input id="quest-level" name="levelHint" maxLength={120} placeholder="Например, 1000+" />
        </div>
        <div className="form-field form-field-wide">
          <label htmlFor="quest-summary">Краткое описание</label>
          <textarea id="quest-summary" name="summary" rows={3} maxLength={4000} />
        </div>
        <div className="form-field form-field-wide">
          <label htmlFor="quest-source">Источник сведений</label>
          <select id="quest-source" name="sourceId" required defaultValue={sources[0]?.id ?? ""}>
            {sources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.title} · {source.code} · S{source.tier}
                {source.isActive ? "" : " · неактивен"}
              </option>
            ))}
          </select>
          <p className="form-hint">
            Каждая ревизия ссылается на источник. Неактивный источник не опрашивается автоматически.
          </p>
        </div>
        <div className="form-field form-field-wide">
          <label htmlFor="quest-change-summary">Причина первичной записи</label>
          <input
            id="quest-change-summary"
            name="changeSummary"
            maxLength={2000}
            defaultValue="Первичная запись задания"
          />
        </div>
      </div>
      {sources.length === 0 ? (
        <p className="form-error">Сначала добавьте хотя бы один источник данных.</p>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="form-success" role="status">
          {message}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="submit" disabled={pending || sources.length === 0}>
          {pending ? "Создание…" : "Создать задание"}
        </button>
      </div>
    </form>
  );
}
