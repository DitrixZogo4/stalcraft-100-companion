"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CSRF_HEADER_NAME } from "@stalcraft/shared";

interface Props {
  readonly csrfToken: string;
}

export function CharacterCreateForm({ csrfToken }: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    const values = new FormData(event.currentTarget);
    const payload = {
      name: String(values.get("name") ?? ""),
      side: String(values.get("side") ?? "stalker"),
      notes: String(values.get("notes") ?? "") || null,
    };
    try {
      const response = await fetch("/api/characters", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [CSRF_HEADER_NAME]: csrfToken,
        },
        body: JSON.stringify(payload),
      });
      const result = (await response.json().catch(() => ({}))) as {
        error?: string;
        character?: { id?: string };
      };
      if (!response.ok || !result.character?.id) {
        setError(result.error ?? "Не удалось создать персонажа.");
        return;
      }
      router.push("/characters/" + result.character.id);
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
          <label htmlFor="character-name">Имя персонажа</label>
          <input
            id="character-name"
            name="name"
            required
            minLength={1}
            maxLength={40}
            placeholder="Например, Север"
          />
        </div>
        <div className="form-field">
          <label htmlFor="character-side">Сторона</label>
          <select id="character-side" name="side" defaultValue="stalker">
            <option value="stalker">Сталкер</option>
            <option value="bandit">Бандит</option>
          </select>
        </div>
        <div className="form-field form-field-wide">
          <label htmlFor="character-notes">Заметки</label>
          <textarea id="character-notes" name="notes" rows={2} maxLength={2000} />
        </div>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <div className="form-actions">
        <button type="submit" disabled={pending}>
          {pending ? "Создание…" : "Создать персонажа"}
        </button>
      </div>
    </form>
  );
}
